// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ShortcutSettings from './ShortcutSettings.vue'

const native = vi.hoisted(() => vi.fn())
vi.mock('../desktop-port', () => ({ desktopPort: () => ({ floatingWindow: native }) }))

beforeEach(() => {
  native.mockReset()
  native.mockImplementation(async action => action.hotkey ?? 'Ctrl, Ctrl')
})

async function openRecorder(setRecording = vi.fn(async (_active: boolean) => {})) {
  const page = mount(ShortcutSettings, { props: { setRecording } })
  await flushPromises()
  expect(page.get('[aria-label="当前快捷键"]').text()).toBe('Ctrl→Ctrl')
  await page.get('button').trigger('click')
  await flushPromises()
  const field = page.get('[aria-label="快捷键录制区"]')
  const key = (event: 'keydown' | 'keyup', key: string, code: string, options: KeyboardEventInit = {}) =>
    field.trigger(event, { key, code, ...options })
  return { page, field, key, setRecording }
}

describe('悬浮窗快捷键录制', () => {
  it('保存后等待真实绑定恢复，恢复失败时说明配置已保存但尚不可使用', async () => {
    let rejectResume!: (error: Error) => void
    const setRecording = vi.fn((active: boolean) => active ? Promise.resolve()
      : new Promise<void>((_resolve, reject) => { rejectResume = reject }))
    const { page, key } = await openRecorder(setRecording)
    try {
      await key('keydown', 'F8', 'F8')
      await key('keyup', 'F8', 'F8')
      await key('keydown', 'F8', 'F8')
      await key('keyup', 'F8', 'F8')
      await page.get('.save-button').trigger('click')
      await flushPromises()
      expect(page.text()).not.toContain('快捷键已保存。')
      rejectResume(new Error('无法注册框选输入'))
      await flushPromises()
      expect(page.get('[role="alert"]').text()).toContain('已保存')
      expect(page.get('[role="alert"]').text()).toContain('无法注册框选输入')
      expect(page.get('[aria-label="当前快捷键"]').text()).toBe('F8→F8')
      await page.setProps({ bindingPhase: 'ready' })
      expect(page.find('[role="alert"]').exists()).toBe(false)
      expect(page.text()).toContain('快捷键已就绪')
    } finally { page.unmount() }
  })

  it('需要两次真实按压才保存双击 Ctrl，长按连发只算一次', async () => {
    const { page, key, setRecording } = await openRecorder()
    try {
      await key('keydown', 'Control', 'ControlLeft', { ctrlKey: true })
      await key('keydown', 'Control', 'ControlLeft', { ctrlKey: true, repeat: true })
      await key('keyup', 'Control', 'ControlLeft')
      expect(page.get('.save-button').attributes('disabled')).toBeDefined()
      await key('keydown', 'Control', 'ControlLeft', { ctrlKey: true })
      await key('keyup', 'Control', 'ControlLeft')
      expect(native).toHaveBeenCalledTimes(1)
      await page.get('.save-button').trigger('click')
      await flushPromises()
      expect(native).toHaveBeenLastCalledWith({ kind: 'selection_hotkey', hotkey: 'Ctrl, Ctrl' })
      expect(setRecording.mock.calls).toEqual([[true], [false]])
      expect(page.get('[aria-label="当前快捷键"]').findAll('kbd').map(k => k.text())).toEqual(['Ctrl', 'Ctrl'])
    } finally { page.unmount() }
  })

  it('保持修饰键时可以重复同一组合，主键重发不增加步数', async () => {
    const { page, key } = await openRecorder()
    try {
      await key('keydown', 'Control', 'ControlLeft', { ctrlKey: true })
      await key('keydown', 'Shift', 'ShiftRight', { ctrlKey: true, shiftKey: true })
      const modifiers = { ctrlKey: true, shiftKey: true }
      for (let step = 0; step < 2; step++) {
        await key('keydown', 'K', 'KeyK', modifiers)
        await key('keydown', 'K', 'KeyK', { ...modifiers, repeat: true })
        await key('keyup', 'K', 'KeyK', modifiers)
      }
      await key('keyup', 'Shift', 'ShiftRight', { ctrlKey: true })
      await key('keyup', 'Control', 'ControlLeft')
      await page.get('.save-button').trigger('click')
      await flushPromises()
      expect(native).toHaveBeenLastCalledWith({ kind: 'selection_hotkey', hotkey: 'Ctrl+Shift+K, Ctrl+Shift+K' })
    } finally { page.unmount() }
  })

  it('系统占用时显示原生错误，切走后继续使用旧设置', async () => {
    const { page, key, setRecording } = await openRecorder()
    try {
      await key('keydown', 'F8', 'F8')
      await key('keyup', 'F8', 'F8')
      await key('keydown', 'F8', 'F8')
      await key('keyup', 'F8', 'F8')
      native.mockRejectedValueOnce(new Error('快捷键已被占用'))
      await page.get('.save-button').trigger('click')
      await flushPromises()
      expect(page.get('[role="alert"]').text()).toContain('快捷键已被占用')
      window.dispatchEvent(new Event('blur'))
      await flushPromises()
      expect(page.find('[aria-label="快捷键录制区"]').exists()).toBe(false)
      expect(page.get('[aria-label="当前快捷键"]').text()).toBe('Ctrl→Ctrl')
      expect(setRecording.mock.calls).toEqual([[true], [false]])
    } finally { page.unmount() }
  })

  it('不保存第五步或重叠主键，重新录制和取消均不写配置', async () => {
    const { page, field, key } = await openRecorder()
    try {
      for (let step = 0; step < 5; step++) {
        await key('keydown', '7', 'Numpad7')
        await key('keyup', '7', 'Numpad7')
      }
      expect(field.findAll('kbd')).toHaveLength(2)
      expect(page.get('[role="alert"]').text()).toContain('连续按两次')
      expect(page.get('.save-button').attributes('disabled')).toBeDefined()
      await page.get('.shortcut-actions button').trigger('click')
      await flushPromises()
      await key('keydown', 'a', 'KeyA')
      await key('keydown', 'b', 'KeyB')
      expect(page.get('[role="alert"]').text()).toContain('松开')
      await key('keydown', 'Escape', 'Escape')
      expect(native).toHaveBeenCalledTimes(1)
      expect(page.find('[aria-label="快捷键录制区"]').exists()).toBe(false)
    } finally { page.unmount() }
  })

  it('等待原生热键注销期间切出窗口，会恢复绑定并取消录制', async () => {
    let release!: () => void
    const setRecording = vi.fn((active: boolean) => active
      ? new Promise<void>(resolve => { release = resolve })
      : Promise.resolve())
    const page = mount(ShortcutSettings, { props: { setRecording } })
    try {
      await flushPromises()
      await page.get('button').trigger('click')
      expect(page.find('[aria-label="快捷键录制区"]').exists()).toBe(false)
      window.dispatchEvent(new Event('blur'))
      release()
      await flushPromises()
      expect(setRecording.mock.calls).toEqual([[true], [false]])
      expect(page.find('[aria-label="快捷键录制区"]').exists()).toBe(false)
      expect(native).toHaveBeenCalledTimes(1)
    } finally { page.unmount() }
  })
})
