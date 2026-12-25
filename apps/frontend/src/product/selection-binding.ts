import { shallowRef } from 'vue'

/** SelectionScope（框选绑定范围）：固定窗口代次、会话与图片尺寸。 */
export interface SelectionScope {
  pictures?: boolean // pictures（是否开启图像框选）。
  generation: number // generation（工作台与悬浮共享的窗口交互代次）。
  conversation: string | null // conversation（会话编号，空值撤销输入）。
  max_edge: number // max_edge（全局图片最长边像素数）。
}

/** createSelectionBinding（框选注册协调器）：串行交接，失败后仅重试仍有效的范围。 */
export function createSelectionBinding(
  invoke: (scope: SelectionScope) => Promise<unknown>,
  onFailure: (message: string) => void,
) {
  const state = shallowRef({ phase: 'inactive', message: '' }) // state（真实注册阶段与失败原因）。
  let revision = 0
  let disposed = false
  let work: Promise<unknown> = Promise.resolve()
  let retry: ReturnType<typeof setTimeout> | undefined
  let desired: SelectionScope | undefined

  function cancelRetry() {
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
  }
  function attempt(scope: SelectionScope, version: number, count: number): Promise<unknown> {
    const current = () => !disposed && version === revision
    work = work.catch(() => undefined).then(async () => {
      if (!current()) return
      state.value = { phase: 'binding', message: '' }
      try {
        await invoke(scope)
        if (current()) state.value = { phase: scope.conversation ? 'ready' : 'inactive', message: '' }
      } catch (error) {
        if (!current()) return
        const message = error instanceof Error ? error.message : String(error)
        state.value = { phase: 'failed', message }
        if (scope.conversation && count < 2) {
          retry = setTimeout(() => {
            retry = undefined
            if (current()) void attempt(scope, version, count + 1).catch(() => undefined)
          }, count === 0 ? 250 : 1000)
        } else onFailure(message)
        throw error
      }
    })
    // 后台协调也必须接住拒绝，显式等待者仍会收到原失败。
    void work.catch(() => undefined)
    return work
  }
  function update(scope: SelectionScope | undefined): Promise<unknown> {
    cancelRetry()
    desired = scope
    const version = ++revision
    if (!scope) {
      state.value = { phase: 'inactive', message: '' }
      return work.catch(() => undefined)
    }
    return attempt(scope, version, 0)
  }
  return {
    state, update,
    async settled() {
      for (;;) {
        const pending = work
        try { await pending } catch (error) { if (pending === work) throw error }
        if (pending === work) return
      }
    },
    retry: () => update(desired),
    interrupted(message: string) {
      cancelRetry()
      revision++
      state.value = { phase: 'failed', message }
      onFailure(message)
    },
    dispose() { disposed = true; revision++; cancelRetry() },
  }
}
