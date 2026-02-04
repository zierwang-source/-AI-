#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
brain.py - 发送UV坐标到后端服务器
与app.js使用相同的逻辑和坐标范围限制
"""

import asyncio
import websockets
import json
import threading
import queue
import pyttsx3
from doubao import Doubao


# 服务器配置（与app.js中的SERVER_CONFIG一致）
SERVER_CONFIG = {
    'host': '192.168.211.37',
    'hostName': '192.168.211.37',
    'user': 'ubuntu',
    'password': 'ubuntu'
}

# UV坐标范围（与app.js中的videoCanvas尺寸一致：640x480）
# 从HTML中可以看到：<canvas id="videoCanvas" width="640" height="480"></canvas>
CANVAS_WIDTH = 640   # u坐标范围：0 到 640
CANVAS_HEIGHT = 480  # v坐标范围：0 到 480

# ========== 在这里修改UV坐标 ==========
# 修改下面的变量值来指定要发送的UV坐标
TARGET_U = 320.0  # u坐标（0-640）
TARGET_V = 240.0  # v坐标（0-480）
# ======================================

tts_queue = queue.Queue()

def speak(text: str):
    tts_queue.put(text)

def validate_uv_coordinates(u, v):
    """
    验证UV坐标是否在有效范围内（与app.js的逻辑一致）
    app.js中的检查：u >= 0 && u <= videoCanvas.width && v >= 0 && v <= videoCanvas.height
    """
    if u < 0 or u > CANVAS_WIDTH:
        raise ValueError(f"u坐标超出范围: {u}，有效范围: 0-{CANVAS_WIDTH}")
    if v < 0 or v > CANVAS_HEIGHT:
        raise ValueError(f"v坐标超出范围: {v}，有效范围: 0-{CANVAS_HEIGHT}")
    return True

async def send_uv_coordinate(u, v):
    """
    发送UV坐标到后端服务器（与app.js的sendUVCoordinateToBackend函数逻辑一致）
    
    app.js中的消息格式：
    {
        type: 'send_uv',
        u: u,
        v: v
    }
    """
    # 验证坐标范围
    validate_uv_coordinates(u, v)
    
    # WebSocket连接地址（与app.js一致）
    uri = f"ws://{SERVER_CONFIG['host']}:8080/ws"
    
    try:
        print(f"正在连接到服务器: {uri}")
        async with websockets.connect(uri) as websocket:
            print("✅ WebSocket连接已建立")
            
            # 发送认证消息（与app.js的connect函数逻辑一致）
            connect_message = {
                'type': 'connect',
                'host': SERVER_CONFIG['host'],
                'hostName': SERVER_CONFIG['hostName'],
                'user': SERVER_CONFIG['user'],
                'password': SERVER_CONFIG['password']
            }
            print(f"发送认证消息: {json.dumps(connect_message, ensure_ascii=False)}")
            await websocket.send(json.dumps(connect_message))
            
            # 等待认证响应
            response = await websocket.recv()
            data = json.loads(response)
            print(f"收到服务器响应: {data}")
            
            if data.get('type') == 'auth_failed':
                print(f"❌ 认证失败: {data.get('message', '密码错误')}")
                return
            
            if data.get('type') == 'connected':
                print("✅ 认证成功，已连接到服务器")
            
            # 发送UV坐标消息（与app.js的sendUVCoordinateToBackend函数一致）
            uv_message = {
                'type': 'send_uv',
                'u': float(u),
                'v': float(v)
            }
            print(f"\n发送UV坐标: u={u:.1f}, v={v:.1f}")
            print(f"消息内容: {json.dumps(uv_message, ensure_ascii=False)}")
            await websocket.send(json.dumps(uv_message))
            
            # 等待服务器响应
            try:
                response = await websocket.recv()
                data = json.loads(response)
                print(f"收到服务器响应")
                
                if data.get('type') == 'uv_sent':
                    print(f"✅ UV坐标发送成功")
                elif data.get('type') == 'error':
                    print(f"❌ 发送失败: {data.get('message', '未知错误')}")
            except asyncio.TimeoutError:
                print("⚠️  等待服务器响应超时，但消息可能已发送")
            
    except websockets.exceptions.InvalidURI:
        print(f"❌ 无效的WebSocket URI: {uri}")
    except websockets.exceptions.ConnectionClosed:
        print("❌ WebSocket连接已关闭")
    except Exception as e:
        print(f"❌ 发生错误: {e}")
        import traceback
        traceback.print_exc()

async def main():
    """主函数"""
    doubao = Doubao(model="doubao-seed-1-8-251228", api_key="a54fee4d-116a-4d65-9c36-4c0220ef1d03")
    while True:
        coordinate = doubao.free_move(image_path="C:/Users/Administrator/Desktop/网页/image.png")
        if coordinate == 'None':
            print("叽里咕噜说啥呢，给我转114514块钱")
            continue
        u, v = coordinate.split(",")
        u = int(u)
        v = int(v)
        if u is not None and v is not None:
            TARGET_U = u
            TARGET_V = v
        else:
            print("豆包没有选择坐标")
            continue
        
        # 验证坐标
        try:
            validate_uv_coordinates(TARGET_U, TARGET_V)
            print("✅ 坐标验证通过")
        except ValueError as e:
            print(f"❌ 坐标验证失败: {e}")
            continue
        # 发送UV坐标
        await send_uv_coordinate(TARGET_U, TARGET_V)
        

if __name__ == '__main__':
    asyncio.run(main())

