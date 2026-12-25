/** 原生窗口操作与观察。内部请求只由单次观察事实和正式动作参数构造。 */
import type { Json } from '../shared/protocol.js'
import { row, type Row } from './computer-view.js'
import { sanitizeVisible } from './sanitize.js'

export function nativeControlArguments(value: Record<string, unknown>): Record<string, unknown> {
  const { action, use_system_input: useSystem, ...fields } = value
  const exact = (...keys: string[]) => {
    if (Object.keys(fields).length !== keys.length || keys.some(key => !Object.hasOwn(fields, key))) {
      throw new Error('原生窗口动作字段错误，请按动作说明提供参数。')
    }
  }
  if (action === 'show' || action === 'activate') {
    exact()
    if (useSystem !== undefined) throw new Error('显示或激活窗口不需系统输入开关。')
    return { action }
  }
  if (useSystem !== true) throw new Error('系统键鼠操作须显式设置 use_system_input（使用真实键鼠）。')
  const point = () => {
    if (fields.coordinate_space !== 'image_content' || !Number.isSafeInteger(fields.x) || !Number.isSafeInteger(fields.y)) {
      throw new Error('请使用同次观察标尺图的内容坐标。')
    }
  }
  switch (action) {
    case 'key':
      exact('key')
      if (typeof fields.key !== 'string' || !fields.key.trim() || fields.key.length > 256 || fields.key.includes('\0')) throw new Error('按键组合无效。')
      break
    case 'paste': case 'type':
      exact('text')
      if (typeof fields.text !== 'string' || !fields.text || fields.text.includes('\0') || fields.text.length > 10_000) {
        throw new Error('请输入不超过 10000 字符的非空文本。')
      }
      break
    case 'click':
      exact('x', 'y', 'coordinate_space', 'button')
      point()
      if (fields.button !== 'left' && fields.button !== 'right') throw new Error('鼠标键无效。')
      break
    case 'drag': {
      exact('x', 'y', 'coordinate_space', 'drag')
      point()
      const end = row(fields.drag)
      if (Object.keys(end).length !== 2 || !Number.isSafeInteger(end.toX) || !Number.isSafeInteger(end.toY)) {
        throw new Error('拖动终点必须是同次观察的标尺图内容坐标。')
      }
      break
    }
    case 'move':
      exact('x', 'y', 'coordinate_space')
      point()
      break
    case 'scroll':
      exact('x', 'y', 'coordinate_space', 'deltaLinesX', 'deltaLinesY')
      point()
      if (![fields.deltaLinesX, fields.deltaLinesY].every(num => typeof num === 'number' && Number.isSafeInteger(num) && Math.abs(num) <= 100)
        || fields.deltaLinesX === 0 && fields.deltaLinesY === 0) throw new Error('横纵滚动量应为 -100 至 100 行，不能均为零。')
      break
    default: throw new Error('此动作不支持系统输入。')
  }
  return { action, ...fields }
}

export function nativeEvidence(value: Json | undefined, windowId: number): Row | undefined {
  if (!value) return
  const data = row(value), activity = row(data.activity)
  if (typeof data.generation !== 'string' || !data.generation || data.generation.length > 128
    || activity.windowId !== windowId || !Array.isArray(activity.sources) || !activity.sources.every(source => typeof source === 'string')) {
    throw new Error('窗口活动与原生执行器身份不匹配，请重新观察。')
  }
  return { generation: data.generation, ...(typeof data.capturedAt === "number" ? {capturedAt:data.capturedAt} : {}),
    ...(typeof data.origin === 'string' && /^[a-f0-9]{32}$/.test(data.origin) ? {origin:data.origin} : {}), activity: activity.sources.slice(0, 32).map(item => sanitizeVisible(String(item), 80)),
    changes: sanitizeVisible(String(data.changes ?? ''), 4096), truncated: data.truncated === true, incomplete: data.incomplete === true }
}

/** 仅显示当前正式设备工具能执行的原生控件动作。 */
export function nativePatterns(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names = new Map([
    ['Invoke.Invoke', 'invoke'], ['Toggle.Toggle', 'toggle'], ['ExpandCollapse.Expand', 'expand'],
    ['ExpandCollapse.Collapse', 'collapse'], ['SelectionItem.Select', 'select'],
    ['SelectionItem.AddToSelection', 'addToSelection'], ['SelectionItem.RemoveFromSelection', 'removeFromSelection'],
    ['ScrollItem.ScrollIntoView', 'scrollIntoView'], ['Value.SetValue', 'setValue'], ['RangeValue.SetValue', 'setRangeValue'],
    ['Scroll.SetScrollPercent','scroll_percent'], ['Transform.Move','transform_move'],
    ['Transform.Resize','transform_resize'], ['Transform.Rotate','transform_rotate'],
  ])
  return [...new Set(value.flatMap(item => typeof item === 'string' && names.has(item) ? [names.get(item)!] : []))]
}
