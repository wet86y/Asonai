// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { useDisplaySession } from './useDisplaySession'

afterEach(() => { vi.useRealTimers() })

function fixture() {
  vi.useFakeTimers()
  const surface = ref('settings')
  const report = vi.fn()
  let session!: ReturnType<typeof useDisplaySession>
  const wrapper = mount(defineComponent({
    setup() {
      session = useDisplaySession(surface, report)
      return () => h('div', { ref: session.measure })
    },
  }))
  const show = (delivery: number, content = '展示') => session.receive({
    generation: 1, delivery, content, duration_seconds: 12,
  })
  return {surface, report, session, wrapper, show}
}

it('设置页不误报可见，未查看直接到期', async () => {
  const {show, report, wrapper, session} = fixture()
  await show(1)
  expect(report).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(12000)
  expect(session.card.value).toBeNull()
  expect(report.mock.calls.map(([r]) => r.status)).toEqual(['expired'])
  wrapper.unmount()
})

it('设置页计入原时长，切换后只确认一次，失效图文不覆盖旧正文', async () => {
  const {show,report,wrapper,session,surface} = fixture()
  await show(1)
  await vi.advanceTimersByTimeAsync(3000)
  surface.value='home'
  await flushPromises()
  session.event(1,'visible')
  await show(2,'# 第一个标题\n# 第二个标题')
  expect(session.card.value?.id).toBe(1)
  surface.value='floating'
  await vi.advanceTimersByTimeAsync(5000)
  expect(session.card.value?.id).toBe(1)
  session.event(1,'visible')
  await vi.advanceTimersByTimeAsync(4000)
  expect(report.mock.calls.map(([r])=>r.status)).toEqual(['visible','rejected','expired'])
  wrapper.unmount()
})

it('连接换代时取消待排版请求，拒绝迟到旧投递', async () => {
  const {show,report,wrapper,session} = fixture()
  const pending=show(1)
  session.reset()
  await pending
  await show(2)
  expect(session.card.value).toBeNull()
  expect(report).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('恢复观察卡只显示剩余时间，鼠标关注也不会延长原到期时间', async () => {
  const {report,wrapper,session,surface} = fixture()
  surface.value = 'floating'
  await session.receive({generation:1, delivery:1, content:'恢复观察卡', duration_seconds:12, remaining_ms:600})
  session.event(1,'visible')
  session.event(1,'enter')
  await vi.advanceTimersByTimeAsync(601)
  expect(session.card.value).toBeNull()
  expect(report.mock.calls.map(([r]) => r.status)).toEqual(['visible','expired'])
  wrapper.unmount()
})
