### 安装步骤

1.安装Docker，下载Docker十分麻烦，请严格遵循步骤安装：

(1)**进入官网下载安装包**：点击Download Docker Desktop $\to$ 选择Download for Windows-AMD64 $\to$ 点击启动下载的exe文件Docker Desktop Installer.exe $\to$正常默认安装即可。
下载完成后，需要验证Docker是否成功安装并运行。几个验证必须全部做到：

1. 打开任务管理器(快捷键Ctrl + Shift + Esc)，选择"性能"，确认右下角的"虚拟化"是否启用，必须保证它在启用状态。
2. wsl2更新(**这个步骤需要关闭梯子才能运行**)，在Windows终端(PowerShell管理员模式)输入:
```bash
wsl --install
```
3. 注册Docker，Docker必须要进行邮箱验证，且邮箱验证需要梯子，注册账号同样需要梯子，必须登录注册Docker才能正常运行。
4. 打开终端(PowerShell)，输入：
```bash
docker --version
```
应该显示版本号。
随后输入：
```bash
docker run hello-world
```
请注意，这一步没有注册邮箱无法使用！


(2)**创建Dockerfile文件**：选择一个你能找到的任意文件夹，命名随便，在这个空文件夹下新建一个文本文件，命名为Dockerfile，请注意，命名时一定要删除后缀txt，最后文件名称应该是Dockerfile而不是Dockerfile.txt。

(3)**配置Dockerfile文件**：双击刚刚创建好的Dockerfile，用记事本打开，在其中输入：
```bash
# 使用官方的ROS镜像作为基础镜像
FROM ros:noetic-ros-base

# 添加ROS源
RUN echo "deb http://packages.ros.org/ros/ubuntu focal main" > /etc/apt/sources.list.d/ros1-latest.list

# 导入ROS的公钥
RUN apt-key adv --keyserver 'hkp://keyserver.ubuntu.com:80' --recv-key C1CF6E31E6BADE8868B172B4F42ED6FBAB17C654

# 更新apt包列表
RUN apt-get update

# 安装 RViz 和其他 ROS 工具
RUN apt-get install -y \
    ros-noetic-rviz \
    ros-noetic-xacro \
    ros-noetic-joint-state-publisher-gui \
    ros-noetic-robot-state-publisher

# 安装 Gazebo 11 和相关的开发包
RUN apt-get install -y \
    gazebo11 \
    libgazebo11-dev

# 安装 Gazebo ROS 包
RUN apt-get install -y \
    ros-noetic-gazebo-ros-pkgs \
    ros-noetic-gazebo-ros-control

# 设置容器的主命令为bash终端
CMD ["/bin/bash"]
```

(4)**运行Dockerfile文件**：在运行文件之前，确保几个注意事项：

1. 必须打开梯子，梯子必须开启Tun模式。
2. 不可以使用公司的WIFI，请打开自己的手机热点，让电脑连接手机热点。

随后，打开终端运行下面的命令：
```bash
docker build -t ros-noetic-gazebo:latest .
```
运行之后应该出现的结果是：
```bash
[+] Building 953.2s (11/11) FINISHED                              docker:desktop-linux
 => [internal] load build definition from Dockerfile                              0.0s
 => => transferring dockerfile: 899B                                              0.0s
 => [internal] load metadata for docker.io/library/ros:noetic-ros-base            0.0s
 => [internal] load .dockerignore                                                 0.0s
 => => transferring context: 2B                                                   0.0s
 => [1/7] FROM docker.io/library/ros:noetic-ros-base@sha256:72b8bc59035dc0a5b8e0  0.0s
 => => resolve docker.io/library/ros:noetic-ros-base@sha256:72b8bc59035dc0a5b8e0  0.0s
 => CACHED [2/7] RUN echo "deb http://packages.ros.org/ros/ubuntu focal main" >   0.0s
 => CACHED [3/7] RUN apt-key adv --keyserver 'hkp://keyserver.ubuntu.com:80' --r  0.0s
 => CACHED [4/7] RUN apt-get update                                               0.0s
 => CACHED [5/7] RUN apt-get install -y     ros-noetic-rviz     ros-noetic-xacro  0.0s
 => [6/7] RUN apt-get install -y     gazebo11     libgazebo11-dev               793.7s
 => [7/7] RUN apt-get install -y     ros-noetic-gazebo-ros-pkgs     ros-noetic  129.5s
 => exporting to image                                                           29.8s
 => => exporting layers                                                          21.7s
 => => exporting manifest sha256:f2f9a9de32e34ed4fcef07eb85cbbab1cc9d3eadd4f3e42  0.0s
 => => exporting config sha256:7ea46350c09829f4ba6a58144ac5c4de31c6b1eae172a70a2  0.0s
 => => exporting attestation manifest sha256:001c94698ce6299210a19fce17728d7d708  0.0s
 => => exporting manifest list sha256:6e2d1d81247c613b554431df6ad54c84cbc89309cd  0.0s
 => => naming to docker.io/library/ros-noetic-gazebo:latest                       0.0s
 => => unpacking to docker.io/library/ros-noetic-gazebo:latest                    8.0s
```
全是蓝色字体，没有报错，没有警告。再次强调，不能用公司WIFI进行这个步骤，必须使用自己手机的热点！

2.下载VcXsrv，官网https://sourceforge.net/projects/vcxsrv/
下载并安装，其中大部分是默认下一页，但是其中一个"禁用访问控制"必须勾选，英文是"ban access control"(第一个单词不一定正确，后面两个一样)。

下载完成后，点击电脑上的Win按键，应该有一个最近的项目XLaunch，点击开启它。

3.新建一个终端，输入：
```bash
docker exec -it gazebo11-container /bin/bash
```
随后输入：
```bash
gazebo &
```
gazebo将启动。
