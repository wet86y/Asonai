import { executionId } from '../shared/execution-identity.js'
import { programAuthority } from '../shared/program-authority.js'
import { createProgramTool, programTaskDevice } from './program-tools.js'
import type { SubmitDeviceOperation } from '../shared/device-operation.js'
import { createScreenCapture } from './screenshot.js'
import { prepareDirectScreenCapture, renderImageParts } from '../shared/screen-images.js'
import type { ReadDeviceMaterials } from './types.js'
import { traceVoice } from '../shared/voice-trace.js'
import type { DeviceTarget, DeviceToolBinding } from './types.js'
/** Computer tools（计算机操作入口）：仅在项目插件内装配模型接口，传输回执与观察校验留在执行层。 */
import { randomUUID } from 'node:crypto'
import { defineTool, type ToolDefinition, type ToolRunContext, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { Context } from '../shared/services.js'
import { digest, type Json } from '../shared/protocol.js'
import type { DeviceToolCallback, DeviceAttachmentCallback } from './types.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ObservationStore } from './observe.js'
import { contentBlocks, createDeviceOperations, visibleWindows, OBSERVATION_CONFIG } from './tools.js'
import { ComputerViews, row, rows, taskData, type Row, type ViewRestore, type WindowView } from './computer-view.js'
import { CallbackError } from '../shared/callback.js'
import { DeviceActionError } from './executor.js'
import { stepsParameter, computerAction } from './computer-action.js'
import { applicationParameters, DeviceApplications } from './applications.js'
import { observationError, publicObservation, regionParameter, regionsParameter, wireRegions } from '../shared/region-parameters.js'
import { declareCapability } from '../subagents/roles.js'
const propertyParameter = {type:'string',enum:['name','value','enabled','focused','selected','toggle','expansion'],
      description:'只跟踪指定控件的一个属性。name（名称）、value（值）、enabled（可用）、focused（焦点）、selected（选中）、toggle（开关）、expansion（展开）。'} as const
import { deviceQueries } from '../shared/desktop-contract.js'

const device = { type: 'string', description: '设备列表中的编号；server（服务端引用）表示当前服务端。' } as const
const target = { type: 'string', description: '上一次查看返回的短引用。' } as const
const resultSchema = { type: 'object', additionalProperties: true } as const
const STALE_ACTION_CODES = new Set(['EXPIRED', 'UNKNOWN_OBSERVATION', 'STALE_DEVICE',
  'STALE_IDENTITY', 'STALE_TREE', 'STALE_PIXELS'])

function explainStaleAction(error: unknown): Error | undefined {
  if (!(error instanceof DeviceActionError) || !STALE_ACTION_CODES.has(error.code)) return undefined
  return new Error(`设备观察复核失败（${error.code}）：${error.message} 原观察已失效，请重新观察后再操作。`, { cause: error })
}

function compactWindow(value: Row, ref: string): Row {
  return { ref, title: value.title!, ...(value.executable_path ? { app: String(value.executable_path).split(/[\\/]/).pop()! } : {}),
    ...(value.foreground === true ? { foreground: true } : {}), ...(value.minimized ? { minimized: true } : {}) }
}

function compactElement(value: Row, ref: string, details = false): Row {
  const patterns = Array.isArray(value.patterns) ? value.patterns : []
  const actions: string[] = []
  if (value.enabled) {
    actions.push('click_control','double_click_control','middle_click_control')
    if (patterns.includes('value') || value.control_type === 'Edit') actions.push('set_text')
    if (patterns.includes('scroll')) actions.push('scroll')
    for (const name of ['toggle', 'invoke']) if (patterns.includes(name)) actions.push(name)
    if (patterns.includes('selection-item')) actions.push('select')
    if (patterns.includes('expand-collapse')) actions.push('expand', 'collapse')
  }
  if (patterns.includes('text')) actions.push('text')
  if (patterns.includes('grid') || patterns.includes('table')) actions.push('table')
  const native = value.enabled && Array.isArray(value.native_actions) ? value.native_actions.map(String) : []
  for (const name of native) if (!actions.includes(name)) actions.push(name)
  return { ref, role: value.control_type!, name: value.name!, ...(value.enabled ? {} : { disabled: true }), actions,
    ...(details ? { native_actions: native.map(name => ({ action: name, argument: name === 'setValue' ? '文本'
      : name === 'setRangeValue' ? '有限数值' :
        name==='scroll_percent'?'水平和垂直百分比':name==='transform_move'?'物理坐标':name==='transform_resize'?'宽度及高度':
        name==='transform_rotate'?'角度':'无需参数' })), rect: value.rect! } : {}) }
}

/** 只描述投递凭据。前台窗口的即时状态不能证明控件收到消息或输入法已提交。 */
function nativeSummary(task: Row): Row {
  const data = task.result && typeof task.result === 'object' && !Array.isArray(task.result) ? task.result : {}
  if (task.status === 'failed') {
    const reason = JSON.stringify(task.result ?? '')
    if (/FOREGROUND_REQUIRED|FOREGROUND_DENIED|INPUT_FOCUS_CHANGED|TEXT_NOT_POSTED/.test(reason)) {
      return { status:'failed', detail:'目标窗口或控件未取得焦点，操作未完成。请用户点选目标控件，重新观察后再决定。' }
    }
    return { status:'failed', detail:taskData(task.result ?? '操作失败') }
  }
  if (!['succeeded','completed'].includes(String(task.status)) || data.dispatched !== true)
    return {status:'待确认', detail:'未取得可靠回执。请按原编号查询并重新观察，禁止重复操作。'}
  const method = data.delivered === 'posted_text' ? '已投递字符消息。' :
    data.delivered === 'clipboard_paste' ? '已替换剪贴板并发送粘贴消息。' :
    data.delivered === 'hardware' ? '已向系统发送键鼠输入。' :
    data.delivered === 'window' ? '已发送窗口操作。' : '已向目标窗口发送操作。'
  const focus = data.targetForeground === false ? '回执时目标不在前台。请用户确认焦点，再重新观察。' :
    data.targetForeground === true ? '回执时目标窗口在前台。' : '未确认回执时的前台窗口。'
  const check = ['posted_text','clipboard_paste','hardware'].includes(String(data.delivered))
    ? '涉及输入时请读回正文，核对焦点和输入法是否已提交。' : ''
  return {status:'已派发', detail:method + focus + check + '界面效果待重新观察，禁止自动重做。'}
}

// 作业即时完成、后台结算及原号查询共用设备端事实，不把送达等同于界面效果。
function batchSummary(task: Row): Row {
  const result=batchEvidence(task)
  const outcome=result.verification==='confirmed'?'confirmed':result.status==='failed'?'blocked':result.status
  return {...result,business_status:outcome!}
}

function batchEvidence(task: Row): Row {
  const value = task.result && typeof task.result === 'object' && !Array.isArray(task.result) ? row(task.result) : {}
  const unknown = ():Row => ({ status:'unknown', verification:'unknown',
    next_action:'请仅按原任务编号查询，禁止重新派发整批。' })
  if (!Array.isArray(value.completed_steps) || typeof value.total_steps !== 'number'
      || !Number.isInteger(value.total_steps) || value.total_steps < 1 || value.total_steps > 32
      || value.completed_steps.length > value.total_steps || !value.completed_steps.length) return unknown()
  const steps:Row[] = []
  let completed = 0
  for (const raw of value.completed_steps) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return unknown()
    const step = row(raw)
    if (step.index !== completed || typeof step.ok !== 'boolean' || completed !== steps.length) return unknown()
    if (step.ok) {
      completed++
      const result = row(step.result ?? {})
      const probe = typeof result.condition === 'string'
      steps.push({index:step.index, status:probe?'observed':'delivered',
        verification:probe || result.textMatches === true ? 'confirmed' : 'unverified', result:taskData(result)})
    } else {
      steps.push({index:step.index, status:step.unknown===true?'unknown':step.executed===false?'not_dispatched':'failed',
        error:taskData(step.error ?? '执行失败')})
    }
  }
  if (value.completed_count !== completed) return unknown()
  const sent = steps.some(step => step.status === 'delivered' || step.status === 'failed')
  if (task.status === 'unknown' && value.code === 'DESKTOP_OUTCOME_UNKNOWN' &&
      steps.at(-1)?.status === 'unknown' && steps.length === completed + 1) {
    while (steps.length < value.total_steps) steps.push({index:steps.length,status:'not_dispatched'})
    return {...unknown(), steps, ...(value.native_reason ? {native_reason:value.native_reason}:{}), ...(sent ? {executed:true} : {}),
      error:{code:'DESKTOP_OUTCOME_UNKNOWN',step:completed,message:'此步结果未知，已停止后续步骤。'}}
  }
  const complete = completed === value.total_steps
  if (complete !== ['completed','succeeded'].includes(String(task.status))
      || !complete && (task.status !== 'failed' || completed === steps.length)) return unknown()
  const last = steps.at(-1)!
  const cause = last.error
  const cancelled = cause && typeof cause === 'object' && !Array.isArray(cause) && cause.code === 'BATCH_CANCELLED'
  while (steps.length < value.total_steps) steps.push({index:steps.length,status:'not_dispatched'})
  const verification = complete && steps.every(step=>step.verification === 'confirmed') ? 'confirmed' : 'unverified'
  const status = complete ? 'delivered' : sent && completed ? 'partial' : cancelled ? 'cancelled' : sent ? 'failed' : 'not_dispatched'
  const single = steps.length === 1 ? row(value.completed_steps[0]) : undefined
  const delivered = single?.result ? row(single.result) : undefined
  const detail = delivered?.targetForeground !== undefined || ['window','posted_text','clipboard_paste','hardware'].includes(String(delivered?.delivered))
    ? nativeSummary({status:task.status!,result:single!.result!}).detail
    : single && !complete && JSON.stringify(single.error).includes('TEXT_NOT_VERIFIED')
      ? '即时读回与输入不一致，可用 device_observation_read（观察资料）再次读取核实。' : undefined
  return {status, executed:sent, verification, steps, ...(detail ? {detail} : {}),
    ...(!complete ? {error:{code:cancelled?'BATCH_CANCELLED':'BATCH_STOPPED',step:last.index!,
      message:cancelled?'授权已撤销或任务取消，后续步骤未派发。':'已在首个失败步骤停止。'},
      next_action:cancelled?'保留已完成的步骤，等待新的操作指示。':'核对已完成步骤和当前界面，禁止重放整批。'} : {}) }
}

function taskSummary(task: Row): Row {
  if (task.operation === 'desktop.batch') return batchSummary(task)
  if (task.operation === 'cua.control') return nativeSummary(task)
  if (task.status === 'failed') return { status: 'failed', detail: taskData(task.result ?? '操作失败') }
  if (task.operation === 'type' && ['completed','succeeded'].includes(String(task.status))) {
    const data = row(task.result ?? {})
    if (data.textMatches === true) return {status:'已确认', executed:true, verification:'confirmed', detail:'控件读回文本与输入一致。'}
    const detail = data.restored === true ? '已恢复原文。' : data.textMatches === false ? '即时读回与输入不一致。' : '控件未提供即时读回。'
    return {status:'尚未确认', executed:true, verification:'unverified',
      detail:detail + '可用 device_observation_read（观察资料）再次读取核实。'}
  }
  if (task.operation === 'window.capture' || task.operation === 'tree' || task.operation === 'file.read') {
    return { status: task.status!, operation: task.operation }
  }
  return { status: task.status!, data: taskData(task.result ?? null) }
}

function imageResult(image: Row, original = false): Row {
  const annotated = !original && image.image_variant === 'annotated'
  return { image: { style: annotated ? '标尺图' : '原图', width: image.reference_width!, height: image.reference_height!,
    coordinates: image.coordinate_space ? '内容区左上角为 (0,0)，坐标不含外侧留白。' : '仅供查看，坐标映射不可用。',
    ...(image.annotation_error ? { notice: image.annotation_error } : {}) },
    attachment: original ? image.original_attachment! : image.attachment! }
}

export function installComputerTools(ctx: Context, binding: DeviceToolBinding, callback: DeviceToolCallback,
  receiveAttachment: DeviceAttachmentCallback, submitOperation: SubmitDeviceOperation,
  register: ((tool:ToolDefinition) => void) | undefined = undefined, allowDirectCapture = true): ReadDeviceMaterials {
  let observe!: (args: Row, exec: ToolRunContext) => Promise<Row>
  const operations = new Map<string, ToolDefinition>()
  // 根代理使用程序入口；受托只读代理也传注册回调，但仍需要自己的查询工具及引用视图。
  const programBinding = register !== undefined && allowDirectCapture
  const registerTool = register ?? (tool => ctx.tools.register(tool))
  if (programBinding) registerTool(createProgramTool(binding, callback,(value,target,generation,params,exec)=>{
    views.scope(exec)
    const actual=row(row(value).window)
    if (String(actual.windowId)!==params.windowId || typeof actual.processId!=='number' || typeof actual.className!=='string') throw new Error('观察交接窗口身份无法核实。')
    const route={device_id:target.deviceId,connection_generation:target.connectionGeneration,executor_generation:target.executorGeneration}
    const win={window_id:actual.windowId!,process_id:actual.processId!,class_name:actual.className!,executable_path:actual.executablePath!,title:actual.title!,rect:actual.rect!,foreground:actual.foreground!,minimized:actual.minimized!}
    if (params.elementId===undefined) {
      const ref=views.add({kind:'windows',route,windows:[win]})+'.1'
      return {target:ref,device_id:target.deviceId,window:compactWindow(win,ref)}
    }
    const ref=views.add({kind:'observation',route,window:win,observedAt:Date.now(),observation:String(params.snapshotId),cuaGeneration:generation,
      incomplete:true,elements:[{element_id:String(params.elementId).replaceAll('/','.')} ]})
    return {target:ref,device_id:target.deviceId,structure_target:ref+'.1',capture_structure:true,window:compactWindow(win,ref)}
  }))
  const feedbackImages = new WeakMap<object, Json>()
  const feedbackImage = (result:Row) => typeof result.observation === 'object' && result.observation
    ? feedbackImages.get(result.observation) : undefined
  const transferring = new AsyncLocalStorage<import('./types.js').FrozenFileTarget>()
  binding.rawFileTransfer = () => transferring.getStore() !== undefined
  binding.internalFileTarget = () => transferring.getStore()
  const observations = new ObservationStore(OBSERVATION_CONFIG)
  const desktop = createDeviceOperations(ctx, binding, callback, receiveAttachment, (exec, spec) => transferring.getStore()
    ? spec.execute(exec.signal, randomUUID()) : submitOperation(exec, {
    ...spec, ...(spec.toolName === 'device_control' ? {render:(value:Row) => {
      const attachment = feedbackImage(value)
      return [{type:'text' as const,text:JSON.stringify(value)},...(attachment?contentBlocks({presentation:'image',attachment}):[])]
    }}:{}), execute: async (signal, id, valid) => {
      try { return computerResult(spec.toolName, await spec.execute(signal, id, valid)) }
      catch (error) {
        if (error instanceof DeviceActionError && error.code === 'OUTCOME_UNKNOWN' && error.task) {
          return { status: '待确认', ...error.task, detail: '请使用原任务查询确认结果。' }
        }
        const stale = explainStaleAction(error)
        if (stale) throw stale
        throw error
      }
    },
  }), tool => operations.set(tool.name, tool), async (record, exec) => {
    views.scope(exec)
    const route = {device_id: record.target.deviceId, connection_generation: record.target.connectionGeneration,
      executor_generation: record.target.executorGeneration}
    const win = {window_id: record.windowId, process_id: record.processId, class_name: record.className}
    const ref = views.add({kind:'windows', route, windows:[win]}) + '.1'
    const result = await observe({target:ref, device_id:route.device_id, mode:'auto'}, exec)
    const {attachment, ...snapshot} = result
    if (attachment) feedbackImages.set(snapshot,attachment)
    return snapshot
  }, (data, id) => {
    const {attachment,...summary} = projectWindow(data, {mode:data.window_image?'hybrid':'structure'}, undefined, id)
    if (attachment && !data.reused) feedbackImages.set(summary,attachment)
    return summary
  }, observations)
  const views = new ComputerViews(binding)
  const applications = new DeviceApplications(binding, callback, submitOperation)
  const run = async (name: string, args: Row, exec: ToolRunContext) => row(await operations.get(name)!.execute(args, exec))
  binding.transferFile = (args, exec, frozen) => transferring.run(frozen, () => run('device_file', args, exec))

  async function renew(restore: ViewRestore, exec: ToolRunContext) {
    const activation = views.scope(exec)
    views.beginRenewal(restore)
    try {
      const {route, window, hasImage, elements} = restore.previous
      const result = await desktop.observe({...route, window_id:window.window_id!, include_image:!!hasImage,
        ...(elements.length > 100 ? {max_elements:200} : {})}, exec)
      if (views.scope(exec) !== activation || views.resolve(restore.ref,true).page !== restore.previous)
        throw new Error('原观察已被替换，请重新查看目标。')
      const {attachment,...observation} = projectWindow(result,{mode:hasImage?'hybrid':'structure'},undefined,undefined,restore)
      if (attachment) feedbackImages.set(observation,attachment)
      return observation
    } finally {
      views.endRenewal(restore)
    }
  }

  function renewTargets(name:string, input:Row, exec:ToolRunContext) {
    if (!['device_control','device_observe','device_observation_read'].includes(name)) return
    const steps = name === 'device_control' ? rows(input.steps ?? []) : [input]
    if (steps.length > 32) throw new Error('操作最多包含 32 步。')
    if (!steps.some(step => typeof step.target === 'string' && views.pending(step.target))) return
    const pending = new Map<string,ViewRestore>()
    let device = input.device_id
    for (const step of steps) {
      if (typeof step.target !== 'string' || step.target === 'desktop' || step.target.startsWith('$')) continue
      const restore = views.pending(step.target)
      const route = (restore?.previous ?? views.resolve(step.target).page).route
      device ??= route.device_id
      if (device !== route.device_id) throw new Error('一个操作批次不能跨设备。')
      if (restore) pending.set(restore.ref,restore)
    }
    return renewBatch(pending,exec)
  }

  async function renewBatch(pending:Map<string,ViewRestore>, exec:ToolRunContext) {
    const changed:Row[] = []
    for (const restore of pending.values()) {
      const observation = await renew(restore,exec)
      if (observation.observation_id !== restore.ref) changed.push(observation)
    }
    if (changed.length) return {status:'not_dispatched',executed:false,observation:changed[0]!,
      ...(changed.length>1 ? {observations:changed} : {}),next_action:'权限切换后现场变化，请按新观察重新定位。'}
  }

  function publish(name: string, description: string, parameters: ParameterSchemaSpec,
    execute: (args: Row, exec: ToolRunContext, device?: DeviceTarget) => Promise<Row>) {
    // 旧入口仅供独立兼容场景。受管根不构造这些工具，也不向模型公开。
    if (programBinding && ['device_application','device_observe','device_observation_read','device_control'].includes(name)) return
    parameters = {...parameters, device_id: device}
    // DSH 对每次调用冻结独立参数对象。原生图片只随该调用投影，持久回执和脚本可见值不含附件内部字段。
    const media = new WeakMap<object, Json>()
    const captures = new WeakMap<object, ReturnType<typeof renderImageParts>>()
    const tool = defineTool({ name, description, parameters, output: { schema: resultSchema,
      render: (_args, value: Row) => [{ type: 'text', text: JSON.stringify(name==='screen_companion' ? publicObservation(value) : value) }] },
      async execute(args, exec) {
        const activation = views.scope(exec)
        const input = row(args)
        const withImages = (value: Row, parts: readonly import('@deepseek-ai/dsh-llm').ContentBlock[]): Row => {
          if (!programAuthority(exec)) return value
          const images=parts.filter(part=>part.type==='image').map(part=>({type:'image',attachment:{attachmentId:String(part.attachment.attachmentId)}}))
          // 官方注册表将匹配图片替换为程序 Image（图片）值，避免未展示的观察图自动进入模型。
          return images.length ? {...value,images} : value
        }
        let callInput = input
        let selected: DeviceTarget | undefined
        if (Object.keys(input).some(key => !Object.hasOwn(parameters, key) && !(name==='screen_companion' && ['region','watch_regions'].includes(key)))) throw new Error('工具包含未知参数。')
        const appDevice = name === 'device_application' && input.action === 'launch' ? applications.resolve(input.app_ref).route.deviceId : undefined
        if (binding.resolveExecutionDevice && !(name === 'screen_companion' && input.operation !== 'start')) {
          const stepTarget = name === 'device_control' && Array.isArray(input.steps) && input.steps.length
            ? String(row(input.steps[0]).target) : undefined
          const reference = stepTarget ? String(views.resolve(stepTarget, !!views.pending(stepTarget)).page.route.device_id) : typeof input.target === 'string' && input.target !== 'desktop'
            ? String(views.resolve(input.target, !!views.pending(input.target) || name === 'screen_companion' && input.operation === 'start').page.route.device_id)
            : name === 'device_observe' && typeof input.cursor === 'string' ? views.page(input.cursor).device : appDevice
          selected = binding.resolveExecutionDevice(exec, typeof input.device_id === 'string' ? input.device_id : undefined, reference)
          if (programAuthority(exec)) binding.useProgramDevice?.(selected.deviceId)
          callInput = {...input, device_id: selected.deviceId}
        } else if (appDevice && input.device_id === undefined) callInput = { ...input, device_id: appDevice }
        try {
          const renewal = renewTargets(name,callInput,exec)
          let result:Row = (renewal && await renewal) ?? await execute(callInput, exec, selected)
          if (views.scope(exec) !== activation) throw new Error('原操作所属执行范围已结束。')
          if (result.visual_frames) {
            const {visual_frames, ...summary} = result
            const parts=rows(visual_frames).flatMap(frame=>renderImageParts(binding,row(frame.content).parts as Json[]))
            captures.set(input,parts)
            return withImages(summary,parts)
          }
          const feedback = feedbackImage(result)
          if (feedback) media.set(input,feedback)
          if (result.attachment) {
            const { attachment, ...summary } = result
            media.set(input, attachment)
            return withImages(summary,contentBlocks({presentation:'image',attachment}))
          }
          return feedback ? withImages(result,contentBlocks({presentation:'image',attachment:feedback})) : result
        } catch (error) {
          if (error instanceof DeviceActionError && error.code === 'OUTCOME_UNKNOWN' && error.task
            && views.scope(exec) === activation) {
            return { status: '待确认', ...error.task, detail: '请使用原任务查询确认结果。' }
          }
          const stale = explainStaleAction(error)
          if (stale) throw stale
          throw error
        }
      } })
    const definition: ToolDefinition = { ...tool, parameters:{...tool.parameters,additionalProperties:false}, projectContent(exec, result) {
      if (!exec.arguments || typeof exec.arguments !== 'object') return undefined
      const capture = captures.get(exec.arguments)
      captures.delete(exec.arguments)
      if (capture && !result.isError) return [...result.content,...capture]
      const attachment = media.get(exec.arguments)
      media.delete(exec.arguments)
      if (result.isError || !attachment) return undefined
      return [...result.content, ...contentBlocks({ presentation: 'image', attachment })]
    } }
    if (name === 'screen_companion') {
      const schema = definition.parameters
      const {capture_audio, ...visualProperties} = row(schema.properties)
      Object.defineProperty(definition, 'parameters', { get: () => binding.audioAvailable === true ? schema
        : { ...schema, properties: visualProperties } })
    }
    registerTool(deviceQueries.has(name) ? declareCapability(definition, 'device-query') : definition)
  }

  publish('device_permission', '查询目标设备当前进程身份。', {
    action: {type:'string', required:true, enum:['status'],description:'status（查询身份）'},
  }, async (args, exec, selected) => {
    if (args.action !== 'status') throw Error('权限由用户在目标设备手动设置。')
    const id = args.device_id
    if (typeof id !== 'string') throw Error('请选择设备。')
    const envelope = {voice_session_id:binding.voiceSessionId,dsh_session_id:binding.dshSessionId,
      epoch:binding.epoch,context_revision:binding.revision,activation_id:views.scope(exec)}
    const current = selected ? {device_id:selected.deviceId,connection_generation:selected.connectionGeneration,
      executor_generation:selected.executorGeneration} : rows((await callback('/api/internal/dsh-bridge/device.list',
        {...envelope,request_id:randomUUID()},exec.signal)).devices).find(item=>item.connected && item.device_id===id)
    if (!current || current.device_id !== id) throw Error('目标设备已变化。')
    const send = async (signal: AbortSignal, action = args.action) => {
      signal.throwIfAborted()
      if (views.scope(exec) !== envelope.activation_id) throw new Error('权限复核所属任务已结束。')
      const result = await callback('/api/internal/dsh-bridge/device.permission', {
        ...envelope, request_id:'review-'+digest([binding.dshSessionId,envelope.activation_id,exec.callId,action!]),
        device_id:id, connection_generation:current.connection_generation!,executor_generation:current.executor_generation!,

        action:action!,
      },signal)
      if (result.device_id !== id || typeof result.status !== 'string') throw new Error('设备权限回执无效。')
      return {device_id:id,status:result.status,...(typeof result.detail==='string'?{detail:result.detail}:{}),
        ...(typeof result.pending==='boolean'?{pending:result.pending}:{}),
        ...(typeof result.assist_active==='boolean'?{assist_active:result.assist_active}:{}),
        ...(typeof result.assist_supported==='boolean'?{assist_supported:result.assist_supported}:{}),
        ...(typeof result.focus_once==='boolean'?{focus_once:result.focus_once}:{}),
        ...(typeof result.permission_state==='string'?{permission_state:result.permission_state}:{}),
        ...(typeof result.permission_source==='string'?{permission_source:result.permission_source}:{}),
        ...(typeof result.task_id==='string'?{task_id:result.task_id}:{})}
    }
    return send(exec.signal)
  })

  async function windowList(deviceId: Json, exec: ToolRunContext) {
    const result = await desktop.windows({ device_id: deviceId }, exec)
    const route = row(result.target), windows = rows(result.windows)
    if (route.device_id !== deviceId) throw new Error('窗口清单与所选设备不匹配。')
    windows.sort((a, b) => Number(b.foreground === true) - Number(a.foreground === true))
    return { route, windows, offset: 0, expires: Date.now() + 30_000 }
  }

  async function overview(deviceId: Json, exec: ToolRunContext, cursor?: Json) {
    if (cursor !== undefined && typeof cursor !== 'string') throw new Error('cursor（续页凭据）必须为文本。')
    const { route, windows, offset, expires } = typeof cursor === 'string' ? views.page(cursor) : await windowList(deviceId, exec)
    if (deviceId !== route.device_id) throw new Error('窗口清单与所选设备不匹配。')
    const target = binding.resolveExecutionDevice?.(exec, String(deviceId), String(route.device_id))
    if (target && (target.deviceId !== route.device_id || target.connectionGeneration !== route.connection_generation
      || target.executorGeneration !== route.executor_generation)) throw new Error('窗口清单所属设备或连接已变化。')
    const shown = windows.slice(offset, offset + 12)
    const group = views.add({ kind: 'windows', route, windows: shown })
    return { device_id: deviceId, windows: shown.map((win, i) => compactWindow(win, group + '.' + (i + 1))),
      ...(offset + shown.length < windows.length ? { next_cursor: views.next(route, windows, offset + shown.length, expires),
        more: '继续用 device_observe（单次观察）传原设备及 cursor（续页凭据），值取 next_cursor（下一页凭据）。' } : {}) }
  }

  let blocked: { key: string; reason: string; call: string } | undefined
  function observationKey(route?: Row, window?: Row, monitor?: Json, region?: Json) {
    return digest([binding.epoch, executionId(binding), binding.revision,
      route?.device_id, route?.connection_generation, route?.executor_generation,
      window ? [window.window_id, window.process_id, window.class_name] : 'desktop', monitor, region])
  }
  // 只记录严格同目标的后续单次查验，不推断用途，也不影响工具准入或执行结果。
  function noteCheck(exec: ToolRunContext, route: Row, window?: Row, monitor?: Json) {
    if (!blocked || !executionId(binding)) return
    const key = observationKey(route, window, monitor)
    if (blocked.key !== key) return
    traceVoice(binding, 'voice/observation', { activation_id: binding.activationId ?? null, owner: String(exec.agent?.id),
      phase: 'single_check', target_hash: key, call_id: String(exec.callId), prior_call_id: blocked.call })
  }

  async function companion(operation: string, activation: string, exec: ToolRunContext, route?: Row, window?: Row, selection: Row = {}, device?: DeviceTarget) {
    if (views.scope(exec) !== activation) throw new Error('原窗口观察所属执行范围已结束。')
    const payload: Row = {
      request_id: digest(['observation-control', binding.dshSessionId, activation, String(exec.callId)]),
      voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
      epoch: binding.epoch, context_revision: binding.revision, activation_id: activation, operation, ...selection,
      ...(route && window ? { route, window: { window_id: window.window_id!, process_id: window.process_id!,
        class_name: window.class_name! } } : operation === 'start' ? { target: 'desktop' } : {}),
    }
    // 整屏没有窗口路由。沿用本次已解析的真实设备、代次和显示器，不向控制接口增加参数。
    const key = observationKey(route ?? { device_id: device?.deviceId ?? payload.device_id ?? null,
      connection_generation: device?.connectionGeneration ?? null, executor_generation: device?.executorGeneration ?? null },
    window, payload.monitor_id, payload.region)
    const call = String(exec.callId)
    const trace = (phase: string, prior?: string) => {
      if (operation !== 'start') return
      traceVoice(binding, 'voice/observation', { activation_id: binding.activationId ?? null, owner: String(exec.agent?.id), call_id: call,
        phase, target_hash: key, purpose_hash: digest(payload.assignment), ...(prior ? { prior_call_id: prior } : {}) })
    }
    if (operation === 'start' && blocked?.key === key) {
      trace('suppressed', blocked.call)
      throw new Error(blocked.reason)
    }
    const send = (body: Row) => callback('/api/internal/dsh-bridge/observation.control', body, exec.signal)
    try {
      const result = await send(payload)
      if (operation !== 'status') blocked = undefined
      trace('accepted')
      return row(result.companion)
    } catch (error) {
      exec.signal.throwIfAborted()
      if (error instanceof CallbackError && error.status < 500) {
        const code = error.code ?? (error.status === 422 ? 'INVALID_ARGUMENT' : 'OBSERVATION_BLOCKED')
        const reason = JSON.stringify({ code, request_id: payload.request_id, detail: observationError(error.detail),
          guidance: code === 'INVALID_ARGUMENT' ? '按工具合同修正参数。' : '报告受阻并结束本次评估，等待环境变化。禁止自行持续轮询或委派普通核查替代。' })
        if (operation === 'start' && code !== 'INVALID_ARGUMENT') {
          blocked = { key, reason, call }
          trace('blocked')
        }
        throw new Error(reason)
      }
      if (views.scope(exec) !== activation) throw error
      // 传输可能已成功，补取原身份回执，绝不重派不确定动作。
      try {
        const cause = error instanceof TypeError ? error.cause : undefined
        const beforeDispatch = cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ECONNREFUSED'
        const response = await send(beforeDispatch && !selection.recovery_used ? { ...payload, recovery_used: true } : { ...payload, lookup_only: true })
        if (operation === 'start') blocked = undefined
        trace('recovered')
        return row(response.companion)
      } catch {
        exec.signal.throwIfAborted()
        const reason = JSON.stringify({ code: 'OUTCOME_UNKNOWN', request_id: payload.request_id, detail: '原观察回执未知，保留原身份核实，禁止重复派发。' })
        if (operation === 'start') { blocked = { key, reason, call }; trace('unknown') }
        throw new Error(reason)
      }
    }
  }

  function selectedWindow(ref: Json, evidenceOnly = false) {
    const { page, index } = views.resolve(String(ref), evidenceOnly)
    if (page.kind === 'observation' && index !== undefined) throw new Error('查看窗口时请使用窗口引用。')
    return { route: page.route, win: page.kind === 'windows' ? page.windows[index!]! : page.window }
  }

  const capture = createScreenCapture(ctx, binding, (ref, exec) => {
    views.scope(exec)
    return selectedWindow(ref)
  }, receiveAttachment, noteCheck)

  publish('screen_companion', '根代理委派持续观察。开启时指定目标和观察重点，状态查询及停止只传 operation（操作）和可选的 task_id（槽位），不得附设备编号。starting（启动中）表示已受理，按需说明进度，交由后台继续，不计时等待或重复启动。running（采集中）不代表已有观察结果。受阻时如实报告后结束评估，禁止自行轮询替代。', {
    task_id: {type:'string',description:'观察槽位编号，默认 1。并行任务显式选择其他槽位，默认最多 4 个。更新和停止须指明原槽位。'},
    worker_id: {type:'string',description:'worker_id（观察代理编号）。开启时可指定其他运行中任务返回的观察代理，关联任务合并推理。省略时复用观察重点相同的代理，要求独立新建可用 restart（重建）。'},
    operation: { type: 'string', required: true, enum: ['start', 'update', 'status', 'stop'], description: 'start（开启或更换目标、采集通道），update（沿用原槽位更新引导及观察区域，可传观察重点和两类唤醒条件；不带目标、设备、采集通道或观察代理编号），status（状态），stop（停止）。' },
    capture_structure: {type:'boolean',description:'按需订阅窗口结构并定期校准，不与图片选区混用。'},
    structure_target: {type:'string',description:'结构范围。传与目标窗口同次原生观察中的控件引用时只跟踪该子树。结构范围不改变其他通道范围。'},
    structure_property: propertyParameter,
    capture_images: {type:'boolean',description:'未指定图像与结构时沿用首次窗口观察的可用通道，其他目标默认采图。设为假不打开屏幕捕获。'},
    capture_audio: {type:'boolean',description:'启动时是否允许采集目标程序音，默认开启。关闭后受托代理不能自行开启。纯程序音任务关闭 capture_images（图片采集）并保留程序音。'},
    focus: { type: 'string', description: '开启或更新必填。写明观察重点、结束条件及展示要求。例如“按来源时间提交全部字幕译文，由程序展示最新一句，展示后继续观察，直到视频结束”。' },
    record_display: { type:'boolean',description:'record_display（普通展示与日记同文）：要求记下卡片的同一正文时设为真，允许正式提交省略发现正文。仅展示无记录要求时省略。' },
    wake_voice_when: { type: 'string', description: '开启或更新必填。只写何时唤醒主语音，无需播报填“无需”。展示要求写在 focus（观察重点）。' },
    wake_root_when: { type: 'string', description: '开启或更新必填。只写何时需要根代理介入，未能判断的异常默认交根。' },
    restart: { type: 'boolean', description: '归档旧观察会话并创建干净的新代理；默认保留。' },
    regions:regionsParameter,
    monitor_id: { type: 'string', description: '整屏截图返回的显示器标识；省略时在开始时绑定焦点屏。' },
    target: { type: 'string', description: '开启时必填：desktop（焦点显示器整屏）或执行层的窗口短引用。' },
  }, async (args, exec, device) => {
    const activation = views.scope(exec)
    if (args.task_id!==undefined && (typeof args.task_id!=='string' || !/^[1-8]$/.test(args.task_id))) throw new Error('观察槽位编号无效。')
    const slot:Row = args.task_id===undefined ? {} : {task_id:args.task_id}
    if (args.operation === 'status' || args.operation === 'stop') {
      if (Object.keys(args).some(k=>!['operation','task_id'].includes(k))) throw new Error('状态和停止只使用当前观察周期。')
      return { companion: await companion(args.operation, activation, exec, undefined, undefined, slot) }
    }
    if (args.operation !== 'update' && (args.operation !== 'start' || typeof args.target !== 'string')) throw new Error('开启持续观察须选择整屏或窗口。')
    const assignment = { focus: args.focus, wake_voice_when: args.wake_voice_when, wake_root_when: args.wake_root_when }
    if (!Object.values(assignment).every(v => typeof v === 'string' && v.trim() && v.length <= 2000)) {
      throw new Error('请同时指定观察重点与两类唤醒条件。')
    }
    if (args.capture_structure && (args.target==='desktop' || args.region !== undefined || args.monitor_id !== undefined))
      throw new Error('结构采集需要明确委派完整窗口。')
    const captureAudio = args.operation === 'start' && binding.audioAvailable !== true ? false : args.capture_audio
    if (args.regions !== undefined && (args.region !== undefined || args.watch_regions !== undefined)) throw new Error('统一观察区域与旧选区字段不能混传。')
    const watchRegions = args.regions === undefined ? args.watch_regions : wireRegions(args.regions) as Json
    if (args.capture_images === false && (!args.capture_structure && captureAudio === false || args.region !== undefined || args.monitor_id !== undefined || Array.isArray(watchRegions) && watchRegions.length > 0))
      throw new Error('至少开启一个通道，关闭图片时不能指定图片范围。')
    if (args.worker_id !== undefined) {
      if (args.operation !== 'start' || args.restart) throw new Error('仅开启时可指定已有观察代理，不能同时重建。')
      slot.worker_id = args.worker_id
    }
    const selection = { ...slot, ...(args.capture_structure===undefined?{}:{capture_structure:args.capture_structure}), ...(args.capture_images===undefined?{}:{capture_images:args.capture_images}), ...(captureAudio===undefined?{}:{capture_audio:captureAudio}), assignment: { ...assignment, ...(typeof args.record_display==='boolean'?{record_display:args.record_display}:{}) } as Row, restart: args.restart ?? false, ...(args.device_id === undefined ? {} : { device_id: args.device_id }), ...(args.region === undefined ? {} : { region: args.region }),
      ...(args.monitor_id === undefined ? {} : { monitor_id: args.monitor_id }),
      ...(watchRegions === undefined ? {} : { watch_regions: watchRegions }) }
    if (args.operation === 'update') {
      if (['target', 'device_id', 'region', 'monitor_id','capture_audio','capture_images','capture_structure','structure_target','structure_property'].some(key => key in args)) throw new Error('更新引导只作用于当前目标。')
      return { companion: await companion('update', activation, exec, undefined, undefined, selection) }
    }
    if (args.structure_target !== undefined || args.structure_property !== undefined) {
      if (args.capture_structure !== true || typeof args.structure_target !== 'string' || args.target === 'desktop')
        throw new Error('局部结构观察需要开启结构通道并指定同次观察的窗口和控件。')
      const {page,index,windowRef} = views.resolve(args.structure_target)
      if (page.kind !== 'observation' || index === undefined || !page.cuaGeneration || windowRef !== args.target)
        throw new Error('结构控件须来自目标窗口的同次原生观察。')
      Object.assign(selection, {structure_scope: {elementId:page.elements[index]!.element_id!,
        generation:page.cuaGeneration, ...(args.structure_property === undefined ? {} : {property:args.structure_property})}})
    }
    if (args.target === 'desktop') return { companion: await companion('start', activation, exec, undefined, undefined, selection, device) }
    if (args.monitor_id !== undefined) throw new Error('显示器标识仅用于整屏观察')
    if (typeof args.target !== 'string') throw new Error('开启持续观察须选择整屏或窗口。')
    let selected: ReturnType<typeof selectedWindow>
    try { selected = selectedWindow(args.target) }
    catch {
      // 过期引用仅作定位证据。重新查询后严格匹配同设备、同进程与窗口类，不直接复活旧引用。
      const prior = selectedWindow(args.target, true)
      const current = await windowList(prior.route.device_id!, exec)
      const hits = current.windows.filter(win => ['window_id', 'process_id', 'class_name'].every(key => win[key] === prior.win[key]))
      if (hits.length !== 1 || ['connection_generation', 'executor_generation'].some(key => prior.route[key] !== current.route[key])) {
        throw new Error('STALE_TARGET（目标已失效）：无法唯一核对原窗口，请报告受阻并结束本次评估。')
      }
      selected = { route: current.route, win: hits[0]! }
      Object.assign(selection, { recovery_used: true })
    }
    const { route, win } = selected
    if (!args.structure_target && !('recovery_used' in selection)) {
      const {page} = views.resolve(args.target)
      if (page.kind === 'observation' && page.seed) {
        if (args.capture_structure===undefined && args.capture_images===undefined && args.region===undefined && !(Array.isArray(watchRegions) && watchRegions.length > 0))
          Object.assign(selection,{capture_structure:true,capture_images:!!page.hasImage})
        if (selection.capture_structure) Object.assign(selection,{structure_seed:page.seed})
      }
    }
    // 完整窗口默认探测结构，画面通道仍沿用既有选择；显式关闭和选区限制优先。
    if (args.region===undefined && args.capture_structure===undefined && selection.capture_structure===undefined)
      Object.assign(selection,{capture_structure:true})
    // 已有执行层清单/观察绑定设备代次。原生窗口会话建立即复核句柄、进程和窗口类。
    return { companion: await companion('start', activation, exec, route, win, selection) }
  })

  publish('device_application', '查找目标设备已安装的应用，按已核对的应用引用启动或请求新实例。启动需进程控制授权。不能传程序路径或命令参数。',
    applicationParameters, (args, exec, selected) => applications.execute(args, exec, selected))

  publish('device_observe', '可按程序、标题或前台状态筛选，唯一匹配直接观察，否则每页12项。给 window.ref（窗口引用）可读控件及标尺图。原生窗口活动仅供参考，动作前仍会复核。', {
    near:{type:'object',description:'按截图内容坐标查询附近控件，返回原窗口和可操作引用。',additionalProperties:false,
      properties:{x:{type:'integer',required:true,description:'横坐标'},y:{type:'integer',required:true,description:'纵坐标'}}},
    expand:{type:'boolean',description:'有界扩大到200个控件。'},
    inspect:{type:'array',description:'局部结构。用同次观察的窗口作为目标，一次读取 1 至 16 个控件子树或属性。省略属性时读取该子树。',items:{
      type:'object',additionalProperties:false,properties:{target:{...target,required:true,description:'同一次观察的控件引用。'},property:propertyParameter}}},
    show_diff: { type: 'boolean', description: '填 true（开启）时，target（目标）必须是上一次原生观察返回的窗口引用。未发现差异不能证明画面未变。' },
    include_actions: { type: 'boolean', description: '列出控件支持的原生动作及参数类型。' },
    mode: { type: 'string', enum: ['auto','structure','visual','hybrid'], description: 'auto（自动）、structure（仅结构）、visual（仅图像）、hybrid（结构及图片）。' },
    app: { type: 'string', description: '程序文件名，精确匹配。' },
    title: { type: 'string', description: '窗口标题片段，唯一匹配时直接观察。' },
    foreground: { type: 'boolean', description: '按是否前台筛选。' },
    cursor: { type: 'string', description: '同一设备窗口清单的续页凭据，仅配合设备编号使用。' },
    device_id: device, target: { ...target, description: '窗口引用，整屏使用 desktop（桌面）并指定 visual（纯视觉）。不能传控件引用。' },
    ...(allowDirectCapture ? {region:regionParameter, monitor_id:{type:'string' as const,description:'桌面纯图像时指定设备资料中的显示器标识。'}, original: { type: 'boolean' as const, description: '纯视觉模式下只取窗口原图，不生成动作引用。整屏使用 desktop（桌面）目标。' }} : {}),
  }, observe = async (args, exec) => {
    if (args.inspect !== undefined) {
      if (!Array.isArray(args.inspect) || !args.inspect.length || args.inspect.length>16 || typeof args.target !== 'string' ||
          args.mode !== undefined && args.mode!=='structure' || Object.keys(args).some(k=>!['mode','target','inspect','device_id'].includes(k)))
        throw new Error('局部结构须指定窗口和一至十六个控件，不混用筛选、差异或图片选项。')
      const {page,index} = views.resolve(args.target)
      if (page.kind!=='observation' || index!==undefined || !page.cuaGeneration || args.device_id && args.device_id!==page.route.device_id)
        throw new Error('局部读取须使用原生观察的同一窗口。')
      const scopes = rows(args.inspect).map(query=>{
        const source=views.resolve(String(query.target))
        if (source.page!==page || source.index===undefined) throw new Error('控件不属于指定窗口的这次观察。')
        return {elementId:page.elements[source.index]!.element_id!,generation:page.cuaGeneration!,
          ...(query.property ? {property:query.property}:{})}
      })
      const result = await callback('/api/internal/dsh-bridge/device.observe',{
        request_id:randomUUID(), voice_session_id:binding.voiceSessionId,dsh_session_id:binding.dshSessionId,epoch:binding.epoch,
        context_revision:binding.revision,activation_id:views.scope(exec),...page.route,window_id:page.window.window_id!,
        include_pixels:false,max_depth:16,max_elements:100,
        inspect:{process_id:page.window.process_id!,class_name:page.window.class_name!,scopes}},exec.signal)
      const queries=rows(args.inspect)
      return {device_id:page.route.device_id!,observed_at:Date.now(),items:rows(result.items).map((item,i)=>({...queries[i],...item}))}
    }
    if (args.target === 'desktop' || args.original === true || args.region !== undefined || args.monitor_id !== undefined) {
      if (args.monitor_id !== undefined && (args.target!=='desktop' || typeof args.monitor_id!=='string' || !args.monitor_id.trim())
          || args.region !== undefined && args.target==='desktop' && !args.monitor_id)
        throw new Error('显示器选区须指定桌面和显示器标识，窗口选区只使用窗口引用。')
      if (!allowDirectCapture || args.mode !== 'visual' || !args.target ||
        Object.keys(args).some(k=>!['target','device_id','mode','original','monitor_id','region'].includes(k))) throw new Error('整屏或原图只接受明确目标和纯视觉模式。')
      return capture({target:args.target,...(args.region?{region:args.region}:{}),...(args.monitor_id?{monitor_id:args.monitor_id}:{}),...(args.device_id ? {device_id:args.device_id}:{})},exec)
    }
    const filtering = [args.app, args.title, args.foreground].some(v => v !== undefined)
    if (filtering) {
      if (typeof args.device_id !== 'string') throw new Error('请先选择设备。')
      if (args.target !== undefined || args.cursor !== undefined || args.show_diff !== undefined) throw new Error('筛选条件不与已有引用、续页或差异开关混用。')
      const match = (v: Json | undefined) => {
        if (v === undefined) return
        if (typeof v !== 'string' || !v.trim()) throw new Error('筛选条件不能为空。')
        return v.trim().toLowerCase()
      }
      const app = match(args.app), title = match(args.title)
      const source = await windowList(args.device_id, exec)
      const matches = source.windows.filter(win => (!app || String(win.executable_path).split(/[\\/]/).pop()?.toLowerCase() === app)
        && (!title || String(win.title).toLowerCase().includes(title))
        && (args.foreground === undefined || (win.foreground === true) === args.foreground))
      if (matches.length !== 1) {
        const cursor = views.next(source.route, matches, 0, source.expires)
        return { ...await overview(args.device_id, exec, cursor), matched: matches.length }
      }
      args = { ...args, target: views.add({kind:'windows',route:source.route, windows:matches}) + '.1' }
    }
    if (args.target === undefined) {
      if (typeof args.device_id !== 'string' || args.mode !== undefined || args.show_diff !== undefined || args.include_actions !== undefined) {
        throw new Error('查看概况需指定设备；查看图片、变化和动作请使用窗口引用。')
      }
      return overview(args.device_id, exec, args.cursor)
    }
    if (args.cursor !== undefined) throw new Error('读取指定窗口时不能传续页凭据。')
    if ([args.show_diff, args.include_actions].some(item => item !== undefined && typeof item !== 'boolean')) throw new Error('增量和动作查询开关应为布尔值。')
    const previous = args.show_diff === true ? views.resolve(String(args.target)).page : undefined
    if (previous && (previous.kind !== 'observation' || !previous.cuaGeneration)) throw new Error('增量观察需传上次原生窗口观察的引用。')
    const { route, win } = selectedWindow(args.target)
    if (args.device_id !== undefined && args.device_id !== route.device_id) throw new Error('引用不属于指定设备。')
    noteCheck(exec, route, win)
    const visual = args.mode === 'visual'
    if (visual && (args.show_diff || args.include_actions)) throw new Error('纯图像模式不读取控件变化或动作。')
    const include = args.mode !== 'structure'
    const result = await desktop.observe({ device_id: route.device_id!, window_id: win.window_id!,
      ...(args.expand || args.near ? {max_elements:200}:{}),include_image: include || !!args.near, ...(!args.near && (args.mode??'auto')==='auto'?{auto_image:true}:{}), ...(visual ? {visual_only:true} : {}),
      ...(previous ? { show_diff: true } : {}),
      connection_generation: route.connection_generation!, executor_generation: route.executor_generation! }, exec)
    const snapshot = row(result.snapshot)
    if (['window_id', 'process_id', 'class_name'].some(key => win[key] !== snapshot[key])) {
      throw new Error('窗口句柄、进程或窗口类别已变化，请重新查看设备概况。')
    }
    const projected = projectWindow(result, args, previous)
    if(args.near){
      const point=row(args.near), img=row(result.window_image??{}), bounds=row(img.screen_rect??{})
      const x=Number(point.x),y=Number(point.y)
      if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||!(x<Number(img.reference_width)&&y<Number(img.reference_height)))throw new Error('附近控件查询需要有效参考图坐标。')
      const sx=Number(bounds.x)+(x+.5)*Number(bounds.width)/Number(img.reference_width)
      const sy=Number(bounds.y)+(y+.5)*Number(bounds.height)/Number(img.reference_height)
      projected.nearby=rows(result.elements??[]).map((el,i)=>{
        const r=row(el.rect!),dx=Math.max(0,Number(r.x)-sx,sx-Number(r.x)-Number(r.width)),dy=Math.max(0,Number(r.y)-sy,sy-Number(r.y)-Number(r.height))
        return {i,d:Math.hypot(dx,dy),size:Number(r.width)*Number(r.height)}
      }).filter(e=>e.d<=48).sort((a,b)=>a.d-b.d||a.size-b.size).slice(0,12).map(e=>String(projected.observation_id)+'.'+(e.i+1))
    }
    return projected
  })

  function projectWindow(result:Row, args:Row, previous?:WindowView, taskId?:string, restore?:ViewRestore) {
    const visual = args.mode === 'visual'
    const include = args.mode !== 'structure'
    const snapshot = row(result.snapshot)
    const elements = !visual && result.structure_status === 'available' ? rows(result.elements) : []
    const image = result.window_image ? row(result.window_image) : null
    if (!elements.length && !image) throw new Error('目标窗口没有可读控件或可用图片。' + String(result.image_error || '请重新查看。'))
    const observedRoute = { device_id: result.device_id!, connection_generation: result.connection_generation!,
      executor_generation: result.executor_generation! }
    const evidence = result.cua ? row(result.cua) : undefined
    const page: WindowView = { kind: 'observation', observedAt:Number(result.observed_at), route: observedRoute,
      window: snapshot, observation: String(result.observation_id), elements, hasImage:!!image,
      ...(elements.length && typeof result.seed === 'string' ? {seed:result.seed} : {}),
      ...(evidence ? { cuaGeneration: String(evidence.generation), incomplete: !!(evidence.incomplete || evidence.truncated) } : {}) }
    if (!image && elements.length) page.geometryKey = 'structure'
    if (image?.coordinate_space === 'image_content' && snapshot.shot_hash) {
      page.geometryKey = digest([snapshot.shot_hash,image.content_rect,image.screen_rect])
    }
    const view = views.add(page, restore)
    const summary: Row = { device_id: result.device_id!, window: compactWindow(snapshot, view), observation_id: view,
      observed_at: result.observed_at!, capabilities: {structure: !!elements.length, visual: !!image, native: !!evidence},
      structure_quality: { readable: !!elements.length, control_count: elements.length, truncated: !!evidence?.truncated, incomplete: !!evidence?.incomplete } }
    if (evidence) {
      if (evidence.capturedAt) summary.structure_time_ms = evidence.capturedAt
      summary.window_activity = evidence.activity!
      summary.native_control = true
      if (evidence.incomplete || evidence.truncated) summary.notice = '控件树存在不可读或截断项。'
    }
    const compact = (el: Row, i: number) => compactElement(el, view + '.' + (i + 1), args.include_actions === true)
    if (previous && !previous.incomplete && evidence && previous.cuaGeneration === evidence.generation && !evidence.incomplete && !evidence.truncated
      && previous.route.connection_generation === observedRoute.connection_generation && previous.route.executor_generation === observedRoute.executor_generation
      && previous.window.executable_path === snapshot.executable_path && elements.length) {
      // 逐项比较完整的新快照。官方变化提示可能来自另一次观察，不能单独用作结果判断。
      const old = new Map(previous.elements.map((el, i) => [el.element_id, { el, i }]))
      const changed: Row[] = []
      elements.forEach((el, i) => {
        const prior = old.get(el.element_id)
        if (prior?.i !== i || JSON.stringify(prior.el) !== JSON.stringify(el)) changed.push(compact(el, i))
        old.delete(el.element_id)
      })
      summary.controls = changed
      summary.diff = { total: elements.length, changed: changed.length, removed: old.size,
        hint: evidence.changes!, notice: '仅列变化控件。无变化通知不代表画面未变，操作其他控件请重新完整查看。' }
    } else {
      if (elements.length) summary.controls = elements.map(compact)
      if (previous) summary.notice = '组件已换代或控件树不完整，已返回当前完整可读内容。'
    }
    if (include && image && (visual || args.mode === 'hybrid' || args.mode !== 'auto' && !summary.diff || !elements.length)) Object.assign(summary, imageResult(image))
    else if (include && result.image_error) summary.image_error = result.image_error
    if (!elements.length && result.structure_error) summary.structure_error = result.structure_error
    if (taskId) {
      const controls = rows(summary.controls ?? [])
      if (controls.length > 16) {
        summary.controls = controls.filter(item => !item.disabled && !['Window','Pane','Group','Text'].includes(String(item.role))).slice(0,16)
        summary.omitted = controls.length - summary.controls.length
      }
      summary.notice = image ? result.reused ? '末帧与原图一致，复用原件。' : '末窗口现场，点位使用图片内容坐标。' : '批次结束时的结构，可继续操作控件。按键、点位或未列控件请重新观察。'
      page.feedback = {taskId,summary}
    }
    return summary
  }

  publish('device_observation_read', '读取既有快照的同帧图片或控件详情，正文和表格执行实时读取并复核目标。', {
    target:{...target,required:true,description:'图片用窗口观察引用，其余使用控件引用。'},
    kind:{type:'string',required:true,enum:['image','details','text','table'],description:'同帧图片、快照详情、实时正文与选区、实时表格。'},
    original:{type:'boolean',description:'仅图片使用，是否取原图。'},
    limit:{type:'integer',description:'正文上限 1～20000，默认 20000。表格单元格 1～2000，默认 500。'},
  },async (args,exec):Promise<Row>=>{
    const {page,index}=views.resolve(String(args.target))
    if (page.kind!=='observation') throw new Error('需要已观察目标。')
    if (args.kind==='image') {
      if (index!==undefined || args.limit!==undefined) throw new Error('同帧图片只接受观察窗口及原图选项。')
      const pic=await desktop.image({device_id:page.route.device_id!,based_on:page.observation,
        variant:args.original?'original':'annotated'},exec)
      return {target:args.target!,observed_at:pic.observed_at!,...imageResult(row(pic.window_image),args.original===true)}
    }
    if (index===undefined || args.original!==undefined) throw new Error('控件读取须提供控件引用，不接受原图选项。')
    const element=page.elements[index]!
    if (args.kind==='details') {
      if (args.limit!==undefined) throw new Error('详情不接受数量限制。')
      return {observed_at:page.observedAt,control:compactElement(element,String(args.target),true)}
    }
    const table=args.kind==='table'
    const value=await run(table?'device_read_table':'device_read_text',{device_id:page.route.device_id!,based_on:page.observation,
      element_id:element.element_id!,...(args.limit===undefined?{}:{[table?'max_cells':'max_length']:args.limit})},exec)
    return {...taskSummary(row(value.task)),read_at:Date.now()}
  })

  publish('device_control', '同设备有序步骤。控件动作填控件引用，按键、窗口和点位动作填已观察窗口引用。弹窗流程可在一次调用中点击、等待弹窗、查找控件、填写并读回。采用默认等待时省略时限。系统粘贴同时需要窗口和文件写入授权。', {
    steps: stepsParameter,
    feedback:{type:'string',enum:['auto'],description:'自动精简反馈，尽量返回末窗口的新控件引用，点位操作、结构不足或异常时补图。'},
  }, async (args, exec) => {
    const steps=rows(args.steps??[])
    const split=steps.findIndex((step,i)=>i>0 && step.input_mode==='system' &&
      steps.slice(0,i).some(prev=>prev.action==='activate'&&prev.target===step.target))
    if(split===1 && steps[0]?.action==='activate' && steps.slice(1).every(s=>s.target===steps[0]?.target)){
      const first=computerAction(views,steps.slice(0,1))
      const reply=await desktop.control(first,exec)
      return {...reply,next_action:'本批只提交激活。核实回执并重新观察前台与焦点后，再提交剩余输入。'}
    }
    for(const step of steps){
      if(!step.point && step.action!=='drag' || typeof step.target!=='string'||step.target.startsWith('$'))continue
      const {page}=views.resolve(step.target)
      if(page.kind==='observation'&&!page.hasImage){
        const updated=await observe({target:step.target,mode:'hybrid'},exec)
        return {status:'not_dispatched',executed:false,observation:updated,
          next_action:'已补充参考图，请按新图重新定位，不沿用旧坐标。'}
      }
    }
    const input = computerAction(views,args.steps!)
    const result = await desktop.control(input, exec)
    if (typeof result.job_id === 'string') return result
    return computerResult('device_control', result, input)
  })

  publish('device_clipboard', '替换指定设备的文本剪贴板。读取剪贴板资料使用 device_materials（设备资料）。', {
    device_id: { ...device, required: true }, action: { type: 'string', enum: ['set'], required: true },
    text: { type: 'string', required: true, description: '替换正文，最多 20000 字符。' },
  }, async (args, exec) => {
    if (args.action !== 'set') throw new Error('剪贴板读取使用 device_materials（设备资料）。')
    return computerResult('device_clipboard', await run('device_clipboard', args, exec), args)
  })
  publish('device_process', '按进程编号终止进程。通过设备资料读取进程清单。', {
    device_id: { ...device, required: true }, action: { type: 'string', enum: ['kill'], required: true },
    pid: { type: 'integer', required: true, description: '要终止的进程编号。' },
    force: { type: 'boolean', description: '强制终止，默认关闭。' },
  }, async (args, exec) => {
    if (args.action !== 'kill') throw new Error('进程清单使用 device_materials（设备资料）。')
    return computerResult('device_process', await run('device_process', args, exec), args)
  })

  for (const tool of operations.values()) {
    // 只有这四个直接使用底层签名。其余内部操作均由上面的统一工具提供。
    if (!['device_file','device_task_query','device_notify','device_audio'].includes(tool.name)) continue
    // 文件图片及文件流使用宿主原生附件呈现，其规范引用也是后续写入所需输入。
    const definition: ToolDefinition = { ...tool, parameters:{...tool.parameters,additionalProperties:false}, async execute(args, exec) {
      let input = row(args)
      if (programBinding && tool.name==='device_task_query' && programAuthority(exec)?.()) {
        const original = typeof input.task_id==='string' ? programTaskDevice(binding,input.task_id) : undefined
        if(original && input.device_id && input.device_id!==original)throw Error('原任务编号属于另一设备。')
        if(!original&&!input.device_id)throw Error('未知原任务设备，请指定该任务的原设备编号。')
        input={...input,device_id:original??input.device_id!}
      }
      const value = row(await tool.execute(input, exec))
      const summary = computerResult(tool.name, value, input)
      if (tool.name === 'device_task_query' && summary.status !== 'unknown') {
        const current = views.feedback(summary.device_id, summary.task_id)
        if (current) summary.observation = current
      }
      return summary
    } }
    registerTool(deviceQueries.has(tool.name) ? declareCapability(definition, 'device-query') : definition)
  }
  return async (args, exec) => {
    const activation = views.scope(exec)
    const payload = { request_id: randomUUID(), voice_session_id: binding.voiceSessionId,
      dsh_session_id: binding.dshSessionId, epoch: binding.epoch, context_revision: binding.revision,
      activation_id: activation, input: args }
    const path = '/api/internal/dsh-bridge/device.materials'
    if (args.section === 'cursor' && args.action === 'read') {
      const model = exec.agent?.options
      if (model?.provider && model.model) {
        const info = await ctx.llm.resolveModelInfo(model.provider, model.model, exec.signal)
        if (info.inputModalities && !info.inputModalities.includes('image')) throw new Error('当前模型不支持光标图。')
      }
      const result = await receiveAttachment(path, payload, async (body, signal) => {
        const manifest = row(await body.readManifest())
        const value = row(manifest.material)
        if (value.status !== 'ready') { await body.expectEnd(); return { value } }
        const { frame } = await prepareDirectScreenCapture(binding, body, signal, 'cursor', manifest)
        return { value, content: renderImageParts(binding, row(row(frame).content).parts as Json[]) }
      }, exec.signal)
      if (views.scope(exec) !== activation) throw new Error('资料读取所属执行范围已结束。')
      return result
    }
    const value = row(await callback(path, payload, exec.signal))
    if (views.scope(exec) !== activation) throw new Error('资料读取所属执行范围已结束。')
    if (value.status === 'ready' && ['windows', 'apps', 'overview'].includes(String(args.section ?? 'overview'))) {
      const apps = args.section === 'apps' ? rows(value.items) : []
      const windows = args.section === 'apps' ? apps.flatMap(app => visibleWindows(app.windows))
        : args.section === 'windows' ? visibleWindows(value.items) : value.foreground ? visibleWindows([value.foreground]) : []
      const route = { device_id: value.id!, connection_generation: value.connection_generation!, executor_generation: value.executor_generation! }
      const group = views.add({ kind: 'windows', route, windows })
      const compact = windows.map((w, i) => compactWindow(w, group + '.' + (i + 1)))
      if (args.section === 'windows') value.items = compact
      else if (args.section === 'apps') {
        let index = 0
        value.items = apps.map(app => ({ name: app.name!, windows: rows(app.windows).map(() => compact[index++]!) }))
      } else value.foreground = compact[0] ?? null
      delete value.connection_generation
      delete value.executor_generation
    }
    return { value }
  }
}

export function computerResult(name: string, value: Row, args: Row = {}): Row {
  if (typeof value.job_id === 'string' || value.executed === false) return value
  if (name === 'device_control' && value.outcome) {
    const task = row(value.outcome)
    const common = { device_id: value.device_id!, task_id: value.request_id!,
      ...(value.observation ? {observation:value.observation} : {}), ...(value.next_action ? {next_action:value.next_action} : {}) }
    if (task.operation === 'desktop.batch' || value.action === 'multi_action') {
      const result=batchSummary(task)
      return {...common,...result,...(value.recovered?{recovered:true}:{})}
    }
    if (task.operation === 'cua.control' || task.operation === 'type' || task.status === 'failed') return { ...common, ...taskSummary(task) }
    if (!['succeeded', 'completed'].includes(String(task.status))) return { ...common, status: '待确认' }
    const data = row(task.result ?? {})
    if (data.completed_steps) return { ...common, ...taskSummary(task) }
    return { ...common, status: '已执行', detail: '执行器已返回，界面效果待观察。' }
  }
      if (name === 'device_file' && value.presentation) {
        if (value.presentation === 'text') return { presentation: 'text', text: value.text!, path: value.path! }
        return { presentation: value.presentation, path: value.path!, attachment: value.attachment! }
      }
      if (name === 'device_task_query' && !value.task) return { status: '未找到原任务' }
      if (value.task) return { device_id: value.device_id ?? args.device_id!, task_id: value.request_id ?? args.task_id!,
        ...(value.terminal_id ? { terminal_id: value.terminal_id } : {}), ...taskSummary(row(value.task)) }
      return row(taskData(value))
}
