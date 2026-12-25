/** 官方参数校验与冻结输入的全方法派发，设备回调使用独立合成结果。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createProgramTool, officialComputerMethods, programTaskDevice } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/program-tools.js'
import { registerProgramAuthority } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/program-authority.js'
import { installComputerTools } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/computer-tools.js'
import { CallbackError } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/callback.js'

const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value)}return value}
test('官方25项方法均通过真实参数校验派发，冻结输入不变，截图仅交付附件',async()=>{
  const calls=[], pending=new Map(), releases=[]
  let refuseRelease=false
  const binding={state:'active',activationId:'first',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    resolveExecutionDevice:(_exec,device,reference)=>{assert.ok(!reference||reference==='remote');return {deviceId:device??'remote',connectionGeneration:1,executorGeneration:2}},
    attachments:{async saveImages(){return [{attachmentId:'image',mediaType:'image/png',bytes:12,width:100,height:50}]}},
    approvalJobs:{async waitForProgram(_exec,receipt){return pending.get(receipt.job_id)}},
  }
  const callback=async(path,payload)=>{
    if(path.endsWith('device.program.release')){
      releases.push(payload)
      if(refuseRelease)throw Error('模拟释放未知')
      assert.equal(payload.activation_id,'first')
      assert.equal(payload.release_ticket,'release-a')
      assert.ok(!payload.arguments && !payload.device_id,'释放只能携带宿主票号')
      return {result:'released'}
    }
    calls.push(payload)
    const method=payload.arguments.method
    const bounds={x:0,y:0,width:200,height:100}
    const window={windowId:'window',appName:'合成应用',title:'窗口',bounds,isOnScreen:true,onCurrentSpace:true}
    const value=method==='getApp'?{appHandle:'app',name:'合成应用',running:true}
      : method==='screenshot'?{mimeType:'image/png',data:Buffer.from('synthetic').toString('base64'),bounds,windowId:'window',pixelWidth:100,pixelHeight:50,coordinateSpace:'window-pixels'}
      : method==='getCapabilities'?{permissions:{accessibility:true,screenRecording:true},sessionLocked:false}
      : method==='listWindows'?[window]
      : method==='getState'?{appHandle:'app',windowId:'window',snapshotId:'snapshot',windows:[window],tree:'合成控件',truncated:false}
      : {dispatched:true}
    return {release_ticket:'release-a',task:{request_id:payload.request_id,device_id:'remote',status:'succeeded',result:{generation:'generation-a',value}}}
  }
  const tool=createProgramTool(binding,callback,async(_exec,spec)=>{
    const id='job-'+pending.size
    pending.set(id,await spec.execute(new AbortController().signal,id,()=>true))
    return {job_id:id}
  })
  const app={appHandle:'app'},window={...app,windowId:'window'},element={...window,snapshotId:'snapshot',elementId:'element'}
  const args={getCapabilities:{},listApps:{},findApps:{query:'合成'},getApp:{selector:'合成应用'},launchApp:app,
    activate:app,show:window,listWindows:app,getState:window,listActions:element,getActionSchema:{action:'Value.SetValue'},
    performAction:{...element,action:'Value.SetValue',argument:'正文'},invoke:element,mouseMove:{...element},
    toggleMouse:{...window,mouseButton:'left',direction:'down'},click:{...element},setValue:{...element,value:'正文'},
    selectText:{...element,text:'正文'},typeText:{...window,text:'正文'},paste:{...window,text:'正文'},
    pressKey:{...window,key:'a'},sendKeyEvent:{...window,key:'a',direction:'down'},
    scroll:{...window,x:500,y:500,relative:true,deltaLinesX:0,deltaLinesY:1},
    drag:{...window,fromX:1,fromY:1,toX:2,toY:2,relative:true},screenshot:window}
  for(const method of officialComputerMethods){
    const input=freeze({method,params:structuredClone(args[method]),device_id:'remote'})
    const before=JSON.stringify(input)
    const exec={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
    registerProgramAuthority(exec,()=>true)
    const result=await tool.execute(input,exec)
    assert.equal(JSON.stringify(input),before,method)
    if(method==='screenshot'){
      assert.deepEqual(tool.output.render(input,result),[{type:'image',attachment:{attachmentId:'image',mediaType:'image/png',bytes:12,width:100,height:50}}])
      assert.ok(!JSON.stringify(result).includes('data'))
    }
  }
  assert.deepEqual(calls.map(call=>call.arguments.method),officialComputerMethods)
  assert.ok(calls.every(call=>call.timeout_ms===60_000),'外层保留 60 秒冷启动和传输预算，不提前截断原生长按')
  assert.ok(calls.every(call=>call.device_id==='remote'&&/^root:first:[0-9a-f-]{36}$/.test(call.arguments.owner)))
  assert.equal(calls.find(c=>c.arguments.method==='getState').arguments.params.maxElements,2000)
  assert.equal(calls.find(c=>c.arguments.method==='drag').arguments.params.durationMs,400)
  assert.equal(calls.find(c=>c.arguments.method==='paste').arguments.params.maxClipboardBytes,32*1024*1024)
  assert.equal(programTaskDevice(binding,calls[0].request_id),'remote')
  const crossDevice={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
  registerProgramAuthority(crossDevice,()=>true)
  await assert.rejects(tool.execute({method:'getCapabilities',params:{},device_id:'other'},crossDevice),/选择设备/)
  assert.equal(calls.length,25,'未显式切换时不得向另一设备派发')
  // 激活终结或绑定换代后，仍使用签发时原信封清理；失败不能吞掉，重试只能释放。
  binding.activationId=undefined;binding.epoch=2
  refuseRelease=true
  await assert.rejects(binding.releaseProgramInputs(),/尚未确认/)
  refuseRelease=false
  await binding.releaseProgramInputs()
  assert.equal(releases.length,2)
  binding.activationId='second'
  const nextExec={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
  registerProgramAuthority(nextExec,()=>true)
  await tool.execute({method:'getCapabilities',params:{}},nextExec)
  assert.ok(calls.at(-1).arguments.owner.startsWith('root:second:'))
  assert.notEqual(calls.at(-1).arguments.owner,calls[0].arguments.owner)
  const first = calls[0].arguments.owner.slice(-36)
  const second = calls.at(-1).arguments.owner.slice(-36)
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(first.slice(0,28),second.slice(0,28))
  assert.equal(parseInt(second.slice(28),16),parseInt(first.slice(28),16)+1)
  await assert.rejects(tool.execute({method:'getApp',params:{selector:'other'}},{token:Symbol(),signal:new AbortController().signal}),/仅供当前根程序/)
})


test('首次回执丢失仍按原请求清理，绑定换代不得改写释放归属',async()=>{
  let sent, released
  const binding={state:'active',activationId:'first',epoch:1,revision:1,voiceSessionId:'old-voice',dshSessionId:'root',
    resolveExecutionDevice:()=>({deviceId:'remote',connectionGeneration:1,executorGeneration:2})}
  const tool=createProgramTool(binding,async(path,payload)=>{
    if(path.endsWith('device.program.release')){released=payload;return {result:'released'}}
    sent=payload
    binding.activationId='next';binding.voiceSessionId='next-voice';binding.epoch=2
    throw Error('模拟首个回执丢失')
  },async(_exec,spec)=>spec.execute(new AbortController().signal,'job',()=>true))
  const exec={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  await assert.rejects(tool.execute({method:'getCapabilities',params:{}},exec),/结果待确认/)
  await binding.releaseProgramInputs()
  assert.equal(released.operation_request_id,sent.request_id)
  assert.equal(released.voice_session_id,'old-voice')
  assert.equal(released.epoch,1)
  assert.equal(released.activation_id,'first')
})


test('项目观察图以程序图片引用返回，普通观察保持原交付',async()=>{
  const {fixture}=await import('../fixtures/computer-tools.mjs')
  const f=fixture({finishApprovals:false})
  const tool=f.tools.get('device_observe')
  const input={device_id:'remote',title:'隔离测试窗口',mode:'visual'}
  const exec={...f.exec,token:Symbol(),arguments:input,callId:'program-view'}
  registerProgramAuthority(exec,()=>true)
  const value=await tool.execute(input,exec)
  const parts=tool.projectContent(exec,{isError:false,value,content:tool.output.render(input,value)})
  const images=parts.filter(part=>part.type==='image')
  assert.ok(images.length>0)
  assert.deepEqual(value.images,images.map(part=>({type:'image',attachment:{attachmentId:part.attachment.attachmentId}})))
  const native=await f.call('device_observe',{device_id:'remote',title:'隔离测试窗口',mode:'visual'})
  assert.equal(native.images,undefined,'普通原生调用不改变结果格式')
})

for(const [native_code,state,local,expected] of [
  ['PERMISSION_DENIED_TARGET_HIGHER','standard',true,'当前程序权限不足'],
  ['PERMISSION_DENIED_TARGET_HIGHER','standard',false,'目标电脑的运行权限不足'],
  ['PERMISSION_DENIED_TARGET_HIGHER','elevated',true,'目标应用的系统权限高于'],
  ['PERMISSION_DENIED_TARGET_UNKNOWN','standard',false,'合成原始错误'],
  ['UNSUPPORTED','standard',true,'合成原始错误'],
])test('只在明确的高权限目标且当前普通身份时引导主语音提醒 '+native_code+state+local,async()=>{
  const calls=[]
  const binding={state:'active',activationId:'a',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    isServer:()=>local,resolveExecutionDevice:()=>({deviceId:'target',connectionGeneration:2,executorGeneration:3})}
  const tool=createProgramTool(binding,async(path,payload)=>{
    calls.push(path)
    assert.equal(payload.device_id,'target')
    if(path.endsWith('device.permission')){
      assert.equal(payload.action,'status')
      return {device_id:'target',permission_state:state}
    }
    return {task:{request_id:payload.request_id,device_id:'target',status:'failed',
      result:{native_code,message:'合成原始错误',dispatched:false}}}
  })
  const exec={agent:{id:'root'},token:Symbol(),signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  await assert.rejects(tool.execute({method:'getApp',params:{selector:'fixture'}},exec),error=>{
    const result=JSON.parse(error.message)
    assert.equal(result.device_id,'target')
    assert.equal(result.code,native_code)
    assert.ok(result.detail.includes(expected))
    assert.equal(result.dispatched,false)
    assert.equal(result.next_action.includes('user_notice'),native_code==='PERMISSION_DENIED_TARGET_HIGHER'&&state==='standard')
    return true
  })
  assert.equal(calls.length,native_code==='PERMISSION_DENIED_TARGET_HIGHER'?2:1)
})

test('设备异常统一回执保留原编号、三态派发与部分执行证据，隐去私有材料',async()=>{
  const calls=[]
  const binding={state:'active',activationId:'a',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    resolveExecutionDevice:()=>({deviceId:'target',connectionGeneration:2,executorGeneration:3})}
  let response
  const tool=createProgramTool(binding,async(_path,payload)=>{
    calls.push(payload)
    if(response instanceof Error)throw response
    return {task:{request_id:payload.request_id,device_id:'target',...response}}
  })
  const exec={agent:{id:'root'},token:Symbol(),signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  const call=async(method,params)=>{
    let message
    await assert.rejects(tool.execute({method,params},exec),error=>{message=JSON.parse(error.message);return true})
    return message
  }
  const local=await call('setValue',{})
  assert.equal(local.code,'INVALID_ARGUMENT')
  assert.equal(local.request_id,null)
  assert.equal(local.dispatched,false)
  assert.equal(calls.length,0)

  response=new CallbackError(409,'设备未派发，token=private-token','DEVICE_NOT_DISPATCHED')
  const rejected=await call('getApp',{selector:'合成'})
  assert.equal(rejected.code,'DEVICE_NOT_DISPATCHED')
  assert.equal(rejected.request_id,calls.at(-1).request_id)
  assert.equal(rejected.device_id,'target')
  assert.equal(rejected.status,'failed')
  assert.equal(rejected.dispatched,false)
  assert.doesNotMatch(rejected.detail,/private-token/)

  response={status:'failed',result:{error:{code:'DESKTOP_BATCH_PARTIAL',native_code:'TEXT_PARTIAL',message:'部分投递',dispatched:true,
    evidence:{status:'partial',total_steps:3,completed_steps:[
      {index:0,status:'succeeded',dispatched:false,result:{condition:'read',value:'private-document',snapshotId:'private-snapshot'}},
      {index:1,status:'failed',code:'TEXT_PARTIAL',dispatched:true,result:{restored:false,textMatches:null,clipboard:'private-clipboard',owner:'private-owner'}}],
      delivery_ticket:'private-ticket'}}}}
  const partial=await call('getApp',{selector:'合成'})
  assert.equal(partial.code,'TEXT_PARTIAL')
  assert.equal(partial.outcome_code,'DESKTOP_BATCH_PARTIAL')
  assert.equal(partial.status,'failed')
  assert.equal(partial.dispatched,true)
  assert.deepEqual(partial.evidence,{status:'partial',total_steps:3,completed_steps:[
    {index:0,status:'succeeded',dispatched:false,result:{condition:'read'}},
    {index:1,status:'failed',code:'TEXT_PARTIAL',dispatched:true,result:{restored:false,textMatches:null}}]})
  assert.doesNotMatch(JSON.stringify(partial),/private-/)

  response={status:'unknown',result:{error:{code:'DESKTOP_OUTCOME_UNKNOWN',native_code:'WINDOW_CHANGED',dispatched:true,
    evidence:{status:'unknown',total_steps:2,completed_steps:[{index:0,status:'succeeded',dispatched:true},{index:1,status:'unknown',dispatched:true}]}}}}
  const unknown=await call('getApp',{selector:'合成'})
  assert.equal(unknown.code,'WINDOW_CHANGED')
  assert.equal(unknown.outcome_code,'DESKTOP_OUTCOME_UNKNOWN')
  assert.equal(unknown.status,'unknown')
  assert.equal(unknown.dispatched,null)
  assert.equal(unknown.evidence.completed_steps[0].dispatched,true)
  assert.equal(unknown.request_id,calls.at(-1).request_id)
  assert.match(unknown.next_action,/查询原任务/)

  response={status:'failed',result:{native_code:'NATIVE_FAILURE',message:'缺少派发证据'}}
  const noEvidence=await call('getApp',{selector:'合成'})
  assert.equal(noEvidence.dispatched,null,'缺少动作事实时不能认定未派发')
  assert.match(noEvidence.next_action,/查询原任务/)
  assert.equal(calls.length,4,'失败恢复不能自行重新派发')
})

test('原设备结算后的正文、截图附件及批次末态材料失败保留执行事实',async()=>{
  const calls=[]
  const binding={state:'active',activationId:'a',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    resolveExecutionDevice:()=>({deviceId:'target',connectionGeneration:2,executorGeneration:3})}
  const screenshot={mimeType:'image/png',data:Buffer.from('synthetic').toString('base64'),windowId:'window',
    bounds:{x:0,y:0,width:100,height:50},pixelWidth:100,pixelHeight:50,coordinateSpace:'window-pixels'}
  const tool=createProgramTool(binding,async(_path,payload)=>{
    calls.push(payload)
    const method=payload.arguments.method
    const result=method==='getApp'?{value:{appHandle:'app',name:'合成',running:true}}
      :method==='pressKey'?{feedback_unavailable:true,dispatched:true}
      :method==='screenshot'?{value:screenshot,dispatched:false}
      :{value:{status:'succeeded',completed_steps:[{index:0,status:'succeeded',dispatched:true,result:{dispatched:true}},
        {index:1,status:'succeeded',dispatched:false,result:screenshot},
        {index:2,status:'succeeded',dispatched:false,result:{feedback_unavailable:true,code:'BATCH_RESPONSE_BUDGET'}}],
        total_steps:3,feedback_error:'FEEDBACK_UNAVAILABLE'}}
    return {task:{request_id:payload.request_id,device_id:'target',status:'succeeded',result:{generation:'generation',...result}}}
  })
  const exec={agent:{id:'root'},token:Symbol(),signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  const call=(method,params)=>tool.execute({method,params},exec)
  await call('getApp',{selector:'合成'})
  const window={appHandle:'app',windowId:'window'}
  for (const [method,params,code,dispatched] of [
    ['pressKey',{...window,key:'a'},'RESULT_BODY_UNAVAILABLE',true],
    ['screenshot',window,'IMAGE_DELIVERY_UNAVAILABLE',false],
  ]) await assert.rejects(call(method,params),error=>{
    const result=JSON.parse(error.message)
    assert.equal(result.code,code)
    assert.equal(result.status,'succeeded')
    assert.equal(result.request_id,calls.at(-1).request_id)
    assert.equal(result.device_id,'target')
    assert.equal(result.dispatched,dispatched)
    assert.match(result.next_action,/禁止重放/)
    return true
  })
  const batch=await call('batch',{steps:[{method:'pressKey',params:{...window,key:'a'}},{method:'screenshot',params:window},
    {method:'readTable',params:{...window,snapshotId:'snapshot',elementId:'element'}}],feedback:true})
  assert.equal(batch.status,'succeeded')
  assert.equal(batch.completed_steps[0].dispatched,true)
  for (const [detail,code,dispatched] of [[batch.completed_steps[1].result,'IMAGE_DELIVERY_UNAVAILABLE',false],
    [batch.completed_steps[2].result,'BATCH_RESPONSE_BUDGET',false],[batch.feedback_failure,'FEEDBACK_UNAVAILABLE',true]]) {
    assert.equal(detail.code,code)
    assert.equal(detail.status,'succeeded')
    assert.equal(detail.request_id,calls.at(-1).request_id)
    assert.equal(detail.device_id,'target')
    assert.equal(detail.dispatched,dispatched)
    assert.match(detail.next_action,/禁止重放/)
  }
  assert.equal(calls.length,4)
})

test('旧设备释放延迟或失败不阻塞切换，迟到回执不改变新设备归属',async()=>{
  const old=Promise.withResolvers(), calls=[], releases=[]
  const binding={state:'active',activationId:'first',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    resolveExecutionDevice:(_exec,device)=>({deviceId:device,connectionGeneration:1,executorGeneration:1})}
  const tool=createProgramTool(binding,async(path,payload)=>{
    if(path.endsWith('device.program.release')){
      releases.push(payload.release_ticket)
      if(payload.release_ticket==='old')return old.promise
      return {result:'released'}
    }
    calls.push(payload.arguments.owner)
    return {release_ticket:payload.device_id,task:{request_id:payload.request_id,device_id:payload.device_id,
      status:'succeeded',result:{generation:'generation',value:[]}}}
  })
  const read=async device=>{
    const exec={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
    registerProgramAuthority(exec,()=>true)
    return tool.execute({method:'listApps',params:{},device_id:device},exec)
  }
  await read('old')
  const switched=await Promise.race([binding.selectProgramDevice('new').then(()=>true),
    new Promise(resolve=>setImmediate(()=>resolve(false)))])
  assert.equal(switched,true)
  assert.deepEqual(releases,['old'])
  await read('new')
  old.reject(Error('模拟旧设备断线'))
  await new Promise(resolve=>setImmediate(resolve))
  await read('new')
  assert.notEqual(calls[0],calls[1])
  assert.notEqual(calls[0].slice(-36,-8),calls[1].slice(-36,-8),'不同设备使用独立的程序序列')
  assert.equal(calls[1],calls[2])
  await assert.rejects(binding.releaseProgramInputs(),/尚未确认/)
  await binding.releaseProgramInputs()
  assert.deepEqual(releases,['old','new','old'])
})

test('默认设备上的未知原任务在切换后仍查询原设备，不重新派发动作',async()=>{
  const agent={id:'root'},tools=new Map(),queries=[],actions=[]
  const binding={state:'active',activationId:'first',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',handle:{agent},
    resolveExecutionDevice:(_exec,device)=>({deviceId:device??'original',connectionGeneration:1,executorGeneration:1})}
  installComputerTools({},binding,async(path,payload)=>{
    if(path.endsWith('device.program.release'))return {result:'released'}
    if(path.endsWith('device.task.query')){
      queries.push(payload)
      return {task:{request_id:payload.task_id,device_id:payload.device_id,operation:'desktop.execute',status:'succeeded',result:{value:{dispatched:true}}}}
    }
    assert.ok(path.endsWith('device.action'))
    actions.push(payload)
    throw Error('模拟原设备回执丢失')
  },()=>{},()=>{},tool=>tools.set(tool.name,tool))
  const exec={token:Symbol(),agent,signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  await assert.rejects(tools.get('cua').execute({method:'getApp',params:{selector:'合成应用'}},exec),error=>{
    const failure=JSON.parse(error.message)
    assert.equal(failure.device_id,'original')
    assert.equal(failure.request_id,actions[0].request_id)
    return true
  })
  await binding.selectProgramDevice('new')
  const query=tools.get('device_task_query')
  const task_id=actions[0].request_id
  await assert.rejects(query.execute({task_id,device_id:'new'},exec),/属于另一设备/)
  const receipt=await query.execute({task_id,device_id:''},exec)
  assert.equal(queries.length,1)
  assert.equal(queries[0].device_id,'original')
  assert.equal(receipt.device_id,'original')
  assert.equal(actions.length,1)
})

test('坐标按模型实际图片尺寸换算，官方观察过滤缓存窗口并使尺寸变动后的截图失效',async()=>{
  const calls=[]
  const bounds={x:0,y:0,width:200,height:100}
  const window={windowId:'window',appName:'合成应用',title:'窗口',bounds,isOnScreen:true,onCurrentSpace:true}
  const agent={id:'root',options:{provider:'synthetic',model:'vision'},ctx:{get:()=>({imageRequestTarget:()=>({maxWidth:50,maxHeight:25})})}}
  const original={attachmentId:'raw',mediaType:'image/png',width:100,height:50}
  const prepared={attachmentId:'model',mediaType:'image/png',width:50,height:25}
  const binding={state:'active',activationId:'first',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    resolveExecutionDevice:()=>({deviceId:'remote',connectionGeneration:1,executorGeneration:1}),
    attachments:{saveImages:async()=>[original],readImageRequest:async()=>({...prepared,data:Buffer.from('prepared')}),saveImage:async()=>prepared}}
  let resized=false
  const tool=createProgramTool(binding,async(_path,payload)=>{
    const {method,params}=payload.arguments
    calls.push({method,params})
    const value=method==='getApp'?{appHandle:'app',name:'合成应用',running:true}
      :method==='listWindows'?[window,{...window,windowId:'cache',cacheOnly:true}]
      :method==='screenshot'?{mimeType:'image/png',data:Buffer.from('synthetic').toString('base64'),bounds,windowId:'window',pixelWidth:100,pixelHeight:50,coordinateSpace:'window-pixels'}
      :method==='getState'?{appHandle:'app',windowId:'window',snapshotId:'snapshot',windows:[{...window,bounds:{...bounds,width:resized?300:200}}],tree:'合成控件',truncated:false}
      :{dispatched:true}
    return {task:{request_id:payload.request_id,device_id:payload.device_id,status:'succeeded',result:{generation:'generation',value}}}
  })
  const exec={token:Symbol(),agent,signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  const appHandle='app',windowId='window'
  const call=(method,params)=>tool.execute({method,params},exec)
  await call('getApp',{selector:'合成应用'})
  assert.deepEqual(await call('listWindows',{appHandle}),[window])
  await call('screenshot',{appHandle,windowId})
  await call('click',{appHandle,windowId,x:25,y:10})
  assert.equal(calls.at(-1).params.x,100)
  assert.equal(calls.at(-1).params.y,40)
  resized=true
  await call('getState',{appHandle,windowId})
  const before=calls.length
  await assert.rejects(call('click',{appHandle,windowId,x:25,y:10}),/SCREENSHOT_REQUIRED/)
  assert.equal(calls.length,before,'旧截图坐标必须在原生派发前失效')
})


test('同一根执行身份跨评估保留程序对象，仅释放持续输入；设备换代拒绝旧对象',async()=>{
  const calls=[], releases=[]
  let connectionGeneration=1
  const binding={state:'active',activationId:'evaluation-1',executionId:'execution',epoch:1,revision:1,voiceSessionId:'voice',dshSessionId:'root',
    resolveExecutionDevice:()=>({deviceId:'remote',connectionGeneration,executorGeneration:1})}
  const tool=createProgramTool(binding,async(path,payload)=>{
    if(path.endsWith('device.program.release')){releases.push(payload);return {result:'released'}}
    calls.push(payload)
    return {release_ticket:'original',task:{request_id:payload.request_id,device_id:'remote',status:'succeeded',result:{generation:'native',
      value:payload.arguments.method==='getApp'?{appHandle:'app',name:'程序',running:true}:{dispatched:true}}}}
  })
  const run=(method,params)=>{
    const exec={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
    registerProgramAuthority(exec,()=>true)
    return tool.execute({method,params},exec)
  }
  await run('getApp',{selector:'程序'})
  await run('sendKeyEvent',{appHandle:'app',windowId:'window',key:'a',direction:'down'})
  binding.activationId=undefined
  await binding.releaseHeldInputs()
  assert.equal(releases.length,1)
  assert.equal(releases[0].held_only,true)
  assert.equal(releases[0].activation_id,'execution')
  const owner=calls[0].arguments.owner
  binding.activationId='evaluation-2'
  await run('pressKey',{appHandle:'app',windowId:'window',key:'b'})
  assert.equal(calls.at(-1).arguments.owner,owner)
  assert.equal(calls.at(-1).activation_id,'execution')
  assert.equal(programTaskDevice(binding,calls[0].request_id),'remote')
  connectionGeneration=2
  await assert.rejects(run('pressKey',{appHandle:'app',windowId:'window',key:'b'}),/换代/)
  assert.equal(calls.length,3)
  await run('getApp',{selector:'程序'})
  assert.notEqual(calls.at(-1).arguments.owner,owner)
  await binding.releaseProgramInputs()
})


test('评估结束释放旧程序键鼠时切换新设备不等待原释放',async()=>{
  const held=Promise.withResolvers(), calls=[]
  const binding={state:'active',activationId:'evaluation',executionId:'execution',epoch:1,revision:1,voiceSessionId:'voice',dshSessionId:'root',
    resolveExecutionDevice:(_exec,device,reference)=>({deviceId:device??reference??'old',connectionGeneration:1,executorGeneration:1})}
  const tool=createProgramTool(binding,async(path,payload)=>{
    if(path.endsWith('device.program.release'))return payload.held_only?held.promise:{result:'released'}
    calls.push(payload)
    return {release_ticket:payload.device_id,task:{request_id:payload.request_id,device_id:payload.device_id,status:'succeeded',result:{generation:'native',
      value:payload.arguments.method==='getApp'?{appHandle:'app',name:'测试',running:true}:{dispatched:true}}}}
  })
  const run=(method,params,device_id)=>{
    const exec={token:Symbol(),agent:{id:'root'},signal:new AbortController().signal}
    registerProgramAuthority(exec,()=>true)
    return tool.execute({method,params,device_id},exec)
  }
  await run('getApp',{selector:'测试'},'old')
  await run('sendKeyEvent',{appHandle:'app',windowId:'window',key:'a',direction:'down'},'old')
  const cleanup=binding.releaseHeldInputs()
  binding.activationId='evaluation-2'
  await binding.selectProgramDevice('new')
  const next=run('getApp',{selector:'测试'},'new')
  const started=await Promise.race([next.then(()=>true),new Promise(resolve=>setImmediate(()=>resolve(false)))])
  held.resolve({result:'released'})
  await cleanup
  assert.equal(started,true)
  assert.equal(calls.at(-1).device_id,'new')
  assert.notEqual(calls.at(-1).arguments.owner,calls[0].arguments.owner)
})
