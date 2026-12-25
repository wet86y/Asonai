/** 由官方执行主机在目标端运行。函数源码单独传输，不引用宿主闭包或持久凭据。 */
import type { ExecHostContext } from '@deepseek-ai/dsh-exec-host'
import type { HostAccount } from './execution-host-ssh.js'
import type { Json } from '../shared/protocol.js'

export interface HostCall {
  operation: string // 操作名称
  root: string // 登记的绝对工作区
  daemon: string // 核验通过的守护程序
  account?: HostAccount // 本地审批的无隔离执行，仅由登记层注入
  identity?: string // 上次确认的实际目录与运行文件身份
  version?: string // 当前代理上一次读取的文件版本
  fields: Record<string, Json> // 通过正式工具校验的业务参数
}

export async function hostOperation(request: HostCall, env: ExecHostContext): Promise<Record<string, Json>> {
  const {root, fields, operation} = request
  const {fs, files, path, signal} = env
  signal.throwIfAborted()
  const identity = async () => {
    const directory = await fs.lstat(root, {bigint:true})
    if (!directory.isDirectory() || directory.isSymbolicLink() || path.relative(await fs.realpath(root), root) !== '')
      throw new Error('工作区身份不符')
    const stamps = [String(directory.dev), String(directory.ino)]
    for (const file of [request.daemon, ...(env.ripgrep ? [env.ripgrep] : [])]) {
      const info = await fs.lstat(file, {bigint:true})
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('执行文件身份不符')
      stamps.push(file, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs))
    }
    return JSON.stringify(stamps)
  }
  const stamp = await identity().catch(() => undefined)
  if (!stamp || (request.identity !== undefined && request.identity !== stamp)) return {stale:true, executed:false}
  if (operation === 'probe') {
    // 仅验证读取与固定命令。部署时不在用户工作区创建探针文件。
    const dir = await fs.opendir(root)
    try { await dir.read() } finally { await dir.close() }
    let command = false, search = false
    if (env.platform === 'linux' && env.sandbox.enforcement === 'full') {
      const result = await env.exec(['/bin/sh','-c',':'], {cwd:root}).catch(() => undefined)
      command = result?.exitCode === 0 && result.sandbox?.enforcement === 'full'
    }
    if (env.ripgrep && env.platform !== 'win32') {
      const result = await env.exec([env.ripgrep, '--no-config', '--version'], {cwd:root}).catch(() => undefined)
      search = result?.exitCode === 0 && result.stdout.startsWith('ripgrep ')
    }
    return {identity:stamp, command, search, writable:await env.sandbox.canWrite(root)}
  }
  if (request.identity === undefined) throw new Error('缺少工作区身份')
  const raw = String(operation === 'host_command' ? fields.workdir ?? '.' :
    operation === 'grep' || operation === 'glob' ? fields.path ?? '.' : fields.file_path ?? '')
  if (!raw || raw.includes('\0') || (env.platform === 'win32' &&
      (/^(?:\\\\|\/\/)/.test(raw) || /:/.test(raw.replace(/^[a-zA-Z]:/,'')) ||
        raw.split(/[\\/]/).some(part => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(part) || (part !== '.' && part !== '..' && /[ .]$/.test(part))))))
    throw new Error('路径格式无效')
  const absolute = path.resolve(root, raw), relative = path.relative(root, absolute)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('路径超出已登记资料目录')
  // 每一层都按真实目标复核，链接、挂载到其他卷的子目录与多重硬链接文件均拒绝。
  const entries = relative ? relative.split(path.sep) : []
  let current = root
  const volume = (await fs.stat(root, {bigint:true})).dev
  for (const part of entries) {
    current = path.join(current, part)
    try {
      const stats = await fs.lstat(current, {bigint:true})
      if (stats.dev !== volume || stats.isSymbolicLink() || !(stats.isDirectory() || (stats.isFile() && stats.nlink === 1n)) ||
          path.relative(current, await fs.realpath(current)) !== '') throw new Error('资料目录或文件身份不符')
    } catch (error) {
      if ((operation === 'write' || operation === 'save_bytes') &&
          current === absolute && (error as {code?:string}).code === 'ENOENT') break
      throw error
    }
  }
  if (await identity().catch(() => undefined) !== stamp) return {stale:true, executed:false}
  signal.throwIfAborted()
  if (operation === 'host_command') {
    const full = env.sandbox.mode === 'danger-full-access'
    const account = request.account
    if (!account && (env.platform !== 'linux' || (!full && env.sandbox.enforcement !== 'full')))
      throw new Error('受限命令执行器不可用，未派发')
    if (!(await fs.stat(absolute)).isDirectory()) throw new Error('命令目录无效')
    if (typeof fields.command !== 'string' || !fields.command.trim() ||
        fields.command.includes('\0')) throw new Error('命令正文无效')
    let argv = ['/bin/sh','-c',fields.command]
    if (account) {
      if (!full || fields.sandbox_permissions !== 'danger-full-access')
        throw new Error('受限命令执行器不可用，未派发')
      // 固定检查与用户命令分开。只在核对普通执行令牌后才允许启动用户的命令。
      const windows = env.platform === 'win32'
      if (windows ? !/^[a-z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i.test(account.shell) ||
          !/^S-1-(?:5-21-(?:\d+-){3}\d+|12-1-(?:\d+-){3}\d+)$/.test(account.id)
        : !['linux','darwin'].includes(env.platform) || account.shell !== '/bin/sh' || !/^[1-9]\d{0,9}$/.test(account.id))
        return {accountRejected:true,executed:false}
      const shellArgs = [account.shell,'-NoLogo','-NoProfile','-NonInteractive','-Command']
      const check = windows ? [...shellArgs,
        '$who=[Security.Principal.WindowsIdentity]::GetCurrent(); if ((New-Object Security.Principal.WindowsPrincipal($who)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){exit 1}; $who.User.Value']
        : ['/usr/bin/id','-u']
      const result = await env.exec(check, {cwd:env.cwd}).catch(() => undefined)
      signal.throwIfAborted()
      if (!result || result.exitCode !== 0 || result.stdout.trim() !== account.id || result.stdoutTruncated || result.stderr.trim())
        return {accountRejected:true,executed:false}
      if (await identity().catch(() => undefined) !== stamp || path.relative(await fs.realpath(absolute),absolute) !== '')
        return {stale:true,executed:false}
      if (windows) argv = [...shellArgs, '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);\n' + fields.command]
    }
    signal.throwIfAborted()
    const result = await env.exec(argv, {cwd:absolute})
    return {cwd:absolute, exitCode:result.exitCode, signal:result.signal, stdout:result.stdout, stderr:result.stderr,
      output:result.stdout + result.stderr, truncated:result.stdoutTruncated || result.stderrTruncated,
      sandbox_mode:env.sandbox.mode, sandbox_denied:result.sandbox?.denied ?? false,
      process_isolation:result.sandbox?.enforcement === 'full',
      execution_policy:account ? '服务端已校验授权和初始目录，普通账户执行，无进程隔离。' :
        full ? '本次按完全权限执行，无进程隔离。' : '受限进程执行。'}
  }
  if (operation === 'glob' || operation === 'grep') {
    if (!env.ripgrep || env.platform === 'win32' || !fields.pattern || typeof fields.pattern !== 'string' ||
        (typeof fields.include === 'string' && fields.include.startsWith('!'))) throw new Error('搜索能力或条件不可用')
    const args = ['--no-config','--no-follow','--no-ignore-parent','--no-ignore-global','--color=never','--glob=!.git',
      ...(operation === 'glob' ? ['--files', '--glob=' + fields.pattern]
        : ['--line-number', '--with-filename', '--regexp=' + fields.pattern,
          ...(fields.include ? ['--glob=' + String(fields.include)] : [])]), '--', absolute]
    const result = await env.exec([env.ripgrep, ...args], {cwd:root})
    if (result.exitCode !== 0 && result.exitCode !== 1 || result.sandbox?.denied)
      throw new Error('搜索未完成')
    const rows = result.stdout.trimEnd().split(/\r?\n/).filter(Boolean)
    return {path:absolute, matches:rows.slice(0, 500).map(row => row.slice(0, 4000)),
      truncated:result.stdoutTruncated || rows.length > 500 || rows.some(row => row.length > 4000)}
  }
  const target = await files.resolve(absolute, {cwd:root,signal})
  if (path.relative(String(target.targetKey), absolute) !== '') throw new Error('文件实际身份变化')
  if (operation === 'read' || operation === 'read_bytes') {
    const before = await files.stat(target, signal)
    if (!before || before.type !== 'file') throw new Error('只支持读取普通文件')
    if (operation === 'read_bytes') {
      const bytes = await files.readBytes(target, signal, Math.min(30 * 1024 * 1024, Number(fields.maximum)))
      if ((await files.stat(target, signal))?.version !== before.version) throw new Error('取回文件时版本发生变化')
      return {version:String(before.version), name:path.basename(absolute), data:Buffer.from(bytes).toString('base64')}
    }
    const offset = Number(fields.offset ?? 1), limit = Number(fields.limit ?? 2000)
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(limit) || offset <= 0 || limit <= 0 || limit > 2000)
      throw new Error('读取范围无效')
    const text = await files.readText(target, signal)
    if ((await files.stat(target, signal))?.version !== before.version) throw new Error('读取时文件身份变化')
    const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : []
    const selected = lines.slice(offset - 1, offset - 1 + limit)
    return {path:absolute, version:String(before.version), lines:selected.map(line => line.slice(0,4000)), offset,
      totalLines:lines.length, truncated:offset - 1 + selected.length < lines.length || selected.some(line => line.length > 4000)}
  }
  if (operation !== 'write' && operation !== 'edit' && operation !== 'save_bytes') throw new Error('不支持的主机动作')
  if (env.sandbox.mode !== 'workspace-write' || !await env.sandbox.canWrite(absolute)) throw new Error('缺少文件写入授权')
  if (operation === 'save_bytes') {
    const result = await files.writeBytes(target, Buffer.from(String(fields.data), 'base64'), {kind:'createIfAbsent'}, signal)
    return {path:absolute, operation:result.operation, version:String(result.version)}
  }
  const prior = request.version === undefined ? undefined : await files.stat(target, signal)
  if (request.version !== undefined && prior?.version !== request.version) throw new Error('文件自读取后已变化，请重新读取')
  if (operation === 'edit') {
    if (!prior || typeof fields.old_string !== 'string' || !fields.old_string ||
        typeof fields.new_string !== 'string' || fields.old_string === fields.new_string) throw new Error('请先读取原文件并指定有效替换内容')
    const outcome = await files.editText(target, {oldString:fields.old_string,newString:fields.new_string,
      replaceAll:fields.replace_all === true}, {version:prior.version}, signal)
    return {path:absolute, operation:'update', version:String(outcome.version)}
  }
  if (typeof fields.content !== 'string') throw new Error('文本内容无效')
  const outcome = await files.writeText(target, fields.content, prior ?
    {kind:'replaceIfVersion',version:prior.version} : {kind:'createIfAbsent'}, signal)
  return {path:absolute, operation:outcome.operation, version:String(outcome.version)}
}
