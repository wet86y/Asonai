import { AsyncLocalStorage } from 'node:async_hooks'
import { record } from '../shared/json-record.js'
import { pendingReceipt } from '../shared/batch-continuation.js'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type { Context } from '../shared/services.js'

/** 同一资源保持写入次序，后台命令持有通道直到真实结算。 */
export class ExecutionLanes {
  constructor(private readonly ctx:Context) {}
  private readonly executionLanes = new Map<string, Promise<void>>()
  private readonly lane = new AsyncLocalStorage<{ key: string; dependants: Promise<unknown>[] }>()
  holdCommand(agent: NonNullable<ToolRunContext['agent']>, value: unknown): void {
    const lane = this.lane.getStore()
    const data = record(value)
    if (!lane || typeof data.jobId !== 'string' || !pendingReceipt(data)) return
    const id = data.jobId as JobId
    const registry = this.ctx.jobs
    if (!registry.list(agent.id).some(job => job.owner === agent.id && job.id === id && ['running', 'stopping'].includes(job.status))) return
    const finished = Promise.withResolvers<void>()
    const off = registry.events.subscribe({ owners: 'all' }, event => {
      if ((event.type === 'settled' || event.type === 'removed') && event.job.id === id) { off(); finished.resolve() }
    })
    lane.dependants.push(finished.promise)
  }

  async executeInOrder<T>(key: string | undefined, execute: (queued: boolean) => Promise<T>): Promise<T> {
    if (!key) return execute(false)
    const previous = this.executionLanes.get(key)
    const dependants: Promise<unknown>[] = []
    const current = Promise.resolve(previous).then(() => this.lane.run({ key, dependants }, () => execute(Boolean(previous))))
    const release = async () => {
      // 等待每一轮新增的实际执行，直至没有剩余依赖。
      while (dependants.length) await Promise.allSettled(dependants.splice(0))
    }
    const tail = current.then(release, release)
    this.executionLanes.set(key, tail)
    void tail.then(() => { if (this.executionLanes.get(key) === tail) this.executionLanes.delete(key) })
    return current
  }
}
