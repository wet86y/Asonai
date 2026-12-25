import { createProductApi, productApi } from './api'
import { devices } from './devices'
import type { ProductTtsOperation } from './types'

/** TtsOperationClient（语音任务接口）：继续使用正式启动、查询和取消入口。 */
type TtsOperationClient = Pick<typeof productApi, 'getTtsOperation' | 'cancelTtsOperation'>

export function isTtsOperationAborted(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** createTtsOperationScope（页面私有任务作用域）：接管迟到回执、定时等待与一次取消。 */
export function createTtsOperationScope(client?: TtsOperationClient) {
  let disposed = false
  const controllers = new Set<AbortController>()
  return {
    dispose() {
      disposed = true
      for (const controller of controllers) controller.abort()
    },
    async run(
      start: (assertActive: () => void, port: typeof productApi) => Promise<ProductTtsOperation>,
      intervalMs = 400,
      onUpdate?: (operation: ProductTtsOperation) => void, // onUpdate（在同一页面与目标仍有效时更新任务阶段）。
    ): Promise<ProductTtsOperation> {
      const controller = new AbortController()
      const target = devices.bind()
      const port = createProductApi(target)
      const ownedClient = client ?? port
      let operation: ProductTtsOperation | undefined
      let cancellationSent = false
      const current = () => devices.valid(target)
      const assertActive = () => {
        if (disposed || controller.signal.aborted || !current()) {
          throw new DOMException('语音任务所属页面或连接已结束。', 'AbortError')
        }
      }
      const cancel = () => {
        if (operation?.state !== 'running' || cancellationSent || !current()) return
        cancellationSent = true
        void ownedClient.cancelTtsOperation(operation.operation_id).catch(() => {})
      }
      controllers.add(controller)
      controller.signal.addEventListener('abort', cancel)
      try {
        assertActive()
        operation = await start(assertActive, port)
        assertActive() // 启动回执迟到时，finally（收尾）仍会取消刚取得编号的旧任务。
        onUpdate?.(operation)
        while (operation.state === 'running') {
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer)
              reject(new DOMException('语音任务等待已取消。', 'AbortError'))
            }
            const timer = setTimeout(() => {
              controller.signal.removeEventListener('abort', abort)
              resolve()
            }, intervalMs)
            controller.signal.addEventListener('abort', abort, { once: true })
          })
          assertActive()
          operation = await ownedClient.getTtsOperation(operation.operation_id)
          assertActive()
          onUpdate?.(operation)
        }
        return operation
      } catch (error) {
        assertActive()
        throw error
      } finally {
        if (disposed || controller.signal.aborted || !current()) cancel()
        controller.signal.removeEventListener('abort', cancel)
        controllers.delete(controller)
      }
    },
  }
}
