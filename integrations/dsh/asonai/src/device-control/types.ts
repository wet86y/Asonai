import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Json } from '../shared/protocol.js'
import type { ScreenImages } from '../shared/screen-images.js'
import type { AttachmentConsumer } from '../shared/callback.js'
import type { TraceSink } from '../shared/voice-trace.js'
import type { ExecutionTarget } from '../shared/execution.js'

/** FrozenFileTarget（内部文件原目标）：复用初次提交的执行目标与控制代次，不再选端。 */
export interface FrozenFileTarget { target: ExecutionTarget; activationId: string }

/** 已绑定根代理的设备资料投影。图像通过同一次工具回执交付。 */
export type ReadDeviceMaterials = (args: Record<string, Json>, exec: ToolRunContext) =>
  Promise<{ value: Record<string, Json>; content?: ContentBlock[] }>

/** DeviceTarget（设备目标）：由已认证设备管理器提供，不含连接凭据。 */
export interface DeviceTarget {
  deviceId: string // deviceId（稳定设备编号）。
  connectionGeneration: number // connectionGeneration（连接代次）。
  executorGeneration: number // executorGeneration（执行器代次）。
}

/** Rect（窗口矩形）：屏幕坐标和尺寸。 */
export interface Rect { x: number; y: number; width: number; height: number }

/** WindowSnapshot（窗口快照）：动作前重新观察的身份和内容摘要。 */
export interface WindowSnapshot {
  origin?: string // origin（原生初次观察票据），不交给模型。
  cuaGeneration?: string // cuaGeneration（原生电脑操控实例代次），不对模型暴露。
  windowId: number
  processId: number
  executablePath: string | null
  title: string
  className: string
  rect: Rect
  foreground: boolean
  treeHash: string
  shotHash: string
  elementCount: number
}

/** ObservationConfig（观察配置）：限定缓存容量和新鲜度检查。 */
export interface ObservationConfig {
  maxCachedObservations: number
  maxObservationAgeMs: number
  staleCheckTree: boolean
  staleCheckPixels: boolean
  staleCheckPixelsExemptMatchers: readonly RegExp[]
}

/** DeviceToolBinding（设备工具绑定）：只含执行范围和根代理身份。 */
export interface DeviceToolBinding extends ScreenImages, TraceSink {
  cooperation?: import('./cooperation.js').Cooperation | undefined // 同屏任务的临时现场。
  audioAvailable?: boolean // audioAvailable（当前双路精修是否可用）。
  releaseHeldInputs?: () => Promise<void> // 仅释放持续输入，保留常驻程序与对象。
  releaseProgramInputs?: () => Promise<void> // 原实例持续输入及应用对象释放。
  selectProgramDevice?: (device: string) => Promise<void> // 切换前清理旧设备对象。
  useProgramDevice?: (device: string) => void // 私有操作只能使用当前设备，显式切换走上面的清理入口。

  isServer?: (deviceId: string) => boolean // isServer（统一设备层的服务端判定）。
  transferFile?: (args: Record<string, Json>, exec: ToolRunContext, frozen: FrozenFileTarget) => Promise<Record<string, Json>>
  internalFileTarget?: () => FrozenFileTarget | undefined
  validateFileTarget?: (frozen: FrozenFileTarget) => void
  rawFileTransfer?: () => boolean
  executionAgent?: (id: string | undefined) => boolean
  executionTarget?: (exec: ToolRunContext, device: string) => DeviceTarget
  resolveExecutionDevice?: (exec: ToolRunContext, device?: string, reference?: string) => DeviceTarget
  fileWriteOutsideWorkspace?: (exec: ToolRunContext, device: string, path: string) => boolean
  state: 'active' | 'resetting' | 'retired' // state（绑定准入状态：活跃、上下文重置中或退役）。
  executionId?: string | undefined // executionId（稳定执行身份）。
  activationId?: string | undefined // activationId（当前语音任务激活标识）。
  voiceSessionId: string // voiceSessionId（语音会话编号）。
  dshSessionId: string // dshSessionId（DSH 会话编号）。
  epoch: number // epoch（会话世代）。
  revision: number // revision（权威上下文修订号）。
  handle?: { agent?: { id?: string } } | undefined // handle（绑定的 DSH 根代理句柄）。
}

/** DeviceToolCallback（设备回调）：沿用桥接拥有的认证、取消和清理路径。 */
export type DeviceToolCallback = (path: string, payload: Record<string, Json>, signal?: AbortSignal) => Promise<Record<string, Json>>
/** DeviceAttachmentCallback（设备附件回调）：在已绑定的回调范围内消费完整字节流。 */
export type DeviceAttachmentCallback = <T>(path: string, payload: Record<string, Json>,
  consume: AttachmentConsumer<T>, signal?: AbortSignal) => Promise<T>
