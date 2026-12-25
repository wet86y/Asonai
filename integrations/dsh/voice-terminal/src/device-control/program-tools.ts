import { executionId } from '../shared/execution-identity.js'
import { Cooperation } from './cooperation.js'
/** 官方电脑对象的项目派发适配。每次调用仍经过设备目标校验和持久任务台账。 */
import { traceVoice } from '../shared/voice-trace.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { DeviceToolBinding, DeviceToolCallback, DeviceTarget } from './types.js'
import type { Json } from '../shared/protocol.js'
import { programAuthority } from '../shared/program-authority.js'
import { row, type Row } from './computer-view.js'
import { validateProgramOperation } from './program-schema.js'
import { CallbackError } from '../shared/callback.js'
import type { CuaOperation } from '@deepseek-ai/dsh-cua/api'
import { NativeScreenshotResult } from '@deepseek-ai/dsh-cua/protocol'
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import { CuaCoordinates, NativeError, observeNativeWindows } from './official-computer-operations.js'
import { sanitizeVisible } from './sanitize.js'

export const officialComputerMethods = [
  'getCapabilities','listApps','findApps','getApp','launchApp','activate','show','listWindows','getState',
  'listActions','getActionSchema','performAction','invoke','mouseMove','toggleMouse','click','setValue',
  'selectText','typeText','paste','pressKey','sendKeyEvent','scroll','drag','screenshot',
] as const

// 每台设备使用独立的随机序列。UUID（通用唯一编号）第八版末 32 位为程序序号，
// 与原生组件的注销区间对应。跨激活共享计数器，重启或用尽时更换随机前缀。
const programSequences = new Map<string, { prefix: string; next: number }>()
const programRequests = new WeakMap<DeviceToolBinding, {activation:string;devices:Map<string,string>}>()

/** 当前会话的原任务设备归属。切换设备不改变已经派发的请求。 */
export function programTaskDevice(binding: DeviceToolBinding, request: string): string | undefined {
  const requests = programRequests.get(binding)
  return requests?.activation === executionId(binding) ? requests?.devices.get(request) : undefined
}
function nextProgramId(device: string): string {
  let sequence = programSequences.get(device)
  if (!sequence || sequence.next > 0xffffffff) {
    const id = randomUUID()
    sequence = { prefix: id.slice(0, 14) + '8' + id.slice(15, 28), next: 0 }
    programSequences.set(device, sequence)
  }
  return sequence.prefix + (sequence.next++).toString(16).padStart(8, '0')
}

export function createProgramTool(binding: DeviceToolBinding, callback: DeviceToolCallback,
  handoff?: (value:Json, target:DeviceTarget, generation:string, params:Row, exec:import('@deepseek-ai/dsh-tools').ToolRunContext)=>Json): ToolDefinition {
  const images = new WeakMap<object, import('@deepseek-ai/dsh-attachment').ImageAttachmentRef[]>()
  let activation: string | undefined
  let programOwner: string | undefined
  let programGeneration: string | undefined
  const handles = new Map<string, { device: string; generation: string }>()
  let selectedTarget: DeviceTarget | undefined
  let heldInputsPossible = false
  let heldCleanup: {owner: string | undefined; done: Promise<void>} | undefined
  const releases = new Map<string, Record<string, Json>>()
  let coordinates = new CuaCoordinates()
  let selectedDevice: string | undefined
  // 原生就绪票号不传给脚本。只有上一条已结算动作可提供一次监听依据。
  let observation: {ticket:string;target:DeviceTarget;owner:string;generation:string;at:number}|undefined
  let sequence=0
  const retry = new Map<string, Record<string, Json>>()
  binding.releaseProgramInputs = async () => {
    binding.cooperation?.close()
    observation=undefined;sequence++
    // 先摘下原实例。迟到的清理回执不能重置新设备或删除它的票号。
    const pending = new Map(releases)
    const previous = new Map(retry)
    releases.clear(); retry.clear()
    programOwner=undefined;programGeneration=undefined;selectedDevice=undefined;selectedTarget=undefined;heldInputsPossible=false;handles.clear();coordinates=new CuaCoordinates()
    const errors: unknown[] = []
    for (const [id, payload] of [...pending, ...previous]) {
      try {
        const reply=await callback('/api/internal/dsh-bridge/device.program.release', {...payload,request_id:randomUUID()}, AbortSignal.timeout(6000))
        if (reply.result !== 'released') throw new Error('持续输入释放未获设备确认。')
      } catch (error) {
        // 仅在下次清理时按原身份补试一次。无效票号不再排队，冲突响应也可能表示真实按键未释放。
        if (!previous.has(id) && !(error instanceof CallbackError && [401,403,422].includes(error.status))) {
          retry.set(id, payload)
        }
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors,'原设备持续输入释放尚未确认。')
  }
  binding.releaseHeldInputs = () => {
    observation=undefined;sequence++
    if (!heldInputsPossible) return Promise.resolve()
    const originalOwner=programOwner
    if (heldCleanup && heldCleanup.owner===originalOwner) return heldCleanup.done
    const payloads=[...releases.values()]
    const done=(async()=>{
      const errors: unknown[] = []
      for (const payload of payloads) {
        try {
          const reply=await callback('/api/internal/dsh-bridge/device.program.release', {...payload,held_only:true,request_id:randomUUID()}, AbortSignal.timeout(6000))
          if (reply.result !== 'released') throw new Error('原程序持续输入释放未获设备确认。')
        } catch(error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors,'原程序持续输入释放尚未确认。')
      if (programOwner===originalOwner) heldInputsPossible=false
    })()
    const cleanup={owner:originalOwner,done}
    heldCleanup=cleanup
    return done.finally(()=>{if (heldCleanup===cleanup) heldCleanup=undefined})
  }
  binding.useProgramDevice = device => {
    if (selectedDevice && selectedDevice !== device) throw new Error('请先使用 cua.device（选择设备）清理旧设备程序。')
    selectedDevice=device
  }
  binding.selectProgramDevice = async device => {
    if(selectedDevice && selectedDevice!==device) {
      void binding.releaseProgramInputs?.().catch(error =>
        traceVoice(binding, 'computer/release', { detail: String(error) }))
    }
    selectedDevice=device
  }
  return { name: 'cua', description: '官方电脑对象的私有设备操作，仅由 computer_run（电脑程序）绑定调用。',
    parameters: { type:'object', required:['method','params'], additionalProperties:false, properties: {
      method: { type: 'string', description: '官方电脑操作名称。' },
      params: { type: 'object', additionalProperties: true, description: '经官方对象校验的操作参数。' },
      device_id: { type: 'string', description: '目标设备编号。' },
    } },
    output: { schema: {}, render: (args, value) => {
      const image = args && typeof args === 'object' ? images.get(args) : undefined
      return image ? [...(row(args).method==='batch'?[{type:'text' as const,text:JSON.stringify(value)}]:[]),...image.map(attachment=>({type:'image' as const,attachment}))] : [{type:'text' as const,text:JSON.stringify(value)}]
    } },
    async execute(input, exec) {
      let args = row(input) as {method:string;params:Json;device_id?:string}
      let request: string | null = null
      let deviceId: string | null = null
      let submitted = false
      let succeeded = false
      let operationDispatched: boolean | null = null
      const fail = (code:string, detail:string, status:string, dispatched:boolean|null, extra:Row={}, cause?:unknown) =>
        new ProgramFailure(JSON.stringify({code,request_id:request,device_id:deviceId,status,dispatched,
          detail:sanitizeVisible(detail,1000),next_action:status==='unknown'?'查询原任务，禁止重放。':
            status==='succeeded'?'按需重新取得缺失的观察或查询原任务，禁止重放已完成动作。':'按错误原因重新观察或修正参数，不自动重放。',
          ...extra}),{cause})
      const signal = exec.signal
      try {
      const execution=executionId(binding)
      if (!programAuthority(exec)?.() || !execution || binding.state !== 'active') throw new Error('官方电脑操作仅供当前根程序调用。')
      if (activation !== execution) {
        binding.cooperation?.close()
        observation=undefined;sequence++
        handles.clear();coordinates=new CuaCoordinates();activation=execution;programOwner=undefined;programGeneration=undefined
        programRequests.set(binding,{activation,devices:new Map()})
      }
      if(args.method==='programBackground'){
        binding.cooperation?.close()
        sequence++
        return {mode:'background'}
      }
      let intent:string|undefined
      if(args.method==='programPointerStep'){
        const step=row(args.params)
        if(typeof step.intent!=='string'||!/^[0-9a-f]{32}$/.test(step.intent)||
           (step.method!=='toggleMouse'&&step.method!=='mouseMove')||row(step.fields).useSystemInput!==true)
          throw Error('鼠标手势参数无效。')
        intent=step.intent
        args={...args,method:step.method,params:step.fields!}
      }
      const sourceIdentity=args.method==='programInputIdentity'
      if(sourceIdentity)args={...args,method:'inspectWindow'}
      const shared=args.method==='programShared'
      if(shared){
        binding.cooperation?.close()
        args={...args,method:'inspectWindow'}
      }
      if(args.method==='programReady'){
        const source=observation
        observation=undefined
        if(!source||source.owner!==programOwner||source.generation!==programGeneration||
          performance.now()-source.at>2000)return false
        const serial=sequence
        try{
          const {kind,title,ms,selector}=row(args.params)
          const terms=Array.isArray(title)?title:[title]
          if(typeof kind!=='string'||!['edit','submit','read','window','title','control','freshEdit'].includes(kind)||
            !terms.length||terms.length>8||terms.some(t=>typeof t!=='string'||t.length>128||!!t!==(kind==='title'))||
            typeof ms!=='number'||!Number.isInteger(ms)||ms<150||ms>30000)return false
          if(kind==='control'){
            const match=row(selector)
            if(Object.keys(match).length!==2||typeof match.role!=='string'||!/^[A-Za-z]{1,80}$/.test(match.role)||
              typeof match.name!=='string'||!match.name.length||match.name.length>256||match.name.includes('\0'))return false
          }else if(selector!==undefined)return false
          const current=()=>serial===sequence&&programOwner===source.owner&&activation===executionId(binding)&&
            programGeneration===source.generation&&!signal.aborted&&programAuthority(exec)?.()
          const target=source.target
          const budget=Math.min(ms-25,3000)
          const deadline=performance.now()+budget
          const stop=AbortSignal.any([signal,AbortSignal.timeout(budget)])
          // 设备事件只唤醒一次复查。旧设备和窗口状态按剩余预算分布采样，不在输入通道等待。
          const maxProbes=10
          let interval=0
          for(let attempt=0;attempt<maxProbes;attempt++){
            if(!current()||performance.now()+interval>=deadline)break
            if(interval)await pause(interval,undefined,{signal:stop})
            if(!current()||performance.now()>=deadline)break
            const active=binding.resolveExecutionDevice?.(exec,undefined,target.deviceId)
            if(active?.deviceId!==target.deviceId||active.connectionGeneration!==target.connectionGeneration||
              active.executorGeneration!==target.executorGeneration)break
            const id=randomUUID()
            const waitMs=Math.floor(deadline-performance.now()-15)
            if(waitMs<1)break
            const response=await callback('/api/internal/dsh-bridge/device.action',{
              request_id:id,voice_session_id:binding.voiceSessionId,dsh_session_id:binding.dshSessionId,
              epoch:binding.epoch,context_revision:binding.revision,activation_id:activation!,
              device_id:target.deviceId,connection_generation:target.connectionGeneration,executor_generation:target.executorGeneration,
              operation:'desktop.execute',arguments:{owner:source.owner,generation:source.generation,method:'programReady',
                params:{ticket:source.ticket,kind,title:title!,waitMs,...(selector?{selector}:{})}},timeout_ms:3000,
            },stop)
            const task=row(response.task),result=row(task.result)
            if(!current()||stop.aborted||task.request_id!==id||task.device_id!==target.deviceId||
              task.status!=='succeeded'||result.generation!==source.generation)return false
            if(result.value==='ready'){
              const actual=binding.resolveExecutionDevice?.(exec,undefined,target.deviceId)
              return actual?.deviceId===target.deviceId&&actual.connectionGeneration===target.connectionGeneration&&
                actual.executorGeneration===target.executorGeneration&&performance.now()<deadline
            }
            if(result.value==='changed'){interval=0;continue}
            if(result.value!=='pending'&&result.value!=='listening')break
            const remaining=deadline-performance.now()
            if(remaining<24)break
            // 首次短间隔捕捉即时就绪，再把余下的取样均匀分配至截止前。
            interval=Math.max(12,Math.floor(attempt===0?32:remaining/(maxProbes-attempt)))
          }
        }catch{/* 可选监听不可用；不重放前序动作，不改变原计时。 */}
        return false
      }
      const serial=++sequence
      observation=undefined
      const admitted = validateProgramOperation(args.method,args.params)
      let parameters = {...row(admitted.params)}
      const initialHandle = typeof parameters.appHandle==='string'?parameters.appHandle:undefined
      deviceId=(initialHandle?handles.get(initialHandle)?.device:undefined)??selectedDevice??null
      const operationCoordinates = coordinates
      const prepare=(method:string,parameters:Row,afterShot=false)=>{
        if (!afterShot&&['mouseMove','click','scroll','drag','toggleMouse'].includes(method)) {
          parameters = operationCoordinates.parameters({method,params:parameters} as CuaOperation)
        }
        if(method==='findApps')parameters.maxAppMatches=20
        if(method==='getState'){parameters.maxElements??=2000;parameters.maxDepth??=25}
        if(method==='paste')Object.assign(parameters,{maxClipboardBytes:32*1024*1024,pasteReadTimeoutMs:5000,maxElements:2000,maxDepth:25})
        if(method==='drag')Object.assign(parameters,{durationMs:400,steps:20})
        return parameters
      }
      if(args.method==='batch'){
        const shots = new Set<string>()
        parameters.steps=(parameters.steps as {method:string;params:Row;fromStep?:number}[]).map(step=>{
          const key=step.fromStep===undefined ? JSON.stringify([step.params.appHandle,step.params.windowId]) : 'step:'+step.fromStep
          const pixels=shots.has(key)&&['click','mouseMove','scroll','drag','toggleMouse'].includes(step.method)
            && ('x' in step.params || 'fromX' in step.params)
          if(step.method==='screenshot')shots.add(key)
          const params=prepare(step.method,{...step.params},pixels)
          return {...step,params}
        })
      }
      else parameters=prepare(args.method,parameters)
      const batch = args.method==='batch' ? (parameters.steps as {method:string;params:Row;fromStep?:number}[]) : undefined
      if(batch)for(const step of batch)if(step.fromStep===undefined&&!handles.has(String(step.params.appHandle)))throw fail('STALE_APP','批次应用对象已失效，请重新选择。','failed',false)
      const prior = typeof parameters.appHandle === 'string' ? handles.get(parameters.appHandle) : batch?.length ? handles.get(String(batch[0]!.params.appHandle)) : undefined
      if (parameters.appHandle && !prior) throw fail('STALE_APP','应用对象已失效，请重新选择应用。','failed',false)
      const target = binding.resolveExecutionDevice?.(exec, args.device_id, prior?.device)
      if (!target) throw new Error('电脑操作未绑定执行设备。')
      deviceId=target.deviceId
      if (selectedTarget?.deviceId===target.deviceId && (selectedTarget.connectionGeneration!==target.connectionGeneration || selectedTarget.executorGeneration!==target.executorGeneration)) {
        void binding.releaseProgramInputs?.().catch(error => traceVoice(binding, 'computer/release', {detail:String(error)}))
        if (prior || batch) throw fail('STALE_APP','原设备连接或执行器已换代，请重新选择应用。','failed',false)
      }
      binding.useProgramDevice?.(target.deviceId)
      selectedTarget=target
      const cleanup=heldCleanup
      if (cleanup && cleanup.owner===programOwner) {
        await cleanup.done.catch(error => traceVoice(binding, 'computer/release', {detail:String(error)}))
        signal.throwIfAborted()
        if (activation!==executionId(binding) || !programAuthority(exec)?.()) throw Error('原电脑程序已结束。')
        const current=binding.resolveExecutionDevice?.(exec, target.deviceId)
        if (!current || current.connectionGeneration!==target.connectionGeneration || current.executorGeneration!==target.executorGeneration)
          throw fail('STALE_APP','原设备连接或执行器已换代，请重新选择应用。','failed',false)
      }
      programOwner ??= String(exec.agent!.id)+':'+activation+':'+nextProgramId(target.deviceId)
      const requestId = randomUUID()
      request=requestId
      const taskDevices=programRequests.get(binding)!.devices
      taskDevices.set(requestId,target.deviceId)
      const generation=prior?.generation ?? programGeneration
      for(const step of batch??[]){
        if(step.method!=='sceneAction')continue
        const proof=binding.cooperation?.resolve(step.params,target)
        if(!proof)throw fail('SCENE_CHANGED','该当步引用已过期或窗口不匹配。使用最新现场重判，未派发。','failed',false)
        delete step.params.ref
        step.params.proof=proof
      }
      const operation = { method: args.method, params: parameters, owner: programOwner, ...(generation ? { generation } : {}) }
      signal.throwIfAborted()
      const execute = async (): Promise<Row> => {
          const payload = {
            request_id: requestId, voice_session_id: binding.voiceSessionId, dsh_session_id: binding.dshSessionId,
            epoch: binding.epoch, context_revision: binding.revision, activation_id: activation!,
            device_id: target.deviceId, connection_generation: target.connectionGeneration, executor_generation: target.executorGeneration,
            operation: 'desktop.execute', arguments: operation,
            ...(intent?{pointer_intent:intent}:{}),
            // 外层保留冷启动和传输时间，实际动作从原生助手收到请求起单独计时。
            timeout_ms: officialComputerMethods.some(method => method === args.method) ? 60_000 : 30_000,
          }
          const releaseIdentity = {
            voice_session_id:payload.voice_session_id,dsh_session_id:payload.dsh_session_id,epoch:payload.epoch,
            context_revision:payload.context_revision,activation_id:payload.activation_id,
          }
          // 回执丢失时仍能按宿主原请求对账，不能只依赖响应中的票号。
          releases.set(requestId,{...releaseIdentity,operation_request_id:requestId})
          let reply: Record<string, Json>
          submitted=true
          binding.cooperation?.noteRequest(target,args.method,parameters)
          const holds = (method:string, params:Row) => ['sendKeyEvent','toggleMouse'].includes(method) && params.direction==='down'
          if (holds(args.method, parameters) || batch?.some(step=>holds(step.method, step.params))) heldInputsPossible=true
          try { reply = await callback('/api/internal/dsh-bridge/device.action', payload, signal) }
          catch (error) {
            if (error instanceof CallbackError && ([401,403,422].includes(error.status) || error.code === 'DEVICE_NOT_DISPATCHED' || error.code === 'OBSERVATION_EXPIRED')) {
              releases.delete(requestId)
              throw fail(errorCode(error.code,'DEVICE_NOT_DISPATCHED'),error.detail||'设备未派发操作。','failed',false,{},error)
            }
            throw fail('DESKTOP_OUTCOME_UNKNOWN',`电脑操作结果待确认，请查询原任务 ${requestId}。`,'unknown',null,{},error)
          }
          if (typeof reply.release_ticket === 'string' && releases.delete(requestId)) {
            releases.set(reply.release_ticket,{...releaseIdentity,release_ticket:reply.release_ticket})
          }
          const task = reply.task && typeof reply.task==='object' && !Array.isArray(reply.task) ? row(reply.task) : {}
          if (task.request_id !== requestId || task.device_id !== target.deviceId) {
            throw fail('DESKTOP_OUTCOME_UNKNOWN',`电脑操作未取得成功终态，请按原任务 ${requestId} 查询。`,'unknown',null)
          }
          const result=task.result&&typeof task.result==='object'&&!Array.isArray(task.result)?row(task.result):{}
          if (task.status !== 'succeeded') {
            const failure = result.error && typeof result.error === 'object' && !Array.isArray(result.error) ? row(result.error) : result
            const nativeCode = errorCode(failure.native_code,'')
            const outcomeCode = errorCode(failure.code ?? result.code,'')
            const code = nativeCode || outcomeCode || 'DESKTOP_OPERATION_FAILED'
            const unknown = task.status !== 'failed' || outcomeCode==='DESKTOP_OUTCOME_UNKNOWN' || failure.outcome_unknown === true || result.outcome_unknown === true
            const dispatched=unknown?null:dispatchState(failure.dispatched ?? result.dispatched)
            let detail=typeof failure.message==='string'?failure.message:typeof failure.detail==='string'?failure.detail:'电脑操作未完成。'
            let next=dispatched===null ? '查询原任务，禁止重放。' : '按错误原因重新观察或修正参数，不自动重放。'
            if (code==='PERMISSION_DENIED_TARGET_HIGHER' && !unknown) {
              // 仅在原生组件明确报告权限差异后核对目标身份，不增加正常操作往返。
              detail='目标应用的系统权限高于当前控制进程。'
              try {
                const identity=await callback('/api/internal/dsh-bridge/device.permission',{
                  ...releaseIdentity,request_id:randomUUID(),device_id:target.deviceId,
                  connection_generation:target.connectionGeneration,executor_generation:target.executorGeneration,action:'status',
                },signal)
                if(identity.device_id===target.deviceId && identity.permission_state==='standard') {
                  detail=binding.isServer?.(target.deviceId)
                    ? '当前程序权限不足，无法操作该应用。请在设置中开启「以管理员身份启动」，重启程序后再试。'
                    : '目标电脑的运行权限不足，请在目标电脑开启「以管理员身份启动」并重启程序。'
                  next='根代理通过 publish_voice_information（主语音信息投递）发送一次 user_notice（用户提醒），不申请提权或自动重试。'
                }
              } catch { signal.throwIfAborted() }
            }
            const evidence=failure.evidence??result.evidence
            throw fail(code,detail,unknown?'unknown':'failed',dispatched,{
              ...(nativeCode?{native_code:nativeCode}:{}),...(outcomeCode&&outcomeCode!==code?{outcome_code:outcomeCode}:{}),
              ...(failure.feedback_unavailable===true||result.feedback_unavailable===true?{feedback_unavailable:true,material_code:'RESULT_BODY_UNAVAILABLE'}:{}),
              ...(evidence?{evidence:safeEvidence(evidence)}:{}),next_action:next})
          }
          succeeded=true
          operationDispatched=dispatchState(result.dispatched ?? (result.value && typeof result.value==='object' && !Array.isArray(result.value)?result.value.dispatched:null))
          if (batch && operationDispatched===null && result.value && typeof result.value==='object'&&!Array.isArray(result.value)) {
            const steps=result.value.completed_steps
            if (Array.isArray(steps)&&steps.length) {
              const states=steps.map(step=>step&&typeof step==='object'&&!Array.isArray(step)?dispatchState(step.dispatched):null)
              operationDispatched=states.includes(true)?true:states.every(state=>state===false)?false:null
            }
          }
          if(result.feedback_unavailable===true && (args.method!=='batch'||!result.value))throw fail('RESULT_BODY_UNAVAILABLE',
            '原设备任务已结算，结果正文未交付；请查询原任务，禁止重放已完成动作。','succeeded',operationDispatched)
          const capture=async(value:Json,appHandle:string,windowId:string)=>{
            const native=NativeScreenshotResult.safeParse(value)
            if(!native.success||native.data.windowId!==windowId) {
              throw fail('NATIVE_PROTOCOL','原生截图格式或目标窗口不匹配，请重新取得截图。','succeeded',operationDispatched)
            }
            const screenshot=native.data
            try {
              const attachments=binding.attachments
              if(!attachments)throw Error('电脑截图附件服务不可用。')
              let [image]=await admitEncodedImages(attachments,[{data:screenshot.data,mediaType:screenshot.mimeType,name:'computer-window.png'}])
              if(!image)throw Error('电脑截图未收纳。')
              const original=image.originalDimensions??image
              if(original.width!==screenshot.pixelWidth||original.height!==screenshot.pixelHeight)throw Error('原生截图尺寸与实际图片不一致。')
              const agent=exec.agent
              const route=agent?.session?.requestHeader()?.config
              const provider=route?.provider??agent?.options?.provider,model=route?.model??agent?.options?.model
              const llm=agent?.ctx?.get('llm')
              if(llm&&provider&&model){
                const prepared=await attachments.readImageRequest(image,llm.imageRequestTarget(provider,model,image),signal)
                if(prepared.width!==image.width||prepared.height!==image.height)image=await attachments.saveImage({data:prepared.data,mediaType:prepared.mediaType})
                operationCoordinates.screenshot(appHandle,windowId,screenshot.bounds,prepared)
              }else operationCoordinates.screenshot(appHandle,windowId,screenshot.bounds,image)
              if(input&&typeof input==='object'){const existing=images.get(input)??[];existing.push(image);images.set(input,existing)}
              return image
            } catch(error) {
              throw fail('IMAGE_DELIVERY_UNAVAILABLE','原设备截图已结算，附件未交付，请重新取得截图。','succeeded',operationDispatched,{},error)
            }
          }
          if(args.method==='screenshot'){
            const image=await capture(result.value!,String(parameters.appHandle),String(parameters.windowId))
            return {generation:result.generation!,value:{image:image.attachmentId}}
          }
          if(batch){
            const value=row(result.value)
            const steps=Array.isArray(value.completed_steps)?value.completed_steps:[]
            const projected:Json[]=[]
            for(const raw of steps){
              const step=row(raw),index=Number(step.index)
              const material=step.result&&typeof step.result==='object'&&!Array.isArray(step.result)?row(step.result):{}
              const materialFailure=(code:string, detail:string) => ({feedback_unavailable:true,code,request_id:requestId,
                device_id:target.deviceId,status:'succeeded',dispatched:dispatchState(step.dispatched),detail,
                next_action:'按需重新取得缺失的观察或查询原任务，禁止重放已完成动作。'})
              if(material.feedback_unavailable===true){projected.push({...step,result:materialFailure(errorCode(material.code,'RESULT_BODY_UNAVAILABLE'),
                '原设备操作已完成，结果正文未交付。')});continue}
              if(batch[index]?.method!=='screenshot'){projected.push(raw);continue}
              try {const image=await capture(step.result!,String(step.appHandle??batch[index]!.params.appHandle),String(step.windowId??batch[index]!.params.windowId))
              projected.push({...step,result:{type:'image',attachment:JSON.parse(JSON.stringify(image)) as Json}})}
              catch {projected.push({...step,result:materialFailure('IMAGE_DELIVERY_UNAVAILABLE','原设备操作已完成，截图附件未交付。')})}
            }
            value.completed_steps=projected
            if (typeof value.feedback_error==='string'||result.feedback_unavailable===true) value.feedback_failure={
              code:errorCode(value.feedback_error,result.feedback_unavailable===true?'RESULT_BODY_UNAVAILABLE':'FEEDBACK_UNAVAILABLE'),
              request_id:requestId,device_id:target.deviceId,status:'succeeded',dispatched:operationDispatched,
              detail:'原批次已结算，末态反馈未交付。',next_action:'重新观察目标，禁止重放已完成动作。'}
            return {...result,value}
          }
          return result
      }
      const completed = await execute()
      signal.throwIfAborted()
      if (activation !== executionId(binding) || programOwner !== operation.owner || !programAuthority(exec)?.()) throw Error('原电脑程序已结束。')
      let value = completed.value ?? null
      if (typeof completed.generation !== 'string') throw fail('NATIVE_PROTOCOL','电脑组件未回传实例代次。','succeeded',operationDispatched)
      programGeneration=completed.generation
      if(serial===sequence&&typeof completed.readinessId==='string'&&/^[a-f0-9]{32}$/.test(completed.readinessId)){
        observation={ticket:completed.readinessId,target,owner:operation.owner,generation:completed.generation,at:performance.now()}
      }
      if (args.method === 'getApp') handles.set(String(row(value).appHandle), {device:target.deviceId,generation:completed.generation})
      if(shared){
        if(serial!==sequence)throw Error('同屏目标已切换。')
        const win=row(row(value).window)
        if(String(win.windowId)!==parameters.windowId)throw Error('原窗口身份不一致。')
        binding.cooperation=new Cooperation(binding,callback,target,win,String(parameters.appHandle))
        return {mode:'shared',device_id:target.deviceId,windowId:win.windowId!}
      }
      if(sourceIdentity){
        const {windowId,processId,className}=row(row(value).window)
        return {windowId:windowId!,processId:processId!,className:className!}
      }
      if(args.method==='inspectWindow' && handoff) return handoff(value,target,completed.generation,parameters,exec)
      try {
        if(args.method==='getState'||args.method==='listWindows')value=observeNativeWindows(admitted as Extract<CuaOperation,{method:'getState'|'listWindows'}>,value,operationCoordinates)
        if(args.method==='batch'&&row(value).observation){
          const state=row(row(value).observation)
          row(value).observation=observeNativeWindows({method:'getState',params:{appHandle:state.appHandle,windowId:state.windowId}} as Extract<CuaOperation,{method:'getState'}>,state,operationCoordinates)
        }
      } catch(error) {
        throw fail(error instanceof NativeError?errorCode(error.code,'NATIVE_PROTOCOL'):'NATIVE_PROTOCOL','原设备观察结果无法解析，请重新观察。','succeeded',operationDispatched,{},error)
      }
      if (args.method === 'getCapabilities') return {
        ...row(value), platform:'windows', methods:[...officialComputerMethods], appLevelAccessibility:false,
        systemInput:true, keyboard:['window'], browser:false, coordinateSpace:'screenshot-pixels',
      }
      return value
      } catch(error) {
        if (error instanceof ProgramFailure || signal.aborted) throw error
        if (succeeded) throw fail('NATIVE_PROTOCOL','设备任务已结算，结果无法解析。','succeeded',operationDispatched,{},error)
        if (submitted) throw fail('DESKTOP_OUTCOME_UNKNOWN','未取得可靠设备回执，请查询原任务。','unknown',null,{},error)
        const detail=error instanceof Error&&error.name!=='ZodError'?error.message:'电脑操作参数或状态无效，请核对方法及参数。'
        throw fail(error instanceof NativeError?errorCode(error.code,'INVALID_ARGUMENT'):'INVALID_ARGUMENT',detail,'failed',false,{},error)
      }
    },
  }
}

class ProgramFailure extends Error {}

function errorCode(value:unknown, fallback:string):string {
  return typeof value==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/u.test(value)?value:fallback
}

function dispatchState(value:unknown):boolean|null {
  return typeof value==='boolean'?value:null
}

/** 失败证据仅保留步骤结算与验证事实，不重新交付正文、控件树、剪贴板、附件像素或私有票号。 */
function safeEvidence(value:unknown):Json {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null
  const object=row(value)
  if(object.mimeType==='image/png'&&typeof object.data==='string')return {image_status:'已捕获，批次失败未交付；请查询原任务。'}
  const evidence:Row={}
  for (const key of ['index','total_steps','completed_count']) {
    const number=object[key]
    if (typeof number==='number'&&Number.isSafeInteger(number)&&number>=0) evidence[key]=number
  }
  for (const key of ['dispatched','executed','outcome_unknown','textMatches','restored','foregroundChanged','enabled','focused','gone','truncated','feedback_unavailable']) {
    const flag=object[key]
    if (flag===null||typeof flag==='boolean') evidence[key]=flag
  }
  if (typeof object.status==='string'&&['succeeded','failed','partial','unknown','cancelled','not_dispatched'].includes(object.status)) evidence.status=object.status
  if (typeof object.condition==='string'&&['read','value','enabled','disabled','focused','gone'].includes(object.condition)) evidence.condition=object.condition
  if (typeof object.delivered==='string'&&['uia','posted','posted_text','clipboard_paste','hardware','window'].includes(object.delivered)) evidence.delivered=object.delivered
  for (const key of ['code','native_code']) if (object[key]!==undefined) evidence[key]=errorCode(object[key],'DESKTOP_OPERATION_FAILED')
  if (Array.isArray(object.completed_steps)) evidence.completed_steps=object.completed_steps.slice(0,32).map(safeEvidence)
  if (object.result&&typeof object.result==='object') evidence.result=safeEvidence(object.result)
  return evidence
}
