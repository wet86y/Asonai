// 旧协议基线夹具。仅用于历史回执、旧观察工具及性能对照，不参与插件构建。
import { digest, type Json } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/protocol.js'
import { AUTHORIZATION_CATEGORIES, type AuthorizationCategory } from './legacy-categories.ts'

type Grant = { device_id: string; category: AuthorizationCategory; token: number }
/** 普通同意仅随本次激活有效。上一轮只记录可重申的类别，永不作为执行凭据。 */
export class RuntimeAuthorization {
  private window: string | undefined
  private grants = new Map<string, Grant>()
  private activation?: string | undefined
  private current = new Map<string, Grant>()
  private previous = new Map<string, Omit<Grant, 'token'>>()
  private selected = new Map<string, AuthorizationCategory[]>()
  private revision = 0
  private sequence = -1
  private authority: string | undefined
  private retired = new Set<string>()
  update(window: unknown, sequence?: unknown, authority?: unknown): void {
    if (typeof authority === 'string' && authority && authority !== this.authority) {
      if (this.retired.has(authority)) return
      if (this.authority) this.retired.add(this.authority)
      this.authority = authority; this.sequence = -1; this.window = undefined; this.revoke()
    }
    if (typeof sequence === 'number' && Number.isSafeInteger(sequence)) {
      if (sequence < this.sequence) return
      this.sequence = sequence
    }
    const next = Array.isArray(window) && window.length > 0 ? digest(window as Json) : undefined
    if (next !== this.window) { this.window = next; this.grants.clear(); ++this.revision }
  }
  /** 授权必须仍属于提交决定时的监听窗口。 */
  matchesWindow(window: unknown, sequence: unknown, authority: unknown): boolean {
    return !!this.window && Array.isArray(window) && digest(window as Json) === this.window
      && sequence === this.sequence && authority === this.authority
  }
  token(device: string, category: AuthorizationCategory | undefined): number | undefined {
    return this.window && category ? this.grants.get(JSON.stringify([device, category]))?.token : undefined
  }
  beginActivation(id: string): void {
    if (this.activation === id) return
    this.endActivation()
    this.activation = id
  }
  endActivation(): void {
    if (!this.activation) return
    this.previous.clear()
    for (const [key, { device_id, category }] of this.current) this.previous.set(key, { device_id, category })
    this.current.clear()
    this.selected.clear()
    this.activation = undefined
  }
  /** 同一设备上的普通授权按调用代理隔离，连续授权沿用录音窗口语义。 */
  effective(id: string, owner: string, device: string, category?: AuthorizationCategory): number | undefined {
    return this.token(device, category) ?? (id === this.activation && category
      ? this.current.get(JSON.stringify([owner, device, category]))?.token : undefined)
  }
  valid(device: string, category: AuthorizationCategory, token: number, id?: string, owner?: string): boolean {
    return this.token(device, category) === token || Boolean(id && owner && id === this.activation
      && this.current.get(JSON.stringify([owner, device, category]))?.token === token)
  }
  grantCurrent(id: string, owner: string, device: string, category: AuthorizationCategory): number {
    if (!id || id !== this.activation || !owner || !device || !AUTHORIZATION_CATEGORIES.includes(category)) {
      throw new Error('本轮授权归属已失效。')
    }
    const key = JSON.stringify([owner, device, category])
    const token = this.current.get(key)?.token ?? ++this.revision
    this.current.set(key, { device_id: device, category, token })
    return token
  }
  /** 仅根工具可选择附加项。传空数组清空选择，省略时只查询。 */
  additions(id: string, owner: string, device: string, selection?: readonly string[]) {
    if (!id || id !== this.activation || !owner || !device) throw new Error('附加申请缺少有效的执行归属。')
    const available = AUTHORIZATION_CATEGORIES.filter(category =>
      this.previous.has(JSON.stringify([owner, device, category])) && this.effective(id, owner, device, category) === undefined)
    const key = JSON.stringify([owner, device])
    if (selection !== undefined) {
      if (!Array.isArray(selection)) throw new Error('附加权限必须为类别数组。')
      const chosen = available.filter(category => selection.includes(category))
      if (chosen.length !== selection.length) throw new Error('仅可勾选同设备上轮已同意、当前尚未获得的类别，不可重复。')
      this.selected.set(key, chosen)
    }
    const selected = available.filter(category => this.selected.get(key)?.includes(category))
    return { available, selected }
  }
  canAttach(id: string, owner: string, device: string, additions: AuthorizationCategory[]): boolean {
    return id === this.activation && additions.every(category => this.previous.has(JSON.stringify([owner, device, category])))
  }
  forget(owner: string, device: string, category: AuthorizationCategory): void {
    this.previous.delete(JSON.stringify([owner, device, category]))
  }
  grant(device: string, category: AuthorizationCategory): number | undefined {
    if (!this.window || !AUTHORIZATION_CATEGORIES.includes(category)) return undefined
    const key = JSON.stringify([device, category]); const previous = this.grants.get(key)
    if (previous) return previous.token
    const token = ++this.revision
    this.grants.set(key, { device_id: device, category, token }); return token
  }
  revoke(device?: string, category?: AuthorizationCategory): void {
    for (const entries of [this.grants, this.current, this.previous]) {
      for (const [key, row] of entries) if ((!device || row.device_id === device) && (!category || row.category === category)) entries.delete(key)
    }
    if (!category && !device) this.selected.clear()
    else for (const [key, selected] of this.selected) {
      if (!device || JSON.parse(key)[1] === device) {
        if (category) this.selected.set(key, selected.filter(item => item !== category))
        else this.selected.delete(key)
      }
    }
    ++this.revision
  }
  snapshot(): Record<string, Json>[] {
    return [...this.grants.values()].map(({ device_id, category }) => ({ device_id, category, window_id: this.window! }))
  }
}
