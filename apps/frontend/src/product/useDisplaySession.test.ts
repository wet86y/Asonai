// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { useDisplaySession } from './useDisplaySession'
import { acceptImageChunk, clearImageChannel, configureImageChannel } from '../interface/image-channel'

afterEach(() => {
  clearImageChannel()
  configureImageChannel(undefined)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function fixture(readLocal?: Parameters<typeof useDisplaySession>[2]) {
  vi.useFakeTimers()
  const surface = ref('settings')
  const report = vi.fn()
  let session!: ReturnType<typeof useDisplaySession>
  const wrapper = mount(defineComponent({
    setup() {
      session = useDisplaySession(surface, report, readLocal)
      return () => h('div', { ref: session.measure })
    },
  }))
  const show = (delivery: number, content = '展示') => session.receive({
    generation: 1, delivery, content, duration_seconds: 12,
  })
  return {surface, report, session, wrapper, show}
}

const local = {path: 'D:/截图 (1).png', device_id:'paired', core_session_id:'core', workspace_id:'work',
  scope_id:'id', connection_generation:2, executor_generation:3}
const delivery = {generation:1, delivery:1, content:'![截图](D:/截图 (1).png)', duration_seconds:12}

it('本机图片直接读取，失败保留上一张图，取消时释放窗口共用地址', async () => {
  const revoke = vi.fn(), create = vi.fn(()=>'blob:local')
  vi.stubGlobal('URL', {createObjectURL:create, revokeObjectURL:revoke})
  const readLocal = vi.fn().mockResolvedValueOnce(new ArrayBuffer(20)).mockRejectedValueOnce('工作区已变化')
  const {session,report,surface,wrapper} = fixture(readLocal)
  surface.value = 'home'
  await session.receive({...delivery,local_image:local})
  expect(readLocal).toHaveBeenCalledWith(local)
  expect(session.card.value?.document.blocks).toEqual([{kind:'image',src:'blob:local',description:'截图'}])
  session.event(1,'visible')
  surface.value = 'floating'
  await session.receive({...delivery,delivery:2,local_image:local})
  expect(report.mock.calls.map(([r])=>r.status)).toEqual(['visible','rejected'])
  expect(report.mock.lastCall![0].reason).toBe('工作区已变化')
  expect(session.card.value?.id).toBe(1)
  expect(revoke).not.toHaveBeenCalled()
  await session.receive({...delivery,delivery:3,content:null,duration_seconds:null})
  expect(revoke).toHaveBeenCalledWith('blob:local')
  wrapper.unmount()
})

it('服务端原图复用分块接收，不发起二次请求，迟到数据不能替换更新后的卡片', async () => {
  const send = vi.fn(), create = vi.fn(()=>'blob:original'), revoke = vi.fn()
  configureImageChannel(send)
  vi.stubGlobal('URL', {createObjectURL:create, revokeObjectURL:revoke})
  vi.stubGlobal('crypto', {})
  const {session,wrapper,show,report} = fixture()
  const image = {conversation_id:'c', attachment_id:'display-a', mime_type:'image/png', bytes:3, sha256:''}
  const value = {...delivery,content:'![原图](observation:cycle/1)',image}
  const loading = session.receive(value)
  await acceptImageChunk({...image, index:0,total:1,data:'AQID'})
  await loading
  expect(send).not.toHaveBeenCalled()
  expect(session.card.value?.document.blocks[0]).toMatchObject({src:'blob:original'})
  const next = {...image,attachment_id:'display-b'}
  const late = session.receive({...value,delivery:2,image:next})
  await show(3)
  await acceptImageChunk({...next,index:0,total:1,data:'AQID'})
  await late
  expect(create).toHaveBeenCalledTimes(1)
  expect(revoke).toHaveBeenCalledWith('blob:original')
  expect(session.card.value?.id).toBe(3)
  expect(report).not.toHaveBeenCalled()
  wrapper.unmount()
})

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
