import { executionId } from '../shared/execution-identity.js'
/** Computer view（代理视图）：短引用只在当前执行范围和原设备观察的有效期内解析。 */
import { randomBytes } from 'node:crypto'
import type { Json } from '../shared/protocol.js'
import type { DeviceToolBinding } from './types.js'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

export type Row = Record<string, Json>
export function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('设备回执缺少有效记录。')
  return value as Row
}
export function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error('设备回执缺少有效列表。')
  return value.map(row)
}

interface WindowPage {
  kind: 'windows'
  route: Row
  windows: Row[]
}
export interface WindowView {
  kind: 'observation'
  route: Row
  window: Row
  observedAt: number // 快照记录时间，毫秒。
  observation: string
  incomplete?: boolean // 原生树截断或不可读，不能作为差异基准。
  hasImage?: boolean // 首次采集的图片通道。
  geometryKey?: string // geometryKey（原图与坐标映射的摘要），只用于前置后的复核。
  seed?: string // 仅在原生订阅首次读取时交接同一窗口快照。
  cuaGeneration?: string // 原生观察所属组件实例，重启后不得复用差异。
  elements: Row[]
  feedback?: {taskId:string, summary:Row} // 本执行范围内原任务的结束现场，随短引用过期。
}
type Page = WindowPage | WindowView
export interface ViewRestore { ref:string; previous:WindowView; switched?:boolean }

export class ComputerViews {
  private readonly entries = new Map<string, { page: Page; expires: number; pending?: boolean; renewing?: ViewRestore }>()
  private readonly cursors = new Map<string, { route: Row; windows: Row[]; offset: number; expires: number }>()
  private activation?: string
  private readonly prefix = randomBytes(7).toString('base64url')
  private sequence = 0

  constructor(private readonly binding: DeviceToolBinding) {}

  scope(exec: ToolRunContext): string {
    const id = executionId(this.binding)
    const root = this.binding.handle?.agent?.id
    if (!id || !root || this.binding.state !== 'active' || exec.agent?.id !== root || exec.signal.aborted) {
      throw new Error('查看与操作仅供当前绑定的根代理使用。')
    }
    if (id !== this.activation) {
      this.entries.clear()
      this.cursors.clear()
      this.activation = id
    }
    return id
  }

  // 切换后旧票据立即失效。仅保留本执行范围的比对依据，仍受缓存容量限制。
  retire(device: string, requestedAt: number) {
    for (const entry of this.entries.values()) {
      if (entry.page.kind !== 'observation' || entry.page.route.device_id !== device) continue
      entry.pending = !!entry.pending || !!entry.renewing || entry.expires > requestedAt
      delete entry.renewing
      entry.expires = 0
    }
  }

  pending(ref: string): ViewRestore | undefined {
    const key = ref.split('.')[0]!
    const entry = this.entries.get(key)
    if (!entry?.pending || entry.page.kind !== 'observation') return
    this.resolve(ref, true)
    return {ref:key, previous:entry.page, switched:true}
  }

  beginRenewal(restore: ViewRestore) {
    const entry = this.entries.get(restore.ref)
    if (!entry?.pending || entry.page !== restore.previous) throw new Error('旧观察已核对，请使用最新现场。')
    // 一次核对失败后仍保持过期，不能反复尝试，也不能回退到旧票据。
    entry.pending = false
    entry.renewing = restore
  }

  endRenewal(restore: ViewRestore) {
    const entry = this.entries.get(restore.ref)
    if (entry?.renewing === restore) delete entry.renewing
  }

  add(page: Page, restore?: ViewRestore): string {
    let key: string | undefined
    if (restore && page.kind === 'observation' && this.entries.get(restore.ref)?.page === restore.previous) {
      const old = restore.previous
      if (restore.switched) {
        if (this.entries.get(restore.ref)?.renewing !== restore) throw new Error('核验期间权限再次切换，请重新观察。')
        this.entries.delete(restore.ref)
        // 控件运行时编号必须唯一且属性一致。按实际身份排列新控件，不能用新树的序号重绑。
        const byId = new Map(page.elements.map(el => [el.element_id, el]))
        const matched: Row[] = []
        const unique = byId.size === page.elements.length
        for (const el of old.elements) {
          const current = byId.get(el.element_id)
          if (!el.element_id || !current || JSON.stringify(el) !== JSON.stringify(current)) break
          matched.push(current)
          byId.delete(el.element_id)
        }
        if (old.cuaGeneration && page.cuaGeneration && !old.incomplete && !page.incomplete
            && old.geometryKey && old.geometryKey === page.geometryKey
            && unique && matched.length === old.elements.length
            && ['device_id','connection_generation','executor_generation'].every(k => old.route[k] === page.route[k])
            && ['window_id','process_id','class_name','executable_path','title','rect'].every(k =>
              old.window[k] != null && JSON.stringify(old.window[k]) === JSON.stringify(page.window[k]))) {
          page.elements.splice(0, page.elements.length, ...matched, ...byId.values())
          key = restore.ref
        }
      } else if (!old.incomplete && !page.incomplete && page.cuaGeneration && page.window.foreground === true
        && old.geometryKey && old.geometryKey === page.geometryKey
        && old.elements.length === new Set(old.elements.map(el=>el.element_id)).size
        && JSON.stringify(old.elements) === JSON.stringify(page.elements)
        && JSON.stringify(old.route) === JSON.stringify(page.route)
        && ['window_id','process_id','executable_path','class_name','title','rect'].every(field =>
          JSON.stringify(old.window[field]) === JSON.stringify(page.window[field]))) key = restore.ref
    }
    key ??= this.prefix + '-' + (++this.sequence).toString(36)
    this.entries.delete(key)
    this.entries.set(key, { page, expires: Date.now() + 30_000 })
    if (this.entries.size > 64) this.entries.delete(this.entries.keys().next().value!)
    return key
  }

  feedback(device:Json | undefined, task:Json | undefined) {
    if (!task || this.activation !== executionId(this.binding)) return
    for (const {page, expires} of this.entries.values()) {
      if (expires > Date.now() && page.kind === 'observation' && page.route.device_id === device && page.feedback?.taskId === task)
        return page.feedback.summary
    }
  }

  next(route: Row, windows: Row[], offset: number, expires: number): string {
    const cursor = randomBytes(16).toString('base64url')
    this.cursors.set(cursor, { route, windows, offset, expires })
    if (this.cursors.size > 64) this.cursors.delete(this.cursors.keys().next().value!)
    return cursor
  }

  page(cursor: string) {
    const page = this.cursors.get(cursor)
    if (!page || page.expires <= Date.now()) throw new Error('窗口分页已失效，请重新查看设备概况。')
    const { route } = page
    const owner = executionId(this.binding)
    if (owner !== this.activation) throw new Error('窗口分页不属于本执行范围。')
    return { ...page, device: String(route.device_id) }
  }

  resolve(ref: string, evidenceOnly = false): { page: Page; index?: number; windowRef?: string } {
    const [key, suffix, extra] = ref.split('.')
    if (!key) throw new Error('目标引用无效，请重新查看这台电脑。')
    const entry = this.entries.get(key)
    if (!entry || (!evidenceOnly && Date.now() >= entry.expires) || extra !== undefined) throw new Error('目标引用已失效，请重新查看这台电脑。')
    if (suffix === undefined && entry.page.kind === 'observation') return { page: entry.page, windowRef: key }
    const index = Number(suffix) - 1
    const items = entry.page.kind === 'windows' ? entry.page.windows : entry.page.elements
    if (!suffix || String(index + 1) !== suffix || !Number.isSafeInteger(index) || index < 0 || index >= items.length) {
      throw new Error('目标引用无效，请选择观察中列出的窗口或控件。')
    }
    return { page: entry.page, index, ...(entry.page.kind === 'observation' ? { windowRef: key } : {}) }
  }
}

/** Public task data（任务正文）：过滤设备协议元数据，保留操作所需的数据及截断标记。 */
export function taskData(value: Json): Json {
  if (Array.isArray(value)) return value.map(taskData)
  if (!value || typeof value !== 'object') return value
  if(value.mimeType==='image/png'&&typeof value.data==='string')return {image_status:'截图已存入原任务，原始编码不进入文字；请通过官方截图入口获取可展示图片。'}
  const result: Row = {}
  for (const [key, child] of Object.entries(value)) {
    if (['fields', 'snapshot', 'data_base64', 'connection_generation', 'executor_generation', 'core_session_id',
      'transfer_id', 'sha256', 'generation', 'origin', 'treeHash', 'shotHash', 'processBefore', 'processAfter', 'windowId', 'elementId', 'appHandle', 'snapshotId', 'owner', 'delivery_ticket', 'delivery_tickets'].includes(key)) continue
    result[key] = taskData(child)
  }
  return result
}
