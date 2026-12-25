# 持续屏幕观察核心与参考来源

持续观察通过[区域列表](../../docs/architecture/screen-observation-principles.md#主画面与重点区域)选择 `scene_changes`（场景变化检测）或 `element_changes`（视觉元素变化检测）。后者默认运行[自适应筛选器](overlay/auto.rs)，也可指定专注色。[局部检测实现](../../apps/desktop/common/src/screen_observation/local.rs)由本项目独立编写，默认场景算法和上游固定源保持不变。设计调研参考了 [VideoSubFinder（视频字幕提取工具）的颜色范围过滤](https://github.com/eritpchy/videosubfinder-cli/blob/main/Docs/readme_eng.txt)和 [pixelmatch（像素差异比较库）的窗口差异统计](https://github.com/mapbox/pixelmatch)。项目采用每通道色差和重叠小块计数，无新增第三方代码或运行依赖。

生产评分、筛帧、队列和拼图位于原生公共模块，采集使用 Windows 桌面复制／同屏传统回退及指定窗口图形捕获，不下载或运行 FFmpeg（旧采集工具）或 Node.js（脚本运行时）。JavaScript（脚本语言）实现仅保留为固定参考及迁移一致性对照。

上游 dsh-see-now 0.2.6 的固定来源见 [source.json](vendor/source.json)，原始管线摘要由抽取脚本核验。[许可证](vendor/LICENSE)及[声明](vendor/NOTICE)保留，上游评分与代表帧选择被移植到 Rust（原生语言）。本项目负责采集、拼图封定、交付、程序音、周期存储及应用接入。

完整生命周期、存储配置、临时图片上下文、记录点、程序音字幕与压缩规则见[观察合同](../../docs/architecture/screen-observation-principles.md)；用户入口和审批见[桌面执行指南](../../docs/guides/device-window-control.md)。

持续观察在原生端分别运行采集、拼图与程序音生产，材料只在有界内存队列中暂存，通过专用长期信道直接推送服务端。文件冻结交付已退出生产链；内部算法的 `freeze` 仅用于在内存封定稳定图片。声学条带代码只保留为参考测试，生产拼图不读取音频状态。服务端按设备单调时间覆盖区间合并晚到字幕，图片与原始音频共享50 MiB热材料预算及既有总归档预算。

开发对照使用 `core.test.mjs`（参考核心测试）及原生的显式参考、压力测试；旧采集运行资源仅用于已有环境的可选对照，不成为生产组件或开启观察的前提。验收记录区分模拟协议、真实本机、真实模型及局域网边界。

主场景采用 1260×720 的标准画布，四帧拼图单格 630×360；场景绝对门槛为 7，兜底间隔系数为 1.2。桌面端的独立局部跟踪与单帧主动查证从同次原始画面取得证据。单图无损编码超过 4 MiB（兆二进制字节）或边长超出交付限额时，标明原始尺寸与实际交付尺寸。
