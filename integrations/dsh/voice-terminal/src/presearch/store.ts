/** Research store（研究资料库）：工作区共用，事务提交卡片、来源、任务及监控通知。 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest } from '../shared/protocol.js'
import { legacySummary, requireSummary, ResearchApplyConflict } from './result.js'
import type { ResearchErrorCode, ResearchSubmission } from './result.js'

export interface ResearchEffect {
  request: string // request（已完成的独立操作编号）。
  action: string // action（修订或归档）。
  card: string // card（受影响卡片）。
  before: number // before（原修订）。
  after: number // after（已提交修订）。
}
export interface ResearchFailureReport {
  summary: string // summary（失败说明）。
  body: string // body（详细说明）。
  sources: unknown[] // sources（已获得证据，不能替代合格合并成果）。
  unfinished?: string[] // unfinished（未完成工作，来自原调研清单）
  retained_revision?: number // retained_revision（失败时保留的卡片版本）
  retained_card: string | null // retained_card（保留的正式卡，首次研究为空）。
  unapplied_merges: string[] // unapplied_merges（未提交的合并来源）。
  applied_operations: ResearchEffect[] // applied_operations（已正式生效的跨卡操作）。
}
export interface ResearchNotice {
  id: string // id（原通知编号）。
  task: string // task（研究任务编号）。
  card: string // card（正式卡片编号；首次失败可为空）。
  revision: number // revision（通知冻结时的卡片修订）。
  root: string // root（所属根会话）。
  epoch: number // epoch（原语音代次）。
  source?: 'research_stage' | 'research_completed' | 'research_failed' // source（旧记录默认为完成通知）。
  report?: ResearchFailureReport // report（随失败通知冻结的真实结果）。
  acknowledged?: boolean // acknowledged（目标已持久受理）。
}

export type CardKind = 'temporary' | 'detailed' | 'wiki'
export interface Card {
  id: string // id（卡片编号）。
  workspace: string // workspace（工作区编号）。
  title: string // title（标题）。
  kind: CardKind // kind（临时、详细或百科）。
  summary: string // summary（必填自包含摘要）。
  body: string // body（正文）。
  sources: unknown[] // sources（可追溯来源）。
  revision: number // revision（乐观并发修订号）。
  archived: boolean // archived（是否归档）。
}
export interface ResearchJob {
  id: string // id（研究任务编号）。
  workspace: string // workspace（资料工作区）。
  root: string // root（任务所属持久根会话）。
  epoch: number // epoch（提交代次，防止迟到写入）。
  title: string // title（研究标题）。
  first?: string // first（根代理指定的优先问题）
  published_revision?: number // published_revision（本次运行最近发布的修订）
  query: string // query（研究要求）。
  files: string[] // files（插件预读的指定本地文件）。
  materials?: import('../shared/research-materials.js').ResearchMaterial[] // 客户端来源已收纳为服务端附件，重试沿用原材料。
  kind: CardKind // kind（结果卡片类型）。
  web_only?: boolean // web_only（纯联网快速预调研）。
  deep: boolean // deep（当前任务是否开启思考）。
  effort?: 'low' | 'high' | 'max' // effort（兼容历史强度记录；当前运行统一为低强度）。
  status: string // status（排队、准备、运行或终态）。
  session: string // session（内部持久工作会话，仅模块使用）。
  card: string // card（稳定卡片编号，首次成功前仅预留、不出现在资料目录）。
  base_revision?: number // base_revision（本次运行开始时的卡片修订号，首次发布为零）。
  action?: 'start' | 'continue' | 'upgrade' | 'retry' // action（首次、继续、升级或重试）。
  error: string // error（失败或中断说明）。
  error_code?: ResearchErrorCode // error_code（可选失败分类；旧任务保留原 error，不推断原因）。
  search_timed_out?: boolean // search_timed_out（已到联网总时限，结果只按已接收资料收尾）。
  report?: ResearchFailureReport // report（失败说明的发布结果，正式卡片保持原结论）。
}
export interface CardBinding {
  version: 1 // version（私有绑定格式版本，不改变公开卡片格式）。
  root: string // root（绑定所属根会话）。
  epoch: number // epoch（绑定所属上下文代次）。
  session: string // session（卡片持有的持久研究会话）。
  active_since?: number // active_since（未提交运行之前的日志水位，恢复时清除该次模型表面）。
}
interface StagedMerge {
  request: string // request（合并请求幂等编号）。
  sources: Card[] // sources（合并时冻结的来源修订，成功提交前不归档）。
}
function decode<T>(row: unknown): T | undefined {
  if (!row || typeof row !== 'object' || !('data' in row) || typeof row.data !== 'string') return undefined
  return JSON.parse(row.data) as T
}
export class ResearchStore {
  readonly db: DatabaseSync
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version > 1) { this.db.close(); throw new Error('研究资料库版本过新，已保留原文件。') }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS cards(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,workspace TEXT NOT NULL,root TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,digest TEXT NOT NULL,data TEXT NOT NULL);
      PRAGMA user_version=1;`)
    this.transaction(() => {
      // 兼容添加 JSON 字段，不改变旧正文、修订号、幂等回执或数据库结构版本。
      for (const row of this.db.prepare('SELECT data FROM cards').all()) {
        const card = decode<Card>(row)!
        if (typeof card.summary !== 'string' || !card.summary.trim()) {
          this.db.prepare('UPDATE cards SET data=? WHERE id=?').run(JSON.stringify({ ...card, summary: legacySummary(card.body) }), card.id)
        }
      }
      for (const job of this.jobs()) {
        if (['running', 'preparing'].includes(job.status)) this.saveJob({ ...job, status: 'interrupted', error: '进程重启，原任务中断。由根代理决定是否重试。' })
      }
    })
  }
  pendingNotifications(root: string, epoch: number): ResearchNotice[] {
    return this.db.prepare("SELECT data FROM state WHERE key LIKE 'research-notice:%'").all()
      .map(row => decode<ResearchNotice>(row)!)
      .filter(notice => notice.root === root && notice.epoch === epoch && !notice.acknowledged)
  }
  acknowledgeNotification(id: string): void {
    const notice = this.state<Record<string, unknown>>('research-notice:' + id)
    if (notice) this.put('research-notice:' + id, { ...notice, acknowledged: true })
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const value = fn(); this.db.exec('COMMIT'); return value }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  state<T>(key: string): T | undefined { return decode<T>(this.db.prepare('SELECT data FROM state WHERE key=?').get(key)) }
  put(key: string, value: unknown): void { this.db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)').run(key, JSON.stringify(value)) }
  forgetUploads(ids: readonly string[]): void {
    for (const row of this.db.prepare("SELECT key,data FROM state WHERE key LIKE 'upload:%'").all()) {
      const ref = decode<{ file_id: string }>(row)
      if (ref && ids.includes(ref.file_id)) this.db.prepare('DELETE FROM state WHERE key=?').run(String(row.key))
    }
  }
  once<T>(request: string, input: unknown, fn: () => T): T {
    if (!request || request.length > 200) throw new Error('request_id（幂等编号）无效。')
    return this.transaction(() => {
      const hash = digest(input), old = this.db.prepare('SELECT digest,data FROM requests WHERE id=?').get(request)
      if (old) { if (old.digest !== hash) throw new Error('幂等请求正文冲突。'); return JSON.parse(String(old.data)) as T }
      const value = fn()
      this.db.prepare('INSERT INTO requests VALUES (?,?,?)').run(request, hash, JSON.stringify(value))
      return value
    })
  }
  cards(workspace: string, archived = false): Card[] {
    return this.db.prepare('SELECT data FROM cards WHERE workspace=? ORDER BY rowid DESC').all(workspace)
      .map(row => decode<Card>(row)!).filter(card => card.archived === archived)
  }
  card(id: string, workspace: string): Card {
    const card = this.findCard(id, workspace)
    if (!card) throw new Error('卡片不存在。')
    return card
  }
  findCard(id: string, workspace: string): Card | undefined {
    return decode<Card>(this.db.prepare('SELECT data FROM cards WHERE id=? AND workspace=?').get(id, workspace))
  }
  binding(card: string): CardBinding | undefined { return this.state<CardBinding>(`card-binding:${card}`) }
  bind(card: string, value: CardBinding): void { this.put(`card-binding:${card}`, value) }
  draft(job: ResearchJob): Card {
    const saved = this.state<Card>(`card-draft:${job.id}`) ?? this.findCard(job.card, job.workspace)
    if (saved) return { ...saved, summary: saved.summary ?? legacySummary(saved.body) }
    return { id: job.card, workspace: job.workspace, title: job.title, kind: job.kind, summary: '', body: '', sources: [], revision: 0, archived: false }
  }
  saveDraft(job: ResearchJob, card: Card, expected: number): Card {
    if (this.draft(job).revision !== expected) throw new Error('卡片修订冲突，请重新读取。')
    const next = { ...card, summary: requireSummary(card.summary), revision: expected + 1 }
    this.put(`card-draft:${job.id}`, next)
    return next
  }
  /** 在原请求事务中发布，草稿和最终提交共用新的卡片基准，不提前结算任务或归档来源。 */
  publishStage(job: ResearchJob, content: Card, expected: number): Card {
    if (this.draft(job).revision !== expected) throw new Error('草稿修订已变化，请读取最新版本。')
    const card = this.saveCard(content, job.base_revision ?? this.findCard(job.card, job.workspace)?.revision ?? 0, expected)
    this.put('card-draft:' + job.id, card)
    this.saveJob({ ...job, base_revision: card.revision, published_revision: card.revision })
    if (job.first && !job.published_revision) {
      const id = 'priority:' + job.id
      this.put('research-notice:' + id, { id, task: job.id, card: card.id, revision: card.revision,
        root: job.root, epoch: job.epoch, source: 'research_stage' } satisfies ResearchNotice)
    }
    return card
  }
  stageMerge(job: ResearchJob, request: string, sources: Card[]): void {
    const plans = this.state<StagedMerge[]>(`card-merges:${job.id}`) ?? []
    if (sources.some(card => plans.some(plan => plan.sources.some(source => source.id === card.id)))) throw new Error('来源已并入本次研究。')
    this.put(`card-merges:${job.id}`, [...plans, { request, sources }])
  }
  saveCard(card: Card, expected?: number, draftRevision = 0): Card {
    const old = decode<Card>(this.db.prepare('SELECT data FROM cards WHERE id=?').get(card.id))
    if (expected !== undefined && (old?.revision ?? 0) !== expected) throw new ResearchApplyConflict('卡片修订冲突，请重新读取。')
    const next = { ...card, summary: requireSummary(card.summary), revision: Math.max(old?.revision ?? 0, draftRevision) + 1 }
    this.db.prepare('INSERT OR REPLACE INTO cards VALUES (?,?,?)').run(next.id, next.workspace, JSON.stringify(next))
    return next
  }
  createCard(workspace: string, title: string, summary: string, body: string, kind: CardKind, sources: unknown[] = []): Card {
    return this.saveCard({ id: randomUUID(), workspace, title, summary, body, kind, sources, revision: 0, archived: false })
  }
  archiveTemporary(workspace: string): void {
    for (const card of this.cards(workspace).filter(card => card.kind === 'temporary')) this.saveCard({ ...card, archived: true }, card.revision)
  }
  jobs(root?: string): ResearchJob[] {
    const rows = root ? this.db.prepare('SELECT data FROM jobs WHERE root=? ORDER BY seq').all(root)
      : this.db.prepare('SELECT data FROM jobs ORDER BY seq').all()
    return rows.map(row => decode<ResearchJob>(row)!)
  }
  job(id: string): ResearchJob {
    const job = this.findJob(id)
    if (!job) throw new Error('研究任务不存在。')
    return job
  }
  findJob(id: string): ResearchJob | undefined { return decode<ResearchJob>(this.db.prepare('SELECT data FROM jobs WHERE id=?').get(id)) }
  saveJob(job: ResearchJob): ResearchJob {
    this.db.prepare('INSERT INTO jobs(id,workspace,root,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(job.id, job.workspace, job.root, JSON.stringify(job))
    return job
  }
  recordEffect(job: ResearchJob, effect: ResearchEffect): void {
    this.put(`research-effects:${job.id}`, [...this.state<ResearchEffect[]>(`research-effects:${job.id}`) ?? [], effect])
  }
  /** 直接合并与暂存合并在各自事务里共用未结算来源集合，一次读取当前工作区。 */
  unsettledCards(workspace: string): Set<string> {
    const rows = this.db.prepare(`SELECT DISTINCT json_extract(data, '$.card') AS card FROM jobs
      WHERE workspace=? AND json_extract(data, '$.status') IN ('queued','paused','preparing','running','accepted_pending','unknown')`).all(workspace)
    return new Set(rows.map(row => String(row.card)))
  }
  /** 只写入本次应用意图与待应用状态，不会重开终态或重置通知确认。 */
  deferSubmission(job: ResearchJob, submission: ResearchSubmission, reason: string): void {
    this.transaction(() => {
      const current = this.job(job.id)
      if (this.settled(current)) return
      this.put(`research-submission:${job.id}`, submission)
      this.saveJob({ ...current, status: 'accepted_pending', error: reason })
    })
  }
  private settled(job: ResearchJob): boolean {
    return job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed' && !!job.report
  }
  /** 只按事务内原任务的最新状态结算；重放不再覆盖结果和通知。 */
  apply(job: ResearchJob, submission: ResearchSubmission): Card | undefined {
    return this.transaction(() => {
      job = this.job(job.id)
      if (this.settled(job)) return undefined
      this.put(`research-submission:${job.id}`, submission)
      if (submission.kind !== 'failure_note') return this.publishResult(job, submission)
      const card = this.findCard(job.card, job.workspace)
      const report: ResearchFailureReport = { summary: submission.summary, body: submission.body, sources: submission.sources,
        retained_card: card?.id ?? null,
        ...(card ? { retained_revision: card.revision } : {}),
        ...(submission.unfinished?.length ? { unfinished: submission.unfinished } : {}),
        unapplied_merges: (this.state<StagedMerge[]>(`card-merges:${job.id}`) ?? []).flatMap(plan => plan.sources.map(source => source.id)),
        applied_operations: this.state<ResearchEffect[]>(`research-effects:${job.id}`) ?? [] }
      this.saveJob({ ...job, status: 'failed', error: submission.summary, error_code: submission.error_code ?? 'request_failed', report })
      this.put(`research-notice:${job.id}`, { id: job.id, task: job.id, card: card?.id ?? '', revision: card?.revision ?? 0,
        root: job.root, epoch: job.epoch, source: 'research_failed', report } satisfies ResearchNotice)
      return undefined
    })
  }
  complete(job: ResearchJob, summary: string, body: string, sources: unknown[]): Card {
    const card = this.apply(job, { kind: 'result', summary, body, sources })
    if (!card) throw new Error('任务已取消或失效。')
    return card
  }
  private publishResult(job: ResearchJob, { summary, body, sources }: ResearchSubmission): Card {
    if (!['running', 'accepted_pending', 'interrupted', 'unknown', 'failed'].includes(job.status)) throw new Error('任务已取消或失效。')
    const current = job.card ? this.findCard(job.card, job.workspace) : undefined
    const draft = job.card ? this.draft(job) : undefined
    const merges = this.state<StagedMerge[]>(`card-merges:${job.id}`) ?? []
    const busy = merges.length ? this.unsettledCards(job.workspace) : undefined
    for (const plan of merges) for (const source of plan.sources) {
      const latest = this.card(source.id, job.workspace)
      if (latest.archived || latest.revision !== source.revision) throw new ResearchApplyConflict('合并来源修订已变化，请重新核查后重试。')
      if (busy?.has(source.id)) {
        throw new Error('合并来源已有未结算研究，保留来源和本次暂存结果。')
      }
    }
    const card = job.card ? this.saveCard({ id: job.card, workspace: job.workspace, title: job.title, summary, body, kind: job.kind,
      sources: [...(draft?.sources ?? current?.sources ?? []), ...sources], archived: current?.archived ?? false, revision: current?.revision ?? 0 },
      job.base_revision ?? current?.revision ?? 0) : this.createCard(job.workspace, job.title, summary, body, job.kind, sources)
    for (const plan of merges) {
      for (const source of plan.sources) {
        this.saveCard({ ...this.card(source.id, job.workspace), archived: true }, source.revision)
        this.requestArchive(source.id)
      }
      this.put(`merge:${plan.request}`, { target: card.id, revision: card.revision,
        sources: plan.sources.map(source => ({ id: source.id, revision: source.revision })), task: job.id,
        actor: 'worker', at: new Date().toISOString() })
    }
    const { error_code: _failureCode, report: _failureReport, ...settled } = job
    this.saveJob({ ...settled, status: 'completed', card: card.id, error: '' })
    this.put(`research-notice:${job.id}`, { id: job.id, task: job.id, card: card.id, revision: card.revision, root: job.root, epoch: job.epoch })
    return card
  }
  pendingArchives(): Array<{ card: string; sessions: string[] }> {
    return this.db.prepare("SELECT data FROM state WHERE key LIKE 'card-archive:%'").all()
      .map(row => decode<{ card: string; sessions: string[] }>(row)!).filter(item => item.sessions.length > 0)
  }
  requestArchive(card: string): void {
    const sessions = new Set(this.jobs().filter(job => job.card === card && job.session).map(job => job.session))
    const binding = this.binding(card)
    if (binding?.session) sessions.add(binding.session)
    this.put(`card-archive:${card}`, { card, sessions: [...sessions] })
  }
  close(): void { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); this.db.close() }
}
