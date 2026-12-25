import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { TaskView } from '../shared/task-view.js'
import css from './TaskPanel.module.css'

const marks = { completed: '✓ 已完成', pending: '○ 待办', in_progress: '● 进行中', waiting: 'Ⅱ 等待', blocked: '! 受阻' }
const states = new Map(Object.entries({
  completed: '已完成', cancelled: '已取消', paused: '已暂停', interrupted: '已中断', stopped: '已停止',
  blocked: '受阻', waiting: '等待', failed: '失败', partial: '部分完成', reported: '已更新', running: '进行中',
}))

function Items({ items }: { items: TaskView['todos'] }) {
  return <>{items.map(({ content, status }, index) =>
    <div className={css.item} key={index}><span data-status={status}>{marks[status]}</span>{content}</div>)}</>
}

export function TaskDock({ useProjection }: PropsRuntime<'conversation.input.dock'>) {
  const rows = useProjection('voiceChecklists')
  if (!rows?.length) return null
  const items = rows.flatMap(row => row.todos)
  const counts = (Object.keys(marks) as (keyof typeof marks)[]).map(status => {
    const n = items.filter(item => item.status === status).length
    return n ? marks[status] + ' ' + n : ''
  }).filter(Boolean).join(' · ')
  return <details className={css.dock}>
    <summary>任务进展　{counts || rows[0]?.summary || '查看摘要'}</summary>
    <div className={css.list}>
      {rows.map(row => <section key={row.id}>
        <strong>{row.role === 'root' ? '根代理' : row.title}</strong> · {states.get(row.state) ?? '已更新'}
        {row.summary && <div>{row.summary}</div>}
        <Items items={row.todos} />
      </section>)}
    </div>
  </details>
}

/** 历史仅展示该次提交，不能用当前投影回填过去的工具调用。 */
export function TaskHistory({ block, inspect }: ToolCallViewProps) {
  const settled = 'kind' in block
  const raw = settled ? block.call?.argsRaw : block.phase === 'start' ? block.argsRaw : undefined
  let data: Record<string, unknown> = {}
  try {
    const value = raw && JSON.parse(raw)
    if (value && typeof value === 'object') data = value
  } catch { /* 未完成或被拒绝的调用可能没有完整参数。 */ }
  const items = Array.isArray(data.items) ? data.items.filter(item => item && typeof item.content === 'string'
    && typeof item.status === 'string' && Object.hasOwn(marks, item.status)) : []
  const stopped = settled && block.meta && typeof block.meta === 'object' && 'stopped' in block.meta && block.meta.stopped
  const label = !settled ? '提交中' : block.isError ? '提交失败' : stopped ? '已停止'
    : data.unchanged === true ? '无新进展' : '已确认'
  return <details className={css.history}>
    <summary>任务状态 · {label}{typeof data.summary === 'string' ? '　' + data.summary : items.length ? '　' + items.length + ' 项' : ''}</summary>
    {typeof data.summary === 'string' && <div>{data.summary}</div>}
    <Items items={items} />
    {inspect && <button type="button" onClick={inspect}>查看调用详情</button>}
  </details>
}
