# 文档索引

此索引汇总随源码维护的架构、稳定操作入口、验收标准和版本说明。实际构建、安装与发行状态见[交付状态查询](releases/current-release.md)。历史测试、内部交付档案和开放问题的本机入口见[文档写入与保留](development/documentation.md#写入与保留)。

## 按任务查阅

使用工作台时，先看[常驻语音助手使用指南](guides/resident-assistant.md)。核对静默与总开关、唤醒对话、后台续办和转写留存时，查[常驻助手验收](testing/main-voice-interaction.md#常驻助手验收)。

排查漏唤、误唤或识别缺字时，先核对[中文近音灵敏度](guides/resident-assistant.md#选择对话方式)、[热词来源](guides/asr-hotwords.md)和[流式分块与首字延迟](guides/asr-latency-and-cuda.md#快速模式)。精修只返回半句、同一发言出现多稿时，查[双路识别](guides/audio-enhancements.md#双路识别)和[增量交付验收](testing/main-voice-interaction.md#增量交付验收)。

排查根代理空闲后工具失效、重复推理或后台结果丢失时，先核对[根代理生命周期与交错验收](testing/root-agent-lifecycle.md)，再按[运行与结算](architecture/root-agent-runtime.md#运行与结算)追踪具体消息。

排查代理为何启动、看到了什么、哪些内容留在历史中，先查[各代理与会话的上下文](architecture/agent-context-delivery.md)。复核普通交流开关、待答续接和空闲调用时，按[主语音交互验证](testing/main-voice-interaction.md#事件唤醒与待答验收)逐项对照模型请求与工作台状态。

主语音与根代理的交互可从[稳定交流的交付边界](architecture/root-agent-runtime.md#稳定交流的交付边界)开始，随后核对[中断原文回查](architecture/context-and-tools.md#中断原文回查)、[新版切换与恢复](architecture/root-agent-runtime.md#新版切换与恢复)和[增量交付验收](testing/main-voice-interaction.md#增量交付验收)。

用户与代理同时操作电脑时，先查[人机并用与输入焦点](guides/device-window-control.md#人机并用与输入焦点)、[前台输入与用户停止](architecture/approvals.md#前台输入与用户停止)和[配对端并用验收](testing/operations-and-quality.md#配对端并用验收)。正式指令到达后根代理提前结束时，查[运行与结算](architecture/root-agent-runtime.md#运行与结算)。

| 任务 | 入口及用途 |
| --- | --- |
| 后台操作与焦点保护 | [统一操作指南](../integrations/dsh/asonai/computer-use.md)、[动作超时与恢复](guides/device-window-control.md#动作超时与恢复)、[动作询问验收](testing/operations-and-quality.md#动作询问验收)、[分项超时验收](development/dsh-rc3.md#分项超时验收) |
| 执行权限与主语音提醒 | [主语音权限提醒](architecture/approvals.md#权限不足时的主语音提醒)、[手动开关和作业验收](testing/operations-and-quality.md#执行审批验收) |
| 接入、替换或移除插件与代理功能 | 先查[兼容性核对与登记](guides/dsh-plugin-maintenance.md#兼容性核对与登记)和[官方能力清单](../config/dsh/plugin-compatibility.json)，再按[工具接入规范](development/tool-integration.md)实现，按[兼容性专项验收](testing/operations-and-quality.md#插件兼容性验收)回归 |
| 首次安装、组件配置 | [统一正式程序与安装器](guides/unified-product-installer.md)、[组件设置](guides/component-settings.md)、[模型运行环境](guides/模型运行环境配置指南.md) |
| 代理宿主升级与电脑操控 | [第三候选版历史维护记录](development/dsh-rc3.md)、[官方对象、统一执行与旧脚本退役](architecture/root-agent-hybrid-runtime.md#统一桌面维护约束)、[宿主接口与构建](guides/dsh-plugin-maintenance.md#宿主接口适配)、[正式安装器与按需验收](development/desktop-pipeline.md#轻客户端专项验收)、[应用与窗口操作](guides/device-window-control.md#应用发现与启动)、[手动权限](architecture/approvals.md) |
| 管理员启动与设备身份 | [设备执行身份与手动权限](architecture/device-permission.md) · [权限不足与手动重启](guides/device-window-control.md#窗口权限不足时的处理) · [本机与双机验收](testing/operations-and-quality.md#设备执行身份与权限验证) |
| 设备连接、配对及远程业务 | [设备层合同](architecture/devices.md)、[设备操作指南](guides/device-connection.md)、[分布式设备架构](architecture/distributed-device-runtime.md)、[远程代理网页](architecture/remote-dsh-console.md)、[局域网版本同步](architecture/lan-version-sync.md) |
| 文档结构、代理指令及提示词维护 | [文档维护与代理指引](development/documentation.md) |
| 答复根代理主动提出的动作 | [界面与语音答复](guides/dsh-console.md#答复动作询问)、[询问的生命周期](architecture/root-agent-runtime.md#一次动作询问)、[专项验收](testing/operations-and-quality.md#动作询问验收) |
| 在工作台和悬浮窗展示本机、服务端或观察归档图片 | [图片来源与展示位置](guides/desktop-application.md#图文与窗口预览)、[图片引用与传输](architecture/websocket-protocol.md#桌面图文展示)、[根代理展示回执](architecture/bridge-2.0-protocol.md#后台图文展示)、[跨设备窗口预览](guides/device-window-control.md#查看正在操作的窗口)、[专项验收](testing/operations-and-quality.md#统一图文与窗口预览) |
| 双击发送文字或图片，按住说话或拖选截图 | [操作与示例](guides/screen-input.md#快捷文字输入)、[快捷键录制](guides/screen-input.md#录制框选快捷键)、[截图选区与发送](guides/screen-input.md#选区与发送) |
| 主动输入的交付与验证 | [语音关联与代理交付](architecture/agent-dispatch.md#主动文字与同轮语音)、[文字及选图协议](architecture/websocket-protocol.md#主动文字输入)、[截图协议](architecture/websocket-protocol.md#本机主动框选)、[自动化回归](testing/operations-and-quality.md#主动框选与截屏验收)、[桌面验收](testing/desktop-acceptance.md#共用快捷键验收) |
| 在工作台浏览、缩放及拖动会话图片 | [图片查看操作及历史范围](guides/screen-input.md#工作台图片查看)、[图片查看器验收](testing/operations-and-quality.md#工作台图片查看器验收) |
| 桌面资料、操控和持续观察 | [设备资料与被动采集](guides/device-window-control.md#设备资料与被动采集)、[截图与窗口操作](guides/device-window-control.md#截图和动作)、[屏幕双图输入](guides/screen-input.md)、[观察任务委派示例](guides/device-window-control.md#持续观察)、[观察代理与材料消费](architecture/screen-observation-principles.md#根代理委派与消费) |
| 开发、界面资产及调试 | [代理调试入口](guides/agent-debug.md)、[UI（用户界面）规范](development/ui-standards.md)、[本机目录](guides/local-layout.md) |
| 新增或调整 Agent 工具、执行后端 | [工具接入与分布式适配规范](development/tool-integration.md)、[统一设备执行合同](architecture/device-execution.md)、[运行链路变更规则](architecture/approvals.md#运行链路变更规则) |
| DSH（代理执行宿主）侧代理、权限及结果提交 | [统一运行与提交合同](architecture/dsh-agent-contracts.md)：固定角色、原生运行、任务回执、可靠交付和重启切换；[研究阶段恢复](architecture/presearch-cards.md#合并与通知一致性) |
| 观察代理费用、历史与字幕来源 | [费用和缓存统计](architecture/screen-observation-principles.md#观察代理的缓存统计)、[观察历史与压缩边界](architecture/screen-observation-principles.md#观察历史与压缩边界)、[逐句译文与来源短号](architecture/observation-diary.md#实时字幕)、[观察链路验收](guides/dsh-plugin-maintenance.md#观察链路验收) |
| 观察发现、调研失败与通知排查 | [观察决策与应用回执](architecture/screen-observation-principles.md#观察决策与应用回执)、[调研失败报告](architecture/presearch-cards.md#卡片与运行任务)、[根代理调度](architecture/bridge-2.0-protocol.md#观察回执与根代理调度)、[专项回归](testing/operations-and-quality.md#观察研究与通信契约回归) |
| 根代理等待、子代理委派和重复调用排查 | [根与子代理统一调度](architecture/agent-dispatch.md)、[作业调度与结果交付](architecture/agent-job-scheduling.md)、[普通委派与插话验收](architecture/agent-job-scheduling.md#普通委派与插话验收)、[验收与成本口径](architecture/agent-job-scheduling.md#验收与成本口径)、[作业离线核算](../scripts/dsh-diagnose/README.md#作业调用核算) |
| 根代理混合工具与电脑程序 | [独立运行环境、官方方法及结果交付](architecture/root-agent-hybrid-runtime.md)、[自适应等待与固定延时](architecture/root-agent-hybrid-runtime.md#电脑程序的自适应等待)、[等待专项验收](testing/operations-and-quality.md#电脑程序自适应等待验收)、[自动化与实机验收边界](testing/operations-and-quality.md#根代理混合运行与电脑程序验收) |
| 主语音、后台及协议开发 | [实时链路开发手册](development/realtime-voice.md)串起各阶段的源码和生产者／消费者边界；按行为查[上下文缓存契约](architecture/llm-context-cache-contract.md)、[后台桥接](architecture/bridge-2.0-protocol.md)与[设备协议](architecture/distributed-device-runtime.md) |
| 语音预设各代理的上下文管理 | [统一装配](architecture/context-reuse.md#语音预设的统一装配)、[委派资料交接](architecture/delegation-material-handoff.md)、[观察日记](architecture/observation-diary.md)、[连续步骤验收](architecture/context-reuse.md#连续步骤验收) |
| 图文和桌面资料去重 | [统一上下文增量去重](architecture/context-reuse.md)涵盖后台准备、实际请求原件、冻结表示与恢复边界 |
| 构建、本机更新和公开发行 | [同包交付流程](development/desktop-pipeline.md)、[更新日志规范](development/release-notes.md)、[GitHub（代码托管平台）发行](development/github-release.md) |
| 故障、验证与未完成事项 | [测试入口](testing/operations-and-quality.md)、[现场验收清单](testing/desktop-acceptance.md)、[本机证据与问题维护](development/documentation.md#写入与保留) |

架构文档维护跨模块契约，操作指南说明如何使用当前实现。配置模板、组件锁和正式注册入口是对应字段、版本与操作的实现依据。专业名词首次出现时按读者需要说明，代码标识、字段和命令保留原文。

## 架构

- [系统架构与生命周期](architecture/architecture.md)
- [根代理长期运行与会话决策](architecture/root-agent-runtime.md)
- [根代理混合运行与电脑程序](architecture/root-agent-hybrid-runtime.md)
- [环境信息变化驱动与许可核对](architecture/environment-changes.md)
- [DSH 代理运行、权限与提交](architecture/dsh-agent-contracts.md)
- [语音根代理与子代理的作业调度](architecture/agent-job-scheduling.md)
- [主麦克风连续识别与业务轮次](architecture/continuous-asr.md)
  - [独立语气词过滤与播后两秒确认规则](architecture/continuous-asr.md#独立语气词与播后确认窗口) · [回归与真人验收](testing/operations-and-quality.md#独立语气词过滤验收)
- [本地语音独立参考登记与默认选择](architecture/aniflive-reference-import.md)
- [Bridge 2.0（第二版桥接协议）](architecture/bridge-2.0-protocol.md)
- [DSH 统一设备执行与作用域确认](architecture/device-execution.md)
- [设备执行身份与手动权限](architecture/device-permission.md)
- [手动执行权限与作业管理](architecture/approvals.md)
- [独立预搜索与调研卡片](architecture/presearch-cards.md)
- [按代理会话查看待办与纠偏](guides/dsh-console.md#按会话查看待办)
- [能力就绪与能力级恢复](architecture/capability-readiness-and-recovery.md)
- [兼容性组件与更新交接](architecture/compatibility-component.md)
- [上下文与工具契约](architecture/context-and-tools.md) · [语音提醒的摘要与完整历史](architecture/context-and-tools.md#语音提醒的模型回执) · [即时任务与后台分工](architecture/agent-dispatch.md#即时任务与后台分工) · [工具回执对照检查](development/tool-integration.md#回执精简的对照检查)
- [会话压缩、清除与定时唤醒](architecture/continuity-foundation.md)
- [分布式设备运行架构与开发进度](architecture/distributed-device-runtime.md)
- [局域网正式版本同步](architecture/lan-version-sync.md)
- [LLM（大语言模型）上下文缓存契约](architecture/llm-context-cache-contract.md)
- [持续屏幕观察合同](architecture/screen-observation-principles.md) · [创建与调整示例](architecture/agent-dispatch.md#根侧操作) · [检测选择与运行核对](architecture/screen-observation-principles.md#检测选择与运行核对)
- [观察日记、各会话读取规则、旧会话归档与历史导出](architecture/observation-diary.md)
- [项目进程管理与系统显示身份](architecture/process-management.md)
- [远程 DSH（代理执行宿主）原生网页转发](architecture/remote-dsh-console.md)
- [TTS（语音合成）能力驱动的语音调节](architecture/speech-controls.md)
- [WebSocket（实时双向通信）协议](architecture/websocket-protocol.md)
- [语音队列决策与后台问答策略](architecture/语音队列决策与后台问答策略.md)

## 操作与维护指南

- [设备连接、远程配对与断开移除](guides/device-connection.md)
- [组件设置与分类下载](guides/component-settings.md)
- [TTS（语音合成）运行说明](guides/tts-runtime.md)
- [统一正式程序与分发安装器](guides/unified-product-installer.md)
- [本地目录与覆盖发布](guides/local-layout.md)
- [代理调试模式与调用入口](guides/agent-debug.md)
- [应用生命周期](guides/application-lifecycle.md) · [本机启动身份](guides/application-lifecycle.md#本机启动身份)
- [窗口权限不足时的处理](guides/device-window-control.md#窗口权限不足时的处理) · [配对端并用验收](testing/operations-and-quality.md#配对端并用验收)
- [ASR（自动语音识别）热词](guides/asr-hotwords.md)
- [ASR 延迟与 CUDA（显卡计算平台）配置](guides/asr-latency-and-cuda.md)
- [音频增强：双路精修、情绪背景与声学信箱](guides/audio-enhancements.md)
- [CPU/GPU（中央处理器／图形处理器）设备热切换生命周期](guides/compute-device-hot-switch.md)
- [桌面应用开发、更新日志与分发](guides/desktop-application.md)
- [国内镜像与原站回退](guides/download-sources.md)
- [DSH（代理执行宿主）控制台](guides/dsh-console.md)
- [DSH npm（包管理器）分发与安装](guides/dsh-npm-distribution.md)
- [DSH（代理执行宿主）插件维护](guides/dsh-plugin-maintenance.md)
- [LLM JSON Schema（结构化数据约束）迁移](guides/llm-json-schema-migration.md)
- [本地模型运行设备](guides/local-model-compute.md)
- [模型资源更新](guides/model-resource-updates.md)
- [语音服务运行依赖卡片](guides/runtime-dependency-components.md)
- [运行资源管理](guides/runtime-resource-management.md)
- [在线切换、自动停听与状态提示](guides/runtime-switching.md)
- [快捷键主动输入与屏幕双图](guides/screen-input.md)
- [桌面读取、操控与观察](guides/device-window-control.md)
- [可选声纹增强](guides/speaker-enhancement.md)
- [启动与退出图标动画](guides/startup-logo-animation.md)
- [流式标点补全](guides/streaming-punctuation.md)
- [模型运行环境配置指南](guides/模型运行环境配置指南.md)

## 开发流程

- [主语音实时链路开发手册](development/realtime-voice.md)
- [文档维护与代理指引](development/documentation.md)
- [AnifLive（本地语音）接入与运行维护](development/aniflive-integration.md)
- [开发资产治理与覆盖更新](development/asset-governance.md)
- [工具接入与分布式适配规范](development/tool-integration.md)
- [开发、构建与同包交付流程](development/desktop-pipeline.md)
- [GitHub（代码托管平台）源码与发行发布](development/github-release.md)
- [主语音双后端与共享凭据](development/inference-backends.md)
- [更新日志填写规范](development/release-notes.md)
- [UI（用户界面）资产与开发规范](development/ui-standards.md)

## 模块维护与来源说明

- [DSH（代理执行宿主）项目基线](../config/dsh/README.md)
- [DSH 统一插件与测试](../integrations/dsh/asonai/README.md)
- [DSH 诊断工具](../scripts/dsh-diagnose/README.md)
- [保音高音频处理包](../packages/voice-audio-dsp/README.md)
- [WebRTC AEC（回声消除）适配层](../apps/desktop/common/native/webrtc_aec/README.md)
- [WebRTC VAD（语音活动检测）源码](../apps/desktop/common/native/webrtcvad/README.md)
- [原生音频第三方声明](../licenses/native-audio/README.md)
- [本地语音模型与参考录音来源](../config/resources/assets/aniflive/README.md)
- [离线分词词表](../config/resources/assets/tokenizers/README.md)
- [项目许可与第三方范围](../LICENSING.md)

## 测试

- [测试、启动与现场验收入口](testing/operations-and-quality.md)
- [固定夹具与场景复用](../tests/fixtures/README.md)
- [桌面现场验收](testing/desktop-acceptance.md)
- [验证报告、档案与已知问题的保存规则](development/documentation.md#写入与保留)

## 交付

- [交付状态查询](releases/current-release.md)
- [v1.1.1 多目录工作区、会话归档与插件更新修复](releases/v1.1.1.md)
- [v1.1.0 发行说明](releases/v1.1.0.md)
- [v1.0.0 发行说明](releases/v1.0.0.md)
- [v0.9.12 发行说明](releases/v0.9.12.md)
- [v0.9.11 发行说明](releases/v0.9.11.md)
- [v0.9.10 发行说明](releases/v0.9.10.md)
- [v0.9.9 定时任务间隔、声纹拦截与进程管理](releases/v0.9.9.md)
- [v0.9.8 持续倾听、声纹筛选与播报修订](releases/v0.9.8.md)
- [v0.9.7 发行说明](releases/v0.9.7.md)
- [v0.9.6 强制兼容处理与发布构建](releases/v0.9.6.md)
- [v0.9.5 CPU/GPU 设备热切换与进程回收](releases/v0.9.5.md)
- [v0.9.4 语音音色试听、对话与影子执行修复](releases/v0.9.4.md)
- [v0.9.3 关于页、工作区迁移与下载加速](releases/v0.9.3.md)
- [v0.9.2 日志导出、感知延迟与语音合成修复](releases/v0.9.2.md)
- [v0.9.1 下载改进与应用更新修订](releases/v0.9.1.md)
- [v0.9.0 发行说明](releases/v0.9.0.md)
