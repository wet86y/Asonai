/** PowerShell runtime context（脚本引擎运行上下文）：首次声明，实际解释器变化后由宿主追加更新。 */
import { stat } from 'node:fs/promises'
import type { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import type { Context } from '../shared/services.js'
import { record } from '../shared/json-record.js'

export const POWERSHELL_CONTEXT = 'voice-terminal:powershell-runtime'
const RETRY_MS = 30_000 // RETRY_MS（失败后允许重试的最短间隔，毫秒）；不设置后台轮询。
const PROBE_TIMEOUT_MS = 5_000 // PROBE_TIMEOUT_MS（只读探测时限，毫秒）。
/** 由同一正式执行器启动子进程自报；不根据文件名、父终端或本机其他安装推断版本。 */
export const POWERSHELL_PROBE = "[pscustomobject]@{version=$PSVersionTable.PSVersion.ToString();edition=$PSVersionTable.PSEdition;executable=(Get-Process -Id $PID).Path;is_64_bit=[Environment]::Is64BitProcess} | ConvertTo-Json -Compress"

interface PowerShellExecutor extends ShellExecutor {
  readonly pwshPath: string // pwshPath（官方 PowerShell 执行器公开的实际程序选择）。
}
interface PowerShellInfo {
  version: string // version（进程自报的完整版本）。
  edition: 'Desktop' | 'Core' // edition（系统版或新版引擎）。
  executable: string // executable（实际进程程序路径）。
  is_64_bit: boolean // is_64_bit（是否为 64 位进程）。
}

function powershellExecutor(executor: ShellExecutor): executor is PowerShellExecutor {
  return 'pwshPath' in executor && typeof executor.pwshPath === 'string'
}

/** 每个执行器实例共用一次探测；没有变化时只读文件属性，不重复启动脚本进程。 */
export class PowerShellRuntime {
  private readonly lifetime = new AbortController()
  private pending: Promise<void> | undefined
  private signature: string | undefined
  private retryAt = 0
  private info: PowerShellInfo | undefined
  private closed = false

  constructor(private readonly executor: PowerShellExecutor) {}

  async refresh(): Promise<void> {
    if (this.closed) return
    try {
      const selected = this.executor.pwshPath
      const file = await stat(selected).catch(() => undefined)
      if (this.closed) return
      const signature = JSON.stringify([selected, file?.size, file?.mtimeMs, file?.ino, process.env.PATH])
      if (this.pending) {
        await this.pending
        return this.refresh()
      }
      // Store alias（商店程序别名）可能无法读取目标属性；仅在下一次请求且间隔已到时重新核实。
      if (signature === this.signature && (file && this.info || Date.now() < this.retryAt)) return
      this.signature = signature
      this.retryAt = Date.now() + RETRY_MS
      this.pending = this.probe()
      try { await this.pending } finally { this.pending = undefined }
    } catch {
      if (!this.closed) { this.info = undefined; this.retryAt = Date.now() + RETRY_MS }
    }
  }

  private async probe(): Promise<void> {
    try {
      const execution = await this.executor.execute(this.executor.resolve({
        command: POWERSHELL_PROBE, timeoutMs: PROBE_TIMEOUT_MS, onExpiry: 'kill', stdoutMaxBytes: 8192,
        signal: this.lifetime.signal,
      }))
      const result = await execution.result()
      if (this.closed) return
      if (result.exitCode !== 0 || result.timedOut || result.aborted || result.stdout.truncated) throw new Error('版本探测未完成。')
      const value = record(JSON.parse(result.stdout.text.replace(/^\uFEFF/u, '').trim()))
      if (typeof value.version !== 'string' || !/^\d+\.\d+(?:\.\d+){0,2}(?:[-+][A-Za-z0-9.-]+)?$/u.test(value.version)
          || value.edition !== 'Desktop' && value.edition !== 'Core'
          || typeof value.executable !== 'string' || !value.executable || value.executable.length > 2048 || /[\r\n\0]/u.test(value.executable)
          || typeof value.is_64_bit !== 'boolean') throw new Error('版本探测回执无效。')
      this.info = {version: value.version, edition: value.edition, executable: value.executable, is_64_bit: value.is_64_bit}
    } catch {
      if (!this.closed) { this.info = undefined; this.retryAt = Date.now() + RETRY_MS }
    }
  }

  text(): string {
    const header = '【PowerShell（脚本引擎）实际运行环境】\n范围：server（服务端引用）的 DSH（代理宿主）通用命令工具。'
    const info = this.info
    return header + (info
      ? `\n实际版本：${info.version}；引擎：${info.edition === 'Desktop' ? 'Desktop（Windows 系统版）' : 'Core（新版）'}；进程位数：${info.is_64_bit ? '64' : '32'} 位。\n实际程序路径：${info.executable}`
      : '\n当前版本尚未核实：只读探测未完成或未通过，不得把 pwsh（命令执行工具）名称当作 PowerShell 7 的证明。')
      + '\n按这里声明的实际版本选择语法及模块；Windows PowerShell 5.1（系统脚本引擎）不支持所有 PowerShell 7（新版脚本引擎）语法。'
      + '\n远端客户端的普通命令和桌面辅助进程独立选择解释器，此信息不能用于推断它们的版本；需要版本专属能力时，在实际执行设备上先只读查询 $PSVersionTable（引擎版本表）。'
  }

  async close(): Promise<void> {
    this.closed = true
    this.lifetime.abort()
    await this.pending
  }
}

/** 沿用宿主的持久运行上下文：会话首次声明、变化后追加、恢复时比较，不自行重写历史。 */
export function installPowerShellRuntimeContext(ctx: Context): void {
  ctx.inject(['shell', 'systemPrompt'], scoped => {
    const executor = scoped.shell
    if (!powershellExecutor(executor)) return
    const runtime = new PowerShellRuntime(executor)
    const visible = (context: AssembleContext) => !!context.agent
      && !!(context.toolStep ? context.toolStep.declarations.some(tool => tool.name === 'pwsh') : context.agent.ctx.tools.get('pwsh', context.agent))
    scoped.systemPrompt.context({ name: POWERSHELL_CONTEXT, order: 130, required: true, interpolate: false,
      text: context => visible(context) ? runtime.text() : '' })
    scoped.on('system-prompt/assemble', async (_assembly, context, next) => {
      if (!visible(context)) return next()
      context.signal?.throwIfAborted()
      await runtime.refresh()
      context.signal?.throwIfAborted()
      const result = await next()
      return { ...result, contexts: result.contexts.map(entry => entry.name === POWERSHELL_CONTEXT
        ? { ...entry, text: runtime.text() } : entry) }
    })
    scoped.effect(() => () => runtime.close())
    void runtime.refresh()
  })
}
