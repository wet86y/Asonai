/** Root permissions（根执行权限）：日志派生修订与两档执行准入，不保存第二份权限配置。 */
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { Context } from './services.js'

export type RootPermission = 'workspace-write' | 'danger-full-access'
export const isRootPermission = (value: unknown): value is RootPermission => value === 'workspace-write' || value === 'danger-full-access'
interface PermissionState { revision: number; preset: string | null }
declare module '@deepseek-ai/dsh-session-projection' {
  interface SessionProjectionStateMap { voiceRootPermission: PermissionState }
}
export const rootPermissionProjection = {
  key: 'voiceRootPermission', stateVersion: 1,
  stateSchema: z.object({ revision: z.number().int().nonnegative(), preset: z.string().nullable() }),
  init: (): PermissionState => ({ revision: 0, preset: null }),
  apply(state, event) {
    if (!['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)) return state
    return { revision: Number(event.seq) + 1, preset: event.type === 'permission/preset' ? event.data.preset : state.preset }
  },
} satisfies ProjectionDefinition<'voiceRootPermission', PermissionState>

/** 只识别语音预设的根，配套只读子代理和普通预设均不放宽。 */
export function isVoicePermissionRoot(agent: Agent): boolean {
  return agent.ctx.get('agentPresets')?.composedPreset(agent.ctx) === 'shadow-agent'
    && !['subagent', 'side'].includes(agent.session.header.origin ?? '')
    && Math.max(agent.session.header.delegationDepth ?? 0, agent.options.subagentDepth ?? 0) === 0
}

/** 在执行捕获权限前修复低层旋钮修改；正常预设写入由宿主兼容适配完成。 */
export function ensureRootPermission(agent: Agent): void {
  if (!isVoicePermissionRoot(agent)) return
  const ctx = agent.ctx, presets = ctx.get('permissionPresets')
  if (!presets) throw new Error('语音根权限服务尚未就绪。')
  const mode = ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode
  const approval = ctx.get('approval')
  const policy = approval?.overrideOf(agent.session) ?? approval?.config.policy ?? 'ask'
  const raw = ctx.get('voiceProjections')?.permissions.stateOf(agent.session).preset
  const full = (raw ?? presets.current(agent.session)) === 'danger-full-access' && mode === 'danger-full-access' && policy === 'never'
  presets.set(agent.session, full ? 'danger-full-access' : 'workspace-write')
}

/** 已规范的根权限快照；权限投影尚未就绪或不可执行归档不伪造状态。 */
export function rootPermissionState(ctx: Context, session: Session): { revision: number; preset: RootPermission } | null {
  const projections = ctx.get('voiceProjections'), presets = ctx.get('permissionPresets')
  if (!projections || !presets) return null
  const preset = presets.current(session)
  if (!isRootPermission(preset)) return null
  const state = projections.permissions.stateOf(session)
  const approval = ctx.get('approval')
  if (state.preset !== preset || ctx.get('sandboxPolicy')?.resolve({ session }).mode !== preset
    || (approval?.overrideOf(session) ?? approval?.config.policy ?? 'ask') !== (preset === 'workspace-write' ? 'ask' : 'never')) return null
  return { revision: state.revision, preset }
}
