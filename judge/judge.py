import os
from volcenginesdkarkruntime import Ark
import base64

def to_b64(path: str) -> str:
    with open(path, "rb") as f:
        return base64.b64encode(f.read()).decode("utf-8")

client = Ark(
    base_url='https://ark.cn-beijing.volces.com/api/v3',
      api_key='a54fee4d-116a-4d65-9c36-4c0220ef1d03'
)

prompt = "接下来你会收到一张图片，阅读图片中的信息，你的回答只能在以下几个选项中回答：1.'forward' 2.'backward' 3.'turn_left' 4.'turn_right' 5.'stay' 6.'pickup' 7.'drop' 8.'look_around' 9.'抱歉，我不能按照您的要求执行任务'，这九个选项是你能调用的硬件接口，当你的回答不在前8个个选项中时，请回答第九个选项，请根据这个要求后面的问题给出你的回答，回答只能在以上九个选项中选一个或多个进行作答，回答的内容必须是序号后面的引号里面的内容，不能回答序号，选项之间必须用空格隔开，选项无需用单引号括上，不能使用其他符号，除此之外的任何文字都不能出现，问题如下："
prompt2 = "你是一个机器人，现在你将看到一个块屏幕图片，图片的大小为640x480，你可以输出一个UV坐标，范围是0-640和0-480，这个UV坐标将被输入到机器人中，随后机器人将运动到你指定的点，你现在唯一能输出的只有一个坐标，格式为u,v,这两个数字均为整数，u和v之间用逗号隔开，除此之外不要添加任何符号，除了这个坐标之外任何内容你都不可以输出，下面我将给出一些指令或者要求，请你根据这些指令或者要求给出你的坐标，问题如下："
question = input("请输入文本：")
local_path = "/Users/Administrator/Desktop/网页/image.png"
b64 = to_b64(local_path)
response = client.responses.create(
    model="doubao-seed-1-8-251228",
    input=[
        {
            "role": "user",
            "content": [
                {
                    "type": "input_image",
                    "image_url": f"data:image/png;base64,{b64}" 
                },
                {
                    "type": "input_text",
                    "text": prompt2 + question
                },
            ],
        }
    ]
)


if response.output:
    for item in response.output:
        if hasattr(item, 'type') and item.type == 'message':
            if hasattr(item, 'content') and item.content:
                for content_item in item.content:
                    if hasattr(content_item, 'type') and content_item.type == 'output_text':
                        if hasattr(content_item, 'text') and content_item.text:
                            coordinate = content_item.text
                            u, v = coordinate.split(",")
                            u = int(u)
                            v = int(v)
                            print(f"目标UV坐标: u={u}, v={v}")