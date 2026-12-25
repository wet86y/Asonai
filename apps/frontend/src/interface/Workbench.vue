<script setup lang="ts">
import ApprovalActions from './ApprovalActions.vue';
import AgentProgress from './AgentProgress.vue';
import { pendingApprovals, type ApprovalDecision } from './approval';
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from "vue";
import type { WorkbenchModel } from "./workbench";
import type { ImageAttachment, ReasoningMode, ResponseLatencySnapshot } from "../types";
import UiButton from "./UiButton.vue";
import ConversationMessage from "./ConversationMessage.vue";
import CaptureImageViewer from './CaptureImageViewer.vue';
import { captureGalleryKey } from './capture-gallery';
import VoiceOrb from "./VoiceOrb.vue";
import ResponseLatencyPanel from "./ResponseLatencyPanel.vue";
const latencyOpen = ref(false); // 延迟监控弹窗是否展开
const props = defineProps<{
  model: WorkbenchModel; // model（工作台呈现数据）。
  latencyMonitor?: { snapshot: ResponseLatencySnapshot | null; connected: boolean; active: boolean }; // 延迟快照、连接与会话状态
  remoteMode?: boolean; // remoteMode（已保存的远程配对运行模式）。
  consoleEnabled?: boolean; // consoleEnabled（代理控制台是否可用）。
  consoleLabel?: string; // consoleLabel（代理控制台按钮文案）。
  fullAccess?: boolean | null; // fullAccess（当前根完全权限），null 表示未知。
  permissionsEnabled?: boolean; // 权限已知且业务通道可写。
  permissionsBusy?: boolean; // 权限提交中。
}>();
// initialMessageKeys（进入工作台时已有记录）：历史消息不重新播放逐字动效。
const initialMessageKeys = new Set(props.model.conversation.map(entry => entry.key));
const conversationImages = computed(() => props.model.conversation.flatMap(entry => entry.attachments ?? [])); // conversationImages（按消息顺序收录的会话图片）。
const selectedImage = ref<ImageAttachment | null>(null); // selectedImage（本次点击打开的图片）：不依赖气泡的临时生命周期。
provide(captureGalleryKey, image => { selectedImage.value = image; });
// presentedConversation（统一气泡列表）：识别稿与最终记录在同一组键控组件内接续。
const presentedConversation = computed(() => {
  if (!props.model.partial) return props.model.conversation;
  const key = props.model.partialKey || "live-user";
  const index = props.model.conversation.findIndex(entry => entry.key === key && entry.role === "user");
  const draft: WorkbenchModel["conversation"][number] = {
    key,
    role: "user",
    manualText: props.model.conversation[index]?.manualText,
    text: props.model.partial,
    time: index >= 0 ? props.model.conversation[index].time : "本轮",
    status: ["正在识别", props.model.conversation[index]?.manualStatus].filter(Boolean).join(" · "),
    partial: true,
  };
  return index < 0
    ? [...props.model.conversation, draft]
    : props.model.conversation.map((entry, position) => position === index ? draft : entry);
});
const emit = defineEmits<{
  action: [];
  silence: [value: boolean];
  dialogue: [value: 'continuous' | 'wake'];
  compact: [];
  clear: []; // clear（归档旧会话并开启全新会话）。
  rootWake: [enabled: boolean];
  mode: [value: ReasoningMode]; // mode（切换运行模式）。
  settings: []; // settings（打开设置页面）。
  console: []; // console（打开代理控制台）。
  permissions: [fullAccess: boolean]; // 修改当前根的执行权限。
  approval: [approvalId: string, runSeq: number, decision: ApprovalDecision];
}>();
const conversation = ref<HTMLElement | null>(null);
const sessionMenu = ref<HTMLDetailsElement | null>(null);
function closeSessionMenu(restoreFocus = false) {
  const menu = sessionMenu.value;
  if (!menu?.open) return;
  menu.open = false;
  if (restoreFocus) menu.querySelector('summary')?.focus();
}
function leaveSessionMenu(event: FocusEvent) {
  if (!sessionMenu.value?.contains(event.relatedTarget as Node | null)) closeSessionMenu();
}
const conversationStream = ref<HTMLElement | null>(null); // conversationStream（气泡内容容器）：观察内容高度而非只观察视口。
const trace = ref<HTMLElement | null>(null);
const pendingApproval = computed(() => pendingApprovals(props.model.shadow.trace)[0]);
const voiceColumn = ref<HTMLElement | null>(null);
const sessionActionLabel = computed(() => props.model.sessionOperation === 'compact' ? '会话压缩中'
  : props.model.sessionOperation === 'clear' ? '会话清除中' : props.model.action);
const sessionActive = computed(() => props.model.sessionActive ?? ['listening', 'thinking', 'speaking'].includes(props.model.state));
const runtimeLabels: Record<string, string> = { // runtimeLabels（运行状态的中文名称）。
  standby: '等待中', listening: '聆听中', thinking: '思考中', speaking: '说话中', offline: '已关闭', error: '需检查',
};
const power = computed(() => props.model.power ?? sessionActive.value);
const runtimeLabel = computed(() => props.model.power === false ? '已关闭'
  : props.model.silenced && props.model.state === 'speaking' ? '静默中，正在播完当前回复'
  : props.model.silenced ? props.model.dialogueMode === 'wake' ? '等待唤醒' : '静默待机'
  : props.model.power && sessionActive.value && props.model.state === 'standby' ? '正在聆听'
  : runtimeLabels[props.model.state] || '等待中');
const latencyLabel = computed(() => props.model.latency.replace(/\bms\b/g, '毫秒'));
const layoutAnimations = new Set<Animation>(); // layoutAnimations（当前启动或停止的布局动画）。
let motionGeneration = 0; // motionGeneration（动效代次）：快速连续点击时取消过期动画。

function cancelLayoutAnimations() {
  layoutAnimations.forEach(animation => animation.cancel());
  layoutAnimations.clear();
}
watch(sessionActive, async () => {
  const generation = ++motionGeneration;
  const elements = [...(voiceColumn.value?.querySelectorAll<HTMLElement>('.voice-session-action, .metric-card, .voice-presentation, .voice-orb, .orb-ring') || [])];
  const before = elements.map(element => element.getBoundingClientRect());
  const widths = elements.map(element => getComputedStyle(element).width);
  cancelLayoutAnimations();
  await nextTick();
  if (generation !== motionGeneration || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  // FLIP（先记录旧位置，再计算新位置并插值）：使用同一个按钮下移、还原，保留键盘焦点。
  elements.forEach((element, index) => {
    if (!element.isConnected || typeof element.animate !== 'function') return;
    const after = element.getBoundingClientRect();
    const source = before[index];
    const presentation = element.classList.contains('voice-presentation');
    const shape = element.matches('.voice-orb, .orb-ring');
    const x = source.x - after.x;
    const y = presentation ? source.y + source.height / 2 - after.y - after.height / 2 : source.y - after.y;
    const sizing = element.classList.contains('voice-session-action');
    // 主体和两层轮廓同速放大、还原，避免启动时先出现大轮廓。
    const animation = element.animate(shape ? [
      { width: widths[index] }, { width: getComputedStyle(element).width },
    ] : [
      { transform: `translate(${x}px, ${y}px)`, ...(sizing ? { width: `${source.width}px` } : {}) },
      { transform: 'translate(0, 0)', ...(sizing ? { width: `${after.width}px` } : {}) },
    ], { duration: 440, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    layoutAnimations.add(animation);
    animation.onfinish = () => layoutAnimations.delete(animation);
  });
});
const followConversation = ref(true),
  followTrace = ref(true);
let observer: ResizeObserver | null = null;
let scrollFrame: number | undefined; // scrollFrame（当前待执行的滚动帧）：同帧文字与尺寸变化只滚动一次。
let conversationScrollPending = false, traceScrollPending = false;
function atTail(element: HTMLElement | null) {
  return (
    !element ||
    element.scrollHeight - element.clientHeight - element.scrollTop < 30
  );
}
function scrollToTail(element: HTMLElement | null, follow: boolean) {
  if (!follow || !element) return;
  const top = Math.max(0, element.scrollHeight - element.clientHeight);
  if (element.scrollTop !== top) element.scrollTop = top;
}
function flushScroll() {
  scrollFrame = undefined;
  if (conversationScrollPending) scrollToTail(conversation.value, followConversation.value);
  if (traceScrollPending) scrollToTail(trace.value, followTrace.value);
  conversationScrollPending = traceScrollPending = false;
}
function scheduleScroll(target: "conversation" | "trace") {
  const element = target === "conversation" ? conversation.value : trace.value;
  const follow = target === "conversation" ? followConversation.value : followTrace.value;
  if (!follow || !element || element.scrollTop === Math.max(0, element.scrollHeight - element.clientHeight)) return;
  if (target === "conversation") conversationScrollPending = true;
  else traceScrollPending = true;
  if (scrollFrame !== undefined) return;
  if (typeof requestAnimationFrame === "function") scrollFrame = requestAnimationFrame(flushScroll);
  else flushScroll();
}
// 只跟随条目身份和正文变化；结算状态、播放变色或后台协作更新不强制滚动会话。
watch(
  () => JSON.stringify(presentedConversation.value.map(entry => [entry.key, entry.text])),
  () => scheduleScroll("conversation"),
  { flush: "post" },
);
watch(
  () => props.model.shadow.trace,
  () => { if (!pendingApproval.value) scheduleScroll("trace"); },
  { deep: true, flush: "post" },
);
onMounted(() => {
  scrollToTail(conversation.value, followConversation.value);
  scrollToTail(trace.value, followTrace.value);
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        scheduleScroll(entry.target === conversation.value || entry.target === conversationStream.value ? "conversation" : "trace");
      }
    });
    if (conversation.value) observer.observe(conversation.value);
    if (conversationStream.value) observer.observe(conversationStream.value);
    if (trace.value) {
      observer.observe(trace.value);
      if (trace.value.firstElementChild) observer.observe(trace.value.firstElementChild);
    }
  }
});
onBeforeUnmount(() => {
  observer?.disconnect();
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
  motionGeneration += 1;
  cancelLayoutAnimations();
});
</script>
<template>
  <section class="workbench" aria-label="语音工作台">
    <aside class="shadow-column panel" aria-labelledby="shadow-panel-title">
      <header class="column-heading">
        <h2 id="shadow-panel-title" class="panel-kicker">后台协作</h2>
        <span class="shadow-status" role="status">{{ model.shadow.status }}</span>
      </header>
      <div class="shadow-regions">
      <section class="trace-section shadow-region">
        <header class="shadow-region-heading">
          <span>运行轨迹</span>
        </header>
        <div
          ref="trace"
          class="shadow-trace-box"
          @scroll="followTrace = atTail(trace)"
        >
          <p v-if="!model.shadow.trace.length" class="shadow-region-placeholder">
            {{ model.shadow.status === "运行中" ? "等待后台执行输出" : "后台运行后，执行过程会显示在这里" }}
          </p>
          <div v-else-if="pendingApproval" class="trace-permission-content" role="alert">
            <strong>动作询问</strong>
            <p class="trace-current-text">{{ pendingApproval.text }}</p>
          </div>
          <div v-else class="trace-activity-list">
            <details v-for="(item, index) in model.shadow.trace" :key="item.key" class="trace-activity" :open="index === model.shadow.trace.length - 1">
              <summary class="trace-current-heading"><i class="trace-current-mark" aria-hidden="true"></i><strong>{{ item.title }}</strong><small>{{ item.status }}</small></summary>
              <p v-if="item.text" class="trace-current-text">{{ item.text }}</p>
              <small class="trace-activity-time">{{ item.time }}</small>
            </details>
          </div>
        </div>
        <ApprovalActions v-if="pendingApproval" :busy="!!model.shadow.approvalBusy"
          :proposal="true" :continuous="false"
          @decide="emit('approval', pendingApproval.approvalId, pendingApproval.runSeq, $event)" />
      </section>
      <section class="shadow-event shadow-region">
        <header class="shadow-region-heading"><span>最新进展</span></header>
        <AgentProgress :shadow="model.shadow" />
      </section>
      </div>
      <footer class="shadow-panel-footer">
        <div class="panel-resource-footer">
          <span
            >上下文 <strong>{{ model.shadow.context }}</strong></span
          ><span
            >缓存命中 <strong>{{ model.shadow.cache }}</strong></span
          >
        </div>
        <div class="shadow-footer-controls">
        <button
          type="button"
          class="outline-button console-button"
          title="在浏览器中打开 DSH（代理执行宿主）控制台"
          :disabled="!consoleEnabled"
          @click="emit('console')"
        >
          <span>{{ consoleLabel || '代理控制台' }}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M7 7h10v10" /></svg>
        </button>
        <button type="button" class="root-permission-switch" role="switch" aria-label="完全权限"
          :aria-checked="fullAccess === true" :aria-busy="permissionsBusy === true"
          :disabled="!permissionsEnabled || permissionsBusy"
          :title="permissionsBusy ? '正在同步根权限' : fullAccess == null ? '根会话建立并同步权限后可切换' : fullAccess ? '完全权限，关闭后命令和文件恢复工作区沙箱' : '开启后解除命令和文件的工作区沙箱，电脑控制沿用当前系统身份'"
          @click="emit('permissions', fullAccess !== true)">
          <span>{{ permissionsBusy ? '同步中' : '完全权限' }}</span><i :class="{ enabled: fullAccess === true, unknown: fullAccess == null }" aria-hidden="true"></i>
        </button>
        </div>
      </footer>
    </aside>
    <section ref="voiceColumn" class="system-column panel" :class="{ 'session-active': sessionActive, 'fixed-inference': model.modeVisible === false }" :data-voice-state="model.state" aria-labelledby="voice-panel-title">
      <header class="voice-heading">
        <div class="voice-heading-row">
          <h2 id="voice-panel-title" class="panel-kicker">语音助手</h2>
          <div class="voice-heading-actions">
            <span class="status-pill">{{
              remoteMode ? "远程配对" : model.state === "offline"
                ? "离线"
                : model.state === "error"
                  ? "需检查"
                  : "本机运行"
            }}</span>
            <button
              type="button"
              class="workbench-settings-button compact-settings-button"
              aria-label="打开设置"
              title="打开设置"
              @click="emit('settings')"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 3-.7 2.4-2.4 1L3.8 6l-1.6 2.8 1.8 1.7v3l-1.8 1.7L3.8 18l2.1-.4 2.4 1L9 21h6l.7-2.4 2.4-1 2.1.4 1.6-2.8-1.8-1.7v-3l1.8-1.7L20.2 6l-2.1.4-2.4-1L15 3Z" /><circle cx="12" cy="12" r="3" /></svg>
              <span>设置</span>
            </button>
          </div>
        </div>
      </header>
      <div class="voice-focus">
        <div class="voice-presentation">
          <button type="button" class="workbench-orb" :aria-label="model.silenced ? '退出静默' : '进入静默'"
            :title="model.silenced ? '退出静默' : '进入静默'" :aria-pressed="!!model.silenced"
            :disabled="!power || !sessionActive" @click="emit('silence', !model.silenced)">
          <VoiceOrb :model="{ state: model.state, sessionActive, audioLevels: model.audioLevels ?? [0, 0, 0, 0, 0] }" />
          </button>
          <div class="voice-runtime-state" :class="`voice-state-${model.state}`" role="status" aria-live="polite" aria-atomic="true">
            <i></i><span>{{ runtimeLabel }}</span>
          </div>
          <div class="dialogue-modes" role="group" aria-label="对话模式">
            <button type="button" :aria-pressed="model.dialogueMode !== 'wake'" :disabled="model.modeDisabled"
              @click="emit('dialogue', 'continuous')">连续对话</button>
            <button type="button" :aria-pressed="model.dialogueMode === 'wake'" :disabled="model.modeDisabled"
              @click="emit('dialogue', 'wake')">唤醒对话</button>
          </div>
        </div>
        <div class="voice-controls">
          <UiButton class="voice-session-action" :class="{ 'power-on': power }" :aria-label="model.power === undefined ? sessionActionLabel : power ? '关闭语音助手' : '开启语音助手'"
            :title="model.power === undefined ? sessionActionLabel : power ? '关闭助手并中断运行' : '开启助手并继续任务'"
            :aria-pressed="power" :disabled="model.disabled" :busy="!power && Boolean(model.sessionOperation)" @click="emit('action')">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v8m-5.4-5a8.5 8.5 0 1 0 10.8 0"/></svg>
            <span class="sr-only">{{ sessionActionLabel }}</span>
          </UiButton>
          <details v-if="model.canReset" ref="sessionMenu" class="session-management"
            @keydown.esc.stop="closeSessionMenu(true)" @focusout="leaveSessionMenu">
            <summary class="outline-button"><i v-if="model.sessionOperation" class="voice-session-spinner" aria-hidden="true"></i>{{ model.sessionOperation ? sessionActionLabel : '会话管理' }}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 10 4-4 4 4" /></svg></summary>
            <div class="voice-session-options">
              <button type="button" class="ghost-action" :disabled="model.power === false || Boolean(model.sessionOperation)"
                title="压缩当前语音与关联根代理的历史，保留当前任务和转写" @click="closeSessionMenu(true); emit('compact')">压缩会话</button>
              <button type="button" class="ghost-action" :disabled="Boolean(model.sessionOperation)"
                title="结束本会话任务，归档正式对话并删除持续转写" @click="closeSessionMenu(true); emit('clear')">清除会话</button>
            </div>
          </details>
          <button type="button" class="metric-card" aria-haspopup="dialog"
            :aria-expanded="latencyOpen" @click="latencyOpen = true"
            :title="model.latencyPending ? '等待开始播报' : '从说完到开口的响应时间'"
          >
            <span>{{ model.latencyPending ? '延迟计时' : '首音延迟' }}</span><strong>{{ latencyLabel }}</strong>
            <small v-if="model.latencyPending && !sessionActive">等待开始播报</small>
          </button>
        </div>
      </div>
    </section>
    <section class="conversation-column panel" aria-labelledby="conversation-panel-title">
      <header class="column-heading">
        <h2 id="conversation-panel-title" class="panel-kicker">会话</h2>
        <button
          type="button"
          class="workbench-settings-button"
          aria-label="打开设置"
          title="打开设置"
          @click="emit('settings')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 3-.7 2.4-2.4 1L3.8 6l-1.6 2.8 1.8 1.7v3l-1.8 1.7L3.8 18l2.1-.4 2.4 1L9 21h6l.7-2.4 2.4-1 2.1.4 1.6-2.8-1.8-1.7v-3l1.8-1.7L20.2 6l-2.1.4-2.4-1L15 3Z" /><circle cx="12" cy="12" r="3" /></svg>
          <span>设置</span>
        </button>
      </header>
      <slot name="display" />
      <div
        ref="conversation"
        class="conversation-scroll"
        @scroll="followConversation = atTail(conversation)"
      >
        <div ref="conversationStream" class="conversation-stream">
          <div
            v-if="!model.conversation.length && !model.partial"
            class="conversation-empty"
          >
            <span>◌</span>
            <h3>今天，想聊些什么？</h3>
            <p>{{ !power ? '打开语音助手后即可继续。' : model.silenced ? '说出唤醒词，或轻点语音球。' : '直接说出你的想法。' }}</p>
          </div>
          <ConversationMessage
            v-for="entry in presentedConversation"
            :key="entry.key"
            :role="entry.role"
            :text="[entry.text, entry.manualText].filter(Boolean).join('\n\n')"
            :attachments="entry.attachments"
            :time="entry.time"
            :animate-on-mount="!initialMessageKeys.has(entry.key)"
            :status="entry.status"
            :speaking="entry.speaking"
            :delivered="entry.delivered"
            :partial="entry.partial"
          />
          <ConversationMessage
            v-if="model.thinking"
            role="assistant"
            text="正在准备回复"
            pending
          />
        </div>
      </div>
      <footer class="conversation-footer">
        <span class="footer-mic" :class="{ 'power-off': model.power === false, silenced: power && model.silenced }">
          <i></i>{{ model.power === false ? '助手已关闭' : model.silenced ? '持续转写中，等待唤醒' : model.conversationHint }}
        </span>
        <div class="panel-resource-footer">
          <span
            >上下文 <strong>{{ model.voiceContext || "—" }}</strong></span
          ><span
            >缓存 <strong>{{ model.voiceCache || "—" }}</strong></span
          >
        </div>
        <div class="conversation-switches">
          <button type="button" role="switch" class="root-permission-switch exchange-switch"
            :aria-checked="model.rootExchangeWake !== false" :disabled="model.modeDisabled ?? model.disabled"
            title="允许普通交流唤醒空闲根代理。关闭后，运行中的任务仍可读取交流。"
            @click="emit('rootWake', model.rootExchangeWake === false)">
            根代理同步<i aria-hidden="true" :class="{ enabled: model.rootExchangeWake !== false }"></i>
          </button>
          <button v-if="model.modeVisible !== false" type="button" role="switch" class="root-permission-switch reasoning-switch"
            :aria-checked="model.mode === 'deep'" :disabled="model.modeDisabled ?? model.disabled"
            title="开启为深度，关闭为快速，从下一次主语音请求生效"
            @click="emit('mode', model.mode === 'deep' ? 'fast' : 'deep')">
            深度思考<i aria-hidden="true" :class="{ enabled: model.mode === 'deep' }"></i>
          </button>
        </div>
      </footer>
    </section>
    <ResponseLatencyPanel v-if="latencyOpen" :snapshot="latencyMonitor?.snapshot ?? null"
      :connected="!!latencyMonitor?.connected" :active="!!latencyMonitor?.active" @close="latencyOpen = false" />
    <CaptureImageViewer v-if="selectedImage" :attachments="conversationImages" :initial-attachment="selectedImage" @close="selectedImage = null" />
  </section>
</template>
