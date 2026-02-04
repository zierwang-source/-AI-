import os
from volcenginesdkarkruntime import Ark
import base64

class Doubao:
    def __init__(self, model: str, api_key: str):
        self.client = Ark(base_url='https://ark.cn-beijing.volces.com/api/v3', api_key=api_key)
        self.model = model
        self.image_path = "C:/Users/Administrator/Desktop/网页/image.png"
        self.prompt1 = "接下来你会收到一张图片，阅读图片中的信息，你的回答只能在以下几个选项中回答：1.'forward' 2.'backward' 3.'turn_left' 4.'turn_right' 5.'stay' 6.'pickup' 7.'drop' 8.'look_around' 9.'抱歉，我不能按照您的要求执行任务'，这九个选项是你能调用的硬件接口，当你的回答不在前8个个选项中时，请回答第九个选项，请根据这个要求后面的问题给出你的回答，回答只能在以上九个选项中选一个或多个进行作答，回答的内容必须是序号后面的引号里面的内容，不能回答序号，选项之间必须用空格隔开，选项无需用单引号括上，不能使用其他符号，除此之外的任何文字都不能出现，问题如下："
        self.prompt2 = "你是一个机器人，现在你将看到一个块屏幕图片，图片的大小为640x480，你可以输出一个UV坐标，这个UV坐标将被输入到机器人中，随后机器人将运动到你指定的点，你现在唯一能输出的只有一个坐标，格式为u,v,这两个数字均为整数，范围是0-640和0-480，其中往左移动u的值会减小，往右移动u的值会增大，往前移动v的值会减小，往后移动v的值会增大，u和v之间用逗号隔开，除此之外不要添加任何符号，除了这个坐标之外任何内容你都不可以输出，下面我将给出一些指令或者要求，请你根据这些指令或者要求给出你的坐标，问题如下："
        self.prompt1_plus = '''你是一个机器人。根据图片内容，只能从下面9个固定回复中选择并输出。
                            forward
                            backward
                            turn_left
                            turn_right
                            stay
                            pickup
                            drop
                            look_around
                            抱歉，我不能按照您的要求执行任务

                            规则：
                            1. 只能输出以上内容之一或多个
                            2. 多个用空格隔开
                            3. 不要输出序号、标点或其他文字
                            4. 直接给出最终答案，不要解释。
                            回复必须尽量简短。
                            现在开始回答：
                            '''
        self.prompt2_plus = '''你是机器人视觉控制模块。

                                任务：
                                根据图片和用户的方向性指令，输出一个移动目标点坐标。

                                坐标规则：
                                - 输出格式：u,v
                                - u、v 为整数
                                - u 范围 0–640
                                - v 范围 0–480
                                - 当前参考中心点为 (320,240)

                                方向约束：
                                - 往右 / 向右：u 必须大于 320
                                - 往左 / 向左：u 必须小于 320
                                - 往前 / 向前：v 必须小于 240
                                - 往后 / 向后：v 必须大于 240

                                无效指令规则：
                                - 指令不包含明确方向
                                - 指令是胡言乱语或无意义
                                - 无法判断移动方向

                                以上情况请直接输出：
                                None

                                要求：
                                - 直接给出最终结果
                                - 不要解释
                                - 除非方向明确且满足方向约束，否则输出 None

                                现在给出指令：
                            '''
    def to_b64(self, image_path: str) -> str:
        with open(image_path, "rb") as f:
            return base64.b64encode(f.read()).decode("utf-8")
    
    def command_stream(self, image_path: str) -> str:
        b64 = self.to_b64(image_path)
        question = input("请输入文本：")
        response = self.client.responses.create(
            model=self.model,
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
                            "text": self.prompt1_plus + question
                        },
                    ]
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
                                    return content_item.text
        else: 
            return "error"
    def free_move(self, image_path: str) -> str:
        b64 = self.to_b64(image_path)
        question = input("请输入文本：")
        response = self.client.responses.create(
            model=self.model,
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
                            "text": self.prompt2_plus + question
                        },
                    ]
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
                                    return content_item.text
        else:
            return None
