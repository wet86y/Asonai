import { fixtureSession } from './session-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { ScreenWorker } from '../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/screen-worker.js'
import { createRequire } from 'node:module'
const require=createRequire(new URL('../../../../.local/build/dsh/rc3/source/apps/cli/package.json',import.meta.url))
const { pluginRecordOf }=require('@deepseek-ai/dsh-session-store')
const { SessionId }=require('@deepseek-ai/dsh-session')
const { registerVoiceScope } = await import('../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/voice-scope.js')

test('观察在首个异步操作前占位，修订等待旧请求及租约完整结算', async () => {
  const lookup = Promise.withResolvers(), releasing = Promise.withResolvers()
  const agent = { id:'observer', session:fixtureSession(SessionId('observer')) }
  const ctx = { voiceAgentTasks:{ lookup:()=>lookup.promise }, sessions:{flush:async()=>true},
    get:()=>({finishBatch:()=>releasing.promise}) }
  const worker = new ScreenWorker(ctx,{agent})
  const first = worker.step({request_id:'first',assignment_revision:1,step_number:1},{}).catch(error=>error)
  await assert.rejects(worker.step({request_id:'second',assignment_revision:1,step_number:2},{}), /仍有请求在途/)
  let revised = false
  const revision = worker.revise(2).then(()=>{revised=true})
  lookup.resolve(undefined)
  await tick()
  assert.equal(revised,false)
  releasing.resolve()
  await revision
  assert.match(String(await first),/委派已修订/)
  assert.equal(worker.activeRequest,undefined)
  assert.equal(agent.session.snapshotEvents().map(pluginRecordOf).filter(record=>record?.type==='plugin:voice-terminal/observation-cursor').length,1)
})

test('观察持久回执重放不改检查点、模型表面或序号', async () => {
  const value={checkpoint:'原检查点',finding:null,wake:null,status:'running',display:[]}, changes=[]
  const agent={id:'observer',session:{snapshotEvents:()=>[],append:()=>changes.push('append')}}
  const worker=new ScreenWorker({voiceAgentTasks:{lookup:async()=>value,metadata:()=>({capture_changes:{capture_images:false}})},get:()=>undefined}, {agent})
  assert.deepEqual(await worker.step({request_id:'saved',assignment_revision:0,step_number:1},{}),value)
  assert.deepEqual(worker.captureRequest(),{capture_changes:{capture_images:false}})
  assert.equal(worker.cursor('1').step,0)
  assert.equal(changes.length,0)
})

test('程序回执被动持久保存且原号重放，失败通知仅等待本机待发而不等待网络', async () => {
  const session = fixtureSession(SessionId('receipt-observer')), queued = []
  const parent = { id: 'root' }
  registerVoiceScope(parent, { voiceSessionId: 'voice', epoch: 1 })
  const ctx = { sessions: { flush: async () => true }, voiceAgentTasks: { deliveries: {
    queueCallback: async (...args) => { queued.push(args) },
  } } }
  const handle = { agent: { id: session.id, session, followup() { assert.fail('回执不得启动模型') } } }
  const worker = new ScreenWorker(ctx, handle)
  const receipt = { id: 'batch:receipt:1', request_id: 'batch', worker_id: String(session.id), notification_id: 'failure-notice', voice_session_id: 'voice',
    dsh_session_id: 'root', epoch: 1, needs_root: true, status: 'blocked', error: '原字段错误' }
  await worker.acceptReceipt(receipt, parent)
  const restored = new ScreenWorker(ctx, handle)
  await restored.acceptReceipt(receipt, parent)
  assert.equal(session.snapshotEvents().map(pluginRecordOf).filter(entry => entry?.type === 'plugin:voice-terminal/observation-receipt').length, 1)
  assert.equal(queued.length, 2, '重放沿同一可靠交付编号补确认')
  assert.deepEqual(queued[0][2], queued[1][2])
  assert.equal(queued[0][2].application_receipt.error, '原字段错误')
  await assert.rejects(restored.acceptReceipt({ ...receipt, error: '异正文' }, parent), /冲突/u)
})

test('观察回执保存期间根代次变更，原失败不会重新绑定到新代次', async () => {
  const saved = Promise.withResolvers(), session = fixtureSession(SessionId('old-receipt-observer')), queued = []
  const parent = { id: 'root' }
  registerVoiceScope(parent, { voiceSessionId: 'voice', epoch: 1 })
  const ctx = { sessions: { flush: () => saved.promise }, voiceAgentTasks: { deliveries: {
    async queueCallback(_owner, _path, payload) { queued.push(payload); await saved.promise },
  } } }
  const worker = new ScreenWorker(ctx, { agent: { id: session.id, session } })
  const work = worker.acceptReceipt({ id: 'old:1', request_id: 'old', worker_id: String(session.id), voice_session_id: 'voice', epoch: 1, needs_root: true }, parent)
  registerVoiceScope(parent, { voiceSessionId: 'voice', epoch: 2 })
  saved.resolve(true)
  await work
  assert.equal(queued[0].epoch, 1, '已登记交付保持原代次，由可靠交付原归属守卫失效')
  await assert.rejects(worker.acceptReceipt({ id: 'old:2', request_id: 'old', voice_session_id: 'voice', epoch: 1, needs_root: true }, parent), /代次已失效/u)
})

test('关闭归档保存失败也先取消旧观察并关闭准入', async () => {
  const session = fixtureSession(SessionId('close-failure-observer'))
  let cancelled = 0
  const agent = { id: session.id, session, cancel() { cancelled++ }, whenIdle: async () => {} }
  const worker = new ScreenWorker({ sessions: { flush: async () => { throw new Error('归档保存失败') } } }, { agent })
  worker.controller = new AbortController()
  const signal = worker.controller.signal
  await assert.rejects(worker.close(), /归档保存失败/u)
  assert.equal(worker.closed, true)
  assert.equal(signal.aborted, true)
  assert.equal(cancelled, 1)
})


test('观察合批中重派一项保留其他委派和读取权，最后一项撤销才取消推理',async()=>{
  const agent={id:'group',session:fixtureSession(SessionId('group'))}
  const lookup=Promise.withResolvers(), released=[]
  const worker=new ScreenWorker({voiceAgentTasks:{lookup:()=>lookup.promise},sessions:{flush:async()=>true},
    get:()=>({finishBatch:(_id,request)=>{released.push(request)}})}, {agent})
  await worker.revise(2,'1')
  await worker.revise(4,'2')
  const first=worker.step({request_id:'batch',tasks:{
    '1':{request_id:'alpha',assignment_revision:2,assignment:{task_id:'1'},step_number:1},
    '2':{request_id:'beta',assignment_revision:4,assignment:{task_id:'2'},step_number:1}
  }},{}).catch(error=>error)
  assert.throws(()=>worker.task(),/任务编号/)
  await worker.revise(3,'1')
  assert.equal(worker.controller.signal.aborted,false)
  assert.throws(()=>worker.task('1'),/任务编号/)
  assert.equal(worker.task('2').request,'beta')
  const second=worker.revise(5,'2')
  assert.equal(worker.controller.signal.aborted,true)
  lookup.resolve(undefined)
  await second
  assert.match(String(await first),/委派已修订/)
  assert.deepEqual(released,['alpha','beta'])
})

test('观察进度仅向任务面板投影，不创建待办或根代理未读修订', async () => {
  const { checklistProjection } = await import('../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/checklists.js')
  const { appendPluginRecord } = require('@deepseek-ai/dsh-session-store')
  const session = fixtureSession(SessionId('progress-view'))
  const progress = {id:'observation:2',run:'task-2',revision:3,title:'下载状态',state:'running',
    role:'screen',todos:[],summary:'下载中'}
  appendPluginRecord(session, 'plugin:voice-terminal/observation-progress', progress)
  const state = checklistProjection.apply(checklistProjection.init(),session.snapshotEvents().at(-1))
  assert.deepEqual(state.owners, {})
  assert.deepEqual(state.pending, {})
  assert.equal(state.revision,0)
  assert.deepEqual(checklistProjection.wire.view(state), [
    {id:'observation:2',role:'screen',title:'下载状态',state:'running',todos:[],summary:'下载中'}])
})
