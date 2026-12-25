/** 本机图片崩溃回收：以进程编号和真实创建时刻识别所有者，不凭旧PID（进程编号）猜测。 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const marker = '.observation-owner.json'
interface Owner {
  version: 1 // version（所有权记录格式）。
  pid: number // pid（创建图片目录的进程编号）。
  startedAt: string // startedAt（操作系统进程创建标识，避免编号复用）。
  nonce: string // nonce（本存储实例的随机身份）。
}

export interface ObservationLeaseReceipt {
  voice_session_id: string // 语音会话编号。
  dsh_session_id: string // 宿主会话编号。
  epoch: number // 原绑定代次。
  lease_id: string // 服务端精确副本租约编号。
}

interface ReleaseJournal { owner: Owner; directory: string; receipt: ObservationLeaseReceipt }
const receiptName = (id:string) => `lease-${id}.json`
const validOwner = (value: Owner) => value?.version === 1 && Number.isSafeInteger(value.pid) && value.pid > 0 && value.pid <= 0x7fffffff
  && typeof value.startedAt === 'string' && /^\d+$/u.test(value.startedAt) && typeof value.nonce === 'string' && /^[a-f0-9]{32}$/u.test(value.nonce)
const validReceipt = (value: ObservationLeaseReceipt) => value && typeof value.voice_session_id === 'string' && value.voice_session_id.length > 0
  && typeof value.dsh_session_id === 'string' && value.dsh_session_id.length > 0 && Number.isSafeInteger(value.epoch)
  && typeof value.lease_id === 'string' && /^[a-f0-9]{32}$/u.test(value.lease_id)

async function births(ids: readonly number[]): Promise<Map<number, string | null>> {
  if (process.platform !== 'win32') {
    const result = new Map<number, string | null>()
    for (const id of ids) {
      try {
        const value = await readFile(`/proc/${id}/stat`, 'utf8')
        result.set(id, value.slice(value.lastIndexOf(')') + 2).split(' ')[19]!)
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') result.set(id, null); else throw error }
    }
    return result
  }
  const result = new Map<number, string | null>()
  for (let offset = 0; offset < ids.length; offset += 128) {
    const batch = ids.slice(offset, offset + 128)
    const script = `$ProgressPreference='SilentlyContinue';$births=@{};foreach($candidateId in @(${batch.join(',')})){`
      + `try{$processInfo=[Diagnostics.Process]::GetProcessById($candidateId);$births["$candidateId"]=$processInfo.StartTime.ToUniversalTime().Ticks.ToString()}`
      + `catch{if($_.Exception.InnerException -is [ArgumentException]){$births["$candidateId"]=$null}else{throw}}};$births|ConvertTo-Json -Compress`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const { stdout } = await execute(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 10000, maxBuffer: 65536 })
    const values = JSON.parse(stdout.replace(/^\uFEFF/u, '').trim()) as Record<string, unknown>
    for (const id of batch) {
      const value = values[String(id)]
      if (value !== null && (typeof value !== 'string' || !/^\d+$/u.test(value))) throw new Error('无法核实观察图片进程归属')
      result.set(id, value as string | null)
    }
  }
  return result
}

export class ObservationOwnership {
  private owner: Promise<Owner> | undefined
  private readonly recovered = new Map<string, ObservationLeaseReceipt>()
  private retry: ReturnType<typeof setTimeout> | undefined
  constructor(private readonly root: string, private readonly releaseRecovered?: (receipt:ObservationLeaseReceipt)=>Promise<void>) {}

  prepare(): Promise<Owner> { return this.owner ??= this.recover() }

  private async recover(): Promise<Owner> {
    const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
    // 先核对最近的已存在祖先，避免递归创建尚不存在的根目录时穿过父目录联接。
    let ancestor = resolve(this.root)
    while (true) {
      try {
        if ((await lstat(ancestor)).isSymbolicLink() || normalize(await realpath(ancestor)) !== normalize(ancestor)) {
          throw new Error('观察图片恢复根目录不能穿透链接')
        }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        const parent = dirname(ancestor)
        if (parent === ancestor) throw error
        ancestor = parent
      }
    }
    await mkdir(this.root, { recursive: true })
    if ((await lstat(this.root)).isSymbolicLink() || normalize(await realpath(this.root)) !== normalize(resolve(this.root))) {
      throw new Error('观察图片恢复根目录不能穿透链接')
    }
    const candidates: Array<{ directory: string; owner: Owner }> = []
    const journals: Array<{ path: string; entry: ReleaseJournal }> = []
    for (const name of await readdir(this.root)) {
      if (/^lease-[a-f0-9]{32}\.json$/u.test(name)) {
        const path = join(this.root,name)
        try {
          const info = await lstat(path)
          if (info.isSymbolicLink() || !info.isFile() || info.size > 4096) continue
          const entry = JSON.parse(await readFile(path,'utf8')) as ReleaseJournal
          if (entry && typeof entry==='object' && validOwner(entry.owner) && validReceipt(entry.receipt) && name === receiptName(entry.receipt.lease_id)
            && typeof entry.directory==='string' && /^cycle-[A-Za-z0-9_-]+$/u.test(entry.directory)) journals.push({path,entry})
        } catch { /* 无法核实的凭证保留，不影响新目录创建。 */ }
        continue
      }
      if (!/^cycle-[A-Za-z0-9_-]+$/u.test(name)) continue
      const directory = join(this.root, name)
      const info = await lstat(directory)
      if (info.isSymbolicLink() || !info.isDirectory()) continue
      const path = join(directory, marker)
      try {
        const record = await lstat(path)
        if (record.isSymbolicLink() || !record.isFile() || record.size > 2048) continue
        const value = JSON.parse(await readFile(path, 'utf8')) as Owner
        if (!validOwner(value)) continue
        candidates.push({ directory, owner: value })
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    }
    const processes = await births([...new Set([process.pid, ...candidates.map(row => row.owner.pid), ...journals.map(row=>row.entry.owner.pid)])])
    const own = processes.get(process.pid)
    if (!own) throw new Error('无法核实当前观察存储进程')
    for (const candidate of candidates) {
      if (processes.get(candidate.owner.pid) === candidate.owner.startedAt) continue
      const actual = await realpath(candidate.directory)
      const path = relative(this.root, actual)
      if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
        || (await lstat(candidate.directory)).isSymbolicLink()) throw new Error('观察崩溃目录路径越界')
      await rm(candidate.directory, { recursive: true })
    }
    for (const {path,entry} of journals) {
      if (processes.get(entry.owner.pid) === entry.owner.startedAt || !this.releaseRecovered) continue
      // 已知死亡的所有者及已确认不存在的独占目录，才可归还对应副本预算。
      try { await lstat(join(this.root,entry.directory)); continue }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue }
      this.recovered.set(path,entry.receipt)
    }
    if (this.recovered.size) void this.flushRecovered()
    return { version: 1, pid: process.pid, startedAt: own, nonce: randomUUID().replaceAll('-', '') }
  }

  async mark(directory: string): Promise<void> {
    const owner = await this.prepare()
    const path = relative(this.root, directory)
    if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) throw new Error('观察目录所有权记录越界')
    await writeFile(join(directory, marker), JSON.stringify(owner), { flag: 'wx' })
  }

  async recordLease(directory: string,receipt: ObservationLeaseReceipt): Promise<()=>Promise<void>> {
    const owner = await this.prepare(), name=basename(directory)
    if (!validReceipt(receipt) || !/^cycle-[A-Za-z0-9_-]+$/u.test(name) || resolve(this.root,name)!==resolve(directory))
      throw new Error('观察副本释放凭证无效')
    const path=join(this.root,receiptName(receipt.lease_id)), entry:ReleaseJournal={owner,directory:name,receipt}
    await writeFile(path,JSON.stringify(entry),{flag:'wx'})
    return async()=>{await unlink(path).catch(error=>{if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error})}
  }

  private async flushRecovered(): Promise<void> {
    await Promise.allSettled([...this.recovered].map(async ([path,receipt])=>{
      await this.releaseRecovered!(receipt)
      await unlink(path).catch(error=>{if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error})
      this.recovered.delete(path)
    }))
    if (this.recovered.size && this.retry===undefined) {
      this.retry=setTimeout(()=>{this.retry=undefined;void this.flushRecovered()},10000)
      this.retry.unref()
    }
  }
}
