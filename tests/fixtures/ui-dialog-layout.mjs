/** UI dialog layout（弹窗渲染夹具）：使用正式组件和固定数据，禁止真实网络与业务写入。 */
import { createApp, h, nextTick, ref } from 'vue'
import AppUpdateCard from '../../apps/frontend/src/interface/AppUpdateCard.vue'
import WorkbenchDisplay from '../../apps/frontend/src/product/WorkbenchDisplay.vue'
import { useDisplaySession } from '../../apps/frontend/src/product/useDisplaySession'
import FloatingDisplayDocument from '../../apps/frontend/src/interface/floating/FloatingDisplayDocument.vue'
import Workbench from '../../apps/frontend/src/interface/Workbench.vue'
import UiDialog from '../../apps/frontend/src/interface/UiDialog.vue'
import FloatingDisplayWindow from '../../apps/frontend/src/interface/floating/FloatingDisplayWindow.vue'
import { APPROVAL_HEIGHT } from '../../apps/frontend/src/interface/floating/floating-display'
import LocalComponents from '../../apps/frontend/src/interface/LocalComponents.vue'
import { useLocalComponentsDemo } from '../../apps/frontend/src/ui-demo/useLocalComponentsDemo'
import CaptureImages from '../../apps/frontend/src/interface/CaptureImages.vue'
import LanVersionDialog from '../../apps/frontend/src/interface/LanVersionDialog.vue'
import ResourceInstallDialog from '../../apps/frontend/src/product/panels/ResourceInstallDialog.vue'
import HotwordSettings from '../../apps/frontend/src/product/panels/HotwordSettings.vue'
import WorkspaceSettings from '../../apps/frontend/src/product/panels/WorkspaceSettings.vue'
import { provideProductContext } from '../../apps/frontend/src/product/product-context'
import { useHotwordSettings } from '../../apps/frontend/src/product/useHotwordSettings'
import { productApi } from '../../apps/frontend/src/product/api'
import { lanVersionSync } from '../../apps/frontend/src/product/lan-version-sync'
import '../../apps/frontend/src/interface/design.css'

const scene = ref('history') // scene（当前验收场景）。
const caption = ref(null)
const approvalDecisions = [] // approvalDecisions（隔离动作询问回执）：仅记录组件事件，不连接业务。
const permissions = ref({ fullAccess: null, permissionsEnabled: false, permissionsBusy: false }) // permissions（隔离根权限呈现状态）。
const permissionRequests = [] // permissionRequests（隔离开关请求）：不连接真实权限接口。
const blocked = [] // blocked（被阻止的真实网络请求或业务写入）。
const deny = name => { blocked.push(name); throw new Error(`隔离验收禁止调用：${name}`) }
window.fetch = async input => deny(String(input))
const entries = Array.from({ length: 80 }, (_, index) => ({ word: `测试词条${index}`, aliases: [], blacklist: [] })) // entries（完整测试词表）。
productApi.hotwords = async () => ({ settings: { enabled: true, stream_enabled: true, threshold: .85, entries }, status: 'ready' })
productApi.saveHotwords = async () => deny('保存真实词表')

const resource = { // resource（资源弹窗只读状态）：所有确认回调拒绝写入。
  pendingResetPlan: ref(null), pendingDownloadPlan: ref(null), pendingDownloadBundlePlan: ref(null), pendingImport: ref(null), resources: ref([]),
  confirmDownload: () => deny('真实资源下载'), confirmDownloadBundle: () => deny('真实分类下载'), confirmReset: () => deny('真实重置'),
  confirmImport: accepted => { if (accepted) deny('真实导入'); resource.pendingImport.value = null },
}
const workspace = { // workspace（工作区只读状态）：清理只返回固定计划，带令牌的实际清理被禁止。
  canManage: ref(true), workspace: ref({ root: 'D:/测试工作区', version: '1.0.0', can_manage: true }),
  activeWorkspaceJob: ref(null), latestWorkspaceJob: ref(null), loading: ref(false), workspaceError: ref(''), eventError: ref(''), workspaceOperationStarting: ref(false),
  appUpdate: ref({ state: 'idle', current_version: '1.0.0', fields: {} }), integrity: ref({ state: 'idle', current_version: '1.0.0', fields: {} }),
  cleanupWorkspace: async token => {
    if (token) return deny('真实工作区清理')
    return { token: 'fixture', entries: Array.from({ length: 40 }, (_, index) => ({ path: `cache/测试条目-${index}`, reason: '可重新生成的测试文件', bytes: 1024 })), skipped: [], total_bytes: 40960 }
  },
}
const storagePort = { available: true, workspaceInfo: async () => ({root:'D:/测试工作区'}), storageScan: () => workspace.cleanupWorkspace(), storageCleanup: () => deny('真实本机清理'), uninstallPlan: () => deny('真实卸载预览'), uninstallResource: () => deny('真实组件卸载') } // storagePort（仅注入固定本机盘点，不连接业务）。
const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#202530"/><path d="M0 600L320 250 650 550 920 150 1200 450V800H0Z" fill="#6974b8"/></svg>') // picture（内置测试图片）。
const imageAttachments = ['global', 'local', 'global'].map((role, index) => ({ // imageAttachments（只读图库夹具，覆盖首张、中间及末张）。
  attachment_id: `fixture-${index}`, conversation_id: 'fixture', role, // attachment_id（图片标识）、conversation_id（测试会话）、role（截图种类）。
  mime_type: 'image/png', width: 1200, height: 800, bytes: 100, sha256: '', // mime_type（媒体类型）、width/height（宽高）、bytes（字节数）、sha256（摘要）。
  preview_url: picture.replace(encodeURIComponent('#6974b8'), encodeURIComponent(['#6974b8', '#4a8f8b', '#a878a2'][index])), // preview_url（各不相同的内置图片地址）。
}))

window.__UI_LAYOUT__ = {
  ready: false, // ready（夹具挂载完成）。
  blocked, // blocked（被禁止的外部操作）。
  approvalDecisions,
  permissionRequests,
  async setPermissions(fullAccess, permissionsBusy = false) { // setPermissions（模拟权威回执或同步中状态）。
    permissions.value = { fullAccess, permissionsEnabled: fullAccess !== null, permissionsBusy }
    await nextTick()
  },
  caption(positionMs = 5000, advanceMs = 750) {
    const text = '我们正在检查一整段长句内部的字幕是否能够自然跟随当前读到的位置向前滚动并且在暂停之后保持当前文字。'
    const index = Math.floor(positionMs / 185)
    caption.value = { key: 'layout-caption', role: 'assistant', text, active: true,
      focusStart: index, focusEnd: index + 1,
      playback: { revision: 1, receivedAt: performance.timeOrigin + performance.now(), positionMs, advanceMs,
        ranges: Array.from(text).map((_, start) => ({ start, end: start + 1, startMs: start * 185,
          endMs: (start + 1) * 185, precision: 'segment_estimated' })).slice(index, index + 32) } }
  },
  async show(value) { // show（切换只读验收场景）。
    resource.pendingDownloadBundlePlan.value = null
    resource.pendingDownloadPlan.value = null
    resource.pendingResetPlan.value = null
    resource.pendingImport.value = null
    lanVersionSync.open = false
    // 只读夹具送入一帧合成窗口像素，验证正式二进制读帧和画布绘制。
    if (value === 'display') {
      const frame = document.createElement('canvas')
      frame.width = 480
      frame.height = 270
      const ctx = frame.getContext('2d')
      ctx.fillStyle = '#202936'
      ctx.fillRect(0, 0, 480, 270)
      ctx.fillStyle = '#d6dfef'
      ctx.font = '22px sans-serif'
      ctx.fillText('测试窗口 · 运行进度', 24, 42)
      for (let row = 0; row < 4; row++) {
        ctx.fillStyle = '#35435a'
        ctx.fillRect(24, 75 + row*44, 432, 16)
        ctx.fillStyle = row < 2 ? '#6cd5bf' : '#82aaff'
        ctx.fillRect(24, 75 + row*44, [432,432,268,132][row], 16)
      }
      window.__TAURI_INTERNALS__ = {async invoke(command, { action }) {
        if (command !== 'floating_window_command' || action.kind !== 'preview_frame') throw Error('未知夹具命令')
        if (action.after) return new Promise(() => {})
        const pixels = ctx.getImageData(0,0,480,270).data
        const data = new ArrayBuffer(16+pixels.length)
        const header = new DataView(data)
        header.setBigUint64(0,1n)
        header.setUint32(8,480)
        header.setUint32(12,270)
        new Uint8Array(data,16).set(pixels)
        return data
      }}
    } else delete window.__TAURI_INTERNALS__
    scene.value = value
    if (value === 'resource') resource.pendingDownloadBundlePlan.value = {
      title: '完整资源分类',
      entries: Array.from({ length: 30 }, (_, index) => ({ id: `resource-${index}`, label: `资源 ${index + 1}`, state: 'missing', status: '等待确认' })),
      plans: Array.from({ length: 30 }, (_, index) => ({ resource_id: `resource-${index}`, title: `资源 ${index + 1}`, model_bytes: 1024, environment: null })),
    }
    if (value === 'sync') Object.assign(lanVersionSync, {
      open: true, busy: false, error: '',
      check: { host_id: 'fixture', local_version: '1.0.0', remote_version: '1.1.0', comparison: 'local_older', can_sync: true, fields: {} },
    })
    await nextTick()
  },
}

createApp({
  setup() {
    provideProductContext(useHotwordSettings(() => {}))
    const components = useLocalComponentsDemo(ref('normal'), () => {})
    // 本机图片采用夹具生成的像素，经过正式接图、解码、排版、回执和释放流程。
    let onReceipt
    const display = useDisplaySession(ref('home'), receipt => onReceipt?.(receipt), async () => {
      const canvas = document.querySelector('.window-preview canvas')
      const blob = await new Promise(resolve => canvas.toBlob(resolve))
      return blob.arrayBuffer()
    })
    window.__UI_LAYOUT__.showPicture = async () => {
      const done = new Promise(resolve => { onReceipt = resolve })
      await display.receive({ generation:display.generation.value, delivery:2,
        content:'![原图](./测试 图片.png)', duration_seconds:12, local_image:{path:'./测试 图片.png'} })
      const {status, reason} = await done
      const image = document.querySelector('.work-document img')
      const result = {status, reason, width:image?.naturalWidth, height:image?.naturalHeight}
      display.reset()
      await nextTick()
      return result
    }
    return () => h('main', { class: 'layout-fixture' }, [
      display.candidate.value && h('div', {ref:display.measure, style:{position:'fixed',visibility:'hidden',width:'256px'}},
        [h(FloatingDisplayDocument, {document:display.candidate.value})]),
      ['progress', 'reply', 'display', 'permissions'].includes(scene.value) && h(Workbench, {
        style: { height: '100%', margin: '0 auto', width: '100%' },
        ...(scene.value === 'permissions' ? { ...permissions.value, consoleEnabled: true, onPermissions: fullAccess => {
          permissionRequests.push(fullAccess)
          permissions.value = { ...permissions.value, permissionsBusy: true }
        } } : {}),
        model: {
          state: 'standby', title: '等待语音', description: '本地布局验证', action: '开始语音', mode: 'fast',
          latency: '—', voiceModel: '语音模型', shadowModel: '后台代理', conversation: [], conversationHint: '等待你的语音',
          shadow: { status: scene.value === 'reply' ? '已答复' : '处理中', context: '12K / 128K', cache: '76%',
            trace: [{ key: 'step', title: '检查模型文件', text: '已找到本地模型', status: '已完成', time: '10:20' }],
            running: scene.value === 'progress',
            reply: scene.value === 'reply' ? { event_kind: 'result', text: '已完成运行环境检查，声纹模型可以正常加载。' } : null,
            tasks: [
              { id: 'root', run: 'a', revision: 1, role: 'root', title: '根代理', state: 'reported',
                summary: '正在验证声纹模型的运行环境', todos: [
                  { content: '检查本地模型文件', status: 'completed' }, { content: '验证声纹特征提取', status: 'in_progress' },
                  { content: '汇总验证结果', status: 'pending' }] },
              { id: 'child', run: 'b', revision: 1, role: 'research', title: '模型兼容性', state: 'waiting',
                todos: [{ content: '等待输入规格确认', status: 'waiting' }, { content: '核对环境依赖', status: 'blocked' }] },
            ] },
        },
      }, {display: () => scene.value === 'display' && h(WorkbenchDisplay, {
        preview:{id:1,device:'本地测试窗口'}, onState:display.event, card:display.card.value ?? {id:1,font:16,focused:false,until:0,
          document:{lineLimit:6,blocks:[{kind:'title',runs:[{text:'图文展示',bold:true}]},
            {kind:'paragraph',runs:[{text:'正在验证窗口预览与会话区的布局。',bold:false}]}]}}
      })}),
      scene.value === 'approval' && h(FloatingDisplayWindow, { generation: 1, request: null,
        frame: { x: 12, y: 12, scale: 1, width: 256, height: APPROVAL_HEIGHT, origin_x: 0, origin_y: 0 },
        notifications: { busy: false, continuous: true, error: null, message: null, approvals: [{
          approvalId: 'fixture-proposal', kind: 'root_proposal', runSeq: 1, deviceId: 'device-6e073600-61df-42b6-8830-c4d5da461341',
          text: '要在设备 device-6e073600-61df-42b6-8830-c4d5da461341 的窗口「呼应布局验收」中打开详细的任务记录，并整理成一份摘要吗？',
        }] }, onApproval: (...args) => approvalDecisions.push(args), dispatch: async () => null, resolveImage: String }),
      scene.value === 'caption' && h(FloatingDisplayWindow, { generation: 1, request: null, caption: caption.value,
        frame: { x: 12, y: 12, scale: 1, width: 256, height: 64, origin_x: 256, origin_y: 64 },
        dispatch: async () => null, resolveImage: String }),
      scene.value === 'components' && h(LocalComponents, { model: components.model.value }),
      scene.value === 'history' && h(AppUpdateCard, { status: { state: 'idle', current_version: '1.0.0', fields: {} }, currentVersion: '1.0.0' }),
      scene.value === 'resource' && h(ResourceInstallDialog, { controller: resource }),
      scene.value === 'hotword' && h(HotwordSettings),
      scene.value === 'workspace' && h(WorkspaceSettings, { controller: workspace, storagePort }),
      scene.value === 'sync' && h(LanVersionDialog),
      scene.value === 'image' && h(CaptureImages, { attachments: imageAttachments }),
      scene.value === 'long' && h(UiDialog, { open: true, title: '长说明与确认', onClose: () => { scene.value = 'history' } }, {
        default: () => Array.from({ length: 60 }, (_, index) => h('p', `说明 ${index + 1}：长路径与中文内容保持自然高度，超出部分通过内容区滚动查看。`)),
        actions: () => h('button', { type: 'button', onClick: () => { scene.value = 'history' } }, '关闭'),
      }),
    ])
  },
}).mount('#app')
window.__UI_LAYOUT__.ready = true
