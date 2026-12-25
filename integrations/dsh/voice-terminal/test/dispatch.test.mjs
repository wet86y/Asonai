import test from 'node:test'
import assert from 'node:assert/strict'
import {fixtureSession} from './session-fixture.mjs'
import {DispatchDirectory} from '../../../../.local/build/dsh/bundles/voice-terminal-test/lib/subagents/dispatch.js'

test('同一调用在结果未知时不重复派发，恢复时不猜测旧指令结果',async()=>{
  const f=fixture()
  const args={target:'T01',message:'核查'}
  await f.create()
  const pending=f.call('guide',args,'已保存的请求')
  f.restore()
  await pending
  const repeated=await f.call('guide',args,'已保存的请求')
  assert.equal(repeated.status,'unknown')
  assert.equal(f.calls.filter(x=>x[1]==='guide').length,0)
})
const tick=()=>new Promise(resolve=>setImmediate(resolve))
function fixture(extra=()=>({})) {
  const calls=[],published=[]
  const root={id:'root',session:fixtureSession('root'),ctx:{sessions:{async flush(){return true}},logger:console}}
  const binding={handle:{agent:root},state:'active',executionId:'原范围',activationId:'甲',rootMaterials:{publish(...row){published.push(row)}}}
  let available=false
  const adapter=async(ctx,t,c)=>{
    calls.push([t.id,c.action,c.message])
    if(c.action==='create'){
      if(c.options.queue){t.status='queued';return {}}
      t.agent=c.options.owner??'同一代理'
      t.status='running'
      ctx.save()
    }
    if(c.action==='stop') t.status='stopped'
    if(c.action==='query' && available && t.status==='queued') {t.agent='领取代理';t.status='completed'}
    if(c.action==='guide' && t.status==='queued') return {pending:true}
    if(c.action==='guide') t.status='running'
    return {accepted:true,...extra(t,c)}
  }
  const start=()=>new DispatchDirectory(root,binding,()=>undefined,{delegate:adapter,fork:adapter,observer:adapter,presearch:adapter,research:adapter})
  let dir=start(),serial=0
  const call=(name,fields,id=String(++serial))=>dir.invoke('agent_'+name,fields,{agent:root,signal:new AbortController().signal,callId:id})
  const create=(options={},type='delegate')=>call('create',{type,message:'原任务',name:'同名',options})
  return {binding,call,create,calls,published,project:()=>dir.project(),restore(){dir.close();dir=start();dir.restore()},
    finish(){available=true;dir.changed('presearch')}}
}

test('旧观察任务详情及重复回执只投影区域字段，普通核查正文保持原样',async()=>{
  const source={name:'状态',algorithm:'adaptive',x:1,y:2,width:3,height:4,reference_width:10,reference_height:10}
  const legacy={accepted:true,watch_regions:[source]}
  const f=fixture(task=>task.type==='observer'?legacy:{algorithm:'rust',message:'scene adaptive'})
  const args={type:'observer',message:'观察',options:{target:'desktop'}}
  const old=await f.call('create',args,'old-observe')
  assert.deepEqual(old.watch_regions,[source]) // 模拟旧适配器已保存的原回执。
  const ordinaryArgs={type:'delegate',message:'核查'}
  const ordinary=await f.call('create',ordinaryArgs,'ordinary')
  f.restore()
  const repeated=await f.call('create',args,'old-observe')
  const {algorithm,...bounds}=source
  assert.deepEqual(repeated.regions,[{...bounds,detection:'element_changes'}])
  assert.ok(!('watch_regions' in repeated))
  const query=(await f.call('query',{target:old.task_id,detail:true})).results[0]
  assert.deepEqual(query.last.regions,repeated.regions)
  assert.ok(!('watch_regions' in query.last))
  assert.deepEqual(await f.call('create',ordinaryArgs,'ordinary'),ordinary)
})

test('重名、共享代理与重叠批次按受理时的任务去重，单停一项不影响其余',async()=>{
  const f=fixture()
  const a=await f.create(),b=await f.create()
  assert.equal(a.agent_id,b.agent_id)
  assert.notEqual(a.task_id,b.task_id)
  assert.equal((await f.call('query',{search:'同名'})).results.length,2)
  assert.ok((await f.call('guide',{target:'同名',message:'不猜目标'})).error)
  const args={target:['A01','T01','T01'],message:'核对版本'}
  const [first,second]=await Promise.all([f.call('guide',args,'共同调用'),f.call('guide',args,'共同调用')])
  assert.deepEqual(first,second)
  assert.equal(first.results.length,2)
  assert.equal((await f.call('control',{target:'T01',action:'stop'})).status,'stopped')
  const third=await f.create()
  await tick()
  assert.equal(f.calls.filter(x=>x[1]==='guide').length,2)
  const rows=(await f.call('query',{})).results
  assert.deepEqual(rows.map(row=>row.status),['stopped','running','running'])
  assert.equal(third.task_id,'T03')
  f.project()
  assert.equal(f.published.at(-1)[2][1].task_id,b.task_id)
})

test('目录仅随正常步骤提供当前子任务最新清单摘要，复用会话不串入上次任务',async()=>{
  const f=fixture(task=>{
    if(task.type==='research') task.data.research_task=task.id+'-run'
    return {}
  })
  const first=await f.create({},'research'), second=await f.create({},'research')
  let row={state:'reported',revision:1,summary:'开始检索'}
  f.binding.checklists={progressSummary(id,run){
    assert.equal(id,'同一代理')
    return run===second.task_id+'-run' ? row : undefined
  }}
  f.project()
  const initial=f.published.at(-1)
  assert.equal(initial[0],'agent_directory')
  assert.equal(initial[2].find(item=>item.task_id===first.task_id).progress,undefined)
  assert.deepEqual(initial[2].find(item=>item.task_id===second.task_id).progress,row)
  assert.equal(f.published.length,1)
  row={state:'reported',revision:2,summary:'完成检索'}
  assert.equal(f.published.length,1)
  f.project()
  assert.notEqual(f.published.at(-1)[1],initial[1])
  assert.deepEqual(f.published.at(-1)[2].find(item=>item.task_id===second.task_id).progress,row)
  assert.ok(f.published.at(-1)[2].every(item=>!('todos' in (item.progress ?? {}))))
  for (const detail of [false,true]) {
    const {results}=await f.call('query',{target:second.agent_id,detail})
    assert.equal(results[0].progress,undefined)
    assert.deepEqual(results[1].progress,row)
  }
  assert.equal(f.published.length,2,'主动查询不另发目录')
})

test('持续要求按真实代理继承和取消，跨评估、重启保留，同一调用不重发，撤销后旧编号失效',async()=>{
  const f=fixture()
  await f.create()
  const args={target:'A01',message:'附上出处',options:{persist:true}}
  const receipt=await f.call('guide',args,'请求一')
  f.binding.activationId='乙'
  f.restore()
  assert.deepEqual(await f.call('guide',args,'请求一'),receipt)
  await f.create({owner:'其他代理'})
  await f.create()
  await tick()
  assert.deepEqual(f.calls.filter(x=>x[1]==='guide').map(x=>x[0]),['T01','T03'])
  await f.call('guide',{...args,options:{persist:false}})
  await f.create()
  await tick()
  assert.equal(f.calls.filter(x=>x[0]==='T04'&&x[1]==='guide').length,0)
  f.binding.executionId='撤销后'
  assert.ok((await f.call('guide',args)).error)
  assert.notEqual((await f.create()).task_id,'T01')
})

test('排队时仅有任务编号，已受理的补充在正常完成后续接一次，停止的任务不自动重启',async()=>{
  const f=fixture()
  const a=await f.create({queue:true},'presearch'),b=await f.create({queue:true},'presearch')
  assert.equal(a.agent_id,null)
  const queued=await f.call('guide',{target:[a.task_id,b.task_id],message:'追加'})
  assert.ok(queued.results.every(row=>row.pending_count===1))
  await f.call('control',{target:b.task_id,action:'stop'})
  f.restore()
  f.finish();f.finish()
  await tick()
  f.finish()
  await tick()
  assert.deepEqual(f.calls.filter(x=>x[1]==='guide').map(x=>x[0]),['T01','T02','T01'])
  const state=(await f.call('query',{target:a.task_id})).results[0]
  assert.equal(state.agent_id,'A01')
  assert.equal(state.pending_count,undefined)
})

test('任务和代理短号仅在明确要求详情时展开委派，保留交付和异常依据',async()=>{
  const f=fixture((_,cmd)=>cmd.action==='guide'
    ? {delivery:'unknown',message_id:'m1',configuration_error:'未应用'}
    : {stop_reason:'合成终止原因'})
  const task=await f.create()
  await f.call('guide',{target:task.task_id,message:'核查另一份材料'})
  for(const args of [{},{search:'同名'},{target:task.task_id},{target:task.agent_id,detail:false},{target:[task.task_id,'无效']}]) {
    const {results}=await f.call('query',args)
    const [row]=results
    assert.equal(row.agent_id,task.agent_id)
    assert.equal(row.last.delivery,'unknown')
    assert.equal(row.last.message_id,'m1')
    assert.equal(row.last.configuration_error,'未应用')
    assert.equal(row.stop_reason,'合成终止原因')
    assert.ok(!('initial_message' in row) && !('latest_message' in row))
    if(Array.isArray(args.target))assert.ok(results[1].error)
  }
  const full=(await f.call('query',{target:task.task_id,detail:true})).results[0]
  assert.equal(full.initial_message,'原任务')
  assert.equal(full.latest_message,'核查另一份材料')
  assert.equal(full.last.delivery,'unknown')
})

test('简要查询保留上次委派中配置未生效和资料未交付的提示',async()=>{
  const cases={
    delegate:{configuration_notice:'未采用的配置'},
    observer:{materials_detail:'资料未传送',unsupported_options:['选项'],options_detail:'选项未应用'},
    research:{materials_status:'待随原卡续研交付'},
  }
  for (const [type,expected] of Object.entries(cases)) {
    const f=fixture((_,cmd)=>cmd.action==='create'?expected:{})
    const {task_id}=await f.create({},type)
    const {results:[row]}=await f.call('query',{target:task_id})
    for (const [key,value] of Object.entries(expected)) assert.deepEqual(row.last[key],value,key)
    assert.ok(!('initial_message' in row))
  }
})
