import VoiceToolsService, { installVoiceRegistry } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/voice-tools.js'
/** 真实宿主调度、脚本模型和隔离目录，所有等待均有外部截止时间。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { VoiceToolExecutor, VoiceToolJobs } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/tool-jobs.js'
import { NativeApprovalTools } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/native-approval-tools.js'
import { ApprovalJobs } from '../fixtures/legacy-approval-jobs.ts'
import { enqueueAuthoritativeContext, installStepExchange, promoteAuthoritativeContext } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/context.js'
import { registerVoiceScope } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/voice-scope.js'
import { installDelegationReports } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/subagents/delegation.js'
import { registerRequestTrace, traceExtensions } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/request-trace.js'
import { installRootMaterials } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/root-materials.js'
import { installRootTools } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/tools.js'
import { finishStep } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/context-reuse/managed.js'
import * as controls from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/job-controls/index.js'
const require = createRequire(new URL('../../../../../.local/build/dsh/alpha1/source/apps/cli/package.json', import.meta.url))
const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const { Context } = await load('cordis')
const { mountAgentLoopTestHarness } = await load('dsh-agent-loop-testkit')
const { LlmAdapter, MessageId, ToolCallId } = await load('dsh-llm')
const { SessionId } = await load('dsh-session')
const { defineTool } = await load('dsh-tools')
const { default: Jobs } = await load('dsh-jobs-local')
const Control = await load('dsh-tool-subagent-control')
const Jsonl = await load('dsh-session-persistence-jsonl')
const { default: Query } = await load('dsh-session-query')
const {default: Runtime} = await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/subagents/upstream/index.js')
class PointQuery extends Query { searchSessions(){throw Error('禁止跨会话搜索')} searchEvents(){throw Error('禁止跨会话搜索')} }
const message = (text, kind = 'user') => ({ role: 'user', id: MessageId(crypto.randomUUID()), source: {kind}, content: [{type:'text', text}] })
const independent = ['independent_business', {}]
const inputJob = input => JSON.parse(input.messages.findLast(m=>m.role==='tool' && m.content[0].text.includes('"job_id"')).content[0].text).job_id
const waitUntil = async predicate => {
  for (let i=0; i<400; i++) { if (predicate()) return; await delay(10) }
  assert.fail('未等到预期运行时事实')
}

async function fixture(t, script, depth, nativeCommands = false) {
  const ctx = new Context()
  const cwd = await mkdtemp(fileURLToPath(new URL('../../../../../.local/tmp/job-runtime-',import.meta.url)))
  const requests = [], events = []
  let agent
  t.after(async () => {
    agent?.cancel({kind:'hook',reason:'测试收尾'})
    await ctx.fiber.dispose()
    await rm(cwd,{recursive:true,force:true,maxRetries:5})
  })
  for (const id of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
    'fs-local', 'working-directory', 'working-directory-context']) {
    const plugin = id === 'working-directory-context'
      ? await import(pathToFileURL(createRequire(require.resolve('@deepseek-ai/dsh-agent-loop-testkit')).resolve('@deepseek-ai/dsh-working-directory-context')).href)
      : await load('dsh-' + id)
    await ctx.plugin(plugin.default ?? plugin)
  }
  await ctx.plugin(VoiceToolsService)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin((await load('dsh-agent')).default)
  await ctx.plugin(Jsonl,{root:cwd})
  const driver = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(PointQuery)
  await ctx.plugin(Runtime,depth===undefined?{}:{maxDepth:depth})
  if(depth!==undefined){
    await ctx.plugin(await load('dsh-subagent-spawn-in-process'),{providerName:'spawn'})
    await ctx.plugin(await load('dsh-subagent-fork-in-process'),{providerName:'fork'})
    const tool=await load('dsh-tool-subagent')
    await ctx.plugin(tool,{provider:'spawn',toolName:'subagent'})
    await ctx.plugin(tool,{provider:'fork',toolName:'subagent_fork'})
  }
  await ctx.plugin(Jobs)
  await ctx.plugin(controls)
  await ctx.plugin(Control)
  if(nativeCommands){
    await ctx.plugin((await load('dsh-sandbox-policy')).default,{mode:'workspace-write',workspaceRoot:cwd})
    // 原始定义没有并行声明。安装正式根工具和设备路由，在设备回调处接入隔离测试。
    for(const name of ['pwsh','bash']) ctx.tools.register(defineTool({name,description:name,
      parameters:{command:{type:'string'},run_in_background:{type:'boolean'}},
      output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
      execute:async()=>{throw Error('测试命令不能误投到主机')}}))
  }
  agent = await driver.create(SessionId('root'), {provider:'mock',model:'mock'}, {cwd})
  const binding = {state:'active',handle:{agent},dshSessionId:'root',voiceSessionId:'voice',epoch:1,activationId:'a',revision:0,
    actionSeq:0, records:[],traceRevision:0,queuedMessages:new Map(),callbacks:{signal:new AbortController().signal,send:async()=>({result:'accepted'})}}
  const jobs = binding.toolJobs = new VoiceToolJobs(ctx,binding)
  const approval = binding.approvalJobs = new ApprovalJobs(ctx,binding)
  approval.installResultTool(agent.ctx)
  await agent.ctx.plugin({name:'test-executor', inject:['tools','jobs'], apply(scoped) {
    if(nativeCommands) return new NativeApprovalTools(scoped).install(agent,binding)
    const executor = new VoiceToolExecutor(scoped,binding,jobs)
    installVoiceRegistry(agent, () => true, false, input => executor.execute(input))
  }})
  if(depth!==undefined){
    registerVoiceScope(agent,binding)
    installDelegationReports(agent)
    registerRequestTrace(ctx,()=>binding)
  }
  agent.ctx.tools.register(defineTool({name:'independent_business', description:'处理独立业务', parameters:{},
    output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},execute:async()=>'已取得独立业务事实'}))
  const register = (name, execute, rich=false, concurrencySafe=false) => agent.ctx.tools.register(defineTool({name,description:name,parameters:{},
    isConcurrencySafe:()=>concurrencySafe,
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text},...(rich?[{type:'image',attachment:{attachmentId:'isolated',mediaType:'image/png',width:1,height:1,bytes:1}}]:[])]},
    execute}))
  ctx.on('session/event',(session,e)=>{if(session===agent.session) events.push(e)})
  ctx.llm.registerAdapter(['mock'],new class extends LlmAdapter {
    async *stream(input) {
      const step = requests.push(input)
      if (step>8) throw Error('脚本收到意外的模型调用')
      const batch = await script(input,step,agent)
      if (!batch) {
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text:'已完成'}
        yield {type:'block-end',index:0,block:{type:'text',text:'已完成'}}
        yield {type:'finish',reason:{kind:'stop'}}
        return
      }
      for (const [index,[name,args={}]] of batch.entries()) {
        const id=ToolCallId(step+'-'+index),raw=JSON.stringify(args)
        yield {type:'block-start',index,blockType:'tool-call'}
        yield {type:'tool-call-delta',index,id,name,argumentsDelta:raw}
        yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:raw}}
      }
      yield {type:'finish',reason:{kind:'tool-calls'}}
    }
  }())
  return {ctx,binding,agent,register,requests,events,approval,cwd, run(){
    agent.followup(message('启动'))
    return agent.whenIdle()
  }, async settled(){
    await waitUntil(()=>ctx.jobs.list(agent.id).every(job=>!['running','stopping'].includes(job.status)))
    await delay(25)
    await agent.whenIdle()
  }, receipts:()=>events.filter(e=>e.type==='tool/result').map(e=>e.data.message)}
}

const promoted = f => f.events.some(event=>event.type==='tool/result'&&event.data.meta?.voice_job?.phase==='promoted')
const settledInput = input => input.messages.some(message=>message.source?.voice_job)

function continuousRoot(f) {
  Object.assign(f.binding, {continuous: true, executionId: 'stable-execution'})
  registerVoiceScope(f.agent, f.binding)
}

test('根提问后可休眠，实际发言随步到达，待答提示独立于结果交付并在关闭后退出', {timeout:8000}, async t => {
  const f = await fixture(t, (_, step) => {
    if (step === 1) return [['user_clarification', {action:'ask',question:'需要哪天？',options:['周一','周二']}]]
    if (step === 3) return [['user_clarification', {action:'close'}]]
    return null
  })
  f.binding.executionId = 'work'
  registerVoiceScope(f.agent,f.binding)
  const sent = []
  let pending, answer
  f.ctx.voiceAgentTasks.deliveries.callback = async (_, path, body) => {
    sent.push({path,body})
    pending = body.clarification.action === 'ask' ? {question:body.text,options:body.payload.options} : undefined
    return {result:'accepted'}
  }
  f.binding.callbacks.send = async (_, body) => {
    if (body.written_revisions) return {result:'accepted'}
    return {result:'accepted', clarification:pending, revision: answer ? 1 : 0, frames:answer ? [answer] : []}
  }
  installRootTools(f.agent.ctx,f.binding)
  installStepExchange(f.agent,f.binding)
  installRootMaterials(f.agent.ctx,f.binding)
  f.agent.ctx.on('session/event', (session, event) => {
    if (session===f.agent.session && event.type==='step/end') finishStep(f.agent)
  })
  await f.run()
  assert.equal(f.requests.length,2)
  const tool = f.requests[0].tools.find(tool=>tool.name==='user_clarification')
  assert.deepEqual(tool.parameters.properties.action.enum,['ask','close'])
  assert.match(tool.description,/自然语言回答/u)
  assert.equal(f.agent.status,'idle')
  assert.match(JSON.stringify(f.requests[1].messages),/【待答询问】/u)
  assert.equal(JSON.stringify(f.requests[1].messages).split('【待答询问】').length - 1, 1)
  assert.match(JSON.stringify(f.requests[1].messages),/【待答询问】.*需要哪天？.*周一.*周二/u)
  assert.equal(f.receipts()[0].isError,false)
  assert.equal(JSON.parse(f.receipts()[0].content[0].text).result,'accepted')
  assert.equal(sent.length,1)
  answer = {revision:1,origin:'user',kind:'user_input',content:{transcript:'都不合适，改到周五下午'}}
  f.agent.followup(message('有新交流'))
  await f.agent.whenIdle()
  assert.equal(f.requests.length,4)
  assert.match(JSON.stringify(f.requests[2].messages),/改到周五下午.*【待答询问】/u)
  assert.doesNotMatch(JSON.stringify(f.requests[3].messages),/【待答询问】/u)
  assert.doesNotMatch(JSON.stringify(f.agent.session.snapshotEvents()),/【待答询问】/u)
  assert.deepEqual(sent.map(x=>x.body.clarification.action),['ask','close'])
  assert.ok(sent.every(x=>x.path.endsWith('/voice.publish')))
  assert.equal(f.events.filter(e=>e.type==='turn/start').length,2)
})

test('慢澄清投递转普通作业，回执在空闲时续接一次，不代表用户回答', {timeout:8000}, async t => {
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,step)=>step===1?[['user_clarification',{action:'ask',question:'何时出发？'}]]:null)
  f.binding.executionId='stable-execution'
  registerVoiceScope(f.agent,f.binding)
  installRootTools(f.agent.ctx,f.binding)
  let sends=0
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  f.ctx.voiceAgentTasks.deliveries.callback=async()=>{sends++;await gate.promise;return {result:'accepted'}}
  await f.run()
  assert.equal(f.requests.length,2)
  assert.equal(f.agent.status,'idle')
  assert.equal(promoted(f),true)
  f.binding.activationId='later'
  gate.resolve()
  await waitUntil(()=>f.requests.length===3)
  await f.agent.whenIdle()
  assert.equal(f.requests.length,3)
  assert.equal(sends,1)
  const notes=f.requests[2].messages.filter(m=>m.source?.voice_job)
  assert.equal(notes.length,1)
  assert.match(JSON.stringify(notes),/accepted/u)
  assert.doesNotMatch(JSON.stringify(notes),/user_input|transcript/u)
  assert.equal(f.binding.activationId,'later')
})

test('根模型先收明确唤醒与最新日记，普通更新仅确认，预览或结算已经包含的正文不重复', async t=>{
  const f=await fixture(t,()=>null)
  installStepExchange(f.agent,f.binding)
  installRootMaterials(f.agent.ctx,f.binding)
  const finding=(event_seq,text,instance)=>({event_seq,text,instance,task_id:'1',finding_id:'f'+event_seq})
  const wake=(revision,row)=>({revision,kind:'observation_notice',origin:'runtime',content:{
    ...row,notice_id:'notice-'+revision,status:'running'}})
  const early=finding(1,'安装失败，请核查','first'), latest=finding(2,'返回桌面','first')
  const done={...finding(3,'下载完成','second'),status:'completed',settlement_id:'complete'}
  const updates=['aa7011e9a558419b9140a0ee3d675003']
  const passive={revision:4,kind:'observation_receipt_delivery',origin:'runtime',content:{status:'running',
    validation:'accepted',capture:'active',needs_root:false,root_wake:'not_requested',voice_wake:'not_requested',
    materials:'consumed',finding_publication:'published',display:{state:'not_requested'},consumed_updates:updates}}
  const acks=[]
  f.binding.callbacks.send=async(path,body)=>{
    if(body.written_revisions || body.diary_through || body.diary_settlement_ids){
      acks.push(body)
      return {result:'accepted'}
    }
    return {result:'accepted',revision:4,frames:[wake(1,early),wake(2,latest),wake(3,done),{revision:4,kind:'observation_receipt',origin:'runtime',content:{ranges:['私有原始范围']}},passive],
      diary:[early,latest,done],diary_through:3,diary_preview:[latest],diary_settlements:[done]}
  }
  await f.run()
  await waitUntil(()=>acks.some(a=>a.diary_through===3))
  assert.equal(f.requests.length,1)
  const request=JSON.stringify(f.requests[0].messages)
  for(const row of [early,latest,done])assert.equal(request.split(row.text).length-1,1,row.text)
  assert.ok(!request.includes(updates[0]))
  assert.doesNotMatch(request,/私有原始范围|observation_receipt/gu)
  assert.deepEqual(acks.flatMap(a=>a.written_revisions??[]).sort(),[1,2,3])
  assert.deepEqual(acks.flatMap(a=>a.diary_settlement_ids??[]),['complete'])
})

test('根运行中新增交流随下一次工具续步进入模型，不额外启动推理', {timeout:8000}, async t=>{
  const f = await fixture(t, (_, n) => n === 1 ? [['lookup']] : null)
  const confirmations = []
  let pending = false
  f.register('lookup', async () => { pending = true; return '查询完成' })
  f.binding.callbacks.send = async (path, body) => {
    if (path.endsWith('/shadow.exchange') && pending) {
      if (body.written_revisions) confirmations.push(...body.written_revisions)
      else return { result: 'accepted', revision: 2, frames: [
        { revision: 1, origin: 'user', kind: 'user_input', content: { transcript: '改查明天' } },
        { revision: 2, origin: 'main_agent', kind: 'delivered_speech', content: { text: '改好了' } },
      ] }
    }
    return { result: 'accepted', frames: [] }
  }
  installStepExchange(f.agent, f.binding)
  await f.run()
  assert.equal(f.requests.length, 2)
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /改查明天/)
  const exchange = f.requests[1].messages.filter(m => m.source?.voice_context)
  assert.equal(exchange.length, 1)
  assert.match(JSON.stringify(exchange), /改查明天.*已播报.*改好了/)
  await waitUntil(() => confirmations.length === 2)
  assert.deepEqual(confirmations, [1, 2])
})

test('真实宿主的图文结果按原调用合并，后续步骤保持表示，日志仍含原通知',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow'],['settler']]:n===2?[['fast']]:null)
  f.binding.executionId='stable-busy'
  registerVoiceScope(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  installRootMaterials(f.agent.ctx,f.binding)
  f.register('slow',async()=>{await gate.promise;return '图文结果'},true)
  f.register('fast',async()=>'下一步')
  f.register('settler',async()=>{gate.resolve();await waitUntil(()=>f.agent.inbox.nextStep.some(m=>m.source.voice_job));return '独立业务完成'})
  await f.run()
  await f.settled()
  assert.equal(f.requests.length,3)
  const original=f.events.find(e=>e.type==='tool/result')
  assert.equal(original.data.meta.voice_job.phase,'promoted')
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
  for(const request of f.requests.slice(1)){
    const tools=request.messages.filter(m=>m.role==='tool'&&m.toolCallId===original.data.message.toolCallId)
    assert.equal(tools.length,1)
    assert.deepEqual(tools[0].content.map(b=>b.type),['text','image'])
    assert.equal(tools[0].content[0].text,'图文结果')
    assert.equal(request.messages.some(m=>m.source?.voice_job),false)
  }
})

test('慢图文跨评估单次交付，空闲由原结果直接续接',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=> n===1 ? [['slow']] : null)
  let executions=0
  f.register('slow',async()=>{executions++;await gate.promise;return '图文原件'},true)
  continuousRoot(f)
  const notifications=[]
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async(_,path,payload)=>{notifications.push({path,payload})}
  await f.run()
  assert.equal(f.requests.length,1,'等待期间无确认推理')
  assert.equal(f.agent.status,'idle')
  f.binding.activationId='next-evaluation'
  gate.resolve()
  await waitUntil(()=>f.requests.length===2)
  await f.agent.whenIdle()
  assert.equal(f.requests.length,2)
  assert.equal(executions,1)
  const notes=f.requests[1].messages.filter(m=>m.source?.voice_job)
  assert.equal(notes.length,1)
  assert.deepEqual(notes[0].content.map(b=>b.type),['text','text','image'])
  assert.match(JSON.stringify(notes),/图文原件/u)
  await waitUntil(()=>notifications.some(item=>item.payload.consumed))
  assert.equal(notifications.find(item=>!item.payload.consumed).payload.request_id,notifications.find(item=>item.payload.consumed).payload.request_id)
  assert.ok(notifications.every(item=>item.payload.host_driven===true))
  assert.equal(f.requests[1].messages.filter(m=>m.role==='user' && m.source?.kind==='user').length,1,'不额外发送启动消息')
  assert.equal(notes[0].source.voice_job.execution_id,'stable-execution')
})

const recoveredToolResult = f => ({ ...message('原后台结果','plugin:asonai-shadow-bridge'), source:{kind:'plugin:asonai-shadow-bridge',voice_job:{
  voice_session_id:f.binding.voiceSessionId,epoch:f.binding.epoch,activation_id:f.binding.activationId,execution_id:f.binding.executionId,owner:String(f.agent.id),job_id:'persisted-job',
}} })

test('空闲恢复已持久入箱的后台工具原件，只正式写入原消息一次',{timeout:8000},async t=>{
  const f=await fixture(t,()=>null), notifications=[]
  f.binding.executionId='stable-recovery'
  registerVoiceScope(f.agent,f.binding,false)
  const deliveries=f.ctx.voiceAgentTasks.deliveries
  deliveries.queueCallback=async(_,path,payload)=>notifications.push({path,payload})
  const original=recoveredToolResult(f)
  f.agent.inject(original)
  assert.equal(f.agent.status,'idle')
  await deliveries.resume(f.agent)
  assert.equal(f.requests.length,0,'仅归档或待压缩恢复时不启动模型')
  registerVoiceScope(f.agent,f.binding)
  await deliveries.resume(f.agent)
  await f.agent.whenIdle()
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).map(e=>e.data),[original])
  assert.equal(f.requests[0].messages.filter(m=>m.source?.voice_job).length,1)
  await waitUntil(()=>notifications.some(item=>item.payload.consumed))
  assert.ok(notifications.every(item=>item.payload.host_driven && item.payload.request_id===original.id))
  await deliveries.resume(f.agent)
  await f.agent.whenIdle()
  assert.equal(f.requests.length,1)
})

test('宿主最后一次查箱后到达的后台原件在空闲边界继续，不生成启动消息',{timeout:8000},async t=>{
  const f=await fixture(t,()=>null)
  f.binding.executionId='stable-turn-end'
  registerVoiceScope(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  const original=recoveredToolResult(f)
  let inserted=false, previousStatus
  f.ctx.on('session/event',(session,event)=>{
    if(session!==f.agent.session || event.type!=='turn/end' || inserted)return
    inserted=true
    queueMicrotask(()=>{ previousStatus=f.agent.status; f.agent.steer(original) })
  })
  await f.run()
  await waitUntil(()=>f.requests.length===2)
  await f.agent.whenIdle()
  assert.equal(previousStatus,'running')
  assert.deepEqual(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).map(e=>e.data),[original])
  assert.equal(f.requests[1].messages.filter(m=>m.source?.voice_job).length,1)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.kind==='user').length,1)
})

test('恢复工具原件的首次准入被拒绝，随下一次真实输入恢复而不连续唤醒',{timeout:8000},async t=>{
  const f=await fixture(t,()=>null)
  f.binding.executionId='stable-recovery-rejected'
  registerVoiceScope(f.agent,f.binding)
  const deliveries=f.ctx.voiceAgentTasks.deliveries
  deliveries.queueCallback=async()=>{}
  const original=recoveredToolResult(f)
  let rejected=false
  f.agent.ctx.on('agent/pre-step',async(payload,next)=>{
    if(!rejected&&payload.messages.some(m=>m.source.voice_job)){rejected=true;return {kind:'reject'}}
    return next()
  })
  f.agent.inject(original)
  await deliveries.resume(f.agent)
  await f.agent.whenIdle()
  assert.equal(rejected,true)
  assert.equal(f.requests.length,0)
  f.agent.followup(message('下一次有效输入'))
  await f.agent.whenIdle()
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).map(e=>e.data),[original])
})
test('前台快速工具直接结算，混合批次及独立业务可自然继续',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['fast'],['slow']]:n===2?[['slow'],independent]:null)
  continuousRoot(f)
  f.register('slow',async()=>{await gate.promise;return '慢结果'})
  f.register('fast',async()=>{await delay(30);return '前台结果'})
  await f.run()
  assert.equal(f.agent.status,'idle')
  assert.equal(f.requests.length,3)
  assert.equal(f.receipts()[0].content[0].text,'前台结果')
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,4)
  assert.equal(f.requests[3].messages.filter(m=>m.source?.voice_job).length,2)
})
test('指定作业等待取得终态原件，主动读取与自动通知只消费一次',{timeout:8000},async t=>{
  const f=await fixture(t,(input,n)=>n===1?[['slow'],independent]:n===2?[['job_output',{job_id:inputJob(input),wait:true,timeout_ms:1500}]]:null)
  f.register('slow',async()=>{await delay(540);return '完成正文'},true)
  await f.run()
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.receipts().at(-1)),/完成正文/u)
  assert.ok(f.receipts().at(-1).content.some(b=>b.type==='image'))
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,0)
})
test('受管根登记指定作业等待，超时只撤回等待且终态直接续接',{timeout:8000},async t=>{
  const gate=Promise.withResolvers(),notifications=[]
  t.after(()=>gate.resolve())
  let id
  const f=await fixture(t,(input,step)=>{
    if(step===1)return [['slow']]
    if(step===2){id=inputJob(input);return [['job_output',{job_id:id,wait:true,timeout_ms:40}]]}
    if(step===4)return [['job_output',{job_id:id}]]
  })
  f.binding.executionId='root-task-scope'
  registerVoiceScope(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async(_,path,payload)=>notifications.push({path,payload})
  f.register('slow',async()=>{await gate.promise;return '完成证据'})
  await f.run()
  assert.equal(f.requests.length,3)
  assert.match(f.receipts().at(-1).content[0].text,/已登记此作业的等待/u)
  await delay(60)
  assert.equal(f.requests.length,3)
  f.agent.followup(message('用户要求查看进度'))
  await f.agent.whenIdle()
  assert.match(f.receipts().at(-1).content[0].text,/等待已到期.*原作业未因此取消/u)
  assert.equal(f.ctx.jobs.get(id,f.agent.id).status,'running')
  gate.resolve()
  await waitUntil(()=>f.requests.length===6)
  await f.agent.whenIdle()
  assert.equal(f.requests.length,6)
  assert.match(JSON.stringify(f.requests.at(-1).messages),/完成证据/u)
  await waitUntil(()=>notifications.some(item=>item.payload.consumed))
})
test('同一根执行范围内跨评估补读已保存的原件，不重新执行原作业',{timeout:8000},async t=>{
  let id, runs=0
  const f=await fixture(t,async(input,step)=>{
    if(step===1) return [['report']]
    if(step===2) {
      id=inputJob(input)
      await waitUntil(()=>f.ctx.jobs.get(id,f.agent.id).status==='completed')
      f.binding.activationId='next-evaluation'
      return [['job_output',{job_id:id,mode:'original'}]]
    }
    return null
  })
  f.binding.executionId='root-stable'
  f.register('report',async()=>{runs++;await delay(580);return '跨评估原件'})
  await f.run()
  assert.equal(f.receipts().at(-1).content[1].text,'跨评估原件')
  assert.equal(runs,1)
})

test('原件拒绝跨作业续读和旧激活，错误请求不影响后续有效补读',{timeout:8000},async t=>{
  let id
  const f=await fixture(t,async(input,step)=>{
    if(step===1) return [['report']]
    if(step===2) {id=inputJob(input);await waitUntil(()=>f.ctx.jobs.get(id,f.agent.id).status==='completed')}
    if(step===4) f.binding.activationId='new-activation'
    if(step<=4) return [['job_output',{job_id:id,mode:'original',...(step===2?{cursor:'other:0:1'}:{})}]]
    return null
  })
  f.register('report',async()=>{await delay(580);return '隔离原件'})
  await f.run()
  const [,bad,valid,stale]=f.receipts()
  assert.equal(bad.isError,true)
  assert.match(bad.content[0].text,/续读位置无效/u)
  assert.equal(valid.content[1].text,'隔离原件')
  assert.equal(stale.isError,true)
  assert.match(stale.content[0].text,/不属于当前有效执行任务/u)
  assert.doesNotMatch(JSON.stringify(stale),/隔离原件/u)
})

test('主动领取普通作业长错误与自动通知一样保留诊断和图文顺序',{timeout:8000},async t=>{
  const f=await fixture(t,(input,n)=>n===1?[['report'],independent]:n===2?[['job_output',{job_id:inputJob(input),wait:true,timeout_ms:3000}]]:null)
  f.agent.ctx.tools.register(defineTool({name:'report',description:'合成失败',parameters:{},
    output:{schema:{type:'string'},render:()=>[]},
    projectContent:(_exec,result)=>[...result.content,{type:'image',attachment:{attachmentId:'isolated',mediaType:'image/png',width:1,height:1,bytes:1}},{type:'text',text:'图后证据'}],
    async execute(){await delay(800);throw Error('原始原因'+'🎤'.repeat(23000)+'末尾证据')},
  }))
  await f.run()
  const parts=f.receipts().at(-1).content
  assert.deepEqual(parts.map(p=>p.type),['text','text','image','text'])
  assert.match(parts[0].text,/failed/u)
  assert.match(parts[1].text,/原始原因.*长输出已裁剪.*末尾证据/su)
  assert.ok(Buffer.byteLength(parts[1].text)<=65536&&!parts[1].text.includes('�'))
  assert.equal(parts[3].text,'图后证据')
})

test('等待新输入本身没有生产作业',{timeout:6000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[['wait_agent',{timeout_ms:10000}]]:null)
  const run=f.run()
  await waitUntil(()=>f.events.some(e=>e.type==='tool/call'))
  assert.equal(f.ctx.jobs.list(f.agent.id).length,0)
  f.agent.inject(message('用户补充'))
  await run
  assert.equal(f.requests.length,2)
  assert.equal(JSON.parse(f.receipts()[0].content[0].text).timedOut,false)
})
for(const mode of ['超时','语音合并','原生插话']) test(mode+'只解除等待，原作业继续',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(input,n)=>n===1?[['slow'],independent]:n===2?[['job_output',{job_id:inputJob(input),wait:true,timeout_ms:mode==='超时'?100:3000}]]:null)
  f.register('slow',async()=>{await gate.promise;return '原作业继续'})
  const run=f.run()
  await waitUntil(()=>f.events.some(e=>e.type==='tool/call'&&e.data.name==='job_output'))
  if(mode==='原生插话') f.agent.inject(message('纠正'))
  if(mode==='语音合并'){
    const push=(revision,origin,kind)=>enqueueAuthoritativeContext(f.binding,{context_revision:revision,from_revision:revision-1,frames:[{origin,kind,revision,content:{transcript:'补充',turn_id:'id'}}]},'delta')
    assert.equal(push(1,'runtime','device_material_change'),'inserted')
    await delay(50)
    assert.equal(f.requests.length,2)
    assert.equal(push(2,'user','user_input'),'replaced')
  }
  await run
  assert.equal(f.requests.length,3)
  assert.equal(f.ctx.jobs.list(f.agent.id)[0].status,'running')
  if(mode!=='超时')assert.match(JSON.stringify(f.receipts()[2]),/user steered/u)
  gate.resolve()
  await waitUntil(()=>f.requests.length===4)
  await f.agent.whenIdle()
  assert.match(JSON.stringify(f.requests[3].messages),/原作业继续/u)
})

test('主动领取先于自动通知入模，原件不重投，强制重新载入不执行原操作',{timeout:8000},async t=>{
  let calls=0, id
  const f=await fixture(t,async (input,n)=>{
    if (n===1)return [['slow'],independent]
    if (n===2) {
      id=inputJob(input)
      await waitUntil(()=>f.agent.inbox.nextStep.some(x=>x.source.voice_job))
      return [['approval_job_result',{job_id:id}]]
    }
    if(n===3)return [['approval_job_result',{job_id:id,force_reload:true}]]
  })
  f.register('slow',async()=>{calls++;await delay(580);return '原件'},true)
  await f.run()
  assert.equal(f.requests.length,4)
  assert.equal(calls,1)
  assert.ok(f.receipts().slice(-2).every(m=>m.content.some(b=>b.type==='image')))
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,0)
})
test('同一原生作业一次性准入，已发起取消不能使废弃激活复活',{timeout:8000},async t=>{
  let calls=0
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  f.register('slow',async()=>{calls++;await gate.promise;return '旧消息'})
  await f.run()
  assert.equal(f.requests.length,2)
  f.binding.activationId='next'
  f.binding.toolJobs.cancel()
  f.agent.cancel({kind:'hook',reason:'取消旧激活'})
  gate.resolve()
  await f.settled()
  await delay(40)
  assert.equal(calls,1)
  assert.equal(f.requests.length,2)
  assert.equal(f.agent.inbox.nextStep.length,0)
})
test('超长文本有界交付，保留可按原编号取回的结果',{timeout:8000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  f.register('slow',async()=>{await delay(580);return '长'.repeat(39000)+'完整尾部'})
  await f.run()
  await f.settled()
  const note=f.requests.at(-1).messages.find(m=>m.source?.voice_job)
  assert.ok(note)
  assert.ok(Buffer.byteLength(note.content[1].text)<=65536)
  assert.match(note.content[1].text,/长输出已裁剪/u)
  const row=f.binding.toolJobs.lookup(note.source.voice_job.job_id,f.agent)
  assert.match(row.result.content[0].text,/完整尾部$/u)
})
test('电脑程序后台失败裁剪保留异常、原任务编号与最终输出',{timeout:8000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[['computer_run']]:null)
  f.register('computer_run',async()=>{await delay(1200);throw Error('设备失败 原任务编号42\n'+'长'.repeat(39000)+'最终证据')})
  await f.run()
  await f.settled()
  const note=f.requests.at(-1).messages.find(m=>m.source?.voice_job)
  const text=note.content[1].text
  assert.ok(Buffer.byteLength(text)<=65536)
  assert.match(text,/设备失败 原任务编号42.*长输出已裁剪.*最终证据/su)
  assert.ok(!text.includes('�'))
})

// 从模拟模型实际收到的原件读取回执解析游标，而非直接访问内部作业登记。
const originalPage = (input,step) => {
  const receipt = input.messages.findLast(m=>m.role==='tool'&&m.toolCallId===`${step-1}-0`)
  assert.ok(receipt, '缺少作业原件读取回执')
  if (receipt.isError) return {receipt}
  try { return {receipt,header:JSON.parse(receipt.content[0].text),content:receipt.content.slice(1)} }
  catch { return {receipt} }
}

for(const tool of ['computer_run','slow']) test(`${tool==='computer_run'?'电脑程序':'普通托管工具'}长成功原件分段补读，可重复读取且不重派原作业`,{timeout:10000},async t=>{
  const full = '原件首标记\n'+'数'.repeat(30001)+'\n原件尾标记'
  const pages = []
  let jobId, executions=0, readStarted=false
  const f=await fixture(t,(input,step)=>{
    if(step===1) return [[tool]]
    if(!readStarted) {
      if(!settledInput(input))return null
      readStarted=true
      jobId=inputJob(input)
      return [['job_output',{job_id:jobId,mode:'original'}]]
    }
    const page=originalPage(input,step)
    pages.push(page)
    if(!page.header) return null
    if(pages.length===1) return [['job_output',{job_id:jobId,mode:'original'}]]
    if(page.header.next_cursor!==null) return [['job_output',{job_id:jobId,mode:'original',cursor:page.header.next_cursor}]]
    return null
  })
  f.register(tool,async()=>{executions++;await delay(1200);return full})
  await f.run()
  await f.settled()
  const note=f.requests.find(input=>settledInput(input)).messages.find(m=>m.source?.voice_job)
  assert.ok(note)
  assert.ok(Buffer.byteLength(note.content[1].text)<=65536)
  assert.match(note.content[1].text,/长输出已裁剪/u)
  assert.ok(pages.length>=3,'原件没有完成分段及重复读取')
  assert.equal(pages[0].header.job_id,jobId)
  assert.equal(pages[0].header.status,'completed')
  assert.equal(typeof pages[0].header.next_cursor,'string')
  assert.deepEqual(pages[0].header,pages[1].header)
  assert.deepEqual(pages[0].content,pages[1].content)
  assert.equal(pages.at(-1).header.next_cursor,null)
  const unique=[pages[0],...pages.slice(2)]
  assert.equal(unique.flatMap(page=>page.content.map(block=>block.text)).join(''),full)
  assert.equal(executions,1)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
})

test('结算通知待领取时补读图文原件不消费通知或改变普通增量语义',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  let jobId,page,executions=0
  const f=await fixture(t,async (input,step)=>{
    if(step===1) return [['slow'],independent]
    if(step===2) {
      jobId=inputJob(input)
      gate.resolve()
      await waitUntil(()=>f.binding.pendingResults?.has(jobId))
      return [['job_output',{job_id:jobId,mode:'original'}]]
    }
    if(step===3) {
      page=originalPage(input,step)
      return [['job_output',{job_id:jobId}]]
    }
    return null
  })
  f.register('slow',async()=>{executions++;await gate.promise;return '结算通知正文'},true)
  await f.run()
  assert.equal(executions,1)
  assert.equal(page.header.job_id,jobId)
  assert.equal(page.header.status,'completed')
  assert.equal(page.header.next_cursor,null)
  assert.deepEqual(page.content.map(block=>block.type),['text','image'])
  const notes=f.requests[2].messages.filter(m=>m.source?.voice_job?.job_id===jobId)
  assert.equal(notes.length,1)
  assert.equal(notes[0].content[1].text,'结算通知正文')
  assert.ok(notes[0].content.some(block=>block.type==='image'))
  assert.match(f.receipts().at(-1).content[0].text,/no new output/u)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
})

for(const merged of [false,true]) test(`电脑程序长失败${merged?'合并':'独立通知'}保留首尾并可按原件补读`,{timeout:10000},async t=>{
  const begin='SESSION_LOCKED（设备锁屏） request_id（设备任务编号）=isolated-device-task'
  const end='最终执行证据'
  const detail=begin+'\n'+'故'.repeat(30001)+'\n'+end
  const gate=Promise.withResolvers(),pages=[]
  t.after(()=>gate.resolve())
  let jobId, executions=0, readStarted=false
  const f=await fixture(t,(input,step)=>{
    if(step===1) return merged?[['computer_run'],['settler']]:[['computer_run']]
    if(!readStarted) {
      if(!merged&&!settledInput(input))return null
      readStarted=true
      jobId=JSON.parse(f.receipts()[0].content[0].text).job_id
      return [['job_output',{job_id:jobId,mode:'original'}]]
    }
    const page=originalPage(input,step)
    pages.push(page)
    if(page.header?.next_cursor) return [['job_output',{job_id:jobId,mode:'original',cursor:page.header.next_cursor}]]
    return null
  })
  if(merged) installRootMaterials(f.agent.ctx,f.binding)
  f.register('computer_run',async()=>{executions++;await gate.promise;throw Error(detail)})
  if(merged)f.register('settler',async()=>{gate.resolve();await waitUntil(()=>f.agent.inbox.nextStep.some(m=>m.source.voice_job));return '独立业务完成'})
  else {await f.run();gate.resolve()}
  if(merged)await f.run()
  await f.settled()
  const delivery=merged?f.requests[1].messages.find(m=>m.role==='tool'&&m.toolCallId==='1-0')
    :f.requests.find(input=>settledInput(input)).messages.find(m=>m.source?.voice_job)
  assert.ok(delivery)
  if(merged) assert.equal(delivery.isError,true)
  const body=delivery.content.filter(block=>block.type==='text').map(block=>block.text).join('\n')
  assert.match(body,/SESSION_LOCKED.*isolated-device-task/su)
  assert.match(body,/长输出已裁剪.*最终执行证据/su)
  assert.equal(body.split('isolated-device-task').length-1,1,'失败详情不能由通知头和正文重复传送')
  assert.ok(delivery.content.every(block=>block.type!=='text'||Buffer.byteLength(block.text)<=65536))
  assert.ok(pages.length>=2,'失败原件没有完成分段读取')
  assert.equal(pages[0].header.job_id,jobId)
  assert.equal(pages[0].header.status,'failed')
  assert.ok(pages.every(page=>!page.receipt.isError&&page.header.status==='failed'))
  assert.equal(pages.at(-1).header.next_cursor,null)
  assert.ok(pages.flatMap(page=>page.content.map(block=>block.text)).join('').includes(detail))
  assert.equal(executions,1)
})

for(const failed of [false,true]) test(`电脑程序图文${failed?'失败':'成功'}原件补读恢复前后文字与图片顺序`,{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const ordered=[{type:'text',text:'图片前的文字'},
    {type:'image',attachment:{attachmentId:'isolated',mediaType:'image/png',width:1,height:1,bytes:1}},
    {type:'text',text:'图片后的文字'}]
  let executions=0,jobId,page,readStarted=false
  const f=await fixture(t,(input,step)=>{
    if(step===1) return [['computer_run']]
    if(!readStarted) {
      if(!settledInput(input))return null
      readStarted=true
      jobId=inputJob(input)
      return [['job_output',{job_id:jobId,mode:'original'}]]
    }
    page=originalPage(input,step)
    return null
  })
  f.agent.ctx.tools.register(defineTool({name:'computer_run',description:'隔离图文程序',parameters:{},
    output:{schema:{type:'string'},render:()=>ordered},
    projectContent:(_exec,result)=>result.isError?[...result.content,...ordered]:undefined,
    async execute(){executions++;await gate.promise;if(failed) throw Error('图片展示后发生错误');return '成功'},
  }))
  await f.run()
  gate.resolve()
  await f.settled()
  assert.ok(page?.header,JSON.stringify(page?.receipt))
  assert.equal(page.receipt.isError,false)
  assert.equal(page.header.job_id,jobId)
  assert.equal(page.header.status,failed?'failed':'completed')
  assert.equal(page.header.next_cursor,null)
  if(failed) assert.match(page.content[0].text,/图片展示后发生错误/u)
  assert.deepEqual(page.content.slice(failed?1:0),ordered)
  assert.equal(executions,1)
})

test('超出前台预算的失败跨评估直接交付',{timeout:8000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  installRootMaterials(f.agent.ctx,f.binding)
  f.register('slow',async()=>{await delay(580);throw Error('隔离执行失败')})
  await f.run()
  assert.equal(f.requests.length,2)
  await f.settled()
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/隔离执行失败/u)
  assert.match(JSON.stringify(f.requests[2].messages.find(m=>m.source?.voice_job)),/failed/u)
})
test('同资源操作保留真实占用顺序，不同资源允许独立完成',{timeout:5000},async t=>{
  const f=await fixture(t,()=>null), order=[], gate=Promise.withResolvers()
  const one=f.approval.executeInOrder('same',async()=>{order.push(1);await gate.promise;order.push(2)})
  const two=f.approval.executeInOrder('same',async queued=>{assert.equal(queued,true);order.push(3)})
  await f.approval.executeInOrder('another',async()=>order.push(0))
  assert.deepEqual(order,[1,0])
  gate.resolve()
  await Promise.all([one,two])
  assert.deepEqual(order,[1,0,2,3])
})

test('审批作业可以在原步骤等待，执行失败按真实终态交付',{timeout:8000},async t=>{
  let ran=0
  const f=await fixture(t,(_,n)=> {
    if(n!==1)return
    const receipt=f.approval.submit({agent:f.agent,name:'isolated',callId:'approval',signal:new AbortController().signal},
      {toolName:'isolated',reason:'验证真实等待',operation:{read:true},requiresApproval:false,
      async execute(){ran++;await delay(220);throw Error('已获准但执行失败')}})
    return [['job_output',{job_id:receipt.job_id,wait:true,timeout_ms:1500}]]
  })
  await f.run()
  assert.equal(ran,1)
  assert.equal(f.requests.length,2)
  assert.match(f.receipts()[0].content[0].text,/已获准但执行失败/)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,0)
})
test('同一批次独立工作期间的结果不阻止评估结算，原通知仍消费一次',{timeout:8000},async t=>{
  let pending, finished=0
  const f=await fixture(t,async (_,n)=>{
    if(n===1)return [['slow'],independent]
    if(n===2){
      await waitUntil(()=>f.agent.inbox.nextStep.some(x=>x.source.voice_job))
      pending=f.binding.pendingResults.size
      return [['finish_shadow_no_action',{}]]
    }
  })
  f.register('slow',async()=>{await delay(580);return '尚未入模'})
  f.register('finish_shadow_no_action',async()=>{finished++;return '本次评估已结束'})
  await f.run()
  assert.equal(pending,1)
  assert.equal(f.binding.pendingResults.size,0)
  assert.equal(f.requests.length,3)
  assert.equal(finished,1)
  assert.match(JSON.stringify(f.receipts().at(-1)),/本次评估已结束/)
  assert.equal(f.requests[2].messages.filter(m=>m.source?.voice_job).length,1)
})
test('根自然空闲时被动快照不唤醒，正式准入可提升原消息',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  f.register('slow',async()=>{await gate.promise;return '继续运行'})
  await f.run()
  const envelope={context_revision:1,resume_activation_id:null,frames:[{origin:'user',kind:'user_input',revision:1,content:{transcript:'延迟交付'}}]}
  assert.equal(enqueueAuthoritativeContext(f.binding,envelope,'snapshot'),'inserted')
  await delay(30)
  assert.equal(f.requests.length,2)
  assert.equal(enqueueAuthoritativeContext(f.binding,{...envelope,resume_activation_id:'a'},'snapshot'),'replaced')
  f.agent.followup(message('显式唤醒'))
  await f.agent.whenIdle()
  assert.equal(f.requests.length,3)
  assert.equal(f.ctx.jobs.list(f.agent.id)[0].status,'running')
  gate.resolve()
  await waitUntil(()=>f.requests.length===4)
})

test('审批后派生的后台命令持有原通道，后续操作等待实际结算',{timeout:8000},async t=>{
  const f=await fixture(t,()=>null)
  const approved=Promise.withResolvers(), command=Promise.withResolvers(), started=Promise.withResolvers()
  const serialKey='shell:server:root'
  let nextStarted=false
  await f.approval.executeInOrder(serialKey,async()=>f.approval.submit(
    {agent:f.agent,name:'pwsh',callId:'original',signal:new AbortController().signal},
    {serialKey,toolName:'pwsh',reason:'审批后转后台',operation:{isolated:true},requiresApproval:false,
      async execute(){
        await approved.promise
        const jobId=f.ctx.jobs.start({kind:'voice-tool',owner:f.agent.id,label:'隔离命令',
          run:()=>({done:command.promise,cancel:()=>command.resolve({status:'killed'})})})
        started.resolve()
        return {value:{kind:'background',jobId}}
      }}))
  const next=f.approval.executeInOrder(serialKey,async()=>{nextStarted=true})
  approved.resolve()
  await started.promise
  await delay(25)
  assert.equal(nextStarted,false)
  command.resolve({status:'completed',result:'执行结束'})
  await next
  assert.equal(nextStarted,true)
})

test('领取后步骤被拒绝，下一次有效输入补交原件一次，不重放操作',{timeout:8000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  f.binding.executionId='stable-rejected-step'
  registerVoiceScope(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  let executions=0,rejected=false
  f.register('slow',async()=>{executions++;await delay(580);return '可恢复的结果'},true)
  f.ctx.on('agent/pre-step',async (payload,next)=>{
    if(!rejected&&payload.messages.some(m=>m.source.voice_job)){rejected=true;return {kind:'reject'}}
    return next()
  })
  await f.run()
  await f.settled()
  assert.equal(rejected,true)
  assert.equal(f.requests.length,2)
  assert.equal(f.binding.pendingResults.size,1)
  f.agent.followup(message('新输入'))
  await f.agent.whenIdle()
  assert.equal(f.requests.length,3)
  assert.equal(executions,1)
  const result=f.requests[2].messages.filter(m=>m.source?.voice_job)
  assert.equal(result.length,1)
  assert.equal(result[0].content.at(-1).type,'image')
  assert.equal(f.binding.pendingResults.size,0)
})

test('到截止时已结算则直接交付，晚到只转换一次且保留原回执',{timeout:4000},async()=>{
  const cases = [['probe',400],['computer_run',1000],['workflow',1000],['custom_program',1000]]
  for (const [name,budget] of cases) for (const elapsed of [0,budget-1,budget,budget+1]) {
    let count=0,removed=0,producer
    const gate=Promise.withResolvers()
    const controller=new AbortController()
    const owner={id:'root'}
    const ctx={jobs:{
      start(definition){producer=definition.run({}).done;return 'isolated'},
      async wait(id,remaining){
        assert.equal(id,'isolated')
        assert.equal(remaining,budget,name)
        if(elapsed<=remaining){gate.resolve();await producer}
      },
      remove(){removed++},
    }}
    const jobs=new VoiceToolJobs(ctx,{programToolNames:new Set(['custom_program'])})
    const exec={name,callId:'once',arguments:{},agent:owner,signal:controller.signal}
    const invoke=async()=>{count++;await gate.promise;return {isError:false,content:[{type:'text',text:'确认'}]}}
    const receipt=await jobs.run(exec,controller,invoke)
    assert.deepEqual(receipt.meta.voice_job,{phase:elapsed<=budget?'foreground':'promoted',budget_ms:budget})
    assert.equal(removed,Number(elapsed<=budget))
    if(elapsed>budget){
      assert.equal(receipt.value.job_id,'isolated')
      assert.equal((await jobs.run(exec,controller,invoke)).value.job_id,'isolated')
      gate.resolve()
      await producer
      assert.equal(jobs.lookup('isolated',owner).result.content[0].text,'确认')
    }else assert.equal(receipt.content[0].text,'确认')
    assert.equal(count,1)
  }
})

test('同一调用编号仅在同一个真实模型步骤去重，后续步骤可独立执行',{timeout:4000},async()=>{
  const owner={id:'root'},controller=new AbortController()
  const jobs=new VoiceToolJobs({jobs:{}},{})
  const exec={name:'task_status',callId:'reused-provider-id',arguments:{},agent:owner,signal:controller.signal}
  let count=0
  const invoke=async()=>({isError:false,content:[{type:'text',text:String(++count)}]})
  const first={...exec,toolStep:{}},second={...exec,toolStep:{}}
  assert.equal((await jobs.run(first,controller,invoke)).content[0].text,'1')
  assert.equal((await jobs.run(first,controller,invoke)).content[0].text,'1')
  assert.equal((await jobs.run(second,controller,invoke)).content[0].text,'2')
  assert.equal((await jobs.run(second,controller,invoke)).content[0].text,'2')
  assert.equal(count,2)
})

for(const background of [false,true]) test(`根命令${background?'主动后台':'自动转后台'}允许同批与跨批重叠，先返回的命令驱动下一批`,{timeout:8000},async t=>{
  const gate=Promise.withResolvers(), calls=[]
  t.after(()=>gate.resolve())
  const command=(name,asyncRun=false)=>['pwsh',{command:name,device_id:'client',workspace_id:'workspace',run_in_background:asyncRun}]
  const f=await fixture(t,(_,n)=>n===1?[command('甲',background),command('乙')]:n===2?[command('丙')]:null,undefined,true)
  continuousRoot(f)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  f.binding.execution.update({core_session_id:'core',server_device_id:'server',interaction_device_id:'client',sequence:1,
    devices:[{device_id:'client',connected:true,connection_generation:1,executor_generation:1,capabilities:['execution_v1'],
      workspaces:[{workspace_id:'workspace',scope_id:'scope',path:f.cwd,temporary_path:f.cwd,default:true}]}]})
  for(const name of ['pwsh','bash']) assert.equal(f.agent.ctx.tools.get(name,f.agent).isConcurrencySafe(),true)
  f.binding.callbacks.stream=async(_path,body)=>{
    calls.push({body,receipts:f.receipts().length})
    if(body.arguments.command==='甲') await gate.promise
    return {task:{status:'succeeded',result:{output:body.arguments.command+'已完成',exitCode:0}}}
  }
  await f.run()
  assert.deepEqual(calls.map(c=>c.body.arguments.command),['甲','乙','丙'])
  assert.equal(calls[1].receipts,0,'同批的乙不能等甲交出受理回执')
  assert.equal(new Set(calls.map(c=>c.body.request_id)).size,3)
  assert.ok(calls.every(c=>c.body.device_id==='client'&&c.body.workspace_scope_id==='scope'))
  assert.match(JSON.stringify(f.requests[1].messages),/乙已完成/u)
  assert.match(JSON.stringify(f.requests[2].messages),/丙已完成/u)
  assert.doesNotMatch(JSON.stringify(f.requests[2].messages),/甲已完成/u)
  assert.equal(promoted(f),!background)
  f.agent.steer(message('插话改口'))
  await f.agent.whenIdle()
  assert.equal(f.requests.length,4)
  assert.match(JSON.stringify(f.requests[3].messages),/插话改口/u)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,5)
  assert.match(JSON.stringify(f.requests[4].messages),/甲已完成/u)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
  assert.equal(calls.length,3)
})

for(const source of ['作业原件','同版本正式提升','全量重同步']) test(`被动材料领取后由${source}续接且只写一次`,{timeout:8000},async t=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  continuousRoot(f)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  installStepExchange(f.agent,f.binding)
  const promote=source!=='作业原件'
  const frames=[{origin:'user',kind:'user_input',revision:1,content:{transcript:'迟到的材料'}}]
  let claimed=0
  f.agent.ctx.on('agent/inbox/claimed',({message})=>{
    if(!message.source.voice_context||claimed++||!promote)return
    const formal={context_revision:1,resume_activation_id:'a'}
    if(source==='全量重同步')enqueueAuthoritativeContext(f.binding,{...formal,frames},'snapshot')
    else promoteAuthoritativeContext(f.binding,formal)
  })
  f.register('slow',async()=>{started.resolve();await gate.promise;return '原件到达'})
  const run=f.run()
  await started.promise
  f.binding.revision=1
  enqueueAuthoritativeContext(f.binding,{context_revision:1,resume_activation_id:null,frames},'snapshot')
  await run
  assert.ok(claimed)
  assert.equal(f.requests.length,promote?2:1)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,promote?3:2)
  assert.match(JSON.stringify(f.requests[1].messages),/迟到的材料/u)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_context).length,1)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
})

test('进入等待前只收到被动快照，正式提升后处理插话，原作业失败仍能续接一次',{timeout:8000},async t=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  continuousRoot(f)
  installStepExchange(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  f.register('slow',async()=>{started.resolve();await gate.promise;throw Error('合成失败')})
  const run=f.run()
  await started.promise
  const envelope={context_revision:1,resume_activation_id:null,frames:[{origin:'user',kind:'user_input',revision:1,content:{transcript:'提升的插话'}}]}
  enqueueAuthoritativeContext(f.binding,envelope,'snapshot')
  await run
  assert.equal(f.requests.length,1)
  enqueueAuthoritativeContext(f.binding,{...envelope,resume_activation_id:'a'},'snapshot')
  await f.agent.whenIdle()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/提升的插话/u)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/合成失败/u)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_context?.steer).length,1)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
})

for(const timing of ['派发期间','收尾时插话先到','收尾时结果先到','空闲边界']) test(`等待作业时${timing}，插话与结果各送达一次`,{timeout:8000},async t=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  continuousRoot(f)
  installStepExchange(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  f.register('slow',async()=>{started.resolve();await gate.promise;return '原作业结算'})
  const user=message('插话修改任务')
  const speak=()=>f.agent.steer(user)
  const together=timing.startsWith('收尾')
  if(together) f.agent.ctx.on('agent/turn-stopping',async()=>{
    if(f.requests.length!==1)return
    if(timing==='收尾时插话先到')speak()
    gate.resolve()
    await waitUntil(()=>f.agent.inbox.nextStep.some(m=>m.source.voice_job))
    if(timing==='收尾时结果先到')speak()
  })
  if(timing==='空闲边界') f.ctx.on('session/event',(session,e)=>{
    if(session===f.agent.session&&e.type==='turn/end'&&e.data.turn===1)queueMicrotask(speak)
  })
  const run=f.run()
  await started.promise
  if(timing==='派发期间')speak()
  await run
  await waitUntil(()=>f.requests.length>=2)
  await f.agent.whenIdle()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/插话修改任务/u)
  assert.equal(settledInput(f.requests[1]),together)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,together?2:3)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.id===user.id).length,1)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
})

for (const source of ['用户正式快照','定时任务','空闲时提升']) test(`作业等待边界的${source}独立唤醒一次，无额外启动消息`,{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow']]:null)
  continuousRoot(f)
  installStepExchange(f.agent,f.binding)
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async()=>{}
  f.register('slow',async()=>{await gate.promise;return '后台已完成'})
  const frames=[{origin:'user',kind:'user_input',revision:1,content:{transcript:'边界新输入'}}]
  const envelope={context_revision:1,frames}
  f.ctx.on('session/event',(session,e)=>{
    if(session!==f.agent.session||e.type!=='turn/end'||e.data.turn!==1)return
    queueMicrotask(()=>{
      if(source==='定时任务')f.agent.followup(message('边界新输入','schedule'))
      else enqueueAuthoritativeContext(f.binding,{...envelope,resume_activation_id:source==='空闲时提升'?null:'a'},'snapshot')
    })
  })
  await f.run()
  if(source==='空闲时提升'){
    assert.equal(f.requests.length,1)
    promoteAuthoritativeContext(f.binding,{context_revision:1,resume_activation_id:'a'})
  }
  await waitUntil(()=>f.requests.length===2)
  await f.agent.whenIdle()
  // 宿主首步写入工作目录的运行上下文，独立于业务消息。
  assert.deepEqual(f.events.filter(e=>e.type==='user/message').map(e=>e.data.source.kind),
    ['user','runtime-context',source==='定时任务'?'schedule':'plugin:asonai-shadow-bridge'])
  assert.match(JSON.stringify(f.requests[1].messages),/边界新输入/u)
  assert.equal(f.binding.pendingContext,undefined)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,3)
  assert.equal(f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).length,1)
})

test('同批错误不被运行回执掩盖，独立慢作业仍可完成',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow'],['fail']]:null)
  continuousRoot(f)
  f.register('slow',async()=>{await gate.promise;return '慢作业仍完成'},false,true)
  f.register('fail',async()=>{throw Error('快作业失败')},false,true)
  await f.run()
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/快作业失败/u)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,3)
  assert.match(JSON.stringify(f.requests[2].messages),/慢作业仍完成/u)
})

test('同批串行慢工具各自使用完整预算，在同次事件回收两个实际结果且不空转',{timeout:8000},async t=>{
  const gate=Promise.withResolvers(),starts=[]
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['first'],['second']]:null)
  continuousRoot(f)
  installRootMaterials(f.agent.ctx,f.binding)
  for(const name of ['first','second'])f.register(name,async()=>{starts.push(name);await gate.promise;return name})
  await f.run()
  assert.equal(starts.length,2)
  const receipts=f.events.filter(e=>e.type==='tool/result')
  assert.deepEqual(receipts.map(e=>e.data.meta.voice_job.phase),['promoted','promoted'])
  assert.deepEqual(receipts.map(e=>e.data.meta.voice_job.budget_ms),[400,400])
  assert.equal(f.requests.length,1,'首个有效事件之前不能调用模型')
  gate.resolve()
  await f.settled()
  const received=f.events.filter(e=>e.type==='user/message'&&e.data.source.voice_job).map(e=>e.data)
  assert.equal(f.requests[0].messages.some(m=>m.source?.voice_job),false)
  assert.deepEqual(f.requests.at(-1).messages.filter(m=>m.source?.voice_job).map(m=>m.content[1].text).sort(),['first','second'])
  assert.deepEqual(received.map(x=>x.content[1].text).sort(),['first','second'])
  assert.equal(f.requests.length,2)
  assert.equal(starts.length,2)
})

for (const parallel of [false,true]) {
  test(`普通工具和程序工具${parallel?'并行':'串行'}时各用完整预算`,{timeout:8000},async t=>{
    const gate=Promise.withResolvers(),starts=[]
    let programPromotedAtOrdinaryStart
    t.after(()=>gate.resolve())
    const f=await fixture(t,(_,n)=>n===1?[['workflow'],['ordinary']]:null)
    for (const name of ['workflow','ordinary']) {
      f.register(name,async()=>{
        starts.push(name)
        if (name==='ordinary') programPromotedAtOrdinaryStart=f.binding.toolJobs.published(f.agent,'1-0')
        await gate.promise
        return name
      },false,parallel)
    }
    const running=f.run()
    await waitUntil(()=>starts.length===2)
    assert.equal(programPromotedAtOrdinaryStart,!parallel,'并行普通调用须能在程序转后台前开始')
    await waitUntil(()=>f.events.filter(e=>e.type==='tool/result').length===2)
    const receipts=f.events.filter(e=>e.type==='tool/result')
    assert.deepEqual(receipts.map(e=>e.data.meta.voice_job),[
      {phase:'promoted',budget_ms:1000}, {phase:'promoted',budget_ms:400},
    ])
    gate.resolve()
    await running
    await f.settled()
  })
}

test('存在在途作业仍可自然执行独立业务，声明工具已退役',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(_,n)=>n===1?[['slow'],independent]:n===2?[independent]:null)
  f.register('slow',async()=>{await gate.promise;return '唯一结果'})
  await f.run()
  await delay(35)
  assert.equal(f.requests.length,3)
  assert.ok(!visibleTools(f.requests[0]).has('continue_independent_work'))
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,4)
  assert.equal(f.requests[3].messages.filter(m=>m.source?.voice_job).length,1)
})

test('即时读取只有运行状态时自然结束，结算原件仍按任务送达',{timeout:8000},async t=>{
  const gate=Promise.withResolvers()
  t.after(()=>gate.resolve())
  const f=await fixture(t,(input,n)=>n===1?[['slow'],independent]:
    n===2?[['job_output',{job_id:inputJob(input),wait:false}]]:null)
  f.register('slow',async()=>{await gate.promise;return '数据已生成'})
  await f.run()
  assert.equal(f.requests.length,3)
  assert.match(f.receipts().at(-1).content[0].text,/no new output/u)
  gate.resolve()
  await f.settled()
  assert.equal(f.requests.length,4)
  assert.match(JSON.stringify(f.requests[3].messages),/数据已生成/u)
})

const directTask=['subagent',{description:'直接核查',prompt:'核对后直接汇报'}]
const visibleTools=input=>new Set(input.tools.map(tool=>tool.name))
test('直接委派后只等真实结果，叶子不能再委派，已有通信和根自主执行保留',{timeout:12000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[directTask]:null,1)
  await f.run()
  await waitUntil(()=>f.requests.some(input=>input.messages.some(m=>m.source?.kind==='plugin:voice-agent-delivery')))
  await f.agent.whenIdle()
  const root=f.requests[0],child=f.requests.find(input=>input.sessionId!=='root'),resumed=f.requests.find(input=>input.messages.some(m=>m.source?.kind==='plugin:voice-agent-delivery'))
  assert.equal(root.sessionId,'root')
  assert.notEqual(child.sessionId,root.sessionId)
  assert.equal(resumed.sessionId,root.sessionId)
  for(const name of ['subagent','subagent_fork']){
    assert.ok(visibleTools(root).has(name),name)
    assert.ok(!visibleTools(child).has(name),name)
  }
  assert.ok(!visibleTools(root).has('continue_independent_work')&&!visibleTools(child).has('continue_independent_work'))
  assert.ok(visibleTools(child).has('send_message'))
  assert.match(JSON.stringify(child.messages),/已达到当前委派深度/u)
  assert.doesNotMatch(JSON.stringify(child),/Before giving a final answer, collect every/u)
  assert.match(JSON.stringify(child),/普通作业与委派结果自动送达/u)
  assert.match(JSON.stringify(child.messages),/缺少用户信息时向根代理说明问题和影响/u)
  assert.doesNotMatch(JSON.stringify(child.messages),/【待答询问】|MANAGED VOICE SHADOW INSTRUCTIONS/u)
  assert.ok(!visibleTools(child).has('user_clarification'))
  assert.equal(resumed.messages.filter(m=>m.source?.kind==='plugin:voice-agent-delivery').length,1)
  assert.match(JSON.stringify(resumed.messages),/已完成/u)
  assert.equal(f.events.filter(x=>x.type==='tool/call').length,1)
  assert.deepEqual(f.binding.records.filter(x=>x.type==='voice/batch'),[])
  const starts=f.binding.records.filter(x=>x.type==='voice/request'&&x.data.phase==='host_started')
  assert.equal(starts.filter(x=>x.data.owner===child.sessionId).length,1)
  assert.equal(starts[0].data.owner,'root')
  assert.equal(starts.at(-1).data.owner,'root')
})
test('根关闭委派仍能继续独立工作，深度上限随宿主设置生效',{timeout:10000},async t=>{
  const f=await fixture(t,()=>null,0)
  await f.run()
  const tools=visibleTools(f.requests[0])
  assert.ok(!tools.has('continue_independent_work'))
  assert.ok(!tools.has('subagent')&&!tools.has('subagent_fork'))
  assert.match(JSON.stringify(f.requests[0].messages),/当前设置未开放普通委派/u)
})
test('普通委派跨根评估完成，先登记四秒信箱，拒绝本步后按原消息恢复',{timeout:8000},async t=>{
  const gate=Promise.withResolvers(),notifications=[]
  t.after(()=>gate.resolve())
  const f=await fixture(t,async(input,step)=>{
    if(step===1)return [directTask]
    if(input.sessionId!=='root')await gate.promise
  },1)
  f.binding.executionId='stable-parent'
  f.ctx.voiceAgentTasks.deliveries.queueCallback=async(_,path,payload)=>notifications.push({path,payload})
  await f.run()
  await waitUntil(()=>f.requests.some(input=>input.sessionId!=='root'))
  const count=f.requests.length
  f.binding.activationId='next-assessment'
  gate.resolve()
  await waitUntil(()=>notifications.some(item=>!item.payload.consumed))
  assert.equal(f.requests.length,count)
  let rejected=false
  f.agent.ctx.on('agent/pre-step',async(payload,next)=>{
    if(!rejected&&payload.messages.some(message=>message.source.kind==='plugin:voice-agent-delivery')){rejected=true;return {kind:'reject'}}
    return next()
  })
  f.agent.followup(message('四秒检查点'))
  await f.agent.whenIdle()
  assert.ok(rejected)
  assert.ok(!notifications.some(item=>item.payload.consumed))
  // 由持久队列日志重建待写入结果，不能依赖原步骤的临时领取记录。
  await f.ctx.voiceAgentTasks.deliveries.resume(f.agent)
  f.agent.followup(message('下一次有效输入'))
  await f.agent.whenIdle()
  const results=f.requests.at(-1).messages.filter(m=>m.source?.kind==='plugin:voice-agent-delivery')
  assert.equal(results.length,1)
  assert.equal(results[0].source.execution_id,'stable-parent')
  await waitUntil(()=>notifications.some(item=>item.payload.consumed))
  const queued=notifications.find(item=>!item.payload.consumed).payload
  const consumed=notifications.find(item=>item.payload.consumed).payload
  assert.equal(queued.request_id,results[0].id)
  assert.equal(consumed.request_id,queued.request_id)
})
test('显式提高宿主深度后仍保留子角色可用的委派入口',{timeout:12000},async t=>{
  const f=await fixture(t,(_,n)=>n===1?[directTask]:null,2)
  await f.run()
  await waitUntil(()=>f.requests.some(input=>input.messages.some(m=>m.source?.kind==='plugin:voice-agent-delivery')))
  await f.agent.whenIdle()
  const child=f.requests.find(input=>input.sessionId!=='root')
  assert.notEqual(child.sessionId,'root')
  assert.ok(visibleTools(child).has('subagent')&&visibleTools(child).has('subagent_fork'))
  assert.doesNotMatch(JSON.stringify(child.messages),/已达到当前委派深度/u)
})
test('发起、传输准备与成功确认分开追踪，跳过摘要请求且不保留正文',{timeout:7000},async t=>{
  let accepted=0
  const f=await fixture(t,async input=>{
    const prepare=traceExtensions(f.ctx,async()=>({fields:{probe:1},async accept(){accepted++}}))
    const request={sessionId:input.sessionId,body:{content:'保密测试材料'},signal:new AbortController().signal}
    await prepare({...request,purpose:'compaction'})
    await prepare(request)
    const receipt=await prepare(request)
    assert.equal(receipt.fields.probe,1)
    await receipt.accept()
  },1)
  await f.run()
  const records=f.binding.records.filter(x=>x.type==='voice/request').map(x=>x.data)
  assert.deepEqual(records.map(x=>x.phase),['host_started','prepared','prepared','http_accepted','recorded'])
  assert.deepEqual(records.slice(1,4).map(x=>x.transport_index),[1,2,2])
  assert.equal(new Set(records.map(x=>x.attempt_id)).size,1)
  assert.equal(accepted,1)
  assert.doesNotMatch(JSON.stringify(records),/保密测试材料|probe/u)
})

test('主语音准入补充时保留原普通委派，显式等待由原结果唤醒且不派生等待作业',{timeout:12000},async t=>{
  const work=Promise.withResolvers()
  const f=await fixture(t,async (input,n)=>{
    if(n===1)return [directTask]
    if(input.sessionId!=='root'){await work.promise;return}
    if(input.messages.some(m=>m.source?.voice_context?.steer===true)&&!input.messages.some(m=>m.source?.kind==='plugin:voice-agent-delivery'))return [['wait_agent',{timeout_ms:10000}]]
  },1)
  t.after(()=>work.resolve())
  await f.run()
  await waitUntil(()=>f.requests.some(input=>input.sessionId!=='root'))
  const before=f.requests.length
  const envelope={context_revision:1,from_revision:0,frames:[
    {origin:'user',kind:'user_input',revision:1,content:{transcript:'最终答复请加本次标记',turn_id:'new'}}]}
  assert.equal(enqueueAuthoritativeContext(f.binding,{...envelope,resume_activation_id:null},'delta'),'inserted')
  await delay(35)
  assert.equal(f.requests.length,before)
  assert.equal(enqueueAuthoritativeContext(f.binding,{...envelope,resume_activation_id:'a'},'delta'),'replaced')
  f.agent.followup(message('明确用户补充'))
  await waitUntil(()=>f.events.some(e=>e.type==='tool/call'&&e.data.name==='wait_agent'))
  assert.ok(f.requests.at(-1).messages.some(m=>m.source?.voice_context?.steer===true))
  assert.equal(f.binding.activationId,'a')
  work.resolve()
  await f.agent.whenIdle()
  assert.equal(f.requests.filter(x=>x.sessionId!=='root').length,1)
  assert.equal(f.events.filter(e=>e.type==='job/registered'&&e.data.label==='wait_agent').length,0)
  assert.deepEqual(f.events.filter(e=>e.type==='tool/call').map(e=>e.data.name),['subagent','wait_agent'])
  assert.equal(JSON.parse(f.receipts().at(-1).content[0].text).timedOut,false)
  assert.equal(f.requests.at(-1).messages.filter(m=>m.source?.kind==='plugin:voice-agent-delivery').length,1)
  assert.equal(f.binding.activationId,'a')
})

test('模型步骤冻结后同名定义重载，旧步骤不可派发替代工具，新步骤只执行一次', {timeout:8000},async t=>{
  let invoked=0, stale=0, unload
  const f=await fixture(t,(_,step)=>{
    if(step===1){
      unload()
      f.register('replacement_probe',async()=>{invoked++;return '来自新定义'})
      return [['replacement_probe']]
    }
    if(step===2)return [['replacement_probe']]
    return null
  })
  unload=f.register('replacement_probe',async()=>{stale++;return '来自旧定义'})
  await f.run()
  assert.equal(stale,0)
  assert.equal(invoked,1)
  assert.equal(f.receipts().length,2)
  assert.equal(f.receipts()[0].isError,true)
  assert.match(JSON.stringify(f.receipts()[1]),/来自新定义/u)
})

test('语音绑定后动态注册的独立电脑脚本不可见也不可直接解析',async t=>{
  const f=await fixture(t,()=>null)
  const tools=f.agent.ctx.tools
  for(const name of ['cua','cua_run_code']){
    f.register(name,async()=>assert.fail('独立电脑入口不应执行'))
    assert.equal(tools.get(name,f.agent),undefined)
    assert.equal(tools.getAll(f.agent).some(entry=>entry.name===name),false)
  }
  f.register('device_control',async()=>'已核验')
  assert.equal(tools.get('device_control',f.agent).name,'device_control')
})

test('统一交互：根只声明四个管理入口，普通委派和子代理通信仍可用',{timeout:12000},async t=>{
  const {installDispatch}=await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/subagents/dispatch-tools.js')
  const f=await fixture(t,(_,n)=>n===1?[['agent_create',{type:'delegate',message:'单项核查'}]]:null,1)
  assert.ok(installDispatch(f.agent,f.binding))
  await f.run()
  const tools=visibleTools(f.requests[0])
  for(const name of ['agent_create','agent_query','agent_guide','agent_control']) assert.ok(tools.has(name),name)
  for(const old of ['subagent','subagent_fork','list_agents','send_message','interrupt_agent'])assert.ok(!tools.has(old),old)
  const params=f.requests[0].tools.find(tool=>tool.name==='agent_create').parameters.properties
  assert.ok(params.type.enum.includes('delegate'))
  assert.match(params.materials.description,/已读日记编号/u)
  assert.doesNotMatch(JSON.stringify(params),/调研|资料来源设备|持续字幕翻译/u)
  const result=f.receipts()[0]
  assert.equal(result.isError,false,JSON.stringify(result))
  const row=JSON.parse(result.content[0].text)
  assert.ok(row.agent_id && row.task_id,JSON.stringify(row))
  await waitUntil(()=>f.requests.some(x=>x.sessionId!=='root'))
  const child=f.requests.find(x=>x.sessionId!=='root')
  assert.ok(visibleTools(child).has('send_message'))
  assert.ok(!visibleTools(child).has('agent_control'))
  await waitUntil(()=>f.requests.some(input=>input.messages.some(m=>m.source?.kind==='plugin:voice-agent-delivery')))
  await f.agent.whenIdle()
  assert.equal(f.events.filter(x=>x.type==='tool/call').length,1)
  const {executeTool}=await import('../fixtures/execute-tool.mjs')
  const call=(name,args,id)=>executeTool(f.agent.ctx.tools,{agent:f.agent,name,arguments:args,signal:new AbortController().signal,callId:ToolCallId(id)})
  // 父信箱可以早于子会话释放，按真实结算事件检查完成态。
  const {delegateActivation}=await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/subagents/delegation.js')
  await waitUntil(()=>!delegateActivation(f.agent,child.sessionId))
  const query=await call('agent_query',{target:row.task_id},'q-one')
  assert.equal(query.value?.results[0].agent_id,row.agent_id,JSON.stringify(query))
  assert.equal(query.value.results[0].status,'completed',JSON.stringify(query))
  const args={target:[row.task_id,row.agent_id],message:'请补查版本'}
  const follow=await call('agent_guide',args,'guide-one')
  assert.equal(follow.value?.accepted,true,JSON.stringify(follow))
  await waitUntil(()=>f.requests.filter(x=>x.sessionId===child.sessionId).length===2)
  assert.match(JSON.stringify(f.requests.filter(x=>x.sessionId===child.sessionId).at(-1).messages),/请补查版本/)
  const duplicate=await call('agent_guide',args,'guide-one')
  assert.deepEqual(duplicate.value,follow.value)
  const checked=await call('agent_query',{target:row.task_id},'q-two')
  assert.equal(checked.value.results[0].last.delivery,'claimed',JSON.stringify(checked))
  assert.equal(f.requests.filter(x=>x.sessionId===child.sessionId).length,2)
})

test('统一交互：真实根模型连续改派，选区或额外字段失败仍收到正文和实际通道',{timeout:12000},async t=>{
  const {installDispatch}=await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/subagents/dispatch-tools.js')
  const region={x:1,y:2,width:3,height:4,reference_width:10,reference_height:10,detection:'local'}
  const steps=[
    ['agent_create',{type:'observer',message:'翻译字幕',options:{target:'窗口甲',capture_images:true,region,wake_voice_when:'只在结束时'}}],
    ['agent_guide',{target:'T01',message:'只看底部',options:{capture_images:true,worker_id:'不使用'}}],
    ['agent_guide',{target:['A01','T01'],message:'改为总结同一视频',options:{region:{width:-1}}}],
    ['agent_query',{target:'T01'}],
  ]
  const f=await fixture(t,(_,n)=>steps[n-1]?[steps[n-1]]:null,1)
  let current={requested:false,state:'idle',task_id:'1'}
  const actions=[]
  f.register('screen_companion',async args=>{
    actions.push(args.operation)
    if (args.region?.width===-1) throw Error('选区无效')
    if (args.operation!=='status') {
      current={requested:true,state:'running',task_id:'1',capture_images:true,
        region:args.region ?? current.region,
        observer:{worker_id:'观察会话',revision:(current.observer?.revision??0)+1,
          assignment:{focus:args.focus,wake_voice_when:args.wake_voice_when,wake_root_when:args.wake_root_when}}}
    }
    return {companion:current}
  })
  installDispatch(f.agent,f.binding)
  await f.run()
  const rows=f.receipts().map(r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text)})
  assert.equal(rows.length,4,JSON.stringify(rows))
  assert.equal(rows[0].agent_id,'A01')
  assert.deepEqual(rows[0].existing_main_view,{name:'既有主画面（历史配置）',...region,说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。',detection:'element_changes'})
  assert.deepEqual(rows[1].unsupported_options,['worker_id'])
  assert.equal(rows[2].configuration_error,'选区无效')
  assert.equal(rows[2].capture_images,true)
  assert.deepEqual(rows[2].existing_main_view,{name:'既有主画面（历史配置）',...region,说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。',detection:'element_changes'})
  assert.equal(rows[3].results[0].revision,3)
  assert.equal(rows[3].results[0].last.configuration_error,'选区无效')
  assert.ok(!('initial_message' in rows[3].results[0]))
  assert.ok(!('effective_assignment' in rows[3].results[0]))
  for (const name of ['agent_create','agent_guide']) {
    const tool=f.requests[0].tools.find(tool=>tool.name===name)
    const description=tool.parameters.properties.options.description
    assert.match(description,/regions（观察区域列表）.*scene_changes（场景变化检测）.*element_changes（视觉元素变化检测）.*整个委派范围/u)
    assert.doesNotMatch(description,/focus_color|专注色|color_tolerance/u)
    if(name==='agent_guide') assert.match(description,/restart（重新开始）/u)
    assert.doesNotMatch(description,/\bwatch_regions\b|\balgorithm\b|\badaptive\b|\bscene\b|\bregion（选区）/u)
  }
  assert.equal(current.observer.assignment.focus,'改为总结同一视频')
  assert.equal(current.observer.assignment.wake_voice_when,'只在结束时')
  assert.deepEqual(actions.filter(action=>action!=='status'),['start','update','start','update'])
  assert.equal(f.requests.length,5,'没有额外确认推理')
})
