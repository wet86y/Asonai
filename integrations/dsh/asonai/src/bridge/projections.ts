/** Typed, owner-scoped projection readers prepared once during bridge startup. */
import { record } from '../shared/json-record.js'
import { z } from 'zod'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { VoiceBudget } from '../shared/voice-session-boundary.js'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { voiceContextProjection } from './image-history.js'
import { taskDeliveryProjection } from './task-delivery.js'
import { voiceBoundaryProjection } from './session-lifecycle.js'
import { checklistProjection } from './checklists.js'
import { rootPermissionProjection } from '../shared/root-permissions.js'
import type { Context } from '../shared/services.js'

// 复用已持久化的角色和桥接来源，不增加会话事件，也不改写模型物理窗口。
const budgetSchema = z.object({ session: z.string(), role: z.enum(['root', 'delegate', 'observer', 'research']),
  tokens: z.number().int().positive() }).nullable()
export const voiceBudgetProjection = {
  key: 'voiceBudget', stateVersion: 1, stateSchema: budgetSchema,
  init: (): VoiceBudget | null => null,
  wire: { viewSchema: budgetSchema, view: (value: VoiceBudget | null) => value, summary: false },
  apply(state, event) {
    if (event.type === 'user/message' && event.data.source.kind === 'plugin:asonai-shadow-bridge') {
      const info = event.data.source.voice_budget
      if (info?.tokens && info.session && (state?.session !== info.session || state.tokens !== info.tokens))
        return { session: info.session, role: 'root', tokens: info.tokens }
      return state
    }
    const row = pluginRecordOf(event)
    if (row?.type === 'plugin:asonai/agent-role') {
      const data = record(row.data)
      const budget = budgetSchema.safeParse({ session: data.child, role: data.role, tokens: data.budget })
      if (budget.success) return budget.data
    }
    return state
  },
} satisfies ProjectionDefinition<'voiceBudget', VoiceBudget | null>

type State<D> = D extends { init: () => infer S } ? S : never
export interface VoiceProjections {
  context: ProjectionHandle<State<typeof voiceContextProjection>>
  deliveries: ProjectionHandle<State<typeof taskDeliveryProjection>>
  boundary: ProjectionHandle<State<typeof voiceBoundaryProjection>>
  checklists: ProjectionHandle<State<typeof checklistProjection>>
  permissions: ProjectionHandle<State<typeof rootPermissionProjection>>
}
declare module '@deepseek-ai/cordis' {
  interface Context { voiceProjections: VoiceProjections }
}
export async function registerVoiceProjections(ctx: Context): Promise<void> {
  const [context, deliveries, boundary, checklists, permissions] = await Promise.all([
    ctx.sessionProjections.register(voiceContextProjection),
    ctx.sessionProjections.register(taskDeliveryProjection),
    ctx.sessionProjections.register(voiceBoundaryProjection),
    ctx.sessionProjections.register(checklistProjection),
    ctx.sessionProjections.register(rootPermissionProjection),
    ctx.sessionProjections.register(voiceBudgetProjection),
  ])
  ctx.provide('voiceProjections', { context, deliveries, boundary, checklists, permissions })
}
