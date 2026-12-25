import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import { AsonaiSettingsPage, type AsonaiSettingsInjected } from './AsonaiSettingsTab.tsx'
import { registerAsonaiContextNode } from './asonai-context.js'
import { AsonaiContextNodeView } from './AsonaiContextNodeView.tsx'
import { registerVoiceSessionHistoryBoundary } from './VoiceSessionHistoryBoundary.js'
import { TaskDock, TaskHistory } from './TaskPanel.js'
import { en, zh, type AsonaiLocaleKey } from './locales.js'
import type { AsonaiSettings } from '../shared/settings-contract.js'
import { ASONAI_SETTINGS_NAMESPACE, DSH_GLOBAL_MODEL_NAMESPACE } from '../shared/settings-contract.js'

export type { AsonaiLocaleKey } from './locales.js'
export type { AsonaiSettingsInjected } from './AsonaiSettingsTab.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Asonai settings page copy（Asonai 插件设置页文案）. */
    'settings.asonai': AsonaiLocaleKey
  }
}

/** Browser services required by the dedicated plugin settings page（插件设置页）. */
export const inject = ['slots', 'locale', 'configForms', 'remote', 'remote.session', 'remote.models', 'workspaces', 'sessions', 'uiConversation']

/** Register Asonai as an independent DSH settings page（独立设置页面）. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('settings.asonai', { zh, en }), 'asonai: settings dictionaries')
  ctx.effect(() => registerAsonaiContextNode(ctx), 'asonai: visible DSH injections')
  ctx.effect(() => registerVoiceSessionHistoryBoundary(ctx), 'asonai: current voice conversation')
  // 同一个输入区独立挂载，原生待办为空时不占位，普通会话继续使用原生面板。
  ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'voice-task-status', order: 0,
  }, TaskDock)), 'asonai: 任务进度')
  ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: 'task_status',
  }, TaskHistory)), 'asonai: 任务维护历史')

  const settings = ctx.configForms.get<AsonaiSettings>(ASONAI_SETTINGS_NAMESPACE)
  const globalModel = ctx.configForms.get<Awaited<ReturnType<AsonaiSettingsInjected['modelCatalog']>>['default']>(DSH_GLOBAL_MODEL_NAMESPACE)
  const modelCatalog: AsonaiSettingsInjected['modelCatalog'] = async () => {
    const response = await ctx.remote.models.catalog()
    if (!response.ok) throw new Error(`models.catalog failed: ${response.error.code}: ${response.error.message}`)
    return response.value
  }
  // 只适配公开失效事件，目录、默认模型及推理能力仍由 models.catalog（正式目录接口）提供。
  const subscribeModelCatalog: AsonaiSettingsInjected['subscribeModelCatalog'] = listener => {
    const refresh = (): void => { listener(false) }
    const disposers = [
      ctx.remote.$on('llm/adapters-updated', refresh),
      ctx.remote.$on('settings/document-updated', refresh),
      ctx.remote.$on('credentials/record-updated', refresh),
      ctx.remote.$on('credentials/reference-updated', refresh),
      ctx.on('connection/reset', () => { listener(true) }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }
  const injected = (): AsonaiSettingsInjected => ({
    hooks: { preferences: settings, globalModel, workspaces: ctx.workspaces.list },
    mutateSettings: ops => settings.mutate(ops),
    mutateGlobalModel: (ops, revision) => globalModel.mutate(ops, revision),
    modelCatalog,
    subscribeModelCatalog,
  })
  const t = ctx.locale.bind('settings.asonai')

  ctx.effect(() => ctx.configForms.whileServed([ASONAI_SETTINGS_NAMESPACE], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'asonai',
    order: 30,
    label: () => t('nav'),
    locale: 'settings.asonai',
    inject: injected,
  }, AsonaiSettingsPage))), 'asonai: settings page')

  ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'asonai-context',
    locale: 'settings.asonai',
  }, AsonaiContextNodeView)), 'asonai: injected-context renderer')
}
