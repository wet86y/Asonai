# 能力就绪与能力级恢复

本文定义语音系统在**运行期**如何区分“还在加载”“已经失败”和“必须人工介入”，以及如何只恢复一个能力而不重启整个语音服务。启动阶段的全屏加载画面与统一退出仍按[应用生命周期](../guides/application-lifecycle.md)执行。

## 状态口径

能力标识包括 `audio`（音频设备）、`asr`（语音识别）、`llm`（大语言模型）、`tts`（语音合成）、`kws`（旧版唤醒兼容状态）、`analysis`（语音结束判断）、`speaker`（声纹）、`dsh`（代理执行宿主）、`shadow_agent`（影子代理）与 `web_search`（网络搜索）。门禁能力为音频、识别、主模型和合成，并包含已启用的 SmartTurn（语音结束判断）。

| 分类 | 取值 | 含义 |
| --- | --- | --- |
| 就绪 | `READY` `RUNNING` `STREAMING` `CONNECTED` | 可用；监听中的 `RUNNING` 与播报中的 `STREAMING` 都属于正常 |
| 加载中 | `STARTING` `LOADING` `WAITING` `CONNECTING` `RETRYING` | 瞬态；组件显示“启动中”，暂时拦截主监听，不判失败 |
| 失败 | `ERROR` `OFFLINE`（非加载语义时） | 终态；需要人工或自动恢复 |

`services`（服务状态表）的键、`SERVICE_READY_STATES`（可用状态集合）语义与 WebSocket（双向通信）公共事件名保持不变。宿主决定 `retry_allowed`（是否允许组件重试）。分析进程健康但运行中的语音核心仍报告断句通道离线或失败时，也可以重试分析组件。启动中、正在恢复或退出时不开放重复重试。

### 启动故障归属

本地模型初始化或会话汇合抛出异常时，受管接口返回 `session_initialized=false`（会话尚未建立）、失败阶段和异常类型。详细堆栈保留在本机日志。宿主将错误记在语音服务上，保留独立工作进程的状态，忽略未建立会话产生的临时能力列表。接口健康检查通过不能解除这项故障。重试会重建未完成初始化的语音进程，复用独立的识别和分析进程。

会话建立后按各能力独立判断。断句故障在「语音识别」下的原模型卡片处理，主模型故障在「推理执行」下的主语音推理卡片处理。音频设备故障归入「语音服务」。本地与在线语音合成共用合成能力恢复入口。下载、重置和进程恢复互相独立，重置仍需确认。

启用 SmartTurn 时，分析进程接口存活或模型仅加载成功都不满足监听门禁。其 `endpoint`（结束判断通道）必须同时返回 `status=READY`（状态就绪）、`model_loaded=true`（模型已加载）和 `model_warmed=true`（真实推理预热完成）。宿主探测、语音会话初始化和实际开始监听使用同一口径；运行期间该通道退出或失败会撤销就绪状态。恢复后宿主刷新语音核心的分析状态，避免旧错误缓存阻止重新监听。未启用时不要求该通道，情绪与声学背景通道仍独立处理。

## 宿主侧规则

- **探测分档**：`/health` 返回的 `services` 拆成 `loading` 与 `unavailable` 两组，只有 `unavailable` 会写 `core_phase="failed"`；`loading` 写 `core_phase="starting"` 并把组件显示为“启动中”。
- **去抖与宽限**：探测抛异常时按连续次数与首次失败时刻计数，默认 `PROBE_FAILURE_THRESHOLD=3`、`PROBE_GRACE_SECONDS=6.0` 才判故障；未达阈值时组件保持原状态并显示“健康检查重试中（第 N 次）”。探测成功立即清零。
- **次要调用不升级为主故障**：`/internal/application/status` 查询失败只记录日志并保留上一次能力行，不再把 `core_available` 置假。
- **整体状态**：`core_phase` 为 `ready`/`starting`/`failed`，`state` 对应 `ready`/`degraded`/`starting`/`failed`。`startup_complete` 之后出现加载中不再写成启动失败。
- **停止原因可追溯**：`ManagedProcess.request_stop(reason)` 在 `application.log` 记录 `请求停止工作进程：组件=…，原因=…，进程编号=…`；调用方使用 `app-exit` 或 `component-retry:<组件>`。

## 能力级恢复

语音服务内部把 `initialize_session()` 拆成幂等的能力初始化：`_initialize_asr`、`_initialize_llm`、`_initialize_shadow`、`_initialize_tts`、`_initialize_controller`，`initialize_local()` 拆出 `_initialize_audio`、`_initialize_kws`、`_initialize_vad`。每个能力记录自己的最近一次错误（`_record_error` 写入 `_service_errors`），恢复成功后按能力清除。

| 能力 | 恢复动作 | 说明 |
| --- | --- | --- |
| `audio` | `_initialize_audio` | 重建采集与输入处理 |
| `asr` | `_initialize_asr` | 重连识别工作进程；VAD 缺失时显式失败而不是停留在加载中 |
| `llm` | `_initialize_llm` | 重建主模型客户端 |
| `tts` | `_retry_tts` | 重建合成路由并重放当前选择；播放器与设备时钟保持同一实例 |
| `kws` | `_initialize_kws` | 返回停用兼容状态。专用唤醒词由主识别流处理 |
| `speaker` | `_initialize_speaker` | 重连声纹工作进程并校验特征 |

调用链：`POST /api/v1/application/capabilities/{能力}/retry` → `ApplicationHost.request_capability_retry` → `retry_capability` → `POST /internal/application/control {action:"capability-retry", capability}` → `SessionRuntime.retry_capability`。

重试 `voice`（语音服务）时，宿主先区分启动失败与运行期故障。进程退出或初始化异常中断时重建语音进程。会话已建立且存在可重试能力时，优先恢复单项能力。宿主通过 `operation_lock`（操作锁）串行安排恢复，语音服务通过 `_session_lock`（会话锁）保护会话，同一能力恢复期间拒绝重复请求。

## 主监听门禁

`RuntimeState.can_start_reason` 给出不能开始监听的原因与分类：

| `code` | 含义 | 界面行为 |
| --- | --- | --- |
| `CAPABILITY_LOADING` | 缺口能力全部处于加载中 | 主页按钮显示“组件启动中”并禁用；`session.start` 被拦截并记住意图，能力就绪后自动开始监听 |
| `CAPABILITY_FAILED` | 存在非加载中的缺口 | 沿用会话控制器的错误提示；从本地组件页单独恢复 |
| `SESSION_ACTIVE` / `RUNTIME_ERROR` | 会话进行中 / 运行时错误态 | 沿用既有语义 |

用户主动 `session.stop` 会撤销挂起的开始意图；`_listen_resume_requested` 与既有的 `_tts_resume_requested` 同构。

## 界面呈现

- 远程客户端分别呈现配对、SSH（安全远程连接）管理连接、任务通道和服务端核心状态。未配对或断线不是本地组件失败；尚未取得服务端状态时不合成失败能力行。服务端正常监听、思考或播报期间 can_start（允许开始监听）可能为假，能力仍按实际服务状态判断。服务端组件加载使用 STARTING（启动中），不能写为 ERROR（失败）。
- 远程组件管理在独立管理连接建立后开放，不要求 Python（后端）核心已就绪；依赖核心的产品读取等待任务通道准备完成。组件页对未知业务状态显示等待，不引导修复客户端模型，也不调用本机能力重试。
- 全屏启动画面只在 `startup_complete` 为假或应用正在退出时出现；运行期故障改用页面横幅。
- `degraded`（部分组件不可用）时，横幅说明核心语音仍可用。核心启动失败时优先显示环境检查、界面或语音服务的具体错误。会话已建立后，横幅仅列出阻塞监听且已失败的能力，排除正在加载和已停用的能力。
- “查看本地组件”打开[组件设置](../guides/component-settings.md#故障定位与恢复)。已有模型或服务卡片直接显示其能力故障与恢复操作，音频设备等没有独立卡片的能力在语音服务分类内显示。单项能力恢复、所属进程重试与资源重置各自使用对应入口。

## 边界

- 不引入新的常驻看门狗；沿用 `monitor()` 的 2 秒轮询。
- 能力级恢复不替换播放器实例，避免会话控制器持有的引用与播放回调脱离。
- `analysis`（SmartTurn 语义结束判断、情绪背景和声学事件分析）仍是独立宿主组件，不并入能力级恢复。情绪和声学是可选通道，缺失或加载失败不阻断基础识别；双路精修位于识别进程，详见[音频增强说明](../guides/audio-enhancements.md)。
- 资源缺失、配置缺失与启动检查失败仍属于需要人工处理的终态，保持原有入口。
