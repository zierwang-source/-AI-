// 服务器配置
const SERVER_CONFIG = {
    host: '192.168.211.37',
    hostName: '192.168.211.37',
    user: 'ubuntu',
    password: 'ubuntu',
    scriptPath: '/home/ubuntu/command/script.sh'
};

// 全局状态
let isConnected = false;
let isCameraRunning = false;
let videoStream = null;
let targetBoxes = []; // 存储检测到的目标框
let ws = null;
let animationFrameId = null;

// 稳定的目标跟踪系统
let selectedTrack = {
    active: false,           // 是否有选中的目标
    lastBox: null,           // 上一帧的平滑框
    missCount: 0,            // 连续漏检帧数
    smoothBox: null,         // 当前平滑后的框（用于显示）
    sizeChangePending: 0,    // 尺寸变化待确认计数
    sizeChangeDirection: 0,  // 尺寸变化方向：1=变大，-1=变小，0=无变化
    pendingBox: null        // 待确认的候选框
};

// 跟踪参数
const EMA_ALPHA_POS = 0.6;          // 位置EMA平滑系数（0.5~0.7）
const EMA_ALPHA_SIZE = 0.3;         // 尺寸EMA平滑系数（更小，更稳定）
const IOU_THRESHOLD = 0.2;          // IoU阈值，低于此值使用中心点距离
const IOU_MIN = 0.25;               // 最小IoU阈值，低于此值直接判定无匹配
const MAX_MISS_FRAMES = 8;          // 最大漏检容忍帧数（5~10帧）
const HIGH_IOU_THRESHOLD = 0.5;     // 高IoU阈值，用于多框融合

// 异常门控参数（收紧阈值，防止50%级别的尺寸突变）
const AREA_RATIO_MAX = 1.30;        // 最大面积变化比例（收紧：1.8 -> 1.30）
const AREA_RATIO_MIN = 0.75;        // 最小面积变化比例（收紧：0.55 -> 0.75）
const SIZE_RATIO_MAX = 1.25;        // 最大宽高变化比例（收紧：1.6 -> 1.25）
const SIZE_RATIO_MIN = 0.8;         // 最小宽高变化比例（收紧：0.6 -> 0.8）

// 连续确认参数
const SIZE_CHANGE_THRESHOLD = 1.15; // 面积变化阈值，超过此值需要连续确认
const SIZE_CHANGE_RATIO_THRESHOLD = 1.12; // 宽高变化阈值，超过此值需要连续确认
const SIZE_CHANGE_CONFIRM_FRAMES = 3; // 需要连续确认的帧数
const SIZE_CHANGE_CONFIRM_IOU = 0.4; // 连续确认时要求的最小IoU

// 尺寸限速参数
const SIZE_RATE_LIMIT_MAX = 1.05;   // 每帧最大尺寸增长比例（5%）
const SIZE_RATE_LIMIT_MIN = 0.95;   // 每帧最小尺寸增长比例（-5%）

// 候选框稳定性评分权重
const SIZE_STABILITY_LAMBDA = 0.3;  // 尺寸稳定性权重（λ）
// 根据分辨率自动调整中心点跳变阈值（720p: 120px, 1080p: 180px）
function getCenterJumpMax() {
    // 尝试从videoCanvas获取分辨率，如果没有则使用默认值
    if (videoCanvas && videoCanvas.width > 0 && videoCanvas.height > 0) {
        const height = videoCanvas.height;
        if (height >= 1000) {
            return 180; // 1080p或更高
        } else {
            return 120; // 720p或更低
        }
    }
    return 120; // 默认值
}
const CENTER_JUMP_MAX_BASE = 120;  // 基础阈值（720p）
const MAX_ANOMALY_FRAMES = 5;       // 连续异常帧数阈值，超过此值才释放选中

// 调试开关
const DEBUG_TRACKING = false;       // 是否输出调试信息
const DEBUG_COORD_SCALE = true;     // 是否输出坐标系缩放调试信息

// 坐标系和缩放相关状态
let frameWidth = null;              // 后端发送的frame宽度（图像像素）
let frameHeight = null;             // 后端发送的frame高度（图像像素）
let lastScaleLogTime = 0;          // 上次打印缩放日志的时间

// 3D坐标数据存储（用于鼠标悬停显示）
let coordinateData = {
    centroid: { u: null, v: null, x: null, y: null, z: null },
    tip: { u: null, v: null, x: null, y: null, z: null },
    head: { u: null, v: null, x: null, y: null, z: null }
};

// 坐标显示元素
let coordTooltip = null;

// 点击标记点（绿色点）
let clickMarker = {
    x: null,  // 点击位置的u坐标
    y: null,  // 点击位置的v坐标
    visible: false
};
let markerTooltip = null;  // 绿色点旁边的坐标标签

// 选中的球头框
let selectedBallBox = {
    u: null,  // 球头中心的u坐标
    v: null,  // 球头中心的v坐标
    box: null,  // 选中的框对象
    isSelected: false,  // 是否被选中（选中后绿色框常驻显示）
    centerU: null,  // 选中框的中心U坐标（用于匹配）
    centerV: null   // 选中框的中心V坐标（用于匹配）
};

// 当前鼠标位置（图像像素坐标系）
let currentMousePosition = {
    u: null,  // 鼠标的u坐标
    v: null,  // 鼠标的v坐标
    valid: false  // 是否有效（鼠标是否在canvas内）
};

// DOM元素
const connectBtn = document.getElementById('connectBtn');
const connectionStatus = document.getElementById('connectionStatus');
const startCameraBtn = document.getElementById('startCameraBtn');
const stopCameraBtn = document.getElementById('stopCameraBtn');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const closeTerminalsBtn = document.getElementById('closeTerminalsBtn');
const videoCanvas = document.getElementById('videoCanvas');
const videoOverlay = document.getElementById('videoOverlay');
const sendLocationBtn = document.getElementById('sendLocationBtn');
const modeSwitchBtn = document.getElementById('modeSwitchBtn');
const sendBallUVBtn = document.getElementById('sendBallUVBtn');
const detectionIndicator = document.getElementById('detectionIndicator');
const mousePressIndicator = document.getElementById('mousePressIndicator');

// 模式状态（true=自动搜索模式，false=手动指定模式）
let isAutoMode = true;

const ctx = videoCanvas.getContext('2d');

// 连接服务器
connectBtn.addEventListener('click', async () => {
    if (isConnected) {
        disconnect();
    } else {
        await connect();
    }
});

// 启动摄像头
startCameraBtn.addEventListener('click', async () => {
    await startCamera();
});

// 停止摄像头
stopCameraBtn.addEventListener('click', () => {
    stopCamera();
});

// 启动任务
startBtn.addEventListener('click', async () => {
    await startTask();
});

// 停止任务
stopBtn.addEventListener('click', () => {
    stopTask();
});

// 关闭所有终端
closeTerminalsBtn.addEventListener('click', async () => {
    await closeAllTerminals();
});

// 模式切换按钮
modeSwitchBtn.addEventListener('click', () => {
    toggleMode();
});


// 连接服务器
async function connect() {
    try {
        connectBtn.disabled = true;
        connectBtn.textContent = '连接中...';
        
        // 使用WebSocket连接（实际部署时需要后端服务处理SSH）
        // 这里使用WebSocket模拟连接
        ws = new WebSocket(`ws://${SERVER_CONFIG.host}:8080/ws`);
        
        ws.onopen = () => {
            console.log('WebSocket连接已建立');
            connectionStatus.textContent = '认证中...';
            connectionStatus.className = 'status disconnected';
            
            // 发送连接信息（包含密码）
            const connectMessage = {
                type: 'connect',
                host: SERVER_CONFIG.host,
                hostName: SERVER_CONFIG.hostName,
                user: SERVER_CONFIG.user,
                password: SERVER_CONFIG.password
            };
            console.log('发送连接消息:', connectMessage);
            ws.send(JSON.stringify(connectMessage));
        };
        
        ws.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                console.log('收到服务器消息:', data);
                handleServerMessage(data);
            } catch (error) {
                console.error('解析服务器消息错误:', error, event.data);
            }
        };
        
        ws.onerror = (error) => {
            console.error('WebSocket错误:', error);
            alert('连接服务器失败，请检查服务器是否可访问');
            disconnect();
        };
        
        ws.onclose = () => {
            disconnect();
        };
        
    } catch (error) {
        console.error('连接错误:', error);
        alert('连接服务器失败: ' + error.message);
        disconnect();
    }
}

// 断开连接
function disconnect() {
    if (ws) {
        ws.close();
        ws = null;
    }
    
    isConnected = false;
    connectionStatus.textContent = '未连接';
    connectionStatus.className = 'status disconnected';
    connectBtn.textContent = '连接服务器';
    connectBtn.disabled = false;
    
    stopCamera();
    closeTerminalsBtn.disabled = true;
    updateButtonStates();
}

// 启动摄像头
async function startCamera() {
    if (!isConnected) {
        alert('请先连接服务器');
        return;
    }
    
    try {
        startCameraBtn.disabled = true;
        
        // 发送启动摄像头命令
        ws.send(JSON.stringify({
            type: 'start_camera',
            script: SERVER_CONFIG.scriptPath
        }));
        
        isCameraRunning = true;
        stopCameraBtn.disabled = false;
        startVideoDisplay();
        
    } catch (error) {
        console.error('启动摄像头错误:', error);
        alert('启动摄像头失败: ' + error.message);
        isCameraRunning = false;
        startCameraBtn.disabled = false;
        stopCameraBtn.disabled = true;
    }
}

// 停止摄像头
function stopCamera() {
    if (ws && isCameraRunning) {
        ws.send(JSON.stringify({
            type: 'stop_camera'
        }));
    }
    
    isCameraRunning = false;
    startCameraBtn.disabled = !isConnected;
    stopCameraBtn.disabled = true;
    
    if (animationFrameId) {
        cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
    }
    
    // 清空画布
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, videoCanvas.width, videoCanvas.height);
    
    targetBoxes = [];
    // 重置选中目标状态
    selectedTrack.active = false;
    selectedTrack.lastBox = null;
    selectedTrack.smoothBox = null;
    selectedTrack.missCount = 0;
    selectedTrack.sizeChangePending = 0;
    selectedTrack.sizeChangeDirection = 0;
    selectedTrack.pendingBox = null;
    clearSelection();
    updateButtonStates();
}

// 启动任务（运行move.sh）
async function startTask() {
    if (!isConnected) {
        alert('请先连接服务器');
        return;
    }
    
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('WebSocket连接未建立');
        return;
    }
    
    try {
        startBtn.disabled = true;
        
        // 发送启动运动命令，根据模式运行不同的脚本
        // 自动搜索模式：运行原来的脚本（或ROS2服务）
        // 手动指定模式：运行click_move.sh
        // 确保isAutoMode有值（默认为true）
        if (typeof isAutoMode === 'undefined') {
            isAutoMode = true;
            console.warn('isAutoMode未定义，使用默认值true');
        }
        const currentMode = isAutoMode ? 'auto' : 'manual';
        console.log('当前模式状态 isAutoMode:', isAutoMode, '=> mode:', currentMode);
        
        // 确保mode字段始终存在
        const message = {
            type: 'start_motion',
            mode: currentMode
        };
        
        // 验证message包含mode字段
        if (!message.mode) {
            console.error('错误: message中缺少mode字段！');
            alert('错误: 无法确定运行模式，请刷新页面重试');
            startBtn.disabled = false;
            return;
        }
        
        const messageStr = JSON.stringify(message);
        console.log('发送启动运动命令:', message);
        console.log('消息对象键:', Object.keys(message));
        console.log('WebSocket状态:', ws.readyState, '(OPEN=1)');
        console.log('消息字符串:', messageStr);
        
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(messageStr);
            console.log('消息已发送');
        } else {
            console.error('WebSocket未打开，无法发送消息');
            alert('WebSocket连接未建立，无法发送消息');
            startBtn.disabled = false;
            return;
        }
        
        // 注意：不要立即启用停止按钮，等待服务器确认
        // stopBtn.disabled = false;
        
    } catch (error) {
        console.error('启动运动错误:', error);
        alert('启动运动失败: ' + error.message);
        startBtn.disabled = false;
    }
}

// 停止任务（运行stop.sh）
function stopTask() {
    if (!isConnected) {
        alert('请先连接服务器');
        return;
    }
    
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('WebSocket连接未建立');
        return;
    }
    
    try {
        // 发送停止运动命令，根据模式运行不同的脚本
        // 自动搜索模式：运行原来的脚本（或ROS2服务）
        // 手动指定模式：运行click_stop.sh
        // 确保isAutoMode有值（默认为true）
        if (typeof isAutoMode === 'undefined') {
            isAutoMode = true;
            console.warn('isAutoMode未定义，使用默认值true');
        }
        const currentMode = isAutoMode ? 'auto' : 'manual';
        
        // 确保mode字段始终存在
        const message = {
            type: 'stop_motion',
            mode: currentMode
        };
        
        // 验证message包含mode字段
        if (!message.mode) {
            console.error('错误: message中缺少mode字段！');
            alert('错误: 无法确定运行模式，请刷新页面重试');
            return;
        }
        
        const messageStr = JSON.stringify(message);
        console.log('发送停止运动命令:', message);
        console.log('消息对象键:', Object.keys(message));
        console.log('WebSocket状态:', ws.readyState, '(OPEN=1)');
        console.log('消息字符串:', messageStr);
        
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(messageStr);
            console.log('消息已发送');
        } else {
            console.error('WebSocket未打开，无法发送消息');
            alert('WebSocket连接未建立，无法发送消息');
            return;
        }
        
        // 注意：不要立即更新按钮状态，等待服务器确认
        // startBtn.disabled = false;
        // stopBtn.disabled = false;
    } catch (error) {
        console.error('停止运动错误:', error);
        alert('停止运动失败: ' + error.message);
    }
}

// 关闭所有终端
async function closeAllTerminals() {
    if (!isConnected) {
        alert('请先连接服务器');
        return;
    }
    
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('WebSocket连接未建立');
        return;
    }
    
    // 确认对话框
    if (!confirm('确定要关闭所有终端吗？这将关闭所有已创建的终端窗口。')) {
        return;
    }
    
    try {
        closeTerminalsBtn.disabled = true;
        
        // 发送关闭所有终端命令
        const message = {
            type: 'close_all_terminals'
        };
        const messageStr = JSON.stringify(message);
        console.log('发送关闭所有终端命令:', message);
        console.log('WebSocket状态:', ws.readyState, '(OPEN=1)');
        console.log('消息字符串:', messageStr);
        
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(messageStr);
            console.log('消息已发送');
        } else {
            console.error('WebSocket未打开，无法发送消息');
            alert('WebSocket连接未建立，无法发送消息');
            closeTerminalsBtn.disabled = false;
            return;
        }
        
    } catch (error) {
        console.error('关闭所有终端错误:', error);
        alert('关闭所有终端失败: ' + error.message);
        closeTerminalsBtn.disabled = false;
    }
}

// 处理服务器消息
function handleServerMessage(data) {
    switch (data.type) {
        case 'connected':
            // 连接成功并认证通过
            console.log('服务器连接成功');
            isConnected = true;
            connectionStatus.textContent = '已连接';
            connectionStatus.className = 'status connected';
            connectBtn.textContent = '断开连接';
            connectBtn.disabled = false;
            startCameraBtn.disabled = false;
            // 更新所有按钮状态
            updateButtonStates();
            // 连接成功后，关闭所有终端按钮应该可用
            closeTerminalsBtn.disabled = false;
            break;
        case 'auth_failed':
            // 认证失败
            alert('认证失败: ' + (data.message || '密码错误'));
            disconnect();
            break;
        case 'video_frame':
            // 接收视频帧数据（base64编码的图片，来自ROS2或脚本）
            console.log('收到视频帧，数据长度:', data.frame ? data.frame.length : 0);
            if (data.frame) {
                displayVideoFrame(data.frame);
            } else {
                console.error('视频帧数据为空');
            }
            break;
        case 'target_boxes':
            // 接收目标框信息（旧格式，向后兼容）
            targetBoxes = data.boxes;
            drawInteractiveOverlay();
            break;
        case 'detections':
            // 接收ROS2检测结果（新格式）
            handleDetections(data.detections);
            break;
        case 'uv_centroid':
            // ROS2质心坐标
            if (data.u !== undefined && data.v !== undefined) {
                coordinateData.centroid.u = data.u;
                coordinateData.centroid.v = data.v;
            }
            console.log('质心坐标:', data.u, data.v);
            break;
        case 'uv_tip':
            // ROS2球尖坐标
            if (data.u !== undefined && data.v !== undefined) {
                coordinateData.tip.u = data.u;
                coordinateData.tip.v = data.v;
            }
            console.log('球尖坐标:', data.u, data.v);
            break;
        case 'uv_head':
            // ROS2球头坐标
            if (data.u !== undefined && data.v !== undefined) {
                coordinateData.head.u = data.u;
                coordinateData.head.v = data.v;
            }
            console.log('球头坐标:', data.u, data.v);
            break;
        case 'tip_pose3d':
            // ROS2球尖3D位姿
            if (data.x !== undefined && data.y !== undefined && data.z !== undefined) {
                coordinateData.tip.x = data.x;
                coordinateData.tip.y = data.y;
                coordinateData.tip.z = data.z;
            }
            console.log('球尖3D位姿:', data.x, data.y, data.z);
            break;
        case 'head_pose3d':
            // ROS2球头3D位姿
            if (data.x !== undefined && data.y !== undefined && data.z !== undefined) {
                coordinateData.head.x = data.x;
                coordinateData.head.y = data.y;
                coordinateData.head.z = data.z;
            }
            console.log('球头3D位姿:', data.x, data.y, data.z);
            break;
        case 'centroid_pose3d':
            // ROS2质心3D位姿
            if (data.x !== undefined && data.y !== undefined && data.z !== undefined) {
                coordinateData.centroid.x = data.x;
                coordinateData.centroid.y = data.y;
                coordinateData.centroid.z = data.z;
            }
            console.log('质心3D位姿:', data.x, data.y, data.z);
            break;
        case 'camera_started':
            console.log('摄像头已启动');
            break;
        case 'camera_stopped':
            console.log('摄像头已停止');
            stopCamera();
            break;
        case 'task_started':
            console.log('任务已启动');
            break;
        case 'task_stopped':
            console.log('任务已停止');
            startBtn.disabled = false;
            stopBtn.disabled = true;
            break;
        case 'motion_started':
            // 运动已启动（move.sh已运行）
            console.log('运动已启动:', data.message);
            startBtn.disabled = true;
            stopBtn.disabled = false;
            break;
        case 'motion_stopped':
            // 运动已停止（stop.sh已运行）
            console.log('运动已停止:', data.message);
            startBtn.disabled = false;
            stopBtn.disabled = true;
            break;
        case 'terminals_closed':
            // 所有终端已关闭
            console.log('所有终端已关闭:', data.message);
            if (data.closed_count !== undefined) {
                alert(`已关闭所有终端（共 ${data.closed_count} 个）`);
            } else {
                alert('所有终端已关闭');
            }
            // 重置按钮状态
            startBtn.disabled = false;
            stopBtn.disabled = true;
            closeTerminalsBtn.disabled = false;
            break;
        case 'error':
            console.error('服务器错误:', data.message);
            alert('服务器错误: ' + data.message);
            // 如果是启动/停止运动时的错误，恢复按钮状态
            if (data.message.includes('运动') || data.message.includes('move') || data.message.includes('stop')) {
                startBtn.disabled = false;
                stopBtn.disabled = true;
            }
            // 如果是关闭终端相关的错误，重新启用关闭终端按钮
            if (data.message.includes('关闭终端') || data.message.includes('close_terminal') || data.message.includes('terminals')) {
                closeTerminalsBtn.disabled = false;
            }
            break;
        default:
            console.log('未知消息类型:', data.type, data);
            break;
    }
}

// 显示视频帧
let lastFrameTime = 0;
const targetFPS = 30;
const frameInterval = 1000 / targetFPS;
let frameQueue = []; // 帧队列，用于处理帧率
let isRendering = false;
let latestFrame = null; // 保存最新的视频帧数据（全局变量，用于点击时重绘）

function displayVideoFrame(frameData) {
    if (!frameData) {
        console.error('视频帧数据为空');
        return;
    }
    
    // 将帧加入队列
    frameQueue.push(frameData);
    
    // 如果正在渲染，跳过（避免阻塞）
    if (isRendering) {
        return;
    }
    
    // 处理队列中的帧
    processFrameQueue();
}

async function processFrameQueue() {
    if (isRendering || frameQueue.length === 0) {
        return;
    }
    
    isRendering = true;
    
    // 只处理最新的帧，丢弃旧的帧（保持流畅）
    latestFrame = frameQueue[frameQueue.length - 1]; // 保存为全局变量
    frameQueue = []; // 清空队列
    
    const now = Date.now();
    if (now - lastFrameTime < frameInterval) {
        // 如果帧率太快，延迟一下
        await new Promise(resolve => setTimeout(resolve, frameInterval - (now - lastFrameTime)));
    }
    lastFrameTime = Date.now();
    
    if (!latestFrame) {
        console.error('最新帧数据为空');
        isRendering = false;
        return;
    }
    
    const img = new Image();
    img.onload = () => {
        try {
            // 清除画布
            ctx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
            
            // 绘制新帧（服务器已经完成了所有可视化：检测框、掩码、点、箭头等）
            ctx.drawImage(img, 0, 0, videoCanvas.width, videoCanvas.height);
            
            // 注意：绿色点现在在overlay上绘制，不在canvas上
            // 检测框、掩码、点等已经在服务器端绘制好了，不需要在前端重新绘制
            // drawInteractiveOverlay(); // 暂时不需要交互层
        } catch (error) {
            console.error('绘制视频帧错误:', error);
            console.error('错误详情:', error.stack);
        } finally {
            isRendering = false;
            // 继续处理队列中的帧
            if (frameQueue.length > 0) {
                processFrameQueue();
            }
        }
    };
    
    img.onerror = (error) => {
        console.error('加载视频帧错误:', error);
        console.error('图片源:', 'data:image/jpeg;base64,' + latestFrame.substring(0, 50) + '...');
        isRendering = false;
        // 继续处理队列中的帧
        if (frameQueue.length > 0) {
            processFrameQueue();
        }
    };
    
    // 设置图片源
    try {
        img.src = 'data:image/jpeg;base64,' + latestFrame;
    } catch (error) {
        console.error('设置图片源错误:', error);
        isRendering = false;
    }
}

// 计算两个框的重叠度（IOU - Intersection over Union）
function calculateIOU(box1, box2) {
    const x1 = Math.max(box1.x, box2.x);
    const y1 = Math.max(box1.y, box2.y);
    const x2 = Math.min(box1.x + box1.width, box2.x + box2.width);
    const y2 = Math.min(box1.y + box1.height, box2.y + box2.height);
    
    if (x2 <= x1 || y2 <= y1) {
        return 0; // 没有重叠
    }
    
    const intersection = (x2 - x1) * (y2 - y1);
    const area1 = box1.width * box1.height;
    const area2 = box2.width * box2.height;
    const union = area1 + area2 - intersection;
    
    return intersection / union;
}

// 合并重叠的框（稳定版本，使用加权平均避免爆框）
function mergeOverlappingBoxes(boxes) {
    if (boxes.length === 0) return [];
    
    // 先按位置和大小排序，确保稳定的合并结果
    const sortedBoxes = [...boxes].sort((a, b) => {
        // 先按y坐标排序，再按x坐标排序，确保稳定的顺序
        if (Math.abs(a.y - b.y) > 10) {
            return a.y - b.y;
        }
        return a.x - b.x;
    });
    
    const merged = [];
    const used = new Set();
    const MERGE_IOU_THRESHOLD = 0.5; // 提高合并阈值，只有IoU > 0.5才允许合并
    
    // 记录合并前的总面积，用于调试
    const originalTotalArea = sortedBoxes.reduce((sum, box) => sum + box.width * box.height, 0);
    
    for (let i = 0; i < sortedBoxes.length; i++) {
        if (used.has(i)) continue;
        
        const currentBox = sortedBoxes[i];
        const group = [currentBox];
        used.add(i);
        
        // 查找所有与当前框重叠的框（只有IoU > 0.5才合并）
        for (let j = i + 1; j < sortedBoxes.length; j++) {
            if (used.has(j)) continue;
            
            const otherBox = sortedBoxes[j];
            const iou = calculateIOU(currentBox, otherBox);
            
            if (iou > MERGE_IOU_THRESHOLD) {
                group.push(otherBox);
                used.add(j);
            }
        }
        
        // 合并组内的所有框
        if (group.length > 1) {
            // 使用按confidence加权平均，而不是union外接矩形（避免爆框）
            let totalWeight = 0;
            let weightedX = 0, weightedY = 0, weightedWidth = 0, weightedHeight = 0;
            let weightedCenterX = 0, weightedCenterY = 0;
            let weightedConfidence = 0;
            let bestBox = group[0];
            let maxConfidence = 0;
            
            for (const box of group) {
                const weight = box.confidence;
                totalWeight += weight;
                weightedX += box.x * weight;
                weightedY += box.y * weight;
                weightedWidth += box.width * weight;
                weightedHeight += box.height * weight;
                weightedCenterX += box.centerX * weight;
                weightedCenterY += box.centerY * weight;
                weightedConfidence += box.confidence * weight;
                
                if (box.confidence > maxConfidence) {
                    maxConfidence = box.confidence;
                    bestBox = box;
                }
            }
            
            // 计算合并前后的面积变化
            const mergedArea = (weightedWidth / totalWeight) * (weightedHeight / totalWeight);
            const originalAreas = group.map(b => b.width * b.height);
            const maxOriginalArea = Math.max(...originalAreas);
            const areaRatio = mergedArea / maxOriginalArea;
            
            if (DEBUG_TRACKING && areaRatio > 1.5) {
                console.log(`[合并] 检测到面积增长: mergedCount=${group.length}, area_ratio=${areaRatio.toFixed(2)}, 原始面积=${originalAreas.map(a => a.toFixed(0)).join(',')}, 合并后面积=${mergedArea.toFixed(0)}`);
            }
            
            merged.push({
                index: merged.length,
                id: bestBox.id,
                class_name: bestBox.class_name,
                confidence: weightedConfidence / totalWeight,
                x: weightedX / totalWeight,
                y: weightedY / totalWeight,
                width: weightedWidth / totalWeight,
                height: weightedHeight / totalWeight,
                centerX: weightedCenterX / totalWeight,
                centerY: weightedCenterY / totalWeight,
                mergedCount: group.length,
                originalIndices: group.map(b => b.index || b.originalIndex)
            });
        } else {
            // 没有重叠，直接使用原框
            merged.push({
                ...currentBox,
                index: merged.length,
                originalIndex: currentBox.index
            });
        }
    }
    
    // 调试：打印合并结果
    if (DEBUG_TRACKING) {
        const mergedTotalArea = merged.reduce((sum, box) => sum + box.width * box.height, 0);
        const areaChangeRatio = mergedTotalArea / originalTotalArea;
        if (areaChangeRatio > 1.2 || merged.some(b => b.mergedCount > 1)) {
            console.log(`[合并] 输入${sortedBoxes.length}个框 -> 输出${merged.length}个框, 总面积变化=${areaChangeRatio.toFixed(2)}x, 合并框数=${merged.filter(b => b.mergedCount > 1).length}`);
        }
    }
    
    return merged;
}

// 计算两个框的中心点距离
function calculateCenterDistance(box1, box2) {
    const dx = box1.centerX - box2.centerX;
    const dy = box1.centerY - box2.centerY;
    return Math.sqrt(dx * dx + dy * dy);
}

// 检查候选框是否异常
function isBoxAnomalous(oldBox, newBox) {
    if (!oldBox) {
        return false; // 第一帧，不检查异常
    }
    
    // 计算面积变化比例
    const oldArea = oldBox.width * oldBox.height;
    const newArea = newBox.width * newBox.height;
    const areaRatio = newArea / oldArea;
    
    // 计算宽高变化比例
    const wRatio = newBox.width / oldBox.width;
    const hRatio = newBox.height / oldBox.height;
    
    // 计算中心点距离
    const centerDist = calculateCenterDistance(oldBox, newBox);
    
    // 检查面积变化
    if (areaRatio > AREA_RATIO_MAX || areaRatio < AREA_RATIO_MIN) {
        if (DEBUG_TRACKING) {
            console.log(`[异常门控] 面积变化异常: area_ratio=${areaRatio.toFixed(2)} (阈值: ${AREA_RATIO_MIN}~${AREA_RATIO_MAX})`);
        }
        return { anomalous: true, reason: 'area_jump', areaRatio, wRatio, hRatio, centerDist };
    }
    
    // 检查宽高变化
    if (wRatio > SIZE_RATIO_MAX || wRatio < SIZE_RATIO_MIN || 
        hRatio > SIZE_RATIO_MAX || hRatio < SIZE_RATIO_MIN) {
        if (DEBUG_TRACKING) {
            console.log(`[异常门控] 宽高变化异常: w_ratio=${wRatio.toFixed(2)}, h_ratio=${hRatio.toFixed(2)} (阈值: ${SIZE_RATIO_MIN}~${SIZE_RATIO_MAX})`);
        }
        return { anomalous: true, reason: 'size_jump', areaRatio, wRatio, hRatio, centerDist };
    }
    
    // 检查中心点跳变（根据分辨率动态调整阈值）
    const centerJumpMax = getCenterJumpMax();
    if (centerDist > centerJumpMax) {
        if (DEBUG_TRACKING) {
            console.log(`[异常门控] 中心点跳变异常: center_dist=${centerDist.toFixed(1)} (阈值: ${centerJumpMax})`);
        }
        return { anomalous: true, reason: 'center_jump', areaRatio, wRatio, hRatio, centerDist };
    }
    
    return { anomalous: false, areaRatio, wRatio, hRatio, centerDist };
}

// 使用EMA平滑框的坐标和大小（位置和尺寸分别使用不同的EMA系数）
// 包含严格的尺寸限速（每帧最多5%变化）
function smoothBoxWithEMA(oldBox, newBox, alphaPos, alphaSize) {
    if (!oldBox) {
        return { ...newBox };
    }
    
    // 尺寸限速：每帧最多5%变化（更严格的限速）
    let clampedWidth = newBox.width;
    let clampedHeight = newBox.height;
    
    if (oldBox.width > 0 && oldBox.height > 0) {
        // 使用更严格的限速：5% per frame
        clampedWidth = Math.max(
            oldBox.width * SIZE_RATE_LIMIT_MIN,
            Math.min(oldBox.width * SIZE_RATE_LIMIT_MAX, newBox.width)
        );
        clampedHeight = Math.max(
            oldBox.height * SIZE_RATE_LIMIT_MIN,
            Math.min(oldBox.height * SIZE_RATE_LIMIT_MAX, newBox.height)
        );
    }
    
    // 位置使用alphaPos，尺寸使用alphaSize（更小的系数，更稳定）
    return {
        index: newBox.index !== undefined ? newBox.index : oldBox.index,
        id: newBox.id || oldBox.id,
        class_name: newBox.class_name || oldBox.class_name,
        confidence: alphaPos * newBox.confidence + (1 - alphaPos) * oldBox.confidence,
        x: alphaPos * newBox.x + (1 - alphaPos) * oldBox.x,
        y: alphaPos * newBox.y + (1 - alphaPos) * oldBox.y,
        width: alphaSize * clampedWidth + (1 - alphaSize) * oldBox.width,
        height: alphaSize * clampedHeight + (1 - alphaSize) * oldBox.height,
        centerX: alphaPos * newBox.centerX + (1 - alphaPos) * oldBox.centerX,
        centerY: alphaPos * newBox.centerY + (1 - alphaPos) * oldBox.centerY
    };
}

// 多框融合：对高IoU的框进行加权平均
function fuseHighIOUBoxes(selectedBox, currentBoxes) {
    const highIOUBoxes = [];
    
    // 找出所有与选中框IoU较高的框
    for (const box of currentBoxes) {
        const iou = calculateIOU(selectedBox, box);
        if (iou > HIGH_IOU_THRESHOLD) {
            highIOUBoxes.push({ box, iou, score: box.confidence });
        }
    }
    
    if (highIOUBoxes.length === 0) {
        return null;
    }
    
    // 按score权重进行加权平均
    let totalWeight = 0;
    let weightedX = 0, weightedY = 0, weightedWidth = 0, weightedHeight = 0;
    let weightedCenterX = 0, weightedCenterY = 0;
    let weightedConfidence = 0;
    let class_name = '';
    let id = null;
    
    for (const item of highIOUBoxes) {
        const weight = item.score; // 使用置信度作为权重
        totalWeight += weight;
        weightedX += item.box.x * weight;
        weightedY += item.box.y * weight;
        weightedWidth += item.box.width * weight;
        weightedHeight += item.box.height * weight;
        weightedCenterX += item.box.centerX * weight;
        weightedCenterY += item.box.centerY * weight;
        weightedConfidence += item.box.confidence * weight;
        
        if (!class_name) class_name = item.box.class_name;
        if (!id) id = item.box.id;
    }
    
    if (totalWeight === 0) {
        return null;
    }
    
    return {
        index: selectedBox.index,
        id: id,
        class_name: class_name,
        confidence: weightedConfidence / totalWeight,
        x: weightedX / totalWeight,
        y: weightedY / totalWeight,
        width: weightedWidth / totalWeight,
        height: weightedHeight / totalWeight,
        centerX: weightedCenterX / totalWeight,
        centerY: weightedCenterY / totalWeight
    };
}

// 关联当前帧的检测框与选中的目标
function associateBoxWithTrack(currentBoxes) {
    if (currentBoxes.length === 0) {
        // 没有检测框，增加漏检计数
        selectedTrack.missCount++;
        
        // 如果漏检超过阈值，清除选中目标
        if (selectedTrack.missCount > MAX_MISS_FRAMES) {
            selectedTrack.active = false;
            selectedTrack.lastBox = null;
            selectedTrack.smoothBox = null;
            return null;
        }
        
        // 否则继续使用上一帧的平滑框
        return selectedTrack.smoothBox;
    }
    
    // 如果有选中的目标，尝试关联
    if (selectedTrack.active && selectedTrack.lastBox) {
        let bestMatch = null;
        let bestIOU = 0;
        let bestDistance = Infinity;
        let useIOU = false;
        
        // 策略1：选择最佳匹配框（考虑IoU和尺寸稳定性）
        for (const box of currentBoxes) {
            const iou = calculateIOU(selectedTrack.lastBox, box);
            
            // 计算尺寸稳定性评分
            const oldArea = selectedTrack.lastBox.width * selectedTrack.lastBox.height;
            const newArea = box.width * box.height;
            const areaRatio = newArea / oldArea;
            const wRatio = box.width / selectedTrack.lastBox.width;
            const hRatio = box.height / selectedTrack.lastBox.height;
            
            // 尺寸稳定性惩罚：|log(area_ratio)| + |w_ratio-1| + |h_ratio-1|
            const sizeStabilityPenalty = SIZE_STABILITY_LAMBDA * (
                Math.abs(Math.log(areaRatio)) + 
                Math.abs(wRatio - 1) + 
                Math.abs(hRatio - 1)
            );
            
            // 综合评分：IoU - 尺寸稳定性惩罚
            const stabilityScore = iou - sizeStabilityPenalty;
            
            // 选择综合评分最高的框（优先IoU高且尺寸稳定的框）
            if (stabilityScore > bestIOU || (stabilityScore === bestIOU && iou > bestIOU)) {
                bestIOU = iou;
                bestMatch = box;
                useIOU = true;
            }
        }
        
        // 如果IoU低于IOU_MIN，直接判定"无匹配"（进入miss），不要用距离兜底
        if (bestIOU < IOU_MIN) {
            if (DEBUG_TRACKING) {
                console.log(`[关联] IoU过低，判定无匹配: IoU=${bestIOU.toFixed(3)} (阈值: ${IOU_MIN})`);
            }
            // 增加漏检计数
            selectedTrack.missCount++;
            
            // 如果漏检超过阈值，清除选中目标
            if (selectedTrack.missCount > MAX_MISS_FRAMES) {
                selectedTrack.active = false;
                selectedTrack.lastBox = null;
                selectedTrack.smoothBox = null;
                return null;
            }
            
            // 否则继续使用上一帧的平滑框
            return selectedTrack.smoothBox;
        }
        
        // 如果IoU在IOU_MIN和IOU_THRESHOLD之间，使用中心点距离作为兜底，但必须通过异常检查
        if (bestIOU < IOU_THRESHOLD && bestIOU >= IOU_MIN) {
            // 使用距离兜底，但需要检查异常
            let distanceMatch = null;
            let distanceBestDistance = Infinity;
            
            for (const box of currentBoxes) {
                const distance = calculateCenterDistance(selectedTrack.lastBox, box);
                if (distance < distanceBestDistance) {
                    distanceBestDistance = distance;
                    distanceMatch = box;
                }
            }
            
            // 对距离兜底的框进行异常检查
            if (distanceMatch) {
                const anomalyCheck = isBoxAnomalous(selectedTrack.lastBox, distanceMatch);
                if (anomalyCheck.anomalous) {
                    if (DEBUG_TRACKING) {
                        const iou = calculateIOU(selectedTrack.lastBox, distanceMatch);
                        const centerJumpMax = getCenterJumpMax();
                        console.log(`[关联] 距离兜底框异常，拒绝更新: strategy=gate_reject, reason=${anomalyCheck.reason}, IoU=${iou.toFixed(3)}, center_dist=${anomalyCheck.centerDist.toFixed(1)} (阈值: ${centerJumpMax}), area_ratio=${anomalyCheck.areaRatio.toFixed(2)} (阈值: ${AREA_RATIO_MIN}~${AREA_RATIO_MAX}), w_ratio=${anomalyCheck.wRatio.toFixed(2)} (阈值: ${SIZE_RATIO_MIN}~${SIZE_RATIO_MAX}), h_ratio=${anomalyCheck.hRatio.toFixed(2)} (阈值: ${SIZE_RATIO_MIN}~${SIZE_RATIO_MAX})`);
                    }
                    // 增加异常计数
                    selectedTrack.missCount++;
                    
                    // 如果连续异常超过阈值，清除选中目标
                    if (selectedTrack.missCount > MAX_ANOMALY_FRAMES) {
                        if (DEBUG_TRACKING) {
                            console.log(`[关联] 连续异常超过阈值(${MAX_ANOMALY_FRAMES}帧)，释放选中目标`);
                        }
                        selectedTrack.active = false;
                        selectedTrack.lastBox = null;
                        selectedTrack.smoothBox = null;
                        return null;
                    }
                    
                    // 否则继续使用上一帧的平滑框
                    return selectedTrack.smoothBox;
                }
                // 通过异常检查，使用距离匹配的框
                bestMatch = distanceMatch;
                useIOU = false;
            } else {
                // 没有找到距离匹配的框，进入miss
                selectedTrack.missCount++;
                if (selectedTrack.missCount > MAX_MISS_FRAMES) {
                    selectedTrack.active = false;
                    selectedTrack.lastBox = null;
                    selectedTrack.smoothBox = null;
                    return null;
                }
                return selectedTrack.smoothBox;
            }
        }
        
        // 此时 bestMatch 一定存在（要么是IoU匹配，要么是距离兜底且通过异常检查）
        if (bestMatch) {
            // 对匹配的框进行异常检查（尺寸/面积异常门控）
            const anomalyCheck = isBoxAnomalous(selectedTrack.lastBox, bestMatch);
            
            if (anomalyCheck.anomalous) {
                // 拒绝更新，打印详细调试信息
                if (DEBUG_TRACKING) {
                    const iou = calculateIOU(selectedTrack.lastBox, bestMatch);
                    const centerDist = calculateCenterDistance(selectedTrack.lastBox, bestMatch);
                    const centerJumpMax = getCenterJumpMax();
                    console.log(`[关联] 匹配框异常，拒绝更新: strategy=gate_reject, reason=${anomalyCheck.reason}, IoU=${iou.toFixed(3)}, center_dist=${centerDist.toFixed(1)} (阈值: ${centerJumpMax}), area_ratio=${anomalyCheck.areaRatio.toFixed(2)} (阈值: ${AREA_RATIO_MIN}~${AREA_RATIO_MAX}), w_ratio=${anomalyCheck.wRatio.toFixed(2)} (阈值: ${SIZE_RATIO_MIN}~${SIZE_RATIO_MAX}), h_ratio=${anomalyCheck.hRatio.toFixed(2)} (阈值: ${SIZE_RATIO_MIN}~${SIZE_RATIO_MAX})`);
                }
                // 增加异常计数（miss_count += 1）
                selectedTrack.missCount++;
                
                // 如果连续异常超过阈值，清除选中目标
                if (selectedTrack.missCount > MAX_ANOMALY_FRAMES) {
                    if (DEBUG_TRACKING) {
                        console.log(`[关联] 连续异常超过阈值(${MAX_ANOMALY_FRAMES}帧)，释放选中目标`);
                    }
                    selectedTrack.active = false;
                    selectedTrack.lastBox = null;
                    selectedTrack.smoothBox = null;
                    return null;
                }
                
                // 否则继续使用上一帧的平滑框（不更新EMA）
                return selectedTrack.smoothBox;
            }
            
            // 通过异常检查，重置漏检计数
            selectedTrack.missCount = 0;
            
            // 多框融合：如果有多个高IoU的框，进行融合
            const fusedBox = fuseHighIOUBoxes(selectedTrack.lastBox, currentBoxes);
            let matchedBox = fusedBox || bestMatch;
            
            // 对融合后的框也进行异常检查
            if (fusedBox) {
                const fusedAnomalyCheck = isBoxAnomalous(selectedTrack.lastBox, fusedBox);
                if (fusedAnomalyCheck.anomalous) {
                    if (DEBUG_TRACKING) {
                        console.log(`[关联] 融合框异常，使用单个匹配框: reason=${fusedAnomalyCheck.reason}, area_ratio=${fusedAnomalyCheck.areaRatio.toFixed(2)}`);
                    }
                    // 使用单个匹配框而不是融合框
                    matchedBox = bestMatch;
                    // 单个框已经通过异常检查（在之前检查过），所以可以直接使用
                }
            }
            
            // 连续确认机制：检查是否需要连续确认尺寸变化
            const oldArea = selectedTrack.lastBox.width * selectedTrack.lastBox.height;
            const newArea = matchedBox.width * matchedBox.height;
            const areaRatio = newArea / oldArea;
            const wRatio = matchedBox.width / selectedTrack.lastBox.width;
            const hRatio = matchedBox.height / selectedTrack.lastBox.height;
            const iou = calculateIOU(selectedTrack.lastBox, matchedBox);
            
            // 判断是否有明显的尺寸变化趋势
            const hasSizeIncrease = areaRatio > SIZE_CHANGE_THRESHOLD || 
                                   wRatio > SIZE_CHANGE_RATIO_THRESHOLD || 
                                   hRatio > SIZE_CHANGE_RATIO_THRESHOLD;
            const hasSizeDecrease = areaRatio < (1 / SIZE_CHANGE_THRESHOLD) || 
                                   wRatio < (1 / SIZE_CHANGE_RATIO_THRESHOLD) || 
                                   hRatio < (1 / SIZE_CHANGE_RATIO_THRESHOLD);
            
            let strategy = 'accept'; // 默认接受
            let finalBox = matchedBox;
            
            if ((hasSizeIncrease || hasSizeDecrease) && iou >= SIZE_CHANGE_CONFIRM_IOU) {
                // 检测到明显的尺寸变化，需要连续确认
                const newDirection = hasSizeIncrease ? 1 : -1;
                
                if (selectedTrack.sizeChangePending > 0 && 
                    selectedTrack.sizeChangeDirection === newDirection &&
                    selectedTrack.pendingBox) {
                    // 继续确认中，检查是否与待确认框一致
                    const pendingIOU = calculateIOU(selectedTrack.pendingBox, matchedBox);
                    if (pendingIOU > SIZE_CHANGE_CONFIRM_IOU) {
                        selectedTrack.sizeChangePending++;
                        
                        if (selectedTrack.sizeChangePending >= SIZE_CHANGE_CONFIRM_FRAMES) {
                            // 连续确认完成，接受新尺寸
                            strategy = 'accept_after_k';
                            finalBox = matchedBox;
                            // 重置待确认状态
                            selectedTrack.sizeChangePending = 0;
                            selectedTrack.sizeChangeDirection = 0;
                            selectedTrack.pendingBox = null;
                            
                            if (DEBUG_TRACKING) {
                                console.log(`[连续确认] 连续${SIZE_CHANGE_CONFIRM_FRAMES}帧确认完成，接受尺寸变化: area_ratio=${areaRatio.toFixed(2)}, w_ratio=${wRatio.toFixed(2)}, h_ratio=${hRatio.toFixed(2)}`);
                            }
                        } else {
                            // 继续等待确认
                            strategy = 'pending_wait';
                            finalBox = selectedTrack.lastBox; // 保持旧框
                            
                            if (DEBUG_TRACKING) {
                                console.log(`[连续确认] 待确认中 (${selectedTrack.sizeChangePending}/${SIZE_CHANGE_CONFIRM_FRAMES}): area_ratio=${areaRatio.toFixed(2)}, IoU=${iou.toFixed(3)}`);
                            }
                        }
                    } else {
                        // 待确认框不一致，重置
                        strategy = 'pending_reset';
                        selectedTrack.sizeChangePending = 0;
                        selectedTrack.sizeChangeDirection = 0;
                        selectedTrack.pendingBox = null;
                        finalBox = selectedTrack.lastBox;
                        
                        if (DEBUG_TRACKING) {
                            console.log(`[连续确认] 待确认框不一致，重置: pending_iou=${pendingIOU.toFixed(3)}`);
                        }
                    }
                } else {
                    // 开始新的待确认
                    strategy = 'pending_start';
                    selectedTrack.sizeChangePending = 1;
                    selectedTrack.sizeChangeDirection = newDirection;
                    selectedTrack.pendingBox = { ...matchedBox };
                    finalBox = selectedTrack.lastBox; // 保持旧框
                    
                    if (DEBUG_TRACKING) {
                        console.log(`[连续确认] 开始待确认 (1/${SIZE_CHANGE_CONFIRM_FRAMES}): area_ratio=${areaRatio.toFixed(2)}, direction=${newDirection > 0 ? '增大' : '减小'}, IoU=${iou.toFixed(3)}`);
                    }
                }
            } else {
                // 没有明显的尺寸变化，或者IoU不够，直接接受
                // 重置待确认状态
                if (selectedTrack.sizeChangePending > 0) {
                    strategy = 'pending_clear';
                    if (DEBUG_TRACKING) {
                        console.log(`[连续确认] 尺寸变化不明显或IoU不足，清除待确认状态: area_ratio=${areaRatio.toFixed(2)}, IoU=${iou.toFixed(3)}`);
                    }
                }
                selectedTrack.sizeChangePending = 0;
                selectedTrack.sizeChangeDirection = 0;
                selectedTrack.pendingBox = null;
            }
            
            // 使用EMA平滑（位置和尺寸分别使用不同的系数）
            // 注意：如果处于待确认状态，finalBox已经是lastBox，EMA不会改变尺寸
            // EMA内部已经包含尺寸限速（每帧最多5%变化）
            const smoothedBox = smoothBoxWithEMA(selectedTrack.lastBox, finalBox, EMA_ALPHA_POS, EMA_ALPHA_SIZE);
            
            // 调试输出（包含策略信息和所有关键指标）
            if (DEBUG_TRACKING) {
                const finalIOU = calculateIOU(selectedTrack.lastBox, matchedBox);
                const centerDist = calculateCenterDistance(selectedTrack.lastBox, matchedBox);
                const finalAreaRatio = (matchedBox.width * matchedBox.height) / (selectedTrack.lastBox.width * selectedTrack.lastBox.height);
                const finalWRatio = matchedBox.width / selectedTrack.lastBox.width;
                const finalHRatio = matchedBox.height / selectedTrack.lastBox.height;
                
                // 检查是否触发了限速
                const rateLimited = (finalBox.width !== matchedBox.width || finalBox.height !== matchedBox.height);
                const rateLimitInfo = rateLimited ? ' (已限速)' : '';
                
                console.log(`[关联] 更新: strategy=${strategy}${rateLimitInfo}, IoU=${finalIOU.toFixed(3)}, center_dist=${centerDist.toFixed(1)}, area_ratio=${finalAreaRatio.toFixed(2)}, w_ratio=${finalWRatio.toFixed(2)}, h_ratio=${finalHRatio.toFixed(2)}, 使用融合=${fusedBox !== null}, pending=${selectedTrack.sizeChangePending}`);
            }
            
            // 更新状态
            selectedTrack.lastBox = smoothedBox;
            selectedTrack.smoothBox = smoothedBox;
            
            return smoothedBox;
        } else {
            // 没有找到匹配的框，增加漏检计数
            selectedTrack.missCount++;
            
            // 漏检时重置连续确认状态
            if (selectedTrack.sizeChangePending > 0) {
                if (DEBUG_TRACKING) {
                    console.log(`[连续确认] 漏检，重置待确认状态`);
                }
                selectedTrack.sizeChangePending = 0;
                selectedTrack.sizeChangeDirection = 0;
                selectedTrack.pendingBox = null;
            }
            
            // 如果漏检超过阈值，清除选中目标
            if (selectedTrack.missCount > MAX_MISS_FRAMES) {
                selectedTrack.active = false;
                selectedTrack.lastBox = null;
                selectedTrack.smoothBox = null;
                selectedTrack.sizeChangePending = 0;
                selectedTrack.sizeChangeDirection = 0;
                selectedTrack.pendingBox = null;
                return null;
            }
            
            // 否则继续使用上一帧的平滑框
            return selectedTrack.smoothBox;
        }
    } else {
        // 没有选中的目标，选择第一个框作为新目标（或使用置信度最高的）
        // 注意：不使用score最大作为唯一条件，但可以作为初始选择的参考
        let initialBox = currentBoxes[0];
        if (currentBoxes.length > 1) {
            // 如果有多个框，选择置信度较高的，但这不是唯一条件
            initialBox = currentBoxes.reduce((best, box) => 
                box.confidence > best.confidence ? box : best
            );
        }
        
        // 初始化选中目标
        selectedTrack.active = true;
        selectedTrack.lastBox = { ...initialBox };
        selectedTrack.smoothBox = { ...initialBox };
        selectedTrack.missCount = 0;
        selectedTrack.sizeChangePending = 0;
        selectedTrack.sizeChangeDirection = 0;
        selectedTrack.pendingBox = null;
        
        if (DEBUG_TRACKING) {
            console.log(`[关联] 初始化新目标: x=${initialBox.x.toFixed(1)}, y=${initialBox.y.toFixed(1)}, w=${initialBox.width.toFixed(1)}, h=${initialBox.height.toFixed(1)}`);
        }
        
        return selectedTrack.smoothBox;
    }
}

// 处理ROS2检测结果
function handleDetections(detections) {
    // 检查detections中是否包含frame尺寸信息
    let detectedFrameWidth = null;
    let detectedFrameHeight = null;
    
    // 尝试从detections中获取frame尺寸（如果后端发送了frame_width/frame_height）
    if (detections && detections.length > 0) {
        // 检查第一个detection是否有frame信息（可能作为detection的属性或metadata）
        if (detections[0].frame_width && detections[0].frame_height) {
            detectedFrameWidth = detections[0].frame_width;
            detectedFrameHeight = detections[0].frame_height;
        }
        // 或者检查是否有全局的frame信息
        if (detections.frame_width && detections.frame_height) {
            detectedFrameWidth = detections.frame_width;
            detectedFrameHeight = detections.frame_height;
        }
    }
    
    // 如果检测到frame尺寸，进行断言和缩放处理
    if (detectedFrameWidth && detectedFrameHeight) {
        if (frameWidth !== detectedFrameWidth || frameHeight !== detectedFrameHeight) {
            if (DEBUG_COORD_SCALE) {
                console.log(`[坐标系] Frame尺寸变化: ${frameWidth}x${frameHeight} -> ${detectedFrameWidth}x${detectedFrameHeight}`);
            }
            frameWidth = detectedFrameWidth;
            frameHeight = detectedFrameHeight;
        }
        
        // 检查frame尺寸与canvas尺寸是否一致
        if (videoCanvas && videoCanvas.width > 0 && videoCanvas.height > 0) {
            if (detectedFrameWidth !== videoCanvas.width || detectedFrameHeight !== videoCanvas.height) {
                console.warn(`[坐标系警告] Frame尺寸(${detectedFrameWidth}x${detectedFrameHeight})与Canvas尺寸(${videoCanvas.width}x${videoCanvas.height})不一致！`);
                // 可以选择更新canvas尺寸或对bbox做二次缩放
                // 这里我们选择对bbox做二次缩放，保持canvas尺寸不变
            }
        }
    } else {
        // 如果没有检测到frame尺寸，使用canvas尺寸作为默认值
        if (videoCanvas && videoCanvas.width > 0 && videoCanvas.height > 0) {
            if (frameWidth !== videoCanvas.width || frameHeight !== videoCanvas.height) {
                if (DEBUG_COORD_SCALE) {
                    console.log(`[坐标系] 使用Canvas尺寸作为Frame尺寸: ${videoCanvas.width}x${videoCanvas.height}`);
                }
                frameWidth = videoCanvas.width;
                frameHeight = videoCanvas.height;
            }
        }
    }
    
    // 将ROS2的detections格式转换为前端使用的目标框格式
    let boxes = detections.map((detection, index) => {
        const bbox = detection.bbox;
        // ROS2的bbox使用center和size，需要转换为左上角坐标和宽高
        let centerX = bbox.center_x;
        let centerY = bbox.center_y;
        let width = bbox.size_x;
        let height = bbox.size_y;
        
        // 如果frame尺寸与canvas尺寸不一致，进行二次缩放
        if (frameWidth && frameHeight && videoCanvas && videoCanvas.width > 0 && videoCanvas.height > 0) {
            if (frameWidth !== videoCanvas.width || frameHeight !== videoCanvas.height) {
                const scaleX = videoCanvas.width / frameWidth;
                const scaleY = videoCanvas.height / frameHeight;
                centerX *= scaleX;
                centerY *= scaleY;
                width *= scaleX;
                height *= scaleY;
            }
        }
        
        return {
            index: index, // 添加索引，用于发送到后端
            id: detection.id,
            class_name: detection.class_name || 'shuttlecock',
            confidence: detection.confidence || 0,
            x: centerX - width / 2,  // 左上角x坐标（图像像素）
            y: centerY - height / 2, // 左上角y坐标（图像像素）
            width: width,             // 宽度（图像像素）
            height: height,           // 高度（图像像素）
            centerX: centerX,
            centerY: centerY
        };
    });
    
    // 合并重叠的框
    let mergedBoxes = mergeOverlappingBoxes(boxes);
    
    // 关联当前帧的检测框与选中的目标，并进行平滑处理
    const smoothedBox = associateBoxWithTrack(mergedBoxes);
    
    // 更新显示的框（始终显示平滑后的选中框）
    if (smoothedBox) {
        targetBoxes = [smoothedBox]; // 只显示选中的目标框
    } else {
        targetBoxes = []; // 没有选中的目标
    }
    
    // 更新交互覆盖层（仅用于显示检测框）
    drawInteractiveOverlay();
}

// 检查两个指示灯是否同时为绿色
function checkBothIndicatorsActive() {
    if (!detectionIndicator || !mousePressIndicator) {
        return false;
    }
    return detectionIndicator.classList.contains('active') && 
           mousePressIndicator.classList.contains('active');
}

// 根据鼠标位置查找并选中识别框
function selectBoxUnderMouse(u, v) {
    if (!targetBoxes || targetBoxes.length === 0) {
        return;
    }
    
    // 查找鼠标位置下方的识别框
    for (const box of targetBoxes) {
        const boxLeft = box.x;
        const boxTop = box.y;
        const boxRight = box.x + box.width;
        const boxBottom = box.y + box.height;
        
        // 检查鼠标是否在框内
        if (u >= boxLeft && u <= boxRight && v >= boxTop && v <= boxBottom) {
            // 选中该框
            const ballCenterU = box.centerX;
            const ballCenterV = box.centerY;
            
            console.log(`[双指示灯选中] 检测到两个指示灯同时为绿色，选中识别框，UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
            
            selectedBallBox.isSelected = true;
            selectedBallBox.u = ballCenterU;
            selectedBallBox.v = ballCenterV;
            selectedBallBox.box = box;
            selectedBallBox.centerU = ballCenterU;
            selectedBallBox.centerV = ballCenterV;
            
            // 重新绘制overlay以更新框的颜色
            drawInteractiveOverlay();
            
            // 立即发送UV坐标到后端
            if (ws && ws.readyState === WebSocket.OPEN) {
                sendUVCoordinateToBackend(ballCenterU, ballCenterV);
                console.log(`[双指示灯选中] 已自动发送UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
            } else {
                console.warn('[双指示灯选中] WebSocket未连接，无法发送UV坐标');
            }
            
            // 更新发送按钮状态
            if (sendBallUVBtn) {
                sendBallUVBtn.disabled = false;
                sendBallUVBtn.textContent = `已发送 (u:${ballCenterU.toFixed(1)}, v:${ballCenterV.toFixed(1)})`;
                sendBallUVBtn.classList.remove('btn-primary');
                sendBallUVBtn.classList.add('btn-success');
            }
            
            // 只选中第一个匹配的框
            break;
        }
    }
}

// 绘制交互覆盖层（仅用于显示检测框，不提供点击选择功能）
function drawInteractiveOverlay() {
    // 清除之前的覆盖层（但保留绿色点）
    clearSelection();
    
    if (!videoCanvas || !videoOverlay) {
        return;
    }
    
    // 在绘制识别框之前，先保存绿色点的状态
    const markerVisible = clickMarker.visible;
    const markerX = clickMarker.x;
    const markerY = clickMarker.y;
    
    if (!targetBoxes || targetBoxes.length === 0) {
        // 即使没有识别框，也要绘制绿色点
        if (markerVisible && markerX !== null && markerY !== null) {
            drawClickMarker();
        }
        return;
    }
    
    // 计算缩放比例：CSS显示尺寸 / 图像像素尺寸
    const rect = videoCanvas.getBoundingClientRect();
    const scaleX = rect.width / videoCanvas.width;
    const scaleY = rect.height / videoCanvas.height;
    
    // 确保videoOverlay的CSS尺寸严格跟随canvas的CSS显示尺寸
    // 注意：overlay使用position: absolute，相对于父容器定位，不需要设置left/top
    // 只需要设置width/height，让它覆盖整个canvas
    videoOverlay.style.width = rect.width + 'px';
    videoOverlay.style.height = rect.height + 'px';
    // 移除left和top的设置，避免滚动时位置跳变
    videoOverlay.style.left = '';
    videoOverlay.style.top = '';
    
    // 调试日志：每秒打印一次缩放信息
    const now = Date.now();
    if (DEBUG_COORD_SCALE && (now - lastScaleLogTime >= 1000)) {
        const dpr = window.devicePixelRatio || 1;
        console.log(`[坐标系调试] canvas尺寸: ${videoCanvas.width}x${videoCanvas.height}, CSS尺寸: ${rect.width.toFixed(1)}x${rect.height.toFixed(1)}, devicePixelRatio: ${dpr}, scaleX: ${scaleX.toFixed(3)}, scaleY: ${scaleY.toFixed(3)}`);
        if (targetBoxes.length > 0) {
            const box = targetBoxes[0];
            const scaledWidth = box.width * scaleX;
            const scaledHeight = box.height * scaleY;
            console.log(`[坐标系调试] bbox原始: ${box.width.toFixed(1)}x${box.height.toFixed(1)}, 缩放后: ${scaledWidth.toFixed(1)}x${scaledHeight.toFixed(1)}`);
        }
        lastScaleLogTime = now;
    }
    
    // 在覆盖层上绘制检测框（仅显示，不可点击）
    // 必须使用缩放后的坐标（CSS像素）
    targetBoxes.forEach((box, index) => {
        const boxElement = document.createElement('div');
        boxElement.className = 'target-box';
        
        // 检测鼠标是否悬停在框内（在绘制前检测）
        let isMouseHovering = false;
        if (currentMousePosition.valid && currentMousePosition.u !== null && currentMousePosition.v !== null) {
            const mouseU = currentMousePosition.u;
            const mouseV = currentMousePosition.v;
            const boxLeft = box.x;
            const boxTop = box.y;
            const boxRight = box.x + box.width;
            const boxBottom = box.y + box.height;
            
            // 检查鼠标是否在框内
            if (mouseU >= boxLeft && mouseU <= boxRight && mouseV >= boxTop && mouseV <= boxBottom) {
                isMouseHovering = true;
            }
        }
        
        // 检查当前框是否被选中（通过中心坐标匹配）
        const isBoxSelected = selectedBallBox.isSelected && 
                             selectedBallBox.centerU !== null && 
                             selectedBallBox.centerV !== null &&
                             Math.abs(box.centerX - selectedBallBox.centerU) < 1 && 
                             Math.abs(box.centerY - selectedBallBox.centerV) < 1;
        
        // 根据选中状态或鼠标悬停状态设置框的颜色
        // 优先级：选中状态 > 鼠标悬停状态
        if (isBoxSelected) {
            // 被选中：绿色框常驻显示
            boxElement.style.borderColor = '#00ff00'; // 绿色
            boxElement.style.backgroundColor = 'rgba(0, 255, 0, 0.2)'; // 绿色半透明背景（更明显）
            boxElement.classList.add('selected'); // 添加选中类
        } else if (isMouseHovering) {
            // 鼠标悬停：绿色
            boxElement.style.borderColor = '#00ff00'; // 绿色
            boxElement.style.backgroundColor = 'rgba(0, 255, 0, 0.15)'; // 绿色半透明背景
            boxElement.classList.remove('selected'); // 移除选中类
        } else {
            // 默认：红色
            boxElement.style.borderColor = '#ff4444'; // 红色
            boxElement.style.backgroundColor = 'rgba(255, 0, 0, 0.1)'; // 红色半透明背景
            boxElement.classList.remove('selected'); // 移除选中类
        }
        
        // 应用缩放：图像像素 -> CSS像素
        const scaledX = box.x * scaleX;
        const scaledY = box.y * scaleY;
        const scaledWidth = box.width * scaleX;
        const scaledHeight = box.height * scaleY;
        
        boxElement.style.left = scaledX + 'px';
        boxElement.style.top = scaledY + 'px';
        boxElement.style.width = scaledWidth + 'px';
        boxElement.style.height = scaledHeight + 'px';
        
        const mergedInfo = box.mergedCount ? ` (合并了${box.mergedCount}个)` : '';
        boxElement.title = `点击发送球头UV坐标 - ${box.class_name} (置信度: ${(box.confidence * 100).toFixed(1)}%)${mergedInfo}`;
        boxElement.dataset.index = index;
        boxElement.dataset.centerU = box.centerX; // 存储中心U坐标，用于备用检测
        boxElement.dataset.centerV = box.centerY; // 存储中心V坐标，用于备用检测
        
        // 确保boxElement可以接收所有鼠标事件
        boxElement.style.pointerEvents = 'auto';
        boxElement.style.cursor = 'pointer';
        boxElement.style.userSelect = 'none'; // 防止文本选择
        
        // 添加鼠标进入事件，将指示灯变为绿色
        boxElement.addEventListener('mouseenter', () => {
            if (detectionIndicator) {
                detectionIndicator.classList.add('active');
            }
        });
        
        // 添加鼠标移动事件，确保在选择框上也能显示坐标（不阻止冒泡）
        boxElement.addEventListener('mousemove', (e) => {
            // 不阻止事件冒泡，让坐标显示功能正常工作
            const rect = videoCanvas.getBoundingClientRect();
            const mouseX = e.clientX - rect.left;  // CSS像素
            const mouseY = e.clientY - rect.top;    // CSS像素
            
            // 确保坐标在画布范围内（使用CSS像素范围）
            const clampedX = Math.max(0, Math.min(mouseX, rect.width));
            const clampedY = Math.max(0, Math.min(mouseY, rect.height));
            
            // 映射到图像像素坐标
            const scaleX = rect.width / videoCanvas.width;
            const scaleY = rect.height / videoCanvas.height;
            const u = clampedX / scaleX;
            const v = clampedY / scaleY;
            
            // 更新全局鼠标位置
            currentMousePosition.u = u;
            currentMousePosition.v = v;
            currentMousePosition.valid = true;
            
            // 确保指示灯为绿色（鼠标在识别框上）
            if (detectionIndicator) {
                detectionIndicator.classList.add('active');
            }
            
            // 重新绘制overlay以更新框的颜色
            drawInteractiveOverlay();
            
            // 始终显示鼠标位置的2D坐标（u, v），优先级最高
            showCoordTooltip(e.clientX, e.clientY, u, v);
        });
        
        // 添加鼠标离开事件，更新框的颜色并将指示灯变回红色
        boxElement.addEventListener('mouseleave', (e) => {
            // 清除鼠标位置或标记为无效
            currentMousePosition.valid = false;
            // 将指示灯变回红色
            if (detectionIndicator) {
                detectionIndicator.classList.remove('active');
            }
            // 如果鼠标在识别框上按下后移出，也要更新鼠标按下指示灯
            // 检查鼠标按钮是否按下（buttons 属性：1=左键，2=右键，4=中键）
            if (e.buttons === 0 && mousePressIndicator) {
                // 鼠标已松开，确保指示灯为红色
                mousePressIndicator.classList.remove('active');
            }
            // 重新绘制overlay以更新框的颜色
            drawInteractiveOverlay();
        });
        
        // 确保boxElement可以接收点击事件
        boxElement.style.pointerEvents = 'auto';
        boxElement.style.cursor = 'pointer';
        
        // 添加点击事件，选中球头框并立即发送UV坐标
        boxElement.addEventListener('click', (e) => {
            e.stopPropagation(); // 阻止事件冒泡，避免触发canvas的点击事件
            e.preventDefault(); // 阻止默认行为
            
            // 获取球头中心的UV坐标
            const ballCenterU = box.centerX;
            const ballCenterV = box.centerY;
            
            console.log(`[球头框点击] 检测到点击，UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
            
            // 选中该框（点击框内即选中，不需要判断是否已选中）
            selectedBallBox.isSelected = true;
            selectedBallBox.u = ballCenterU;
            selectedBallBox.v = ballCenterV;
            selectedBallBox.box = box;
            selectedBallBox.centerU = ballCenterU;
            selectedBallBox.centerV = ballCenterV;
            console.log(`[球头框点击] 已选中，绿色框常驻显示`);
            
            // 重新绘制overlay以更新框的颜色
            drawInteractiveOverlay();
            
            // 立即发送UV坐标到后端
            if (ws && ws.readyState === WebSocket.OPEN) {
                sendUVCoordinateToBackend(ballCenterU, ballCenterV);
                console.log(`[球头框点击] 已自动发送UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
            } else {
                console.warn('[球头框点击] WebSocket未连接，无法发送UV坐标');
                alert('WebSocket未连接，请先连接服务器');
            }
            
            // 更新发送按钮状态
            if (sendBallUVBtn) {
                sendBallUVBtn.disabled = false;
                sendBallUVBtn.textContent = `已发送 (u:${ballCenterU.toFixed(1)}, v:${ballCenterV.toFixed(1)})`;
                sendBallUVBtn.classList.remove('btn-primary');
                sendBallUVBtn.classList.add('btn-success');
            }
        });
        
        // 添加鼠标按下事件作为备用（提高点击成功率）
        boxElement.addEventListener('mousedown', (e) => {
            e.stopPropagation();
            // 在识别框上按下鼠标时，也要更新鼠标按下指示灯
            if (mousePressIndicator) {
                mousePressIndicator.classList.add('active');
            }
            
            // 检查两个指示灯是否同时为绿色（鼠标在识别框上且按下）
            // 注意：此时 detectionIndicator 应该已经是 active（因为鼠标在识别框上）
            // mousePressIndicator 刚刚被设置为 active
            const bothIndicatorsActive = checkBothIndicatorsActive();
            if (bothIndicatorsActive && targetBoxes && targetBoxes.length > 0) {
                // 获取鼠标位置（图像像素坐标）
                const rect = videoCanvas.getBoundingClientRect();
                const mouseX = e.clientX - rect.left;  // CSS像素
                const mouseY = e.clientY - rect.top;    // CSS像素
                
                // 映射到图像像素坐标
                const scaleX = rect.width / videoCanvas.width;
                const scaleY = rect.height / videoCanvas.height;
                const u = mouseX / scaleX;
                const v = mouseY / scaleY;
                
                // 查找鼠标位置下方的识别框并选中
                // 由于鼠标已经在识别框上，直接选中当前框
                const ballCenterU = box.centerX;
                const ballCenterV = box.centerY;
                
                console.log(`[双指示灯选中] 检测到两个指示灯同时为绿色，选中识别框，UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
                
                selectedBallBox.isSelected = true;
                selectedBallBox.u = ballCenterU;
                selectedBallBox.v = ballCenterV;
                selectedBallBox.box = box;
                selectedBallBox.centerU = ballCenterU;
                selectedBallBox.centerV = ballCenterV;
                
                // 重新绘制overlay以更新框的颜色
                drawInteractiveOverlay();
                
                // 立即发送UV坐标到后端
                if (ws && ws.readyState === WebSocket.OPEN) {
                    sendUVCoordinateToBackend(ballCenterU, ballCenterV);
                    console.log(`[双指示灯选中] 已自动发送UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
                } else {
                    console.warn('[双指示灯选中] WebSocket未连接，无法发送UV坐标');
                }
                
                // 更新发送按钮状态
                if (sendBallUVBtn) {
                    sendBallUVBtn.disabled = false;
                    sendBallUVBtn.textContent = `已发送 (u:${ballCenterU.toFixed(1)}, v:${ballCenterV.toFixed(1)})`;
                    sendBallUVBtn.classList.remove('btn-primary');
                    sendBallUVBtn.classList.add('btn-success');
                }
            }
        });
        
        // 添加鼠标松开事件，更新鼠标按下指示灯
        boxElement.addEventListener('mouseup', (e) => {
            e.stopPropagation();
            // 在识别框上松开鼠标时，也要更新鼠标按下指示灯
            if (mousePressIndicator) {
                mousePressIndicator.classList.remove('active');
            }
        });
        
        // 注意：悬停效果使用CSS的:hover伪类实现，避免元素重新创建时闪烁
        
        // 添加索引标签
        const label = document.createElement('span');
        label.className = 'target-label';
        label.textContent = index + 1;
        if (box.mergedCount) {
            label.textContent += `(${box.mergedCount})`;
        }
        boxElement.appendChild(label);
        
        videoOverlay.appendChild(boxElement);
    });
    
    // 在绘制完识别框后，重新绘制绿色点（确保绿色点显示在最上层）
    if (markerVisible && markerX !== null && markerY !== null) {
        drawClickMarker();
    }
}

// 兼容旧函数名
function drawTargetBoxes() {
    drawInteractiveOverlay();
}

// 清除选择覆盖层（但保留绿色点）
function clearSelection() {
    // 保存绿色点的状态
    const markerVisible = clickMarker.visible;
    const markerX = clickMarker.x;
    const markerY = clickMarker.y;
    
    // 清除overlay内容
    videoOverlay.innerHTML = '';
    
    // 恢复绿色点（如果存在）
    if (markerVisible && markerX !== null && markerY !== null) {
        clickMarker.visible = markerVisible;
        clickMarker.x = markerX;
        clickMarker.y = markerY;
        // 绿色点会在drawInteractiveOverlay或drawClickMarker中重新绘制
    }
    
    // 清除选中的球头框
    selectedBallBox.u = null;
    selectedBallBox.v = null;
    selectedBallBox.box = null;
    // 重置发送按钮状态
    if (sendBallUVBtn) {
        sendBallUVBtn.disabled = true;
        sendBallUVBtn.textContent = '发送球头UV坐标';
        sendBallUVBtn.classList.remove('btn-success');
        sendBallUVBtn.classList.add('btn-primary');
    }
}


// 更新按钮状态
function updateButtonStates() {
    // 启动按钮：连接后即可使用
    startBtn.disabled = !isConnected;
    
    // 停止按钮：未连接时禁用，连接后但未启动任务时也禁用
    // 只有在任务启动后才会被启用（通过motion_started消息）
    if (!isConnected) {
        stopBtn.disabled = true;
    }
    // 注意：如果已连接但任务未启动，停止按钮应该保持禁用
    // 这个状态由motion_started/motion_stopped消息控制
}

// 启动视频显示
function startVideoDisplay() {
    // 视频流现在通过WebSocket实时接收，不需要模拟
    // 这个函数保留用于向后兼容，但实际视频流由handleServerMessage处理
    console.log('视频显示已启动，等待服务器发送视频帧...');
    
    // 如果摄像头未运行，显示等待提示
    if (!isCameraRunning) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, videoCanvas.width, videoCanvas.height);
        ctx.fillStyle = '#fff';
        ctx.font = '20px Arial';
        ctx.textAlign = 'center';
        ctx.fillText('等待视频流...', videoCanvas.width / 2, videoCanvas.height / 2);
    }
}

// 查找鼠标位置最近的3D坐标点（用于点击发送）
function findNearestCoordinate(mouseX, mouseY) {
    const threshold = 20; // 像素阈值，20像素内认为匹配
    let nearest = null;
    let minDistance = Infinity;
    
    // 检查所有坐标点
    const points = ['centroid', 'tip', 'head'];
    for (const pointType of points) {
        const coord = coordinateData[pointType];
        if (coord.u !== null && coord.v !== null && 
            coord.x !== null && coord.y !== null && coord.z !== null) {
            const distance = Math.sqrt(
                Math.pow(mouseX - coord.u, 2) + Math.pow(mouseY - coord.v, 2)
            );
            if (distance < minDistance && distance <= threshold) {
                minDistance = distance;
                nearest = {
                    type: pointType,
                    x: coord.x,
                    y: coord.y,
                    z: coord.z,
                    u: coord.u,
                    v: coord.v
                };
            }
        }
    }
    
    return nearest;
}

// 创建坐标显示工具提示
function createCoordTooltip() {
    if (coordTooltip) {
        return coordTooltip;
    }
    
    coordTooltip = document.createElement('div');
    coordTooltip.id = 'coordTooltip';
    coordTooltip.style.cssText = `
        position: fixed;
        background: rgba(0, 0, 0, 0.9);
        color: white;
        padding: 8px 12px;
        border-radius: 5px;
        font-size: 14px;
        font-family: monospace;
        pointer-events: none;
        z-index: 10000;
        display: none;
        white-space: nowrap;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
    `;
    document.body.appendChild(coordTooltip);
    return coordTooltip;
}

// 显示坐标工具提示（显示2D坐标 u, v）
function showCoordTooltip(mouseX, mouseY, u, v) {
    if (!coordTooltip) {
        createCoordTooltip();
    }
    
    // 显示鼠标在视频上的2D坐标（u, v）
    coordTooltip.textContent = `u:${u.toFixed(1)} v:${v.toFixed(1)}`;
    coordTooltip.style.display = 'block';
    
    // 使用固定定位，直接使用鼠标在页面中的位置
    coordTooltip.style.left = (mouseX + 15) + 'px';
    coordTooltip.style.top = (mouseY - 10) + 'px';
}

// 隐藏坐标工具提示
function hideCoordTooltip() {
    if (coordTooltip) {
        coordTooltip.style.display = 'none';
    }
}

// 绘制绿色点击标记点（在overlay上绘制，确保显示在最上层）
function drawClickMarker() {
    if (!clickMarker.visible || clickMarker.x === null || clickMarker.y === null) {
        // 如果不可见，清除overlay上的绿色点
        const existingMarker = document.getElementById('click-marker');
        if (existingMarker) {
            existingMarker.remove();
        }
        const existingLabel = document.getElementById('click-marker-label');
        if (existingLabel) {
            existingLabel.remove();
        }
        return;
    }
    
    if (!videoCanvas || !videoOverlay) {
        return;
    }
    
    const x = clickMarker.x;
    const y = clickMarker.y;
    
    // 计算缩放比例：CSS显示尺寸 / 图像像素尺寸
    const rect = videoCanvas.getBoundingClientRect();
    const scaleX = rect.width / videoCanvas.width;
    const scaleY = rect.height / videoCanvas.height;
    
    // 应用缩放：图像像素 -> CSS像素
    const scaledX = x * scaleX;
    const scaledY = y * scaleY;
    
    // 移除旧的绿色点（如果存在）
    const existingMarker = document.getElementById('click-marker');
    if (existingMarker) {
        existingMarker.remove();
    }
    const existingLabel = document.getElementById('click-marker-label');
    if (existingLabel) {
        existingLabel.remove();
    }
    
    // 创建绿色圆点元素
    const markerElement = document.createElement('div');
    markerElement.id = 'click-marker';
    markerElement.style.cssText = `
        position: absolute;
        left: ${scaledX}px;
        top: ${scaledY}px;
        width: 10px;
        height: 10px;
        background: #00ff00;
        border: 2px solid #ffffff;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        pointer-events: none;
        z-index: 1000;
        box-shadow: 0 0 10px rgba(0, 255, 0, 0.8);
    `;
    
    // 创建坐标标签元素
    const labelText = `u:${x.toFixed(1)} v:${y.toFixed(1)}`;
    const labelElement = document.createElement('div');
    labelElement.id = 'click-marker-label';
    labelElement.textContent = labelText;
    labelElement.style.cssText = `
        position: absolute;
        left: ${scaledX + 10}px;
        top: ${scaledY - 10}px;
        background: rgba(0, 0, 0, 0.8);
        color: #ffffff;
        padding: 4px 8px;
        border-radius: 4px;
        font-size: 12px;
        font-family: monospace;
        pointer-events: none;
        z-index: 1000;
        white-space: nowrap;
    `;
    
    videoOverlay.appendChild(markerElement);
    videoOverlay.appendChild(labelElement);
}

// 发送坐标到后端
function sendCoordinateToBackend(x, y, z) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        console.error('WebSocket未连接，无法发送坐标');
        alert('WebSocket未连接，请先连接服务器');
        return;
    }
    
    const message = {
        type: 'send_xyz',
        x: x,
        y: y,
        z: z
    };
    
    ws.send(JSON.stringify(message));
    console.log('已发送坐标到后端:', message);
    
    // 显示发送成功提示
    if (coordTooltip) {
        const originalText = coordTooltip.textContent;
        coordTooltip.textContent = '✓ 已发送';
        coordTooltip.style.background = 'rgba(40, 167, 69, 0.9)';
        setTimeout(() => {
            coordTooltip.textContent = originalText;
            coordTooltip.style.background = 'rgba(0, 0, 0, 0.8)';
        }, 1000);
    }
}

// 发送UV坐标到后端
function sendUVCoordinateToBackend(u, v) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        console.error('WebSocket未连接，无法发送坐标');
        alert('WebSocket未连接，请先连接服务器');
        return;
    }
    
    const message = {
        type: 'send_uv',
        u: u,
        v: v
    };
    
    ws.send(JSON.stringify(message));
    console.log('已发送UV坐标到后端:', message);
    
    // 隐藏绿色点
    clickMarker.visible = false;
    clickMarker.x = null;
    clickMarker.y = null;
    
    // 更新按钮状态
    if (sendLocationBtn) {
        sendLocationBtn.textContent = '已发送';
        sendLocationBtn.disabled = true;
        sendLocationBtn.classList.remove('btn-primary');
        sendLocationBtn.classList.add('btn-success');
    }
    
    // 重新绘制画布（清除绿色点）- 在下一帧绘制时自动清除
}

// 切换模式
function toggleMode() {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        console.error('WebSocket未连接，无法切换模式');
        alert('WebSocket未连接，请先连接服务器');
        return;
    }
    
    // 切换模式状态
    isAutoMode = !isAutoMode;
    
    // 更新按钮文本
    if (modeSwitchBtn) {
        if (isAutoMode) {
            modeSwitchBtn.textContent = '自动搜索模式';
            modeSwitchBtn.classList.remove('btn-warning');
            modeSwitchBtn.classList.add('btn-info');
        } else {
            modeSwitchBtn.textContent = '手动指定模式';
            modeSwitchBtn.classList.remove('btn-info');
            modeSwitchBtn.classList.add('btn-warning');
        }
    }
    
    // 发送模式切换消息到后端
    const message = {
        type: 'set_mode',
        mode: isAutoMode ? 'auto' : 'manual'
    };
    
    ws.send(JSON.stringify(message));
    console.log('已发送模式切换消息到后端:', message);
}

// 初始化视频画布的鼠标事件
function initVideoCanvasEvents() {
    if (!videoCanvas || !videoOverlay) {
        return;
    }
    
    // 鼠标移动事件处理函数（在canvas和overlay上都要监听）
    const handleMouseMove = (e) => {
        const rect = videoCanvas.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;  // CSS像素
        const mouseY = e.clientY - rect.top;    // CSS像素
        
        // 确保坐标在画布范围内（使用CSS像素范围）
        const clampedX = Math.max(0, Math.min(mouseX, rect.width));
        const clampedY = Math.max(0, Math.min(mouseY, rect.height));
        
        // 映射到图像像素坐标
        const scaleX = rect.width / videoCanvas.width;
        const scaleY = rect.height / videoCanvas.height;
        const u = clampedX / scaleX;
        const v = clampedY / scaleY;
        
        // 始终显示鼠标位置的2D坐标（u, v），优先级最高
        showCoordTooltip(e.clientX, e.clientY, u, v);
        videoCanvas.style.cursor = 'crosshair';
    };
    
    // 鼠标离开事件处理函数
    const handleMouseLeave = () => {
        hideCoordTooltip();
        videoCanvas.style.cursor = 'default';
        // 清除鼠标位置
        currentMousePosition.valid = false;
        currentMousePosition.u = null;
        currentMousePosition.v = null;
        // 将指示灯变回红色（鼠标离开视频区域）
        if (detectionIndicator) {
            detectionIndicator.classList.remove('active');
        }
        // 重新绘制overlay以更新框的颜色
        if (targetBoxes && targetBoxes.length > 0) {
            drawInteractiveOverlay();
        }
    };
    
    // 在canvas上添加事件监听
    videoCanvas.addEventListener('mousemove', handleMouseMove);
    videoCanvas.addEventListener('mouseleave', handleMouseLeave);
    
    // 在overlay上也添加事件监听，确保即使鼠标在选择框上也能显示坐标
    videoOverlay.addEventListener('mousemove', handleMouseMove);
    videoOverlay.addEventListener('mouseleave', handleMouseLeave);
    
    // 点击事件（在canvas和overlay上都要监听）
    const handleClick = (e) => {
        const rect = videoCanvas.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;  // CSS像素
        const mouseY = e.clientY - rect.top;    // CSS像素
        
        // 确保坐标在画布范围内（使用CSS像素范围）
        const clampedX = Math.max(0, Math.min(mouseX, rect.width));
        const clampedY = Math.max(0, Math.min(mouseY, rect.height));
        
        // 映射到图像像素坐标
        const scaleX = rect.width / videoCanvas.width;
        const scaleY = rect.height / videoCanvas.height;
        const u = clampedX / scaleX;
        const v = clampedY / scaleY;
        
        // 检查点击位置是否在识别框内（备用检测机制）
        let clickedOnBoxBackup = false;
        if (targetBoxes && targetBoxes.length > 0) {
            for (const box of targetBoxes) {
                const boxLeft = box.x;
                const boxTop = box.y;
                const boxRight = box.x + box.width;
                const boxBottom = box.y + box.height;
                
                if (u >= boxLeft && u <= boxRight && v >= boxTop && v <= boxBottom) {
                    // 点击在框内，触发框的点击逻辑
                    clickedOnBoxBackup = true;
                    const ballCenterU = box.centerX;
                    const ballCenterV = box.centerY;
                    
                    console.log(`[备用检测] 点击在识别框内，UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
                    
                    // 选中该框（点击框内即选中，绿色框常驻显示）
                    selectedBallBox.isSelected = true;
                    selectedBallBox.u = ballCenterU;
                    selectedBallBox.v = ballCenterV;
                    selectedBallBox.box = box;
                    selectedBallBox.centerU = ballCenterU;
                    selectedBallBox.centerV = ballCenterV;
                    console.log(`[备用检测] 已选中，绿色框常驻显示`);
                    
                    // 重新绘制overlay以更新框的颜色
                    drawInteractiveOverlay();
                    
                    // 立即发送UV坐标到后端
                    if (ws && ws.readyState === WebSocket.OPEN) {
                        sendUVCoordinateToBackend(ballCenterU, ballCenterV);
                        console.log(`[备用检测] 已自动发送UV坐标: (${ballCenterU.toFixed(1)}, ${ballCenterV.toFixed(1)})`);
                    } else {
                        console.warn('[备用检测] WebSocket未连接，无法发送UV坐标');
                        alert('WebSocket未连接，请先连接服务器');
                    }
                    
                    // 更新发送按钮状态
                    if (sendBallUVBtn) {
                        sendBallUVBtn.disabled = false;
                        sendBallUVBtn.textContent = `已发送 (u:${ballCenterU.toFixed(1)}, v:${ballCenterV.toFixed(1)})`;
                        sendBallUVBtn.classList.remove('btn-primary');
                        sendBallUVBtn.classList.add('btn-success');
                    }
                    
                    break; // 只处理第一个匹配的框
                }
            }
        }
        
        // 如果点击在框内，不处理绿色点逻辑，直接返回
        if (clickedOnBoxBackup) {
            return;
        }
        
        // 如果点击在框外（但仍在视频框内），清除选中状态
        // 确保点击位置在视频框范围内
        if (u >= 0 && u <= videoCanvas.width && v >= 0 && v <= videoCanvas.height) {
            if (selectedBallBox.isSelected) {
                selectedBallBox.isSelected = false;
                selectedBallBox.u = null;
                selectedBallBox.v = null;
                selectedBallBox.box = null;
                selectedBallBox.centerU = null;
                selectedBallBox.centerV = null;
                console.log('[点击框外] 已清除选中状态，框恢复为红色');
                // 重新绘制overlay以更新框的颜色
                drawInteractiveOverlay();
            }
        }
        
        // 更新绿色点击标记点位置（确保只有一个绿点）
        // 之前的绿点会被清除，因为每次绘制视频帧时都会先清除画布
        clickMarker.x = u;
        clickMarker.y = v;
        clickMarker.visible = true;
        
        // 重置按钮状态（点击屏幕后，按钮恢复为"发送指定地点"）
        if (sendLocationBtn) {
            sendLocationBtn.textContent = '发送指定地点';
            sendLocationBtn.disabled = false;
            sendLocationBtn.classList.remove('btn-success');
            sendLocationBtn.classList.add('btn-primary');
        }
        
        // 重新绘制画布和overlay（包括绿色点）
        // 先清除画布，然后重新绘制当前视频帧
        // 绿色点现在在overlay上绘制，会自动显示在最上层
        if (latestFrame) {
            // 如果有最新的视频帧，重新绘制整个画面
            const img = new Image();
            img.onload = () => {
                // 清除画布
                ctx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
                // 绘制视频帧
                ctx.drawImage(img, 0, 0, videoCanvas.width, videoCanvas.height);
                // 绘制绿色点（在overlay上，会自动显示在最上层）
                drawClickMarker();
                // 重新绘制识别框（如果有）
                if (targetBoxes && targetBoxes.length > 0) {
                    drawInteractiveOverlay();
                }
            };
            img.onerror = () => {
                // 如果图片加载失败，至少清除画布
                ctx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
                // 绘制绿色点（在overlay上）
                drawClickMarker();
            };
            img.src = 'data:image/jpeg;base64,' + latestFrame;
        } else {
            // 如果没有视频帧，先清除画布，然后绘制新绿点
            ctx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
            // 绘制绿色点（在overlay上，会自动显示在最上层）
            drawClickMarker();
        }
        
        // 查找最近的3D坐标点（用于发送）
        const nearest = findNearestCoordinate(mouseX, mouseY);
        
        if (nearest) {
            // 发送3D坐标到后端
            sendCoordinateToBackend(nearest.x, nearest.y, nearest.z);
        } else {
            console.log('点击位置没有找到对应的3D坐标点');
        }
    };
    
    videoCanvas.addEventListener('click', handleClick);
    videoOverlay.addEventListener('click', handleClick);
    
    // 发送指定地点按钮点击事件
    if (sendLocationBtn) {
        sendLocationBtn.addEventListener('click', () => {
            if (clickMarker.visible && clickMarker.x !== null && clickMarker.y !== null) {
                // 发送绿色点的UV坐标到后端
                sendUVCoordinateToBackend(clickMarker.x, clickMarker.y);
            } else {
                alert('请先点击视频框选择位置');
            }
        });
    }
    
    // 发送球头UV坐标按钮点击事件
    if (sendBallUVBtn) {
        sendBallUVBtn.addEventListener('click', () => {
            if (selectedBallBox.u !== null && selectedBallBox.v !== null) {
                // 发送球头中心的UV坐标到后端
                sendUVCoordinateToBackend(selectedBallBox.u, selectedBallBox.v);
                
                // 更新按钮状态（保持可用，显示已发送，允许再次发送）
                sendBallUVBtn.disabled = false;
                sendBallUVBtn.textContent = `已发送 (u:${selectedBallBox.u.toFixed(1)}, v:${selectedBallBox.v.toFixed(1)})`;
                sendBallUVBtn.classList.remove('btn-primary');
                sendBallUVBtn.classList.add('btn-success');
            } else {
                alert('请先点击球头识别框选择球头');
            }
        });
    }
}

// 初始化
function init() {
    updateButtonStates();
    initVideoCanvasEvents();
    
    // 初始化发送指定地点按钮状态
    if (sendLocationBtn) {
        sendLocationBtn.disabled = true;  // 初始状态为禁用（没有绿色点时）
        sendLocationBtn.textContent = '发送指定地点';
    }
    
    // 初始化发送球头UV坐标按钮状态
    if (sendBallUVBtn) {
        sendBallUVBtn.disabled = true;  // 初始状态为禁用（没有选中球头时）
        sendBallUVBtn.textContent = '发送球头UV坐标';
    }
    
    // 添加全局鼠标按下和松开事件监听器，控制鼠标按下指示灯
    document.addEventListener('mousedown', (e) => {
        // 鼠标在任意位置按下时，将指示灯变为绿色
        if (mousePressIndicator) {
            mousePressIndicator.classList.add('active');
        }
    });
    
    document.addEventListener('mouseup', (e) => {
        // 鼠标松开时，将指示灯变回红色
        if (mousePressIndicator) {
            mousePressIndicator.classList.remove('active');
        }
    });
    
    // 初始化画布为黑色
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, videoCanvas.width, videoCanvas.height);
}

// 页面加载完成后初始化
document.addEventListener('DOMContentLoaded', init);

