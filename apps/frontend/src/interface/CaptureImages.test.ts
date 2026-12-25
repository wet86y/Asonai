// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import CaptureImages from './CaptureImages.vue'
import { acquireImage, acceptImageChunk, clearImageChannel, configureImageChannel, releaseImage, resumeImageChannel, suspendImageChannel } from './image-channel'
import type { ImageAttachment } from '../types'

const attachment = (role: 'global' | 'local'): ImageAttachment => ({ attachment_id: role, conversation_id: 'c', role,
  mime_type: 'image/png', width: 960, height: 640, bytes: 3, sha256: '', preview_url: `data:image/png;base64,AQID` })
afterEach(() => { clearImageChannel(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = '' })

describe('图片气泡与放大观察', () => {
  it('双图分别打开，用左右箭头切换并在退出后恢复焦点', async () => {
    const wrapper = mount(CaptureImages, { attachTo: document.body, props: { attachments: [attachment('global'), attachment('local')] } })
    await flushPromises()
    expect(wrapper.findAll('.capture-thumbnail')).toHaveLength(2)
    const thumbnail = wrapper.get('[aria-label="放大全局画面"]')
    ;(thumbnail.element as HTMLElement).focus()
    await thumbnail.trigger('click'); await flushPromises()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('全局画面')
    expect(dialog.querySelector('.dialog-header-actions')).toBeNull()
    expect(dialog.querySelector('.image-tools')).toBeNull()
    expect((dialog.querySelector('[aria-label="上一张图片"]') as HTMLButtonElement).disabled).toBe(true)
    ;(dialog.querySelector('[aria-label="下一张图片"]') as HTMLButtonElement).click(); await flushPromises()
    expect(dialog.querySelector('img')?.alt).toBe('局部区域')
    expect((dialog.querySelector('[aria-label="下一张图片"]') as HTMLButtonElement).disabled).toBe(true)
    ;(dialog.querySelector('[aria-label="上一张图片"]') as HTMLButtonElement).click(); await flushPromises()
    expect(dialog.querySelector('img')?.alt).toBe('全局画面')
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await flushPromises()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(thumbnail.element)
    wrapper.unmount()
  })

  it('乱序分块组装一次，缓存共享引用并在退出后释放对象地址', async () => {
    const create = vi.fn(() => 'blob:picture'), revoke = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
    // 这里测试分块、字节校验与生命周期；浏览器摘要验证由真实环境验收。
    vi.stubGlobal('crypto', {})
    const send = vi.fn(() => true); configureImageChannel(send)
    const a = { ...attachment('global'), preview_url: undefined }
    const first = acquireImage(a), second = acquireImage(a)
    expect(send).toHaveBeenCalledTimes(1)
    await acceptImageChunk({ conversation_id: 'wrong', attachment_id: 'global', index: 0, total: 2, mime_type: 'image/png', data: 'AQ' })
    await acceptImageChunk({ conversation_id: 'c', attachment_id: 'global', index: 1, total: 2, mime_type: 'image/png', data: 'ID' })
    await acceptImageChunk({ conversation_id: 'c', attachment_id: 'global', index: 0, total: 2, mime_type: 'image/png', data: 'AQ' })
    expect(await first).toBe('blob:picture'); expect(await second).toBe('blob:picture')
    releaseImage(a); expect(revoke).not.toHaveBeenCalled()
    releaseImage(a); expect(revoke).toHaveBeenCalledWith('blob:picture')
    vi.unstubAllGlobals()
  })

  it('无连接时显示错误和重试入口，不隐藏整个气泡', async () => {
    configureImageChannel(() => false)
    const wrapper = mount(CaptureImages, { props: { attachments: [{ ...attachment('global'), preview_url: undefined }] } })
    await flushPromises()
    expect(wrapper.text()).toContain('图片连接尚未就绪')
    expect(wrapper.text()).toContain('重试')
    expect(wrapper.text()).toContain('全局画面')
    wrapper.unmount()
  })

  it('缩略图和查看器共享失败图片，重连只发一次请求，关闭查看器不取消缩略图取图', async () => {
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:reconnected'), revokeObjectURL: vi.fn() })
    vi.stubGlobal('crypto', {})
    const send = vi.fn(() => true) // send（会话图片读取请求）。
    configureImageChannel(send)
    const pending = { ...attachment('local'), preview_url: undefined } // pending（尚未加载成功的图片）。
    const wrapper = mount(CaptureImages, { attachTo: document.body, props: { attachments: [attachment('global'), pending] } })
    try {
      await flushPromises()
      await wrapper.get('.capture-thumbnail').trigger('click'); await flushPromises()
      document.querySelector<HTMLButtonElement>('[aria-label="下一张图片"]')!.click(); await flushPromises()
      expect(send).toHaveBeenCalledTimes(1)
      suspendImageChannel(); await flushPromises()
      expect(document.querySelector('.image-state')?.textContent).toContain('断开')
      resumeImageChannel(); await flushPromises()
      expect(send).toHaveBeenCalledTimes(2)
      document.querySelector<HTMLButtonElement>('[aria-label="关闭图片查看"]')!.click(); await flushPromises()
      await acceptImageChunk({ conversation_id: 'c', attachment_id: 'local', index: 0, total: 1, mime_type: 'image/png', data: 'AQID' })
      await flushPromises()
      expect(wrapper.findAll('.capture-thumbnail')).toHaveLength(2)
      expect(wrapper.get('[aria-label="放大局部区域"] img').attributes('src')).toBe('blob:reconnected')
      expect(send).toHaveBeenCalledTimes(2)
    } finally { wrapper.unmount() }
  })

  it('断线终止未完成取图，重试从新连接获取而不复用旧等待', async () => {
    const send = vi.fn(() => true); configureImageChannel(send)
    const a = { ...attachment('global'), preview_url: undefined }
    const first = acquireImage(a).catch(error => error.message)
    suspendImageChannel()
    expect(await first).toContain('断开')
    const second = acquireImage(a).catch(error => error.message)
    expect(send).toHaveBeenCalledTimes(2)
    suspendImageChannel(); await second
  })

  it('卸载后同一附件重新加载，迟到的摘要结果不会覆盖新请求或遗留对象地址', async () => {
    let finish!: (value: ArrayBuffer) => void
    const create = vi.fn(() => 'blob:new'), revoke = vi.fn()
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
    vi.stubGlobal('crypto', { subtle: { digest: () => new Promise<ArrayBuffer>(resolve => { finish = resolve }) } })
    configureImageChannel(() => true)
    const a = { ...attachment('global'), preview_url: undefined, sha256: '00'.repeat(32) }
    const first = acquireImage(a).catch(error => error.message)
    const oldDecode = acceptImageChunk({ conversation_id: 'c', attachment_id: 'global', index: 0, total: 1, mime_type: 'image/png', data: 'AQID' })
    releaseImage(a)
    const second = acquireImage(a)
    finish(new ArrayBuffer(32)); await oldDecode
    expect(await first).toContain('退出显示范围')
    expect(create).not.toHaveBeenCalled()
    vi.stubGlobal('crypto', {})
    await acceptImageChunk({ conversation_id: 'c', attachment_id: 'global', index: 0, total: 1, mime_type: 'image/png', data: 'AQID' })
    expect(await second).toBe('blob:new')
    releaseImage(a); expect(revoke).toHaveBeenCalledWith('blob:new')
  })
})
