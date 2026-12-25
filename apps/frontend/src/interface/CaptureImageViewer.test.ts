// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import CaptureImageViewer from './CaptureImageViewer.vue'
import { clearImageChannel, configureImageChannel, resumeImageChannel, suspendImageChannel } from './image-channel'
import type { ImageAttachment } from '../types'

const mounted: VueWrapper[] = [] // mounted（本轮待卸载的测试组件）。
const attachment = (id: string, conversation = 'current'): ImageAttachment => ({
  attachment_id: id, conversation_id: conversation, role: 'global', // attachment_id（附件标识）、conversation_id（会话标识）、role（全局图）。
  mime_type: 'image/png', width: 1200, height: 800, bytes: 3, sha256: '', // mime_type（媒体类型）、width/height（图片宽高）、bytes（字节数）、sha256（摘要）。
  preview_url: `data:image/png;base64,${id}`, // preview_url（独立测试地址）。
})
const bounds = { left: 40, top: 80, width: 800, height: 600, right: 840, bottom: 680, x: 40, y: 80, toJSON: () => ({}) } // bounds（画布固定几何）。
let captured: Set<number> // captured（模拟浏览器捕获的指针）。
let resize: ResizeObserverCallback // resize（模拟画布尺寸变化通知）。

beforeEach(() => {
  captured = new Set()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(bounds)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe() {} disconnect() {}
  })
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: vi.fn((id: number) => captured.add(id)) })
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: vi.fn((id: number) => captured.has(id)) })
  Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', { configurable: true, value: vi.fn((id: number) => captured.delete(id)) })
})
afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount())
  clearImageChannel()
  vi.restoreAllMocks(); vi.unstubAllGlobals()
  delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture
  delete (HTMLElement.prototype as Partial<HTMLElement>).hasPointerCapture
  delete (HTMLElement.prototype as Partial<HTMLElement>).releasePointerCapture
  document.body.innerHTML = ''
})
async function render(attachments = [attachment('a')], initialAttachment = attachments[0]) {
  const wrapper = mount(CaptureImageViewer, { attachTo: document.body, props: { attachments, initialAttachment } })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}
const stage = () => document.querySelector<HTMLElement>('.image-stage')!
const image = () => document.querySelector<HTMLImageElement>('.image-stage img')!
function transform() {
  const match = image().style.transform.match(/translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/)!
  return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) } // x/y（平移坐标）、zoom（缩放倍率）。
}
async function wheel(deltaY: number, extra: Partial<WheelEventInit> = {}) {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 640, clientY: 280, deltaY, ...extra })
  stage().dispatchEvent(event)
  await nextTick()
  expect(event.defaultPrevented).toBe(true)
}
async function pointer(type: string, extra: Record<string, number | boolean | string> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true, clientX: 440, clientY: 380, ...extra })
  stage().dispatchEvent(event)
  await nextTick()
}
async function navigate(direction: '上一张图片' | '下一张图片') {
  document.querySelector<HTMLButtonElement>(`[aria-label="${direction}"]`)!.click()
  await flushPromises()
}

describe('会话图片导航与手势', () => {
  it('按稳定标识打开，去重并隔离其他会话，边界禁用且支持方向键', async () => {
    const a = attachment('a'), b = attachment('b')
    await render([a, attachment('foreign', 'other'), a, b], b)
    expect(image().src).toBe(b.preview_url)
    expect(document.querySelector('.panel-kicker')?.textContent).toContain('2 / 2')
    expect(document.querySelector('.dialog-header-actions')).toBeNull()
    document.querySelector('dialog')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    await flushPromises()
    expect(image().src).toBe(a.preview_url)
    expect(document.querySelector<HTMLButtonElement>('[aria-label="上一张图片"]')!.disabled).toBe(true)
    await navigate('下一张图片')
    expect(image().src).toBe(b.preview_url)
    expect(document.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!.disabled).toBe(true)
  })

  it('非中心位置滚轮缩放保持鼠标所指像素不动，兼容行和页单位并限制倍率', async () => {
    await render()
    expect(image().style.width).toBe('800px')
    await wheel(-80)
    const first = transform()
    expect(first.zoom).toBeGreaterThan(1)
    expect((200 - first.x) / first.zoom).toBeCloseTo(200)
    expect((-100 - first.y) / first.zoom).toBeCloseTo(-100)
    await wheel(-3, { deltaMode: 1 })
    const second = transform()
    expect((200 - second.x) / second.zoom).toBeCloseTo(200)
    expect((-100 - second.y) / second.zoom).toBeCloseTo(-100)
    for (let index = 0; index < 15; index++) await wheel(-1, { deltaMode: 2 })
    expect(transform().zoom).toBe(8)
    for (let index = 0; index < 15; index++) await wheel(1, { deltaMode: 2 })
    expect(transform().x).toBeCloseTo(0)
    expect(transform().y).toBeCloseTo(0)
    expect(transform().zoom).toBe(1)
  })

  it('拖动只响应捕获的主指针，松手、取消和失去捕获均停止拖动', async () => {
    await render()
    await pointer('pointerdown', { button: 2 })
    expect(captured.size).toBe(0)
    await pointer('pointerdown', { isPrimary: false })
    expect(captured.size).toBe(0)
    await pointer('pointerdown')
    expect(captured.has(1)).toBe(true)
    expect(stage().classList.contains('is-dragging')).toBe(true)
    await pointer('pointermove', { pointerId: 2, clientX: 490 })
    expect(transform().x).toBe(0)
    await pointer('pointermove', { clientX: 490, clientY: 350 })
    expect(transform()).toEqual({ x: 50, y: -30, zoom: 1 })
    await pointer('pointerup', { pointerId: 2 })
    expect(captured.has(1)).toBe(true)
    await pointer('pointerup')
    expect(captured.size).toBe(0)
    await pointer('pointermove', { clientX: 600 })
    expect(transform().x).toBe(50)
    for (const end of ['pointercancel', 'lostpointercapture']) {
      await pointer('pointerdown')
      await pointer(end)
      await pointer('pointermove', { clientX: 600 })
      expect(transform().x).toBe(50)
      expect(stage().classList.contains('is-dragging')).toBe(false)
    }
    await pointer('pointerdown')
    await pointer('pointermove', { buttons: 2, clientX: 600 })
    expect(transform().x).toBe(50)
    expect(captured.size).toBe(0)
  })

  it('拖到边缘后空白处不缩放，图内滚轮仍锚定原像素，缩回适配倍率也不跳动', async () => {
    await render()
    await pointer('pointerdown')
    await pointer('pointermove', { clientX: -100000 })
    await pointer('pointerup')
    const before = transform()
    await wheel(-100)
    expect(transform()).toEqual(before)
    const clientX = bounds.left + 20 // clientX（仍处于图片可见边缘的鼠标横坐标）。
    await wheel(-100, { clientX, clientY: 380 })
    const scaled = transform()
    expect(scaled.zoom).toBeGreaterThan(1)
    expect((-380 - scaled.x) / scaled.zoom).toBeCloseTo(-380 - before.x)
    await wheel(100, { clientX, clientY: 380 })
    expect(transform().zoom).toBe(1)
    expect(transform().x).toBeCloseTo(before.x)
  })

  it('拖远仍留可抓取区域，缩放时重置旧拖动起点，双击与切图恢复适配', async () => {
    await render([attachment('a'), attachment('b')])
    await pointer('pointerdown')
    await pointer('pointermove', { clientX: 100000, clientY: -100000 })
    expect(transform().x).toBe(736)
    expect(transform().y).toBeCloseTo(-(600 + 800 * 2 / 3) / 2 + 64)
    await wheel(-100)
    expect(captured.size).toBe(0)
    const scaled = transform()
    await pointer('pointermove', { clientX: 500 })
    expect(transform()).toEqual(scaled)
    stage().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); await nextTick()
    expect(transform()).toEqual({ x: 0, y: 0, zoom: 1 })
    await wheel(-100)
    await navigate('下一张图片')
    expect(transform()).toEqual({ x: 0, y: 0, zoom: 1 })
  })

  it('追加、重排及等价描述更新保持当前图片与缩放，删除当前图片时请求关闭', async () => {
    const a = attachment('a'), b = attachment('b')
    const wrapper = await render([a, b], b)
    await wheel(-100)
    const previous = transform()
    await wrapper.setProps({ attachments: [attachment('new'), { ...b }, { ...a }] })
    await flushPromises()
    expect(image().src).toBe(b.preview_url)
    expect(transform()).toEqual(previous)
    expect(document.querySelector('.panel-kicker')?.textContent).toContain('2 / 3')
    await wrapper.setProps({ attachments: [a] })
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('单图隐藏切换箭头，画布大小变化后重新完整适配', async () => {
    await render()
    expect(document.querySelector('.image-navigation')).toBeNull()
    await wheel(-100)
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...bounds, width: 400, height: 300 })
    resize([], {} as ResizeObserver); await nextTick()
    expect(image().style.width).toBe('400px')
    expect(transform()).toEqual({ x: 0, y: 0, zoom: 1 })
  })

  it('切入未就绪图片显示重试，重连后重取且仍可切回已加载图片', async () => {
    const send = vi.fn(() => false) // send（模拟未就绪的会话取图通道）。
    configureImageChannel(send)
    const pending = { ...attachment('pending'), preview_url: undefined } // pending（仅通过会话连接获取的图片）。
    await render([attachment('a'), pending])
    await navigate('下一张图片')
    expect(document.querySelector('.image-state')?.textContent).toContain('图片连接尚未就绪')
    expect(send).toHaveBeenCalledTimes(1)
    document.querySelector<HTMLButtonElement>('.image-state button')!.click(); await flushPromises()
    expect(send).toHaveBeenCalledTimes(2)
    send.mockReturnValue(true)
    resumeImageChannel(); await flushPromises()
    expect(send).toHaveBeenCalledTimes(3)
    expect(document.querySelector('.image-state')?.textContent).toContain('图片加载中')
    suspendImageChannel(); await flushPromises()
    expect(document.querySelector('.image-state')?.textContent).toContain('图片连接已断开')
    await navigate('上一张图片')
    expect(image().src).toBe(attachment('a').preview_url)
  })
})
