import test from 'node:test'
import assert from 'node:assert/strict'
import {ApprovalJobs} from '../fixtures/legacy-approval-jobs.ts'
import {approvalHarness} from '../fixtures/approval-harness.mjs'
import {installRootTools} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/tools.js'
import {clearActivationIfCurrent} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/messages.js'
import {stopRuntimeActivity} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/events.js'

function fixture() {
  const agent={id:'root'}, binding={state:'active',activationId:'activation',epoch:1,voiceSessionId:'voice',dshSessionId:'root',revision:0}
  let prompts=0, sequence=0
  const reasons=[]
  binding.handle={agent}
  const harness=approvalHarness(binding,({reason})=>{++prompts;reasons.push(reason);return null},ApprovalJobs)
  const tools=new Map()
  installRootTools({tools:{register(tool){tools.set(tool.name,tool)}}},binding)
  binding.authorization.update(['voice',1])
  return {...harness,binding,reasons,select:(categories,device_id='client',caller=agent)=>
    tools.get('select_approval_additions').execute(categories===undefined?{device_id}:{device_id,categories},{agent:caller}),get prompts(){return prompts},
    exec:()=>({agent,name:'device_control',callId:'call-'+ ++sequence,signal:new AbortController().signal}),
    spec:(extra={})=>({toolName:'device_control',category:'window_control',deviceId:'client',operation:{action:'click'},
      reason:'点击所选客户端窗口',execute:async()=>({executed:true}),...extra})}
}

test('同设备同类租约跨工具直接准入，不建立新申请或自动批准往返',async()=>{
  const f=fixture();f.binding.authorization.grant('client','window_control')
  const exec=f.exec(), result=f.submit(exec,f.spec({toolName:'device_press_key'}))
  assert.equal(result.status,'running')
  assert.equal((await f.finish(result,exec)).executed,true)
  assert.equal(f.prompts,0);assert.equal(f.binding.pendingApprovals?.size??0,0)
  const other=f.submit(f.exec(),f.spec({deviceId:'other'}))
  const category=f.submit(f.exec(),f.spec({category:'process_control'}))
  await new Promise(r=>setImmediate(r))
  assert.equal(other.status,'waiting_approval');assert.equal(category.status,'waiting_approval')
  assert.equal(f.prompts,2);assert.equal(f.binding.pendingApprovals.size,2)
  f.jobs.cancel();await Promise.all([f.completion(other.job_id),f.completion(category.job_id)])
})

test('撤销分类租约阻止尚在资源队列中的作业，已开始的操作按真实结果结算',async()=>{
  const f=fixture();f.binding.authorization.grant('client','window_control')
  let release,started;const held=new Promise(r=>release=r), entered=new Promise(r=>started=r);let secondRuns=0
  const firstExec=f.exec(),first=f.submit(firstExec,f.spec({serialKey:'window:client:10',execute:async()=>{started();await held;return {executed:true}}}))
  await entered
  const second=f.submit(f.exec(),f.spec({serialKey:'window:client:10',execute:async()=>{++secondRuns;return {executed:true}}}))
  await new Promise(r=>setImmediate(r))
  f.binding.authorization.revoke('client','window_control');release()
  assert.equal((await f.finish(first,firstExec)).executed,true)
  assert.equal((await f.completion(second.job_id)).status,'killed')
  assert.equal(secondRuns,0);assert.equal(f.prompts,0)
})

const paste = (f, execute) => f.spec({operation:{action:'paste'}, additionalCategories:['file_write'], execute})
const afterDispatch = () => new Promise(resolve => setImmediate(resolve))

async function approve(f, spec=f.spec()) {
  const receipt=f.submit(f.exec(),spec)
  assert.equal(receipt.status,'waiting_approval')
  await afterDispatch()
  assert.equal(f.binding.pendingApprovals.get(receipt.approval_id).settle('allowed-once'),true)
  return f.completion(receipt.job_id)
}

test('首笔观察过期仍保留本轮授权，暂停与迟到终态不影响同一代理重新定位',async()=>{
  const f=fixture()
  const failed=await approve(f,f.spec({execute:async()=>{throw new Error('观察过期')}}))
  assert.equal(failed.status,'failed')
  assert.match(failed.detail,/观察过期/u)
  assert.match(f.reasons[0],/本轮后台执行.*真实系统键鼠/u)
  f.binding.paused=true
  assert.equal(clearActivationIfCurrent(f.binding,'old'),false)
  f.binding.paused=false
  const retry=f.submit(f.exec(),f.spec({operation:{action:'click',target:'new'}}))
  assert.equal(retry.status,'running')
  assert.equal((await f.completion(retry.job_id)).status,'completed')
  assert.equal(f.prompts,1)
  assert.deepEqual(f.binding.authorization.snapshot(),[])
  const others=[f.submit({...f.exec(),agent:{id:'child'}},f.spec()),f.submit(f.exec(),f.spec({deviceId:'other'})),
    f.submit(f.exec(),f.spec({category:'file_write'}))]
  assert.ok(others.every(r=>r.status==='waiting_approval'))
  await afterDispatch()
  f.jobs.cancel()
  f.binding.authorization.endActivation()
  stopRuntimeActivity(f.binding)
  await Promise.all(others.map(r=>f.completion(r.job_id)))
  assert.equal(f.binding.authorization.effective('activation','root','client','window_control'),undefined)
})

for(const categories of [['window_control'],['file_write','window_control'],['administrator_access']]){
  test('根目录不可重申旧权限 '+categories.join(','),()=>{
    const f=fixture()
    assert.throws(()=>f.select(categories))
    assert.equal(f.binding.pendingApprovals,undefined)
    assert.equal(f.reasons.length,0)
    assert.equal(f.binding.authorization.effective('activation','root','client',categories[0]),undefined)
  })
}
test('复合粘贴需两项准入，拒绝任一项取消同组待批，既有租约仅免除对应类别', async () => {
  for (const lease of [undefined,'window_control','file_write']) {
    const f=fixture(), exec=f.exec()
    let calls=0
    if (lease) f.binding.authorization.grant('client',lease)
    const spec=paste(f,async()=>({executed:++calls}))
    const receipt=f.submit(exec,spec)
    assert.equal(f.submit(exec,spec).job_id,receipt.job_id)
    await afterDispatch()
    const rows=[...f.binding.pendingApprovals.values()]
    assert.deepEqual(rows.map(item=>item.category),['window_control','file_write'].filter(item=>item!==lease))
    assert.equal(calls,0)
    if (!lease) {
      assert.equal(rows[0].settle('rejected'),true)
      assert.equal((await f.completion(receipt.job_id)).status,'failed')
      assert.equal(f.binding.pendingApprovals.size,0)
      assert.equal(rows[1].settle('allowed-once'),false)
      assert.equal(calls,0)
    } else {
      rows[0].settle('allowed-once')
      assert.equal((await f.finish(receipt,exec)).executed,1)
      assert.equal(calls,1)
    }
  }
})

test('剪贴板授权等待期间撤回窗口租约，确认最后一项仍然不派发',async()=>{
  const f=fixture()
  f.binding.authorization.grant('client','window_control')
  let calls=0
  const job=f.submit(f.exec(),paste(f,async()=>({executed:++calls})))
  await afterDispatch()
  f.binding.authorization.revoke('client','window_control')
  for (const row of f.binding.pendingApprovals.values()) row.settle('allowed-once')
  assert.equal((await f.completion(job.job_id)).status,'killed')
  assert.equal(calls,0)
})

test('复合授权逐申请保留八个名额，最后一项批准前没有任何副作用',async()=>{
  const f=fixture()
  let calls=0
  const run=async()=>({executed:++calls})
  const jobs=Array.from({length:4},()=>f.submit(f.exec(),paste(f,run)))
  assert.throws(()=>f.submit(f.exec(),f.spec()),/上限/u)
  await afterDispatch()
  assert.equal(f.binding.pendingApprovals.size,8)
  const [a,b]=jobs[0].approval_ids.map(id=>f.binding.pendingApprovals.get(id))
  a.settle('allowed-once')
  await afterDispatch()
  assert.equal(calls,0)
  b.settle('allowed-once')
  assert.equal((await f.completion(jobs[0].job_id)).status,'completed')
  assert.equal(calls,1)
  f.jobs.cancel()
  await Promise.all(jobs.map(job=>f.completion(job.job_id)))
  assert.equal(calls,1)
})

test('同名工具在审批中被替换，旧决定不能派发任一实现',async()=>{
  const f=fixture(), exec=f.exec()
  let implementation = {name:exec.name}, count=0
  exec.agent.ctx={tools:{get:()=>implementation}}
  exec.definition=implementation
  const receipt=f.submit(exec,f.spec({execute:async()=>({executed:++count})}))
  await afterDispatch()
  implementation={name:exec.name}
  f.binding.pendingApprovals.get(receipt.approval_id).settle('allowed-once')
  assert.equal((await f.completion(receipt.job_id)).status,'killed')
  assert.equal(count,0)
})

test('等待审批满一百二十秒后停止，迟到同意不产生授权且新作业重新申请',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fixture()
  let dispatched=0
  const submit=()=>f.submit(f.exec(),f.spec({execute:async()=>{dispatched++;return {executed:true}}}))
  const first=submit()
  await afterDispatch()
  const pending=f.binding.pendingApprovals.get(first.approval_id)
  assert.ok(pending)
  t.mock.timers.tick(119999)
  assert.equal(f.binding.pendingApprovals.size,1)
  t.mock.timers.tick(1)
  await afterDispatch()
  assert.equal(f.binding.pendingApprovals.size,0)
  assert.equal((await f.completion(first.job_id)).status,'killed')
  assert.equal(pending.settle('allowed-once'),false)
  const second=submit()
  await afterDispatch()
  assert.equal(second.status,'waiting_approval')
  assert.equal(f.prompts,2)
  assert.equal(dispatched,0)
  assert.equal(f.binding.pendingApprovals.get(second.approval_id).settle('allowed-once'),true)
  await f.completion(second.job_id)
  assert.equal(dispatched,1)
})

test('并发的相同管理员申请只询问一次，拒绝后不复用旧作业',async()=>{
  const f=fixture()
  const spec=f.spec({category:'administrator_access',toolName:'device_permission',
    operation:{action:'request_elevation',connection_generation:1,executor_generation:2}})
  const first=f.submit(f.exec(),spec)
  const duplicate=f.submit(f.exec(),spec)
  assert.equal(first.job_id,duplicate.job_id)
  await afterDispatch()
  assert.equal(f.prompts,1)
  assert.equal(f.binding.pendingApprovals.get(first.approval_id).settle('rejected'),true)
  await f.completion(first.job_id)
  const next=f.submit(f.exec(),spec)
  assert.notEqual(next.job_id,first.job_id)
  await afterDispatch()
  assert.equal(f.prompts,2)
  f.jobs.cancel()
  await f.completion(next.job_id)
})

test('完全权限仍需管理员明确同意，普通同意不跨代理，连续同意不跨录音窗口',async()=>{
  const f=fixture()
  const get=f.jobs.ctx.get
  f.jobs.ctx.get=name=>name==='sandboxPolicy'?{resolve:()=>({mode:'danger-full-access'})}:get(name)
  const category='administrator_access'
  const spec=f.spec({category,toolName:'device_permission'})
  await approve(f,spec)
  const auth=f.binding.authorization
  assert.ok(auth.effective('activation','root','client',category))
  assert.equal(auth.effective('activation','child','client',category),undefined)
  assert.equal(auth.effective('activation','root','other',category),undefined)
  assert.equal(f.submit(f.exec(),spec).status,'running')
  await afterDispatch()
  auth.endActivation()
  assert.equal(auth.effective('activation','root','client',category),undefined)
  auth.grant('client',category)
  auth.beginActivation('next')
  assert.ok(auth.effective('next','root','client',category))
  auth.update(undefined)
  assert.equal(auth.effective('next','root','client',category),undefined)
  assert.equal(f.prompts,1)
})
