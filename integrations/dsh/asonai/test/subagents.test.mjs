/** 原生循环验收：固定角色、逐批提交、有限纠正及持久回执。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../../../../.local/build/dsh/alpha1/source/apps/cli/package.json', import.meta.url))
const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const { Context } = await load('cordis')
const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load('dsh-agent-loop-testkit')
const { LlmAdapter, LlmError, ToolCallId, MessageId } = await load('dsh-llm')
const { SessionId } = await load('dsh-session')
const { pluginRecordOf, appendPluginRecord } = await load('dsh-session-store')
const { inspectSession } = await import('../../../../.local/build/dsh/bundles/asonai-test/lib/shared/session-observation.js')
const Jsonl = await load('dsh-session-persistence-jsonl')
const { default: Query } = await load('dsh-session-query')
const Spawn = await load('dsh-subagent-spawn-in-process')
const build = new URL('../../../../.local/build/dsh/bundles/asonai-test/lib/', import.meta.url)
const { default: Runtime } = await import(new URL('subagents/upstream/index.js', build))
const { registerVoiceScope } = await import(new URL('shared/voice-scope.js', build))
const { observationContract, researchResultContract, modelSchema } = await import(new URL('subagents/result-contracts.js', build))
const { declareCapability, assertToolClassifications } = await import(new URL('subagents/roles.js', build))
const { executeTool } = await import('./fixtures/execute-tool.mjs')
const { installDelegationReports } = await import(new URL('subagents/delegation.js',build))
const { digest } = await import(new URL('shared/protocol.js', build))
const { ResearchAdapter, RESEARCH_PROVIDER, INPUT_MARKER } = await import(new URL('presearch/adapter.js', build))
const { ScreenWorker } = await import(new URL('bridge/screen-worker.js', build))

class PointQuery extends Query {
  searchSessions() { throw new Error('此夹具只使用正式单会话查询。') }
  searchEvents() { throw new Error('此夹具只使用正式单会话查询。') }
}
const report = (value, id = 'report') => ({ name: 'structured_output', arguments: value, id })
function* toolResponse(calls) {
  for (const [index, call] of calls.entries()) {
    const id = ToolCallId(call.id), args = JSON.stringify(call.arguments)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
    yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } }
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}
const observationResult = observationContract(['1'])
const value = { finding: null, status: 'running' }
async function fixture(t, scripts, setup = () => {}, screen = false) {
  const base = fileURLToPath(new URL('../../../../.local/tmp/', import.meta.url))
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'voice-agent-contract-')), ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (screen==='program') {
    for (const key of ['dsh-subprocess-local','dsh-sandbox-local']) await ctx.plugin((await load(key)).default)
    await ctx.plugin(await import(new URL('hybrid/plugin.js',build)))
  }
  if (screen) await ctx.plugin((await load('dsh-sandbox-policy')).default)
  await ctx.plugin(Jsonl, { root: join(dir, 'sessions') })
  const driver = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(PointQuery)
  await ctx.plugin(Runtime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  const requests = []
  ctx.llm.registerAdapter(['mock'], new class extends LlmAdapter {
    async resolveModel(provider,model) { return {provider,id:model,name:model,context:{contextWindow:1024*1024},inputModalities:['text'],
      ...(screen==='reasoning' ? {reasoning:{efforts:['low','off'].map(id=>({id,name:id}))}} : {})} }
    async *stream(options) {
      requests.push(options)
      const script = scripts.shift()
      if (!script) throw new Error('发生了没有预期的额外模型请求。')
      const calls = typeof script === 'function' ? await script(options) : script
      if (!Array.isArray(calls)) {
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text:calls.text}
        yield {type:'block-end',index:0,block:{type:'text',text:calls.text}}
        yield {type:'finish',reason:{kind:'stop'}}
        return
      }
      yield* toolResponse(calls)
    }
  }())
  const parent = await driver.create(SessionId('parent'), { provider: 'mock', model: 'mock' }, { cwd: dir })
  registerVoiceScope(parent, { voiceSessionId: 'voice', epoch: 1 })
  let worker
  const released = [], observedActions = []
  if (screen) {
    ctx.provide('sessionTitle',{rename(){}})
    ctx.provide('voiceObservationRuntime',{
      project:async options=>({options,release(){}}),
      history:(_agent,request,call,args)=>{
        if (request==='install') {
          assert.deepEqual(args,{seconds:10,at:'',start:'',end:'',offset:0,limit:8,transmitted_updates:['progress']})
          return {assets:[],query_status:{原因:'该时段无画面'},next_offset:null}
        }
        assert.equal(request,'batch')
        assert.deepEqual(args,{material:'audio',at:'2026-01-02T15:04:05+08:00',start:'',end:'',offset:0,limit:8})
        return {material:'audio',items:[{text:'编译进度20%'}],next_offset:null}
      },
      finishBatch:(_agent,request)=>{released.push(request)},
      action:(_agent,request,call,action,args,_signal,updates)=>{
        if (request==='batch' && action==='show_floating_display') assert.deepEqual(updates,['update-75'])
        observedActions.push({request,call,action,args});return {status:'pending'}},
    })
    worker = await ScreenWorker.open(ctx,parent,'observer',{requires_images:false})
  }
  const handle = worker?.handle ?? await ctx.voiceAgentTasks.open(parent,'observer','observer',setup,{provider:'mock',model:'mock'})
  const run = (id, current = () => true, signal) => ctx.voiceAgentTasks.run(handle.agent, id, { frozen: id },
    { role: 'user', id: MessageId(id), source: { kind: 'user' }, content: [{ type: 'text', text: '核查本批冻结资料后提交。' }] },
    observationResult, current, signal)
  const receipts = () => handle.agent.session.snapshotEvents().map(pluginRecordOf)
    .filter(entry => entry?.type === 'plugin:asonai/agent-result')
  const modernRun = (id, assignment = {task_id:'1'}) => ctx.voiceAgentTasks.run(handle.agent,id,{observation_protocol:2,assignment},
    {role:'user',id:MessageId(id),source:{kind:'user'},content:[{type:'text',text:'观察并按需执行独立动作。'}]},
    observationContract(['1'],false),()=>true)
  return { ctx, handle, parent, run, modernRun, requests, receipts, dir, worker, released, observedActions }
}

test('连续观察25批仅追加增量，委派不重复，任务槽暂时没有更新时仍保留同一授权范围的历史', {timeout:30000}, async t=>{
  const count=25
  const bounds={x:1,y:2,width:3,height:4,reference_width:10,reference_height:10}
  const regions=[{...bounds,detection:'local'}, {...bounds,focus_color:'#00Aa33',color_tolerance:32}]
  const steps=Array.from({length:count},(_,index)=>options=>{
    const messages=options.messages
    const submit=options.tools.find(tool=>tool.name==='structured_output')
    const system=JSON.stringify(messages.filter(row=>row.role==='system'))
    assert.match(system,/等待下次材料与节拍/u)
    assert.match(system,/字幕自动送达/u)
    assert.doesNotMatch(system+JSON.stringify(options.tools),/read_observation_materials/u)
    assert.deepEqual(options.tools.map(tool=>tool.name).sort(),[
      'clear_floating_display','observation_capture','observation_reasoning','recall_observation','show_floating_display',
      'structured_output','wake_root','wake_voice',
    ])
    const recall=options.tools.find(tool=>tool.name==='recall_observation')
    assert.deepEqual(recall.parameters.required ?? [],[])
    for (const key of ['latest','seconds','material_id']) assert.ok(recall.parameters.properties[key])
    assert.match(options.tools.find(tool=>tool.name==='show_floating_display').description,/500字符.*6行.*3行/u)
    assert.match(system,/以画面为主.*字幕只作补充/u)
    assert.match(system,/检测只负责选帧，依据彩图判断实际变化/u)
    assert.match(options.tools.find(tool=>tool.name==='observation_capture').description,/至少保留一个通道.*显示器或观察范围的任务须保留画面/u)
    assert.match(JSON.stringify(options.tools.find(tool=>tool.name==='wake_root')),/引用正文最多2000字符/u)
    assert.match(system,/无依赖的调用尽量同一步并行发出/u)
    if(index) assert.equal(system,JSON.stringify(f.requests[0].messages.filter(row=>row.role==='system')))
    assert.match(submit.description,/本批已读材料.*调度下一批/u)
    assert.doesNotMatch(JSON.stringify(submit),/唯一最终结构化结果|checkpoint/u)
    assert.match(JSON.stringify(submit),/finding_ref/u)
    const inputs=messages.filter(x=>x.source?.kind==='plugin:voice-agent-task')
    const assignments=inputs.flatMap(x=>x.content).filter(x=>x.text?.includes('根代理委派'))
    assert.equal(assignments.length,Math.min(2,index+1))
    assert.deepEqual(assignments.map(x=>JSON.parse(x.text)['根代理委派'].focus),Array(Math.min(2,index+1)).fill('测试观察'))
    assert.doesNotMatch(JSON.stringify(assignments),/existing_main_view|focus_color|color_tolerance|regions/u)
    const target=JSON.parse(inputs.at(-1).content.find(p=>p.text?.includes('当前采集范围')).text)
    assert.deepEqual(target.当前采集范围.existing_main_view,{name:'既有主画面（历史配置）',...bounds,
      说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。',detection:'element_changes'})
    assert.equal(messages.filter(x=>x.role==='assistant'||x.role==='tool').length,0)
    const visible=JSON.stringify(inputs)
    assert.equal((visible.match(/材料序号-/gu)??[]).length,1)
    assert.match(visible,new RegExp('材料序号-'+index+'。','u'))
    assert.equal((visible.match(/正式记录-/gu)??[]).length,Math.max(index-1,0))
    if(index>1) assert.ok(visible.includes('正式记录-'+(index-2)+'。'))
    return [report({finding:'正式记录-'+index+'。',status:'running'},'submit-'+index)]
  })
  const f=await fixture(t,steps,undefined,true)
  for(let index=0;index<count;index++){
    const slot=String(1+index%2)
    const body={request_id:'continuous-'+index,observation_protocol:2,assignment_revision:1,step_number:index+1,
      history_scope:[['1','target1'],['2','target2']],capture_cycle_id:'capture-'+slot,
      ...(index>1?{settled:{['continuous-'+(index-2)]:{发现:['正式记录-'+(index-2)+'。']}}}:{}),
      assignment:{task_id:slot,focus:'测试观察',region:regions[index%2]},model_policy:{requires_images:false},transcripts:[{text:'材料序号-'+index+'。'}]}
    assert.equal((await f.worker.step(body,f.parent)).finding,'正式记录-'+index+'。')
  }
  assert.equal(f.requests.length,count)
  assert.equal(f.released.length,count)
})

test('观察模型只读到本步可读进度和卡片结果变化，内部序号不参与判断', async t=>{
  const f=await fixture(t,[options=>{
    const message=options.messages.find(row=>row.source?.kind==='plugin:voice-agent-task')
    assert.match(JSON.stringify(message),/上次程序应用回执.*上一批异常/u)
    assert.doesNotMatch(JSON.stringify(message),/internal-identity/u)
    const packet=JSON.parse(message.content.find(part=>part.text?.includes('本步观察状态')).text)
    const status=packet['本步观察状态']
    assert.equal(status['本步时间'],'2026-01-01T00:00:00.000Z')
    assert.deepEqual(status['画面']['最新'],{时刻:'2025-12-31T23:59:59.600Z',距本步秒:0.4})
    assert.equal(status['结构']['本批序号'],7)
    assert.equal(status['程序音字幕'],'关闭')
    assert.deepEqual(JSON.parse(message.content.find(p=>p.text?.includes('动作结果变化')).text)
      .已确认观察结果.动作结果变化,{动作:'展示卡片',投递编号:15,状态:'设备已显示'})
    assert.doesNotMatch(JSON.stringify(packet),/已消费序号|已就绪序号|internal-receipt/u)
    const tool=name=>options.tools.find(item=>item.name===name)
    assert.match(tool('wake_root').description,/证据及待处理事项/u)
    assert.match(tool('wake_voice').description,/自行决定是否播报/u)
    assert.match(tool('show_floating_display').parameters.properties.content.description,/加粗.*图注.*可见内容仍限500/u)
    assert.match(tool('clear_floating_display').description,/无需清除/u)
    assert.match(tool('recall_observation').description,/覆盖范围与原因/u)
    assert.match(JSON.stringify(tool('structured_output')),/脱离原图也可读/u)
    assert.match(JSON.stringify(options.messages.filter(x=>x.role==='system')),/历史只能佐证过去.*不猜日期/u)
    return [report({status:'running'})]
  }],undefined,true)
  await f.worker.step({request_id:'card-update',observation_protocol:2,assignment_revision:1,step_number:2,
    assignment:{task_id:'1',focus:'观察安装'},model_policy:{requires_images:false},structure:{sequence:7},
    observation_state:{本步时间:1767225600,画面:{已就绪序号:33,已消费序号:32,本批最晚时间:1767225599.6},
      结构:{本批序号:7},程序音字幕:'关闭'},
    application_receipt:{error:'上一批异常',voice_session_id:'internal-identity'},
    action_updates:[{action:'show_floating_display',delivery:15,state:'visible',receipt_id:'internal-receipt'}]},f.parent)
  assert.equal(f.requests.length,1)
})

test('同一观察会话按双路精修可用性撤下或恢复音频工具参数及新字幕，保留历史和唤醒', async t=>{
  const states=[false,true,false]
  const f=await fixture(t,states.map((available,index)=>options=>{
    const capture=options.tools.find(tool=>tool.name==='observation_capture')
    const recall=options.tools.find(tool=>tool.name==='recall_observation')
    assert.equal(Object.hasOwn(capture.parameters.properties,'capture_audio'),available)
    assert.deepEqual(recall.parameters.properties.material.enum,available?['images','audio','structure']:['images','structure'])
    const system=JSON.stringify(options.messages.filter(row=>row.role==='system').at(-1))
    assert.equal(system.includes('程序音字幕'),available)
    const inputs=options.messages.filter(row=>row.source?.kind==='plugin:voice-agent-task')
    assert.equal(inputs.length,Math.min(index+1,2))
    const packet=JSON.stringify(inputs.at(-1))
    assert.equal(packet.includes('capture_audio'),available)
    assert.equal(packet.includes('程序音字幕'),available)
    assert.equal(packet.includes('字幕正文-'+index),available)
    if(index===2) assert.doesNotMatch(JSON.stringify(inputs),/字幕正文-1/u)
    assert.ok(options.tools.some(tool=>tool.name==='wake_voice'))
    assert.ok(options.tools.some(tool=>tool.name==='wake_root'))
    return [report({status:'running'})]
  }),undefined,true)
  for(const [index,available] of states.entries()) {
    await f.worker.step({request_id:'audio-switch-'+index,observation_protocol:2,assignment_revision:1,step_number:index+1,
      history_scope:[['1','same-target']],assignment:{task_id:'1',focus:'观察进度',capture_audio:true,
        allowed_channels:{capture_audio:true,capture_images:true},wake_voice_when:'完成',wake_root_when:'失败'},
      audio_available:available,model_policy:{requires_images:false},structure:{sequence:index},
      observation_state:{本步时间:1767225600,画面:'等待',程序音字幕:'识别中'},transcripts:[{text:'字幕正文-'+index}]},f.parent)
  }
  assert.equal(f.requests.length,3)
})

test('安装窗口无字幕可直接完成，通知和提交共用一次推理', async t=>{
  const f=await fixture(t,[options=>{
    const message=JSON.stringify(options.messages.find(row=>row.source?.kind==='plugin:voice-agent-task'))
    assert.match(message,/本步观察状态.*画面已更新.*安装成功/u)
    return [{name:'wake_voice',id:'voice',arguments:{content:'安装成功',content_ref:'完成'}},
      report({status:'completed',finding_ref:'完成'})]
  }],undefined,true)
  const result=await f.worker.step({request_id:'installed',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'安装完成提醒我'},model_policy:{requires_images:false},
    observation_state:{画面:'画面已更新'},structure:{controls:[{name:'安装成功'}]}},f.parent)
  assert.deepEqual(result,{status:'completed',finding:'安装成功'})
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.observedActions.map(x=>x.action),['wake_voice'])
})

test('观察代理在整体画面不足时调整局部跟踪，下一步仍使用正式提交', async t=>{
  const regions=[{name:'进度条',detection:'element_changes',x:20,y:30,width:40,height:50,reference_width:1050,reference_height:600}]
  const f=await fixture(t,[options=>{
    const capture=options.tools.find(tool=>tool.name==='observation_capture')
    assert.deepEqual(capture.parameters.properties.regions.items.required,['name','detection'])
    assert.ok(!capture.parameters.properties.watch_regions)
    assert.match(JSON.stringify(options.messages.filter(row=>row.role==='system')),/regions（观察区域列表）.*scene_changes（场景变化检测）.*element_changes（视觉元素变化检测）.*relative_to（原区域名）.*原观察节拍/u)
    const message=options.messages.find(row=>row.source?.kind==='plugin:voice-agent-task')
    const packet=JSON.parse(message.content.find(part=>part.text?.includes('本步观察状态')).text)
    assert.deepEqual(packet['本步观察状态']['regions（当前观察区域列表）'],[])
    return [{name:'observation_capture',id:'watch',arguments:{regions}}]
  },()=>[report({status:'running',finding:'继续观察进度条'})]],undefined,true)
  await f.worker.step({request_id:'watch-local',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'检查进度条',watch_regions:[]},model_policy:{requires_images:false},
    observation_state:{本步时间:1767225600,画面:'等待',watch_regions:[]}},f.parent)
  assert.deepEqual(f.observedActions.map(x=>x.action),['observation_capture'])
  assert.deepEqual(f.observedActions[0].args,{watch_regions:regions.map(({detection,...row})=>({...row,algorithm:'adaptive'}))})
})

test('新观察区域通过旧传输字段发送，字幕正式提交按格号或时间指认当批来源',async t=>{
  const regions=[{name:'场景',detection:'scene_changes'},{name:'字幕',detection:'element_changes',relative_to:'字幕',x:2,y:4,width:80,height:20,reference_width:100,reference_height:40}]
  const translations=[{cell:2,text:'你好',source_id:'图1'},{at:'2026-12-21T10:10:14+08:00',text:'再见'}]
  const f=await fixture(t,[options=>{
    const capture=options.tools.find(tool=>tool.name==='observation_capture')
    assert.deepEqual(capture.parameters.properties.regions.items.required,['name','detection'])
    assert.ok(capture.parameters.properties.regions.items.properties.relative_to)
    const fields=options.tools.find(tool=>tool.name==='structured_output').parameters.properties
    assert.ok(fields.translations.items.properties.cell)
    assert.equal(fields.pending_translation_ids,undefined)
    const packets=options.messages.filter(row=>row.source?.kind==='plugin:voice-agent-task').flatMap(row=>row.content)
    const packet=JSON.parse(packets.find(part=>part.text?.includes('本步观察状态')).text)
    assert.deepEqual(packet['本步观察状态']['region_details（区域实际几何）'],{字幕:{width:80,height:20}})
    assert.deepEqual(packet['本步观察状态']['region_status（区域留帧与策略）'],{字幕:{changes:2,method:'笔画变化'}})
    assert.equal(packet['本批程序音字幕（外部资料）'][0].source_id,'audio:cycle:7')
    assert.equal(packet['本批程序音字幕（外部资料）'][0]['采集时间（UTC协调世界时）'],'2026-01-01T00:00:00.000Z')
    return [{name:'observation_capture',id:'unified-region',arguments:{regions}}]
  },()=>[report({status:'running',translations})]],undefined,true)
  const result=await f.worker.step({request_id:'translate',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'实时字幕翻译'},model_policy:{requires_images:false},
    observation_state:{本步时间:1767225601,watch_region_details:{字幕:{width:80,height:20}},watch_region_status:{字幕:{changes:2,method:'stroke'}}},
    transcripts:[{cycle_id:'cycle',sequence:7,from:1767225600,to:1767225601,text:'字幕原文'}]},f.parent)
  assert.deepEqual(f.observedActions[0].args,{watch_regions:regions.map(({detection,...row})=>({...row,algorithm:detection==='scene_changes'?'scene':'adaptive'}))})
  assert.deepEqual(result,{status:'running',finding:null,translations})
  assert.equal(f.observedActions.length,1)
})

test('更新及移除单个观察区域时提交完整列表，其余区域保持', async t=>{
  const subtitle={name:'字幕',x:20,y:30,width:40,height:50,reference_width:1050,reference_height:600}
  const progress={...subtitle,name:'进度'}
  const changed={...subtitle,x:50}
  const selected=row=>({...row,detection:'element_changes'})
  const internal=row=>({...row,algorithm:'adaptive'})
  const f=await fixture(t,[
    ()=>[{name:'observation_capture',id:'replace',arguments:{regions:[selected(progress),selected(changed)]}}],
    ()=>[{name:'observation_capture',id:'remove',arguments:{regions:[selected(progress)]}}],
    ()=>[report({status:'running'})],
  ],undefined,true)
  const calls=[]
  f.ctx.get('voiceObservationRuntime').action=(_agent,_request,_call,_action,args)=>{
    calls.push(args.watch_regions)
    return {state:'applied',watch_regions:args.watch_regions}
  }
  await f.worker.step({request_id:'watch-name',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'跟踪字幕和进度'},model_policy:{requires_images:false},
    observation_state:{watch_regions:[subtitle,progress]}},f.parent)
  assert.deepEqual(calls,[[internal(progress),internal(changed)],[internal(progress)]])
})

test('补查使用已交付增量，查询返回空原因进入续推，迟到数据不提前消费', async t=>{
  const update=id=>({request_id:id,task_id:'1',assignment_revision:1,worker_request_id:'install',structure:{sequence:2}})
  const f=await fixture(t,[()=>{
    assert.equal(f.worker.offer(update('progress')),true)
    return [{name:'observation_capture',id:'capture',arguments:{capture_structure:true}}]
  },()=>{
    assert.equal(f.worker.offer(update('later')),true)
    return [{name:'recall_observation',id:'verify',arguments:{seconds:10}}]
  },options=>{
    assert.match(JSON.stringify(options.messages),/该时段无画面/u)
    return [report({status:'running'})]
  }],undefined,true)
  await f.worker.step({request_id:'install',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'记录弹窗'},model_policy:{requires_images:false},structure:{sequence:1}},f.parent)
  assert.deepEqual(f.worker.captureRequest().consumed_updates,{'1':['progress','later']})
})

test('真实观察代理续推时只结算本步收到的增量，正式提交前同时调用展示，迟到增量保持未消费', {timeout:15000}, async t=>{
  let f
  const update=(id,text)=>({request_id:id,task_id:'1',assignment_revision:1,worker_request_id:'batch',transcripts:[{text}]})
  f=await fixture(t,[
    options=>{
      assert.match(JSON.stringify(options.messages),/编译进度40%/u)
      assert.equal(f.worker.offer(update('update-75','编译进度75%')),true)
      return [{name:'recall_observation',id:'inspect',arguments:{material:'audio',at:'2026-01-02T15:04:05+08:00'}}]
    },
    options=>{
      assert.equal(options.filteredTasks,true,'纯文字历史查询也要经过观察投影')
      assert.match(JSON.stringify(options.messages),/编译进度20%/u)
      assert.match(JSON.stringify(options.messages),/编译进度75%/u)
      assert.equal(f.worker.offer(update('late-90','编译进度90%')),true)
      return [report({finding_ref:'进度',status:'running'},'submit'),{name:'show_floating_display',id:'display',arguments:{content:'编译进度75%',content_ref:'进度',duration_seconds:12}}]
    },
  ],undefined,true)
  const body={request_id:'batch',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'观察编译进度'},model_policy:{requires_images:false},transcripts:[{text:'编译进度40%'}]}
  assert.deepEqual(await f.worker.step(body,f.parent),{finding:'编译进度75%',status:'running'})
  assert.equal(f.requests.length,2)
  assert.deepEqual(f.worker.captureRequest(),{consumed_updates:{'1':['update-75']}})
  assert.deepEqual(f.released,['batch','update-75'])
  assert.equal(f.observedActions.length,1)
  assert.match(f.observedActions[0].call,/^\d+:\d+:display$/u)
  assert.deepEqual({...f.observedActions[0],call:'display'}, {request:'batch',call:'display',action:'show_floating_display',args:{content:'编译进度75%',duration_seconds:12}})
  assert.deepEqual(await f.worker.step(body,f.parent),{finding:'编译进度75%',status:'running'})
  assert.deepEqual(f.worker.captureRequest(),{consumed_updates:{'1':['update-75']}})
  assert.equal(f.requests.length,2)
  assert.equal(f.observedActions.length,1)
})

test('真实展示工具失败回执保留原调用错误，合法引用仍结算且不请求确认轮', {timeout:15000},async t=>{
  const f=await fixture(t,[[{name:'show_floating_display',id:'display-failed',arguments:{content:'编译完成',content_ref:'结果',duration_seconds:12}},
    report({finding_ref:'结果',status:'completed'},'submit')]],undefined,true)
  f.ctx.get('voiceObservationRuntime').action=()=>{throw new Error('设备拒绝展示，请检查原回执。')}
  const body={request_id:'failed-action',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'观察编译结果'},model_policy:{requires_images:false},transcripts:[{text:'编译完成'}]}
  assert.deepEqual(await f.worker.step(body,f.parent),{finding:'编译完成',status:'completed'})
  const results=f.handle.agent.session.snapshotEvents().filter(event=>event.type==='tool/result')
  assert.equal(results[0].data.message.isError,true)
  assert.match(JSON.stringify(results[0].data.message),/设备拒绝展示/u)
  assert.equal(results[1].data.message.isError ?? false,false)
  assert.equal(f.requests.length,1)
})

test('展示与日记同文：同批省略发现按唯一卡片复用，明确空值保持为空，跨步骤补记不重复展示', async t=>{
  const display=(id,content)=>({name:'show_floating_display',id,arguments:{content,duration_seconds:12}})
  const f=await fixture(t,[options=>{
    assert.ok(!options.tools.find(tool=>tool.name==='show_floating_display').parameters.properties.content_ref)
    assert.ok(!options.tools.find(tool=>tool.name==='structured_output').parameters.properties.finding_ref)
    return [report({status:'running'},'first'),display('card-1','第一句')]
  },
    [display('card-2','第二句'),report({finding:null,status:'running'},'explicit-empty')],
    [display('card-3','第三句')],[report({status:'running'},'later')],
    [display('card-4','第四句'),display('card-5','第五句'),report({status:'running'},'ambiguous')],
    [report({finding:'明确第五句',status:'running'},'corrected')]],undefined,true)
  const batch=(n)=>({request_id:'record-'+n,observation_protocol:2,assignment_revision:1,step_number:n,
    assignment:{task_id:'1',focus:'持续展示译文和记录',record_display:true},model_policy:{requires_images:false},transcripts:[{text:'新字幕'}]})
  assert.deepEqual(await f.worker.step(batch(1),f.parent),{finding:'第一句',status:'running'})
  assert.deepEqual(await f.worker.step(batch(2),f.parent),{finding:null,status:'running'})
  assert.deepEqual(await f.worker.step(batch(3),f.parent),{finding:'第三句',status:'running'})
  assert.deepEqual(await f.worker.step(batch(4),f.parent),{finding:'明确第五句',status:'running'})
  assert.deepEqual(f.observedActions.map(action=>action.args.content),['第一句','第二句','第三句','第四句','第五句'])
  assert.equal(f.requests.length,6)
})

test('观察电脑程序仅绑定受托查询，下一步读取回执后计入发现证据', {timeout:30000}, async t=>{
  const f=await fixture(t,[options=>{
    const entry=options.tools.find(tool=>tool.name==='computer_run')
    assert.ok(entry)
    assert.doesNotMatch(JSON.stringify(entry),/sandbox_permissions|justification/)
    return [{name:'computer_run',id:'probe',arguments:{code:'inspect(await observation.structure_query({search:"进度"}))',description:'查看进度控件'}}]
  },options=>{
    assert.match(JSON.stringify(options.messages),/probe-id-1/u)
    return [report({finding:'进度75%',status:'running'},'submit')]
  }],undefined,'program')
  const calls=[]
  f.ctx.get('voiceObservationRuntime').action=(_agent,request,call,action,args)=>{
    calls.push({request,call,action,args});return {action,state:'applied',probe_id:'probe-id-1',controls:[{name:'进度',value:75}]}
  }
  const body={request_id:'program-probe',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'观察进度'},model_policy:{requires_images:false},structure:{availability:'available'}}
  assert.deepEqual(await f.worker.step(body,f.parent),{finding:'进度75%',status:'running'})
  assert.equal(calls.length,1)
  assert.equal(calls[0].request,'program-probe')
  assert.equal(calls[0].action,'structure_query')
  assert.deepEqual(f.worker.captureRequest(),{seen_probes:['probe-id-1']})
})

test('动态推理在三次规律材料结算后关闭，恢复分析与固定强度保持按批生效', async t=>{
  const next=()=>[report({finding:null,status:'running'})]
  const f=await fixture(t,[next,next,next,next,()=>[{name:'observation_reasoning',id:'stable',arguments:{mode:'stable'}},report({status:'running'})],next,next],undefined,'reasoning')
  const batch=(n,extra={})=>({request_id:'thinking-'+n,observation_protocol:2,assignment_revision:1,step_number:n,capture_cycle_id:'cycle',
    assignment:{task_id:'1',focus:'持续观察'},model_policy:{requires_images:false,effort:'auto'},transcripts:[{text:'新材料'}],...extra})
  for(let n=1;n<=4;n++) await f.worker.step(batch(n),f.parent)
  await f.worker.step(batch(5,{application_receipt:{error:'需要重新核对'}}),f.parent)
  await f.worker.step(batch(6),f.parent)
  await f.worker.step(batch(7,{model_policy:{requires_images:false,effort:'low'}}),f.parent)
  assert.deepEqual(f.requests.map(request=>request.reasoningEffort),['low','low','low','off','low','low','low'])
})

test('新增局部跟踪异常及采集缺口当批恢复低思考，历史缺口不阻止再次进入稳定观察', async t=>{
  const next=()=>[report({finding:null,status:'running'})]
  const f=await fixture(t,Array(15).fill(next),undefined,'reasoning')
  const gap={from:102,to:103,reason:'采样缺失',gap_id:1,device_from_us:2000,device_to_us:3000}
  const batch=(n,extra={})=>({request_id:'reasoning-gap-'+n,observation_protocol:2,assignment_revision:1,step_number:n,capture_cycle_id:'cycle',
    assignment:{task_id:'1',focus:'持续观察'},model_policy:{requires_images:false,effort:'auto'},transcripts:[{text:'新材料'}],...extra})
  for(let n=1;n<=4;n++) await f.worker.step(batch(n),f.parent)
  for(let n=5;n<=15;n++) await f.worker.step(batch(n,{observation_state:{本步时间:104,画面:{最近采集缺口:{...gap,from:gap.from+n/1000,to:gap.to+n/1000}},
    ...(n===10 || n===11 ? {watch_regions_error:'局部配置未生效'} : {})}}),f.parent)
  assert.deepEqual(f.requests.map(request=>request.reasoningEffort),[
    'low','low','low','off','low','low','low','low','off','low','low','low','low','low','off',
  ])
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages),/gap_id|device_from_us|device_to_us/u)
})

for (const [label,observation_state,failed] of [
  ['局部跟踪异常增量在本批结算后重置稳定计数',{watch_regions_error:'新局部配置未生效'},false],
  ['采集缺口增量在本批结算后重置稳定计数',{画面:{最近采集缺口:{gap_id:1,from:102,to:103,reason:'采样缺失'}}},false],
  ['增量图片投影失败重置稳定计数且不结算异常增量',{},true],
]) test(label,async t=>{
  const next=()=>[report({finding:null,status:'running'})]
  const f=await fixture(t,[next,next,next,()=>{
    assert.equal(f.worker.offer({request_id:'reasoning-update',task_id:'1',assignment_revision:1,worker_request_id:'reasoning-increment-4',
      transcripts:[{text:'增量材料'}],observation_state}),true)
    return [{name:'show_floating_display',id:'display',arguments:{content:'继续观察',duration_seconds:10}}]
  },options=>{
    assert.equal(options.reasoningEffort,'off')
    if(failed) f.worker.updates.get('reasoning-update').materialError='增量图片未能冻结'
    return next()
  },next,next,next,next],undefined,'reasoning')
  for(let n=1;n<=8;n++) {
    await f.worker.step({request_id:'reasoning-increment-'+n,observation_protocol:2,assignment_revision:1,step_number:n,capture_cycle_id:'cycle',
      assignment:{task_id:'1',focus:'持续观察'},model_policy:{requires_images:false,effort:'auto'},transcripts:[{text:'新材料'}],
      ...(n>4 && observation_state.画面 ? {observation_state} : {})},f.parent)
    if(n===4) assert.deepEqual(f.worker.captureRequest().consumed_updates,failed ? {} : {'1':['reasoning-update']})
  }
  assert.deepEqual(f.requests.map(request=>request.reasoningEffort),['low','low','low','off','off','low','low','low','off'])
})

test('展示同步失败恢复分析，正常投递等待设备确认保持稳定思考', async t=>{
  const next=()=>[report({finding:null,status:'running'})]
  const display=()=>[{name:'show_floating_display',id:'display',arguments:{content:'观察中',duration_seconds:10}},report({status:'running'})]
  const f=await fixture(t,[next,next,next,display,display,next],undefined,'reasoning')
  const states=['pending','failed']
  f.ctx.get('voiceObservationRuntime').action=()=>({state:states.shift()})
  for(let n=1;n<=6;n++) await f.worker.step({request_id:'reasoning-display-'+n,observation_protocol:2,assignment_revision:1,step_number:n,capture_cycle_id:'cycle',
    assignment:{task_id:'1',focus:'持续观察'},model_policy:{requires_images:false,effort:'auto'},transcripts:[{text:'新材料'}]},f.parent)
  assert.deepEqual(f.requests.map(request=>request.reasoningEffort),['low','low','low','off','off','low'])
})

test('新观察协议本步动作前后均可提交引用，失败展示仍保留正文且重取不执行动作', {timeout:15000},async t => {
  const actions = [], action = id => ({name:'show_floating_display',id,arguments:{content:'当前进度75%',content_ref:'进度'}})
  const f = await fixture(t, [[report({finding_ref:'进度',status:'running'},'first'),action('display1')],
    [action('display2'),report({finding_ref:'进度',status:'running'},'second')]], ctx => {
    ctx.tools.register(declareCapability({name:'show_floating_display',description:'受托展示',parameters:{type:'object',additionalProperties:true},
      execute(args,exec) { actions.push(exec.callId); return {status:'failed',content:args.content} },
      output:{schema:{type:'object',additionalProperties:true},render:(_args,result)=>[{type:'text',text:JSON.stringify(result)}]}},'observation-action'))
  })
  assert.deepEqual(await f.modernRun('new-a'),{finding:'当前进度75%',status:'running'})
  assert.deepEqual(await f.modernRun('new-b'),{finding:'当前进度75%',status:'running'})
  assert.deepEqual(await f.modernRun('new-a'),{finding:'当前进度75%',status:'running'})
  assert.deepEqual(actions,['display1','display2'])
  assert.equal(f.requests.length,2)
  assert.equal(f.receipts()[0].data.protocol,2)
  const schema = modelSchema(observationContract(['1'],false))
  assert.ok(schema.properties.finding_ref)
  assert.equal(schema.properties.checkpoint,undefined)
  assert.equal(schema.properties.wake,undefined)
  assert.equal(schema.properties.display,undefined)
})

test('观察正文短引用缺失或重名后可以直接修正正文，不重新执行同一步动作', {timeout:15000},async t=>{
  const actions=[]
  const action=id=>({name:'wake_root',id,arguments:{content:'发现变化',content_ref:'同名'}})
  const f=await fixture(t,[[action('a'),report({finding_ref:'同名',status:'running'},'r'),action('b')],
    [report({finding:'发现变化',status:'running'},'corrected')]],ctx=>{
    ctx.tools.register(declareCapability({name:'wake_root',description:'独立唤醒',parameters:{type:'object',additionalProperties:true},
      isConcurrencySafe:()=>true,
      execute(_args,exec){actions.push(exec.callId);return {status:'queued'}},
      output:{schema:{type:'object',additionalProperties:true},render:(_args,result)=>[{type:'text',text:JSON.stringify(result)}]}},'observation-action'))
  })
  assert.deepEqual(await f.modernRun('correct-ref'),{finding:'发现变化',status:'running'})
  assert.deepEqual(actions,['a','b'])
  assert.equal(f.requests.length,2)
  assert.match(JSON.stringify(f.requests[1].messages),/finding_ref/u)
})

test('同一原生观察会话连续两批工具提交，每批一次模型请求，无额外最终正文', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value, 'a')], [report({ ...value, finding: '第二批' }, 'b')]])
  assert.deepEqual(await f.run('batch-1'), value)
  assert.equal((await f.run('batch-2')).finding, '第二批')
  assert.equal(f.requests.length, 2)
  assert.equal(f.receipts().length, 2)
  assert.equal(f.ctx.subagents.rootOf(f.handle.agent), f.parent)
  await f.ctx.subagents.waitForTreeWork(f.parent)
})

test('同批两个有效报告仅接受首个，尾随调用得到正式错误', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value, 'first'), report({ ...value, finding: '重复结果' }, 'second')]])
  assert.equal((await f.run('batch')).finding, value.finding)
  assert.equal(f.receipts().length, 1)
  const results = f.handle.agent.session.snapshotEvents().filter(event => event.type === 'tool/result')
  assert.equal(results.length, 2)
  assert.equal(results[0].data.message.isError ?? false, false)
  assert.equal(results[1].data.message.isError, true)
})

test('字段类型错误在同一任务中纠正，保留字段路径与实际类型', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report({ ...value, interval_ticks: '快一些' }, 'bad')], [report(value, 'fixed')]])
  await f.run('batch')
  assert.equal(f.requests.length, 2)
  assert.match(JSON.stringify(f.requests[1].messages), /interval_ticks/u)
  assert.match(JSON.stringify(f.requests[1].messages), /实际类型/u)
  assert.equal(f.receipts().length, 1)
})

test('三次错误耗尽纠正预算，不发布回执且不调用第四次模型', { timeout: 15000 }, async t => {
  const invalid = () => [report({ ...value, status: 'made_up' })]
  const f = await fixture(t, [invalid, invalid, invalid])
  await assert.rejects(f.run('batch'), /纠正预算/u)
  assert.equal(f.requests.length, 3)
  assert.equal(f.receipts().length, 0)
})

test('字段错误后的两次独立正文也占用纠正额度，不进入第四次模型调用', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report({ ...value, finding: {} })], { text: '未提交' }, { text: '仍未提交' }, [report(value)]])
  await assert.rejects(f.run('mixed-text'), error => error.code === 'INVALID_RESULT')
  assert.equal(f.requests.length, 3)
  assert.equal(f.receipts().length, 0)
})

test('正式提交拒绝内嵌动作和旧待办，持久重放不重做模型步骤', { timeout: 15000 }, async t => {
  const decision = { ...value, finding: '窗口蓝色变为绿色', status: 'completed' }
  const f = await fixture(t, [[report(decision)]])
  assert.deepEqual(await f.run('valid'), decision)
  assert.deepEqual(await f.run('valid'), decision)
  assert.equal(f.requests.length, 1)
  assert.equal(f.receipts().length, 1)
  const schema = modelSchema(observationResult).properties
  for (const old of [{display:[{content:'绿色', duration_seconds:1}]}, {wake:'voice'}, {checkpoint:'旧状态'}, {todos:[]}]) {
    assert.equal(Object.hasOwn(schema,Object.keys(old)[0]), false)
    assert.equal(observationResult.safeParse({...decision,...old}).success,false)
  }
  assert.equal(observationResult.safeParse({ ...decision, finding: {} }).success, false)
})

test('后置策略拒绝的候选不能提前生效，模型可重新提交', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report({ ...value, finding: '应拒绝' }, 'blocked')], [report(value, 'accepted')]])
  f.ctx.on('tools/post-execute', (exec, _result, next) => exec.callId === 'blocked'
    ? Promise.resolve({ kind: 'block', feedback: [{ type: 'text', text: '该候选被实际后置策略拒绝，请纠正。' }] }) : next())
  assert.equal((await f.run('batch')).finding, value.finding)
  assert.equal(f.receipts().length, 1)
})

test('权威后置拒绝同样耗尽三次提交预算，不请求第四次模型', { timeout: 15000 }, async t => {
  const f = await fixture(t, [() => [report(value)], () => [report(value)], () => [report(value)]])
  f.ctx.on('tools/post-execute', () => Promise.resolve({ kind: 'block', feedback: [{ type: 'text', text: '本次候选未通过最终策略。' }] }))
  await assert.rejects(f.run('blocked-budget'), error => error.code === 'INVALID_RESULT')
  assert.equal(f.requests.length, 3)
  assert.equal(f.receipts().length, 0)
})

test('字段错误和后置拒绝各扣一次，第三次合法提交仍可接受', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report({ ...value, finding: { summary: '对象不合约' } }, 'invalid')],
    [report(value, 'blocked')], [report(value, 'accepted')]])
  f.ctx.on('tools/post-execute', (exec, _result, next) => exec.callId === 'blocked'
    ? Promise.resolve({ kind: 'block', feedback: [{ type: 'text', text: '请修正该候选。' }] }) : next())
  assert.deepEqual(await f.run('mixed-budget'), value)
  assert.equal(f.requests.length, 3)
  assert.match(JSON.stringify(f.requests[1].messages), /finding/u)
  assert.equal(f.receipts().length, 1)
})

const { naturalResearchResult } = await import(new URL('presearch/result.js', build))
for (const [web_only, truncated] of [[true, false], [false, false], [false, true]]) test(
  '研究自然回答只结算完整末步，保留来源和原文，重复读取免推理：' + (web_only ? '无思考' : truncated ? '低思考首轮截断' : '低思考'), async t => {
  const f = await fixture(t, []), original = globalThis.fetch, id = 'natural-research'
  const adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'fixture-key', undefined,
    () => f.ctx.voiceAgentTasks.input(handle.agent))
  f.ctx.llm.registerAdapter([RESEARCH_PROVIDER], adapter)
  const handle = await f.ctx.voiceAgentTasks.open(f.parent, id, 'research', () => {}, { provider: RESEARCH_PROVIDER, model: 'deepseek-flash' })
  adapter.sessions.add(id)
  t.after(() => { globalThis.fetch = original })
  let requests = 0
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(init.body)
    const partial = ++requests === 1 && truncated
    assert.equal(requests, 1)
    assert.equal(body.thinking.type, web_only ? 'disabled' : 'enabled')
    assert.equal(body.tools.some(tool => tool.name === 'structured_output'), !web_only)
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: partial ? '半截回答' : '## 概况\n\n核心结论。' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { url: 'https://example.com/' } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '\n\n更多资料。' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: partial ? 'max_tokens' : 'end_turn' }, usage: { input_tokens: 5, output_tokens: 8 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
  }
  const input = { version: 1, task: id, phase: 'combined', query: '问题', documents: [], deep: !web_only, kind: 'temporary', web_only }
  const run = () => f.ctx.voiceAgentTasks.run(handle.agent, id + ':combined', input,
    { role: 'user', content: [{ type: 'text', text: INPUT_MARKER + JSON.stringify(input) }] },
    researchResultContract, () => true, undefined, () => ({ citations: adapter.checkpoint(id).citations }), naturalResearchResult)
  if (truncated) {
    await assert.rejects(run(), /max-tokens/u)
    assert.equal(adapter.exhausted.has(id), true)
    assert.equal(adapter.checkpoint(id).citations[0].url, 'https://example.com/')
    assert.equal(handle.agent.session.snapshotEvents().map(pluginRecordOf).some(e => e?.type === 'plugin:asonai/agent-result'), false)
    return
  }
  const value = await run()
  assert.deepEqual(value, { summary: '核心结论。', body: '## 概况\n\n核心结论。[1](https://example.com/)\n\n更多资料。' })
  assert.deepEqual(await run(), value)
  assert.equal(requests, 1)
  assert.equal(f.ctx.voiceAgentTasks.metadata(handle.agent, id + ':combined').citations[0].url, 'https://example.com/')
})

for (const invalidCount of [1, 3]) test(`托管研究原生流畸形参数 ${invalidCount} 次进入同一纠正预算并保留配对回放`, { timeout: 15000 }, async t => {
  const f = await fixture(t, []), requests = [], original = globalThis.fetch
  const id = 'hosted-research-' + invalidCount
  const adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'fixture-key', undefined,
    () => f.ctx.voiceAgentTasks.input(handle.agent))
  f.ctx.llm.registerAdapter([RESEARCH_PROVIDER], adapter)
  const handle = await f.ctx.voiceAgentTasks.open(f.parent, id, 'research', () => {}, { provider: RESEARCH_PROVIDER, model: 'deepseek-flash' })
  adapter.sessions.add(id)
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body); requests.push(body)
    if (requests.length > 1) {
      const replay = body.messages.flatMap(message => message.content).find(block => block.type === 'tool_use')
      const feedback = body.messages.flatMap(message => message.content).find(block => block.type === 'tool_result')
      assert.deepEqual(replay.input, {}, '畸形原参数不进入供应商历史')
      assert.equal(feedback.tool_use_id, replay.id)
      assert.equal(feedback.is_error, true)
    }
    const raw = requests.length <= invalidCount ? '{"summary":' : JSON.stringify({ summary: '真实流纠正后的成果', body: '' })
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'hosted-call-' + requests.length, name: 'structured_output', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }, { type: 'message_stop' },
    ]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  const input = { version: 1, task: 'hosted-job', phase: 'finalize', query: '仅整理冻结材料', documents: [], deep: true,
    evidence: { blocks: [], draft: '冻结证据', citations: [], operations: [] }, finalize_deadline_ms: Date.now() + 10000 }
  const work = f.ctx.voiceAgentTasks.run(handle.agent, 'hosted-job:finalize', input,
    { role: 'user', id: MessageId('hosted-job:finalize'), source: { kind: 'user' }, content: [{ type: 'text', text: INPUT_MARKER + JSON.stringify(input) }] },
    researchResultContract, () => true)
  if (invalidCount === 1) assert.equal((await work).summary, '真实流纠正后的成果')
  else await assert.rejects(work, error => error.code === 'INVALID_RESULT')
  assert.equal(requests.length, invalidCount === 1 ? 2 : 3)
})

test('已提交结果的保存确认失败，同编号只补保存，不再请求模型', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value)]])
  let once = true
  f.ctx.on('session/flush', session => {
    if (session === f.handle.agent.session && once && f.receipts().length) { once = false; throw new Error('注入保存确认失败') }
  })
  await assert.rejects(f.run('batch'), /保存确认失败/u)
  assert.deepEqual(await f.run('batch'), value)
  assert.equal(f.requests.length, 1)
  assert.equal(f.receipts().length, 1)
  await assert.rejects(f.ctx.voiceAgentTasks.run(f.handle.agent, 'batch', { frozen: 'different' },
    { role: 'user', id: MessageId('batch'), source: { kind: 'user' }, content: [] }, observationResult, () => true), /正文不一致/u)
})

test('结果已捕获但该轮取消，不发布成功回执', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value)]]), controller = new AbortController()
  f.handle.agent.ctx.on('agent/turn-stopping', () => controller.abort(new Error('本任务取消')))
  await assert.rejects(f.run('batch', () => true, controller.signal), /本任务取消/u)
  assert.equal(f.receipts().length, 0)
})

test('冷恢复保留原生身份与逐批结果，同编号回放不调用模型', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value)]])
  await f.run('batch')
  await f.handle.dispose()
  const cold = await f.ctx.voiceAgentTasks.open(f.parent, 'observer', 'observer', () => {}, { provider: 'mock', model: 'mock' })
  const repeated = await f.ctx.voiceAgentTasks.run(cold.agent, 'batch', { frozen: 'batch' },
    { role: 'user', id: MessageId('batch'), source: { kind: 'user' }, content: [] }, observationResult, () => true)
  assert.deepEqual(repeated, value)
  assert.equal(f.requests.length, 1)
  assert.equal(f.ctx.subagents.rootOf(cold.agent), f.parent)
  assert.equal(cold.agent.options.subagentDepth, 1, '冷恢复继续保留实际原生子代理深度')
  await assert.rejects(f.ctx.voiceAgentTasks.run(cold.agent, 'batch', { frozen: 'batch' },
    { role: 'user', id: MessageId('batch'), source: { kind: 'user' }, content: [] }, observationResult, () => false), /身份已失效/u)
  await cold.dispose()
})

test('同号通知并发投递和确认丢失只产生一条真实收件，不唤起无关模型', { timeout: 15000 }, async t => {
  const f = await fixture(t, [])
  let failedOnce = false
  f.ctx.on('session/flush', session => {
    if (session === f.parent.session && !failedOnce && session.snapshotEvents().some(event =>
      event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === 'notice'))) {
      failedOnce = true; throw new Error('接收端已经接纳但确认丢失')
    }
  })
  const send = () => f.ctx.voiceAgentTasks.deliveries.agent(f.parent, String(f.parent.id), [{ type: 'text', text: '研究任务已提交。' }], 'notice', true)
  const results = await Promise.all([send(), send()])
  assert.ok(results.every(result => ['accepted', 'duplicate'].includes(result.result)))
  const inserted = f.parent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).filter(message => message.id === 'notice')
  assert.equal(inserted.length, 1)
  assert.equal(f.requests.length, 0)
  await assert.rejects(f.ctx.voiceAgentTasks.deliveries.agent(f.parent, String(f.parent.id), [{ type: 'text', text: '另一份正文' }], 'notice', true), /正文不一致/u)
})

test('同一结果契约同时约束模型参数与运行字段，摘要允许自然内容', () => {
  assert.equal(researchResultContract.parse({ summary: '这是有依据的结论。' }).body, '')
  assert.equal(observationResult.safeParse({ ...value, interval_ticks: 11 }).success, false)
  assert.equal(observationResult.safeParse({ ...value, status: 'completed' }).success, false)
})

test('提交后迟到上下文留给下一批，当前轮不再调用模型', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value)], [report({ ...value, finding: '含迟到资料的下一批' })]])
  let sent = false
  f.handle.agent.ctx.on('agent/turn-stopping', () => {
    if (sent) return
    sent = true
    f.handle.agent.inject({ role: 'user', id: MessageId('late-context'), source: { kind: 'user' }, content: [{ type: 'text', text: '只供下一批的资料' }] })
  })
  assert.deepEqual(await f.run('batch-1'), value)
  assert.equal(f.requests.length, 1)
  assert.equal((await f.run('batch-2')).finding, '含迟到资料的下一批')
  assert.equal(f.requests.length, 2)
})

test('工具后置期间上下文保留至冷恢复后的下一批，不增加确认模型轮', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value)], options => {
    assert.match(JSON.stringify(options.messages), /下一批再使用的新资料/u)
    return [report({...value,finding:'实际收到迟到资料'})]
  }])
  let sent = false
  f.ctx.on('tools/post-execute', (exec, _result, next) => {
    if (exec.name === 'structured_output' && !sent) {
      assert.equal(f.ctx.voiceAgentTasks.acceptsGuidance(f.handle.agent),false)
      sent = true
      f.handle.agent.steer({ role:'user', id:MessageId('during-post'),source:{kind:'user'}, content:[{type:'text',text:'下一批再使用的新资料'}] })
    }
    return next()
  })
  assert.deepEqual(await f.run('batch'), value)
  assert.equal(f.requests.length, 1)
  assert.equal(f.receipts().length, 1)
  await f.handle.dispose()
  const cold = await f.ctx.voiceAgentTasks.open(f.parent,'observer','observer',()=>{},{provider:'mock',model:'mock'})
  assert.equal((await f.ctx.voiceAgentTasks.run(cold.agent,'next-batch',{frozen:'next'},
    {role:'user',id:MessageId('next-batch'),source:{kind:'user'},content:[{type:'text',text:'下一批'}]},observationResult,()=>true)).finding,'实际收到迟到资料')
  assert.equal(f.requests.length,2)
  await cold.dispose()
})

test('提交前已受理的程序纠偏必须被模型领取，旧候选明确失败后按最新方向提交', {timeout:15000},async t=>{
  const f=await fixture(t,[()=>{
    f.ctx.voiceAgentTasks.guide(f.handle.agent,{role:'user',id:MessageId('trusted-guidance'),source:{kind:'user'},content:[{type:'text',text:'先核对最新的任务边界'}]})
    return [report(value)]
  },options=>{
    assert.match(JSON.stringify(options.messages),/先核对最新的任务边界/u)
    assert.match(JSON.stringify(options.messages),/当前候选未提交/u)
    return [report({...value,finding:'已按最新纠偏核查'})]
  }])
  assert.equal((await f.run('batch')).finding,'已按最新纠偏核查')
  assert.equal(f.requests.length,2)
  assert.equal(f.receipts().length,1)
})

test('模型轮已结束但业务回执前中断的任务冷恢复保持未知，原编号异正文同样拒绝', { timeout: 15000 }, async t => {
  const f = await fixture(t, [[report(value)]])
  const idle = f.handle.agent.whenIdle.bind(f.handle.agent)
  let once = true
  f.handle.agent.whenIdle = async () => { await idle(); if (once) { once = false; throw new Error('注入轮结束到业务回执之间中断') } }
  await assert.rejects(f.run('unknown:combined'), /业务回执之间中断/)
  await f.ctx.sessions.flush(f.handle.agent.session)
  assert.equal(await f.ctx.voiceAgentTasks.unknown('observer', 'unknown'), true)
  await f.handle.dispose()
  const cold = await f.ctx.voiceAgentTasks.open(f.parent, 'observer', 'observer', () => {}, { provider: 'mock', model: 'mock' })
  await assert.rejects(f.ctx.voiceAgentTasks.run(cold.agent, 'unknown:combined', { frozen: 'unknown:combined' },
    { role: 'user', id: MessageId('unknown:combined'), source: { kind: 'user' }, content: [] }, observationResult, () => true), error => error.code === 'TASK_OUTCOME_UNKNOWN')
  await assert.rejects(f.ctx.voiceAgentTasks.run(cold.agent, 'unknown:combined', { frozen: 'changed' },
    { role: 'user', id: MessageId('unknown:combined'), source: { kind: 'user' }, content: [] }, observationResult, () => true), /正文不一致/)
  assert.equal(f.requests.length, 1)
  await cold.dispose()
})

test('明确失败具有业务回执，已入箱未领取且没有业务终态则保持未知', {timeout:15000}, async t => {
  const f = await fixture(t, [() => [report({...value,status:'invalid'})], () => [report({...value,status:'invalid'})], () => [report({...value,status:'invalid'})]])
  await assert.rejects(f.run('failed:combined'), error => error.code === 'INVALID_RESULT')
  assert.equal(await f.ctx.voiceAgentTasks.unknown('observer','failed'), false)
  await assert.rejects(f.run('failed:combined'), error => error.code === 'INVALID_RESULT')
  const id = 'queued:combined', input = {frozen:id}
  appendPluginRecord(f.handle.agent.session,'plugin:asonai/agent-task',{child:'observer',id,digest:digest(input)})
  f.handle.agent.inject({role:'user',id:MessageId(id),source:{kind:'user'},content:[{type:'text',text:'尚未领取的原消息'}]})
  await f.ctx.sessions.flush(f.handle.agent.session)
  assert.equal(await f.ctx.voiceAgentTasks.unknown('observer','queued'), true)
  await assert.rejects(f.run(id), error => error.code === 'TASK_OUTCOME_UNKNOWN')
  assert.equal(f.requests.length,3)
})

test('迟到声明的只读工具自动可用，同名覆盖与权限切换不能取得写入能力', { timeout: 15000 }, async t => {
  let executed = 0
  const f = await fixture(t, [options => {
    assert.ok(options.tools.some(tool => tool.name === 'new_reference'))
    assert.ok(!options.tools.some(tool => ['write', 'run_code'].includes(tool.name)))
    return [report(value)]
  }, async options => {
    assert.ok(!options.tools.some(tool => tool.name === 'new_reference'))
    const denied = await executeTool(f.handle.agent.ctx.tools, { name: 'new_reference', arguments: {}, agent: f.handle.agent,
      callId: ToolCallId('shadowed'), signal: new AbortController().signal })
    assert.equal(denied.isError, true)
    return [report(value)]
  }])
  const definition = { name: 'new_reference', description: '独立资料查询。', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: {} }, render: () => [] }, execute: () => { executed++; return {} } }
  const remove = f.handle.agent.ctx.tools.register(declareCapability(definition, 'reference'))
  await f.run('batch')
  remove()
  f.handle.agent.ctx.tools.register({ ...definition, execute: () => { executed += 100; return {} } })
  f.handle.agent.session.append('sandbox/mode', { mode: 'danger-full-access', source: 'user' })
  await f.run('batch-2')
  assert.equal(executed, 0)
  assert.throws(() => assertToolClassifications([{ ...definition, name: 'unclassified' }]), /未分类/)
})

test('发送方保存确认失败只补原回执，不再次调用目标', { timeout: 15000 }, async t => {
  const f = await fixture(t, []), seen = []
  let once = false
  f.ctx.on('session/flush', session => {
    if (session !== f.parent.session || once) return
    const acks = session.snapshotEvents().map(pluginRecordOf).filter(entry => entry?.type === 'plugin:asonai/delivery' && entry.data.state === 'acknowledged')
    if (acks.length) { once = true; throw new Error('发送方确认已追加但落盘失败') }
  })
  f.ctx.on('agent/inbox/inserted', ({ message }) => { if (message.id === 'ack-loss') seen.push(message.id) })
  const response = await f.ctx.voiceAgentTasks.deliveries.agent(f.parent, String(f.parent.id), [{ type: 'text', text: '原结果' }], 'ack-loss', true)
  assert.equal(response.result, 'accepted')
  assert.equal(seen.length, 1)
  assert.equal(f.requests.length, 0)
})

test('观察失败回调意图与源记录同次保存，交付期间换代不重绑也不发起旧业务', { timeout: 15000 }, async t => {
  const f = await fixture(t, []), gate = Promise.withResolvers(), entered = Promise.withResolvers()
  const flush = f.ctx.sessions.flush.bind(f.ctx.sessions)
  f.ctx.sessions.flush = async session => {
    if (session === f.parent.session) { entered.resolve(); await gate.promise }
    return flush(session)
  }
  const payload = { request_id: 'observation-callback', voice_session_id: 'voice', dsh_session_id: String(f.parent.id), epoch: 1,
    source: 'screen_observer', application_receipt: { id: 'batch:1', error: '保留的原失败' } }
  const queued = f.ctx.voiceAgentTasks.deliveries.queueCallback(f.parent, '/api/internal/dsh-bridge/root.trigger', payload, f.handle.agent)
  await entered.promise
  const source = f.handle.agent.session.snapshotEvents().map(pluginRecordOf).find(entry => entry?.type === 'plugin:asonai/result-delivery')
  assert.deepEqual(source.data.notice.target.payload, payload)
  registerVoiceScope(f.parent, { voiceSessionId: 'voice', epoch: 2 })
  gate.resolve(); await queued
  await new Promise(resolve => setImmediate(resolve))
  const records = f.parent.session.snapshotEvents().map(pluginRecordOf).filter(entry => entry?.type === 'plugin:asonai/delivery')
  assert.equal(records.at(-1).data.state, 'invalidated')
  assert.equal(records.at(-1).data.epoch, 1)
  assert.equal(f.requests.length, 0)
})

test('冷置父代理自动恢复；入箱后落盘失败保留原待领项，重送不取消或再执行', { timeout: 15000 }, async t => {
  const f = await fixture(t, [])
  const parent = await f.ctx.voiceAgentTasks.open(f.parent, 'cold-parent', 'research', () => {}, { provider:'mock',model:'mock' })
  await parent.dispose()
  assert.equal(f.ctx.agents.get(SessionId('cold-parent')), undefined)
  let failed = false
  f.ctx.on('session/flush', session => {
    if (session.id !== 'cold-parent' || failed || !session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(item => item.id === 'cold-delivery'))) return
    failed = true; throw new Error('冷父已接纳，落盘确认丢失')
  })
  const receipt = await f.ctx.voiceAgentTasks.deliveries.agent(f.parent, 'cold-parent', [{ type:'text',text:'原子代理的已完成结果' }], 'cold-delivery')
  assert.ok(['accepted','duplicate'].includes(receipt.result))
  const restored = f.ctx.agents.get(SessionId('cold-parent'))
  assert.ok(restored)
  assert.equal(restored.inbox.nextStep.filter(item=>item.id==='cold-delivery').length, 1)
  assert.equal(restored.session.snapshotEvents().filter(event=>event.type==='agent/inbox/spliced')
    .flatMap(event=>event.data.inserted).filter(item=>item.id==='cold-delivery').length, 1)
  assert.equal(f.requests.length, 0)
})

test('普通委派的可选结果结构经官方管理器结算，不读取最后正文', { timeout:15000 }, async t => {
  const f=await fixture(t, [[report({answer:42})]])
  let activation
  f.ctx.tools.register({name:'subagent',description:'原委派入口',parameters:{type:'object',properties:{prompt:{type:'string'}},required:['prompt'],additionalProperties:false},
    output:{schema:{type:'object',additionalProperties:true},render:()=>[]},execute:async args=>{
      activation=await f.ctx.subagents.startActivation({parent:f.parent,provider:'spawn',label:'普通结构化核查',prompt:[{type:'text',text:args.prompt}],
        signal:new AbortController().signal,delivery:'caller',agentOptions:{provider:'mock',model:'mock'}})
      return {child:activation.childId}
    }})
  installDelegationReports(f.parent)
  const output_schema={type:'object',properties:{answer:{type:'integer',description:'answer（计算结果）。'}},required:['answer'],additionalProperties:false}
  const result=await executeTool(f.parent.ctx.tools,{name:'subagent',arguments:{prompt:'核查计算结果。',output_schema},agent:f.parent,
    callId:ToolCallId('delegate-structured'),signal:new AbortController().signal})
  assert.equal(result.isError,false)
  assert.deepEqual((await activation.result).structured,{answer:42})
  assert.equal(f.requests.length,1)
})

test('普通委派的供应商失败代码和具体说明随原结果回传', { timeout: 15000 }, async t => {
  const f = await fixture(t, [() => { throw LlmError.fromFailure({ code: 'PROVIDER_TEST_FAILED', message: '供应商拒绝了原请求' }) }])
  const child = await f.ctx.subagents.startActivation({ parent: f.parent, provider: 'spawn', label: '普通失败诊断',
    prompt: [{ type: 'text', text: '核查冻结资料' }], agentOptions: { provider: 'mock', model: 'mock' }, delivery: 'caller', signal: new AbortController().signal })
  const result = await child.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /PROVIDER_TEST_FAILED/u)
  assert.match(result.diagnostic, /供应商拒绝了原请求/u)
  assert.equal(f.requests.length, 1)
})

test('嵌套显式消息入箱但保存抛错，原编号可见且自动结算保留完整正文', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture(t, [async () => { entered.resolve(); await release.promise; return { text: '不能省略的完整核查结论' } }])
  const parent = await f.ctx.voiceAgentTasks.open(f.parent, 'nested-receiver', 'research', () => {}, { provider: 'mock', model: 'mock' })
  const child = await f.ctx.subagents.startActivation({ parent: parent.agent, provider: 'spawn', label: '深层核查', maxDepth: 4,
    prompt: [{ type: 'text', text: '核查后通知直接父代理' }], agentOptions: { provider: 'mock', model: 'mock' }, delivery: 'parent', signal: new AbortController().signal })
  await entered.promise
  let fail = true
  f.ctx.on('session/flush', session => { if (fail && session === parent.agent.session) throw new Error('注入父会话落盘失败') })
  try {
    await assert.rejects(f.ctx.subagents.sendMessage(f.ctx.agents.get(child.childId), parent.agent.id,
      [{ type: 'text', text: '先显式投递的结论' }], { signal: new AbortController().signal }), /消息 .+ 已入箱，持久保存尚未确认/u)
    release.resolve()
    assert.equal((await child.result).stopReason, 'completed')
    const notice = f.parent.session.snapshotEvents().map(pluginRecordOf).find(entry => entry?.type === 'plugin:asonai/delivery'
      && entry.data.id.startsWith('subagent-result:' + child.childId))
    assert.match(JSON.stringify(notice.data.target.content), /不能省略的完整核查结论/u)
  } finally { fail = false; release.resolve() }
})

test('后台观察及其协作者不阻塞根结算，任务结束取消自己的未完协作', {timeout:15000},async t=>{
  const started=Promise.withResolvers()
  let helper, nested
  const f=await fixture(t,[async()=>{
    helper=await f.ctx.subagents.startActivation({provider:'spawn',parent:f.handle.agent,label:'本批核查协作',maxDepth:4,
      prompt:[{type:'text',text:'等待本批取消。'}],agentOptions:{provider:'mock',model:'mock'},delivery:'caller',signal:new AbortController().signal})
    await started.promise
    assert.equal(await f.ctx.subagents.waitForTreeWork(f.parent),false)
    return [report(value)]
  },async options=>{
    nested=await f.ctx.subagents.startActivation({provider:'spawn',parent:f.ctx.agents.get(options.sessionId),label:'下一级核查协作',maxDepth:4,
      prompt:[{type:'text',text:'等待原任务取消。'}],agentOptions:{provider:'mock',model:'mock'},delivery:'parent',signal:new AbortController().signal})
    await nested.result
    return []
  },async options=>{
    started.resolve()
    await new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}))
    return []
  }])
  assert.deepEqual(await f.run('batch'),value)
  assert.notEqual((await helper.result).stopReason,'completed')
  assert.notEqual((await nested.result).stopReason,'completed')
  const notices = () => f.parent.session.snapshotEvents().map(pluginRecordOf).filter(entry => entry?.type === 'plugin:asonai/delivery'
    && entry.data.target.kind === 'agent' && entry.data.target.task_owner === 'observer')
  for (let i=0; !notices().some(entry=>entry.data.state==='invalidated') && i<100; i++) await new Promise(resolve=>setTimeout(resolve,10))
  assert.ok(notices().some(entry=>entry.data.state==='invalidated' && entry.data.receipt.result==='stale'), '深层结果明确失效，不重新恢复旧协作者')
  assert.equal(f.requests.length,3)
})

test('后台角色创建、冷恢复及未发布协作均不占用根结算，关闭仍追踪事务', {timeout:15000}, async t => {
  const f = await fixture(t, [])
  const check = async (start, intercept, restore) => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers()
    intercept(async () => { entered.resolve(); await gate.promise })
    const operation = start()
    try {
      await entered.promise
      assert.equal(await Promise.race([f.ctx.subagents.waitForTreeWork(f.parent), new Promise(resolve => setTimeout(() => resolve('blocked'), 200))]), false)
    } finally { gate.resolve(); restore() }
    return operation
  }
  const ensure = f.ctx.workingDirectory.ensure.bind(f.ctx.workingDirectory)
  const opened = await check(() => f.ctx.voiceAgentTasks.open(f.parent, 'new-background', 'research', () => {}, {provider:'mock',model:'mock'}),
    wait => { f.ctx.workingDirectory.ensure = async (...args) => { await wait(); return ensure(...args) } },
    () => { f.ctx.workingDirectory.ensure = ensure })
  await opened.dispose()
  const observe = f.ctx.sessionQuery.observeSession.bind(f.ctx.sessionQuery)
  const cold = await check(() => f.ctx.voiceAgentTasks.open(f.parent, 'new-background', 'research', () => {}, {provider:'mock',model:'mock'}),
    wait => { f.ctx.sessionQuery.observeSession = async (...args) => { await wait(); return observe(...args) } },
    () => { f.ctx.sessionQuery.observeSession = observe })
  await cold.dispose()
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), controller = new AbortController()
  f.ctx.subagents.registerProvider({name:'slow-background', capabilities:{agentOptions:true,depthLimit:true}, continuable:true, inheritsParentContext:false})
  f.ctx.workingDirectory.ensure = async (...args) => { entered.resolve(); await gate.promise; return ensure(...args) }
  const child = f.ctx.subagents.startActivation({parent:f.handle.agent, provider:'slow-background',label:'尚未发布的协作',prompt:[],maxDepth:4,
    delivery:'caller',signal:controller.signal,agentOptions:{provider:'mock',model:'mock'}})
  const rejected = assert.rejects(child)
  try {
    await entered.promise
    assert.equal(await Promise.race([f.ctx.subagents.waitForTreeWork(f.parent), new Promise(resolve => setTimeout(() => resolve('blocked'), 200))]), false)
  } finally { controller.abort(); gate.resolve(); f.ctx.workingDirectory.ensure = ensure }
  await rejected
  assert.equal(f.requests.length, 0)
})

test('同任务通知已入箱但确认丢失，任务结束后重送仍确认原收件', {timeout:15000}, async t => {
  const accepted = Promise.withResolvers()
  let delivery, failed = false
  const f = await fixture(t, [async () => {
    const target = {kind:'agent',id:'observer',content:[{type:'text',text:'原协作结果'}],park:true,task:'batch'}
    delivery = f.ctx.voiceAgentTasks.deliveries.enqueue(f.parent, {id:'task-ack-loss',owner:'parent',voice:'voice',epoch:1,
      hash:digest({kind:target.kind,id:target.id,content:target.content,task:target.task}),state:'queued',target})
    await accepted.promise
    return [report(value)]
  }])
  f.ctx.on('session/flush', session => {
    if (session !== f.handle.agent.session || failed || !session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(item => item.id === 'task-ack-loss'))) return
    failed = true; accepted.resolve(); throw new Error('原收件已经发生，确认丢失')
  })
  await f.run('batch')
  assert.equal((await delivery).result, 'duplicate')
  assert.equal(f.requests.length, 1)
  assert.equal(f.handle.agent.inbox.nextStep.filter(item=>item.id==='task-ack-loss').length, 1, '步骤间重新停放原消息后仍只有一份待领项')
})

test('官方分支保留父历史但应用自己的核查模板，冷恢复和旧树读取沿用同一编号', {timeout:15000},async t=>{
  const f=await fixture(t,[[report(value)],options=>{
    assert.match(JSON.stringify(options.messages),/核查本批冻结资料/u)
    assert.ok(options.tools.some(tool=>tool.name==='read'))
    assert.ok(!options.tools.some(tool=>['write','run_code','pwsh','bash'].includes(tool.name)))
    return {text:'分支已经核查父历史中的事实。'}
  },options=>{
    assert.ok(options.tools.some(tool=>tool.name==='read'))
    assert.ok(!options.tools.some(tool=>['write','run_code','pwsh','bash'].includes(tool.name)))
    return {text:'同编号冷恢复后的核查结论。'}
  }])
  const definition={name:'read',description:'读取授权工作区原件',parameters:{type:'object',properties:{}},
    output:{schema:{type:'object',properties:{}},render:()=>[]},execute:async()=>({})}
  f.ctx.tools.register(declareCapability(definition,'materials'))
  f.ctx.tools.register({...definition,name:'write',execute:async()=>{throw new Error('分支不得执行文件写入。')}})
  await f.run('parent-batch')
  const Fork=await load('dsh-subagent-fork-in-process')
  await f.ctx.plugin(Fork,{providerName:'fork'})
  const activation=await f.ctx.subagents.startActivation({provider:'fork',parent:f.handle.agent,label:'继承材料核查',maxDepth:4,
    prompt:[{type:'text',text:'核查继承的历史材料。'}],agentOptions:{provider:'mock',model:'mock'},delivery:'caller',signal:new AbortController().signal})
  assert.equal((await activation.result).stopReason,'completed',JSON.stringify(await inspectSession(f.ctx, activation.childId,
    session=>session.snapshotEvents().findLast(event=>event.type==='turn/end')?.data)))
  const role=await inspectSession(f.ctx, activation.childId,session=>session.snapshotEvents().map(pluginRecordOf)
    .find(entry=>entry?.type==='plugin:asonai/agent-role'&&entry.data.child===activation.childId).data)
  assert.equal(role.role,'delegate')
  assert.equal(role.retained,false)
  assert.equal((await f.ctx.subagents.listDescendants(f.parent.id)).filter(child=>child.id===activation.childId).length,1)
  await f.ctx.subagents.sendMessage(f.parent,activation.childId,[{type:'text',text:'用原编号再核查一次。'}],{signal:new AbortController().signal})
  const cold=f.ctx.agents.get(activation.childId)
  assert.ok(cold)
  assert.equal(cold.options.subagentDepth,2)
  await cold.whenIdle()
  assert.equal(f.requests.length,3)
})


test('合批按编号独立应用结果，无发现空值不产生通知，完成仍须原因',()=>{
  const contract=observationContract(['1','3'])
  const none={...value,finding:null}
  assert.deepEqual(contract.parse({'1':none,'3':{...value,finding:'下载'}}),
    {'1':value,'3':{...value,finding:'下载'}})
  assert.deepEqual(contract.parse({'1':{...none,status:'completed'},'3':value}),{'1':null,'3':value})
  assert.equal(contract.safeParse({'1':{...none,wake:'root'},'3':{...none,status:'blocked'}}).success,false)
  assert.deepEqual(modelSchema(contract).required,['1','3'])
})

test('观察委派按内容追加并按任务恢复，压缩期间改派保留新要求和后到事实',async t=>{
  const {ObserverHistory}=await import(new URL('shared/observer-history.js',build))
  const checks = [
    ['翻译人名',null],['翻译人名','结果甲'],['正式译文','结果乙'],['正式译文',null],
  ]
  const f=await fixture(t,checks.map((_,index)=>options=>{
    const visible=JSON.stringify(options.messages.filter(m=>m.role!=='system'))
    assert.equal((visible.match(/翻译人名/gu)??[]).length,1)
    assert.equal((visible.match(/正式译文/gu)??[]).length,index>=2?1:0)
    assert.equal((visible.match(/结果甲/gu)??[]).length,index>=1?1:0)
    assert.equal((visible.match(/结果乙/gu)??[]).length,index>=2?1:0)
    assert.equal((visible.match(/瞬时状态/gu)??[]).length,1)
    assert.doesNotMatch(visible,/不应入账|ASONAI_OBSERVER_ENTRY/u)
    return [report({finding:'不应入账',status:'running'},'formal-'+index)]
  }),undefined,true)
  const scope=[['1','one'],['2','two']]
  const session=f.worker.handle.agent.session
  const history=new ObserverHistory(session)
  let prepared,end
  for(const [index,[focus,fact]] of checks.entries()){
    const body={request_id:'job-'+index,step_number:index+1,assignment_revision:index+1,history_scope:scope,
      assignment:{task_id:'1',focus,capture_revision:index,watch_region_status:{字幕:{changes:index}}},
      ...(fact?{settled:{['s'+index]:{发现:[fact]}}}:{}),observation_protocol:2,model_policy:{requires_images:false},
      transcripts:[{text:'瞬时状态'+index}]}
    await f.worker.step(body,f.parent)
    if(index===1){
      history.select(scope)
      assert.equal(history.append('1',{s1:{发现:['结果甲']}},{focus}).length,0)
      const messages=session.surface.nodes.map(seq=>session.deriveEventMessage(session.eventAt(seq))).filter(Boolean)
      prepared=history.summaryInput(messages)
      assert.doesNotMatch(JSON.stringify(prepared.facts),/瞬时状态|翻译人名|不应入账/u)
      assert.match(JSON.stringify(prepared.facts),/结果甲/u)
      end=session.surface.nodes.at(-1)
    }
  }
  const published=history.publish(prepared.finish('保留术语。\n后续待核。'),end)
  const active=session.surface.nodes.filter(seq=>seq>end).map(seq=>session.deriveEventMessage(session.eventAt(seq))).filter(Boolean)
  const checkpoint={role:'user',content:published}
  const projected=JSON.stringify(history.project({messages:[checkpoint,...active]},'下一批').messages)
  assert.doesNotMatch(projected,/翻译人名|结果甲|瞬时状态|不应入账/u)
  assert.match(projected,/保留术语。 后续待核。.*结果乙.*正式译文/u)
  const next=history.summaryInput([checkpoint,...active])
  const compacted=next.finish('术语已确认')
  const other=history.append('2',{s4:{发现:['其他任务']}},{focus:'观察进度'})
  history.select([['1','restarted'],['2','two']])
  const after=history.project({messages:[{role:'user',content:[...compacted,...other]}]},'下一批')
  assert.doesNotMatch(JSON.stringify(after),/术语已确认|正式译文/u)
  assert.match(JSON.stringify(after),/其他任务.*观察进度/u)
})

test('被取消批次已入历史时恢复真实版本，检查点事件号倒序不误删委派',async()=>{
  const {ObserverHistory}=await import(new URL('shared/observer-history.js',build))
  const events=new Map()
  const session={surface:{nodes:[],contentGeneration:0},eventAt:seq=>events.get(seq),deriveEventMessage:event=>event.data}
  const history=new ObserverHistory(session)
  const scope=[['1','same']]
  const insert=(seq,content)=>{
    session.surface.nodes.push(seq)
    events.set(seq,{type:'user/message',data:{role:'user',content}})
  }
  history.select(scope)
  insert(1,history.append('1',{},{focus:'甲'}))
  history.select(scope)
  insert(2,history.append('1',{receipt:{发现:['已受理']}},{focus:'乙'}))
  history.select(scope)
  const back=history.append('1',{receipt:{发现:['已受理']}},{focus:'甲'})
  assert.equal(back.length,1)
  assert.match(back[0].text,/甲/u)
  assert.doesNotMatch(back[0].text,/已受理/u)
  insert(3,back)
  const summary=history.summaryInput([...events.values()].map(e=>e.data)).finish('进度')
  session.surface.nodes=[]
  session.surface.contentGeneration++
  insert(30,summary)
  insert(12,[])
  history.select(scope)
  assert.deepEqual(history.append('1',{},{focus:'甲'}),[])
  assert.deepEqual(history.publish(summary,12),summary)
  const live=new ObserverHistory(session,()=> 'active')
  insert(31,[])
  events.get(31).data.source={kind:'plugin:voice-agent-task',task:'active'}
  events.set(32,{type:'assistant/message'})
  events.set(33,{type:'tool/result'})
  session.surface.nodes.push(32,33)
  assert.deepEqual(live.closedRange(30,33),{start:30,end:12})
  assert.equal(live.closedRange(31,33),undefined)
})

test('旧版观察回执恢复时只忽略补译意图，不重开推理',async t=>{
  const f=await fixture(t,[],undefined,true)
  const agent=f.worker.handle.agent
  const body={request_id:'stored-old',observation_protocol:2,assignment_revision:1,step_number:1,
    assignment:{task_id:'1',focus:'旧会话'},model_policy:{requires_images:false}}
  const prior={finding:'已入账',status:'running',translations:[{at:'2026-01-02T15:04:05+08:00',text:'旧译文'}]}
  appendPluginRecord(agent.session,'plugin:asonai/agent-result',{child:String(agent.id),id:body.request_id,
    digest:digest(body),protocol:2,value:{...prior,pending_translation_ids:['old-image']}})
  assert.deepEqual(await f.worker.step(body,f.parent),prior)
  assert.equal(f.requests.length,0)
})

test('观察占用只按可见历史增量计算，忽略原图、原始字幕与提交工具记录',async()=>{
  const {ObserverHistory}=await import(new URL('shared/observer-history.js',build))
  const rows=[]
  let reads=0
  const session={surface:{nodes:[],contentGeneration:0},eventAt:seq=>rows[seq],
    deriveEventMessage:event=>{reads++;return event.data}}
  const insert=(role,content)=>{
    session.surface.nodes.push(rows.length)
    rows.push({type:role+'/message',data:{role,content}})
  }
  const history=new ObserverHistory(session),meter={estimateMessage:message=>JSON.stringify(message.content).length}
  history.select([['1','one']])
  insert('system',[{type:'text',text:'固定开头'}])
  insert('user',[...history.append('1',{},{focus:'翻译'}),{type:'text',text:'索引'.repeat(120000)}])
  insert('assistant',[{type:'text',text:'候选输出'.repeat(500)}])
  const before=history.measure(meter,[]).totalTokens
  assert.ok(before>0 && before<300)
  assert.equal(history.measure(meter,[]).totalTokens,before)
  assert.equal(reads,3)
  insert('user',[{type:'text',text:'已退出的原始字幕'}])
  assert.equal(history.measure(meter,[]).totalTokens,before)
  assert.equal(reads,4)
  insert('user',history.append('1',{accepted:{译文:['已确认译文']}},{focus:'翻译'}))
  assert.ok(history.measure(meter,[]).totalTokens>before)
  assert.equal(reads,5)
})
