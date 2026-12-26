/** 受管语音根的交互目录。仅关联指令与既有业务入口，不驱动模型、心跳或通知。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { digest, redactSensitive } from '../shared/protocol.js'
import { record } from '../shared/json-record.js'
import { listResearch } from './dispatch-research.js'
import { executionId } from '../shared/execution-identity.js'
import { observationError, publicObservation } from '../shared/region-parameters.js'
import type { DispatchBinding as Binding } from './dispatch-types.js'
import type { Adapter, Command, DispatchContext, Kind, Outcome, Row, Task } from './dispatch-types.js'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { 'plugin:asonai/dispatch': Row }
}
const eventType = 'plugin:asonai/dispatch'
const kinds = ['delegate','fork','observer','presearch','research'] as const
const isKind = (v: unknown): v is Kind => kinds.some(k => k === v)
const clean = (error: unknown) => redactSensitive(error instanceof Error ? error.message : String(error)).slice(0, 600)
const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v))
type Entry = Task & {
  short?: string // 当前代理短编号
  owner?: string // 对应的真实会话
  pending: Command[] // 已受理、尚未完成交付
  initial?: string // 初始目标
  inherited?: string // 已应用的持续要求编号
  last?: Row // 最近指令的处理结果
}
type AdapterMap = Record<Kind, Adapter>
type Lookup = (name: string) => ToolDefinition | undefined
type Receipt = { hash: string; result?: Row }
const blank = (id: string): Command => ({id,action:'query',message:'',options:{},materials:[]})

export class DispatchDirectory {
  private scope = ''
  private restored = ''
  private tasks = new Map<string, Entry>()
  private agents = new Map<string, string>()
  private defaults = new Map<string, Command>()
  private receipts = new Map<string, Receipt>()
  private retiredCards = new Set<string>() // 原控制代次的卡片不在新目录重新认领
  private claims = new Map<string,string>() // 可能早于发送回执抵达的收件事件
  private active = new Map<string, Promise<Row>>()
  private tails = new Map<string, Promise<unknown>>()
  private saved = new Map<string, string>()
  private nextTask = 0
  private nextAgent = 0
  private controller = new AbortController()
  private dirty = new Set<Kind>()
  private scheduled = false

  constructor(private root: Agent, private binding: Binding, private lookup: Lookup, private adapters: AdapterMap) {}

  close() { this.controller.abort(); this.dirty.clear() }

  restore() {
    const scope = executionId(this.binding)
    if (scope && this.restored !== scope && this.binding.handle?.agent === this.root && this.binding.state === 'active') {
      this.restored = scope
      this.changed('delegate','fork','presearch','research','observer')
    }
  }

  private sync() {
    const scope = executionId(this.binding)
    if (!scope || this.binding.state !== 'active' || this.binding.handle?.agent !== this.root || this.controller.signal.aborted)
      throw new Error('原根执行范围已失效。')
    if (this.scope === scope) return
    if (this.scope) { this.controller.abort(); this.controller = new AbortController() }
    this.scope = scope
    this.claims.clear(); this.defaults.clear(); this.tasks.clear(); this.agents.clear(); this.receipts.clear(); this.saved.clear()
    for (const event of this.root.session.snapshotEvents()) {
      const entry = pluginRecordOf(event)
      if (entry?.type !== eventType) continue
      const row = record(entry.data)
      if (row.root !== String(this.root.id)) continue
      const task = row.task as Entry | undefined
      if (task) {
        this.nextTask = Math.max(this.nextTask, Number(task.id.slice(1)) || 0)
        if (task.short) this.nextAgent = Math.max(this.nextAgent, Number(task.short.slice(1)) || 0)
      }
      if (row.scope !== scope) {
        if (typeof task?.data.card === 'string') this.retiredCards.add(task.data.card)
        continue
      }
      if (task) {
        this.tasks.set(task.id, copy(task))
        if (task.owner && task.short) this.agents.set(task.owner, task.short)
        this.saved.set(task.id, digest(task))
      }
      if (typeof row.owner === 'string') {
        if (row.preference) this.defaults.set(row.owner, copy(row.preference as Command))
        else this.defaults.delete(row.owner)
      }
      if (typeof row.key === 'string') this.receipts.set(row.key, row.receipt as Receipt)
    }
  }

  private write(value: Row) {
    appendPluginRecord(this.root.session, eventType, copy({root:String(this.root.id),scope:this.scope,...value}))
  }
  private save(task: Entry) {
    if (this.tasks.get(task.id) !== task || this.controller.signal.aborted || executionId(this.binding) !== this.scope) return
    if (task.agent !== task.owner) {
      delete task.short; delete task.owner
      if (task.agent) {
        task.owner = task.agent
        task.short = this.agents.get(task.agent) ?? 'A' + String(++this.nextAgent).padStart(2,'0')
        this.agents.set(task.agent,task.short)
        const saved = this.defaults.get(task.agent)
        if (saved && saved.id !== task.inherited && !['completed','stopped','cancelled','failed'].includes(task.status)) {
          task.inherited = saved.id
          task.pending.push({...saved,id:digest([saved.id,task.id])})
          this.changed(task.type)
        }
      }
    }
    const key = digest(task)
    if (this.saved.get(task.id) === key) return
    this.write({task})
    this.saved.set(task.id,key)
  }

  /** 随既有模型步骤投影简短关联，既不另发信箱消息，也不交付第二份业务正文。 */
  project() {
    if (this.binding.state !== 'active' || this.binding.handle?.agent !== this.root || this.controller.signal.aborted) return
    this.sync()
    const entries = [...this.tasks.values()]
    // 已完成历史可按编号查询，随步只保留最近结算和当前工作。
    const rows = entries.filter((task,index)=>index >= entries.length-8 || task.pending.length ||
      !['completed','stopped','failed','cancelled'].includes(task.status)).map(task=>{
      const progress = task.agent && typeof task.data.research_task === 'string'
        ? this.binding.checklists?.progressSummary(task.agent, task.data.research_task) : undefined
      return {
        ...this.view(task),
        ...(task.data.card ? {card_id:task.data.card} : {}),
        ...(task.data.instance ? {observation:task.data.instance} : {}),
        ...(task.data.agent_name ? {agent_name:task.data.agent_name} : {}),
        ...(task.last?.delivery ? {delivery:task.last.delivery} : {}),
        ...(task.last?.error ? {error:task.last.error} : {}),
        ...(progress ? {progress} : {}),
      }
    })
    this.binding.rootMaterials?.publish('agent_directory',digest(rows),JSON.parse(JSON.stringify(rows)))
  }

  claimed(agent:string, id:string) {
    if (this.controller.signal.aborted || this.scope !== executionId(this.binding)) return
    for (const task of this.tasks.values()) {
      if (task.agent !== agent) continue
      if (task.last?.message_id === id) {
        task.last.delivery = 'claimed'
        delete task.last.detail
        this.save(task)
      } else {
        this.claims.set(id,agent)
        if (this.claims.size > 128) this.claims.delete(this.claims.keys().next().value!)
      }
    }
  }

  private adoptResearch() {
    // 取同一根和代次已存在的卡片，按运行和卡片归并，不让旧运行抢回当前编号。
    const known = new Map([...this.tasks.values()].map(t => [t.data.card,t]))
    const seen = new Set<string>()
    if ([...this.tasks.values()].some(t=>['research','presearch'].includes(t.type) && t.status==='creating')) return
    for (const job of listResearch(this.root)) {
      if (!job.card || seen.has(job.card) || this.retiredCards.has(job.card)) continue
      seen.add(job.card)
      const previous = known.get(job.card)
      if (previous) {
        if (previous.data.research_task !== job.id && !this.tails.has(previous.id)) {
          previous.data.research_task = job.id
          previous.data.kind = job.kind
          previous.status = job.status
          if (job.session) previous.agent = job.session
          else delete previous.agent
          this.save(previous)
        }
        continue
      }
      const id = 'T' + String(++this.nextTask).padStart(2,'0')
      const task: Entry = {id,type:job.kind === 'detailed' ? 'research' : 'presearch',
        name:job.title || job.query.slice(0,80),initial:job.query,status:job.status,pending:[],
        data:{research_task:job.id,card:job.card,kind:job.kind}}
      if (job.session) task.agent = job.session
      this.tasks.set(id,task)
      this.save(task)
    }
  }

  private view(task: Entry, detail = false): Row {
    return { task_id: task.id, ...(task.short ? {agent_id:task.short} : {agent_id:null}),
      type:task.type,name:task.name,status:task.status,
      ...(task.pending.length ? {pending_count:task.pending.length} : {}),
      ...(detail && task.initial ? {initial_message:task.initial} : {}),
      ...(detail && task.agent && this.defaults.has(task.agent) ? {persistent_message:this.defaults.get(task.agent)?.message} : {}),
      ...(detail && task.data.latest_message ? {latest_message:task.data.latest_message} : {}),
      ...(detail && task.pending.length ? {awaiting:task.pending.map(p=>p.message)} : {}),
      ...(detail && task.last ? {last:task.type==='observer'?publicObservation(task.last):task.last} : {}) }
  }

  /** 两种查询共用当次状态与进度。简要查询保留上次交付和异常的处置依据。 */
  private queryResult(task: Entry, details: Row, detail: boolean): Row {
    const progress = task.agent && typeof task.data.research_task === 'string'
      ? this.binding.checklists?.progressSummary(task.agent, task.data.research_task) : undefined
    const result: Row = { ...details, ...this.view(task, detail), ...(progress ? { progress } : {}) }
    if (detail) return result
    if (task.type === 'observer') {
      delete result.effective_assignment
      delete result.region_details
    }
    if (task.last) {
      const last = task.type === 'observer' ? record(publicObservation(task.last)) : task.last
      const evidence = ['action','delivery','message_id','error','detail','accepted','pending','warnings',
        'material_notices','materials_detail','materials_status','material_error','unsupported_options','options_detail',
        'configuration_notice','configuration_error','application_error','regions_error','stop_reason']
      result.last = Object.fromEntries(Object.entries(last).filter(([key]) => evidence.includes(key)))
    }
    return result
  }

  private serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(run,run)
    this.tails.set(key,result)
    const done = () => { if (this.tails.get(key) === result) this.tails.delete(key) }
    void result.then(done,done)
    return result
  }

  private context(task: Entry, cmd: Command, original?: ToolRunContext): DispatchContext {
    const {root,binding,scope} = this
    const signal = original ? AbortSignal.any([original.signal,this.controller.signal]) : this.controller.signal
    const check = () => {
      signal.throwIfAborted()
      if (this.tasks.get(task.id) !== task || scope !== executionId(binding) || binding.handle?.agent !== root || binding.state !== 'active')
        throw new Error('委派所属执行范围已结束。')
    }
    check()
    // 事件续接只调用原业务方法，不继续原模型步骤，也不复用已结束步骤的取消信号。
    const exec = original ? {...original,signal} : { agent:root, signal, name:'agent_guide', arguments:{}, callId:ToolCallId(cmd.id) } as ToolRunContext
    return {root,binding,exec,tasks:[...this.tasks.values()],save:()=>{ check(); this.save(task) },
      call:async (name,args,suffix='') => {
        check()
        const tool = this.lookup(name)
        if (!tool) throw new Error('当前角色或执行环境未提供该项能力：' + name)
        const callId = ToolCallId(digest([cmd.id,name,suffix]))
        const result = await tool.execute(args,{...exec,agent:root,signal,name,arguments:args,definition:tool,callId})
        check()
        return record(result)
      }}
  }

  private async dispatch(task: Entry, cmd: Command, exec?: ToolRunContext): Promise<Outcome> {
    try {
      const ctx = this.context(task,cmd,exec)
      const options = {...cmd.options}
      if ((task.type === 'fork' || task.type === 'delegate') && typeof options.task_id === 'string' && /^T\d+$/.test(options.task_id))
        options.task_id = this.tasks.get(options.task_id)?.data.instance ?? null
      const outcome = await this.adapters[task.type](ctx,task,{...cmd,options})
      if (cmd.action === 'guide' && task.type !== 'observer') {
        const research = task.type === 'research' || task.type === 'presearch'
        const ignored = Object.keys(options).filter(key => research
          ? !(key === 'upgrade' && typeof options[key] === 'boolean' || key === 'device_id' && typeof options[key] === 'string')
          : key !== 'task_id')
        if (ignored.length) outcome.unsupported_options = ignored
      }
      if (cmd.action === 'create' && outcome.error && task.status === 'creating') task.status = 'failed'
      ctx.save()
      return outcome
    } catch (error) {
      if (cmd.action === 'create') task.status = 'failed'
      return {error:task.type==='observer'?observationError(clean(error)):clean(error)}
    }
  }

  private async apply(task: Entry, cmd: Command, exec?: ToolRunContext): Promise<Row> {
    // 派发过程中断时以未知回执恢复，只有适配器明确尚未投递才重新入列。
    if (cmd.action === 'guide' || cmd.action === 'resume' || cmd.action === 'stop') {
      task.pending = cmd.action === 'stop' ? [] : task.pending.filter(p=>p.id!==cmd.id)
      task.last = {action:cmd.action,delivery:'unknown',message:cmd.message}
      this.save(task)
    }
    const outcome = await this.dispatch(task,cmd,exec)
    if ((cmd.action === 'guide' || cmd.action === 'resume') && outcome.pending) task.pending.push(cmd)
    if (cmd.action === 'resume' && !outcome.pending && !outcome.error && task.pending.length) this.changed(task.type)
    if (cmd.action === 'guide' && cmd.message && !outcome.pending && !outcome.error) task.data.latest_message = cmd.message
    if (!outcome.pending && task.data.commands) {
      const remaining = {...record(task.data.commands)}
      delete remaining[cmd.id]
      if (Object.keys(remaining).length) task.data.commands = remaining
      else delete task.data.commands
    }
    if (cmd.action === 'stop' && !outcome.error) {
      task.pending = []
      delete task.data.guides
      delete task.data.pendingGuide
    }
    if (typeof outcome.message_id === 'string' && task.agent && this.claims.get(outcome.message_id) === task.agent) {
      outcome.delivery = 'claimed'
      delete outcome.detail
      this.claims.delete(outcome.message_id)
    }
    if (cmd.action !== 'query') task.last = {action:cmd.action,...outcome}
    this.save(task)
    return {...outcome,...this.view(task)}
  }

  /** 原业务事件到达时只重试明确未交付的引导，无轮询、唤醒或重派未知操作。 */
  changed(...types: Kind[]) {
    if (this.controller.signal.aborted || this.binding.handle?.agent !== this.root) return
    for (const kind of types) this.dirty.add(kind)
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      const changed = this.dirty
      this.dirty = new Set()
      if (this.controller.signal.aborted || this.binding.state !== 'active') return
      try { this.sync() } catch { return }
      for (const task of this.tasks.values()) {
        if (!changed.has(task.type)) continue
        void this.serialize(task.id,async () => {
          if (this.tasks.get(task.id) !== task) return
          if (task.type !== 'observer') {
            const state = await this.dispatch(task,blank(digest([task.id,'refresh'])))
            if (state.error) return
          }
          if (['failed','cancelled','stopped','unknown','interrupted'].includes(task.status)) return
          for (const cmd of [...task.pending]) {
            await this.apply(task,cmd)
          }
        }).catch(error=>this.root.ctx.logger.warn('调度状态同步未确认：'+clean(error)))
      }
    })
  }

  observation(progress: unknown) {
    const row = record(progress)
    for (const task of this.tasks.values()) {
      if (this.scope !== executionId(this.binding) || task.type !== 'observer' || !task.data.instance || task.data.instance !== row.run ||
        row.id !== 'observation:' + String(task.data.slot)) continue
      if (typeof row.revision === 'number') {
        if (task.data.progress_run === row.run && Number(task.data.progress_revision) >= row.revision) continue
        task.data.progress_run = row.run
        task.data.progress_revision = row.revision
      }
      if (typeof row.state === 'string') task.status = row.state
      this.save(task)
      if (row.state === 'completed' && task.pending.length) this.changed('observer')
    }
  }

  async invoke(name: string, raw: unknown, exec: ToolRunContext): Promise<Row> {
    this.sync()
    exec.signal.throwIfAborted()
    if (exec.agent !== this.root || (this.binding.stepOwner && this.binding.stepOwner.execution !== this.scope))
      throw new Error('当前调用不属于此根代理。')
    const args = record(raw), scope = this.scope
    const key = digest([scope,this.binding.stepOwner?.sequence ?? 0,String(exec.callId)])
    if (name === 'agent_query') return copy(await this.execute(name,args,key,exec))
    const hash = digest([name,args])
    const prev = this.receipts.get(key)
    if (prev) {
      if (prev.hash !== hash) throw new Error('同一次调用的内容不一致。')
      if (prev.result) return this.publicReceipt(prev.result)
      return this.active.get(key) ?? {status:'unknown',error:'原请求结果未确认，请按原任务核对，未重新执行。'}
    }
    const receipt: Receipt = {hash}
    this.receipts.set(key,receipt)
    this.write({key,receipt})
    const run = async () => {
      // 写入会话后由原保存机制落盘，不让存储确认成为新的派发前置条件。
      if (scope !== executionId(this.binding)) throw new Error('执行范围已变更。')
      const result = copy(await this.execute(name,args,key,exec))
      if (scope === executionId(this.binding) && !this.controller.signal.aborted) {
        receipt.result = copy(result)
        this.write({key,receipt})
        if (!await this.root.ctx.sessions.flush(this.root.session).catch(()=>false)) return {...result,storage:'回执保存未确认，勿重复执行。'}
      }
      return result
    }
    const pending = run()
    this.active.set(key,pending)
    try { return await pending } finally { this.active.delete(key) }
  }

  private publicReceipt(result:Row):Row {
    if (Array.isArray(result.results)) return {...result,results:result.results.map(value=>this.publicReceipt(record(value)))}
    if (result.type==='observer' || typeof result.task_id==='string' && this.tasks.get(result.task_id)?.type==='observer')
      return {...record(publicObservation(result)),...(result.last?{last:publicObservation(result.last)}:{})}
    return result
  }

  private async execute(name: string, args: Row, key: string, exec: ToolRunContext): Promise<Row> {
    const message = text(args.message)
    const options = {...record(args.options)}
    const materials = Array.isArray(args.materials) ? args.materials.filter((v):v is string=>typeof v === 'string' && !!v.trim()) : []
    const issues: string[] = []
    if (args.materials !== undefined && (!Array.isArray(args.materials) || materials.length !== args.materials.length)) issues.push('无效资料引用未交付')
    if (args.options !== undefined && (args.options === null || typeof args.options !== 'object' || Array.isArray(args.options))) issues.push('专业配置须为对象，未应用')
    const extra = issues.length ? {warnings:issues} : {}
    if (name === 'agent_create') {
      if (!message || !isKind(args.type)) throw new Error('请指定委派方式和任务要求。')
      const id = 'T' + String(++this.nextTask).padStart(2,'0')
      const task: Entry = {id,type:args.type,name:(text(args.name)||message.split(/[。！？\n]/u)[0]||message).slice(0,80),
        status:'creating',initial:message,data:{},pending:[]}
      this.tasks.set(id,task)
      this.save(task)
      const create = () => this.serialize(id,()=>this.apply(task,{id:key,action:'create',message,options,materials},exec))
      const value = task.type === 'observer' ? await this.serialize('observer-create',create) : await create()
      return {...extra,...value}
    }
    const query = name === 'agent_query'
    if (query) {
      this.adoptResearch()
      if (args.subscribe === true && args.target !== undefined) options.subscribe = true
    }
    const action = query ? 'query' : name === 'agent_guide' ? 'guide' : args.action
    if (action !== 'guide' && action !== 'query' && action !== 'stop' && action !== 'resume' && action !== 'interrupt')
      throw new Error('请指定中断、停止或继续。')
    const targets = args.target === undefined && query ? [] : Array.isArray(args.target) ? args.target : [args.target]
    const selected = new Set<Entry>(), unknown: Row[] = []
    if (!query && !targets.length) throw new Error('请指定代理或任务短编号。')
    for (const target of new Set(targets)) {
      const matched = [...this.tasks.values()].filter(t => t.id === target || (t.short && t.short === target))
      if (!query && matched.length > 1) {
        const current = matched.filter(t => !['completed','stopped','cancelled','failed','interrupted'].includes(t.status))
        if (current.length) matched.splice(0,matched.length,...current)
        else {
          unknown.push({target,error:'该代理有多项已结束的任务，请按任务短编号指定要继续的工作。'})
          continue
        }
      }
      if (!matched.length) unknown.push({target,error:'当前范围内没有对应编号。名称只能用来查询。'})
      for (const t of matched) selected.add(t)
    }
    if (!targets.length) for (const t of this.tasks.values()) selected.add(t)
    if (action === 'guide' && !message && (!Object.keys(options).length || [...selected].some(t=>t.type!=='observer')))
      throw new Error('请提供自然语言引导。')
    const owners = new Set<string>()
    if (action === 'guide' && typeof options.persist === 'boolean') {
      for (const task of selected) {
        if (!task.agent || !targets.includes(task.short) || owners.has(task.agent)) continue
        owners.add(task.agent)
        const preference: Command | null = options.persist ? {id:key,action:'guide',message,materials:[],options:{}} : null
        if (preference) this.defaults.set(task.agent,preference)
        else this.defaults.delete(task.agent)
        this.write({owner:task.agent,preference})
      }
    }
    const search = text(args.search)
    const rows = await Promise.all([...selected].filter(t=>!query || t.name.includes(search)).map(task=>
      this.serialize(task.id,async()=>{
        if (!query && !targets.includes(task.id) && !targets.includes(task.short))
          return {...this.view(task),error:'原代理已不负责此任务，未向后继代理派发。'}
        const cmd: Command = {id:digest([key,task.id]),action,message,options:{...options},materials}
        if (query) {
          const details = await this.dispatch(task,cmd,exec)
          return this.queryResult(task, details, args.detail === true)
        }
        const persist = cmd.options.persist
        delete cmd.options.persist
        const owner = task.agent
        if (persist === true && owner && owners.has(owner)) task.inherited = key
        const result = await this.apply(task,cmd,exec)
        if (persist !== undefined) result.persistence = owner && owners.has(owner)
          ? (persist ? '同一代理后续任务沿用正文' : '已清除持续要求') : '未指定代理编号或持续选项无效，仅对当前任务生效'
        return result
      })))
    const results = [...rows,...unknown]
    return !query && results.length===1 ? {...extra,...results[0]} : {...extra,results}
  }
}
