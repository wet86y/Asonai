import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSelectionBinding } from './selection-binding'

const scope = { generation: 1, conversation: 'voice-a', max_edge: 1920 }
afterEach(() => vi.useRealTimers())

describe('框选注册交接', () => {
  it('录制暂停等待到最新范围完成，已结束线程也能撤销就绪状态', async () => {
    let releaseFirst!: () => void
    let releaseLatest!: () => void
    const invoke = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { releaseFirst = resolve }))
      .mockImplementationOnce(() => new Promise<void>(resolve => { releaseLatest = resolve }))
    const binding = createSelectionBinding(invoke, vi.fn())
    void binding.update(scope)
    await Promise.resolve(); await Promise.resolve()
    let paused = false
    const wait = binding.settled().then(() => { paused = true })
    void binding.update({ ...scope, conversation: null })
    releaseFirst()
    for (let turn = 0; turn < 8; turn++) await Promise.resolve()
    expect(paused).toBe(false)
    releaseLatest()
    await wait
    expect(binding.state.value.phase).toBe('inactive')
    binding.interrupted('原生输入线程已结束')
    expect(binding.state.value).toEqual({ phase: 'failed', message: '原生输入线程已结束' })
    binding.dispose()
  })

  it('首次注册失败后仍会重试当前范围，等待者可区分保存与注册成功', async () => {
    vi.useFakeTimers()
    const invoke = vi.fn().mockRejectedValueOnce(new Error('输入暂不可用')).mockResolvedValue(null)
    const failed = vi.fn()
    const binding = createSelectionBinding(invoke, failed)
    await expect(binding.update(scope)).rejects.toThrow('输入暂不可用')
    expect(binding.state.value).toEqual({ phase: 'failed', message: '输入暂不可用' })
    await vi.advanceTimersByTimeAsync(250)
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(binding.state.value.phase).toBe('ready')
    expect(failed).not.toHaveBeenCalled()
    binding.dispose()
  })

  it('切换会话后撤销旧重试，旧注册失败不会覆盖新范围', async () => {
    vi.useFakeTimers()
    let rejectOld!: (reason: Error) => void
    const invoke = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject }))
      .mockResolvedValue(null)
    const failed = vi.fn()
    const binding = createSelectionBinding(invoke, failed)
    const old = binding.update(scope)
    await Promise.resolve(); await Promise.resolve()
    const latest = { ...scope, conversation: 'voice-b' }
    const current = binding.update(latest)
    rejectOld(new Error('旧会话错误'))
    await old; await current
    await vi.advanceTimersByTimeAsync(2000)
    expect(invoke.mock.calls).toEqual([[scope], [latest]])
    expect(binding.state.value.phase).toBe('ready')
    expect(failed).not.toHaveBeenCalled()
    binding.dispose()
  })

  it('退出悬浮模式和录制暂停均撤销重试，连续失败次数有界且能手动恢复', async () => {
    vi.useFakeTimers()
    const invoke = vi.fn().mockRejectedValue(new Error('系统注册失败'))
    const failed = vi.fn()
    const binding = createSelectionBinding(invoke, failed)
    await expect(binding.update(scope)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(2000)
    expect(invoke).toHaveBeenCalledTimes(3)
    expect(failed).toHaveBeenCalledExactlyOnceWith('系统注册失败')
    invoke.mockResolvedValue(null)
    await binding.retry()
    expect(binding.state.value.phase).toBe('ready')
    invoke.mockRejectedValue(new Error('短暂故障'))
    await expect(binding.update(scope)).rejects.toThrow()
    await binding.update(undefined)
    await vi.advanceTimersByTimeAsync(2000)
    expect(invoke).toHaveBeenCalledTimes(5)
    invoke.mockResolvedValue(null)
    await binding.update({ ...scope, conversation: null })
    expect(binding.state.value.phase).toBe('inactive')
    binding.dispose()
  })
})
