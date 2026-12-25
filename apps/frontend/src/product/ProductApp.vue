<script setup lang="ts">
import { devices } from './devices';
import { provideDeviceNames } from '../interface/device-names';
provideDeviceNames(devices.name);
import TtsSettings from "./panels/TtsSettings.vue";
import OperationNotice from './OperationNotice.vue';
import NoticeMessage from '../interface/NoticeMessage.vue';
import { pendingApprovals } from '../interface/approval';
import { provideTtsVoiceState } from "../interface/useTtsVoiceState";
provideTtsVoiceState(() => devices.ownerKey.value);
import WorkbenchDisplay from './WorkbenchDisplay.vue'
import type {WindowPreview as Preview} from '../interface/floating/floating-display'
import { useDisplaySession } from './useDisplaySession'
import FloatingDisplayDocument from '../interface/floating/FloatingDisplayDocument.vue'
import { NOTICE_DISPLAY_MS, NOTICE_FADE_MS } from '../interface/notice'
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useProductControls } from "./useProductControls";
import ApplicationStartup from "./ApplicationStartup.vue";
import ApplicationMotion from './ApplicationMotion.vue';
import { useApplicationHost } from './application-host';
import AppFrame from "../interface/AppFrame.vue";
import SettingsFrame from "../interface/SettingsFrame.vue";
import Workbench from "../interface/Workbench.vue";
import ResponseLatencyPanel from "../interface/ResponseLatencyPanel.vue";
import type { DesktopSettingsSection } from "../interface/settings";
import { desktopPort } from "./desktop-port";
import "./application.css";
import WakeSettings from "./panels/WakeSettings.vue";
import HotwordSettings from "./panels/HotwordSettings.vue";
import PersonaSettings from "./panels/PersonaSettings.vue";
import SpeakerSettings from "./panels/SpeakerSettings.vue";
import WakeTasksSettings from "./panels/WakeTasksSettings.vue";
import ComputeSettings from "./panels/ComputeSettings.vue";
import WorkspaceSettings from "./panels/WorkspaceSettings.vue";
import ShortcutSettings from "./panels/ShortcutSettings.vue";
import { createSelectionBinding } from './selection-binding';
import DeviceSettings from "../management/DeviceSettings.vue";
import LanVersionDialog from '../interface/LanVersionDialog.vue'
import { provideProductContext } from "./product-context";
import { useWorkspaceResources } from './useWorkspaceResources'
import { startRemoteClientRuntimeSupervisor } from './remote-client-runtime'
import {
  FLOATING_APPROVAL_EVENT, FLOATING_MODE_EVENT,
  type FloatingApprovalAction, type FloatingDisplayMode,  type FloatingNotifications,
} from '../interface/floating/floating-display'
import { FLOATING_WINDOW_CONTROL_EVENT, FLOATING_WINDOW_ERROR_EVENT, FLOATING_WINDOW_WORKBENCH_EVENT,
  type FloatingSessionAction, type FloatingWindowProjection } from '../interface/floating/floating-window'

const controls = useProductControls();
const application = useApplicationHost();
provideProductContext(controls);
const workspaceResources = useWorkspaceResources();
const {
  applicationSnapshot,
  showApplicationSystem,
  activePage,
  activeSettingsTab,
  settings,
  runtimeState,
  dsh,
  openDshConsole,
  fullAccess, permissionsEnabled, permissionsBusy, setFullAccess,
  lastError,
  notice,
  noticeVisible,
  systemNoticeId,
  runtimeAction,
  compactSession,
  clearSession,
  setReasoningMode,
  setNotice,
  workbenchModel,
  decideDshApproval,
  approvalError,
  floatingModel,
  floatingSessionAction,
} = controls;
const desktop = desktopPort();
function showFloatingOrb() {
  void desktop.floatingWindow?.({ kind: 'enter_floating' }).catch(error => {
    setNotice(error instanceof Error ? error.message : '悬浮球暂时无法打开。', true)
  })
}
const expandAnifLiveTtsCard = ref(false) // expandAnifLiveTtsCard（从音色设置跳转时展开本地合成卡片）。
const operations = computed(() => [
  ...(controls.voice.runtimeOperations?.value ?? []),
  ...(applicationSnapshot.value?.runtime_operations ?? []),
  ...(application.runtimeOperations?.value ?? []),
]);
const noticeOperations = computed(() => operations.value.filter(operation =>
  !['reasoning_mode', 'session'].includes(operation.target))); // noticeOperations（通用操作提示列表）：排除主界面已显示状态的运行模式切换、会话重置与清除。
const floatingUnlisteners: Array<() => void> = [];
let disposed = false;
function subscribeFloating<T>(name: string, handler: (payload: T) => void) {
  void desktop.listen?.<T>(name, event => { if (!disposed) handler(event.payload); })
    .then(unlisten => { if (disposed) unlisten(); else floatingUnlisteners.push(unlisten); }).catch(() => undefined);
}
if (desktop.available && desktop.listen) {
  subscribeFloating<string>(FLOATING_WINDOW_ERROR_EVENT, value => { setNotice(value, true); lastError.value = value; });
  subscribeFloating<FloatingSessionAction>(FLOATING_WINDOW_CONTROL_EVENT, action => {
    if (action === 'silence' || action === 'start') floatingSessionAction(action);
  });
  subscribeFloating(FLOATING_WINDOW_WORKBENCH_EVENT, () => { activePage.value = 'home'; });
}
// 主工作台持有唯一语音实时连接，子窗口只接收原生宿主的展示请求。
const displayMode = ref<FloatingDisplayMode | null>(null)
const surface = computed(() => displayMode.value?.enabled ? 'floating' : activePage.value)
const display = useDisplaySession(surface, receipt => controls.voice.reportFloatingDisplay(receipt))
const { measure, candidate, card } = display
const preview = ref<Preview|null>(null)
const jump = ref('')
const fading = ref(false)
function watchNotice(source: () => number | undefined, text: string) {
  watch([surface, source], ([page, id], previous, cleanup) => {
    if (page !== 'settings' || !id || previous[1] === id) return
    jump.value = text
    fading.value = false
    const fade = setTimeout(() => { if (jump.value === text) fading.value = true }, NOTICE_DISPLAY_MS)
    const end = setTimeout(() => { if (jump.value === text) jump.value = '' }, NOTICE_DISPLAY_MS + NOTICE_FADE_MS)
    cleanup(() => {
      clearTimeout(fade)
      clearTimeout(end)
      if (jump.value === text) jump.value = ''
    })
  })
}
watchNotice(() => card.value?.id, '有新的展示内容，点击查看')
watchNotice(() => preview.value?.id, '正在操作设备，点击查看')
const recordingShortcut = ref(false)
const ownsInteraction = computed(() => {
  const devices = controls.voice.devices.value
  if (applicationSnapshot.value?.remote_mode) return Boolean(devices?.self_device_id
    && devices.voice_device_id === devices.self_device_id)
  return !devices?.voice_device_id || devices.voice_device_id === (devices.self_device_id || devices.server_device_id)
}) // ownsInteraction（本窗口所属设备持有当前语音交互权）。
const selectionBinding = createSelectionBinding(
  scope => desktop.floatingWindow?.({ kind: 'selection_scope', ...scope }) ?? Promise.reject(new Error('桌面框选接口不可用。')),
  message => { if (!disposed) setNotice(message, true) },
)
const selectionAvailability = computed(() => {
  if (recordingShortcut.value) return '录制期间暂停框选。'
  if (controls.voice.connection.value !== 'connected') return '等待语音服务连接后启用框选。'
  if (!ownsInteraction.value) return '当前语音交互权属于另一台设备。'
  if (!controls.voice.listening.value) return '监听已关闭，开启监听后可使用主动输入。'
  if (!controls.voice.selectionConversation.value) return '正在等待当前会话就绪。'
  const { phase, message } = selectionBinding.state.value
  if (phase === 'failed') return `框选尚未启用，${message}`
  return phase === 'ready' ? (controls.selectionImagesAvailable.value ? '双击发送选区，第二次按住说话或拖选截图。' : '双击发送文字，第二次按住说话。屏幕图像当前不可用。') : '正在启用框选快捷键…'
})
async function setShortcutRecording(active: boolean) {
  if (disposed) return
  recordingShortcut.value = active
  await selectionBinding.settled()
}
async function retrySelectionBinding() { await selectionBinding.retry() }
onBeforeUnmount(() => selectionBinding.dispose())
if (desktop.available && desktop.floatingWindow && desktop.listen) {
  const invokeWindow = desktop.floatingWindow
  const voice = controls.voice
  watch(voice.selectionFailure, failure => {
    if (failure) setNotice(failure.message, true)
  })
  const selectionConversation = computed(() => {
    return voice.listening.value && !recordingShortcut.value && displayMode.value !== null && voice.connection.value === 'connected'
      && ownsInteraction.value
      ? voice.selectionConversation.value : null
  })
  watch([displayMode, selectionConversation, () => settings.screen_capture?.global_max_edge, controls.selectionImagesAvailable], ([mode, conversation, edge, pictures]) => {
    void selectionBinding.update(mode
      ? { generation: mode.generation, conversation, pictures: pictures === true, max_edge: edge ?? 1920 } : undefined).catch(() => undefined)
  }, { immediate: true, flush: 'sync' })
  onBeforeUnmount(() => {
    const mode = displayMode.value
    if (mode) void invokeWindow({ kind: 'selection_scope', generation: mode.generation,
      conversation: null, max_edge: settings.screen_capture?.global_max_edge ?? 1920 }).catch(() => undefined)
  })
  subscribeFloating<Record<string, unknown>>('asonai:text-selection', payload => {
    // 进入录制会解除原生绑定。旧绑定的结束通知仍须交还同一连接。
    const cleanup = (payload.stage === 'cancel' || payload.stage === 'abort') && voice.listening.value
    const current = cleanup ? voice.selectionConversation.value : selectionConversation.value
    if (!current || payload.conversation_id !== current
      || payload.generation !== displayMode.value?.generation) return
    if (!voice.sendTextSelection(payload)) setNotice('连接不可用，文字未提交。', true)
  })
  subscribeFloating<Record<string, unknown>>('asonai:region-selection', payload => {
    const current = payload.stage === 'abort' && voice.listening.value
      ? voice.selectionConversation.value : selectionConversation.value
    if (!current || payload.conversation_id !== current
      || payload.generation !== displayMode.value?.generation) return
    if (!voice.sendRegionSelection(payload)) setNotice('语音连接不可用，框选未提交。', true)
  })
  subscribeFloating<{ generation: number; conversation_id: string; message: string }>('asonai:selection-stopped', payload => {
    if (selectionConversation.value && payload.conversation_id === selectionConversation.value
      && payload.generation === displayMode.value?.generation) selectionBinding.interrupted(payload.message)
  })
  let invalidating: Promise<FloatingDisplayMode> | undefined
  function acceptDisplayMode(value: FloatingDisplayMode) {
    if (!disposed && value.generation >= (displayMode.value?.generation ?? 0)
      && (value.generation !== displayMode.value?.generation || value.enabled !== displayMode.value?.enabled)) {
      displayMode.value = value
    }
  }
  void desktop.listen<FloatingDisplayMode>(FLOATING_MODE_EVENT, event => acceptDisplayMode(event.payload))
    .then(async unlisten => {
      if (disposed) { unlisten(); return }
      floatingUnlisteners.push(unlisten)
      acceptDisplayMode(await invokeWindow<FloatingDisplayMode>({ kind: 'mode_status' }))
    }).catch(() => undefined)
  subscribeFloating<{generation:number;id:number;state:string}>('asonai:projection', value => {
    if (surface.value === 'floating' && displayMode.value?.generation === value.generation) display.event(value.id,value.state)
  })
  subscribeFloating<(Preview & {closed?:boolean})|null>('asonai:window-preview', value => {
    if (value?.closed) {
      if (preview.value?.id === value.id) preview.value = null
      return
    }
    preview.value = value && ownsInteraction.value ? {...value,device:devices.name(value.device)} : null
  })
  watch([surface,preview], ([where,item]) => {
    if(item) void invokeWindow({kind:'preview_visibility',id:item.id,visible:where!=='settings'}).catch(()=>{})
  })
  const trace = computed(() => workbenchModel.value.shadow.trace)
  const approvals = computed(() => pendingApprovals(trace.value))
  const busy = computed(() => Boolean(workbenchModel.value.shadow.approvalBusy))
  const continuous = computed(() => Boolean(workbenchModel.value.shadow.approvalWindowActive))
  const notifications = computed<FloatingNotifications>(() => {
    const pending = voice.connection.value === 'connected' ? approvals.value.slice(0, 8) : []
    const error = approvalError.value
    return {
      card: card.value, preview:preview.value,
      approvals: pending,
      busy: busy.value && pending.length > 0,
      continuous: continuous.value && pending.length > 0,
      error: error && pending.some(item => item.approvalId === error.approvalId && item.runSeq === error.runSeq)
        ? { ...error, text: Array.from(error.text).slice(0, 1000).join('') } : null,
      message: systemNoticeId.value !== null && notice.value
        ? { id: systemNoticeId.value, text: notice.value, fading: !noticeVisible.value }
        : null,
    }
  })
  let notificationRevision = 0
  let notificationSync = Promise.resolve()
  watch([displayMode, notifications], ([mode, value]) => {
    const revision = ++notificationRevision
    if (!mode?.enabled) return
    notificationSync = notificationSync.then(async () => {
      if (disposed || revision !== notificationRevision) return
      await invokeWindow({ kind: 'set_notifications', generation: mode.generation, notifications: value })
    }).catch(error => {
      if (!disposed && displayMode.value?.generation === mode.generation && revision === notificationRevision) {
        lastError.value = error instanceof Error ? error.message : String(error)
      }
    })
  }, { immediate: true })
  subscribeFloating<FloatingApprovalAction>(FLOATING_APPROVAL_EVENT, action => {
    if (!displayMode.value?.enabled || displayMode.value.generation !== action.generation || voice.connection.value !== 'connected') return
    if (!notifications.value.approvals.some(item => item.approvalId === action.approval_id && item.runSeq === action.run_seq)) return
    if (action.decision === 'allowed-until-silence' && !notifications.value.continuous) return
    void decideDshApproval(action.approval_id, action.run_seq, action.decision)
  })
  watch([displayMode, voice.connection, () => applicationSnapshot.value?.remote_mode, ownsInteraction,
    () => voice.devices.value?.interaction_generation], async ([, connection, remote, owns, interaction], previous) => {
    const lostConnection = previous?.[1] === 'connected' && connection !== 'connected'
    const switchedToRemote = remote === true && previous?.[2] !== true
    const switchedInteraction = previous?.[4] !== undefined && interaction !== previous[4]
    if ((lostConnection || switchedToRemote || switchedInteraction) && displayMode.value && !invalidating) {
      preview.value = null
      display.reset()
      const pending = invokeWindow<FloatingDisplayMode>({ kind: 'invalidate_display' })
      invalidating = pending
      try { acceptDisplayMode(await pending) } catch { /* 宿主正在退出。 */ }
      finally { if (invalidating === pending) invalidating = undefined }
    }
    if (!owns || connection !== 'connected') return
    if (invalidating) {
      try { await invalidating } catch { return }
    }
    if (!disposed && voice.connection.value === 'connected' && displayMode.value && ownsInteraction.value) {
      voice.setFloatingDisplayMode({generation:display.generation.value,selection_generation:displayMode.value.generation})
    }
  }, { immediate: true, flush: 'sync' })
  watch(voice.floatingDisplayDelivery, delivery => {
    if (delivery && ownsInteraction.value && voice.connection.value === 'connected') void display.receive(delivery)
  }, { flush: 'sync' })
}
onBeforeUnmount(() => { disposed = true; floatingUnlisteners.forEach(unlisten => unlisten()); });
let stopRemoteClientRuntime: (() => void) | null = null
watch(() => applicationSnapshot.value?.remote_mode === true, remote => {
  if (remote && stopRemoteClientRuntime === null) {
    stopRemoteClientRuntime = startRemoteClientRuntimeSupervisor()
  } else if (!remote && stopRemoteClientRuntime !== null) {
    stopRemoteClientRuntime()
    stopRemoteClientRuntime = null
  }
}, { immediate: true })
onBeforeUnmount(() => { stopRemoteClientRuntime?.(); stopRemoteClientRuntime = null })
// floatingModel（悬浮窗投影）：语音快照包含字幕，仍由主页面独占真实会话。
let floatingLatestModel: FloatingWindowProjection | null = null;
let floatingPublishTimer: ReturnType<typeof setTimeout> | undefined;
let floatingPublishing = false;
let floatingPublishAt = 0;
let floatingPublishFailed = false;
let lastPublishedFloatingModel: FloatingWindowProjection | null = null;
const floatingWatchSources = [
  () => floatingModel.value.state, () => floatingModel.value.sessionActive,
  () => floatingModel.value.silenced, () => floatingModel.value.canControl,
  () => floatingModel.value.caption,
  ...Array.from({ length: 5 }, (_, index) => () => floatingModel.value.audioLevels[index] ?? 0),
];
function publishFloatingModel() {
  const latest = floatingLatestModel;
  if (disposed || !latest || latest === lastPublishedFloatingModel || !desktop.publishFloatingModel || floatingPublishing) return;
  const now = performance.now();
  if (now < floatingPublishAt) {
    scheduleFloatingPublish(floatingPublishAt - now);
    return;
  }
  if (floatingPublishTimer !== undefined) {
    clearTimeout(floatingPublishTimer);
    floatingPublishTimer = undefined;
  }
  floatingPublishAt = now + 1000 / 60; // 合并音量事件，最多每秒发送 60 次；隐藏的工作台仍会补送最后一个状态。
  floatingPublishing = true;
  void desktop.publishFloatingModel(latest).then(() => {
    lastPublishedFloatingModel = latest;
    floatingPublishFailed = false;
  }, (error: unknown) => {
    if (!floatingPublishFailed) lastError.value = error instanceof Error ? error.message : '悬浮窗状态同步失败。';
    floatingPublishFailed = true;
    floatingPublishAt = performance.now() + 1000;
  }).finally(() => {
    floatingPublishing = false;
    publishFloatingModel();
  });
}
function scheduleFloatingPublish(delay: number) {
  if (floatingPublishTimer !== undefined) return;
  floatingPublishTimer = setTimeout(() => {
    floatingPublishTimer = undefined;
    publishFloatingModel();
  }, delay);
}
if (desktop.available && desktop.publishFloatingModel) {
  watch(floatingWatchSources, () => {
    floatingLatestModel = { ...floatingModel.value, audioLevels: [...floatingModel.value.audioLevels] };
    publishFloatingModel();
  }, { immediate: true, flush: 'post' });
  onBeforeUnmount(() => {
    if (floatingPublishTimer !== undefined) clearTimeout(floatingPublishTimer);
  });
}
// resourceMaintenance（资源维护）：服务停机不等于应用退出，组件操作和下载进度继续可用。
const resourceMaintenance = computed(() => workspaceResources.startingResources.value.size > 0
  || application.recovery?.value?.suspended || application.runtimeOperations?.value.some(row => row.state === 'running')
  || workspaceResources.resourceJobs.value.some(job => !['complete', 'completed', 'failed', 'cancelled', 'canceled'].includes(job.state)));
// failureMessage（故障摘要）：未完成初始化时，以所属组件的启动错误为准。
const failureMessage = computed(() => {
  const failure = applicationSnapshot.value?.components.find(row =>
    ['setup', 'web', 'voice'].includes(row.id) && row.state === 'failed')
  const rows = (applicationSnapshot.value?.unavailable_capabilities ?? [])
    .filter(row => row.blocking && !['READY', 'RUNNING', 'STREAMING', 'CONNECTED', 'DISABLED', 'STARTING', 'LOADING', 'WAITING', 'CONNECTING', 'RETRYING'].includes(row.state))
  if (failure?.phase) return `${failure.name}：${failure.error || failure.phase}`
  if (rows.length) return `语音能力暂不可用：${rows.map(row => row.label).join('、')}。请查看对应组件的故障详情。`
  const voice = applicationSnapshot.value?.components.find(row => row.id === 'voice')
  if (voice?.error) return `${voice.name}：${voice.error}`
  const component = applicationSnapshot.value?.components.find(row => row.state === 'failed')
  return component ? `${component.name}：${component.error || component.phase}` : '语音服务尚未就绪，请查看本地组件。'
});
function nativeAction(action: () => Promise<void>) {
  void action().catch((error) => {
    lastError.value = String(error);
  });
}
function openAnifLiveComponentCard() {
  expandAnifLiveTtsCard.value = true
  activeSettingsTab.value = 'compute'
}
function setSettingsTab(section: DesktopSettingsSection) {
  activeSettingsTab.value = section
  if (section !== 'compute') expandAnifLiveTtsCard.value = false
}
function exportLogs() {
  void desktop.exportLogs().then(path => {
    if (path) setNotice('日志压缩包已保存到所选文件夹。');
  }).catch(error => {
    lastError.value = String(error);
  });
}
</script>
<template>
  <!-- 桌面应用退出只接受原生退出事件，后台服务停止不能触发不可恢复的退出动画。 -->
  <ApplicationMotion v-slot="{ entering, exiting }" :blocked="application.overlay.value && !resourceMaintenance" :stopping="!desktop.available && !resourceMaintenance && Boolean(applicationSnapshot?.stopping || ['stopping', 'stopped'].includes(applicationSnapshot?.state ?? ''))">
  <AppFrame
    :runtime="runtimeState"
  >
    <template #banner>
      <div
        v-if="!applicationSnapshot?.remote_mode && (applicationSnapshot?.state === 'degraded' || application.runtimeFailure.value)"
        class="application-degraded"
        role="status"
      >
        <span>{{
          application.runtimeFailure.value
            ? failureMessage
            : "部分组件暂不可用，核心语音功能仍可使用。"
        }}</span><button @click="showApplicationSystem">查看本地组件</button>
      </div>
    </template>
    <Workbench
      v-show="activePage === 'home'"
      :model="workbenchModel"
      :remote-mode="applicationSnapshot?.remote_mode === true"
      :console-enabled="dsh.state === 'ready'"
      :console-label="dsh.state === 'starting' ? '代理启动中' : '代理控制台'"
      :full-access="fullAccess" :permissions-enabled="permissionsEnabled" :permissions-busy="permissionsBusy"
      @settings="activePage = 'settings'"
      @console="openDshConsole"
      @permissions="setFullAccess"
      :floating-available="desktop.available && !!desktop.floatingWindow"
      @floating="showFloatingOrb"
      @silence="floatingSessionAction($event ? 'silence' : 'start')"
      @dialogue="controls.voice.setDialogue({ mode: $event })"
      @action="runtimeAction"
      @compact="compactSession"
      @clear="clearSession"
      @mode="setReasoningMode"
      @root-wake="controls.voice.setRootExchangeWake($event)"
      @approval="decideDshApproval"
    >
      <template #display>
        <WorkbenchDisplay v-if="surface === 'home'" :card="card" :preview="preview" @state="display.event" />
      </template>
    </Workbench>
    <div v-if="candidate" ref="measure" aria-hidden="true" class="work-measure"><FloatingDisplayDocument :document="candidate" /></div>
    <SettingsFrame :key="devices.ownerKey.value"
      v-show="activePage === 'settings'"
      :section="activeSettingsTab"
      :desktop="desktop.available"
      @back="activePage = 'home'"
      @logs="exportLogs"
      @exit="nativeAction(desktop.exit)"
      @section="setSettingsTab"
    >
      <template #warnings
        ><div v-if="settings.warnings.length" class="model-safety">
          <span>!</span>
          <p>{{ settings.warnings.join(" ") }}</p>
        </div></template
      >
      <article class="settings-panel panel" :class="`settings-panel-${activeSettingsTab}`">
        <WakeSettings v-if="activeSettingsTab === 'wake'" />
        <PersonaSettings v-if="activeSettingsTab === 'persona'" />
        <TtsSettings :key="devices.ownerKey.value" v-if="activeSettingsTab === 'tts'" @open-aniflive-components="openAnifLiveComponentCard" />
        <SpeakerSettings v-if="activeSettingsTab === 'speaker'" />
        <HotwordSettings v-if="activeSettingsTab === 'speaker'" />
        <ResponseLatencyPanel v-if="activeSettingsTab === 'latency'"
          :snapshot="controls.voice.responseLatency.value"
          :connected="controls.voice.connection.value === 'connected'"
          :active="controls.voice.listening.value && controls.voice.inputOwner.value === 'asr'" />
        <WakeTasksSettings v-if="activeSettingsTab === 'wakes'" />
        <ComputeSettings v-if="activeSettingsTab === 'compute' || activeSettingsTab === 'system'" :resource-controller="workspaceResources" :operations="operations" :expand-anif-live-tts="expandAnifLiveTtsCard" />
        <WorkspaceSettings v-if="activeSettingsTab === 'workspace'" :controller="workspaceResources" @open-settings="setSettingsTab" />
        <ShortcutSettings v-if="activePage === 'settings' && activeSettingsTab === 'shortcuts'" :set-recording="setShortcutRecording"
          :availability="selectionAvailability" :binding-phase="selectionBinding.state.value.phase"
          :retry-binding="selectionBinding.state.value.phase === 'failed' ? retrySelectionBinding : undefined" />
        <DeviceSettings v-if="activeSettingsTab === 'devices'" @notice="setNotice" /></article
    ></SettingsFrame>
    <template #overlays>
      <LanVersionDialog />
      <div class="notification-stack">
      <NoticeMessage v-if="jump" class="save-notice" :text="jump" :fading="fading">
        <button class="display-jump" :aria-label="jump" @click="activePage = 'home'">→</button>
      </NoticeMessage>
      <OperationNotice :operations="noticeOperations" :retryable="Boolean(application.recovery?.value?.suspended && application.recovery?.value?.operation?.state === 'failed')" @retry="nativeAction(async () => { await application.recover?.() })" />
      <Transition name="save-notice"
        ><div v-if="lastError" class="save-notice error-notice" role="alert">
          <span>!</span>{{ lastError
          }}<button aria-label="关闭错误" @click="lastError = ''">×</button>
        </div></Transition
      >
      <Transition name="save-notice"
        ><NoticeMessage
          v-if="notice"
          class="save-notice"
          :fading="!noticeVisible"
          :text="notice"
        >
          <button aria-label="关闭提示" @click="setNotice('')">×</button>
        </NoticeMessage></Transition
      >
      </div>
      <ApplicationStartup v-if="!resourceMaintenance || entering || exiting" :entering="entering" :exiting="exiting" /></template>
  </AppFrame>
  </ApplicationMotion>
</template>

<style>
.work-measure {position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;box-sizing:border-box;width:256px;padding:11px 12px;--display-font-size:var(--display-selected-font,var(--font-section))}
.display-jump::after {content:'';position:absolute;inset:0}
.save-notice:has(.display-jump){position:relative;cursor:pointer}
</style>
