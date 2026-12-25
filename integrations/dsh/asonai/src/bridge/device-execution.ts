import { executionId } from '../shared/execution-identity.js'
import { sessionOwner } from './settings.js'
import { randomUUID, createHash } from 'node:crypto'
import { win32, posix } from 'node:path'
import { defineTool, type ToolDefinition, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { AttachmentId, type FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-shell'
import type { ExecutionTarget } from '../shared/execution.js'
import type { Json } from '../shared/protocol.js'
import { BRIDGE_PROTOCOL_VERSION } from '../shared/protocol.js'
import { record } from '../shared/json-record.js'
import type { Binding } from './contracts.js'
import { bindingCallback } from './callbacks.js'
import { CallbackError, streamCallback } from '../shared/callback.js'
import { DeviceActionError } from '../device-control/executor.js'
import { executionHosts } from './execution-hosts.js'
import { ExecutionContexts, installExecutionContext } from './execution-context.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '../shared/services.js'
import { researchFileProfile, type ResearchMaterial } from '../shared/research-materials.js'

// 缺少进程隔离时，沿用服务端校验与普通用户执行。受限请求没有自动放宽分支。
function requireHostCommandMode(target:ExecutionTarget, mode?:string) {
  if (target.capabilities.includes('host_checked_command') && mode!=='danger-full-access')
    throw Error('此目标没有进程隔离，请开启「完全权限」后重试。')
}

// 只注册经桥接包装后的定义，避免同作用域重名或出现可直接派发的命令入口。
export const hostCommand = defineTool({
        name:'host_command', description:'先用 execution_context（执行环境）核对独立主机和工作区。host_command（沙箱命令）按已核验的执行权限运行。仅有 host_checked_command（普通用户命令）时没有进程隔离，仅在已开启完全权限时执行，命令可能访问该账户权限内的其他位置。禁止自动转为无隔离执行、重做或改投。',
        parameters:{
          command:{type:'string',required:true,description:'command（远端命令正文），微软系统使用 Windows PowerShell（系统命令行），其他主机使用 /bin/sh（系统命令解释器）。'},
          description:{type:'string',description:'description（可选操作目的，提供时须为非空文本）。'},
          workdir:{type:'string',description:'workdir（工作目录），限已登记的实际工作区。'},
          timeoutMs:{type:'integer',description:'timeoutMs（前台等待毫秒数）。'},
          run_in_background:{type:'boolean',description:'run_in_background（是否后台执行）。'},
        },
        output:{schema:{type:'object', additionalProperties:true}, render:(_args,value:Record<string,Json>) =>
          [{type:'text',text:JSON.stringify(value)}]},
        async execute():Promise<Record<string,Json>> { throw new Error('独立主机命令必须经项目受管授权与路由执行。') },
      })

export const ROUTED_TOOLS = ['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'pwsh', 'bash', 'host_command',
  'document_render', 'document_convert', 'document_recalculate', 'present']

declare module '@deepseek-ai/dsh-jobs' {interface JobKindMap {'device-command':'device-command'}}

/** 每笔调用固定路由；代次、路径和授权归属不会随下一次默认目标变化而改变。 */
export class DeviceExecution {
  readonly contexts: ExecutionContexts
  private readonly targets = new WeakMap<ToolExecution, ExecutionTarget>()
  private readonly activations = new WeakMap<ExecutionTarget, string>() // activations（原执行目标提交时的执行范围）。
  private readonly installed = new WeakSet<Agent>()
  private readonly installedIds = new Set<string>()
  private readonly documents = new Map<string, {directory: string; path: string; bytes: number; users: number; retired?: boolean}>()
  private readonly sourceVersions = new Map<string, {version: string; key: string}>()
  private documentGeneration = 0
  private readonly researchSources = new Map<string, ResearchMaterial>()
  constructor(private readonly binding: Binding, private readonly ctx: Context) {
    const hosts = executionHosts(ctx)
    this.contexts = new ExecutionContexts(hosts && (() => hosts.devices()))
    binding.execution = this.contexts
    binding.validateFileTarget = frozen => {
      if (executionId(binding) !== frozen.activationId) throw new Error('原文件操作所属任务已结束。')
      this.contexts.validate(frozen.target)
    }
    binding.isServer = id => this.contexts.isServer(id)
    binding.executionAgent = id => !!id && this.installedIds.has(id)
    binding.resolveExecutionDevice = (exec, deviceId, reference) => {
      const id = executionId(binding)
      if (!exec.agent || !id) throw new Error('没有当前执行任务。')
      return this.contexts.deviceSelection(exec.agent, id, deviceId, reference)
    }
    binding.executionTarget = (exec, deviceId) => {
      const id = executionId(binding)
      if (!exec.agent || !id || !this.installed.has(exec.agent)) throw new Error('执行代理没有此设备作用域。')
      return this.contexts.deviceSelection(exec.agent, id, deviceId)
    }
    binding.fileWriteOutsideWorkspace = (exec, deviceId, path) => {
      const id = executionId(binding)
      if (!exec.agent || !id) throw new Error('没有当前执行任务。')
      let target: ExecutionTarget
      try { target = this.contexts.resolve(exec.agent, id, deviceId) } catch { return true }
      const mode = exec.agent.ctx.get('sandboxPolicy')?.resolve({session: exec.agent.session}).mode
      return mode === 'read-only' || !insideWorkspace(target, path)
    }
  }

  install(agent: Agent): void {
    if (this.installed.has(agent)) return
    this.installed.add(agent)
    this.installedIds.add(String(agent.id))
    if (agent.id === this.binding.dshSessionId) agent.ctx.effect(() => () => this.retireDocuments())
    const directory = agent.ctx.get('workingDirectory')?.get(agent.session)
    if (directory) {
      this.contexts.directoryChanged(agent, directory)
      try {const info=statSync(directory,{bigint:true});this.contexts.directoryIdentity(agent,directory,`${info.dev}:${info.ino}`)} catch {this.contexts.directoryIdentity(agent,directory,'unavailable')}
    }
    if (directory && agent.id === this.binding.dshSessionId) {
      const registry = this.ctx.get('workspaceRegistry')
      const root = agent.session.header?.cwd ?? directory
      const owner = registry && sessionOwner(registry, agent.session.id)
      const workspace = owner === undefined ? registry?.list().find(item => 'path' in item && item.path === root) : owner
      const info = statSync(root,{bigint:true})
      this.contexts.setLocal(String(workspace?.id ?? 'server-workspace'), root, `${info.dev}:${info.ino}`)
    }
    installExecutionContext(agent.ctx, agent, this.contexts, () => executionId(this.binding))
    agent.ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'workspace-root/change') {
        const path = agent.ctx.get('workingDirectory')?.get(session)
        if (path) this.contexts.directoryChanged(agent, path)
      }
    })
  }

  async prepare(exec: ToolExecution): Promise<ExecutionTarget> {
    const prior = this.targets.get(exec)
    if (prior) { this.frozen(prior); this.contexts.validate(prior,exec.agent); return prior }
    const id = executionId(this.binding)
    if (!exec.agent || !id) throw new Error('没有有效的执行任务。')
    const args = record(exec.arguments)
    const target = this.contexts.resolveCall(exec.agent, id, args)
    if (exec.name === 'host_command') {
      if (!target.host_id || exec.agent.id !== this.binding.dshSessionId ||
          !target.capabilities.some(name => name === 'host_command' || name === 'host_checked_command'))
        throw new Error('只有根任务可向已核验命令能力的独立主机派发命令。')
    }
    if (target.host_id && (exec.name === 'pwsh' || exec.name === 'bash'))
      throw new Error('独立主机命令必须使用 host_command（独立主机命令）；未派发。')
    if (target.host_id && ['glob','grep'].includes(exec.name) && !target.capabilities.includes('host_search'))
      throw new Error('独立主机未验证搜索能力，请在设备页检查组件。')
    if (target.host_id && ['write','edit'].includes(exec.name) && !target.capabilities.includes('host_write'))
      throw new Error('独立主机未验证写入能力。')
    this.targets.set(exec, target)
    this.activations.set(target, id)
    if (target.server) {
      await this.contexts.invocation.run(target, () => exec.agent!.ctx.get('workingDirectory')!.ensure(exec.agent!, exec.signal))
      this.contexts.validate(target, exec.agent)
      this.frozen(target)
    } else if (!target.capabilities.includes('execution_v1')) throw new Error('该客户端未登记 execution_v1 执行能力，请更新客户端。')
    return target
  }

  target(exec: ToolExecution): ExecutionTarget | undefined { return this.targets.get(exec) }

  private frozen(target: ExecutionTarget) {
    const activationId = this.activations.get(target)
    if (!activationId || executionId(this.binding) !== activationId) throw new Error('原执行任务已经结束。')
    this.contexts.validate(target)
    return { target, activationId }
  }

  private async remoteMaterial(exec:ToolRunContext, target:ExecutionTarget, path:string, maximum:number, known?:string):Promise<Record<string,Json>> {
    this.frozen(target)
    const hosts = executionHosts(this.ctx)
    if (!hosts || !this.binding.attachments || !insideWorkspace(target,path)) throw new Error('原主机或资料授权不可用。')
    const result = await hosts.execute(exec.agent!,target,'read_bytes',{file_path:path,maximum},'read-only',exec.signal)
    this.frozen(target)
    if (typeof result.version !== 'string' || typeof result.name !== 'string' || typeof result.data !== 'string')
      throw new Error('独立主机资料回执无效。')
    if (result.version === known) return {not_modified:true}
    const file = await this.binding.attachments.saveFile({name:result.name,data:Buffer.from(result.data,'base64')})
    this.frozen(target)
    return {source_version:result.version, attachment:{attachmentId:file.attachmentId,name:file.name,bytes:file.bytes}}
  }

  async captureResearchFiles(paths: string[], exec: ToolRunContext): Promise<ResearchMaterial[] | undefined> {
    if (paths.length > 20) throw new Error('单次研究最多 20 份文档。')
    const target = await this.prepare(exec)
    if (target.server) return undefined
    if (!target.host_id && !this.binding.transferFile) throw new Error('设备文件通道未就绪。')
    const results = await Promise.allSettled(paths.map(async argument => {
      if (!insideWorkspace(target, argument)) throw new Error('预搜索指定文件必须位于所选设备的当前工作区。')
      const path = executionPath(target, argument), origin = JSON.stringify([target.device_id, target.workspace_id, path])
      const cached = this.researchSources.get(origin)
      const result = target.host_id ? await this.remoteMaterial(exec,target,path,researchFileProfile(path).maximumBytes,cached?.version)
        : await this.binding.transferFile!({action: 'read', device_id: target.device_id, path,
        max_bytes: researchFileProfile(path).maximumBytes,
        _execution_context: {workspace_id: target.workspace_id, scope_id: target.scope_id},
        ...(cached ? {known_version: cached.version} : {})}, exec, this.frozen(target))
      if (result.code === 'EXECUTION_CONTEXT_CHANGED') {
        this.contexts.replaceWorkspace(target.device_id, result.workspace)
        throw this.contexts.confirmation(exec.agent!, executionId(this.binding)!)
      }
      if (result.not_modified === true && cached) return {...cached, argument}
      const file = record(result.attachment)
      if (typeof file.attachmentId !== 'string' || typeof file.name !== 'string' || typeof file.bytes !== 'number') throw new Error('指定研究文档未交付有效的服务端附件。')
      const source: ResearchMaterial = {argument, source_path: path, device_id: target.device_id, workspace_id: target.workspace_id,
        version: typeof result.source_version === 'string' ? result.source_version : file.attachmentId,
        attachment: {attachmentId: AttachmentId(file.attachmentId), name: file.name, bytes: file.bytes}}
      this.researchSources.delete(origin); this.researchSources.set(origin, source)
      if (this.researchSources.size > 64) this.researchSources.delete(this.researchSources.keys().next().value!)
      return source
    }))
    const failed = results.find(row => row.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    return results.map(row => (row as PromiseFulfilledResult<ResearchMaterial>).value)
  }

  /** 共用正式文件传输和官方文档处理；模型从不接触服务端暂存参数。 */
  async document(exec: ToolRunContext, args: Record<string, Json>, implementation: ToolDefinition): Promise<unknown> {
    const target = await this.prepare(exec)
    const source = executionPath(target, String(args.input ?? args.file_path))
    if ((!target.host_id && !this.binding.transferFile) || !this.binding.attachments) throw new Error('设备文件传输或附件服务未就绪。')
    const origin = JSON.stringify([target.device_id, target.workspace_id, source])
    const known = this.sourceVersions.get(origin)
    const previous = known && this.documents.get(known.key)
    if (previous) ++previous.users
    let received: Record<string, Json>
    try { received = target.host_id ? await this.remoteMaterial(exec,target,source,30 * 1024 * 1024,previous && known ? known.version : undefined)
      : await this.binding.transferFile!({action: 'read', device_id: target.device_id, path: source,
      max_bytes: 1024 * 1024 * 1024, _execution_context: {workspace_id: target.workspace_id, scope_id: target.scope_id},
      ...(previous && known ? {known_version: known.version} : {})}, exec, this.frozen(target)) }
    finally { if (previous) --previous.users }
    if (received.code === 'EXECUTION_CONTEXT_CHANGED') {
      this.contexts.replaceWorkspace(target.device_id, received.workspace)
      throw this.contexts.confirmation(exec.agent!, executionId(this.binding)!)
    }
    const attachment = record(received.attachment)
    if (received.not_modified !== true && (typeof attachment.attachmentId !== 'string' || typeof attachment.name !== 'string' || typeof attachment.bytes !== 'number')) throw new Error('文档取回未交付有效的原始文件附件。')
    const ref: FileAttachmentRef | undefined = received.not_modified === true ? undefined : {attachmentId: AttachmentId(String(attachment.attachmentId)), name: String(attachment.name), bytes: Number(attachment.bytes)}
    const key = ref ? JSON.stringify([target.device_id, target.workspace_id, source, ref.attachmentId]) : known!.key
    let cached = this.documents.get(key)
    if (!cached) {
      if (!ref) throw new Error('文档缓存已回收；本次未执行文档处理，请重新读取原文件。')
      const generation = this.documentGeneration
      const directory = await mkdtemp(join(tmpdir(), 'voice-device-'))
      const path = join(directory, (/^[A-Za-z]:|^\\\\/.test(target.path) ? win32 : posix).basename(source))
      try { await pipeline(Readable.from(this.binding.attachments.readFileStream(ref, exec.signal)), createWriteStream(path), {signal: exec.signal}) }
      catch (error) { await rm(directory, {recursive: true, force: true}); throw error }
      if (generation !== this.documentGeneration) { await rm(directory, {recursive: true, force: true}); throw new Error('文档处理作用域已经结束。') }
      const winner = this.documents.get(key)
      if (winner) {
        ++winner.users
        try { await rm(directory, {recursive: true, force: true}) } finally { --winner.users }
        cached = winner
      } else { cached = {directory, path, bytes: ref.bytes, users: 0}; this.documents.set(key, cached) }
    }
    if (typeof received.source_version === 'string') this.sourceVersions.set(origin, {version: received.source_version, key})
    this.documents.delete(key); this.documents.set(key, cached)
    ++cached.users
    try {
      exec.signal.throwIfAborted()
      const value = record(await implementation.execute({...args, [exec.name === 'read_image' ? 'file_path' : 'input']: cached.path}, exec))
      this.frozen(target)
      if (typeof value.file === 'string') {
        const bytes = (await stat(value.file)).size
        const file = await this.binding.attachments.saveFileStream({name: basename(value.file),
          data: createReadStream(value.file), signal: exec.signal})
        const paths = /^[A-Za-z]:|^\\\\/.test(target.path) ? win32 : posix
        const output = paths.join(target.temporary_path, `voice-output-${randomUUID()}-${basename(value.file)}`)
        if (target.host_id) {
          const hosts = executionHosts(this.ctx)
          if (!hosts || bytes > 30 * 1024 * 1024 || exec.agent?.id !== this.binding.dshSessionId)
            throw new Error('独立主机文档输出需要根任务、有效连接及不超过 30 MiB（二进制兆字节）的文件。')
          const data = (await readFile(value.file)).toString('base64')
          const publish = async (signal:AbortSignal) => {
            this.frozen(target)
            await hosts.execute(exec.agent!,target,'save_bytes',{file_path:output,data},'workspace-write',signal)
            return {...value,file:output,path:source,execution_device:target.device_id,host_id:target.host_id!,workspace_id:target.workspace_id}
          }
          const mode = exec.agent.ctx.get('sandboxPolicy')!.resolve({session:exec.agent.session}).mode
          if(mode==='read-only')throw Error('当前角色只读，不能写入文档。')
          return await publish(exec.signal)
        }
        await this.binding.transferFile!({action: 'write', device_id: target.device_id, path: output,
          _execution_context: {workspace_id: target.workspace_id, scope_id: target.scope_id},
          attachment: {attachmentId: file.attachmentId, name: file.name, bytes}}, exec, this.frozen(target))
        value.file = output
      }
      return {...value, path: source, execution_device: target.device_id, workspace_id: target.workspace_id}
    } finally {
      --cached.users
      if (cached.retired && !cached.users) {
        this.documents.delete(key); if (this.sourceVersions.get(origin)?.key === key) this.sourceVersions.delete(origin)
        await rm(cached.directory, {recursive: true, force: true})
      }
      let bytes = [...this.documents.values()].reduce((n, row) => n + row.bytes, 0)
      for (const [key, row] of this.documents) {
        if (this.documents.size <= 8 && bytes <= 1024 * 1024 * 1024) break
        if (!row.users) {
          this.documents.delete(key); bytes -= row.bytes
          for (const [origin, value] of this.sourceVersions) if (value.key === key) this.sourceVersions.delete(origin)
          await rm(row.directory, {recursive: true, force: true})
        }
      }
    }
  }

  async retireDocuments(): Promise<void> {
    ++this.documentGeneration
    this.sourceVersions.clear()
    this.researchSources.clear()
    for (const [key, row] of this.documents) {
      row.retired = true
      if (!row.users) { this.documents.delete(key); await rm(row.directory, {recursive: true, force: true}) }
    }
  }

  async invoke(exec: ToolRunContext, args: Record<string, Json>, backgroundAllowed=true, _approved = false): Promise<Record<string, Json>> {
    const target = await this.prepare(exec)
    this.contexts.validate(target)
    const policy = exec.agent!.ctx.get('sandboxPolicy')!.resolve({ session: exec.agent!.session })
    const file = typeof args.file_path === 'string' ? executionPath(target, args.file_path) : undefined
    const cwd = executionPath(target, typeof args.workdir === 'string' ? args.workdir : '.')
    const inside = (path: string) => insideWorkspace(target, path)
    const write = exec.name === 'write' || exec.name === 'edit'
    const command = exec.name === 'pwsh' || exec.name === 'bash' || exec.name === 'host_command'
    if (target.host_id) {
      if (file && !inside(file) || !inside(cwd) || typeof args.path === 'string' && !insideWorkspace(target,args.path))
        throw new Error('独立主机资料与工作目录必须位于登记工作区内，请明确选择已授权的工作区。')
      if (exec.agent!.id !== this.binding.dshSessionId && (write || command))
        throw new Error('只读受托任务不能派发主机写入或命令。')
      if (command) {
        requireHostCommandMode(target,policy.mode)
        if (typeof args.command === 'string' && args.command.includes('\0')) throw new Error('命令不能包含空字符。')
      }
    }
    if(command && args.run_in_background===true && !backgroundAllowed) throw new Error('本部署未启用 run_in_background。')
    if (command && (typeof args.command !== 'string' || !args.command.trim()
      || args.description !== undefined && (typeof args.description !== 'string' || !args.description.trim())
      || args.timeoutMs !== undefined && (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)
      )) {
      throw new Error('命令、说明或超时不符合原生 Shell 工具契约；本次未派发。')
    }
    const widened = command && (!inside(cwd) || ['read-only', 'workspace-write', 'danger-full-access'].indexOf(String(args.sandbox_permissions)) > ['read-only', 'workspace-write', 'danger-full-access'].indexOf(policy.mode))
    const needsApproval = write && (policy.mode === 'read-only' || !!file && !inside(file)) || widened
    const execute = async (signal: AbortSignal, allowOutside: boolean): Promise<Record<string, Json>> => {
      this.contexts.validate(target)
      const effective = exec.agent!.ctx.get('sandboxPolicy')!.resolve({session:exec.agent!.session}).mode
      if (target.host_id && effective !== policy.mode) throw new Error('派发前执行权限已改变，请重新提交。')
      const values={ ...args, ...(target.host_id && command ? {sandbox_permissions:policy.mode} : {}), ...(file ? {file_path: file} : {}), ...(command ? {workdir: cwd} : {}) }
      return command ? this.command({...exec,signal},target,values,allowOutside) : this.dispatch(exec,target,values,signal,allowOutside)
    }
    if(needsApproval && policy.mode!=='danger-full-access')
      throw Error('当前操作超出工作区权限，请开启「完全权限」后重试。')
    return execute(exec.signal,policy.mode==='danger-full-access')
  }

  private async command(exec:ToolRunContext,target:ExecutionTarget,args:Record<string,Json>,allowOutside:boolean):Promise<Record<string,Json>> {
    const registry=this.ctx.get('jobs')
    if(!registry) throw new Error('客户端命令需要现有 DSH 作业注册表。')
    exec.signal.throwIfAborted()
    const timeoutMs=target.host_id ? Math.min(Number(args.timeoutMs ?? 120_000),600_000) : this.ctx.get('shell')?.resolve({command:String(args.command),workdir:String(args.workdir),
      ...(typeof args.timeoutMs==='number'?{timeoutMs:args.timeoutMs}:{}),onExpiry:'none'}).timeoutMs ?? Math.min(Number(args.timeoutMs??120_000),600_000)
    const controller=new AbortController(), terminal=Promise.withResolvers<Record<string,Json>>()
    void terminal.promise.catch(()=>undefined)
    let spawned=false
    const id=registry.start({kind:'device-command',owner:exec.agent!.id,label:[exec.name,target.device_id,args.description].filter(Boolean).join(' · '),
      toolCall:{callId:exec.callId,rootCallId:exec.rootCallId},run:job=>({cancel:()=>controller.abort(),
        done:Promise.resolve().then(()=>this.dispatch(exec,target,{...args,timeoutMs},controller.signal,allowOutside,event=>{
          if(event.phase==='spawned') spawned=true
          if(typeof event.text==='string') {
            if(event.phase==='output') job.append(event.text,{channel:event.channel==='stderr'?'stderr':'stdout'})
            else job.updateProgress(event.text)
          }
        })).then(value=>{terminal.resolve(value);return value.aborted===true?{status:'killed' as const}:{status:'completed' as const,result:JSON.stringify(value)}})
          .catch((error:unknown)=>{terminal.reject(error);return controller.signal.aborted?{status:'killed' as const}:{status:'failed' as const,detail:error instanceof Error?error.message:String(error)}})})})
    const background={kind:'background',jobId:id,cwd:args.workdir!,execution_device:target.device_id,workspace_id:target.workspace_id,
      ...(target.host_id ? {host_id:target.host_id} : {})}
    if(args.run_in_background===true) return background
    try {
      const view=await registry.wait(id,timeoutMs,exec.agent!.id,exec.signal)
      if(view.status==='running'||view.status==='stopping') {
        if(spawned) return {...background,kind:'promoted',timeoutMs,output:'命令继续在后台运行。完成结果自动交付，按需读取增量或请求停止。'}
        registry.kill(id,exec.agent!.id,'timed out during preparation')
        const result=await terminal.promise
        registry.remove(id,exec.agent!.id)
        return {...result,timedOut:true,aborted:false,timeoutMs}
      }
      registry.remove(id,exec.agent!.id)
      return await terminal.promise
    } catch(error) {
      if(exec.signal.aborted) {
        registry.kill(id,exec.agent!.id,'tool call aborted')
        await terminal.promise.catch(()=>undefined)
        registry.remove(id,exec.agent!.id)
      }
      throw error
    }
  }

  private async dispatch(exec: ToolRunContext, target: ExecutionTarget, args: Record<string, Json>, signal: AbortSignal,
    allowOutside: boolean, onProgress?: (event:Record<string,Json>)=>void): Promise<Record<string, Json>> {
    signal.throwIfAborted()
    const frozen = this.frozen(target)
    if (target.host_id) {
      const hosts = executionHosts(this.ctx)
      if (!hosts) throw new Error('独立主机服务已关闭，不会改投。')
      const mode = args.sandbox_permissions
      const shell = exec.name === 'host_command'
      if (shell && mode !== 'read-only' && mode !== 'workspace-write' && mode !== 'danger-full-access')
        throw new Error('独立主机命令权限不明确。')
      const value = await hosts.execute(exec.agent!,target,exec.name,args,
        shell && (mode === 'workspace-write' || mode === 'danger-full-access') ? mode :
          ['write','edit'].includes(exec.name) ? 'workspace-write' : 'read-only',signal)
      if (onProgress && typeof value.stdout === 'string') onProgress({phase:'output',channel:'stdout',text:value.stdout})
      if (onProgress && typeof value.stderr === 'string') onProgress({phase:'output',channel:'stderr',text:value.stderr})
      return value
    }
    const requestId = randomUUID()
    const encoded = Buffer.from(JSON.stringify(args), 'utf8')
    if (encoded.length > 16 * 1024 * 1024) throw new Error('本次工具参数超过 16 MiB 执行传输预算；本次未派发。')
    if (encoded.length > 32 * 1024) {
      if (!this.binding.transferFile || !this.binding.attachments) throw new Error('执行参数文件通道未就绪。')
      const file = await this.binding.attachments.saveFile({name: `parameters-${requestId}.json`, data: encoded})
      const paths = /^[A-Za-z]:|^\\\\/.test(target.path) ? win32 : posix
      const path = paths.join(target.temporary_path, `parameters-${requestId}.json`)
      await this.binding.transferFile({action: 'write', device_id: target.device_id, path,
        _execution_context: {workspace_id: target.workspace_id, scope_id: target.scope_id},
        attachment: {attachmentId: file.attachmentId, name: file.name, bytes: file.bytes}}, {...exec, signal}, this.frozen(target))
      signal.throwIfAborted()
      args = {_parameters_file: {path, sha256: createHash('sha256').update(encoded).digest('hex')}}
    }
    const payload = {
      protocol_version: BRIDGE_PROTOCOL_VERSION, request_id: requestId,
      voice_session_id: this.binding.voiceSessionId, dsh_session_id: this.binding.dshSessionId,
      epoch: this.binding.epoch, context_revision: this.binding.revision, activation_id: frozen.activationId,
      ...(this.binding.activationOrigin === 'schedule' && frozen.activationId === this.binding.activationId ? {run_origin: 'schedule'} : {}),
      device_id: target.device_id, workspace_id: target.workspace_id,
      workspace_scope_id: target.scope_id,
      connection_generation: target.connection_generation, executor_generation: target.executor_generation,
      tool: exec.name, arguments: args, allow_outside_write: allowOutside,
    }
    const cancel = () => { void bindingCallback(this.binding, '/api/internal/dsh-bridge/device.execution', {
      ...payload, request_id: randomUUID(), tool: 'cancel', arguments: {job_id: requestId},
    }).catch(() => undefined) }
    signal.throwIfAborted()
    this.contexts.validate(target)
    signal.addEventListener('abort', cancel, {once: true})
    // 取消发送到执行器，但原请求等待真实终态；请求已提交不等于进程已停止。
    let result: Record<string, Json>
    const progress = (event: Record<string, Json>) => {
      if(onProgress) {onProgress(event);return}
      this.binding.toolJobs?.progress(exec, event)
    }
    try { result = await (this.binding.callbacks ? this.binding.callbacks.stream('/api/internal/dsh-bridge/device.execution', payload, progress)
      : streamCallback('/api/internal/dsh-bridge/device.execution', payload, progress)) }
    catch (error) {
      if (error instanceof CallbackError && error.status >= 400 && error.status < 500) throw error
      throw new DeviceActionError('OUTCOME_UNKNOWN',
        `设备执行回执未确认；请用 device_task_query（原任务查询）核查 device_id（设备编号）=${target.device_id}、task_id（原任务编号）=${requestId}；禁止重新派发。原因：${error instanceof Error ? error.message : String(error)}`,
        { device_id: target.device_id, task_id: requestId })
    }
    finally { signal.removeEventListener('abort', cancel) }
    const task = record(result.task)
    if (!task.status && result.executed === false) throw new Error(JSON.stringify({ ...result, execution_device: target.device_id }))
    if (!task.status || task.status === 'unknown') throw new DeviceActionError('OUTCOME_UNKNOWN',
      `设备执行结果未确认；请用 device_task_query（原任务查询）核查 device_id（设备编号）=${target.device_id}、task_id（原任务编号）=${requestId}；禁止重新派发。`,
      { device_id: target.device_id, task_id: requestId })
    if (task.status !== 'succeeded') throw new Error(JSON.stringify({ ...result, execution_device: target.device_id }))
    if (record(task.result).code === 'EXECUTION_CONTEXT_CHANGED') {
      this.frozen(target)
      this.contexts.replaceWorkspace(target.device_id, record(task.result).workspace)
      throw this.contexts.confirmation(exec.agent!, executionId(this.binding)!)
    }
    return { execution_device: target.device_id, workspace_id: target.workspace_id, ...record(task.result) } as Record<string, Json>
  }
}

export function executionPath(target: ExecutionTarget, path: string): string {
  const paths = /^[A-Za-z]:|^\\\\/.test(target.path) ? win32 : posix
  return paths.resolve(target.cwd, path)
}

export function insideWorkspace(target: ExecutionTarget, path: string): boolean {
  const paths = /^[A-Za-z]:|^\\\\/.test(target.path) ? win32 : posix
  const absolute = executionPath(target, path)
  const within = (root: string) => {
    const relative = paths.relative(root, absolute)
    return relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative)
  }
  return within(target.path) || (!target.host_id && target.directories?.some(dir => within(dir.path)) === true)
}
