import { setReminder } from '../context-reuse/managed.js'
// 任务状态维护以模型决策为单位，同一批业务工具共用一次检查。
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'


export const taskItem = z.object({
  content: z.string().trim().min(1).describe('content（具体工作）'),
  status: z.enum(['pending', 'in_progress', 'completed', 'waiting', 'blocked'])
    .describe('status（待办、进行中、已完成、等待、受阻）'),
}).strict()
export const updateContract = z.object({
  summary: z.string().trim().min(1).optional().describe('summary（当前进度摘要，可单独提交）'),
  items: z.array(taskItem).min(1).optional().describe('items（当前完整分项清单）'),
  unchanged: z.boolean().optional().describe('unchanged（确认无新进展，单独传 true）'),
}).strict().refine(value => value.unchanged ? !value.summary && !value.items : !!(value.summary || value.items),
  '请提交摘要、完整分项或单独确认无变化。')

export const settlementContract = z.object({
  text: z.string().trim().min(1).max(8000).describe('text（自包含的正式结果，最多8000字）'),
  settlement: z.enum(['completed', 'partial', 'blocked']).optional().describe('settlement（全部完成、部分完成、受阻；省略仅投递结果）'),
  remaining: z.string().trim().min(1).optional().describe('remaining（部分完成时必填的剩余工作）'),
}).strict().refine(value => (value.settlement === 'partial') === !!value.remaining,
  '部分结算必须且仅在此时填写剩余工作。')

export function installMaintenance(agent: Agent, current: () => boolean, steps: () => number, root: boolean,
  continuing?: () => boolean) {
  return agent.ctx.on('agent/pre-step',async(step,next)=>{
    const decision=await next()
    if (step.agent !== agent || !current() || decision.kind === 'reject') return decision
    // 到期提醒只搭载已有推理，不能把空收件检查变成新请求。
    if (!decision.messages.length && continuing && (step.messages.length || !continuing())) return decision
    const count = steps()
    const due = count === 4 ? '本次为第五次推理' : '上次到期未维护'
    setReminder(agent, count < 4 ? '' : '【任务状态维护】' + due + '，持续工作须在本次更新进度，可同批或直接结算。'
      + (root ? '电脑程序可用 task.update（更新进度）。' : ''))
    return decision
  })
}
