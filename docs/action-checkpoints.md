# 界面切换后重新观察

这个实验把动作批次的结束位置和界面变化关联起来。输入框连续填写可以用满已有动作上限。已识别的切换动作成为本轮最后一个动作，后续操作交给下一轮根据新画面决定。

## 启用

实验默认关闭。在 Skydive 的「高级参数/外部端点」勾选「界面切换后重新观察（实验）」，再启动新任务。也可通过 `actionCheckpoints: true` 开启。实验遵守 `maxActionsPerStep`，高级配置 `checkpointMaxWaitMs` 可调整观察窗口，默认为 650 ms，可设为 120–2500 ms。

## 行为

- 检查点涵盖窗口切换、滚动、右键菜单、原生下拉选择、回车或带回车的输入、已知导航快捷键，以及需要重新定位的点击和 Dexter 操作。
- 编号点击或坐标点击命中的按钮、下拉控件、链接、菜单项和标签页也会触发。坐标命中检查控件边界，重叠时优先选择范围较小的控件。编辑框和普通弹窗内的编辑框仍可连续批量填写。
- 检查点进入队列后，同一回复的后续行不再进入执行链路，包括鼠标预移动、键入、备注和完成声明。原动作仍按顺序执行，并继续经过原有审批和原生校验。
- 如果切换动作排在动作上限之外，下一轮会收到提示，说明该动作未派发。同一回复的后续完成声明会被丢弃。
- 原动作派发成功便启动本地采样，可以和同一回复剩余文本的传输重叠。探测会检查窗口、弹窗、控件和画面。在等待界面变化时拉开采样间隔，发现控件变化后缩短间隔以确认下一帧。首帧中可能来自前序录入的像素变化不会单独触发结束。中间帧仅在本地使用。
- 超时仍使用最新可用画面，并提示结果待确认。派发失败保留原有拦截和恢复逻辑。若最后一轮没有剩余步数可观察，返回未确认结果。
- 观察窗口限制启动采样的时间，已发出的原生采屏仍可能耗时。短暂停住的中间画面仍可能被判断为稳定。缺少可访问性信息的普通坐标点击可能漏判，识别出的按钮或快捷键也可能增加一轮。稳定提示不保证业务操作成功。

## 公开方案

- [Microsoft UFO²，§3.7](https://arxiv.org/html/2504.14603v2#S3.SS7) 逐个检查排队动作的前置条件，遇到界面变化立即停止后续动作。Skydive 实验对可识别的切换动作直接结束当前批次。
- [OpenAI Computer Use](https://developers.openai.com/api/docs/guides/tools-computer-use) 按顺序执行允许的动作，再采集更新后的画面。[Anthropic Computer Use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool) 同样要求按顺序执行，其[参考实现](https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo/computer_use_demo/tools/computer.py) 在截图前留出反馈时间。
- [Playwright Actionability](https://playwright.dev/docs/actionability#stable) 用连续帧中的边界来判断控件稳定，并检查点击是否由目标控件接收。Skydive 据此增加了边界命中和连续观察，桌面全屏采样的精度仍受平台影响。

## 复现实验

```sh
node bench/action-checkpoints.mjs
node --test test/action-checkpoints.test.mjs test/action-checkpoint-settle.test.mjs test/checkpoint-observer.test.mjs
```

运行实际的 Skydive 流式执行引擎，模型回复和桌面由脚本模拟。基准程序会独立核对目标字段与误写，避免把模型说「完成」当作唯一成功标准。

| 场景 | 固定 4 动作 | 固定 8 动作 | 8 动作 + 检查点 |
| --- | ---: | ---: | ---: |
| 静态表单 | 3 轮，0 次错写 | 2 轮，0 次错写 | 2 轮，0 次错写 |
| 第 4 个动作后切换 | 3 轮，0 次错写 | 3 轮，1 次错写 | 3 轮，0 次错写 |
| 第 2 个动作后切换 | 3 轮，1 次错写 | 3 轮，1 次错写 | 3 轮，0 次错写 |
| 第 3 个动作坐标点击普通按钮 | 3 轮，0 次错写 | 3 轮，1 次错写 | 3 轮，0 次错写 |

独立的 Chrome 实验用真实页面布局、输入、截图和像素差验证普通按钮及 320 ms 重绘场景。

```sh
node bench/action-checkpoints-browser.mjs
node bench/action-checkpoints-browser.mjs "<Chrome 或 Edge 路径>" "<初版工作树>/lib/engine.js"
```

第一条命令比较固定 8 动作和新版。第二条再加入检查点初版 `262a1fa`。每个策略和重绘条件各跑 3 次。320 ms 场景中，两组对照每次 4 轮、4–5 次采屏，模型都看到 1 次加载画面，且写错 1 个字段。新版每次 3 轮、6 次采屏，未把加载画面发给模型，也无误写。该场景的本地总耗时为固定版 585–627 ms、初版 562–620 ms、新版 697–770 ms。

浏览器实验使用脚本模型和由 DOM 提供的控件数据。原生桌面表现及真实模型的请求耗时仍需单独验证。浏览器实验默认不随 `npm test` 启动。
