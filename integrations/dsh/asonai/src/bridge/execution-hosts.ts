/** 只有经过受管桌面认证的管理通道能变更此目录。模型只能看已验证的工作区。 */
import { randomUUID, createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, win32 } from 'node:path'
import { z } from 'zod'
import { ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import type { Context } from '../shared/services.js'
import { HOST_PRINCIPAL_PREFIX, type ExecutionDevice, type ExecutionTarget } from '../shared/execution.js'
import type { Json } from '../shared/protocol.js'
import { connectProvider, createIdentity, inspectHost, ManagementError, registration, type Inspection, type Registration } from './execution-host-ssh.js'
import { hostOperation, type HostCall } from './execution-host-worker.js'

const managers = new WeakMap<Context, ExecutionHosts>()
const persisted = z.strictObject({
  host_id:z.uuid(), // 稳定主机编号
  credential_ref:z.uuid(), // 只引用本主机目录下的专属凭据
  public_key:z.string().regex(/^ssh-ed25519 [a-zA-Z0-9+/=]+ Asonai$/), // 仅供用户配置的公钥
  connection_generation:z.number().int().nonnegative(), // 持久化的连接代次
  config:registration,
})
type Saved = z.infer<typeof persisted>
type Mode = 'read-only' | 'workspace-write' | 'danger-full-access'
export interface HostConnection {
  workspaces: {path:string; identity:string; writable:boolean}[]
  capabilities:string[]
  run: (call:HostCall, mode: Mode, signal:AbortSignal) => Promise<Record<string,Json>>
  close: () => void
}
export interface HostProvider {
  identity:typeof createIdentity
  inspect:typeof inspectHost
  open:(directory:string, id:string, config:Registration, plan:Inspection, signal:AbortSignal, disconnected:()=>void) => Promise<HostConnection>
}
interface Entry {
  saved:Saved
  state:'registered'|'inspecting'|'inspected'|'preparing'|'ready'|'reprepare'
  detail:string
  inspection?:Inspection
  confirmation?:string
  connection?:HostConnection
  device?:ExecutionDevice
  pending?:AbortController
}
const command = z.discriminatedUnion('operation', [
  z.strictObject({operation:z.literal('list')}),
  z.strictObject({operation:z.literal('register'), config:registration}),
  z.strictObject({operation:z.literal('inspect'), host_id:z.uuid()}),
  z.strictObject({operation:z.literal('prepare'), host_id:z.uuid(), confirmation:z.uuid()}),
  z.strictObject({operation:z.literal('remove'), host_id:z.uuid()}),
])

export function officialHostProvider(ctx:Context):HostProvider {
  // 官方注册表私有作用域，普通控制台和官方通用主机工具无法借用本项目的登记或凭据。
  const registry = new ExecHostRegistry(ctx.isolate('execHosts'), {
    maxFrameBytes:1024 * 1024, maxMessageBytes:64 * 1024 * 1024, maxPending:64,
    cancelGraceMs:10_000, killGraceMs:2000, connectTimeoutMs:180_000,
  })
  const runner = registry.define(hostOperation, {result:z.record(z.string(), z.json())})
  return {
    identity:createIdentity, inspect:inspectHost,
    async open(directory, id, config, plan, signal, disconnected) {
      const handle = registry.handle(id)
      const close = connectProvider(ctx, registry, id, directory, config, plan, disconnected)
      const run = (input:HostCall, mode:Mode, abort:AbortSignal) => runner(handle, input,
        {signal:abort, awaitStop:true, sandbox:{mode, workspaceRoot:input.root}})
      try {
        const actual = await registry.capabilities(handle, {signal})
        const paths = plan.platform === 'win32' ? win32 : posix
        if (actual.platform !== plan.platform || paths.relative(actual.home, plan.home) !== '')
          throw new ManagementError('远端系统或用户主目录在确认后发生变化，请重新核对。')
        const capabilities = ['execution_v1','host_read']
        const workspaces:HostConnection['workspaces'] = []
        let search = true, shell = actual.platform === 'linux' && actual.sandbox.runners.includes('bwrap') && actual.sandbox.enforcement === 'full'
        for (const root of plan.directories) {
          const status = await run({operation:'probe', root, daemon:plan.daemon_path, fields:{}}, 'workspace-write', signal)
          if (typeof status.identity !== 'string') throw new ManagementError('无法确认远端工作区及运行组件的实际身份。')
          workspaces.push({path:root, identity:status.identity, writable:status.writable === true})
          search &&= status.search === true
          shell &&= status.command === true
        }
        if (workspaces.some(row => row.writable)) capabilities.push('host_write')
        if (search) capabilities.push('host_search')
        if (shell) capabilities.push('host_command','host_bwrap')
        // 只有确实没有受限执行器，且登记时已核对普通账户，才标注独立的执行方式。
        else if (plan.account && actual.sandbox.enforcement === 'none' && !actual.sandbox.runners.length)
          capabilities.push('host_checked_command')
        return {workspaces, capabilities, run, close}
      } catch (error) { close(); throw error }
    },
  }
}

async function localDirectory(path:string, create=false): Promise<void> {
  if (!isAbsolute(path)) throw new ManagementError('独立执行主机目录必须是项目管理的绝对路径。')
  if (create) await mkdir(path, {recursive:true, mode:0o700})
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path)
    throw new ManagementError('独立主机目录身份不符，已阻止读取。')
}

function workspaceId(id:string, path:string):string {
  return 'w-' + createHash('sha256').update(JSON.stringify([id,path])).digest('hex').slice(0,24)
}
function hostDevice(saved:Saved, connection:HostConnection):ExecutionDevice {
  const generation = saved.connection_generation
  const principal = HOST_PRINCIPAL_PREFIX + saved.host_id + ':' + generation
  return {host_id:saved.host_id, display_name:saved.config.display_name, device_id:principal, connected:true,
    connection_generation:generation, executor_generation:generation, capabilities:[...connection.capabilities],
    workspaces:connection.workspaces.map(({path,identity}, index) => ({
      path, temporary_path:path, default:index === 0, workspace_id:workspaceId(saved.host_id, path),
      scope_id:createHash('sha256').update(JSON.stringify([principal, path, identity])).digest('hex'),
    }))}
}

function publicInspection({account: _account, ...visible}:Inspection) {
  return visible
}

export class ExecutionHosts {
  private readonly hosts = new Map<string,Entry>()
  private readonly versions = new WeakMap<object,Map<string,string>>()
  private readonly shutdown = new AbortController()
  private initialized = false
  private tail = Promise.resolve()
  constructor(private readonly root:string, private readonly provider:HostProvider,
    private readonly disconnected: (principal: string) => void = () => {}) {}

  devices():readonly ExecutionDevice[] {
    return [...this.hosts.values()].flatMap(row => row.state === 'ready' && row.device ? [row.device] : [])
  }

  private async load():Promise<void> {
    if (this.initialized) return
    await localDirectory(this.root, true)
    const catalog = new Map<string,Entry>()
    for (const item of await readdir(this.root, {withFileTypes:true})) {
      if (!item.isDirectory() || !z.uuid().safeParse(item.name).success) continue
      const directory = join(this.root,item.name)
      await localDirectory(directory)
      const path = join(directory,'registration.json')
      const stat = await lstat(path).catch((error:NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!stat) continue
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024)
        throw new ManagementError('独立主机登记记录异常，已阻止读取。')
      const parsed = persisted.parse(JSON.parse(await readFile(path,'utf8')))
      if (parsed.host_id !== item.name || parsed.credential_ref !== item.name) throw new ManagementError('主机与凭据归属不符。')
      catalog.set(item.name,{saved:parsed, state:parsed.connection_generation ? 'reprepare' : 'registered',
        detail:parsed.connection_generation ? '宿主已重启，请在此重新核对并准备连接。' : '请为远端登录用户登记下方项目公钥。'})
    }
    for (const [id, row] of catalog) this.hosts.set(id, row)
    this.initialized = true
  }

  private async save(row:Entry):Promise<void> {
    const directory = join(this.root,row.saved.host_id)
    await localDirectory(directory)
    const temp = join(directory,'registration-' + randomUUID() + '.tmp')
    await writeFile(temp,JSON.stringify(persisted.parse(row.saved)), {mode:0o600,flag:'wx'})
    await rename(temp,join(directory,'registration.json'))
  }

  private invalidate(row:Entry, message:string):void {
    const connection = row.connection
    const principal = row.device?.device_id
    delete row.device
    delete row.connection
    delete row.confirmation
    row.state = 'reprepare'
    row.detail = message
    row.pending?.abort()
    delete row.pending
    if (principal) this.disconnected(principal)
    connection?.close()
  }

  private start(row:Entry, prepare:boolean):void {
    if (row.pending || row.state === 'ready') throw new ManagementError('此主机已就绪或正在处理中，请先刷新。')
    const id = row.saved.host_id, directory = join(this.root,id)
    const previous = row.inspection
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal, AbortSignal.timeout(prepare ? 225_000 : 50_000)])
    row.pending = controller
    delete row.confirmation
    delete row.inspection
    row.state = prepare ? 'preparing' : 'inspecting'
    row.detail = prepare ? '正在核验、安装并验证实际执行能力。' : '正在核对主机、账号与工作区；本步不会部署软件。'
    const same = () => this.hosts.get(id) === row && row.pending === controller
    void (async () => {
      await localDirectory(directory)
      const plan = await this.provider.inspect(directory,id,row.saved.config,signal)
      signal.throwIfAborted()
      if (!same()) return
      row.inspection = plan
      if (!prepare) {
        row.confirmation = randomUUID()
        row.state = 'inspected'
        row.detail = '检查通过。请核对安装位置、组件版本及工作区，确认后才会准备。'
        return
      }
      if (!previous || JSON.stringify(previous) !== JSON.stringify(plan))
        throw new ManagementError('检查后登录身份、运行资源或工作区发生变化。请重新检查并确认。')
      ++row.saved.connection_generation
      await this.save(row)
      signal.throwIfAborted()
      const generation = row.saved.connection_generation
      const connection = await this.provider.open(directory,id,row.saved.config,plan,signal,() => {
        if (this.hosts.get(id) === row && row.saved.connection_generation === generation)
          this.invalidate(row, '独立主机连接已断开。原任务不会改投或重试，请重新核对并准备。')
      })
      if (!same() || signal.aborted) { connection.close(); signal.throwIfAborted(); return }
      row.connection = connection
      row.device = hostDevice(row.saved,connection)
      row.state = 'ready'
      row.detail = '已按本次连接实测能力，语音任务可明确选择此目标。'
    })().catch((error:unknown) => {
      if (same()) this.invalidate(row, error instanceof ManagementError ? error.message :
        prepare ? '远端准备未通过。请核对组件版本、运行资源及工作区后重新检查。' :
          '无法核验登录。请检查安全连接工具、项目公钥、主机指纹与工作区。')
    }).finally(() => { if (same()) delete row.pending })
  }

  private async update(raw:unknown):Promise<Record<string,Json>> {
    this.shutdown.signal.throwIfAborted()
    const parsed = command.safeParse(raw)
    if (!parsed.success) throw new ManagementError('操作无效。请核对账号、端口、指纹与每个工作区的绝对路径。')
    await this.load()
    const input = parsed.data
    if (input.operation === 'register') {
      if (this.hosts.size >= 64) throw new ManagementError('登记主机数量已达到上限。')
      const id = randomUUID(), directory = join(this.root,id)
      await mkdir(directory,{mode:0o700})
      await localDirectory(directory)
      const key = await this.provider.identity(directory,input.config,this.shutdown.signal)
      const row:Entry = {saved:{host_id:id, credential_ref:id, public_key:key, connection_generation:0, config:input.config},
        state:'registered', detail:'请在远端为登录用户授权下方项目公钥，再检查主机。'}
      await this.save(row)
      this.hosts.set(id,row)
    } else if (input.operation !== 'list') {
      const row = this.hosts.get(input.host_id)
      if (!row) throw new ManagementError('此主机登记已失效。')
      if (input.operation === 'remove') {
        if (row.pending) throw new ManagementError('正在检查或准备，请待其结束再移除。')
        this.invalidate(row,'此主机已移除。')
        const directory = join(this.root,input.host_id)
        await localDirectory(directory)
        await unlink(join(directory,'registration.json'))
        this.hosts.delete(input.host_id)
        for (const file of ['identity','identity.pub','known_hosts','config']) {
          await unlink(join(directory,file)).catch((error:NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw new ManagementError('登记已移除，但部分本机凭据未能清除，请检查目录权限。')
          })
        }
        await rmdir(directory).catch(() => undefined) // 未确认的其他文件保留原位。
      } else {
        if (input.operation === 'prepare' && (row.state !== 'inspected' || row.confirmation !== input.confirmation))
          throw new ManagementError('准备确认已过期。请先重新检查目标主机。')
        this.start(row,input.operation === 'prepare')
      }
    }
    return {hosts:[...this.hosts.values()].map(row => ({
      ...row.saved.config, host_id:row.saved.host_id, credential_ref:row.saved.credential_ref, public_key:row.saved.public_key,
      connection_generation:row.saved.connection_generation, capabilities:row.device?.capabilities ?? [],
      preparation_state:row.state, detail:row.detail, confirmation:row.confirmation ?? null,
      inspection:row.inspection ? publicInspection(row.inspection) : null,
      workspaces:row.saved.config.workspaces.map((path,index)=>({
        workspace_id:workspaceId(row.saved.host_id,row.inspection?.directories[index] ?? path),path,default:index === 0,
      })),
    }))}
  }

  async manage(raw:unknown):Promise<Record<string,Json>> {
    const task = this.tail.then(() => this.update(raw))
    this.tail = task.then(() => undefined, () => undefined)
    return task
  }

  async execute(actor:object, target:ExecutionTarget, operation:string, fields:Record<string,Json>,
    mode:Mode, signal:AbortSignal):Promise<Record<string,Json>> {
    signal.throwIfAborted()
    const row = this.hosts.get(target.host_id ?? '')
    const connection = row?.connection
    const workspace = connection?.workspaces.find(item => item.path === target.path)
    if (!row || row.state !== 'ready' || !row.inspection || !connection || !workspace ||
        row.device?.device_id !== target.device_id || row.device.connection_generation !== target.connection_generation ||
        !row.device.workspaces.some(item => item.workspace_id === target.workspace_id && item.scope_id === target.scope_id && item.path === target.path))
      throw new ManagementError('主机、工作区或连接代次已过期，不会改投其他设备。')
    const checked = operation === 'host_command' && connection.capabilities.includes('host_checked_command')
    if (checked && (!row.inspection.account || connection.capabilities.includes('host_command') ||
        mode !== 'danger-full-access' || fields.sandbox_permissions !== mode))
      throw new ManagementError('该主机未提供进程隔离，请开启「完全权限」后重试。')
    const write = ['write','edit','save_bytes'].includes(operation)
    const capability = write ? 'host_write' : ['glob','grep'].includes(operation) ? 'host_search' :
      checked ? 'host_checked_command' : operation === 'host_command' ? 'host_command' : ['read','read_bytes'].includes(operation) ? 'host_read' : ''
    if (!connection.capabilities.includes(capability) || write && (!workspace.writable || mode === 'read-only'))
      throw new ManagementError('目标主机不支持本次操作或缺少写入许可。')
    const versionKey = JSON.stringify([target.device_id,target.scope_id,fields.file_path])
    const versions = this.versions.get(actor) ?? new Map<string,string>()
    this.versions.set(actor,versions)
    const version = versions.get(versionKey)
    const args:HostCall = {root:workspace.path, identity:workspace.identity, daemon:row.inspection.daemon_path,
      operation, fields, ...(checked ? {account:row.inspection.account!} : {}), ...(version && write ? {version} : {})}
    try {
      const response = await connection.run(args,write ? 'workspace-write' : operation === 'host_command' ? mode : 'read-only',signal)
      if (row.connection !== connection || row.device?.device_id !== target.device_id)
        throw new ManagementError('原连接已失效，迟到回执不能用于当前任务。已派发操作可能已生效，请核对原目标，禁止重放。')
      if (response.accountRejected === true) {
        this.invalidate(row,'当前执行身份与登记的普通用户不符，请重新核对主机。')
        throw new ManagementError('未能确认普通用户身份，命令未派发，请重新核对主机。')
      }
      if (response.stale === true) {
        if (row.connection === connection) this.invalidate(row,'工作区或运行组件已变化，请重新检查并准备。')
        throw new ManagementError('工作区或组件身份已改变，操作未执行。')
      }
      if (typeof response.version === 'string' && ['read','write','edit'].includes(operation)) {
        versions.set(versionKey,response.version)
        if (versions.size > 1024) versions.delete(versions.keys().next().value!)
      }
      return {...response,execution_device:target.device_id,host_id:row.saved.host_id,workspace_id:target.workspace_id}
    } catch (error) {
      if (error instanceof ManagementError) throw error
      const code = (error as {code?:string}).code
      if (['EXEC_HOST_OUTCOME_UNKNOWN','EXEC_HOST_UNREACHABLE','EXEC_HOST_DISPOSED','EXEC_HOST_PROTOCOL_UNSUPPORTED'].includes(code ?? '')) {
        if (row.connection === connection) this.invalidate(row,'连接或远端组件不可用，请重新核对并准备。')
      }
      if (code === 'EXEC_HOST_RUN_STOPPED') throw new ManagementError('远端已停止本次操作，已完成的影响仍保留。')
      if (code === 'EXEC_HOST_UNREACHABLE' || code === 'SANDBOX_UNAVAILABLE')
        throw new ManagementError('独立主机或受限运行环境不可用，未派发，不会自动重试。')
      if (write || operation === 'host_command')
        throw new ManagementError('远端执行结果未获确认，请核对目标实际状态，禁止重放副作用。')
      throw new ManagementError('独立主机读取失败，请核对实际工作区、文件身份与已验证能力。')
    }
  }
  close():void {
    this.shutdown.abort()
    for (const row of this.hosts.values()) this.invalidate(row,'宿主停止。')
    this.hosts.clear()
  }
}

export function installExecutionHosts(ctx:Context, disconnected: (principal: string) => void):void {
  const observationRoot = process.env.ASONAI_DSH_OBSERVATION_ROOT
  const root = process.env.ASONAI_DSH_EXECUTION_HOST_ROOT ??
    (observationRoot && join(dirname(observationRoot),'voice-execution-hosts'))
  if (!root || !isAbsolute(root)) return
  const service = new ExecutionHosts(root,officialHostProvider(ctx),disconnected)
  managers.set(ctx,service)
  ctx.effect(() => () => { managers.delete(ctx); service.close() }, 'voice-execution-hosts')
}
export function executionHosts(ctx:Context):ExecutionHosts | undefined { return managers.get(ctx) }
export async function manageExecutionHosts(ctx:Context, input:unknown):Promise<Record<string,Json>> {
  try {
    const service = executionHosts(ctx)
    if (!service) throw new ManagementError('未提供项目独立主机目录。')
    return await service.manage(input)
  } catch (error) {
    return {message:error instanceof ManagementError ? error.message : '独立执行主机管理失败，请检查项目凭据目录和本机安全连接组件。'}
  }
}
