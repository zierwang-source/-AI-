// 服务器配置
const SERVER_CONFIG = {
    host: '192.168.211.37',
    password: 'ubuntu'
};

// 全局状态
let isConnected = false;
let ws = null;
let activeKeys = new Set(); // 记录当前按下的键
let keyToButton = {}; // 键盘按键到按钮的映射

// DOM元素
const connectBtn = document.getElementById('connectBtn');
const connectionStatus = document.getElementById('connectionStatus');
const statusDisplay = document.getElementById('statusDisplay');

// 所有控制按钮
const buttons = {
    'W': document.getElementById('btnW'),
    'A': document.getElementById('btnA'),
    'S': document.getElementById('btnS'),
    'D': document.getElementById('btnD'),
    '1': document.getElementById('btn1'),
    '2': document.getElementById('btn2'),
    '3': document.getElementById('btn3'),
    '4': document.getElementById('btn4'),
    'G': document.getElementById('btnG')
};

// 初始化键盘到按钮的映射
Object.keys(buttons).forEach(key => {
    keyToButton[key.toUpperCase()] = buttons[key];
    keyToButton[key.toLowerCase()] = buttons[key];
});

// 连接服务器
connectBtn.addEventListener('click', async () => {
    if (isConnected) {
        disconnect();
    } else {
        await connect();
    }
});

// 连接函数
async function connect() {
    try {
        connectBtn.disabled = true;
        connectBtn.textContent = '连接中...';
        
        ws = new WebSocket(`ws://${SERVER_CONFIG.host}:8080/ws`);
        
        ws.onopen = () => {
            console.log('WebSocket连接已建立');
            connectionStatus.textContent = '认证中...';
            connectionStatus.className = 'status disconnected';
            
            // 发送连接信息（包含密码）
            const connectMessage = {
                type: 'connect',
                host: SERVER_CONFIG.host,
                hostName: SERVER_CONFIG.host,
                user: 'ubuntu',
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
        alert('连接失败: ' + error.message);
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
    
    // 禁用所有控制按钮
    Object.values(buttons).forEach(btn => {
        if (btn) btn.disabled = true;
    });
    
    // 清除所有活动的按键
    activeKeys.clear();
    updateStatus('已断开连接');
}

// 处理服务器消息
function handleServerMessage(data) {
    switch (data.type) {
        case 'connected':
            console.log('服务器连接成功');
            isConnected = true;
            connectionStatus.textContent = '已连接';
            connectionStatus.className = 'status connected';
            connectBtn.textContent = '断开连接';
            connectBtn.disabled = false;
            
            // 启用所有控制按钮
            Object.values(buttons).forEach(btn => {
                if (btn) btn.disabled = false;
            });
            
            updateStatus('已连接，可以开始控制');
            break;
        case 'auth_failed':
            alert('认证失败: ' + (data.message || '密码错误'));
            disconnect();
            break;
        case 'manual_control_ack':
            // 手动控制命令确认
            console.log('控制命令已确认:', data);
            const action = data.action;
            const direction = data.direction || '';
            const directionText = direction === 'reverse' ? '反向' : (direction ? '正向' : '');
            
            // 如果是机械臂控制，更新关节位置显示
            if (data.joint_num && data.target_position !== undefined) {
                const jointNum = data.joint_num;
                const targetPos = data.target_position;
                updateJointPosition(jointNum, targetPos);
                updateStatus(`机械臂控制: 关节${jointNum} ${directionText} → 位置: ${targetPos}`);
            } else if (action === 'stop') {
                updateStatus('已停止所有控制');
            } else {
                updateStatus(`控制命令已发送: ${action} ${directionText}`);
            }
            break;
        case 'error':
            console.error('服务器错误:', data.message);
            updateStatus('错误: ' + data.message);
            break;
        default:
            console.log('未知消息类型:', data.type, data);
            break;
    }
}

// 发送控制命令
function sendControlCommand(action, key, direction = 'forward') {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
        console.warn('未连接，无法发送控制命令');
        return;
    }
    
    const message = {
        type: 'manual_control',
        action: action,
        key: key,
        direction: direction  // 'forward' 或 'reverse'
    };
    
    console.log('发送控制命令:', message);
    ws.send(JSON.stringify(message));
}

// 处理按钮点击
Object.keys(buttons).forEach(key => {
    const btn = buttons[key];
    if (btn) {
        btn.addEventListener('mousedown', (e) => {
            if (!btn.disabled) {
                const action = btn.getAttribute('data-action');
                // 判断是否是关节控制，如果是，检查Ctrl键
                let direction = 'forward';
                if (action && action.startsWith('joint')) {
                    direction = e.ctrlKey ? 'reverse' : 'forward';
                }
                btn.classList.add('active');
                sendControlCommand(action, key, direction);
                const directionText = direction === 'reverse' ? '反向' : '正向';
                updateStatus(`控制: ${action} (${key}) - ${directionText}`);
            }
        });
        
        btn.addEventListener('mouseup', () => {
            btn.classList.remove('active');
            // 发送停止命令
            sendControlCommand('stop', key);
        });
        
        btn.addEventListener('mouseleave', () => {
            btn.classList.remove('active');
            sendControlCommand('stop', key);
        });
    }
});

// 键盘事件处理
document.addEventListener('keydown', (e) => {
    const key = e.key.toUpperCase();
    const btn = keyToButton[key];
    
    if (btn && !btn.disabled && !activeKeys.has(key)) {
        activeKeys.add(key);
        btn.classList.add('active');
        const action = btn.getAttribute('data-action');
        // 判断是否是关节控制，如果是，检查Ctrl键
        let direction = 'forward';
        if (action && action.startsWith('joint')) {
            direction = e.ctrlKey ? 'reverse' : 'forward';
        }
        sendControlCommand(action, key, direction);
        const directionText = direction === 'reverse' ? '反向' : '正向';
        updateStatus(`控制: ${action} (${key}) - ${directionText}`);
        e.preventDefault();
    }
});

document.addEventListener('keyup', (e) => {
    const key = e.key.toUpperCase();
    const btn = keyToButton[key];
    
    if (btn && activeKeys.has(key)) {
        activeKeys.delete(key);
        btn.classList.remove('active');
        sendControlCommand('stop', key);
        e.preventDefault();
    }
});

// 防止页面失去焦点时按键卡住
window.addEventListener('blur', () => {
    activeKeys.forEach(key => {
        const btn = keyToButton[key];
        if (btn) {
            btn.classList.remove('active');
        }
        sendControlCommand('stop', key);
    });
    activeKeys.clear();
});

// 更新状态显示
function updateStatus(message) {
    if (statusDisplay) {
        const timestamp = new Date().toLocaleTimeString();
        statusDisplay.innerHTML = `<p>[${timestamp}] ${message}</p>`;
    }
}

// 更新关节位置显示
function updateJointPosition(jointNum, position) {
    const jointElement = document.getElementById(`joint${jointNum}Pos`);
    if (jointElement) {
        jointElement.textContent = Math.round(position);
        // 添加一个短暂的动画效果
        jointElement.style.color = '#28a745';
        setTimeout(() => {
            jointElement.style.color = '#667eea';
        }, 300);
    }
}

// 初始化
function init() {
    // 禁用所有控制按钮（等待连接）
    Object.values(buttons).forEach(btn => {
        if (btn) btn.disabled = true;
    });
    
    updateStatus('等待连接服务器...');
}

// 页面加载完成后初始化
document.addEventListener('DOMContentLoaded', init);

