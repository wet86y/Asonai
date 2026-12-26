# 测试、启动与现场验收入口

本文集中维护自动化测试入口、人工验收步骤和验证边界。架构与协议约束见[架构目录](../architecture/architecture.md)，安装及交付身份见[交付状态查询](../releases/current-release.md)。结果及问题记录按[文档写入与保留](../development/documentation.md#写入与保留)维护。
新验证的现场、报告与保留规则遵循[开发资产治理](../development/asset-governance.md)。后端、更新交接和音色设计验证已接入受管任务；成功回收现场，正常失败有限保留，未知中断不自动删除。涉及资产收录或提交资产时使用 `npm run assets:check`（暂存资产检查），容量维护时使用 `npm run assets:audit`（只读预算审计）；普通文档或界面修订不以资产审计为前置步骤。

## 按改动选择验证范围

先根据差异识别受影响的行为、直接调用方及共享契约，再选择能证明这些边界的最小充分检查。下表给出起点；后续区域与专项列表是候选入口，不要求整行、整节或全仓执行。纯文档及低风险、可逆的文案和样式调整，不为形式完整新增测试或测试夹具。

| 改动范围 | 默认验证 | 扩大范围的条件 |
| --- | --- | --- |
| 仅文档、注释与链接 | 文档内链、标题锚点及 `git diff --check`；核对修改的命令与实现 | 改到可执行配置、生成输入或运行时提示词时，按对应行为验证 |
| 语音预设统一上下文管理 | 按[连续步骤验收](../architecture/context-reuse.md#连续步骤验收)核对长期历史、请求副本及台账 | 改动交接、确认或恢复时，补测跨代理即时引导、迟到确认、压缩重建及结算重领 |
| 单页文案、局部样式与布局 | 在受影响页面检查实际渲染、长内容及窄窗口；行为有变化时运行对应组件测试 | 改到共享样式、弹窗或设计变量时覆盖其代表性使用处；不因此执行后端全量 |
| 前端组件、状态与交互 | 对应组件和直接调用方测试；修改 Vue 或 TypeScript 逻辑时做前端类型检查 | 改到入口、导入、静态资源或打包配置时做 `frontend:build`；修改服务契约时补对应服务测试 |
| 后端业务 | 对应测试文件或用例，必要时覆盖直接调用方和异常边界 | 共享调度、会话或跨模块契约变化时扩大到相关集成测试；依赖与公共基础设施变化再评估全量 |
| 原生宿主、设备与音频 | 复用本机工具链，以 `desktop:test:native` 的 `-Filter` 选择相关测试 | 特性组合、公共原生依赖或多个入口受影响时扩大到相应原生范围与成品验收 |
| DSH（代理执行宿主）插件 | 对应插件行为与消费该契约的后端测试 | 安装、预设、加载器、依赖或宿主组合变化时执行插件组合测试及对应隔离安装检查 |
| 构建、安装、迁移与发行 | 相关流水线测试和本次交付路径；数据保护、事务恢复及包一致性按对应规范核对 | 正式发行、依赖整体升级或广泛共享契约变化时，执行覆盖受影响模块的集成或全量回归 |

相关检查通过且没有新的改动、失败或未解决风险时停止验证。不要为了增加测试数量反复执行同一范围。遇到无关的既有失败，记录证据与影响；只有出现共享原因或受影响边界不明时才继续扩大。报告说明已执行、未执行或受环境阻断的范围，不能把定向通过写成全量通过。

主语音的等待与性能修订还遵循[实时链路开发手册](../development/realtime-voice.md)：按实际影响选择输入启动、转写唤醒与静默切换、慢生产者、快照归属及本机／局域网用例，避免新增验证步骤占住实时业务。测量分别记录检查点等待、装配、实际供应商调用和后台结算；普通模式与代理调试模式的数据分开，停止监听及组件启动区间注明。少量满足目标的样本不作为全负载时限保证，源码回归也不代替相应成品验收。无法绕开的主链阻塞需在实施前确认，不能用事后通过测试代替用户确认。

本仓库已移除实时输入并发测试中与实际使用不符的近端人声标记暂停场景。历史测试报告保留执行时的原始计数。日常性能和稳定性结论以实际用户交互及相应负载为依据；人为堆叠的超长待办、强制交错请求和快照挤出场景仅作实验记录。

## 命令范围与定向示例

在仓库根目录执行。日常后端、前端与 DSH 业务测试直接加载当前工作区源码，不要求先构建桌面、发布前端或插件安装包。TypeScript / Vue 使用已有执行器按需转换；锁定宿主与第三方依赖复用现有环境。后端参数透传给 pytest（测试执行器），成功后自动回收临时夹具。以下示例分别对应不同改动，按需选择：

```powershell
# 后端：选择相关文件，还可用 -k 或用例节点进一步筛选。
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_product_api.py
# 前端：-- 后的路径相对 apps/frontend，只运行指定 Vitest 测试。
npm run test --workspace @asonai/frontend -- src/interface/UiDialog.test.ts
# DSH：默认执行插件源码，-- 后可传文件和 Node 用例筛选参数。
npm --prefix integrations/dsh/asonai test -- test/bridge/session-settings.test.mjs
# 原生：选择包、库及名称；复用正式特性与现有增量缓存。
npm run desktop:test:native -- -Package asonai-desktop-common -Lib -Filter device_config
```

真实弹窗布局检查 `npm run frontend:check-layout` 同样从正式组件源码按需加载，不生成夹具发布包。Rust 源码测试仍需按变更增量编译测试目标；原生行为、真实插件安装包、加载器组合及发布内容的验收按实际影响单独选择，不能用源码用例通过替代。`npm run dev` 使用源码前端和 Python，但真实 DSH 宿主仍消费已有插件包；修改 DSH TypeScript 后，不能仅凭启动开发模式就认定新插件代码已生效。

局部布局可使用 `npm run frontend:check-layout -- --scene=history --viewport=390x600 --screenshots=failures`；`--list` 列出现有场景，场景与视口均可重复选择。默认保留全部布局及截图；定向结果明确记录范围，不能当作全部页面通过。原有动画等待与布局断言保留，报告分别记录检查、收尾及包含收尾的总耗时。

运行 `npm run frontend:check-layout -- --scene=progress`（后台任务进展布局检查），默认在 1200×680 和 960×540 两种窗口下分别检查执行中与答复后的工作台。核对两张卡片的高度比例、正文横向溢出、并列的控制台入口与完全权限开关，以及子代理分组。宽度小于 960 像素时后台协作栏隐藏，不能用该尺寸代替默认检查。

网页端在 `integrations/dsh/asonai`（后台代理插件目录）运行 `npm run test:package`（插件安装包验收）。其中的浏览器组件测试使用构建后的插件和模拟插槽，覆盖空清单、摘要、等待、受阻及提交失败。真实会话联调时还需确认宿主已加载本次插件包。

主流式快速模式的组件页布局使用 `npm run frontend:check-layout -- --scene=components --viewport=1200x900 --viewport=390x600`，复用正式控件及内存中的样例设置，检查开关状态、说明和窄屏折行，不连接真实模型或修改产品设置。并行验收已有浏览器占用时，可通过 `ASONAI_LAYOUT_PROFILE`（本轮独立渲染缓存目录）指定另一任务目录；只回收本轮已结束的隔离缓存，保留截图及报告。

仅修改观察核心的代表帧选择、拼图内容或冻结租约时，可先运行 `node --test modules/screen-observation/core.test.mjs`。它直接加载 JavaScript 源码，不启动浏览器或原生宿主；采集、宿主适配及真实像素变化再选择相应专项。

窗口持续观察的无新帧、单帧封定和错误恢复，按 `observation_client::tests`、`screen_observation::core::tests` 与 `window_graphics_capture::tests` 筛选原生回归；状态接收侧使用 `tests/test_observation_coordinator.py`。覆盖静止期间保留会话、不重复材料、候选按原采集时间封定、恢复后清除错误及保留真实缺口。模拟采样时间跳跃不代表已执行同等时长的真实浏览器观察。

截图与观察四角动效使用 `capture_indicator`（动画、亚像素运动、非等待投递和撤销生命周期）及 `observation_client::tests`（观察回归）筛选。需要实屏验收时，在 Windows 交互桌面分别执行下列入口。实屏用例临时创建夹具窗口并读取像素，验收角线的鼠标穿透、遮挡、缩放、截屏排除和回收行为。

```powershell
npm run desktop:test:native -- -Filter capture_corners_real_backends -Ignored
npm run desktop:test:native -- -Filter capture_indicator_product_routes -Ignored
```

`capture_corners_real_backends` 对照 GDI、DXGI 和 WGC 成图。`capture_indicator_product_routes` 覆盖本机短截图进程返回后继续播放、观察中截图复用四角、静态窗口超过两秒仍运行且无取帧超时错误、窗口及选区跟随、暂停恢复、停止和连接代次结束。真实浏览器长时间静止及切换标签页需在原场景复测；局域网成品验收还需在实际客户端触发采集，确认角线显示在目标设备，并检查网络延迟期间命令与动效各自推进。

| 命令 | 实际范围 |
| --- | --- |
| `npm test` | 全部前端 Vitest 与开发入口、代理调用及测试反馈 Node 用例；不自动启动 Edge 或构建发布包。单页仍使用文件参数。 |
| `npm run test:node` | 上述 Node 范围，默认简要输出，完整日志保存在 `.local/cache/reports/node-tests-latest.json`。 |
| `npm run test:dsh-entry` | 源码加载器、独立报告与观察专项入口的实际回归，需要现有锁定 DSH 开发环境；单独选择，不作为普通前端或 Node 回归的前置。 |
| `npm run test:all` | 保留原前端组合：`npm test` 加完整真实浏览器布局；不代表后端、DSH 或原生全仓通过。 |
| `npm run typecheck` | 前端类型检查。`frontend:build` 已包含同一检查，无需紧接着重复运行。 |
| `npm run frontend:build` | 前端类型检查及 Vite（前端打包器）构建，不构建原生宿主。 |
| `npm run build` / `npm run desktop:build` | 桌面产品构建，包含按输入状态复用或构建前端与原生产物；不作为普通 UI 修订的默认验证。 |
| `scripts/test-backend.py -q` | 未指定文件或用例时执行后端全量；优先指定文件/节点，单独 `-k` 仍需要全仓收集。默认终端摘要，完整输出、失败及耗时一起保存。 |
| `npm run desktop:test:native` | 缺省保留工作区及正式音频、SSH 特性；`-Package` 选包，`-Lib` 或 `-Example` 选目标，`-Filter` 选名称，`-NoRun` 只编译。不跳过 Cargo 的当前源码判定。 |
| `npm --prefix integrations/dsh/asonai test` / `run test:source` | 直接加载插件 `src` 的行为与观察测试，复用现有依赖，不构建插件、浏览器或桌面；可传具体文件及 `--test-name-pattern=...`。默认摘要，`--full-output` 显示过程。不包含读取/安装功能包的加载器及唤醒任务共存验收。 |
| `npm --prefix integrations/dsh/asonai run test:package` | 原完整入口：插件测试包构建、类型与依赖检查及全部插件组合测试。用于安装包、预设、加载器或宿主组合受影响的修订。 |

更新或验收正式程序包时，固定文件校验使用 `.local/Verify-Package.ps1`（正式包逐文件校验）。自动化检查不替代麦克风、真实供应商或干净设备验收；仅在相应行为或交付范围受影响时安排这些现场检查。

屏幕抓取与多模态用例需要 Pillow（Python 图片处理库）。项目运行依赖见 `apps/server/requirements.txt`（服务依赖清单），具体版本以运行锁为准；优先使用项目私有解释器及已有测试工具，避免为验证复制环境或无关安装依赖。

### 结果反馈与复查

后端默认结果为 `.local/cache/reports/backend-suite-latest.json`，DSH 源码结果为 `.local/cache/reports/dsh-source-latest.json`。每份结果包含本轮标识、选择范围、计数、失败、耗时及完整输出；结果与日志合在一个文件原子发布，避免并行写入时摘要与日志错配。固定摘要覆盖更新，不积累成功现场。报告写入失败提示并保留已有证据，不把已通过的业务断言改判失败。

后端 `--full-output` 同时显示原始输出，`--report-file <工作区内JSON路径>` 为并行任务选择独立报告，缺少路径会在启动测试前退出。终端显示最多三条有界失败原因，结果保留阶段、文件及行号；慢节点拆分 setup（准备）、call（执行）、teardown（收尾）耗时，避免将夹具关闭误归为业务计算。`--rerun-failed` 只复查该报告的失败节点；若上一轮收集失败，先显示对应文件和原因，再由调用者显式选择文件复跑。无失败时不启动、不回落全量；失败复查不能当作原范围完整通过。pytest 缓存、数据库和事件循环仍每轮隔离。

DSH 并行任务可用 `ASONAI_TEST_REPORT` 指定各自结果文件，建议使用绝对路径；显式 `--test-reporter=...` 可使用 Node 原生报告方式，此时不生成默认摘要。`node scripts/test-dsh-observation.mjs` 复用同一源码执行器，默认仅选择四个观察测试文件，宿主依赖与普通源码测试都使用锁定的已安装包；该专项不构建插件或宿主。

`scripts/test-native-observation.ps1` 默认仅执行常规原生及运行时契约；`-Reference`、`-Stress`、`-LegacyCapture` 和 `-RealCapture` 分别选择 JavaScript 对照、压力、旧采集和实屏。`-Ffmpeg` 也会显式选择旧采集；压力不再随普通契约默认执行。测试沿现有正式 Cargo 源配置和唯一目标缓存运行，所选范围写入本轮报告。

`npm --prefix integrations/dsh/asonai run test:computer:local -- --scenario table` 可选择真实本机夹具场景，`--list` 列出稳定编号；`--benchmark` 显式执行七轮取帧采样以及逐步和批次对照。默认完整功能范围仍保留全部工具覆盖断言，定向范围只报告实际执行项。插件直接加载源码，原生夹具仍由 Cargo 按变更构建；准备、模块加载、夹具启动与业务耗时分别记录，不将构建时间算成业务延迟。

### 工作台图片查看器验收

操作方式和历史范围见[工作台图片查看](../guides/screen-input.md#工作台图片查看)。图片查看器的组件、工作台接入和共享取图生命周期使用以下定向入口：

```powershell
# 图片手势、气泡接入、弹窗焦点、产品页面与演示页回归。
npm run test --workspace @asonai/frontend -- src/interface/CaptureImages.test.ts src/interface/CaptureImageViewer.test.ts src/product/ProductConversation.test.ts src/interface/ConversationMessage.test.ts src/interface/UiDialog.test.ts src/product/ProductApp.test.ts src/ui-demo/preview.test.ts
# 使用正式组件及内置图片，检查桌面、窄屏和矮窗口，不连接真实语音业务。
npm run frontend:check-layout -- --scene=image --viewport=1200x900 --viewport=390x600 --viewport=800x360
```

组件回归应覆盖：从任一缩略图按稳定附件标识定位；跨消息切图、同会话去重和其他会话隔离；追加、重排及等价描述更新保留当前图片与缩放；识别稿临时替换气泡后查看器继续工作；当前图片被移除时关闭。取图回归还应检查缩略图与查看器共享引用、失败重试和重连只发送一次新请求，以及关闭一方不取消另一方仍在等待的图片。

真实浏览器场景检查顶部操作栏已移除，两侧箭头在三种视口内完整可见；非中心点滚轮缩放保持原图片像素的屏幕位置，画布外页面不随滚轮滚动；左键拖动跟随指针，移出画布后松手停止；点击至最后一张后立即按左方向键仍能切回；退出后焦点回到缩略图。报告和截图保存在 `.local/cache/reports/frontend-dialog-layout/`（本机图片布局验收目录），按选择范围解读，不能视为全页面或真实设备采集验收。

修改 Vue（界面组件）或 TypeScript（带类型的前端语言）逻辑时执行 `npm run typecheck`（前端类型检查）。需要确认打包时执行 `npm run frontend:build`（前端类型检查与生产构建），不必紧接着重复同一类型检查；该命令只生成界面产物，不替换已安装的桌面程序。

### 主动框选与截屏验收

在仓库根目录按改动范围选择下列命令。工作台、快捷键设置页及悬浮模式都应能使用已注册的框选快捷键，录制期间暂停旧绑定，保存、取消或离开录制后等待真实注册结果。快捷键回归覆盖双击与真实松键、长按去重、普通组合键误触、退出取消及录制后恢复绑定。语音回归覆盖同轮附件、独立图片请求跳过心跳等待、过期材料和根代理收图。

```powershell
# 录制、恢复注册、启动补读与工作台图片展示
npm --workspace @asonai/frontend run test -- src/product/panels/ShortcutSettings.test.ts src/product/selection-binding.test.ts src/product/application-host-startup.test.ts src/product/ProductApp.test.ts src/product/ProductConversation.test.ts
# 原生按键匹配、系统注册及选区手势
npm run desktop:test:native -- -Package asonai-desktop -Filter region_selection
# 主动输入的松手边界、连续短按、停听重开、已有发言关联与迟到精修
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_active_shortcut.py tests/test_text_selection.py
# 本机与认证远端的选图、截图双图、窗口上下文及历史图片读取
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_region_selection.py tests/test_remote_region_selection.py tests/test_multimodal_context.py
# 按需截屏或持续采集传输有变动时另选对应回归
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_screen_capture.py tests/test_observation_transport.py
# 后台公开说明与模型专用窗口文字、请求重试及恢复
npm --prefix integrations/dsh/asonai run test:source -- test/bridge/images.test.mjs test/bridge/root-materials.test.mjs test/bridge/context-merge.test.mjs test/bridge/read-context.test.mjs
```

直接选中图片应只交付一张原图。核对无损压缩、共享内存、认证文件传输和兼容分片路径。长正文及图片分片在末片前无需逐片查询持久历史，来源信息随末片提交。按住期间的语音与材料应按手势合并，具体验收见[松手边界与异常恢复](desktop-acceptance.md#松手边界与异常恢复)。

鼠标拖选截图必须精确交付全局标注图和选区原图两张附件，关联窗口文字同时进入主语音与后台模型上下文，前台会话及新代理注入正文不含窗口字段。旧版第三张窗口图经核验后丢弃，历史读取不混入额外整窗图，独立指定窗口观察仍保留自己的图片。模型请求冻结窗口命中及缺失，迟到窗口资料不改变原请求重试；已知帧的恢复不重新收纳图片，冲突快照在登记窗口关联前拒绝。

采集实现或运行依赖有变动时，在已解锁的 Windows（操作系统）交互桌面执行实屏检查。动态夹具在遮罩下面变色，验证拖动过程中画面继续更新。窗口裁剪用例核对双图数量、窗口文本、选区像素及遮挡排除，共享内存用例核对原生客户端与受管解释器之间的读取回执。真实手势夹具会短暂移动指针、双击 F8（功能键）并在第二次按住时于自建窗口拖动，结束后恢复指针与前台；实屏用例须串行执行。

```powershell
# 核对受管解释器的固定依赖和依赖关系
& .\.local\runtimes\python\python.exe -I -B -X utf8 scripts/runtime_dependencies.py
# RUST_TEST_THREADS（测试线程数）：避免多个实屏夹具争用桌面
$selectionTestThreads = $env:RUST_TEST_THREADS
$env:RUST_TEST_THREADS = '1'
try {
  # 验证实时遮罩、鼠标点击拖选和跨进程图片交付
  npm run desktop:test:native -- -Package asonai-desktop -Filter region_selection -Ignored
  if ($LASTEXITCODE) { throw '框选输入及材料交付回归失败' }
  # 用优化构建验证双图、窗口文字、选区位置与遮挡排除
  npm run desktop:test:native -- -Package asonai-desktop-common -Lib -Release -Filter region_selection_real_window_and_exact_crop -Ignored
  if ($LASTEXITCODE) { throw '框选双图及窗口文字回归失败' }
} finally { $env:RUST_TEST_THREADS = $selectionTestThreads }
# 验证整屏桌面复制和 GDI（图形设备接口）回退
.\scripts\test-native-observation.ps1 -RealCapture
```

验证构建产物时，从正式客户端的 `--screen-capture`（单次截屏）入口解码全局 JPEG（有损图像）和选区 PNG（无损图像），核对裁剪尺寸。通过 `--screen-observation-worker`（持续观察进程）采集交替变色的测试窗口，确认收到两种颜色、代表帧的采集时间递增，且暂停后可以恢复并停止。验收记录保存在 `.local/reports/`。如果窗口裁剪进程以 `0xC0000005`（访问异常）退出，保留首次退出记录，分别记录通常条件与构建负载下的复测结果。

实际手势还应确认：快捷键保持按下时，空点击不退出，松开左键保留选区，再次拖动替换；鼠标捕获转移或抬起消息漏投时，选区冻结在首次观察到的抬起点，后续移动不会拉大选区。最后松快捷键只提交一次，取消或切换窗口后不提交旧选区。新启动时，即使进度推送连接在线但漏收事件，也应完成启动补读并自动启用业务和框选。

### 模拟恢复与固定夹具

付费模拟先用少量能区分候选的反例，再按实际问题扩大场景与重复次数。能从已保存输出重新判断的格式或语义问题先离线重判；新输入或新模型仍需相应实测。格式、业务状态、模型语义和实际设备结果分别记录，不能用格式通过替代语义通过。

`scripts/simulation_results.py` 提供测试驱动可复用的请求身份、完成结果恢复和离线重判，不调用模型。身份包含准备发送的无凭据正文、Schema、模型选项及驱动版本；端点默认识别明确的 API 版本键及凭据键，其他查询参数由测试驱动显式声明为非秘密行为参数或凭据。未分类参数在本地计划装配阶段报错，避免不同路由误复用；不记录凭据或未知查询值，也不为分类增加模型请求。同一用例名不足以复用，失败与部分输出不计为完成。请求结果先保存，再关闭连接；关闭失败另记清理诊断并仍报告异常，已完成响应不会因此变为待请求。

重判保留原始响应与原预期，另存当前预期、预期版本及判定版本；缺少源记录时报告未能执行。历史无身份结果只能显式离线评估，不自动升级为可恢复请求。本机日志场景仍需要人工语义判断，当前 `--reassess` 明确输出格式检查结果及 `semantic.status=not_evaluated`（语义未评估），不将 Schema 通过计为业务语义通过。

既有本机 `observation-prompt-systematic/run.py` 已接入上述工具，新记录写入 `identified-v1`，旧报告原位保留。它支持 `--list`、`--case`、`--arm`、`--format`、`--repeats`、`--dry-run` 与 `--reassess`；CLI 初筛默认每组合一次，先查看计划的待请求数量，少量通过不能证明稳定成功率。该脚本与历史材料留在 Git 外；跨检出所需的小型输入、场景辅助及来源说明随实际消费方维护，参见[夹具说明](../../tests/fixtures/README.md)。

## 手动隔离验收

DSH（代理宿主）安装、取消与恢复专项只允许使用本仓库 `.local/tmp/`（隔离临时目录）的直属子目录。通过 `ASONAI_DSH_TEST_ROOT`（宿主验收工作区）指定独立的 `dsh-npm-*`（安装测试）或 `dsh-npm-retry-*`（中断重试测试）目录。原生工作区定位器另用 `ASONAI_QUALIFICATION_ROOT`（验收根目录）指定仓库内隔离位置。

产品 SSH 验收辅助程序在编译时读取 `ASONAI_ACCEPTANCE_HOST`、`ASONAI_ACCEPTANCE_USER`、`ASONAI_ACCEPTANCE_FINGERPRINT` 和 `ASONAI_ACCEPTANCE_CLEANUP_ROOT`。在本机 Git 忽略的配置（如 `.local/config/device-ssh-acceptance.ps1`）中登记这四项，构建 `device-product-ssh-check` 示例前加载。固定目标相关命令在缺少配置时退出；配置过的验收辅助程序含本机目标信息，仅用于获准的验收环境。

## 文档检查

仅修改 Markdown（文档标记语言）时，执行文档内链与标题锚点检查及差异格式检查：

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/check-doc-links.py
git diff --check
```

检查器读取已跟踪的 Markdown / MDX（文档标记语言）及 `docs` 下未忽略的新文档，不遍历本机资源和依赖目录。它检查行内链接、图片、HTML（网页标记）导航与 Markdown 标题，忽略代码示例和注释；引用式链接、缩进代码块和扩展语法不在当前解析范围。外部网站可用性与产品行为需按实际任务另行核实，不能从本地引用检查通过推断。

## 区域与测试入口

| 区域及中文说明 | 测试入口及中文说明 |
| --- | --- |
| 独立应用宿主、启动预算、进程树、状态接口与退出 | `tests/test_application_host.py`、`tests/test_startup_optimizations.py`、`tests/test_dsh_runtime.py`、`apps/frontend/src/product/application-host.test.ts` |
| 启动首屏、错误兜底、维护进度及窗口交接 | `apps/frontend/src/runtime/startup-fallback.test.ts`（超时、迟到挂载及错误重试）。现场按[应用生命周期](../guides/application-lifecycle.md)检查 |
| 能力就绪分档、探测去抖与能力级恢复 | `tests/test_state.py`、`tests/test_application_host.py`、`tests/test_capability_recovery.py`、`tests/test_listening_capability_gate.py`、`apps/frontend/src/product/application-host.test.ts`、`apps/frontend/src/product/ProductApp.test.ts` |
| 便携路径、旧数据导入、组件校验与安全归档 | `tests/test_portable_paths.py`、`tests/test_desktop_packaging.py` |
| 设备设置、名称、入站连接与缺组件本机管理 | `apps/frontend/src/management/DeviceSettings.test.ts`、`apps/frontend/src/product/device-display-name.test.ts`、`apps/frontend/src/product/remote-client-runtime.test.ts`；原生 `device_config`（设备配置）、`device_trust`（设备信任）、`device_management_contract`（管理契约）、`connection_control`（连接通知）测试；后端 `tests/test_product_api.py`（入站控制）及 `tests/test_startup_resource_readiness.py`（广播准入）。操作与状态定义见[设备连接指南](../guides/device-connection.md)。 |
| 设备资料与桌面执行 | [快照刷新、分页与语音心跳](../../tests/test_device_materials.py)、[配对设备资料通道](../../tests/test_device_business_channels.py)、[DSH 正式工具注册与窗口引用](../../integrations/dsh/asonai/test/bridge/computer-tools.test.mjs)。真实取屏和无窗口合成图的验收入口见[桌面验证指南](../guides/device-window-control.md#验证)。 |
| 构建内容复用、同包交付、安装失败与进度 | `tests/test_desktop_pipeline.py`、`scripts/test-start-desktop-build-arguments.ps1`；执行规范见[同包交付流程](../development/desktop-pipeline.md) |
| 桌面原生路径与启用组合 | `scripts/test-native.ps1`（原生测试入口），按测试名称使用 `-Filter` 筛选，复用受管工具链、特性与缓存 |
| 资源下载、复制、摘要与首次安装启动 | `apps/frontend/src/management/ManagementApp.test.ts`（管理页状态回归）；原生资源与宿主测试按实际修改选择。隔离下载验收的 `qualification`（隔离验收特性）及构建组合见[同包交付流程](../development/desktop-pipeline.md) |
| ASR（自动语音识别）分块、连续来源与最终刷新 | `tests/test_asr_worker.py`、`tests/test_asr_worker_protocol.py`、`tests/test_asr_continuous_worker.py`、`tests/test_continuous_input.py` |
| 程序音与主流式识别隔离 | `tests/test_observation_audio.py` 验证旧请求无法借用主路、用户精修优先和单片串行。`tests/test_observation_audio_switch.py` 验证旧积压释放、纯音频任务结束、混合任务按原选择恢复。结合 `tests/test_observation_api.py` 和代理插件源码测试核对工具参数、回执和模型实际收到的材料。 |
| 独立采集、远端媒体与输入连续性 | `tests/test_audio_input_process.py`、`tests/test_remote_media_process.py`、`tests/test_realtime_input_concurrency.py`；按影响补原设备媒体、声纹、程序音及 KWS 用例 |
| 屏幕抓取、图片预处理与多模态上下文 | `tests/test_screen_capture.py`、`tests/test_multimodal_context.py`；需要 Pillow（Python 图片处理库），已列入 `apps/server/requirements.txt`（服务依赖清单）并固定在运行锁中 |
| Bridge 2.0（第二版桥接协议）、二等信箱与 DSH（代理执行宿主）事件 | `tests/test_dsh_bridge.py`、`tests/test_bridge_v2_information.py`、`tests/test_secondary_mailbox.py`、`tests/test_scheduler_staircase.py`、`tests/test_durable_shadow_mailbox.py` |
| 根信箱、双向投递与材料省略 | [可控时钟与交流降级](../../tests/test_root_scheduler.py)、[提醒、引导、重置与模拟设备变化](../../tests/test_root_delivery.py)、[实际模型请求的材料投影](../../integrations/dsh/asonai/test/bridge/root-materials.test.mjs)；[根运行验收口径](../architecture/root-agent-runtime.md#验证入口) |
| 后台代理、上下文与台账 | `tests/test_shadow_agent.py`、`tests/test_session_ledger.py`、`tests/test_conversation_runtime.py`。真实 DSH 加载器使用 `integrations/dsh/asonai/test/loader-composition.test.mjs` 验证根会话工具作业，以及根和卡片按各自预算压缩。辅助模型传输使用 `tests/test_auxiliary_responses.py` |
| TTS（语音合成）、语音准入与分段发送 | `tests/test_minimax_tts.py`、`tests/test_speech_admission.py`、`tests/test_sentence_scheduling.py` |
| 声纹身份识别 | `tests/test_speaker.py`、`tests/test_speaker_backend_selection.py`、`tests/test_campplus_engine.py` |
| 转写唤醒、对话准入与续办 | `tests/test_assistant_dialogue.py`、`tests/test_transcript_wake.py`、`tests/test_transcript_store.py`、`tests/test_continuous_input.py` |
| 静默调度与旧版唤醒兼容 | `tests/test_scheduler_staircase.py`、`tests/test_kws_always_on.py`、`tests/test_kws_wake_window.py` |
| Product UI（产品界面）与空输入展示 | `apps/frontend/src/product/useProductAdapter.test.ts`、`apps/frontend/src/conversation-log.test.ts`，按受影响组件选择；界面检查见[UI 验收与维护](../development/ui-standards.md#验收与后续维护) |
| 组件内存、进程显存与设备环境 | `tests/test_gpu_environment.py`、`tests/test_runtime_resources.py`、`tests/test_application_host.py`、`tests/test_product_api.py`、`apps/frontend/src/product/ProductApp.test.ts` |
| 唤醒任务归档删除与旧任务迁移 | `tests/test_wake_task_api.py`、`integrations/dsh/asonai/test/wake-tasks/task-service.test.mjs`、`apps/frontend/src/product/ProductApp.test.ts` |
| [根与子代理统一调度](../architecture/agent-dispatch.md) | 在插件目录运行 `node test-source.mjs test/dispatch.test.mjs test/dispatch-delegate.test.mjs test/dispatch-observer.test.mjs test/dispatch-research.test.mjs test/bridge/job-continuation.test.mjs`（目录、三类适配和真实宿主交互回归）。检查短编号归属、共享代理单停、重送去重、撤销隔离、提交期追加、同卡续研、正文和配置分项回执。再用完整包验收核对实际模型请求中的四个入口、旧提示退役和子角色通信。 |
| 根代理委派屏幕观察 | 运行 `.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_observation_delegation.py tests/test_observation_api.py tests/test_screen_companion_action.py`（委派、接口与主语音职责回归），检查剧变唤醒、积压消费、时间回看、改派和停止后的旧结果隔离。插件侧运行 `npm --prefix integrations/dsh/asonai run test:package`（完整包验收），检查真实宿主中的父子关系、只读权限、低推理强度、模型跟随和检查点。现场连续采集与真实模型推理另行验收。[委派回归用例](../../tests/test_observation_delegation.py) |
| DSH 统一插件、组件依赖与加载生命周期 | `npm --prefix integrations/dsh/asonai run test:package`、`tests/test_dsh_profile.py`、`tests/test_dsh_setup_backup.py`；维护要求见[DSH 插件维护手册](../guides/dsh-plugin-maintenance.md) |
| 快速／深度模式与策略归档 | `tests/test_reasoning_modes.py`、`tests/test_reasoning_policy.py`、`apps/frontend/src/composables/useAsonai.test.ts`、`apps/frontend/src/ui-demo/UiDemoApp.test.ts` |

## DSH 插件专项回归

- [配置档接管回归](../../tests/test_dsh_profile.py)应覆盖新旧工作区并存、第三方目录联接、历史卡片、待执行作业及已归档唤醒任务。连续执行两次迁移后，登记顺序与实体一致，置顶和归档索引不再指向已移出的会话，旧任务不重放，归档可读且不重复生成。启动验收同时检查主语音和代理宿主，单独看到语音核心就绪不足以确认工作区加载成功。
- [插件更新回归](../../integrations/dsh/asonai/test/compatibility.test.mjs)模拟同一进程中旧包目录已删除的情形。验证元信息从当前安装位置重读，第二次仍失败时保留诊断。真实包验收另核对主入口与子入口的本地化标题、说明和图标，保留用户的启用选择。

### 插件兼容性验收

从[兼容性核对与登记](../guides/dsh-plugin-maintenance.md#兼容性核对与登记)确定受影响规则，按下表选测。命令从仓库根目录执行，使用仓库内依赖和独立夹具。

| 变更 | 验收重点 |
| --- | --- |
| 清单、工具名、配置继承 | 运行 `npm --prefix integrations/dsh/asonai run test:source -- test/compatibility.test.mjs`（规则与装配源码测试）。验证显式设置优先、原配置保留、相近社区包名不被误判。 |
| 预设默认值、配置保存、启动准备 | 运行 `.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_dsh_preset.py tests/test_dsh_profile.py tests/test_dsh_runtime.py`（后端预设、配置档和运行时测试）。确认修改普通默认预设后语音仍显式选择影子预设。 |
| 共享服务、工具或后台入口 | 用下方真实宿主验收对照绑定语音、普通预设和未绑定影子预设。检查实际调用、提示词、任务触发、取消、恢复及交付次数。部分冲突须能保存设置且不影响普通预设。 |
| 隐藏、替换或全局禁用 | 同时检查插件列表、详情、市场和推荐、代理直接操作、手写补丁和嵌套配置。验证启动及热重载都保持隔离，拒绝操作不改写用户选择。界面改动另做实际页面验收。 |
| 宿主升级 | 核对目录差异、模块版本、适配位置与加载顺序。补测新增入口和旧配置迁移，记录未覆盖的平台或可选插件。 |

涉及安装版宿主时，在独立的 PowerShell（命令行环境）会话中指定本仓库已安装的固定版本。未指定时，源码宿主测试不能证明安装版加载适配已生效。

```powershell
$env:ASONAI_DSH_TEST_RUNTIME = (Resolve-Path -LiteralPath '.local/runtimes/dsh').Path
npm --prefix integrations/dsh/asonai run test:package
```

`ASONAI_DSH_TEST_RUNTIME`（验收宿主目录）只用于本次测试进程。上述命令构建独立插件测试包。电脑控制用例只验证注册、技能和配置热切换，真实设备操作仍按对应现场验收执行。

### 按组件选择回归

修改插件时，按受影响的桥接、预设、调研卡片或唤醒任务选择相关源码测试。默认入口沿用既有断言，将原测试包的模块导入解析到当前 `src`，提示与版本直接读取当前配置及包清单，不读取旧插件编译模块或执行构建；正式构建入口保持原有检查。下列命令是各子域的候选入口，不因同属插件而全部执行；涉及宿主加载或插件组合时使用完整包测试：

```powershell
npm --prefix integrations/dsh/asonai test -- test/bridge/session-settings.test.mjs
npm --prefix integrations/dsh/asonai run test:package
.local/runtimes/python/python.exe -B -X utf8 scripts/test-backend.py -q tests/test_dsh_profile.py tests/test_dsh_preset.py tests/test_dsh_runtime.py tests/test_dsh_setup_backup.py
.local/runtimes/python/python.exe -B -X utf8 scripts/test-backend.py -q tests/test_presearch.py tests/test_dsh_bridge.py tests/test_wake_task_api.py
```

完整包测试覆盖宿主和浏览器类型检查、组件与依赖检查、官方浏览器构建、桥接及任务回归，以及真实官方加载器的隔离组合测试。组合测试使用独占临时数据目录、随机回环端口和本地模型替身，不访问真实模型供应方，也不读写生产任务；测试产物位于 `.local/build/dsh/bundles/asonai-test`（隔离测试包），正式构建不包含测试专用依赖链接。回归需验证行为边界，不能只用字符串匹配代替执行测试，也不能用手工上下文组合替代真实加载器测试。加载器测试应覆盖唯一安装包、完整预设、浏览器模块唯一注册和组件卸载清理。

修改执行审批时，覆盖[执行审批验收](#执行审批验收)中受改动影响的路径。

修改 PowerShell（脚本引擎）版本提醒时，运行以下专项源码测试，覆盖首次声明、版本及程序路径变化、恢复去重、未知状态、代理工具可见性、并发取消和卸载清理。测试包含真实宿主会话及持久上下文追加，版本探测使用独立夹具；真实解释器查询及远端设备执行仍按实际影响单独验收。运行机制见[版本提醒说明](../guides/dsh-plugin-maintenance.md#powershell脚本引擎版本提醒)。

```powershell
npm --prefix integrations/dsh/asonai test -- test/bridge/powershell-context.test.mjs
```

修改研究服务时，按改动覆盖旧监控关闭配置的升级、已有卡片及旧父会话迁移、研究成功后根自主开题、五项并发与同卡执行器释放、固定低强度、同卡继续／升级／重试、回收后会话恢复、已有卡片操作权限、合并提交与来源归档或搜索到期后断网收尾。修改后端契约时验证权威快照、语音读取入口和业务拒绝状态码传递。真实官方检索与语音现场按实际影响分别验收，记录使用的供应方及环境。

修改安装、配置迁移或摘要规则时，另运行隔离安装检查：

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/dsh-diagnose/plugin-install-smoke.py
```

该检查使用当前解释器加载隔离测试夹具，验证受管补丁保留、生产宿主闭包及覆盖更新恢复；成功后自动回收夹具，不创建项目或环境副本。

`tests/test_dsh_profile.py` 的本地功能包安装回归复用已安装的锁定宿主，在隔离配置档中经官方插件入口离线添加一个本地测试包，覆盖旧版本依赖迁移、正常与冻结重装、丢失链接后的强制重建、安装失败及搬迁后直接卸载测试插件。用户配置和其他插件选择必须保留，不允许回到注册表下载项目私有包；宿主尚未安装时跳过该项实际安装回归，不把跳过记为通过。

需要单独验证已安装 DSH 与项目插件的组合时，可为 `test:package`（完整包测试）设置 `ASONAI_DSH_TEST_RUNTIME`，指向本仓库 `.local/runtimes/dsh`；同一测试仍创建独立数据目录、使用本地模型替身并检查锁定版本，不启动语音服务，也不需要完整桌面构建。启动就绪耗时、本机接口响应耗时和模型耗时应分开记录；该隔离结果不代表正式程序已经更新。运行记录与耗时留在 Git 外，按[写入与保留](../development/documentation.md#写入与保留)管理。

## 统一设备执行验收

并用场景另见[配对端并用验收](#配对端并用验收)。

### 配对端并用验收

完整程序和配对端都应登记 `desktop_cua_v8`（第八版电脑控制能力）。用独立测试窗口准备固定按钮、可滚动列表、输入框和本地提交计数器。只使用测试文字，关闭对外发送。每项分别记录原任务回执与窗口实际效果，现场日志和截图留在本仓库的 `.local`（本机资源目录）。

| 操作 | 验收依据 |
| --- | --- |
| 在另一窗口连续移动鼠标、横向和纵向滚动超过 2200 毫秒，再用触控板惯性滚动 | 后台按钮仍能操作，不触发 `USER_ACTIVE`（用户主动操作拦截），不撤销交接或重复审批 |
| 让侧栏时间变化，分别点击固定按钮和滚出原位置的列表项 | 固定按钮仍可点击，移动的目标需要重新定位，原位置的新对象不得被误点 |
| 关闭测试窗口的控件树支持，保留截图授权，再撤销截图授权 | 有可靠画面时可定位，缺少必要证据时暂停对应动作，不绕过采集设置 |
| 用户修改待写入的测试框，随后在真实输入期间主动按键或拖动 | 分别记录焦点、指针及文本变化。近期输入不触发空闲等待。用户明确要求停止时核对已派发步骤和未执行尾部 |
| 模拟普通动作超过 4 秒仍未返回，随后让原调用结束 | 结果未知时查询原任务并读回测试计数器，不重放动作，不补发第二份终态回执 |
| 在隔离窗口中分别验证每次按住 5 秒的单击、双击 | 动作预算分别为 9 秒和 14 秒，核对按下和释放次数，确认未被普通动作的 4 秒时限截断 |
| 关闭完全权限，模拟通知失败、进度未更新，连续选择应用超过 40 次 | 后续调用仍能执行，无交接询问、权限卡片或审批等待 |
| 提交后模拟回执丢失，查询原任务并读取本地计数器 | 已产生的效果只出现一次，不能依据作业结束宣称提交成功 |
| 将旧版客户端接入测试环境 | 不向旧端降级派发，不转往其他设备。单独记录连接、语音和音频是否可用 |

自动化夹具与真人并用分开验收。合成输入事件只能验证事件分类，本机窗口测试无法证明配对端的真实键鼠竞争或主语音播报效果。

### 统一设备执行回归入口

按[统一设备执行合同](../architecture/device-execution.md)选择执行上下文、原生后端、手动权限和文档路由的定向测试。插件源码入口覆盖 `execution-context.test.mjs`、`category-authorization.test.mjs` 和受影响工具测试；后端覆盖 `test_device_remote_session.py`、`test_device_router.py`、`test_product_api.py`、`test_dsh_approvals.py`；原生使用 `scripts/test-native.ps1 -Package asonai-desktop-common -Lib -Filter execution_`。共享布局变化同时编译受影响的桌面与安装器验收目标，复用原增量目录。

先用以下本地入口复核候选组合。设备被占用时只使用回环地址、临时凭据、独立管道和自有测试窗口。不要读取个人连接配置或向已登记的实际主机发出探测。

| 范围 | 验收方法与判据 |
| --- | --- |
| 设备配对与执行目标 | 用 `DeviceSettings.test.ts`（设备设置测试）核对本地和远程配对入口，用 `native-approval-tools.test.mjs`（受管工具测试）和 `tool-guidance.test.mjs`（工具说明测试）核对代理仍可选择设备及工作区，且不提供独立主机参数、目录或命令。 |
| 桌面原生组件 | 运行 `tests/test_device_cua.py`（原生组件与就绪测试）和 `test/bridge/computer-tools.test.mjs`（插件桌面工具测试）。按[随包交付要求](../development/desktop-pipeline.md#电脑操控组件随包交付)比较完整程序与轻客户端的落盘文件，完成自检并核对旧代次引用失效。 |
| 输入与观察 | 按[本机桌面夹具入口](../guides/device-window-control.md#验证)检查完整及增量观察、独立读回、待批继续观察、拒绝时零派发和原任务查询。系统粘贴缺少任一必要授权时，剪贴板和目标窗口均不得改变。首次冷启动、预热和连续采样分别记录。 |
| 现场复核 | 真实输入法提交、抢占焦点、持键中断释放、跨机媒体分别验收。模拟回执或本机管道不能代替现场结果。 |

真实双机使用 `device-execution-check` 无界面辅助程序及 `device-execution-probe.mjs`，复用正式认证、任务、文件通道、原生分发器和 DSH Loader。现场主机、临时凭据及路径留在 Git 外；可通过 `ASONAI_EXECUTION_ACCEPTANCE` 指定隔离现场配置，`ASONAI_EXECUTION_DOCUMENTS` 指定由 `execution-documents.py` 生成的测试材料。远程正在使用时，不启动桌面交互、通知、真实输入或音频，不替换正式程序。辅助程序采用普通交互账户令牌与有界专用线程栈，结束后回收自建任务、隧道、临时凭据和材料。

桌面兼容专项复用同一验收程序。只在独立工作区使用一次性主机指纹和客户端凭据，验证完毕回收测试连接资料。测试辅助程序必须在已登录的普通用户交互会话中运行。针对远端桌面的两种模式都只登记桌面合同，不能用来运行通用命令或操作真实应用。

| 测试模式 | 行为和判据 |
| --- | --- |
| `desktop`（新版桌面端） | 依次传入隔离验收目录、临时连接文件、回环端口和已校验轻客户端的 `app`（程序本体目录）。原生健康检查就绪后才请求能力协商。只放行固定的无匹配应用查询，按原请求编号复查结果。 |
| `legacy-desktop`（旧能力集合） | 使用相同的前三个参数，只声明原有桌面能力。新请求应在台账受理前拒绝，不能产生一条执行结果未知的记录。 |

服务端省略 `desktop_cua_version`（电脑操控能力版本）或版本不匹配时，请求原生能力的新版客户端应拒绝建立租约并提示同步升级。重新建立连接时记录新代次，并确认原编号查询不会引发重复动作。兼容模式只复现协议差异，旧版成品互连应单列。按测试目的主动关闭服务端会话后，旧轮询可能返回 409（会话已失效），不得将其描述为正常退出。


覆盖可信初始设备、持续拦截、单次覆盖不改变默认、同作用域重连、实际目录替换、子代理独立继承、读写与搜索、参数自动传输、普通命令与取消真实终态、Office 缓存授权及临时产物交付。断线结果未知按原请求查询，不重放。分别核对跨工具、跨设备、窗口失效、取消、排队作业及核心重启后的实际权限。

新版桌面夹具使用正式设备回执日志。测试断线恢复时，在同一轮独占目录复用未结算的回执和临时身份，确认断线前任务先显示未知，重连按原编号补交后只结算一次。不要在不同验收轮次混用目录。

物理双屏使用 [双屏专用窗体](../../tests/fixtures/DualDisplay.cs)。使用微软桌面运行库 4.8 的 64 位编译器生成窗口程序，引用系统窗体、绘图和网页扩展程序集。将程序放到独立验收目录，轻客户端解压到同目录的 `client`（客户端子目录），核对归档和程序摘要。仅在空闲、已解锁的普通交互会话启动，设定外部超时。逐屏核对窗口物理落点、中文写入读回和选区标记，检查 `dual.jsonl`（逐项结论）及退出码。只保留位置、缩放和命中计数，不保存画面。两屏缩放相同时单列差异缩放未验证。

现场测量单列文件传输及文档往返耗时、搜索的客户端进程 CPU／I/O、包体和增量编译。进程测量包含同进程后台业务，不能解释为工具独占开销；未测项标为未验证。报告、截图、性能数据及中间材料遵循 Git 外保留规则，不能把单元测试代替真实双机闭环或实体语音验收。

### 电脑控制与统一观察的验收边界

截至 2026 年 12 月 13 日，[电脑控制](../guides/device-window-control.md)和[持续观察](../architecture/screen-observation-principles.md)已接入统一设备执行层。正式设备使用同一完整安装器同步升级。下列涉及轻客户端的专项测试才需要[按需准备验收包](../development/desktop-pipeline.md#轻客户端专项验收)。更改桌面操作或角色时，先更新[桌面合同来源](../../scripts/desktop_contract.py)，同步生成三端清单，再运行跨语言一致性检查和宿主入口回归。历史故障样本独立维护，新增动作还需提供有效参数与目标。

| 验收范围 | 本轮已验证 | 仍需单独验证 |
|---|---|---|
| 本机执行 | 正式插件加载、批次操作、局部观察、结构订阅和中文读回 | 本机夹具模拟了审批答复、音量写回、清单及历史索引 |
| 真实双机 | 通过认证链路下发固定应用查询，回执入账前断线，客户端重启后按原号补交一次，未重放操作 | 正式界面六位码配对、覆盖安装、真实模型驱动远端操作 |
| 物理双屏 | 在远端本机独立运行轻客户端工作进程，验证上下错位双屏的窗口定位、后台中文写入和选区采集 | 两屏均为 125% 缩放，异缩放跨屏拖动待测 |
| 持续观察 | 本机验证三通道的七种非空组合及四目标并行，画面状态与修订号在同一把锁内采样 | 真实双机多目标与真人语音并行、长时间运行，音频独立推送仍可能带来相同状态 |

复测时分别记录模型请求、设备批次和含复核的往返次数。逐步执行与合批执行使用相同任务，审批等待单列。与旧版本比较时还需固定设备、模型和授权方式。原始记录见 `.local/reports/desktop-control-20261213/field-audit.md`（本机专项验收索引）。

## 根代理混合运行与电脑程序验收

根预设使用原生业务工具与电脑程序共存的装配，接口和生命周期见[根代理混合运行](../architecture/root-agent-hybrid-runtime.md)。源码入口为 `npm --prefix integrations/dsh/asonai test`（插件源码回归），功能包入口为 `npm --prefix integrations/dsh/asonai run test:package`（独立插件包和真实加载器组合验收）。变更私有派发、审批或清理时，重点覆盖 `hybrid.test.mjs`（持续运行和真实宿主）、`computer-program.test.mjs`（官方方法适配）、`official-computer-api.test.mjs`（官方对象、失效代次及根入口隔离）、`test_device_cua.py`（设备接口）和 `test_device_task_journal.py`（任务受理、持久取消及原任务对账）。

现行电脑能力为 `desktop_cua_v8`（第八版原生电脑控制能力），预览为 `window_preview_v2`（第二版窗口预览协议）。验收须核对根程序没有旧整套观察／读取／控制／应用入口及 `tools`（低阶工具空间），所有新动作统一走 `desktop.execute`（统一桌面执行）。`test_desktop_result.py`（大结果还原）及 `test_device_business_channels.py`（签名业务通道）覆盖大正文、实际执行证明、单次消费和原任务对账；材料失败不得丢失已执行前缀或阻断持有输入释放。旧协议只允许读取历史回执，不能为历史夹具重新开放执行。

历史专项夹具 `computer-local-run.mjs`（本机控制场景）和 `privilege_fixture.rs`（权限专项）仍含退役协议，不能用作第八版正向验收；使用前须迁移至官方对象及统一执行入口。自动化、真实独立窗口捕获和正式产品现场分别记录，当前证据及未验证范围保存在 `.local/reports/desktop-unification-20261216`（统一桌面维护证据目录）。

真实系统验证须另获现场授权。使用独立窗口，普通身份遇到明确的高权限目标拒绝时，检查根代理经主语音信箱提醒一次。用户在目标电脑手动设置管理员启动并重启后，重新获取应用与窗口对象，核对操作与读回。已是管理员仍失败时返回具体原因。结果未知时只查询原任务。

文件接口隔离测试不能代替完整的任意代码隔离验证。桌面产品、真实双机、语音和系统授权的现场结果单独记录。

### 电脑程序自适应等待验收

在仓库根目录运行下列命令。先验证[三种等待方式](../architecture/root-agent-hybrid-runtime.md#选择等待方式)的语义，再比较耗时。设备端必须使用与本次源码对应的原生组件，旧组件没有就绪票号时应沿用原计时。

```powershell
# 解析、计时、真实宿主装配和模型收到的操作指南
npm --prefix integrations/dsh/asonai test -- --test-concurrency=1 test/bridge/adaptive-parser.test.mjs test/bridge/adaptive-waits.test.mjs test/bridge/hybrid.test.mjs test/bridge/official-computer-api.test.mjs
# 隐藏窗口、设备协议、注销清理与远端会话
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_program_readiness.py tests/test_device_cua.py tests/test_dsh_archive_fault.py tests/test_device_remote_session.py -q
```

- **执行顺序。** 在就绪、未就绪、旧设备、断线、迟到和设备换代场景下，确认后一动作只执行一次。原计时到期不等待监听清理，明确固定延时不被缩短。
- **设备证据。** 隐藏窗口验证标题、位置、关闭和失效票号。不可激活窗体验证控件延迟出现、重名、替换及事件清理。真实浏览器、输入法和远端设备仍需在各自环境中核验。
- **取消隔离。** 就绪查询断开后让同一程序的迟到回执到达，核对只丢弃查询反馈、后续输入恰好派发一次、原释放票号仍有效。普通动作真正取消时保留原清理。
- **原生登记隔离。** 在独立桌面向探测管道只写半帧，普通输入完成后再补齐，核对旧票失效、新票可用、进程和代次保持不变。桌面公共库的 `readiness`（就绪专项）还应覆盖登记无回执、迟到帧、错误编号、代次不符和损坏帧。远端验证探测队列占满仍可领取普通操作，探测反馈信道占满仍可交付动作回执。
- **回执与成本。** 核对模型请求次数、截图次数、内部就绪查询次数和父作业结算时间。首回执可能只表示作业进入后台，不能用它代替最终耗时。

在交互会话中，可用 `ASONAI_WAIT_LIVE`（独立窗体实测开关）验证实际刷新、控件出现、从只读转为可写、输入及读回。窗体和控制组件均在新建的私有桌面上运行，不切换用户桌面。分别通过批次查找和控件树定位输入框，核对每轮输入一次，并独立检查可用状态与完整值。计时区分两段就绪等待、定位耗时和最终读回耗时。先按当前组件锁构建本地原生组件，再在仓库根目录运行以下命令。

```powershell
$before = $env:ASONAI_WAIT_LIVE
try {
    $env:ASONAI_WAIT_LIVE = '1'
    & .local/runtimes/python/python.exe -I -B -X utf8 scripts/test-backend.py tests/test_program_live_input.py -q -s --full-output
} finally {
    $env:ASONAI_WAIT_LIVE = $before
}
```

#### 刷新后输入的验收记录

2026 年 12 月 19 日在本机私有桌面交替执行四组配对测试。每组使用同一窗体、相同的刷新和输入程序，分别关闭和启用等待改写。两组按类型和名称查找唯一输入框，两组读取控件树后向新焦点输入。窗体先创建只读输入框，随后允许写入。原脚本两处定时均为 500 毫秒。

| 检查项 | 现场结果 |
|---|---|
| 输入正确性 | 8 次执行均由窗体确认只写入一次，值符合预期 |
| 就绪与回退 | 优化组 8 段等待有 7 段提前结束，1 段因证据不足保留原计时，后续输入成功 |
| 4 次程序累计耗时 | 原程序 8148 毫秒，启用改写后 5809 毫秒，减少 28.7% |

计时包含脚本求值和原生操作，测试管道转交设备事件。模型推理、真实网站及实体双机网络未纳入计时。样本较少且本机同时存在编译负载，耗时作为本轮观察值，不作为回归门槛。复测时分别核对控件出现、输入就绪、最终值和实际写入次数。后台受理回执不能代替最终结果。

#### 合成导航计时

可选的五组配对计时使用 `ASONAI_WAIT_BENCH`（等待基准测试开关）。以下命令只对本次测试开启该选项，退出时恢复原值。

```powershell
$previousWaitBench = $env:ASONAI_WAIT_BENCH
try {
    $env:ASONAI_WAIT_BENCH = '1'
    npm --prefix integrations/dsh/asonai test -- test/bridge/adaptive-waits.test.mjs
} finally {
    $env:ASONAI_WAIT_BENCH = $previousWaitBench
}
```

测试交替运行原程序和优化程序。模拟设备立即满足地址栏、输入和标题三个条件，保留截图前的 4500 毫秒等待，用空操作替代实际截图。比较每组总耗时和各段耗时，同时报告中位数与第 90 百分位。数据写入 `.local/reports/ptc-wait-benchmark.json`（本机配对样本），不提交原始记录。历史脚本的静态候选占比、实际运行中提前结束的比例和整条业务耗时分别统计。

## 设备执行身份与权限验证

分别核对本机和配对端普通、管理员及未知身份。以实际执行账户与原作业回执为准。旧临时授权不可恢复。双开关、权限不足提醒和任务中断验证见[手动权限验收](#执行审批验收)。

## 动作询问验收

运行 `npm run frontend:check-layout -- --scene=approval`（悬浮动作询问布局），在窄屏和低高度窗口下核对长文本、设备标识及「同意」「算了」两个按钮。每次点击都应携带原询问编号、原轮次与对应决定。这里确认的是尚未交办的动作意愿，不提供连续授权。

- 按[前台输入与用户停止](../architecture/approvals.md#前台输入与用户停止)核对模型下一步选择。已交办任务优先使用后台控件和窗口消息，确需激活时说明影响并重新观察，不额外询问焦点意图。用户要求保持窗口或标签不变时遵守该范围。
- 区分询问已提交与用户已同意。未答复时可继续独立工作，拒绝时放弃所问动作，同意只覆盖对应动作。真实窗口另行核对前台变化、标签和布局，记录测试夹具拦截次数。只读测试不能证明写入也不会抢焦点。
- 运行 `.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_root_proposals.py`（动作询问专项）。检查根运行结束后仍能答复、界面与语音竞争只结算一次、用户提出修改时根能读到原话，以及会话重置后旧卡片失效。
- 运行 `npm test`（前端和脚本回归），核对工作台与悬浮窗都显示「同意／算了」。根代理提出动作询问时，新待答卡可唤醒主语音；界面先答时应读到原问题和决定，语音自己答复时不重复投递决定。
- 同批修订的静默摘要边界由插件整包验收覆盖：输入预算为 524,288 词元时，实际输入 183,500 词元跳过、183,501 词元进入准备。定时任务和观察步骤各自的超时由 [桥接测试](../../tests/test_dsh_bridge.py)覆盖。

## 执行审批验收

使用隔离模拟设备验证进入设备执行层的新应用、现有应用、粘贴、窗口激活和键鼠输入直接执行。设备层五类审批申请数、逐应用确认数、交接询问数、审批等待时间和强制通知依赖数均须为零。根代理在派发前提出的用户意图询问按[动作询问验收](#动作询问验收)单独核对。用户停止后中断后续步骤并释放持有输入。检查[运行链路变更规则](../architecture/approvals.md#运行链路变更规则)覆盖新增等待和拒绝条件，不得将开发同意变为运行时询问。

沙箱明确拒绝时才提示开启完全权限。高权限目标拒绝普通身份时由根代理通过主语音信箱提醒用户在目标电脑设置管理员启动并重启。已是管理员或完全权限已生效时，不重复要求开启对应开关。验证普通官方预设保持原有授权交互。

### 根权限两档与双向同步验收

权限含义以[两个独立的手动开关](../architecture/approvals.md#两个独立的手动开关)为准，用户入口见[控制台指南](../guides/dsh-console.md#切换根代理执行权限)。以下是可重复执行的检查范围，不代表当前正式安装已更新。使用独立工作区、测试绑定和本地模型替身，不修改真实会话或个人全局默认。

| 场景 | 合格条件 |
| --- | --- |
| 全局默认与根恢复 | 新根按默认选择规整并固定三项持久事实；改变默认后恢复旧根不提权。历史自动审核在集成停用时也不能被误判为完全权限 |
| 作用域 | 绑定语音根及独立语音预设根遵守两档；普通预设保留原权限；核查、观察、研究子代理仍只读，根切换不追改已有子代理 |
| 空闲双向同步 | 工作台提交和 DSH 选择器、权限命令的修改最终一致；不要求激活编号，不通过启动模型或伪造运行轨迹同步 |
| 修订、幂等与恢复 | 同编号重试只补保存或回放；过期修订不覆盖新选择；同修订不同值拒绝；超时先对账，缺失或错绑回执不能用旧缓存冒充成功 |
| 认证与换绑 | 本机宿主来源校验、内部令牌及配对端固定操作均生效；额外字段和非法档位拒绝；旧主机、旧会话或旧代次响应不解锁新提交、不污染新页面 |
| 执行与展示 | 降权后未派发操作重新核验，完全权限不改变管理员身份；提交中开关禁用且不乐观切换，未知状态不伪装为工作区修改 |
| 开关布局稳定性 | 未知、开启、关闭、同步中及模拟成功／失败回执状态下，控制台按钮及其箭头、权限开关、文案槽和轨道的位置与尺寸不变，无横向挤出；同步期间再次点击不产生新请求 |

按改动范围选择以下定向入口；涉及加载适配时，还需执行[真实宿主组合验收](#插件兼容性验收)，不能只以源码用例代替。

```powershell
# 规则、权限事件投影、会话写入与保存失败重试。
npm --prefix integrations/dsh/asonai test -- test/compatibility.test.mjs test/bridge/root-permissions.test.mjs test/bridge/request-lifecycle.test.mjs
# 后端快照采纳、本机／配对认证及固定操作清单一致性。
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_dsh_bridge.py tests/test_product_api.py tests/test_product_sidecar.py tests/test_remote_operation_contract_parity.py
# 开关、远程参数、实时修订、换根期间迟到响应与演示隔离。
npm run test --workspace @asonai/frontend -- src/root-permissions.test.ts src/product/ProductApp.test.ts src/product/api.test.ts src/composables/useAsonai.test.ts src/ui-demo/UiDemoApp.test.ts
# 权限状态切换前后的真实渲染位置及尺寸，不连接业务权限接口。
npm run frontend:check-layout -- --scene=permissions
```

`permissions`（权限开关稳定布局）场景复用正式工作台及共享样式，以隔离状态和点击回调模拟同步过程，默认检查 1440×900、1200×680、960×540 三种窗口，并逐项比较控件边界。文案固定占位规则见[按钮反馈契约](../development/ui-standards.md#按钮反馈契约)。可通过 `--viewport=840x540` 等参数补测窄窗口；小于 960 像素时只核对后台协作栏保持隐藏，不能代替可见状态下的尺寸检查。后台内容布局仍使用 `progress`（后台进展）场景，联合检查可传入 `--scene=permissions,progress`。

渲染缓存被占用时，通过 `ASONAI_LAYOUT_PROFILE`（独立渲染缓存目录）指定本仓库内目录。报告和截图保存在 `.local/cache/reports/`，按[文档写入与保留](../development/documentation.md#写入与保留)记录实际范围。布局夹具不写入真实根权限；认证处理器及隔离加载组合的自动化通过，也不等于实际双机连通、真实语音或生产会话端到端验收。

## Bridge 2.0 协议回归

修改事件顺序、字段、错误码或 session（会话）生命周期时，核对受影响的 Web（网页端）类型、Product adapter（产品数据适配器）及对应回归。候选入口包括 `tests/test_dsh_bridge.py`、`tests/test_bridge_v2_information.py`、`tests/test_secondary_mailbox.py`、`tests/test_scheduler_staircase.py` 和 `tests/test_durable_shadow_mailbox.py`，按实际影响选取。协议契约见[Bridge 2.0 可替换信息协议](../architecture/bridge-2.0-protocol.md)。

## 流式语音活动检测的边界回归

从仓库根目录运行下列命令，可用仓库内的 16 kHz 单声道录音核对不同分块大小和结束方式。将 `--backend funasr` 改为 `--backend onnx` 可检查另一后端，另选输出文件即可保留两份结果。使用自己的录音时传入 `--audio`。

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/validate_vad_streaming.py --backend funasr --model-dir .local/models/funasr/fsmn-vad --output .local/cache/reports/vad-streaming-funasr.json
```

FunASR 收到显式结束标记时，若整段录音不足一个特征帧（当前模型为 25 毫秒），应清除余样并返回空的端点结果。长录音最后一包不足 25 毫秒时仍需刷新此前累计的音频。在线连续采集和播放打断的确认条件见[播放期间的用户打断](../guides/tts-runtime.md#播放期间的用户打断)。

## 专项性能基准

`scripts/benchmark_asr_streaming.py`（真实流式识别回放工具）使用本地录音，通过本机网络连接按实际时钟发送音频，收包与模型执行相互独立；最终包会排在先前音频之后。工具输出逐轮结果、首字时间、最终等待及模型窗口统计，不启用麦克风，也不访问在线模型。比较不同构建时固定录音摘要、模型、分块、发送节奏和测量环境，核对实际设备；设备回退时该基准应判失败。

`scripts/benchmark_smart_turn.py`（语音结束判断回放工具）使用同一录音中的短片段、完整语音、语音加静音和纯静音，记录完整请求、线程等待、预处理、模型计算及判断概率。比较 CPU（中央处理器）量化模型和 GPU（图形处理器）单精度模型时，检查阈值两侧案例及实际设备；有限样本一致不能证明所有输入具有相同概率或结果。识别与设备行为说明见[流式识别延迟与图形处理器支持](../guides/asr-latency-and-cuda.md)。

单模型回放不替代整套应用并发、麦克风采集、实时打断及真实设备验收。

在 Windows 上复测磁盘压力时，可用 WPR（Windows 性能记录器）同时采集 `File I/O activity` 和 `Disk I/O activity`。固定审计设置，在桌面空闲、持续监听或模型转换的同一场景中，对比优化前后各进程的读写次数、字节数及同期磁盘传输量。Windows 文件缓存可以直接满足读取请求并延后部分写入，因此应用读写量和实际磁盘传输量应分别报告。参见[微软文件缓存说明](https://learn.microsoft.com/en-us/windows/win32/fileio/file-caching)和 [WPR 内置录制配置](https://learn.microsoft.com/en-us/windows-hardware/test/wpt/built-in-recording-profiles)。

## 声卡、应用回环与真人拾音

分项验收时，分别记录输入来源、实际播放设备和结算结果。使用独立会话与固定测试语句。使用在线模型前确认测试范围，避免将房间背景语音、个人历史或截屏带入测试。

| 项目 | 操作与判据 |
| --- | --- |
| 声卡收放音 | 使用与本体同一源码版本的 `device-worker-check`（设备进程诊断程序），通过 `--worker-executable`（指定已安装的桌面宿主）和 `--audio-smoke`（短时录放音检查）验证默认端点。核对采集帧序号、采样位置、预处理状态和实际播放时钟。短音测试无法确认播放期间的语音打断。 |
| 指定应用回环 | 等识别和语句结束分析服务均就绪后开启一次监听。保持测试播放器的音频流连续，只回采该进程的输出。先问一个答案明确的问题，再请求较长播报，在播放中插入第二个问题。核对首答、原播报唯一的打断终态和新回答，确认监听始终开启，最后检查停止和正常退出。 |
| 真人拾音 | 用默认麦克风实际说话、接话并在播放时插话，核对识别文本和播报效果。若启用声纹筛选，另测主人与非主人输入。单独记录扬声器经空气传回麦克风的结果，不能用应用回环推断真人拾音效果。 |

首音耗时从用户最后发声算到实际开始播放，打断耗时从插话开始算到旧播报完成打断结算。应用回环使用测试声源提交时刻作为插话起点，另记回环缺口和播放回调异常。将识别漏字、回答是否正确和是否重复播报分别记录。

## 本机测试入口

| 入口 | 中文说明 |
| --- | --- |
| `.local/Asonai.exe` | 当前工作区正式程序入口 |
| `npm run desktop:start` | 与双击相同的正式启动流程 |
| `npm run dev` | 使用业务源码与界面热更新的开发入口 |
| `.local/AsonaiUIDemo.exe` | 隔离缓存的界面演示入口，不启动业务服务 |
| `npm run dev:ui` | 构建并启动界面演示入口 |
| `.local/releases/installer/AsonaiSetup.exe` | 普通分发安装器，内嵌正式程序包 |
| `.local/build/program-package/program.zip` | 本地发布、安装器及后续正式更新共用的程序包 |

同一工作区只允许一个业务实例。切换普通启动与源码调试前，先从应用内退出当前业务实例。另一工作区的正式程序、界面演示和安装器可以同时运行。

## 重建与核对

仅在需要本机覆盖与分发交付时执行。通过应用内退出目标业务实例并关闭相关演示窗口，再运行：

```powershell
npm run desktop:deliver
./.local/Verify-Package.ps1
```

行为回归按[影响范围](#按改动选择验证范围)选择，可在交付前完成；已经通过且输入未变化的检查不在覆盖后重复执行。普通源码或文档修订不要求覆盖本机程序。

`npm run desktop:dist`（分发构建）按内容复用或构建正式包和安装器，不更新本机。需要同时更新本机并核对交付资产时使用 `npm run desktop:deliver`（同包交付），避免串行执行两个默认完整入口。安装器的 `delivery.json`（交付记录）与 `build-stamp.json`（构建戳）中的 `program_package_sha256`（内嵌程序包摘要）应与当前统一程序包一致；正常交付的 `qualification`（隔离验收开关）为 `false`（关闭）。完整入口及复用参数见[开发、构建与同包交付流程](../development/desktop-pipeline.md)。

## 用户测试顺序

以下用于安装、覆盖更新和工作区迁移的完整验收。只改局部界面或业务时，选择对应场景，不执行无关安装、重装或迁移。

1. 在本机正式程序检查现有设置、历史、组件管理、服务状态与正常退出；退出后使用 `npm run dev`（业务源码调试入口）检查相同工作区及组件路径。
2. 在界面演示入口核对交互。演示使用隔离缓存，不操作正式用户数据。
3. 在普通安装器选择空目录，检查安装进度与按钮；确认安装器退出后，正式程序的组件管理页能独立使用并可再次启动。
4. 退出目标正式实例，再选择原工作区覆盖重装；核对用户内容、模型、运行环境及组件登记保留。目标仍在运行时应提示退出后重试。
5. 在正式程序中验证已有工作区切换、空工作区初始化、整体迁移与失败恢复；搬迁完成后直接启动目标根目录正式入口。

## 完整启动验收

用于启动、输入所有权或语音事务发生变化后的完整链路检查。按改动选择下列项目；局部 UI 调整不以完整语音链路验收为前置步骤。入口：

```powershell
npm run desktop:start
```

桌面入口使用当前静态界面；成品入口与托盘规则见[独立应用启动与系统管理](../guides/application-lifecycle.md)。启动完成保持待机，以下输入所有权和语音事务检查须由用户显式开始语音监听后执行。

至少确认：

1. 桌面窗口完成会话握手并在限定时间内加载真实界面，普通浏览器访问该地址只显示说明；正式界面和源码开发界面的地址以当前宿主及开发入口实际输出为准；
2. 当前语音服务端点的 `/health`（健康检查）返回服务快照；端口由系统分配，从宿主端点表读取，不以独立后端调试的 8765 示例判断正式服务状态；
3. ASR worker（自动语音识别工作进程）和 analysis worker（音频分析工作进程）使用本轮分配并登记的实际回环端口启动；8766、8767 仅是独立后端调试配置示例；
4. WebSocket `subscribe` 可以获取 `runtime.snapshot`；
5. 首次启动默认开启，之后恢复上次手动选择。核对 `assistant_enabled`（用户总开关）、`listening`（实际收音）与 `silenced`（静默状态）。
6. 手动进入静默后，`input_owner=asr`（主识别流持有输入）保持不变。当前回复继续，普通谈话只转写。点球退出静默不触发唤醒确认。
7. `session.stop`（关闭助手）立即中断输入、播报和运行任务。重开保留原会话，迟到回执按原编号核对。
8. `session.compact`（压缩会话）在聆听中可用，分别压缩主语音和根会话已闭合的历史。核对当前任务和有效转写仍保留。另测 `session.clear`（清除会话）终止旧任务、归档正式记录并删除现场转写。

提前静默的现场验收：在 ASR（自动语音识别）活跃期明确要求影子代理调用
`request_early_silence({})`（请求提前进入静默），确认工具先返回受理状态，随后日志出现
`SCHEDULER_FINAL_PENDING`（最终检查待执行事件），其中 `reason=early_silence_request`（原因是提前静默请求），
讲话或播报仍在进行时也应立即登记请求，且当前内容不得被取消；输入、模型处理和实际输出空闲后再执行
`prompt_kind=final_silence`（静默前最终检查），检查及必要播报结束后才出现
`silenced=true`（静默已生效），主识别继续收音。新输入重置静默窗口时，请求保留并在新窗口重新标记，最终检查只执行一次。
已取消的待播项目不应影响静默生效。关闭助手或清除会话后旧请求不得恢复。
该场景须使用重建后的插件和新语音会话。

`scripts/start.ps1`（无界面后端调试）不能作为桌面界面验收结果。

## 流式转写唤醒验收

使用[持续识别与业务轮次](../architecture/continuous-asr.md)描述的主识别流，分别验证普通模式和快速模式。设专用唤醒词为「小七」，自定义指令关键词为「打开浏览器」。

1. 静默时只说「打开浏览器」，应有转写，无对话或执行。分别说「小七，打开浏览器」和「打开浏览器，小七」，首次命中即开窗，含称呼的同段完整发言进入正式对话一次。交换主路和精修回包顺序，核对一次开窗、同段一次精修、无人声零次精修。
2. 将「小」和「七」分布在相邻识别块，再让第一块补读晚于第二块。按采样顺序拼接，不能重复激活。另测静默边界前已有讲话与没有讲话两种情况。
3. 单独喊名可触发 `kws_wake`（沿用的唤醒确认标识），不附加业务动作。单击球体只改变准入。静默期间普通发言不出现在模型请求中。
4. 播报中分别送入纯回声、近端人声与混合窗口，包含采集帧晚到的情况。核对原始采集时间、有效转写及唤醒次数。不要把整段外放当成用户指令。
5. 用同一批样本分别记录首次命中、重复命中、漏识和误唤醒。把发声到识别出词、文字到达至开窗、用户停口到回复首音三段时间分开。中文双字为主要样本，英文另列观察结果。
6. 分别设中文近音灵敏度为 0、50、100。用同一批专用词、近音词、任务关键词和非呼叫语句，对照主路与带热词精修的实际文字。把精确文字误识和近音匹配误唤分开记录。模拟旧客户端只改唤醒词，确认灵敏度保留且旧结果不会重新开窗。
7. 让主路先命中，再交换为精修先命中。核对识别发送接口收到的声学段编号和次数。继续检查[精修、历史与字幕交付](main-voice-interaction.md#增量交付验收)。

定向回归可在仓库根目录运行以下命令。

```powershell
.\.local\runtimes\python\python.exe -I -B -X utf8 scripts/test-backend.py -q tests/test_transcript_wake.py tests/test_transcript_store.py tests/test_assistant_dialogue.py tests/test_continuous_input.py tests/test_asr_continuous_worker.py tests/test_audio_enhancements.py tests/test_contextual_dual_pass.py tests/test_live_product_settings.py
```

旧 KWS（独立关键词唤醒检测）的提示音、预热和交接用例仅用于兼容回归。离线比较可在有旧模型和依赖的隔离环境使用[唤醒对照脚本](../../scripts/compare_wake_paths.py)。当前工作台验收以实际转写、窗口与投递结果为准。

## 独立应用生命周期验收

修改宿主启动、能力恢复或退出时，按受影响职责从[区域与测试入口](#区域与测试入口)选择后端、前端或原生回归。例如仅改启动状态展示时：

```powershell
npm run test --workspace @asonai/frontend -- src/product/application-host.test.ts
npm run typecheck
```

需要成品生命周期验收时，通过 `npm run desktop:publish`（覆盖发布）换入当前正式程序，直接双击 `.local/Asonai.exe`（桌面启动程序），脱离 harness（运行支架）检查受影响场景；独立交付包使用解压根目录同名入口。构建命令见[桌面应用说明](../guides/desktop-application.md)。使用真实业务运行环境和启用组件，故障注入只针对本次实例拥有的进程。

| 场景 | 验收条件 |
| --- | --- |
| 启动反馈 | 原生窗口与可访问管理入口先于业务组件就绪，加载期间持续显示真实阶段；所有启用组件成功或明确失败后结束等待。 |
| 缺环境、缺网页和端口冲突 | 有可见诊断，核心失败保留宿主入口；网页端口冲突使用空闲端口，业务端口冲突拒绝接管未知进程。 |
| 单实例 | 重复启动打开既有入口，不创建第二套业务组件；退出后可以再次启动。 |
| 系统运行页 | 状态和指标来自受管进程，创建时间与进程对应；共享进程不重复计入总量，进程退出后清除指标。能力失败而进程仍存活时仍展示实际占用。 |
| 手动恢复 | 分别注入语音识别、分析、声纹、语音服务故障；重试去重、恢复业务连接与能力，保持待机，不重播语音或重复执行模型动作。语音进程仍在运行时，恢复只重建出问题的能力，ASR、声纹与代理会话保持不断；只有进程退出才重建整个语音服务。 |
| 加载中与故障区分 | 切换本地合成模型等加载窗口内，组件显示“启动中”、主页按钮显示“组件启动中”并拦截开始会话，不出现全屏启动失败页；加载中点击开始会话会在加载完成后自动开始，用户主动停止则撤销该意图。单次健康检查抖动不判故障。 |
| DSH（代理执行宿主）恢复 | 有限自动重启和手动恢复按既有上限工作，桥接与关联会话重新绑定；手动恢复重置自动重启计数。 |
| 统一退出 | 正常运行、模型加载、恢复操作和自动重启等待期间均可退出；总退出预算 15 秒内回收组件并释放端口，强制结束宿主后也无受管子进程残留。 |
| 窗口与页面生命周期 | 关闭主窗口进入悬浮模式，托盘恢复和重复启动唤回已有窗口；托盘创建失败时保留窗口。页面重载先读快照再接收实时更新；源码调试沿用产品窗口规则，样例关闭则回收其开发服务。 |
| 便携环境与数据 | 最终压缩包在中文、空格目录及不同工作目录启动；停机搬迁后仍使用随包运行环境和独立用户数据，运行和退出后逐文件校验只读发布文件。无预装开发环境的干净设备、无显卡设备与目标系统需另外验收。 |
| 开发兼容 | `-Dev`（开发模式）的热更新、宿主管理接口代理及 SSE（服务器推送事件）可用，开发服务归属被核对，样例不启动业务子进程。 |

成品生命周期验收完成一次启动、运行页使用、退出和再次启动。该检查证明应用生命周期边界；麦克风、真实供应商请求、语音播报及长会话质量按本次影响另选场景。测量、截图与日志留在本机诊断产物中，提交说明记录验证范围和结果。完整现场清单见[桌面现场验收](desktop-acceptance.md)，不能将开发机精简系统搜索路径验证表述为干净设备验收。

## 悬浮字幕与打断对齐

按本次影响从以下入口选择回归，业务契约见[语音运行说明](../guides/tts-runtime.md#悬浮字幕的句内跟随)与[本地内部单元](../development/aniflive-integration.md#内部单元与字幕)。

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_caption_alignment.py tests/test_tts_caption.py tests/test_interruption_delivery.py tests/test_client_tts_v2.py tests/test_hotwords.py
npm run test --workspace @asonai/frontend -- src/product/useFloatingWindowProjection.test.ts src/product/floating-window.test.ts
npm run typecheck
npm run frontend:check-layout -- --scene=caption --screenshots=all
```

ASR 检查已修订前缀、尾部保留、合法回退及准入边界。TTS 检查在线时间原点、累计事件游标、内部单元与变速映射，以及进度先到、长句推进、停滞、替换和 Unicode 下标。打断分别覆盖开口与停播位置、完整前文、混合采样及信息不足的保守分类，显示预测保持独立。

内部源码补丁或组件兼容变化时补对应源码准备、升级恢复与原生组件用例。真实合成对照使用固定种子核对采样长度和内容摘要，并分别记录首音、后继单元与缓存消费代价。浏览器渲染、静音音频消费、真实设备听音及主语音并发分别记录验证范围，结果按文档保留规则存放在 Git 外。

## 流式识别与空输入验收

自动化回归应覆盖：完整分块后发送空结束包仍输出缓存尾字、待处理音频只消费一次、带余量的结束包正常刷新、纯空轮次不调用模型、重复结束包不重复推理、轮次缓存在结束后释放。产品展示验证同时覆盖实时连接与离线快照：隐藏 `empty_input`（空输入状态）且 `text`（文本）为空或仅含空白字符的用户气泡，保留非空短回答、助手和系统消息、其他状态记录以及原始诊断记录和顺序号。

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_asr_worker.py tests/test_asr_worker_protocol.py
npm run test --workspace @asonai/frontend -- src/product/useProductAdapter.test.ts src/conversation-log.test.ts
```

真实模型验证使用同一段 16kHz（16 千赫兹）单声道录音，分别取一个完整分块、多个完整分块、完整分块边界截断及含剩余音频的长度。以“最后一个含音频块设置 `is_final=True`（最终刷新）”为参考，与“音频块先传入、最后单独传空结束包”的工作进程结果比较；检查末尾文字、重复输出和跨轮缓存清理。记录实际 FunASR（语音识别工具包）版本与模型来源，结果保存在本地诊断产物中。该检查只验证识别工作进程，不等同于麦克风到播报的端到端验收；模型参数调优应另外使用固定录音对照评估。

主麦克风连续识别的契约见[连续识别与业务轮次](../architecture/continuous-asr.md)。定向回归从以下现有入口选择，不因文档更新机械重跑：

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_asr_continuous_worker.py tests/test_continuous_input.py
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_audio_input_process.py tests/test_remote_media_process.py
```

验收重点是旧输入已经退休、旧 TTS 仍在播放时，插话候选期间已有源收包和识别窗口推进，确认瞬间没有从控制器补送历史 PCM。按来源和代次记录准入到首字、首个可派发正文、收尾到真实 final、首个 LLM 调度点；保留原分段规则，不能只比较第一份 partial 或将单次窗口相位差归为业务等待。

独立接收能力分别覆盖本机与认证远端媒体：由外部监护者暂停整个测试核心约 900 毫秒，使用独立发送端和 ASR 接收端的采样序列、时钟与摘要证明暂停期间实际收包，恢复后无重复、无跨代拼接。占用核心 GIL 的用例单独标注，不能替代整进程暂停。WS 传输夹具只证明送音，真实模型回放、本机物理采集与播放、真人声纹插话及真实双机设备各自记录范围。

结果出口还需覆盖未准入正文不进入 LLM、已放行增量在 final 前进入原分段器、冻结后普通 partial 不再发布、真实空 final、超时不把草稿标为 `asr_final`、迟到结果不唤起后继轮次，以及旧播放回执不阻塞新用户分段。既有失败保留原断言并记录基准对照，详细运行报告按文档保留规则放在 Git 外。

界面中有空输入记录不代表已请求 LLM（大语言模型）。按 `turn_id`（轮次编号）关联识别结果、`LLM_DISPATCHED`（模型请求派发事件）和完整请求上下文，再核对触发来源与实际文本；同轮编号的非空分句、旁路事件或系统检查不能直接归因为空转写。

### 独立语气词过滤验收

[独立语气词与播后确认窗口](../architecture/continuous-asr.md#独立语气词与播后确认窗口)随上游提交 `c41cad08` 单独移植。首次本地定向回归共运行 167 项，全部通过。以下命令复查同一组测试文件。

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_continuous_input.py tests/test_speaker_turn_admission.py tests/test_client_tts_pipeline.py tests/test_client_tts_episode.py tests/test_audio_enhancements.py tests/test_speech_continuation_window.py tests/test_speech_continuation.py
```

自动化测试按采样时间检查边界。播完后恰好 2 秒开口仍在窗口内，2.01 秒开口已在窗口外。精修将“嗯。”改为“没有。”时，无论精修先到还是主稿先到，都应在原轮次交付有效正文。

真人验收需另行使用包含该改动的程序，保持声纹策略不变，按轮次核对识别记录与主模型输入历史。

| 场景 | 预期结果 |
| --- | --- |
| 系统静默超过两秒后单说“嗯嗯” | 保留识别记录，输出以 `filler_filtered`（独立语气词已过滤）结算，主模型历史无该轮输入 |
| 已通过声纹验证的用户在播报结束约一秒后说“嗯” | 作为确认放行，即使定稿晚于窗口结束 |
| 未通过声纹验证的用户在窗口内说“嗯” | 继续遵守声纹准入规则，确认窗口不授予权限 |
| 窗口外说“嗯，继续”或“停” | 按普通语音输入处理，保留完整正文 |

## Bridge 2.0 信息观察

核对普通活动、正式提醒和模型引导三条路径。执行宿主的原始进度用于界面和按需读取。根调用 `publish_voice_information`（投递语音信息）时，`user_notice`（用户提醒）按事件分别持久投递，`model_guidance`（模型引导）随真实请求读取，同主题只合并未读版本。旧版 `information`（后台信息）仍沿单槽协议处理。提醒收件、主语音读取、实际播报和用户听达分别验收。

现场对照 `SECONDARY_MAILBOX_CONSUMED`（信箱版本消费）、`SECONDARY_MAILBOX_DISPATCHED`（继续倾听到期派发）和 `LLM_DISPATCHED`（模型请求派发）。只投递普通更新时，跨多个旧窗口不增加请求。再主动申请倾听，核对普通请求可提前领取、重试不重复扣次、暂停不补发过期节拍、有效预约兑现后仅做一次最终静默检查。

声学信箱另外验证无转写场景：分别在尚无发言及已有静默窗口的会话中，不提供任何 ASR（语音识别）文本，只输入可识别环境声音，确认每秒入箱，跨过多个旧窗口不发起推理；关闭影子代理仍须成立。再验证普通请求提前消费、讲话或忙碌跳过、普通环境变化不干扰静默交接以及声音入箱不重置期限。声学观察应出现在 `runtime.secondary_items`（通用二等条目）的声学类型数据中，不伪装为影子进度；情绪单标签持续更新不增加请求次数。回归入口为 `tests/test_audio_enhancements.py`（音频增强契约测试）。

协议结构与会话迁移要求见 [Bridge 2.0 可替换信息协议](../architecture/bridge-2.0-protocol.md)。现场端到端验收从 `SessionRuntime.start_listening()`（启动 Voice 输入会话）进入；若要验证真实模型推理，必须在启动服务后观察实际模型请求和语音端决策，不能将请求消息构造测试视为模型实测。

## Shadow 验收

修改 Shadow（后台代理）的调度、会话或上下文边界时，选择受影响的行为确认：

- 语音服务就绪即建立或恢复一个持久 DSH 根会话，根可自然结束普通评估。相同修订号幂等，运行中的请求合并到最新修订号；显式任务按独立编号结算。
- 根解除共享心跳。用可控时钟验证无事件零调用、合格交流合并、运行中切换根代理同步、忙闲交接和长暂停不补跑。直接事件认领降级交流后，旧版本不再触发，新版本继续保留。
- 当前 dispatch 的原始用户输入进入 Shadow snapshot；后续 delta 无损且按 revision 连续；
- 活跃期重复 `request_shadow` 不创建第二个 activation；下一个安全点前 inbox 只有一条合并上下文输入，
  且保留窗口内所有 frames；消息被 claim 后才开启下一合并窗口；
- `shadow_agent.runtime_reminder_interval_ms` 默认 `0`（关闭）；收敛要求由首条受管系统提示词一次性承载，
  不按固定间隔重复注入。启用（设为正数毫秒值）后，长推理在对应阈值注入软性收敛提醒，提醒只走 `inject`
  的 next-step 安全边界，不唤醒 idle、不打断工具，终态后不再注入；
- 活跃期 context/wake 响应丢失时通过 `session.state` 和原 request ID 幂等恢复，不因已生效的请求发布
  假 `failed`；只有首次启动、明确拒绝或状态核对失败才记一次基础设施失败；
- stale 工具不执行，stale final 不发布；
- 现行宿主活动只更新界面与按需资料。兼容旧 `progress`（影子进度）时登记二等信箱，原 `information`（影子信息）保留单槽兼容行为；新根投递按 `delivery`（用途）分流。用户提醒按事件分别受理，停止监听后恢复交付；模型引导只进入二等信箱，同主题旧消费不能清除新版本。检查重放、并发和重置时一次动作只执行一次、一次提醒只接纳一次，因果回传不反复触发两个模型。所有调度复用唯一心跳；
- 停止监听后仍保留根会话。重置时在同一持久会话切换上下文代次，关闭语音服务时结算当前执行并保留恢复映射。
- 挂起一个慢工具，同批独立调用可以先完成。同一调用编号重试只执行一次。分别从模型和会话请求取消，核对原作业的最终状态和激活归属。
- 用量低于阈值时保留原上下文，达到阈值并有闭合历史时启动后台摘要。摘要生成期间送入新消息，确认换入摘要后仍保留原文尾段和新消息，原始历史可导出。模拟摘要失败后继续处理下一轮。[真实 DSH 宿主夹具](../../integrations/dsh/asonai/test/fixtures/managed-root.mjs)
- 根与冷恢复后的卡片分别达到各自预算的80%时，独立发布检查点。核对卡片摘要请求关闭工具，当前研究输入和托管签名可继续回放，失败回滚能区分本轮和既有历史。[研究会话夹具](../../integrations/dsh/asonai/test/fixtures/research-compaction.mjs) · [研究合同用例](../../integrations/dsh/asonai/test/presearch.test.mjs)
- 卡片首次研究和同卡续研时，本轮研究问题位于必需运行提醒之后，已提交前缀及工具调用／回执配对保持不变。来源检查失败时区分未报告检索与有调用记录但无有效来源；请求失败保留供应商错误，格式不合法单独说明。核对正式任务和工作代理撤下草稿后的通知携带同一失败回执，旧卡片保留、失败新卡不发布占位，失败交接不追加模型调用。[研究合同用例](../../integrations/dsh/asonai/test/presearch.test.mjs) · [研究思考模式与成果交付](../architecture/presearch-cards.md#研究思考模式与成果交付)

真实 provider（模型供应商）验收应从 `SessionRuntime.start_listening()` 进入，可以替换 ASR/TTS 的边界输入，但不得直接调用私有方法冒充端到端结果。按改动选择查询中改口、补充筛选、clarification（澄清）、长期多步工具循环、stop（停止）后事件缓存和 reset（重置）隔离。

## Product UI 验收

UI 验证范围及状态检查以[UI 验收与维护](../development/ui-standards.md#验收与后续维护)为准。隔离浏览器渲染可验证组件布局；涉及桌面窗口、导航或宿主集成时使用桌面窗口确认。`npm run dev:ui`（桌面样例）提供固定场景及语音事件回放。修改导航、页面保留或滚动边界时，在受影响的正式或样例入口往返执行：

```text
工作台 → 设置 → 工作台 → 设置
```

确认设置表单状态保留、长 Shadow 时间线只在面板内滚动、页面整体高度不持续增长、隐藏页面没有无限动画或继续发送请求。导航只更新页面 ref，不应在 click handler 中重新连接 WebSocket、请求 snapshot 或等待后端。

Product UI 的会话排序只信任服务端 `conversation.append` / `conversation.snapshot`；不要用客户端到达顺序推断用户话语、assistant speech 和 system speech 的关系。

## LLM 与缓存验收

新增模型字段前先填写[缓存契约字段准入表](../architecture/llm-context-cache-contract.md#字段准入)。至少确认：

- static instructions、schema、action catalog 在 episode 内 digest 不变；
- 普通交流追加保留此前完整混合 HISTORY 前缀；迟到观察、图片变化及摘要换代沿各自合同处理，不能因交流／观察分块拼接而移动整段旧观察；
- 动态时间、revision、run ID 和播放状态留在 REQUEST_TAIL；
- `voice_delivery` 只在结算后写入；
- 相邻 Responses 请求的 `cached_tokens` 随稳定前缀增长；没有 usage 时标记不可观测；
- thinking+tools 暂停/恢复不会产生孤立 `function_call_output`。

修改根上下文时，复用[研究合同用例](../../integrations/dsh/asonai/test/presearch.test.mjs)、[根代理上下文合并用例](../../integrations/dsh/asonai/test/bridge/context-merge.test.mjs)及受影响的 Loader（加载器）组合验收。核对根会话和语音代次首次建立水位时提供完整事实，已有水位后的步骤只追加增量；压缩和冷恢复仍沿持久身份投影去重，拒绝的钩子不提前消费，新代次不借用旧水位。卡片目录与任务状态在请求尾部提供最新版本。修改材料省略时比较模型实际收到的连续请求：本批 `omit_next`（下次省略）只影响已展示的可省略版本，稳定历史和工具配对保留，新版本再次可见，同一逻辑请求重试使用原冻结输入。[材料投影用例](../../integrations/dsh/asonai/test/bridge/root-materials.test.mjs)

修改主语音历史排列时，复用 `tests/test_context_generation.py` 和 `tests/test_context_cache_contract.py`，按影响补充压缩、存储及图片用例。检查交流、播报、回执与观察交替新增时的完整前缀，以及正式装配后的供应商请求正文；保留迟到事实的真实时间、观察排序、图片副本隔离和最终输出约束。已有就绪观察不因普通交流追加重新排序，不为验证增加运行时检查或请求等待。

用量合计、根会话与研究子会话的统计范围，以及本地重放、实际命中和费用估算的边界，统一按[缓存用量与验收口径](../architecture/llm-context-cache-contract.md#缓存用量与验收口径)记录；通过本地前缀验证不等于已经测得供应商命中率或费用降幅。

真实 provider 的非法 JSON、恢复耗尽、terminal event 缺失和 capability 变化，统一按 [LLM Runbook](../guides/llm-json-schema-migration.md) 记录，不再创建日期化调查文档。

## TTS 与音频生命周期

修改 MiniMax Bidi（双向语音接口）、播放、flush（刷新）、cancel（取消）、replacement（替换）或 reset（重置）时，从下列入口选取相关用例；仅修改其展示文案或样式不触发音频生命周期测试：

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_minimax_tts.py tests/test_tts_features.py
```

确认 flush/close、cancel/close 并发时不会出现 `NoneType` 内部异常；关闭后不存在继续运行的 provider receiver、后台任务或旧 playback key。

修改播放打断、断句或系统回环参考时，可在仓库根目录运行以下隔离回归。测试使用模拟采样和临时目录，无需打开麦克风。

```powershell
.\.local\runtimes\python\python.exe -I -B -X utf8 scripts/test-backend.py -q tests/test_barge_continuity.py tests/test_endpoint_immediate.py tests/test_interruption_delivery.py tests/test_tts_features.py tests/test_device_audio_processing_metadata.py tests/test_speaker_production.py tests/test_v05_reliability.py
```

- 核对[播放期间的用户打断](../guides/tts-runtime.md#播放期间的用户打断)。在 100 轮模拟采集中交替注入每 120 毫秒缺失一个 20 毫秒参考帧、每 400 毫秒一次近端人声否定。每轮保留首帧，只确认一次打断。持续无保护时不得确认。
- 让讲话结束帧恰好缺少保护。开启智能断句时立即发起一次判断，关闭时立即提交。切换播放事务或重新采集后，旧计时和旧声纹结果均不得沿用。
- 原生参考窗口使用 `desktop:test:native`（桌面原生测试）的 `-Filter system_reference`（筛选系统参考用例），前处理和音效归属使用 `-Filter native_audio_processing`（筛选原生前处理用例）。修改合成服务时另跑 `tests/test_aniflive_audio_session.py`（音频会话）和 `tests/test_aniflive_tts.py`（语音合成）。

模拟采样用于验证状态变化，无法判定真实设备缺帧的原因。按[系统外放与打断现场验收](desktop-acceptance.md#现场检查清单)分别记录真实供应商、麦克风与扬声器及多设备结果。

修改短句窗口的锁定边界时，执行 `tests/test_sentence_scheduling.py`（短句调度测试）、`tests/test_speech_admission.py`（文本提交测试）、`tests/test_speak_revision.py`（播报改写测试）和 `tests/test_speech_inference.py`（推理冻结组合测试）。最少有效字符规则应覆盖：恰好达到下限、多个短句合并、标点与空白不计数、生成中不足下限继续等待、原始文本分段入队完成后未提交部分仍可修订、生成结束释放短回答与短尾块。核对 LLM（大语言模型）可见的当前块、预取块与可改尾巴使用实际提交边界，并确认预取仍最多一块。

声纹注册和测试与实时采集互斥。静默待机仍占用采集设备与音频预处理器，按[声纹增强](../guides/speaker-enhancement.md)核对设备释放与恢复。

## 运行排障

应用尚未就绪或语音服务失败时，先打开托盘“系统运行”，查看宿主快照中的组件错误和阶段；需要导出诊断材料时，在设置页左下角点击“日志”，程序会刷新日志并打开文件夹选择器，选定目录后生成 ZIP（压缩包）。语音服务不可用时仍会尝试打包磁盘上已有的日志。管理入口独立于语音服务，不必等待 `/health`（语音健康检查）可访问。

语音服务已开始监听后优先查：

1. `/health`（健康检查）中的 `startup_errors`（启动错误）、`services`（服务状态）、`input_owner`（输入归属）及声纹状态。再对照运行快照中的总开关、收音与静默状态。
2. `audio.capture_progress`、`audio.player_first_pcm_submitted`、`audio.player_drained`；
3. `speech_id`、`turn_id`、`owner_scope`、`continuation_mode` 和 speech 结算事件；
4. 重复播报类问题按这些锚点定位：`SPEAK_BUSY_IGNORED`（忙碌新播报被拒绝）、`SPEECH_REVISED`（尾巴修订成功，`path=rewrite` 仅表示改写）、`SPEECH_REVISION_REJECTED`（确认边界失效）、`SPEECH_REVISION_NOOP`（新尾巴已经锁定）、`SPEAK_CANCELLED_WITH_REPLACEMENT`（停止并替换）、`SPEECH_IDENTICAL_IGNORED`（重复文本被忽略），以及 `LLM_SPEAK_CONTEXT`（模型语音上下文日志）的 `heard_chars`（已听字符数）；同时核对 `speech.inference_frozen`（提交边界已冻结）与 `speech.inference_released`（本次请求已释放）是否配对；
5. LLM context audit 中的 `conversation_id + request_id + turn_id + wire_sha256`；
6. `.local/cache/logs/`（运行日志）及 `.local/cache/reports/`（本地诊断产物）。

不要把本地日志路径或一次性 probe 结果写进当前规范文档。日志可能包含真实会话内容，不能提交到仓库；API key 和 Authorization header 永远不得出现在日志中。

## 变更质量要求

跨模块删除或替换前，核对以下实际受影响的边界，不要求为每次改动新增文档或独立审查清单：

1. 被删除能力的新 owner 是谁？
2. 哪个行为测试证明新 owner 已覆盖原边界？
3. 旧配置或旧协议是明确失败，还是有兼容迁移？
4. 哪些现行文档或开放问题因这次改动失实，需要同步更新？

### 设备层验收

设备与连接以[设备层合同](../architecture/devices.md)为准。源码、模拟认证通道、同机多进程和实体双机必须分别记录；通过模拟不能记为实体设备通过。本地验证报告位于 `.local/cache/reports`（受管报告目录），原始用户资料不进入测试夹具。

| 验证范围 | 必须核对的事实 |
| --- | --- |
| 服务端与交互为同一记录 | 本机监听、停止后的默认回退、播放、桌面材料、截图与声纹完整可用，不生成第二条程序记录。 |
| 名称与身份 | 更名、重名和发现失败不改变认证编号、密钥、原目标及已排队参数。 |
| 服务端切换与重启 | 旧保存、确认、素材导入和回执不能进入新服务端；同数字代次的不同核心或原生程序也必须失效。 |
| 交互与待命 | 待命设备不参与默认输出或被动采集；断线接管不越过用户停止或更新选择；根代理目标不随语音切换。 |
| 播放 | 提示音、试听与正式语音共用选端入口；旧播放键不进入新设备或新媒体流，硬件尾音仍受保护。 |
| 被动材料与观察 | 只跟交互设备；快速停启退休原范围，迟到采样被丢弃；点名其他设备不创建订阅，归档保留。 |
| 声纹采集 | 分别从服务端、正在监听的客户端、待命客户端发起；确认真实麦克风位置、单笔准入、5–10 秒连续采样、处理前质量统计及服务端计算落盘。 |
| 取消与原生资源 | 录音开始前、采集中、传输中及重复取消都复核原目标并释放麦克风；释放未知时不得假称成功或恢复监听；其他设备不被暂停。 |
| 框选与展示 | 物理窗口、认证设备、会话及代次一致；排队期间撤销后旧内容不得发送，重启执行器后可重新登记同一窗口。 |

源码回归包括 `tests/test_devices_layer.py`（设备边界）、设备／媒体／材料／框选后端、前端设备与设置、代理源码和正式加载包，以及原生录音和连接测试。实体双机验收使用同一构建的两端程序，核对真实音频、桌面与断线行为；没有第二台设备时保留待验收状态，不以同机回环通道替代。

剪贴板本机专项使用 `.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_device_materials.py tests/test_device_auxiliary.py`（资料采集与设备辅助操作回归）。原生用例在与用户桌面分离的非交互窗口站运行正式辅助脚本；系统按登录会话复用该站，夹具用跨进程互斥锁协调访问，并精确核对站名和桌面名。锁只协调本仓库夹具，遇到未知内容时拒绝覆盖。

占用场景由独立进程的消息窗口实际打开剪贴板，核对占用窗口后才发布就绪标记。验证采集中间变化、连续重复折叠、占用时明确报错、释放后继续捕获、停止后拒绝旧订阅，以及两个并发夹具不串读。结束时停止占用进程，仅清理本轮合成标记，断言内容已清空且进程成功退出；Windows PowerShell 5.1（系统脚本环境）的 JSON（结构化数据）标记数组必须逐项展开。此项属于本机原生接口验证，不代替实体双机或完整安装程序的现场验收。

### 连接生命周期与恢复回归

连接目标和异步回执以[设备层操作生命周期](../architecture/devices.md#操作生命周期)为准。使用独立内存夹具固定宿主、核心和任务身份，通过可控的异步回执安排先后顺序；不连接用户真实服务、不使用真实凭据或音频。回归应同时证明当前请求可完成、旧范围结果被丢弃，以及真正换核心或服务端的保护仍然有效。

| 场景 | 合格条件及源码入口 |
| --- | --- |
| 启动与短暂设备投影缺失 | 首次身份补全、同一端点的设备投影暂空及会话清理不误取消正常请求；真正更换核心仍撤销原绑定。见 [connection-lifecycle.test.ts（连接生命周期回归）](../../apps/frontend/src/product/connection-lifecycle.test.ts)。 |
| 端点与请求分类 | 语音识别、分析、声纹和代理宿主端点变化不重建健康主语音连接；发送前发生真实换端时，请求未发送且保留目标取消分类。见同一连接生命周期回归文件。 |
| 保存队列与后台错误 | 新范围保存可在旧请求结束前发出；旧排队请求不发送，旧收尾不解锁新操作。后台读取恢复只清自身错误，声纹旧刷新不清当前错误。见同一连接生命周期回归文件。 |
| 远程采样与准入 | 旧媒体采样或旧本机鉴权失败不能覆盖新服务端；任务读取短暂失败时保留存活的语音连接，但关闭业务准入；读取恢复后重新就绪。见 [application-session.test.ts（应用会话回归）](../../apps/frontend/src/product/application-session.test.ts)。 |
| 监督撤销与核心退化 | 已撤销的配置读取失败保留取消分类；版本不匹配处理在换端后不能继续停止新目标；管理核心状态优先于旧任务运行标记。见 [remote-client-runtime.test.ts（远程连接监督回归）](../../apps/frontend/src/product/remote-client-runtime.test.ts)。 |
| 音色接口与状态恢复 | 保持设备投影不变，仅更新宿主暂停和端点；新接口、模型状态随之更新，旧接口仍拒绝请求，迟到状态不能覆盖当前值。见 [tts-connection-lifecycle.test.ts（语音合成连接生命周期回归）](../../apps/frontend/src/product/tts-connection-lifecycle.test.ts)。 |
| 本机模型转换恢复 | 暂停时业务许可确实关闭，原生进度仍持续读取；暂停前的业务查询晚到后继续跟踪，恢复时空列表不丢原编号、不重复转换。见 [AnifLiveModelImport.test.ts（本地模型导入回归）](../../apps/frontend/src/product/panels/AnifLiveModelImport.test.ts)。 |
| 历史权限卡片 | 恢复旧会话后不重建待审批项，未交办任务的意愿确认仍可正常处理。 |

在仓库根目录按改动选择文件，例如：

```powershell
# 连接绑定、异步回执、应用消费及监督准入。
npm run test --workspace @asonai/frontend -- src/product/connection-lifecycle.test.ts src/product/application-session.test.ts src/product/remote-client-runtime.test.ts
# 音色固定接口与本机模型转换暂停恢复。
npm run test --workspace @asonai/frontend -- src/product/tts-connection-lifecycle.test.ts src/product/panels/AnifLiveModelImport.test.ts
```

当前修复验收记录位于 `.local/cache/reports/connection-lifecycle-repair-20261209/summary.json`（本机修复验收记录），原始诊断和分轮结果继续留在本机证据目录。隔离回执模拟通过不代表真实网络、实体双机或音频设备已验收；成品仍需在同构建两端复测断链、接管、重连、保存与任务恢复。

### 语音控制入口回归

修改 speak（新播报）、revision（尾巴修订）或 cancel（取消）的业务行为时，按受影响职责选取回归：
tests/test_speak_revision.py（决策职责）、tests/test_speech_admission.py（提交确认）、
tests/test_speech_continuation.py（真实播放器边界）、tests/test_speech_inference.py（推理冻结组合）、
tests/test_speech_continuation_window.py（续写窗口、截图与后台回传）、
tests/test_v06_contracts.py（完整与流式契约）、tests/test_context_cache_contract.py（缓存分区），
tests/test_json_schema_shadow.py（模型提示与结构契约），
以及 apps/frontend/src/composables/useAsonai.test.ts（展示文本同步）。

以下是语音控制的行为边界，按修改涉及的准入、修订、替换或推理准备选取用例；共享事务边界变化时再组合验证，单纯 UI 展示修改不执行整组后端回归。有效事务排队、播放期间拒绝新 speak（新播报）；已撤销旧事务的设备尾音及后台结算不阻止后继模型请求或新播报受理；忙碌请求在推理期间等到空闲也不能补执行；
revision（尾巴修订）只能修改快照仍匹配的未提交尾巴，用户换轮不构成拒绝理由；发送中、会话或输出代次失效、版本过期及窗口关闭全部拒绝且不追加；
cancel（取消）带文本会立即撤销旧输出代次并拒绝迟到 PCM（脉冲编码调制音频）。已起播的旧音按 300 毫秒从全振幅降至 30%、500 毫秒归零，600 毫秒设软件出口硬上限；后继音提前就绪时，旧音最多再用 30 毫秒淡出并在其后淡入新音 30 毫秒。明确停止或权限撤销立即清除过渡；降音量覆盖的文字记为传达不确定，旧结算不得覆盖后继状态。修订事件以权威全文替换展示，拒绝迟到版本。

异步终态回归由 `tests/test_player_replacement.py`、`tests/test_media_playback_control.py`、`tests/test_device_remote_playback.py`、`tests/test_session_ledger.py` 和 `tests/test_v06_contracts.py` 覆盖：慢设备及慢磁盘不阻止同步停止/替换受理，普通插话保留 120 毫秒设备淡出；pending（待结算）与 unknown（未知）的传达证据只进请求尾部，后继前缀固定，迟到终态按原发生时间只追加一次且不改写同代次历史；输入成功与输出失败分别呈现。媒体终态还覆盖原身份、重复回执、五秒观察超时后迟到结算、重连恢复、单后台写入器及归档失败重试，真实落盘前不确认清理。主机合成下行完成使用精确采样事实，欠一采样或缺少输出 EOF（结束事实）时即使毫秒缓冲为零也不能结算完整。

续写窗口回归还必须覆盖：用户换轮后的截图识别和普通后续发言，以及后台 `information`（影子信息）、`result`（后台结果）、
`input_required`（需要用户输入）、`failed`（后台失败）、`durable`（持久语音事件）和 `system_check`（系统检查）
返回，均能在同会话当前事务仍可写时修订尾巴；旧播报轮次归属保持不变，最近修订来源轮次与请求单独记录。
实际播放结束后的窗口只允许带有效请求票据的推理完成修订，截止后到达的新请求不能借用旧票据。
`system_check`（系统检查）若在处理前已过期，不得恢复旧修订资格或创建后继播放段。

推理准备必须覆盖：剩余已返回音频恰好 3 秒时不补块、不足时最多补一块、当前块与预取块最多两块、等待期间已有音频足够时撤销补块、2 秒准备超时、正在发送的块与字符计数一起结算。推理中播放耗尽不能推进提交；revision（尾巴修订）后丢弃已取出的旧块，wait（等待）后恢复旧文本调度，speak（新播报）不能改尾巴或追加。失败和取消释放各自票据，旧请求释放不能解锁新请求；空二等信箱及过期恢复不冻结，有效重试仍使用匹配的信箱快照。

测试替身和真实播放器队列通过后，真实供应商与设备仍需要现场试听验收。

### 观察、研究与通信契约回归

以下命令分别检查宿主侧结构化提交和后端应用回执。

```powershell
node integrations/dsh/asonai/test-source.mjs test/subagents.test.mjs test/screen-worker.test.mjs test/presearch.test.mjs test/bridge/device-execution.test.mjs
.local\runtimes\python\python.exe -I -B -X utf8 scripts/test-backend.py tests/test_observation_contract_repair.py tests/test_observation_api.py tests/test_observation_delegation.py tests/test_observation_transport.py tests/test_dsh_bridge.py tests/test_session_resume.py -q
```

| 复测场景 | 应核对的结果 |
| --- | --- |
| 字段错误后连续两次只有正文 | 第三次无效回答后停止纠正。畸形参数、字段错误及后置拒绝共用额度，同一拒绝只计一次。 |
| 窗口从蓝色变为绿色，发现合法，展示时长为 1 秒 | 发现原文保留，按委派条件调度。非法展示投递零次，根收到展示拒绝原因。同一通知只排队一次。 |
| 同目标改派被拒绝，或停止与心跳重叠 | 改派明确被拒后仍用原重点。正常停止保留回执和可召回材料，真实停听撤销旧请求。远端停止须匹配原请求。 |
| 展示投递失败或回执晚到 | 原代理可再次提交新内容，不能覆盖其他来源已接管的展示。晚到确认归原批次。 |
| 调研失败、首次写入失败或并发补应用 | 失败说明不覆盖旧成果或归档来源。已接受的正式成果只补应用，成功后修订只推进一次。直接合并和暂存合并都保护未结算来源。 |
| 恢复前后取消、准入保存失败或父消息未落盘 | 查询与取消的两种顺序都不能恢复旧权限。迟到定时回调不能重开已取消的激活。准入失败保留等待答复状态，父收件未确认时保留原结论。 |
| 设备执行断流 | 原任务编号可查询，未知结果不得自动重派。 |

真实宿主组合另用 `test/loader-composition.test.mjs`（加载器验收）。现场验收应分别记录画面来源、模型调用、发现发布、根调度、实际展示和播报。使用历史答复回放时注明回放范围。排队成功只证明已受理，实际显示和播报须另有设备回执。

### 主语音输出契约与纠正回归

修改主语音结构、纠正预算、心跳续作或执行确认时，运行下列专项入口，再按影响补充本页的调度、审批、信箱及上下文测试：

```powershell
.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py -q tests/test_main_voice_contract_repair.py tests/test_json_schema_shadow.py tests/test_whitespace_recovery_reproduction.py
```

覆盖 `observation_note`（关注发现）的退役验证、完整示例与外发结构一致、低概率重复字段的本地兜底、已受理语音保留、传输重试不重置纠正预算、预算耗尽后仅一次有效心跳续作，以及新发言不废弃在途逻辑请求、停止并恢复监听后隔离旧作用域。心跳后再次失败须有具体原因并结束自动纠正，不能重播已受理语音或重交结果未知的动作。

执行确认覆盖当前用户输入准入、打断询问后直接答复、并发与重复提交、未知审批跨发言不重交、通知失败保留已受理回执，以及停止倾听后的在途回执入账。检查主语音决定到宿主提交之间没有审批辅助模型请求，也没有程序强制改写问句。正式后台消息还覆盖持久化失败、暂停后恢复、重建信箱和消费失败后的再次交付。摘要分片无效时须保留旧摘要和完整原文。契约依据见[主语音纠正与输出结构](../guides/llm-json-schema-migration.md#输出校验与恢复)和[权限不足时的主语音提醒](../architecture/approvals.md#权限不足时的主语音提醒)。

这些用例使用模拟供应方与实际调度链路；真实模型语义、实际执行和真人语音试听分别验收，分轮结果及未验证范围留在 `.local/cache/reports/`（本机测试证据目录）。

### 通用二等信箱与持续倾听验收

- [请求与纠正](../../tests/test_inference_backends.py)核对最终模型请求。无参数委派只发动作名，纠正提示不能要求补空参数。
- [澄清生命周期](../../tests/test_user_clarification.py)对照主语音、根代理和界面的待答状态。未关闭时可以工作和休眠，关闭只刷新界面，纠正仍保留原请求标记。
- [研究任务](../../integrations/dsh/asonai/test/presearch.test.mjs)验证当前卡片直接归属根，历史树按原父级恢复。工具和内部转发对执行中的同一任务均立即返回订阅回执。

自动化入口为 `tests/test_continue_listening.py`（通用来源及倾听状态测试）。覆盖来源开放、作用域隔离、版本竞争、普通消费、余额封顶4、单条已投递标记、重复决策与重试、审计失败、输入停止恢复及最终静默结算。
真实语音还需检查话题停顿、明确等待、明确结束、连续反馈和后台混合更新：模型可选择等待或自然回应，不要求固定调用或固定发问。确认倾听标记本身不会导致重复回答、改写活动播报或延长静默期限。有新信息需要补充时，按[语音队列规则](../architecture/语音队列决策与后台问答策略.md)核对尾部修订和接播。自动化使用模型替身回放，不代表已完成现场语音验收。

## 统一图文与窗口预览

运行 `npm run frontend:check-layout -- --scene=display`（展示区浏览器验收）。展示场景使用合成像素验证画布绘制、预览与图文上下顺序、六四分区和会话半高，再用正式展示组件解码 480×270 像素的测试图，核对图片原始尺寸及 `visible`（已显示）回执。默认视口为 1200×680、960×540、840×540。报告与截图位于 `.local/cache/reports/frontend-dialog-layout`（本机布局报告目录）。涉及后台进展与审批布局时使用 `--scene=display,progress,approval`（三场景联测）。

按[图片来源协议](../architecture/websocket-protocol.md#桌面图文展示)核对下列场景。浏览器夹具提供合成图片字节，客户端原生读盘和跨设备传输另按[桌面现场清单](desktop-acceptance.md#现场检查清单)验收。

| 场景 | 合格条件 |
| --- | --- |
| 客户端文件与服务端文件 | 用带空格、中文和括号的同名测试文件，分别核对绝对路径、相对路径与 `server:`（服务端来源前缀）。本机读图不向服务端回传文件，服务端分块仅送到当前交互窗口。 |
| 会话附件和观察原图 | 框选或完成观察后切换画面，再取回原图。核对原件内容，切换会话后旧引用应失效。 |
| 失败与替换 | 覆盖缺图、非图片文件、加载中清除、窗口拒绝和更换交互设备。失败保留原卡，已失效的图片不覆盖新卡，拒绝后停止剩余分块。 |
| 根代理回执 | 按同一窗口代次和投递编号区分 `submitted`（已受理）与 `visible`（已显示）。失败时后续步骤能读取原因，回执本身不唤醒空闲根代理。 |

原生专项 `official_preview_synthetic_window`（官方捕获临时窗口测试）需在可交互桌面显式运行，并传入 `--ignored`（运行默认忽略的现场测试）。它仅捕获本进程创建的测试窗口，分别核对同机像素和异机图片编码，不向其他设备发送画面。

当前预览使用锁定官方 App Cast（应用实时投屏）捕获与宿主状态机。插件侧 `app-cast.test.mjs`（投屏生命周期）核对原任务授权、单槽、空闲8秒／真实激活结束3秒的较早期限、子回合转后台、失败重试和关闭；已派发的有目标读取、截图和控制均可触发，列表、无目标、待批与拒绝均不得触发。原生首帧就绪和 `preview_drawn`（前端实际绘制回执）分别验收。采用官方默认每秒最多15帧；隐藏、断线或设备代次变化后核对旧捕获停止，不能用界面占位卡片代替实际帧通过。

运行 `.\.local\runtimes\python\python.exe -B -X utf8 scripts/test-backend.py tests/test_window_preview.py tests/test_dsh_floating_display.py tests/test_remote_region_selection.py`（展示及配对信道），前端检查工作台与悬浮切换、设置通知和审批，原生检查各停靠位置及混合卡片。签名模拟不代表真实双机。实机分别以 1200×680、960×540、窄屏、不同缩放及跨屏验证聊天定位和裁切。用独立测试窗口比较预览开关前后的语音和操作延迟、处理器、显存与传输流量，核对同机直送、主客双向、客户间中转和角色换代后的资源释放。
