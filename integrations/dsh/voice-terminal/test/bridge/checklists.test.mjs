import { projectManaged, finishStep } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/managed.js'
import { fixtureSession } from '../session-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import { dependencyManifest } from '../bundle-paths.mjs'

const { appendPluginRecord } = createRequire(dependencyManifest)('@deepseek-ai/dsh-session-store')
const { SessionId } = createRequire(dependencyManifest)('@deepseek-ai/dsh-session')
const { VoiceChecklists, checklistProjection } = await import('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/checklists.js')

test('持久边界入箱后再次消费不会清除本代次新清单，下一代次仍清除', () => {
  const session = fixtureSession(SessionId('checklist-boundary'))
  const boundary = { voice_session_id: 'voice-new', epoch: 2, request_id: 'reset-2' }
  const message = { id: 'boundary', role: 'user', source: { kind: 'plugin:voice-terminal-shadow-bridge',
    voice_session_boundary: boundary }, content: [{ type: 'text', text: '新代次说明' }] }
  session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] })
  appendPluginRecord(session, 'plugin:voice-terminal/checklist', { id: 'root', role: 'root', run: 'r',
    title: '根代理', state: 'running', revision: 1, todos: [{ content: '新代次任务', status: 'in_progress' }] })
  session.append('user/message', message, { surfaceOp: 'append' })
  const state = session.snapshotEvents().reduce(checklistProjection.apply, checklistProjection.init())
  assert.equal(state.owners.root.todos[0].content, '新代次任务')
  const wire = checklistProjection.wire
  assert.equal(wire.summary, false)
  const child = { ...state.owners.root, role: 'research', id: 'child', summary: '查证', activation: 'hidden',
    todos: [{ content: '等待', status: 'waiting' }, { content: '受阻', status: 'blocked' }] }
  const rows = wire.view({ ...state, owners: { child, ...state.owners } })
  assert.deepEqual(wire.viewSchema.parse(rows), rows)
  assert.deepEqual(rows.map(row => row.id), ['root', 'child'])
  assert.deepEqual(rows[1].todos, child.todos)
  assert.equal('activation' in rows[1], false)
  assert.equal('run' in rows[0], false)
  const next = checklistProjection.apply(state, { type: 'agent/inbox/spliced',
    data: { inserted: [{ ...message, source: { ...message.source, voice_session_boundary: { ...boundary, epoch: 3 } } }] } })
  assert.deepEqual(next.owners, {})
  assert.equal(wire.view(next), null)
})

test('每个来源独立写入、投递、确认和冷读取；迟到确认只影响自己的旧版本', async () => {
  let preStep, release
  const root = { id: 'root', session: fixtureSession(SessionId('root')), ctx: {
    tools: { get() {} }, on(_, listener) { preStep = listener } } }
  const stateOf = session => session.snapshotEvents().reduce(checklistProjection.apply, checklistProjection.init())
  const sent = [], fence = new Promise(resolve => { release = resolve })
  const binding = { state: 'active', handle: { agent: root }, dshSessionId: 'root', voiceSessionId: 'voice', epoch: 1,
    callbacks: { async send(_, body) { sent.push(body.checklist); if (body.checklist.id === 'a') await fence
      return { result: 'accepted' } } } }
  const lists = new VoiceChecklists({ voiceProjections: { checklists: { stateOf } }, sessions: { flush: async () => true } }, binding, root)
  const child = id => ({ id, session: fixtureSession(SessionId(id), [], { ...root.session.header, id: SessionId(id), parentSession: root.id }) })
  const a = child('a'), b = child('b'), screen = child('s')
  const row = (id, text, role = 'research') => ({ id, role, title: id, run: 'task-' + id, state: 'reported',
    todos: [{ content: text, status: 'in_progress' }] })
  const nextStep = () => preStep({ agent: root }, async () => ({ kind: 'accept', messages: [] }))
  try {
    lists.write(row('a', '检查词义'), a)
    lists.write(row('b', '核对出处'), b)
    lists.write(row('s', '等待图标出现', 'screen'), screen)
    lists.observationProgress({id:'s', role:'screen', title:'观察图标', run:'task-s',
      state:'running', revision:1, summary:'等待图标出现', todos:[]}, true)
    await tick()
    assert.deepEqual(sent.map(entry => entry.id).sort(), ['a', 'b'])
    // 子清单保持完整查询和界面交付，根的正常推理不追加完整子清单。
    assert.deepEqual((await nextStep()).messages, [])
    assert.deepEqual(lists.progressSummary('a', 'task-a'), {state:'reported', revision:1, summary:'进行中 1 项'})
    assert.equal(lists.progressSummary('a', 'old-run'), undefined)
    lists.write(row('a', '验证边界'), a)
    lists.write(row('a', '验证边界'), a)
    assert.deepEqual((await nextStep()).messages, [])
    assert.equal(lists.progressSummary('a', 'task-a').revision, 2)
    assert.equal(lists.read('a').checklist.todos[0].content, '验证边界')
    lists.write({...row('root', '根自己的清单', 'root'), summary:'根进度'}, root)
    const own = (await nextStep()).messages
    assert.deepEqual(own.map(msg => [msg.source.id, msg.source.revision]), [['root', 1]])
    for (const msg of own) root.session.append('user/message', msg, { surfaceOp: 'append' })
    assert.deepEqual((await nextStep()).messages, [])
    assert.equal(lists.read('b').revision, 1)
    assert.throws(() => lists.read('s'), /没有此会话/u)
    assert.equal(stateOf(root.session).observations.s.summary, '等待图标出现')
    assert.deepEqual(stateOf(root.session).observations.s.todos, [])
    assert.ok(!sent.some(entry=>entry.id==='s'))
    assert.deepEqual(Object.keys(stateOf(b.session).owners), ['b'])
    assert.ok(lists.directory().entries.every(entry => !('todos' in entry)))
    assert.throws(() => lists.read('outside'), /没有此会话/u)
    release()
    await tick()
    assert.deepEqual(sent.filter(entry => entry.id === 'a').map(entry => entry.revision), [1, 2])
    assert.deepEqual(sent.filter(entry => entry.id === 'b').map(entry => entry.revision), [1])
  } finally { release(); lists.close() }
})

test('状态工具支持一句话、分项、无变化、提前维护、跨轮累计和明确结算', async () => {
  const session = fixtureSession(SessionId('root'))
  let tool
  const root = { id:'root', session, ctx: { on: () => () => {}, tools: {
    register(definition) { tool = definition; return () => {} },
  } } }
  const stateOf = value => value.snapshotEvents().reduce(checklistProjection.apply, checklistProjection.init())
  const binding = {state:'active', handle:{agent:root}, epoch:1, callbacks:{async send() {return {result:'accepted'}}}}
  const lists = new VoiceChecklists({ voiceProjections:{ checklists:{stateOf} }, sessions:{flush:async()=>true} }, binding, root)
  const cleanup = lists.writer(root,{role:'root',run:'root',title:'根代理'},()=>true)
  const execute = data => tool.execute(data,{agent:root})
  const step = { type:'assistant/message', data:{turn:1,step:1} }
  try {
    assert.equal(tool.name,'task_status')
    await execute({summary:'等待测试子代理'})
    assert.deepEqual(lists.read('root').checklist.todos, [])
    assert.equal(lists.read('root').checklist.summary, '等待测试子代理')
    const old = lists.read('root').revision
    await execute({unchanged:true})
    await execute({summary:'等待测试子代理'})
    assert.equal(lists.read('root').revision,old)
    await assert.rejects(execute({summary:'无效',unchanged:true}))
    await assert.rejects(execute({items:[]}))
    assert.equal(lists.read('root').revision,old)
    await execute({items:[{content:'等待报告',status:'waiting'},{content:'权限不足',status:'blocked'}]})
    let state = stateOf(session)
    for (const event of [step,step,{type:'assistant/attempt',data:{}},{type:'turn/end',data:{}},
      {...step,data:{interrupted:true}},step,step]) state=checklistProjection.apply(state,event)
    assert.equal(state.steps,4,'跨轮累计，重试和中断不计')
    assert.equal(checklistProjection.apply(state,step).steps,5)
    session.append('assistant/message',{...step.data,message:{role:'assistant',content:[{type:'text',text:'核查中'}]}},{surfaceOp:'append'})
    assert.equal(stateOf(session).steps,1)
    assert.throws(()=>lists.updateFromProgram({}, {summary:'越界'}))
    assert.throws(()=>lists.updateFromProgram(root, {items:[]}))
    assert.equal(stateOf(session).steps,1,'维护失败不得清零')
    assert.equal(lists.updateFromProgram(root,{summary:'已核实操作'}).accepted,true)
    assert.equal(lists.read('root').checklist.summary,'已核实操作')
    assert.equal(lists.read('root').checklist.todos.length,2)
    assert.equal(stateOf(session).steps,0)
    lists.settleRoot({text:'已完成部分核查',settlement:'partial',remaining:'等待报告'})
    assert.equal(lists.read('root').checklist.state,'partial')
    assert.equal(stateOf(session).tracking,true)
    lists.settleRoot({text:'已经核对',settlement:'completed'})
    assert.equal(lists.read('root').checklist.state,'completed')
    assert.equal(stateOf(session).tracking,false)
    assert.equal(stateOf(session).steps,0)
  } finally {cleanup(); lists.close()}
})

// 直接走受管工具服务，验证清单提醒不拦截实际批次。
async function dispatchBatch(input, run) {
  const {default: VoiceTools, installVoiceRegistry} = await import('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/voice-tools.js')
  let dispose
  const agent = {ctx:{get:()=>undefined, tools:{setRoot:()=>()=>{}}, effect:fn=>{dispose=fn()}}}
  installVoiceRegistry(agent,()=>true,false,run)
  try { return await VoiceTools.prototype.execute.call({}, {...input,agent,log:true}) }
  finally { dispose() }
}

test('输入阶段不改变维护完成后的工具派发，真实工具拒绝仍然有效', async () => {
  for (const stage of ['partial','final','cancelled','refinement']) {
    const names = ['write','wake_task_delete','device_control','pwsh','unknown','device_observe','screen_companion']
    const calls = names.map(name => ({name, arguments:'{}'}))
    const out = await dispatchBatch({calls,stage}, async batch=>{
      assert.deepEqual(batch.calls, calls)
      return batch.calls.map(call => call.name !== 'unknown')
    })
    assert.deepEqual(out,[true,true,true,true,false,true,true])
  }
})

test('第五步须维护，漏报随下一次正常推理提醒，重置后不再提醒',async()=>{
  const {installMaintenance}=await import('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/task-status.js')
  let handler, steps=3
  const agent={ctx:{on(name,fn){assert.equal(name,'agent/pre-step');handler=fn}}}
  installMaintenance(agent,()=>true,()=>steps,true)
  const run=async()=>{
    finishStep(agent)
    const decision=await handler({agent},async()=>({messages:[]}))
    assert.deepEqual(decision.messages,[])
    return projectManaged(agent,decision)
  }
  assert.deepEqual((await run()).messages,[])
  steps=4
  assert.match(JSON.stringify(await run()),/第五次推理.*须在本次更新/)
  steps=5
  assert.match(JSON.stringify(await run()),/上次到期未维护/)
  assert.match(JSON.stringify(await run()),/task.update/)
  installMaintenance(agent,()=>true,()=>steps,false)
  assert.doesNotMatch(JSON.stringify(await run()),/task.update/)
  steps=0
  assert.deepEqual((await run()).messages,[])
})

test('第五步进度不阻塞，删除和查询仍按原参数与次序派发', async () => {
  let due = true
  const calls = ['wake_task_delete','task_status','device_observe'].map(name => ({name,arguments:'{}'}))
  const executed = []
  const response = (batch, isError) => ({results:batch.calls.map(call => ({result:{name:call.name,isError}})),
    concluded:false, additionalContexts:[]})
  const run = async batch => {
    for (const {name} of batch.calls) {
      executed.push(name)
      if (name === 'task_status') due = false
    }
    return response(batch,false)
  }
  const result = await dispatchBatch({calls}, run)
  assert.equal(due,false)
  assert.deepEqual(executed,['wake_task_delete','task_status','device_observe'])
  assert.deepEqual(result.results.map(r=>r.result.isError),[false,false,false])
  due = true
  await dispatchBatch({calls:[calls[2]]},run)
  assert.equal(due,true)
  assert.deepEqual(executed,['wake_task_delete','task_status','device_observe','device_observe'])
})

test('修订8结束时已收到修订9，可结算且通知未读修订，正式写入后不再重投',async()=>{
  const { durableBindingCallback } = await import('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/callbacks.js')
  const binding={activationId:'a',claimedRevision:8,revision:9,pendingContext:{admittedThrough:9,frames:[{revision:9,kind:'user_input'}]},
    callbacks:{send:async (_,body)=>body}}
  const finish=()=>durableBindingCallback({},binding,'/shadow.event',{activation_id:'a',context_revision:9})
  assert.equal((await finish()).unread_revision,9)
  assert.equal(binding.claimedRevision,8)
  binding.claimedContexts=new Map([['message-9',binding.pendingContext]])
  delete binding.pendingContext
  assert.equal((await finish()).unread_revision,9)
  binding.claimedRevision=9
  binding.revision=10
  assert.equal((await finish()).unread_revision,9)
  binding.claimedContexts.clear()
  assert.equal((await finish()).unread_revision,undefined)
  binding.pendingContext={admittedThrough:12,frames:[{revision:11,kind:'confirmed_tool_result'}, {revision:12,kind:'observation_receipt_delivery'}]}
  assert.equal((await finish()).unread_revision,11)
  binding.pendingContext={admittedThrough:12,frames:[{revision:12,kind:'observation_receipt_delivery'}]}
  assert.equal((await finish()).unread_revision,undefined)
})

test('原样自报只确认，压缩后恢复当前有效清单且不重新触发业务通知',()=>{
  const session=fixtureSession(SessionId('self'))
  const first=session.append('assistant/message',{turn:1,step:1,message:{role:'assistant',content:[{type:'text',text:'进度'}]}},{surfaceOp:'append'})
  appendPluginRecord(session,'plugin:voice-terminal/checklist',{id:'self',role:'root',run:'self',title:'根代理',state:'reported',
    todos:[],summary:'进度',revision:1,selfAccepted:true})
  const state=session.snapshotEvents().reduce(checklistProjection.apply,checklistProjection.init())
  assert.deepEqual(state.pending,{})
  assert.equal(state.visibleAt.self,first.seq)
  const restore=checklistProjection.apply(state,{type:'user/message',seq:9,data:{source:{kind:'compact-checkpoint'}},
    surfaceOp:{op:'replace',startSeq:first.seq,endSeq:first.seq},sourceEventSeqs:[first.seq]})
  assert.deepEqual(restore.pending,{})
  assert.deepEqual(restore.restore,{self:1})
  const read=checklistProjection.apply(restore,{type:'user/message',seq:10,data:{source:{kind:'plugin:voice-checklist',id:'self',revision:1}}})
  assert.deepEqual(read.restore,{})
})
