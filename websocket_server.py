#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
WebSocket服务器 - 处理前端连接和SSH通信
运行在远程服务器 192.168.211.37 上
支持 ROS2 话题订阅和数据转发
"""

import asyncio
import websockets
import json
import subprocess
import base64
import cv2
import numpy as np
from pathlib import Path
import signal
import sys
import os
import threading
import time

# ROS2 相关导入
try:
    import rclpy
    from rclpy.node import Node
    from sensor_msgs.msg import Image
    from geometry_msgs.msg import PointStamped, PoseStamped
    from vision_msgs.msg import Detection2DArray
    from cv_bridge import CvBridge
    ROS2_AVAILABLE = True
except ImportError as e:
    print(f"警告: ROS2 库未安装，ROS2 功能将不可用: {e}")
    ROS2_AVAILABLE = False

# 服务器配置
WS_HOST = '0.0.0.0'  # 监听所有网络接口
WS_PORT = 8080
SCRIPT_PATH = '/home/ubuntu/command/script.sh'
CLOSE_TERMINAL_SCRIPT = '/home/ubuntu/command/close_terminal.sh'
LOG_DIR = '/home/ubuntu/websocket_server/logs'  # 日志目录

# 全局状态
connected_clients = set()
ssh_processes = {}  # 存储每个客户端的SSH进程
camera_processes = {}  # 存储摄像头进程
task_processes = {}  # 存储任务进程
motion_processes = {}  # 存储运动进程
motion_initialized = False  # 运动系统是否已初始化（前两个终端是否已创建）
motion_terminal1_process = None  # 第一个初始化终端进程（ros2 launch）
motion_terminal2_process = None  # 第二个初始化终端进程（ros2 run controller）
motion_terminal_processes = []  # 存储所有创建的终端进程（用于关闭所有终端）
ros2_node = None  # ROS2 节点实例
ros2_thread = None  # ROS2 线程
main_event_loop = None  # 主事件循环引用
event_loop_running = False  # 事件循环运行标志
joint_positions = {1: 500, 2: 500, 3: 500, 4: 500, 5: 500}  # 跟踪各关节当前位置（脉冲值）

pickup_completed = False  # 是否已完成夹球动作


# ROS2 订阅器类
if ROS2_AVAILABLE:
    from geometry_msgs.msg import PolygonStamped, Twist, Point
    from std_msgs.msg import Header, String
    try:
        from servo_controller_msgs.msg import ServosPosition, ServoPosition
        SERVO_MSGS_AVAILABLE = True
    except ImportError:
        SERVO_MSGS_AVAILABLE = False
        ServosPosition = None
        ServoPosition = None
    
    class ROS2Subscriber(Node):
        """ROS2 订阅器，订阅检测节点发布的话题并实现可视化"""
        
        def __init__(self):
            super().__init__('websocket_ros2_bridge')
            self.bridge = CvBridge()
            
            # 数据缓存（用于可视化）
            self.lock = threading.Lock()
            self.last_image = None
            self.last_mask = None
            self.last_detections = None
            self.last_uv_centroid = None
            self.last_uv_tip = None
            self.last_uv_head = None
            self.last_centroid_3d = None
            self.last_tip_3d = None
            self.last_head_3d = None
            self.last_polygon = None
            self.last_frame_time = None
            self.current_fps = 0.0
            
            # 帧率限制（控制发送频率，降低延迟）
            # 要求：帧率限制在10-15fps之间
            self.target_fps = 12  # 目标帧率：12 fps（符合10-15fps要求）
            self.min_frame_interval = 1.0 / self.target_fps  # 最小帧间隔（秒）
            self.last_sent_time = None  # 上次发送帧的时间
            
            # 手动控制发布器
            self.cmd_vel_pub = self.create_publisher(Twist, '/cmd_vel', 10)
            if SERVO_MSGS_AVAILABLE:
                self.servo_pub = self.create_publisher(ServosPosition, '/servo_controller', 10)
                self.get_logger().info('手动控制发布器已创建: /cmd_vel, /servo_controller')
            else:
                self.servo_pub = None
                self.get_logger().warn('无法导入servo_controller_msgs，机械臂控制将不可用')
            
            
            # XYZ坐标发布器
            self.xyz_coord_pub = self.create_publisher(Point, '/shuttlecock_pickup_controller/xyz_coord', 10)
            self.get_logger().info('XYZ坐标发布器已创建: /shuttlecock_pickup_controller/xyz_coord')
            
            # 创建模式切换发布器
            self.mode_pub = self.create_publisher(String, '/shuttlecock_pickup_controller/mode', 10)
            self.get_logger().info('模式切换发布器已创建: /shuttlecock_pickup_controller/mode')
            
            # 订阅夹球完成话题（如果存在）
            # 注意：这里假设有一个话题可以通知夹球完成，如果没有则需要通过其他方式判断
            # 例如：订阅 /shuttlecock_pickup_controller/pickup_complete 或类似话题
            try:
                from std_msgs.msg import Bool
                self.pickup_complete_sub = self.create_subscription(
                    Bool,
                    '/shuttlecock_pickup_controller/pickup_complete',
                    self.pickup_complete_callback,
                    10
                )
                self.get_logger().info('已订阅夹球完成话题: /shuttlecock_pickup_controller/pickup_complete')
            except Exception as e:
                self.pickup_complete_sub = None
                self.get_logger().warn(f'无法订阅夹球完成话题: {e}，将使用其他方式判断')
            
            # 订阅话题
            self.image_sub = self.create_subscription(
                Image,
                '/camera/color/image_raw',
                self.image_callback,
                10
            )
            
            self.mask_sub = self.create_subscription(
                Image,
                '/shuttlecock/mask',
                self.mask_callback,
                10
            )
            
            self.uv_centroid_sub = self.create_subscription(
                PointStamped,
                '/shuttlecock/uv_centroid',
                self.uv_centroid_callback,
                10
            )
            
            self.uv_tip_sub = self.create_subscription(
                PointStamped,
                '/shuttlecock/uv_tip',
                self.uv_tip_callback,
                10
            )
            
            self.uv_head_sub = self.create_subscription(
                PointStamped,
                '/shuttlecock/uv_head',
                self.uv_head_callback,
                10
            )
            
            self.tip_pose3d_sub = self.create_subscription(
                PoseStamped,
                '/shuttlecock/tip_pose3d',
                self.tip_pose3d_callback,
                10
            )
            
            self.head_pose3d_sub = self.create_subscription(
                PoseStamped,
                '/shuttlecock/head_pose3d',
                self.head_pose3d_callback,
                10
            )
            
            self.centroid_pose3d_sub = self.create_subscription(
                PoseStamped,
                '/shuttlecock/pose3d',
                self.centroid_pose3d_callback,
                10
            )
            
            self.detections_sub = self.create_subscription(
                Detection2DArray,
                '/shuttlecock/detections',
                self.detections_callback,
                10
            )
            
            self.polygon_sub = self.create_subscription(
                PolygonStamped,
                '/shuttlecock/polygon_uv',
                self.polygon_callback,
                10
            )
            
            self.get_logger().info('ROS2 订阅器已初始化，支持完整可视化')
        
        def image_callback(self, msg: Image):
            """处理图像消息，实现完整可视化"""
            try:
                # 转换为 OpenCV 图像
                cv_image = self.bridge.imgmsg_to_cv2(msg, desired_encoding='bgr8')
                
                # 计算 FPS
                current_time = time.time()
                with self.lock:
                    self.last_image = cv_image
                    if self.last_frame_time is not None:
                        dt = current_time - self.last_frame_time
                        if dt > 0:
                            frame_fps = 1.0 / dt
                            # 使用指数移动平均
                            self.current_fps = 0.9 * self.current_fps + 0.1 * frame_fps
                    self.last_frame_time = current_time
                
                # 帧率限制：只发送最新帧，丢弃中间帧
                with self.lock:
                    if self.last_sent_time is None:
                        # 第一帧，直接发送
                        should_send = True
                        self.last_sent_time = current_time
                    else:
                        # 检查是否达到最小帧间隔
                        time_since_last_sent = current_time - self.last_sent_time
                        if time_since_last_sent >= self.min_frame_interval:
                            should_send = True
                            self.last_sent_time = current_time
                        else:
                            # 跳过这一帧，不发送
                            should_send = False
                
                # 只有达到帧率限制时才处理和发送
                if not should_send:
                    return  # 丢弃这一帧，减少网络压力
                
                # 创建可视化图像
                viz_image = self._create_visualization(cv_image)
                
                # 编码为 JPEG（要求：质量固定为60，降低数据量）
                _, buffer = cv2.imencode('.jpg', viz_image, [cv2.IMWRITE_JPEG_QUALITY, 60])
                frame_base64 = base64.b64encode(buffer).decode('utf-8')
                
                # 发送可视化后的图像给所有客户端
                safe_broadcast({
                    'type': 'video_frame',
                    'frame': frame_base64,
                    'timestamp': time.time()
                })
            except Exception as e:
                # 不记录Event loop is closed错误
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理图像消息错误: {e}')
        
        def _create_visualization(self, base_image):
            """创建可视化图像，与 ROS2 节点逻辑完全一致"""
            viz = base_image.copy()
            
            with self.lock:
                # 绘制分割掩码（绿色半透明）
                if self.last_mask is not None:
                    try:
                        # 验证掩码是否为有效的numpy数组
                        if not isinstance(self.last_mask, np.ndarray):
                            raise ValueError(f"掩码不是numpy数组: {type(self.last_mask)}")
                        
                        # 检查掩码尺寸是否与图像匹配
                        if self.last_mask.shape[:2] != base_image.shape[:2]:
                            # 如果尺寸不匹配，尝试调整掩码尺寸
                            mask_resized = cv2.resize(
                                self.last_mask,
                                (base_image.shape[1], base_image.shape[0]),
                                interpolation=cv2.INTER_NEAREST
                            )
                        else:
                            mask_resized = self.last_mask
                        
                        # 确保掩码是单通道的
                        if len(mask_resized.shape) == 3:
                            mask_resized = cv2.cvtColor(mask_resized, cv2.COLOR_BGR2GRAY)
                        
                        # 转换为BGR用于叠加
                        mask_colored = cv2.cvtColor(mask_resized, cv2.COLOR_GRAY2BGR)
                        
                        # 创建绿色掩码
                        green_mask = np.zeros_like(mask_colored)
                        green_mask[:, :, 1] = 255  # 绿色通道
                        
                        # 只在掩码区域应用
                        mask_bool = mask_resized > 0
                        if np.any(mask_bool):
                            viz[mask_bool] = cv2.addWeighted(viz[mask_bool], 0.7, green_mask[mask_bool], 0.3, 0)
                    except Exception as e:
                        self.get_logger().warn(f'绘制掩码错误: {e}')
                        import traceback
                        self.get_logger().warn(traceback.format_exc())
                
                # 绘制多边形轮廓（绿色）
                if self.last_polygon is not None:
                    try:
                        # 验证多边形是否为有效的numpy数组
                        if isinstance(self.last_polygon, np.ndarray):
                            if len(self.last_polygon.shape) == 2 and self.last_polygon.shape[0] >= 3:
                                pts = self.last_polygon.astype(np.int32)
                                # 确保坐标在图像范围内
                                pts[:, 0] = np.clip(pts[:, 0], 0, viz.shape[1] - 1)
                                pts[:, 1] = np.clip(pts[:, 1], 0, viz.shape[0] - 1)
                                cv2.polylines(viz, [pts], isClosed=True, color=(0, 255, 0), thickness=2)
                            else:
                                self.get_logger().warn(f'多边形点数不足或格式错误: {self.last_polygon.shape}')
                        elif isinstance(self.last_polygon, (list, tuple)) and len(self.last_polygon) >= 3:
                            pts = np.array(self.last_polygon, dtype=np.int32)
                            # 确保坐标在图像范围内
                            if pts.shape[1] == 2:
                                pts[:, 0] = np.clip(pts[:, 0], 0, viz.shape[1] - 1)
                                pts[:, 1] = np.clip(pts[:, 1], 0, viz.shape[0] - 1)
                                cv2.polylines(viz, [pts], isClosed=True, color=(0, 255, 0), thickness=2)
                    except Exception as e:
                        self.get_logger().warn(f'绘制多边形错误: {e}')
                        import traceback
                        self.get_logger().warn(traceback.format_exc())
                
                # 绘制检测框和标签（红色）
                if self.last_detections is not None:
                    for det in self.last_detections:
                        try:
                            bbox = det['bbox']
                            cx = bbox['center_x']
                            cy = bbox['center_y']
                            size_x = bbox['size_x']
                            size_y = bbox['size_y']
                            
                            x1 = int(cx - size_x / 2)
                            y1 = int(cy - size_y / 2)
                            x2 = int(cx + size_x / 2)
                            y2 = int(cy + size_y / 2)
                            
                            # 绘制边界框
                            cv2.rectangle(viz, (x1, y1), (x2, y2), (0, 0, 255), 2)
                            
                            # 绘制标签
                            class_name = det.get('class_name', 'shuttlecock')
                            conf = det.get('confidence', 0.0)
                            label = f"{class_name}: {conf:.2f}"
                            cv2.putText(viz, label, (x1, max(0, y1 - 8)), 
                                       cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 255), 2)
                        except Exception as e:
                            self.get_logger().warn(f'绘制检测框错误: {e}')
                
                # 绘制质心（蓝色圆点）
                if self.last_uv_centroid is not None:
                    try:
                        u, v = self.last_uv_centroid
                        cv2.circle(viz, (int(round(u)), int(round(v))), 5, (255, 0, 0), -1)
                    except Exception as e:
                        self.get_logger().warn(f'绘制质心错误: {e}')
                
                # 绘制球尖（紫色圆点）
                if self.last_uv_tip is not None:
                    try:
                        tu, tv = self.last_uv_tip
                        cv2.circle(viz, (int(round(tu)), int(round(tv))), 6, (255, 0, 255), -1)
                    except Exception as e:
                        self.get_logger().warn(f'绘制球尖错误: {e}')
                
                # 绘制球头（黄色圆点）和箭头
                if self.last_uv_head is not None:
                    try:
                        hu, hv = self.last_uv_head
                        cv2.circle(viz, (int(round(hu)), int(round(hv))), 6, (0, 255, 255), -1)
                        
                        # 绘制从球尖到球头的箭头
                        if self.last_uv_tip is not None:
                            tu, tv = self.last_uv_tip
                            cv2.arrowedLine(viz,
                                          (int(round(tu)), int(round(tv))),
                                          (int(round(hu)), int(round(hv))),
                                          (0, 255, 255), 2, tipLength=0.25)
                    except Exception as e:
                        self.get_logger().warn(f'绘制球头错误: {e}')
                
                # 在左上角显示 FPS 和坐标信息
                self._draw_info_text(viz)
            
            return viz
        
        def _draw_info_text(self, viz):
            """在左上角绘制信息文本，与 ROS2 节点逻辑完全一致
            注意：此函数在锁内调用，不需要再次加锁
            """
            # 显示 FPS（绿色，大字体）
            fps = self.current_fps
            cv2.putText(viz, f"FPS: {fps:.1f}", (10, 30), 
                       cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 255, 0), 2)
            
            # 显示坐标信息
            y_offset = 60
            line_height = 25
            font = cv2.FONT_HERSHEY_SIMPLEX
            font_scale = 0.6
            thickness = 2
            
            # 质心坐标（蓝色）
            if self.last_uv_centroid is not None:
                u, v = self.last_uv_centroid
                cv2.putText(viz, f"Centroid 2D: ({u:.1f}, {v:.1f})", (10, y_offset), 
                           font, font_scale, (255, 0, 0), thickness)
                y_offset += line_height
                if self.last_centroid_3d is not None:
                    x, y, z = self.last_centroid_3d
                    cv2.putText(viz, f"Centroid 3D: ({x:.3f}, {y:.3f}, {z:.3f})", 
                               (10, y_offset), font, font_scale, (255, 0, 0), thickness)
                    y_offset += line_height
            
            # 球尖坐标（紫色）
            if self.last_uv_tip is not None:
                tu, tv = self.last_uv_tip
                cv2.putText(viz, f"Tip 2D: ({tu:.1f}, {tv:.1f})", (10, y_offset), 
                           font, font_scale, (255, 0, 255), thickness)
                y_offset += line_height
                if self.last_tip_3d is not None:
                    x, y, z = self.last_tip_3d
                    cv2.putText(viz, f"Tip 3D: ({x:.3f}, {y:.3f}, {z:.3f})", 
                               (10, y_offset), font, font_scale, (255, 0, 255), thickness)
                    y_offset += line_height
            
            # 球头坐标（黄色）
            if self.last_uv_head is not None:
                hu, hv = self.last_uv_head
                cv2.putText(viz, f"Head 2D: ({hu:.1f}, {hv:.1f})", (10, y_offset), 
                           font, font_scale, (0, 255, 255), thickness)
                y_offset += line_height
                if self.last_head_3d is not None:
                    x, y, z = self.last_head_3d
                    cv2.putText(viz, f"Head 3D: ({x:.3f}, {y:.3f}, {z:.3f})", 
                               (10, y_offset), font, font_scale, (0, 255, 255), thickness)
                    y_offset += line_height
        
        def mask_callback(self, msg: Image):
            """处理分割掩码消息"""
            try:
                mask = self.bridge.imgmsg_to_cv2(msg, desired_encoding='mono8')
                # 验证掩码是否有效
                if mask is not None and isinstance(mask, np.ndarray) and mask.size > 0:
                    with self.lock:
                        self.last_mask = mask
                else:
                    self.get_logger().warn(f'收到无效的掩码数据')
            except Exception as e:
                self.get_logger().error(f'处理掩码消息错误: {e}')
                import traceback
                self.get_logger().error(traceback.format_exc())
        
        def polygon_callback(self, msg: PolygonStamped):
            """处理多边形消息"""
            try:
                polygon = []
                for pt in msg.polygon.points:
                    polygon.append([pt.x, pt.y])
                with self.lock:
                    self.last_polygon = np.array(polygon, dtype=np.float32) if polygon else None
            except Exception as e:
                self.get_logger().error(f'处理多边形消息错误: {e}')
        
        def uv_centroid_callback(self, msg: PointStamped):
            """处理质心 UV 坐标"""
            try:
                u, v = msg.point.x, msg.point.y
                with self.lock:
                    self.last_uv_centroid = (u, v)
                
                # 同时发送原始数据
                safe_broadcast({
                    'type': 'uv_centroid',
                    'u': u,
                    'v': v,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理质心坐标错误: {e}')
        
        def uv_tip_callback(self, msg: PointStamped):
            """处理球尖 UV 坐标"""
            try:
                u, v = msg.point.x, msg.point.y
                with self.lock:
                    self.last_uv_tip = (u, v)
                
                safe_broadcast({
                    'type': 'uv_tip',
                    'u': u,
                    'v': v,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理球尖坐标错误: {e}')
        
        def uv_head_callback(self, msg: PointStamped):
            """处理球头 UV 坐标"""
            try:
                u, v = msg.point.x, msg.point.y
                with self.lock:
                    self.last_uv_head = (u, v)
                
                safe_broadcast({
                    'type': 'uv_head',
                    'u': u,
                    'v': v,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理球头坐标错误: {e}')
        
        def tip_pose3d_callback(self, msg: PoseStamped):
            """处理球尖 3D 位姿"""
            try:
                pos = msg.pose.position
                with self.lock:
                    self.last_tip_3d = (pos.x, pos.y, pos.z)
                
                safe_broadcast({
                    'type': 'tip_pose3d',
                    'x': pos.x,
                    'y': pos.y,
                    'z': pos.z,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理球尖3D位姿错误: {e}')
        
        def head_pose3d_callback(self, msg: PoseStamped):
            """处理球头 3D 位姿"""
            try:
                pos = msg.pose.position
                with self.lock:
                    self.last_head_3d = (pos.x, pos.y, pos.z)
                
                safe_broadcast({
                    'type': 'head_pose3d',
                    'x': pos.x,
                    'y': pos.y,
                    'z': pos.z,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理球头3D位姿错误: {e}')
        
        def centroid_pose3d_callback(self, msg: PoseStamped):
            """处理质心 3D 位姿"""
            try:
                pos = msg.pose.position
                with self.lock:
                    self.last_centroid_3d = (pos.x, pos.y, pos.z)
                
                safe_broadcast({
                    'type': 'centroid_pose3d',
                    'x': pos.x,
                    'y': pos.y,
                    'z': pos.z,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理质心3D位姿错误: {e}')
        
        def detections_callback(self, msg: Detection2DArray):
            """处理检测结果"""
            try:
                detections = []
                for detection in msg.detections:
                    bbox = detection.bbox
                    class_name = detection.results[0].hypothesis.class_id if detection.results else 'shuttlecock'
                    conf = detection.results[0].hypothesis.score if detection.results else 0.0
                    
                    detections.append({
                        'id': detection.id.id if detection.id else None,
                        'class_name': class_name,
                        'confidence': conf,
                        'bbox': {
                            'center_x': bbox.center.position.x,
                            'center_y': bbox.center.position.y,
                            'size_x': bbox.size_x,
                            'size_y': bbox.size_y
                        }
                    })
                
                with self.lock:
                    self.last_detections = detections
                
                safe_broadcast({
                    'type': 'detections',
                    'detections': detections,
                    'timestamp': msg.header.stamp.sec + msg.header.stamp.nanosec * 1e-9
                })
                
                    
            except Exception as e:
                if 'Event loop is closed' not in str(e):
                    self.get_logger().error(f'处理检测结果错误: {e}')
        
        def pickup_complete_callback(self, msg):
            """处理夹球完成回调"""
            global pickup_completed
            try:
                if msg.data:  # 如果消息为True，表示夹球完成
                    pickup_completed = True
                    print("✅ 夹球动作已完成，后续检测到目标时将不再等待选择")
            except Exception as e:
                self.get_logger().error(f'处理夹球完成回调错误: {e}')


def safe_broadcast(data):
    """安全地广播消息到客户端（检查事件循环状态）"""
    global main_event_loop, event_loop_running
    if main_event_loop and event_loop_running:
        try:
            asyncio.run_coroutine_threadsafe(
                broadcast_to_clients(data),
                main_event_loop
            )
        except RuntimeError:
            # 事件循环已关闭，忽略
            pass
        except Exception as e:
            # 其他错误也忽略，避免日志污染
            pass


def run_ros2_node():
    """在单独线程中运行 ROS2 节点"""
    global ros2_node
    if not ROS2_AVAILABLE:
        print("ROS2 不可用，跳过 ROS2 节点初始化")
        return
    
    try:
        rclpy.init()
        ros2_node = ROS2Subscriber()
        
        print("ROS2 节点已启动，开始订阅话题...")
        rclpy.spin(ros2_node)
    except Exception as e:
        print(f"ROS2 节点运行错误: {e}")
        import traceback
        traceback.print_exc()
    finally:
        if ros2_node:
            ros2_node.destroy_node()
        rclpy.shutdown()
        print("ROS2 节点已关闭")


async def broadcast_to_clients(data):
    """向所有连接的客户端广播消息"""
    if not connected_clients:
        return
    
    message = json.dumps(data)
    disconnected = set()
    
    for client in connected_clients:
        try:
            await client.send(message)
        except websockets.exceptions.ConnectionClosed:
            disconnected.add(client)
        except Exception as e:
            print(f"发送消息到客户端错误: {e}")
            disconnected.add(client)
    
    # 清理断开的连接
    for client in disconnected:
        connected_clients.discard(client)


async def handle_client(websocket, path=None):
    """处理客户端连接
    兼容新旧版本的websockets库：
    - 新版本(11.0+): 只传递websocket参数
    - 旧版本: 传递websocket和path参数
    """
    client_id = id(websocket)
    print(f"新客户端连接: {client_id}, path: {path}")
    connected_clients.add(websocket)
    
    try:
        async for message in websocket:
            print(f"收到原始消息 (客户端 {client_id}): {message[:100]}...")  # 只打印前100个字符
            try:
                data = json.loads(message)
                print(f"解析后的消息数据: {data}")
                await handle_message(websocket, client_id, data)
            except json.JSONDecodeError as e:
                print(f"JSON解析错误: {e}, 原始消息: {message[:200]}")
                await send_error(websocket, "无效的JSON格式")
            except Exception as e:
                print(f"处理消息错误: {e}")
                import traceback
                traceback.print_exc()
                await send_error(websocket, str(e))
    except websockets.exceptions.ConnectionClosed:
        print(f"客户端断开连接: {client_id}")
    finally:
        # 清理资源
        cleanup_client(client_id)
        connected_clients.discard(websocket)


async def handle_message(websocket, client_id, data):
    """处理客户端消息"""
    msg_type = data.get('type')
    print(f"收到消息类型: {msg_type}, 客户端ID: {client_id}, 数据: {data}")
    
    try:
        if msg_type == 'connect':
            await handle_connect(websocket, client_id, data)
        elif msg_type == 'start_camera':
            await handle_start_camera(websocket, client_id, data)
        elif msg_type == 'stop_camera':
            await handle_stop_camera(websocket, client_id)
        elif msg_type == 'start_task':
            await handle_start_task(websocket, client_id, data)
        elif msg_type == 'stop_task':
            await handle_stop_task(websocket, client_id)
        elif msg_type == 'start_motion':
            print(f"处理启动运动请求，客户端: {client_id}")
            print(f"完整数据内容: {data}")
            print(f"数据类型: {type(data)}")
            if isinstance(data, dict):
                print(f"data中的键: {list(data.keys())}")
                if 'mode' in data:
                    print(f"mode字段值: {data['mode']}")
                else:
                    print("❌ data中没有mode字段！")
            await handle_start_motion(websocket, client_id, data)
        elif msg_type == 'stop_motion':
            print(f"处理停止运动请求，客户端: {client_id}")
            await handle_stop_motion(websocket, client_id, data)
        elif msg_type == 'close_all_terminals':
            print(f"处理关闭所有终端请求，客户端: {client_id}")
            await handle_close_all_terminals(websocket, client_id)
        elif msg_type == 'manual_control':
            print(f"处理手动控制请求，客户端: {client_id}")
            await handle_manual_control(websocket, client_id, data)
        elif msg_type == 'send_xyz':
            print(f"处理XYZ坐标发送请求，客户端: {client_id}")
            await handle_send_xyz(websocket, client_id, data)
        elif msg_type == 'send_uv':
            print(f"处理UV坐标发送请求，客户端: {client_id}")
            await handle_send_uv(websocket, client_id, data)
        elif msg_type == 'set_mode':
            print(f"处理模式切换请求，客户端: {client_id}")
            await handle_set_mode(websocket, client_id, data)
        else:
            print(f"未知的消息类型: {msg_type}")
            await send_error(websocket, f"未知的消息类型: {msg_type}")
    except Exception as e:
        print(f"处理消息 {msg_type} 时出错: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"处理消息失败: {str(e)}")


async def handle_connect(websocket, client_id, data):
    """处理连接请求（SSH认证）"""
    host = data.get('host')
    user = data.get('user')
    password = data.get('password')
    
    print(f"客户端 {client_id} 请求连接: {user}@{host}")
    
    # 验证密码（这里简化处理，实际应该使用SSH库）
    if password == 'ubuntu':
        await send_message(websocket, {
            'type': 'connected',
            'message': '连接成功'
        })
        print(f"客户端 {client_id} 认证成功")
    else:
        await send_message(websocket, {
            'type': 'auth_failed',
            'message': '密码错误'
        })
        print(f"客户端 {client_id} 认证失败")


async def handle_start_camera(websocket, client_id, data):
    """启动摄像头脚本"""
    script_path = data.get('script', SCRIPT_PATH)
    
    print(f"客户端 {client_id} 启动摄像头: {script_path}")
    
    # 检查脚本是否存在
    script_file = Path(script_path)
    if not script_file.exists():
        await send_error(websocket, f"脚本文件不存在: {script_path}")
        return
    
    # 检查脚本是否有执行权限
    if not script_file.is_file():
        await send_error(websocket, f"路径不是文件: {script_path}")
        return
    
    # 停止之前的摄像头进程
    if client_id in camera_processes:
        await handle_stop_camera(websocket, client_id)
    
    try:
        # 确保脚本有执行权限
        import os
        os.chmod(script_path, 0o755)
        
        # 启动脚本
        # 使用bash执行脚本，实时输出stdout和stderr
        process = subprocess.Popen(
            ['bash', script_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=1,  # 行缓冲
            universal_newlines=True
        )
        
        camera_processes[client_id] = process
        
        print(f"脚本已启动，PID: {process.pid}")
        
        await send_message(websocket, {
            'type': 'camera_started',
            'message': '摄像头已启动',
            'pid': process.pid
        })
        
        # 启动读取脚本输出的任务
        asyncio.create_task(read_script_output(websocket, client_id, process))
        
        # 启动视频流传输任务
        asyncio.create_task(stream_video(websocket, client_id))
        
    except PermissionError:
        print(f"脚本没有执行权限: {script_path}")
        await send_error(websocket, f"脚本没有执行权限: {script_path}")
    except Exception as e:
        print(f"启动摄像头错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"启动摄像头失败: {str(e)}")


async def handle_stop_camera(websocket, client_id):
    """停止摄像头"""
    print(f"客户端 {client_id} 停止摄像头")
    
    if client_id in camera_processes:
        process = camera_processes[client_id]
        try:
            # 尝试优雅地终止进程
            process.terminate()
            try:
                process.wait(timeout=5)
                print(f"进程 {process.pid} 已正常终止")
            except subprocess.TimeoutExpired:
                # 如果5秒后仍未终止，强制杀死
                print(f"进程 {process.pid} 未响应，强制终止")
                process.kill()
                process.wait()
        except ProcessLookupError:
            # 进程已经不存在
            print(f"进程 {process.pid} 已不存在")
        except Exception as e:
            print(f"停止摄像头进程错误: {e}")
        finally:
            if client_id in camera_processes:
                del camera_processes[client_id]
    
    await send_message(websocket, {
        'type': 'camera_stopped',
        'message': '摄像头已停止'
    })


async def handle_start_task(websocket, client_id, data):
    """启动任务"""
    box = data.get('box')
    
    print(f"客户端 {client_id} 启动任务，目标框: {box}")
    
    # 停止之前的任务进程
    if client_id in task_processes:
        await handle_stop_task(websocket, client_id)
    
    try:
        # 这里根据实际需求启动任务脚本
        # 可以将目标框信息作为参数传递给脚本
        box_params = f"{box['x']},{box['y']},{box['width']},{box['height']}"
        
        process = subprocess.Popen(
            ['bash', SCRIPT_PATH, box_params],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE
        )
        
        task_processes[client_id] = process
        
        await send_message(websocket, {
            'type': 'task_started',
            'message': '任务已启动'
        })
        
    except Exception as e:
        print(f"启动任务错误: {e}")
        await send_error(websocket, f"启动任务失败: {str(e)}")


async def handle_stop_task(websocket, client_id):
    """停止任务"""
    print(f"客户端 {client_id} 停止任务")
    
    if client_id in task_processes:
        process = task_processes[client_id]
        try:
            process.terminate()
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
        except Exception as e:
            print(f"停止任务进程错误: {e}")
        finally:
            del task_processes[client_id]
    
    await send_message(websocket, {
        'type': 'task_stopped',
        'message': '任务已停止'
    })


async def handle_start_motion(websocket, client_id, data=None):
    """启动运动"""
    global motion_initialized, motion_terminal1_process, motion_terminal2_process, motion_terminal_processes, pickup_completed
    
    import os
    
    # 必须提供mode字段，不允许默认值
    if not data or not isinstance(data, dict):
        error_msg = "错误: data参数无效或缺失"
        print(error_msg)
        await send_error(websocket, error_msg)
        return
    
    if 'mode' not in data:
        error_msg = "错误: 必须提供mode字段（'auto'或'manual'）"
        print(error_msg)
        await send_error(websocket, error_msg)
        return
    
    mode = str(data.get('mode')).strip().lower()
    
    # 只接受'auto'或'manual'
    if mode not in ['auto', 'manual']:
        error_msg = f"错误: 无效的模式值 '{mode}'，必须是'auto'或'manual'"
        print(error_msg)
        await send_error(websocket, error_msg)
        return
    
    print(f"客户端 {client_id} 启动运动，模式: {mode}")
    
    # 重置夹球完成标志
    pickup_completed = False
    print("🔄 已重置夹球完成标志")
    
    # 获取环境变量
    env = os.environ.copy()
    if 'HOME' not in env:
        env['HOME'] = '/home/ubuntu'
    
    # 设置DISPLAY环境变量
    current_display = os.getenv('DISPLAY')
    if not current_display:
        # 尝试使用虚拟显示或默认显示
        env['DISPLAY'] = ':0.0'
    
    try:
        # 根据模式选择不同的执行方式
        if mode == 'manual':
            # 手动指定模式：运行click_move.sh脚本
            script_path = '/home/ubuntu/command/click_move.sh'
            print(f"✅ 手动指定模式：准备运行脚本 {script_path}")
            
            # 检查脚本是否存在
            script_file = Path(script_path)
            if not script_file.exists():
                error_msg = f"❌ 脚本文件不存在: {script_path}"
                print(error_msg)
                await send_error(websocket, error_msg)
                return
            print(f"✅ 脚本文件存在，准备执行")
            
            # 确保脚本有执行权限
            os.chmod(script_path, 0o755)
            
            # 运行脚本
            print(f"运行脚本: {script_path}")
            process = subprocess.Popen(
                ['bash', script_path],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True
            )
            
            # 保存进程
            if client_id not in motion_processes:
                motion_processes[client_id] = []
            motion_processes[client_id].append(process)
            
            print(f"脚本已启动，PID: {process.pid}")
            
            await send_message(websocket, {
                'type': 'motion_started',
                'message': '运动已启动（手动指定模式）',
                'mode': 'manual',
                'pid': process.pid
            })
            
        else:
            # 自动搜索模式：使用原来的ROS2服务调用方式
            print(f"✅ 自动搜索模式：使用ROS2服务调用 (mode={mode})")
            
            # 检查是否已初始化
            if not motion_initialized:
                # 首次运行，需要初始化（创建前两个终端）
                print("首次运行，开始初始化运动系统...")
                
                # 创建第一个终端：ros2 launch move_to move_to_complete.launch.py
                cmd1 = "cd ~/ros2_ws && source install/setup.zsh && ros2 launch move_to move_to_complete.launch.py; exec bash"
                terminal1 = subprocess.Popen(
                    ['gnome-terminal', '--', 'bash', '-c', cmd1],
                    env=env,
                    start_new_session=True
                )
                motion_terminal1_process = terminal1
                motion_terminal_processes.append(terminal1)
                print(f"第一个终端已创建，PID: {terminal1.pid}")
                
                # 等待2秒
                await asyncio.sleep(2)
                
                # 创建第二个终端：ros2 run control_3 shuttlecock_pickup_controller
                cmd2 = "cd ~/ros2_ws && source install/setup.zsh && ros2 run control_3 shuttlecock_pickup_controller; exec bash"
                terminal2 = subprocess.Popen(
                    ['gnome-terminal', '--', 'bash', '-c', cmd2],
                    env=env,
                    start_new_session=True
                )
                motion_terminal2_process = terminal2
                motion_terminal_processes.append(terminal2)
                print(f"第二个终端已创建，PID: {terminal2.pid}")
                
                # 等待2秒
                await asyncio.sleep(2)
                
                # 标记为已初始化
                motion_initialized = True
                print("运动系统初始化完成")
            
            # 执行第三个命令：ros2 service call /shuttlecock_pickup_controller/start_pickup
            cmd3 = "ros2 service call /shuttlecock_pickup_controller/start_pickup std_srvs/srv/Trigger; exec bash"
            terminal3 = subprocess.Popen(
                ['gnome-terminal', '--', 'bash', '-c', cmd3],
                env=env,
                start_new_session=True
            )
            motion_terminal_processes.append(terminal3)
            print(f"第三个终端已创建（执行启动命令），PID: {terminal3.pid}")
            
            # 保存到motion_processes以便后续管理
            if client_id not in motion_processes:
                motion_processes[client_id] = []
            motion_processes[client_id].append(terminal3)
            
            await send_message(websocket, {
                'type': 'motion_started',
                'message': '运动已启动（自动搜索模式）',
                'mode': 'auto',
                'initialized': motion_initialized,
                'terminal3_pid': terminal3.pid
            })
        
    except FileNotFoundError:
        error_msg = "gnome-terminal 未找到，请确保系统已安装图形界面或使用其他终端模拟器"
        print(error_msg)
        await send_error(websocket, error_msg)
    except Exception as e:
        print(f"启动运动错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"启动运动失败: {str(e)}")


async def monitor_motion_process(client_id, process, log_file):
    """监控运动进程状态（后台任务）"""
    try:
        # 等待进程结束
        return_code = process.wait()
        print(f"运动进程 {process.pid} 已结束，返回码: {return_code}")
        
        # 如果进程意外退出，记录到日志
        if client_id in motion_processes:
            try:
                with open(log_file, 'a') as f:
                    f.write(f"\n=== 进程结束 ===\n")
                    f.write(f"返回码: {return_code}\n")
                    f.write(f"时间: {time.strftime('%Y-%m-%d %H:%M:%S')}\n")
            except Exception as e:
                print(f"写入日志错误: {e}")
    except Exception as e:
        print(f"监控进程错误: {e}")


async def handle_stop_motion(websocket, client_id, data=None):
    """停止运动（只执行停止命令，不关闭前两个终端）"""
    global motion_terminal_processes, pickup_completed
    
    import os
    
    # 必须提供mode字段，不允许默认值
    if not data or not isinstance(data, dict):
        error_msg = "错误: data参数无效或缺失"
        print(error_msg)
        await send_error(websocket, error_msg)
        return
    
    if 'mode' not in data:
        error_msg = "错误: 必须提供mode字段（'auto'或'manual'）"
        print(error_msg)
        await send_error(websocket, error_msg)
        return
    
    mode = str(data.get('mode')).strip().lower()
    
    # 只接受'auto'或'manual'
    if mode not in ['auto', 'manual']:
        error_msg = f"错误: 无效的模式值 '{mode}'，必须是'auto'或'manual'"
        print(error_msg)
        await send_error(websocket, error_msg)
        return
    
    print(f"客户端 {client_id} 停止运动，模式: {mode}")
    
    # 重置夹球完成标志（停止运动后，下次启动需要重新等待选择）
    pickup_completed = False
    print("🔄 已重置夹球完成标志，下次检测到目标时将等待选择")
    
    # 获取环境变量
    env = os.environ.copy()
    if 'HOME' not in env:
        env['HOME'] = '/home/ubuntu'
    
    # 设置DISPLAY环境变量
    current_display = os.getenv('DISPLAY')
    if not current_display:
        env['DISPLAY'] = ':0.0'
    
    try:
        # 根据模式选择不同的执行方式
        if mode == 'manual':
            # 手动指定模式：运行click_stop.sh脚本
            script_path = '/home/ubuntu/command/click_stop.sh'
            print(f"手动指定模式：运行脚本 {script_path}")
            
            # 检查脚本是否存在
            script_file = Path(script_path)
            if not script_file.exists():
                await send_error(websocket, f"脚本文件不存在: {script_path}")
                return
            
            # 确保脚本有执行权限
            os.chmod(script_path, 0o755)
            
            # 运行脚本
            process = subprocess.Popen(
                ['bash', script_path],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True
            )
            
            # 停止该客户端的运动进程（如果有）
            if client_id in motion_processes:
                for proc in motion_processes[client_id]:
                    try:
                        proc.terminate()
                    except Exception as e:
                        print(f"停止进程 {proc.pid} 时出错: {e}")
            
            print(f"脚本已启动，PID: {process.pid}")
            
            await send_message(websocket, {
                'type': 'motion_stopped',
                'message': '运动已停止（手动指定模式）',
                'mode': 'manual',
                'pid': process.pid
            })
            
        else:
            # 自动搜索模式：使用原来的ROS2服务调用方式
            print("自动搜索模式：使用ROS2服务调用")
            
            # 执行停止命令：ros2 service call /shuttlecock_pickup_controller/stop_pickup
            cmd = "ros2 service call /shuttlecock_pickup_controller/stop_pickup std_srvs/srv/Trigger; exec bash"
            terminal = subprocess.Popen(
                ['gnome-terminal', '--', 'bash', '-c', cmd],
                env=env,
                start_new_session=True
            )
            motion_terminal_processes.append(terminal)
            print(f"停止命令终端已创建，PID: {terminal.pid}")
            
            # 清理该客户端的第三个终端进程列表（如果有）
            if client_id in motion_processes:
                # 不删除，保留记录以便后续管理
                pass
            
            await send_message(websocket, {
                'type': 'motion_stopped',
                'message': '运动已停止（自动搜索模式）',
                'mode': 'auto',
                'terminal_pid': terminal.pid
            })
        
    except FileNotFoundError:
        error_msg = "gnome-terminal 未找到，请确保系统已安装图形界面或使用其他终端模拟器"
        print(error_msg)
        await send_error(websocket, error_msg)
    except Exception as e:
        print(f"停止运动错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"停止运动失败: {str(e)}")


async def handle_close_all_terminals(websocket, client_id):
    """关闭所有终端 - 运行 close_terminal.sh 脚本"""
    global motion_initialized, motion_terminal1_process, motion_terminal2_process, motion_terminal_processes
    
    print(f"客户端 {client_id} 请求关闭所有终端")
    
    try:
        # 检查脚本是否存在
        if not os.path.exists(CLOSE_TERMINAL_SCRIPT):
            error_msg = f"脚本不存在: {CLOSE_TERMINAL_SCRIPT}"
            print(error_msg)
            await send_error(websocket, error_msg)
            return
        
        # 运行 close_terminal.sh 脚本
        print(f"运行脚本: {CLOSE_TERMINAL_SCRIPT}")
        process = subprocess.Popen(
            ['bash', CLOSE_TERMINAL_SCRIPT],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=os.path.dirname(CLOSE_TERMINAL_SCRIPT)
        )
        
        # 等待脚本执行完成（设置超时时间，避免无限等待）
        try:
            stdout, stderr = process.communicate(timeout=10)
            return_code = process.returncode
            
            # 脚本执行完成（无论返回码是什么，都认为成功，因为终端可能已经被关闭）
            print(f"脚本执行完成 (返回码: {return_code}): {stdout if stdout else '无输出'}")
            if stderr:
                print(f"脚本错误输出: {stderr}")
            
            # 重置状态
            motion_terminal1_process = None
            motion_terminal2_process = None
            motion_terminal_processes.clear()
            motion_initialized = False
            motion_processes.clear()
            
            # 从输出中尝试提取关闭的终端数量（如果脚本有输出）
            closed_count = 0
            if stdout:
                # 尝试从输出中解析数字
                import re
                match = re.search(r'(\d+)', stdout)
                if match:
                    closed_count = int(match.group(1))
            
            # 无论返回码是什么，都发送成功消息（因为终端已经被关闭）
            await send_message(websocket, {
                'type': 'terminals_closed',
                'message': f'已关闭所有终端（共 {closed_count} 个）' if closed_count > 0 else '已关闭所有终端',
                'closed_count': closed_count
            })
                
        except subprocess.TimeoutExpired:
            # 脚本执行超时，终止进程
            process.kill()
            process.wait()
            error_msg = "脚本执行超时"
            print(error_msg)
            await send_error(websocket, error_msg)
        
    except Exception as e:
        print(f"关闭终端时出错: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"关闭终端失败: {str(e)}")


async def handle_manual_control(websocket, client_id, data):
    """处理手动控制命令"""
    global ros2_node
    
    action = data.get('action')
    key = data.get('key', '')
    direction = data.get('direction', 'forward')  # 'forward' 或 'reverse'
    
    print(f"客户端 {client_id} 手动控制: action={action}, key={key}, direction={direction}")
    
    # 检查ROS2是否可用
    if not ROS2_AVAILABLE or ros2_node is None:
        await send_error(websocket, "ROS2 不可用，无法执行手动控制")
        return
    
    try:
        if action == 'stop':
            # 停止命令：停止小车和机械臂
            print(f"停止控制: {key}")
            
            # 停止小车（发布零速度）
            twist = Twist()
            twist.linear.x = 0.0
            twist.linear.y = 0.0
            twist.linear.z = 0.0
            twist.angular.x = 0.0
            twist.angular.y = 0.0
            twist.angular.z = 0.0
            ros2_node.cmd_vel_pub.publish(twist)
            
            await send_message(websocket, {
                'type': 'manual_control_ack',
                'action': 'stop',
                'key': key,
                'message': '已停止所有控制'
            })
            
        elif action in ['forward', 'backward', 'left', 'right']:
            # 小车控制命令
            print(f"小车控制: {action} (按键: {key})")
            
            # 速度参数（可根据需要调整）
            LIN_VEL = 0.2  # 线速度 m/s
            ANG_VEL = 0.5  # 角速度 rad/s
            
            twist = Twist()
            
            if action == 'forward':
                twist.linear.x = LIN_VEL
                twist.angular.z = 0.0
            elif action == 'backward':
                twist.linear.x = -LIN_VEL
                twist.angular.z = 0.0
            elif action == 'left':
                twist.linear.x = 0.0
                twist.angular.z = ANG_VEL
            elif action == 'right':
                twist.linear.x = 0.0
                twist.angular.z = -ANG_VEL
            
            ros2_node.cmd_vel_pub.publish(twist)
            
            await send_message(websocket, {
                'type': 'manual_control_ack',
                'action': action,
                'key': key,
                'message': f'小车控制: {action}'
            })
            
        elif action.startswith('joint'):
            # 机械臂关节控制命令
            if not SERVO_MSGS_AVAILABLE or ros2_node.servo_pub is None:
                await send_error(websocket, "机械臂控制不可用（servo_controller_msgs未安装）")
                return
            
            try:
                joint_num_str = action.replace('joint', '')
                joint_num = int(joint_num_str)
                
                # 验证关节编号（通常为1-5）
                if joint_num < 1 or joint_num > 5:
                    await send_error(websocket, f"无效的关节编号: {joint_num}（应为1-5）")
                    return
                
                direction_text = '反向' if direction == 'reverse' else '正向'
                print(f"机械臂控制: 关节{joint_num} (按键: {key}, 方向: {direction_text})")
                
                # 关节移动步长（脉冲值，可根据需要调整）
                STEP_SIZE = 20  # 每次移动20个脉冲
                
                # 获取当前关节位置（从跟踪字典中获取）
                current_position = joint_positions.get(joint_num, 500)
                
                # 计算目标位置
                if direction == 'forward':
                    target_position = current_position + STEP_SIZE
                else:
                    target_position = current_position - STEP_SIZE
                
                # 限制位置范围（通常舵机脉冲值范围是0-1000）
                target_position = max(0, min(1000, target_position))
                
                # 更新跟踪的位置
                joint_positions[joint_num] = target_position
                
                # 创建ServosPosition消息
                msg = ServosPosition()
                msg.duration = 0.5  # 移动持续时间（秒）
                msg.position_unit = "pulse"
                
                # 添加关节位置
                servo_pos = ServoPosition()
                servo_pos.id = joint_num
                servo_pos.position = float(target_position)
                msg.position.append(servo_pos)
                
                # 发布消息
                ros2_node.servo_pub.publish(msg)
                
                await send_message(websocket, {
                    'type': 'manual_control_ack',
                    'action': action,
                    'key': key,
                    'direction': direction,
                    'joint_num': joint_num,
                    'target_position': target_position,
                    'message': f'机械臂控制: 关节{joint_num} ({direction_text})'
                })
                
            except ValueError:
                await send_error(websocket, f"无效的关节编号格式: {action}")
            except Exception as e:
                print(f"机械臂控制错误: {e}")
                import traceback
                traceback.print_exc()
                await send_error(websocket, f"机械臂控制失败: {str(e)}")
        else:
            print(f"未知的控制动作: {action}")
            await send_error(websocket, f"未知的控制动作: {action}")
            
    except Exception as e:
        print(f"处理手动控制命令错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"处理控制命令失败: {str(e)}")


async def handle_send_xyz(websocket, client_id, data):
    """处理XYZ坐标发送命令"""
    global ros2_node
    
    x = data.get('x')
    y = data.get('y')
    z = data.get('z')
    
    print(f"客户端 {client_id} 发送XYZ坐标: x={x}, y={y}, z={z}")
    
    # 检查参数
    if x is None or y is None or z is None:
        await send_error(websocket, "缺少坐标参数 (x, y, z)")
        return
    
    try:
        # 转换为浮点数
        x = float(x)
        y = float(y)
        z = float(z)
        
        # 检查ROS2是否可用
        if not ROS2_AVAILABLE or ros2_node is None:
            await send_error(websocket, "ROS2 不可用，无法发送XYZ坐标")
            return
        
        # 检查发布器是否存在
        if not hasattr(ros2_node, 'xyz_coord_pub') or ros2_node.xyz_coord_pub is None:
            await send_error(websocket, "XYZ坐标发布器未初始化")
            return
        
        # 创建Point消息
        from geometry_msgs.msg import Point
        msg = Point()
        msg.x = float(x)
        msg.y = float(y)
        msg.z = float(z)
        
        # 发布XYZ坐标到ROS2话题
        # 话题: /shuttlecock_pickup_controller/xyz_coord
        # 消息类型: geometry_msgs/Point
        ros2_node.xyz_coord_pub.publish(msg)
        
        print(f"✅ 已发布XYZ坐标到话题: /shuttlecock_pickup_controller/xyz_coord")
        print(f"   坐标值: x={x:.3f}, y={y:.3f}, z={z:.3f}")
        
        await send_message(websocket, {
            'type': 'xyz_sent',
            'x': x,
            'y': y,
            'z': z,
            'message': f'已发送XYZ坐标: ({x:.3f}, {y:.3f}, {z:.3f})'
        })
        
    except ValueError:
        await send_error(websocket, f"无效的坐标格式，应为数字")
    except Exception as e:
        print(f"处理XYZ坐标发送错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"发送XYZ坐标失败: {str(e)}")


async def handle_send_uv(websocket, client_id, data):
    """处理UV坐标发送命令"""
    global ros2_node
    
    u = data.get('u')
    v = data.get('v')
    
    print(f"客户端 {client_id} 发送UV坐标: u={u}, v={v}")
    
    # 检查参数
    if u is None or v is None:
        await send_error(websocket, "缺少坐标参数 (u, v)")
        return
    
    try:
        # 转换为浮点数
        u = float(u)
        v = float(v)
        
        # 检查ROS2是否可用
        if not ROS2_AVAILABLE or ros2_node is None:
            await send_error(websocket, "ROS2 不可用，无法发送UV坐标")
            return
        
        # 检查发布器是否存在
        if not hasattr(ros2_node, 'xyz_coord_pub') or ros2_node.xyz_coord_pub is None:
            await send_error(websocket, "坐标发布器未初始化")
            return
        
        # 注意：UV坐标是2D坐标，需要转换为3D坐标或使用其他方式
        # 这里我们暂时将UV坐标作为x和y发送，z设为0
        # 或者可以创建一个新的UV坐标话题
        # 为了兼容现有系统，我们使用Point消息，将u作为x，v作为y，z设为0
        from geometry_msgs.msg import Point
        msg = Point()
        msg.x = float(u)  # 使用u作为x
        msg.y = float(v)  # 使用v作为y
        msg.z = 0.0       # z设为0，表示这是UV坐标
        
        # 发布UV坐标到ROS2话题
        # 话题: /shuttlecock_pickup_controller/xyz_coord
        # 消息类型: geometry_msgs/Point
        # 注意：这里使用xyz_coord话题，但实际传递的是UV坐标（x=u, y=v, z=0）
        ros2_node.xyz_coord_pub.publish(msg)
        
        print(f"✅ 已发布UV坐标到话题: /shuttlecock_pickup_controller/xyz_coord")
        print(f"   坐标值: u={u:.1f}, v={v:.1f} (作为 x={u:.1f}, y={v:.1f}, z=0.0 发送)")
        
        await send_message(websocket, {
            'type': 'uv_sent',
            'u': u,
            'v': v,
            'message': f'已发送UV坐标: (u={u:.1f}, v={v:.1f})'
        })
        
    except ValueError:
        await send_error(websocket, f"无效的坐标格式，应为数字")
    except Exception as e:
        print(f"处理UV坐标发送错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"发送UV坐标失败: {str(e)}")


async def handle_set_mode(websocket, client_id, data):
    """处理模式切换命令"""
    global ros2_node
    
    mode = data.get('mode')
    
    print(f"客户端 {client_id} 请求切换模式: {mode}")
    
    # 检查参数
    if mode is None:
        await send_error(websocket, "缺少模式参数 (mode)")
        return
    
    # 验证模式值
    if mode not in ['auto', 'manual']:
        await send_error(websocket, f"无效的模式值: {mode}，应为 'auto' 或 'manual'")
        return
    
    try:
        # 检查ROS2是否可用
        if not ROS2_AVAILABLE or ros2_node is None:
            await send_error(websocket, "ROS2 不可用，无法切换模式")
            return
        
        # 检查发布器是否存在
        if not hasattr(ros2_node, 'mode_pub') or ros2_node.mode_pub is None:
            await send_error(websocket, "模式发布器未初始化")
            return
        
        # 创建String消息
        from std_msgs.msg import String
        msg = String()
        msg.data = mode
        
        # 发布模式到ROS2话题
        # 话题: /shuttlecock_pickup_controller/mode
        # 消息类型: std_msgs/String
        ros2_node.mode_pub.publish(msg)
        
        mode_name = "自动搜索模式" if mode == 'auto' else "手动指定模式"
        print(f"✅ 已发布模式切换到话题: /shuttlecock_pickup_controller/mode")
        print(f"   模式: {mode} ({mode_name})")
        
        await send_message(websocket, {
            'type': 'mode_set',
            'mode': mode,
            'message': f'已切换模式: {mode_name}'
        })
        
    except Exception as e:
        print(f"处理模式切换错误: {e}")
        import traceback
        traceback.print_exc()
        await send_error(websocket, f"切换模式失败: {str(e)}")


async def read_script_output(websocket, client_id, process):
    """读取脚本的输出（stdout和stderr）"""
    """脚本可能会输出目标框信息或其他数据"""
    try:
        # 读取stdout
        async def read_stdout():
            if process.stdout:
                for line in iter(process.stdout.readline, ''):
                    if not line:
                        break
                    line = line.strip()
                    if line:
                        print(f"脚本输出: {line}")
                        # 这里可以解析脚本输出的目标框信息
                        # 例如：如果脚本输出JSON格式的目标框数据
                        try:
                            # 尝试解析为JSON
                            data = json.loads(line)
                            if 'boxes' in data:
                                await send_message(websocket, {
                                    'type': 'target_boxes',
                                    'boxes': data['boxes']
                                })
                        except json.JSONDecodeError:
                            # 如果不是JSON，可能是其他格式的输出
                            pass
                    if client_id not in camera_processes:
                        break
        
        # 读取stderr
        async def read_stderr():
            if process.stderr:
                for line in iter(process.stderr.readline, ''):
                    if not line:
                        break
                    line = line.strip()
                    if line:
                        print(f"脚本错误输出: {line}")
                    if client_id not in camera_processes:
                        break
        
        # 同时读取stdout和stderr
        await asyncio.gather(
            read_stdout(),
            read_stderr(),
            return_exceptions=True
        )
        
    except Exception as e:
        print(f"读取脚本输出错误: {e}")


async def stream_video(websocket, client_id):
    """传输视频流（30fps，640x480）
    注意：如果 ROS2 可用，视频流将通过 ROS2 回调自动发送，此函数将不生成模拟视频
    """
    # 如果 ROS2 可用，视频流会通过 ROS2 回调自动发送，不需要模拟
    if ROS2_AVAILABLE and ros2_node is not None:
        print(f"ROS2 已启用，视频流将通过 ROS2 话题自动传输，跳过模拟视频流")
        # 等待进程结束
        while client_id in camera_processes:
            await asyncio.sleep(1)
        return
    
    # 如果 ROS2 不可用，使用模拟视频流（向后兼容）
    frame_interval = 1.0 / 30  # 30fps
    
    try:
        while client_id in camera_processes:
            # 模拟视频帧（实际应该从摄像头或脚本输出获取）
            # 创建一个640x480的测试图像
            frame = np.zeros((480, 640, 3), dtype=np.uint8)
            cv2.putText(frame, 'Video Stream (Simulated)', (150, 240), 
                       cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 255, 255), 2)
            
            # 编码为JPEG（要求：质量固定为60）
            _, buffer = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 30])
            frame_base64 = base64.b64encode(buffer).decode('utf-8')
            
            # 发送视频帧
            await send_message(websocket, {
                'type': 'video_frame',
                'frame': frame_base64
            })
            
            # 模拟目标框（实际应该从目标识别算法获取）
            # 这里发送示例目标框
            boxes = [
                {'x': 100, 'y': 100, 'width': 200, 'height': 150},
                {'x': 350, 'y': 200, 'width': 150, 'height': 180}
            ]
            
            await send_message(websocket, {
                'type': 'target_boxes',
                'boxes': boxes
            })
            
            await asyncio.sleep(frame_interval)
            
    except Exception as e:
        print(f"视频流传输错误: {e}")
    finally:
        pass


async def send_message(websocket, data):
    """发送消息给客户端"""
    try:
        await websocket.send(json.dumps(data))
    except websockets.exceptions.ConnectionClosed:
        print("连接已关闭，无法发送消息")


async def send_error(websocket, message):
    """发送错误消息"""
    await send_message(websocket, {
        'type': 'error',
        'message': message
    })


def cleanup_port_processes():
    """清理占用8080端口的所有进程"""
    import time
    max_attempts = 3
    for attempt in range(max_attempts):
        try:
            # 使用lsof查找占用端口的进程
            result = subprocess.run(
                ['lsof', '-t', f'-i:{WS_PORT}'],
                capture_output=True,
                text=True,
                timeout=5
            )
            
            if result.returncode == 0 and result.stdout.strip():
                pids = result.stdout.strip().split('\n')
                killed_any = False
                for pid in pids:
                    try:
                        pid_int = int(pid)
                        # 跳过当前进程
                        if pid_int != os.getpid():
                            print(f"正在终止占用端口 {WS_PORT} 的进程: {pid_int}")
                            killed_any = True
                            try:
                                os.kill(pid_int, signal.SIGTERM)
                                # 等待进程终止
                                time.sleep(0.5)
                            except ProcessLookupError:
                                pass
                            
                            # 如果还没终止，强制杀死
                            try:
                                os.kill(pid_int, 0)  # 检查进程是否还存在
                                print(f"强制终止进程: {pid_int}")
                                os.kill(pid_int, signal.SIGKILL)
                                time.sleep(0.5)
                            except ProcessLookupError:
                                pass  # 进程已不存在
                    except (ValueError, ProcessLookupError, PermissionError) as e:
                        print(f"清理进程 {pid} 时出错: {e}")
                
                if killed_any:
                    # 再次检查端口是否已释放
                    time.sleep(1)
                    result2 = subprocess.run(
                        ['lsof', '-t', f'-i:{WS_PORT}'],
                        capture_output=True,
                        text=True,
                        timeout=5
                    )
                    if result2.returncode == 0 and result2.stdout.strip():
                        # 还有进程占用，继续尝试
                        if attempt < max_attempts - 1:
                            print(f"端口仍被占用，重试中... ({attempt + 1}/{max_attempts})")
                            continue
                    else:
                        print(f"已清理占用端口 {WS_PORT} 的所有进程")
                        return
                else:
                    print(f"端口 {WS_PORT} 未被占用")
                    return
            else:
                print(f"端口 {WS_PORT} 未被占用")
                return
        except FileNotFoundError:
            # lsof命令不存在，尝试使用其他方法
            try:
                result = subprocess.run(
                    ['fuser', '-k', f'{WS_PORT}/tcp'],
                    capture_output=True,
                    timeout=5
                )
                if result.returncode == 0:
                    print(f"已清理占用端口 {WS_PORT} 的进程")
                    return
            except FileNotFoundError:
                print("警告: 无法找到lsof或fuser命令，无法自动清理端口")
                return
        except Exception as e:
            print(f"清理端口进程时出错: {e}")
            if attempt < max_attempts - 1:
                time.sleep(1)
                continue
            return


def cleanup_all_clients():
    """清理所有客户端的资源"""
    print("正在清理所有客户端资源...")
    
    # 清理所有摄像头进程
    for client_id, process in list(camera_processes.items()):
        try:
            process.terminate()
            process.wait(timeout=2)
        except:
            try:
                process.kill()
            except:
                pass
    camera_processes.clear()
    
    # 清理所有任务进程
    for client_id, process in list(task_processes.items()):
        try:
            process.terminate()
            process.wait(timeout=2)
        except:
            try:
                process.kill()
            except:
                pass
    task_processes.clear()
    
    # 清理所有运动进程
    for client_id, processes in list(motion_processes.items()):
        if isinstance(processes, list):
            for process in processes:
                try:
                    if process.poll() is None:  # 进程仍在运行
                        process.terminate()
                        process.wait(timeout=2)
                except:
                    try:
                        process.kill()
                    except:
                        pass
        else:
            # 兼容旧格式（单个进程）
            try:
                processes.terminate()
                processes.wait(timeout=2)
            except:
                try:
                    processes.kill()
                except:
                    pass
    motion_processes.clear()
    
    # 清理所有终端进程
    global motion_terminal1_process, motion_terminal2_process, motion_terminal_processes, motion_initialized
    import os
    import signal
    
    if motion_terminal1_process is not None:
        try:
            os.killpg(os.getpgid(motion_terminal1_process.pid), signal.SIGTERM)
            motion_terminal1_process.wait(timeout=1)
        except:
            try:
                os.killpg(os.getpgid(motion_terminal1_process.pid), signal.SIGKILL)
            except:
                pass
        motion_terminal1_process = None
    
    if motion_terminal2_process is not None:
        try:
            os.killpg(os.getpgid(motion_terminal2_process.pid), signal.SIGTERM)
            motion_terminal2_process.wait(timeout=1)
        except:
            try:
                os.killpg(os.getpgid(motion_terminal2_process.pid), signal.SIGKILL)
            except:
                pass
        motion_terminal2_process = None
    
    for process in motion_terminal_processes:
        try:
            if process.poll() is None:
                os.killpg(os.getpgid(process.pid), signal.SIGTERM)
                process.wait(timeout=1)
        except:
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGKILL)
            except:
                pass
    motion_terminal_processes.clear()
    motion_initialized = False
    
    # 关闭所有WebSocket连接
    for client in list(connected_clients):
        try:
            asyncio.create_task(client.close())
        except:
            pass
    connected_clients.clear()
    
    print("所有客户端资源已清理")


def cleanup_client(client_id):
    """清理客户端资源"""
    if client_id in camera_processes:
        process = camera_processes[client_id]
        try:
            process.terminate()
            process.wait(timeout=2)
        except:
            try:
                process.kill()
            except:
                pass
        del camera_processes[client_id]
    
    if client_id in task_processes:
        process = task_processes[client_id]
        try:
            process.terminate()
            process.wait(timeout=2)
        except:
            try:
                process.kill()
            except:
                pass
        del task_processes[client_id]
    
    if client_id in motion_processes:
        processes = motion_processes[client_id]
        if isinstance(processes, list):
            for process in processes:
                try:
                    if process.poll() is None:
                        process.terminate()
                        process.wait(timeout=2)
                except:
                    try:
                        process.kill()
                    except:
                        pass
        else:
            # 兼容旧格式
            try:
                processes.terminate()
                processes.wait(timeout=2)
            except:
                try:
                    processes.kill()
                except:
                    pass
        del motion_processes[client_id]
    
    print(f"已清理客户端 {client_id} 的资源")


async def main():
    """启动WebSocket服务器"""
    global ros2_thread, main_event_loop, event_loop_running
    
    # 保存主事件循环引用
    main_event_loop = asyncio.get_event_loop()
    event_loop_running = True
    
    # 启动前清理端口
    print("启动前清理端口...")
    cleanup_port_processes()
    
    # 启动 ROS2 节点（如果可用）
    if ROS2_AVAILABLE:
        print("正在启动 ROS2 订阅器...")
        ros2_thread = threading.Thread(target=run_ros2_node, daemon=True)
        ros2_thread.start()
        # 等待一下确保 ROS2 节点初始化
        await asyncio.sleep(1)
    else:
        print("警告: ROS2 不可用，将无法接收检测数据")
    
    print(f"启动WebSocket服务器: ws://{WS_HOST}:{WS_PORT}/ws")
    
    try:
        async with websockets.serve(handle_client, WS_HOST, WS_PORT):
            print("WebSocket服务器运行中...")
            await asyncio.Future()  # 永久运行
    finally:
        # 退出时清理所有资源
        print("服务器关闭，清理所有资源...")
        event_loop_running = False
        
        # 停止ROS2节点
        if ROS2_AVAILABLE and ros2_node is not None:
            try:
                print("正在停止ROS2节点...")
                ros2_node.destroy_node()
                rclpy.shutdown()
            except Exception as e:
                print(f"停止ROS2节点时出错: {e}")
        
        cleanup_all_clients()
        cleanup_port_processes()


def signal_handler(sig, frame):
    """处理退出信号"""
    print("\n收到退出信号，正在关闭服务器...")
    # 清理所有资源
    cleanup_all_clients()
    cleanup_port_processes()
    print("服务器已关闭")
    sys.exit(0)


def test_select_target(target_index):
    """测试目标选择功能（命令行测试）"""
    if not ROS2_AVAILABLE:
        print("错误: ROS2 不可用，无法测试目标选择功能")
        return
    
    try:
        import rclpy
        from std_msgs.msg import String
        
        # 初始化ROS2（如果尚未初始化）
        try:
            rclpy.init()
        except:
            pass  # 如果已经初始化，忽略错误
        
        # 创建测试节点
        node = rclpy.create_node('test_select_target')
        pub = node.create_publisher(String, '/shuttlecock_pickup_controller/select_target', 10)
        
        # 等待发布器就绪
        import time
        time.sleep(0.5)
        
        # 创建并发布消息
        msg = String()
        msg.data = str(target_index)
        pub.publish(msg)
        
        print(f"✅ 已发送目标选择命令: 索引 {target_index}")
        print(f"   话题: /shuttlecock_pickup_controller/select_target")
        print(f"   检查控制节点日志以确认命令是否被接收")
        
        # 等待消息发送
        time.sleep(0.5)
        
        # 清理
        node.destroy_node()
        
    except Exception as e:
        print(f"❌ 测试失败: {e}")
        import traceback
        traceback.print_exc()


if __name__ == '__main__':
    # 检查是否是测试模式
    if len(sys.argv) > 1 and sys.argv[1] == '--test-select-target':
        if len(sys.argv) < 3:
            print("使用方法: python3 websocket_server.py --test-select-target <target_index>")
            print("例如: python3 websocket_server.py --test-select-target 0")
            sys.exit(1)
        
        try:
            target_index = int(sys.argv[2])
            test_select_target(target_index)
        except ValueError:
            print(f"错误: 无效的目标索引 '{sys.argv[2]}'，应为整数")
            sys.exit(1)
        sys.exit(0)
    
    # 正常启动服务器
    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)
    
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n收到中断信号，正在清理...")
        cleanup_all_clients()
        cleanup_port_processes()
        print("服务器已停止")
    except Exception as e:
        print(f"服务器异常退出: {e}")
        cleanup_all_clients()
        cleanup_port_processes()
        raise

