import { installMaterialReader } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/material-reader.js'
import { ApprovalJobs } from '../fixtures/legacy-approval-jobs.ts'
import { approvalHarness } from '../fixtures/approval-harness.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { CallbackError } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/callback.js'
import { apply } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/plugin.js'

export function fixture({ expanded = false, structure = 'available', capture = true, images = true, denied = false, lost = false, replaceHelper = false, finishApprovals = true } = {}) {
  const tools = new Map(), calls = [], approvals = [], contents = new WeakMap()
  const agent = { id: 'root', options: { provider: 'fixture', model: 'isolated' } }
  const binding = { handle: { agent }, state: 'active', activationId: 'first', dshSessionId: 'dsh', audioAvailable: true,
    voiceSessionId: 'voice', epoch: 1, revision: 1, attachments: { async saveImages(items) {
      return items.map(item => {
        const annotated = item.name.includes('rulers')
        return { name: item.name, attachmentId: annotated ? 'marked' : 'original', mediaType: item.mediaType,
          width: annotated ? 164 : 100, height: annotated ? 90 : 50, bytes: item.data.length }
      })
    } } }
  const approvalJobs = approvalHarness(binding, async value => { approvals.push(value); return (typeof denied==='function'?denied(value):denied) ? 'rejected' : 'allowed-once' }, ApprovalJobs)
  const state = { generation: 2, executor: 5, title: '隔离测试窗口', x: -230, receipt: { delivered: 'posted' } }
  binding.inspectProgramWindow=async target=>{
    if(target.appHandle!=='fixture-app'||target.windowId!=='10')throw Error('官方窗口对象已失效。')
    return {target:{deviceId:'remote',connectionGeneration:state.generation,executorGeneration:state.executor},
      window:{window_id:10,process_id:20}}
  }
  let callSequence = 0
  const element = { elementId: '42.5.9', controlType: 'Edit', name: '备注', automationId: 'private-control',
    enabled: true, patterns: ['value', 'text'], rect: { x: -200, y: 20, width: 40, height: 15 } }
  const original = Buffer.from('isolated-original'), annotated = Buffer.from('isolated-grid')
  function encode(bytes) {
    return { data_base64: bytes.toString('base64'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const exec = { agent, callId: 'fixture', signal: new AbortController().signal }
  apply({ provide(name, service) {
    assert.equal(name, 'deviceControl')
    const readDevice = service.installAgentTools({ tools: { register(tool) { tools.set(tool.name, tool) } },
      llm: { async resolveModelInfo() { if (state.modelLookupError) throw new Error("模拟模型信息暂不可用"); return { inputModalities: images ? ['text', 'image'] : ['text'] } } },
      get() { return { async request(value) { approvals.push(value); return (typeof denied==='function'?denied(value):denied) ? 'rejected' : 'allowed-once' } } } },
    binding, async (path, payload) => {
      const op = path.split('/').pop()
      calls.push({ op, ...payload })
      const route = { device_id: payload.device_id, connection_generation: state.generation, executor_generation: state.executor }
      if (payload.connection_generation !== undefined && payload.connection_generation !== state.generation) throw new Error('设备连接已变化')
      if (op === 'observation.control' && state.rejectStart && payload.operation === 'start')
        throw new CallbackError(409, '当前会话不匹配', 'SESSION_MISMATCH')
      if (op === 'observation.control') return { companion: { state: payload.operation === 'stop' ? 'idle' : 'running' } }
      if (op === 'device.list') return { devices: [{ ...route, device_id: 'remote', connected: true,
        capabilities: state.native ? ['desktop_control', 'desktop_cua_v8'] : ['desktop_control'] }] }
      if (op === 'device.file' && payload.action === 'list') return { task: { request_id: payload.request_id,
        device_id: route.device_id, operation: 'file.list', status: 'succeeded', result: { path: payload.path, ...state.directory } } }
      if (op === 'device.observe') state.onObserve?.(payload)
      if (op === 'device.action') await state.onAction?.(payload)
      if (op === 'device.permission') {
        state.onPermission?.(payload)
        return {device_id:payload.device_id, status:state.permissionStatus ?? '普通权限', pending:false,
          permission_state:state.permissionState ?? 'standard',permission_source:state.permissionSource,
          assist_active:state.assistActive ?? false, assist_supported:true, focus_once:true}
      }
      if (op === 'device.observe' && payload.inspect && expanded) return {
        items: payload.inspect.scopes.map((scope,i)=>({controls:[scope.property ? {property:scope.property,value:true} : {name:'合成控件'}],
          captured_at_ms:1200+i,incomplete:false})) }
      if (op === 'device.observe' && replaceHelper && !payload.visual_only) {
        state.executor++
        throw new CallbackError(409,'观察期间原设备执行器已更换。','EXECUTOR_CHANGED')
      }
      if (payload.executor_generation !== undefined && payload.executor_generation !== state.executor) throw new Error('执行器已变化')
      const snapshot = { windowId: payload.window_id ?? 10, processId: 20, executablePath: 'sample.exe', title: state.title, className: 'Fixture',
        rect: { x: state.x, y: 10, width: 200, height: 100 }, foreground: state.foreground ?? true,
        treeHash: state.treeHash ?? 'private-tree', shotHash: state.shotHash ?? 'private-shot', elementCount: structure === 'available' ? 1 : 0 }
      if (state.sample && op === 'device.windows') return {...route,windows:[{...state.sample.snapshot,visible:true}]}
      if (state.sample && op === 'device.observe') {
        assert.equal(payload.window_id,state.sample.snapshot.windowId)
        return {...route,...state.sample,structure_status:'available'}
      }
      if (op === 'device.materials') {
        if (payload.input.action === 'list') return { items: [{ id: 'remote', connected: true }] }
        if (payload.input.section === 'processes' && state.processPage) return state.processPage
        return { status: 'ready', id: payload.input.id, section: payload.input.section,
          connection_generation: state.generation, executor_generation: state.executor, revision: 5,
          items: [{ ...snapshot, visible: true }] }
      }
      if (op === 'device.windows') return { ...route, windows: Array.from({length:state.windows ?? 1},(_,i)=>({ ...snapshot, windowId:10+i, visible: true })) }
      if (op === 'device.observe') return { ...route, snapshot,
        ...(state.native ? { cua: { generation: state.native, origin: state.origin, incomplete: state.incomplete, changes: payload.show_diff ? '收到窗口变化提示' : '',
          activity: { windowId: snapshot.windowId, sources: ['keyboard'] } } } : {}),
        elements: state.liveElements ?? (structure === 'available' ? [state.native ? { ...element, name: state.control ?? element.name,
          actions: ['Value.SetValue', ...(expanded ? ['Scroll.SetScrollPercent', 'Transform.Move', 'Transform.Resize', 'Transform.Rotate'] : []), 'Unknown.Unsupported'] } : element,
          ...(expanded ? [{...element, elementId:'42.5.10', name:'终点', controlType:'Button', patterns:['invoke'], actions:['Invoke.Invoke']}] : [])] : []),
        structure_status: structure, image_error: capture ? '' : '窗口拒绝捕获', window_image: !capture || !payload.include_image ? null : {
          ...encode(original), media_type: 'image/jpeg', capture_method: 'print_window', width: 100, height: 50,
          screen_rect: snapshot.rect, source_width: 200, source_height: 100, captured_at: 1, jpeg_quality: 90,
          annotation: { ...encode(annotated), media_type: 'image/png', width: 164, height: 90,
            content_rect: { x: 64, y: 40, width: 100, height: 50 }, grid_interval: 100 } } }
      if (op === 'device.action' && payload.operation === 'cua.apps') return { task: { request_id: payload.request_id,
        device_id: route.device_id, operation: payload.operation, status: 'succeeded', result: { generation: state.native,
          items: ['a', 'b'].map(letter => ({ id: letter.repeat(32), source: 'shell', name: '同名应用', identity: '示例-' + letter, running: true })) } } }
      if (op === 'device.action' && state.refusal) throw state.refusal
      if (op === 'device.action' && lost) throw new Error('模拟原任务已发出后断线')
      if (op === 'device.action' && payload.operation === 'desktop.batch') {
        const items = payload.arguments.steps
        const checks = items.map(({kind,input},index) => {
          if (kind === 'type' && state.receipt.textMatches === false)
            return {index,ok:false,executed:true,error:{code:'TEXT_NOT_VERIFIED'}}
          if (kind === 'native_control' && state.dispatched === false) return {index,ok:false,unknown:true}
          const result = kind === 'native_control' ? {generation:state.native,windowId:10,action:input.action,
            dispatched:true,...state.nativeReply} : state.receipt
          return {index,ok:true,result}
        })
        const unknown = checks.some(step=>step.unknown)
        const result = state.receipt.completed_steps ? state.receipt : {completed_steps:checks,total_steps:items.length,
          completed_count:checks.filter(step=>step.ok).length,...(unknown?{code:'DESKTOP_OUTCOME_UNKNOWN'}:{})}
        state.last={request_id:payload.request_id,device_id:route.device_id,operation:'desktop.batch',
          status:unknown?'unknown':checks.some(s=>!s.ok)?'failed':'succeeded',result}
        return {task:state.last}
      }
      if (op === 'device.task.query' && state.last?.request_id===payload.task_id) return {task:state.last}
      if (op === 'device.task.query') return { task: { request_id: payload.task_id, device_id: payload.device_id,
        operation: 'click', status: 'succeeded', result: { delivered: 'posted' } } }
      if (op === 'device.action' || op === 'device.auxiliary') return { task: { request_id: payload.request_id,
        device_id: route.device_id, operation: payload.operation, status: 'succeeded',
        result: op === 'device.auxiliary' ? { text: '读回内容', selectionText: '' } : state.receipt } }
      throw new Error('不应调用 ' + op)
    }, async () => { throw new Error('不应读取全局截图') }, approvalJobs.submit)
    installMaterialReader({ tools: { register(tool) { tools.set(tool.name, tool) } } }, binding, readDevice)
  } })
  if (finishApprovals) {
    for (const tool of tools.values()) {
      const execute = tool.execute
      tool.execute = async (args, exec) => approvalJobs.finish(await execute(args, exec), exec)
    }
  }
  return { tools, state, calls, approvals, binding, exec, contents, approvalJobs,
    nextCallId() { return 'fixture-call-' + (++callSequence) },
    async call(name, args, callId = this.nextCallId()) {
      const tool = tools.get(name), context = { ...exec, callId, arguments: args }
      const value = await tool.execute(args, context)
      const content = tool.output.render(args, value)
      contents.set(value, tool.projectContent?.(context, { isError: false, value, content }) ?? content)
      return value
    },
    async observe(device = 'remote', extra = {}) {
      const list = await this.call('device_observe', { device_id: device })
      return this.call('device_observe', { target: list.windows[0].ref, ...extra })
    } }
}
