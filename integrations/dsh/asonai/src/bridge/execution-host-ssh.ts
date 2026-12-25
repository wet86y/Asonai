/** 仅管理端使用的单主机 SSH（安全远程连接）。不读取个人连接、凭据代理或全局信任文件。 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Context } from '../shared/services.js'
import { BOOTSTRAP_RELEASES } from '@deepseek-ai/dsh-exec-host/bootstrap-releases'
import type { ExecHostRegistry, ExecHostInfo, ExecHostTransport } from '@deepseek-ai/dsh-exec-host'
import { apply as applySsh, Config } from '@deepseek-ai/dsh-exec-host-ssh'

const run = promisify(execFile)
const [node, search] = BOOTSTRAP_RELEASES
const safePath = z.string().trim().min(2).max(1024).refine(value => {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  const windows = /^[A-Za-z]:[\\/]/.test(value)
  const paths = windows ? win32 : posix
  return (windows || value.startsWith('/')) && !value.startsWith('//') &&
    !value.split(/[\\/]/).some(part => part === '.' || part === '..') &&
    paths.parse(value).root !== value && (!windows || !/[:*?"<>|]/.test(value.slice(2)))
})
export const registration = z.strictObject({
  display_name: z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/), // 主机显示名
  address: z.string().max(253).refine(value => isIP(value) !== 0 ||
    value.split('.').every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))), // 连接地址
  port: z.number().int().min(1).max(65535), // 服务端口
  username: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/), // 登录账号
  host_key_sha256: z.string().regex(/^SHA256:[a-zA-Z0-9+/]{43}$/), // 已核对的主机公钥指纹
  workspaces: z.array(safePath).min(1).max(16).refine(paths => new Set(paths).size === paths.length), // 绝对工作区路径
})
export type Registration = z.infer<typeof registration>
export interface HostAccount {
  id: string // 已核对的普通用户标识，绝不取自模型参数
  shell: string // 受信系统命令解释器
}

export interface Inspection {
  account?: HostAccount // 仅供无进程隔离模式复核普通用户
  platform: 'linux' | 'darwin' | 'win32' // 远端操作系统
  arch: string // 处理器架构
  home: string // 登录用户目录
  daemon_path: string // 守护程序目标位置
  resources: string[] // 已发现的运行资源
  components: string[] // 用户确认前的版本及来源
  directories: string[] // 逐个核验的目录
}
export class ManagementError extends Error {}

export function pinnedLine(host: Registration, lines: string): string {
  for (const line of lines.trim().split(/\r?\n/)) {
    const [, type, key] = line.trim().split(/\s+/)
    if (!type || !key || !/^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)$/.test(type) ||
        !/^[a-zA-Z0-9+/]+={0,2}$/.test(key)) continue
    const fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')
    if (host.host_key_sha256 !== fingerprint) continue
    const address = host.port === 22 ? host.address.toLowerCase() : '[' + host.address.toLowerCase() + ']:' + host.port
    return address + ' ' + type + ' ' + key + '\n'
  }
  throw new ManagementError('远端公钥指纹不匹配或未返回可验证的公钥。请在主机上核对，不会自动更换信任记录。')
}

function projectPath(path: string): string {
  if (/["\r\n%$]/.test(path)) throw new ManagementError('项目凭据目录含远程连接配置不支持的字符。')
  return '"' + path.replaceAll('\\', '/') + '"'
}
export function clientConfig(host: Registration, directory: string): string {
  return [
    'Host registered-host', 'HostName ' + host.address, 'Port ' + host.port, 'User ' + host.username,
    'IdentityFile ' + projectPath(join(directory, 'identity')), 'IdentityAgent none', 'IdentitiesOnly yes',
    'BatchMode yes', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'StrictHostKeyChecking yes',
    'UserKnownHostsFile ' + projectPath(join(directory, 'known_hosts')), 'GlobalKnownHostsFile none',
    'UpdateHostKeys no', 'ClearAllForwardings yes', 'ForwardAgent no', 'ProxyCommand none',
    'PermitLocalCommand no', 'CheckHostIP no', 'ConnectTimeout 12', 'ServerAliveInterval 15', 'ServerAliveCountMax 2',
  ].join('\n') + '\n'
}

async function regular(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && await realpath(path) === path
  } catch { return false }
}

export async function createIdentity(directory: string, host: Registration, signal: AbortSignal): Promise<string> {
  const key = join(directory, 'identity')
  await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'Asonai', '-q', '-f', key],
    { cwd: directory, signal, timeout: 15_000, windowsHide: true })
  if (!await regular(key)) throw new ManagementError('创建独立主机凭据失败。')
  await writeFile(join(directory, 'config'), clientConfig(host, directory), {mode: 0o600, flag: 'wx'})
  return (await readFile(key + '.pub', 'utf8')).trim()
}

const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"
function windowsProbe(paths: string[]): string {
  const values = paths.map(path => "'" + path.replaceAll("'", "''") + "'").join(',')
  const script = [
    "$ErrorActionPreference='Stop'", '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    "Write-Output 'win32'", 'Write-Output $env:PROCESSOR_ARCHITECTURE', 'Write-Output $env:USERNAME', 'Write-Output $env:USERPROFILE',
    "if(Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.cache/dsh/daemon/node')){Write-Output 'node'}else{Write-Output '-'}",
    "Write-Output '-'", "Write-Output '-'",
    '$who=[Security.Principal.WindowsIdentity]::GetCurrent()',
    'if ((New-Object Security.Principal.WindowsPrincipal($who)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){Write-Output "-"}else{Write-Output $who.User.Value}',
    "Write-Output ([Environment]::SystemDirectory)",
    'foreach($path in @(' + values + ')) { $item=Get-Item -LiteralPath $path -Force; if (!$item.PSIsContainer -or ($item.Attributes -band 1024)) {exit 12}; Write-Output $item.FullName }',
  ].join('; ')
  return 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64')
}
function posixProbe(paths: string[]): string {
  return [
    'set -eu', 'uname -s', 'uname -m', 'id -un', 'printf "%s\\n" "$HOME"',
    'if test -d "$HOME/.cache/dsh/daemon/node"; then echo node; else echo -; fi',
    'command -v bwrap || echo -', 'command -v rg || echo -',
    '/usr/bin/id -u || echo -', 'if test -x /bin/sh; then echo /bin/sh; else echo -; fi',
    ...paths.map(path => '(cd -P ' + quote(path) + ' && pwd -P)'),
  ].join('; ')
}

export async function inspectHost(directory: string, id: string, host: Registration, signal: AbortSignal): Promise<Inspection> {
  const config = join(directory, 'config'), trust = join(directory, 'known_hosts')
  if (!await regular(config) || !await regular(join(directory, 'identity')) ||
      await readFile(config, 'utf8') !== clientConfig(host, directory))
    throw new ManagementError('项目连接配置或凭据与登记不一致，请移除后重新登记。')
  const options = { cwd: directory, signal, timeout: 25_000, maxBuffer: 128 * 1024, windowsHide: true }
  const scan = await run('ssh-keyscan', ['-T', '8', '-p', String(host.port), host.address], options)
  const pinned = pinnedLine(host, scan.stdout)
  if (!await regular(trust)) await writeFile(trust, pinned, {mode: 0o600, flag: 'wx'})
  if (await readFile(trust, 'utf8') !== pinned) throw new ManagementError('项目主机信任记录不匹配，已阻止连接。')
  const windows = /^[A-Za-z]:/.test(host.workspaces[0]!)
  if (host.workspaces.some(path => /^[A-Za-z]:/.test(path) !== windows))
    throw new ManagementError('工作区路径不能混用不同操作系统的格式。')
  const command = windows ? windowsProbe(host.workspaces) : posixProbe(host.workspaces)
  const { stdout } = await run('ssh', ['-F', config, '-T', '--', 'registered-host', command], options)
  const [os, arch, username, home, runtime, sandbox, rg, principal, system, ...directories] = stdout.trim().split(/\r?\n/)
  const platform = os === 'Linux' ? 'linux' : os === 'Darwin' ? 'darwin' : os === 'win32' ? 'win32' : undefined
  const paths = windows ? win32 : posix
  if (!platform || windows !== (platform === 'win32') || !home || !paths.isAbsolute(home) || !arch ||
      !/^[a-zA-Z0-9_-]{1,48}$/.test(arch) || !username || (windows ? username.toLowerCase() !== host.username.toLowerCase() : username !== host.username))
    throw new ManagementError('远端登录身份、操作系统或处理器架构未通过核对。')
  const daemonPath = paths.join(home, '.cache', 'dsh', 'daemon', 'asonai-' + id + '.js')
  if (directories.length !== host.workspaces.length || directories.some((path, index) => {
    const expected = host.workspaces[index]!
    return paths.relative(expected, path) !== '' || !paths.isAbsolute(path) || paths.parse(path).root === path
  })) throw new ManagementError('工作区不存在、不可读或实际目录不匹配。请登记实际绝对目录，勿使用链接。')
  const resources = [runtime === 'node' ? '存在受管运行环境缓存' : '未发现受管运行环境缓存',
    sandbox && sandbox !== '-' ? '发现进程隔离程序，准备后实测' : '未发现受限命令执行器',
    rg && rg !== '-' ? '发现系统搜索工具，仍核对官方版本' : '未发现系统搜索工具']
  const account = ordinaryAccount(platform, principal, system)
  resources.push(account ? '已核对普通用户。无进程沙箱时仅允许明确申请并获准的无隔离命令，命令可访问账号权限内的其他位置。'
    : '未确认普通用户，不提供无隔离命令。')
  const components = [
    'DSH（代理宿主）0.4.0-alpha.1 守护程序 · ' + daemonPath,
    'Node.js（脚本运行环境）' + node.version + ' · ' + paths.join(home, '.cache', 'dsh', 'daemon', 'node'),
    ...(windows ? ['此平台不安装远端搜索工具'] :
      ['ripgrep（文件搜索）' + search.version + ' · ' + paths.join(paths.dirname(daemonPath), 'rg-' + search.version + '-*')]),
    '缺少组件时由官方安装程序按锁定摘要下载并校验，来源为官方脚本运行环境镜像与软件包仓库。',
  ]
  return {platform, arch, home, daemon_path:daemonPath, directories, components, resources, ...(account ? {account} : {})}
}

/** 核对登录令牌。系统账户、管理员令牌、缺失或异常信息不能取得普通命令能力。 */
export function ordinaryAccount(platform: Inspection['platform'], id?:string, system?:string): HostAccount | undefined {
  if (!id || !system) return
  if (platform === 'win32') {
    if (!/^S-1-(?:5-21-(?:\d+-){3}\d+|12-1-(?:\d+-){3}\d+)$/.test(id) ||
        !/^[a-z]:\\Windows\\System32$/i.test(system)) return
    return {id, shell:win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')}
  }
  if ((platform === 'linux' || platform === 'darwin') && /^[1-9]\d{0,9}$/.test(id) && system === '/bin/sh')
    return {id,shell:system}
}

/** 只对官方提供方的登记接口做一次适配。连接仅可由显式准备消费一次，禁止执行器在断线后重新安装。 */
export function singleUseTransport(transport: ExecHostTransport, disconnected: () => void): ExecHostTransport {
  let consumed = false
  return {
    async open(options) {
      if (consumed) throw new ManagementError('独立主机连接已失效。请在设备页重新核对并准备。')
      consumed = true
      const channel = await transport.open({ ...options, confirm: async () => false })
      void channel.ended.then(disconnected, disconnected)
      return channel
    },
    // 复制同样经受管的文件操作完成，禁止创建第二条隐式部署连接。
  }
}

export function connectProvider(ctx: Context, registry: ExecHostRegistry, id: string, directory: string,
  host: Registration, plan: Inspection, disconnected: () => void): () => void {
  let dispose: (() => void) | undefined
  // 保留官方上下文的子进程、日志及销毁钩子，仅截取这次登记的官方传输。
  const register = (info: ExecHostInfo, transport: ExecHostTransport) => {
    const close = registry.register(info, singleUseTransport(transport, disconnected))
    dispose = close
    return close
  }
  const isolated = new Proxy(registry, {
    get(target, key) { return key === 'register' ? register : Reflect.get(target, key, target) },
  })
  const provider = new Proxy(ctx, {
    get(target, key) { return key === 'execHosts' ? isolated : Reflect.get(target, key, target) },
  })
  applySsh(provider, Config({
    host:'registered-host', displayName:host.display_name, handle:id, configFile:join(directory, 'config'),
    knownHostsFile:join(directory, 'known_hosts'), hostKeys:[host.host_key_sha256], daemonPath:plan.daemon_path,
  }))
  if (!dispose) throw new ManagementError('官方执行主机提供方没有完成登记。')
  return dispose
}
