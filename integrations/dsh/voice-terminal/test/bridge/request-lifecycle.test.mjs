import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

process.env.VOICE_DSH_BRIDGE_TOKEN = 'isolated-request-lifecycle'
const build = '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib'
const { createBridgeRoute } = await import(`${build}/bridge/http.js`)
const { TOKEN } = await import(`${build}/shared/protocol.js`)
const { taskDeliveryProjection } = await import(`${build}/bridge/task-delivery.js`)
const { directDeviceDispatch } = await import(`${build}/bridge/direct-device-dispatch.js`)
const { ExecutionContexts } = await import(`${build}/bridge/execution-context.js`)
const { installStepExchange } = await import(`${build}/bridge/context.js`)

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fixture({ permissions = false } = {}) {
  const bindings = new Map(), retired = new Map(), followups = [], events = [], archived = [], injected = []
  let createGate, flushGate, creates = 0
  const handle = { agent: { session: { id: 'dsh', snapshotEvents: () => events }, status: 'idle',
    inject(message) { injected.push(message) }, followup(message) {
      followups.push(message)
      events.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } })
    }, cancel() {}, whenIdle: async () => {},
    inbox: { replace: () => false, remove: () => false } } }
  const workspace = { id: 'workspace', path: process.cwd(), status: async () => 'ok', attachSession: async () => {} }
  const ctx = {
    voiceProjections: { boundary: { stateOf: () => null }, deliveries: { stateOf: () => events.reduce((state, event) => taskDeliveryProjection.apply(state, event), taskDeliveryProjection.init()) } },
    agentPresets: { resolve: async () => ({ id: 'shadow-agent' }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
    agents: { create: async () => { creates++; if (createGate) await createGate; return handle } },
    workspaceRegistry: { resolveByPath: async () => workspace,
      archiveSession: async (id, options) => { assert.deepEqual(options, { stopActivity: true }); archived.push(id) } },
    sessionTitle: { rename() {} }, sessions: { flush: async () => { if (flushGate) await flushGate; return true } },
    get: () => undefined,
  }
  const permissionState = {revision:3,preset:'workspace-write'}
  if (permissions) {
    handle.agent.ctx = ctx; handle.agent.options = {}; handle.agent.session.header = {}
    ctx.agentPresets.composedPreset = () => 'shadow-agent'
    ctx.voiceProjections.permissions = {stateOf:()=>permissionState}
    ctx.permissionPresets = {current:()=>permissionState.preset,set(_session,preset) {
      if (preset !== permissionState.preset) {permissionState.preset=preset;permissionState.revision+=3}
    }}
    ctx.sandboxPolicy = {resolve:()=>({mode:permissionState.preset})}
    ctx.approval = {overrideOf:()=>permissionState.preset === 'workspace-write' ? 'ask' : 'never'}
    ctx.get = name => ctx[name]
  }
  const route = createBridgeRoute(ctx, { routePrefix: '/bridge', maxBodyBytes: 1000000 }, bindings,
    Promise.resolve({ settings: { get: () => ({}), update: async () => {} } }), () => undefined, retired)
  const envelope = extra => ({ protocol_version: '2.0', control_generation: 0, request_id: randomUUID(),
    voice_session_id: 'voice', dsh_session_id: 'dsh', epoch: 1, ...extra })
  async function call(path, body = envelope()) {
    const request = { method: 'POST', url: `/bridge/${path}`, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
    const response = { statusCode: 200, setHeader() {}, end(value) { this.body = JSON.parse(value) } }
    await route.handler(request, response)
    return response
  }
  return { bindings, retired, followups, events, archived, injected, handle, envelope, call, ctx, permissionState,
    createGate(value) { createGate = value }, flushGate(value) { flushGate = value }, creates: () => creates }
}

test('状态核对只返回已写入的用户消息修订，材料提升无需全量帧', async () => {
  const f = fixture()
  await f.call('session.open')
  f.bindings.get('dsh').contextFrames = new Map()
  const frame = { revision: 1, origin: 'user', kind: 'user_input', content: { transcript: '写入后确认' } }
  assert.equal((await f.call('context.snapshot', f.envelope({ context_revision: 1, frames: [frame] }))).body.result, 'accepted')
  const message = f.injected.find(item => item.source?.voice_context?.frames?.['1:1'])
  assert.ok(message)
  const injectionCount = f.injected.length
  assert.equal((await f.call('context.promote', f.envelope({ context_revision: 1, audio_available: true }))).body.result, 'accepted')
  assert.equal(f.injected.length, injectionCount)
  const query = () => f.call('session.state', f.envelope({ exchange_revisions: [1, 2] }))
  assert.deepEqual((await query()).body.written_revisions, [])
  f.events.push({ type: 'tool/result', data: { message: { isError: false }, meta: { voice_context: { epoch: 1, voice_session_id: 'voice', frames: { '1:2': 'tool-only' } } } } })
  f.events.push({ type: 'user/message', data: message })
  const pendingFlush = deferred()
  f.flushGate(pendingFlush.promise)
  let returned = false
  const result = query().then(value => { returned = true; return value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(returned, false)
  pendingFlush.resolve()
  assert.deepEqual((await result).body.written_revisions, [1])
  assert.equal((await f.call('session.state')).body.written_revisions, undefined)
})

test('空闲根两档权限写入按绑定和修订比较，重复请求只回放原回执',async()=>{
  const f=fixture({permissions:true})
  const opened=(await f.call('session.open')).body
  assert.equal(opened.permissions.preset,'workspace-write')
  assert.equal(opened.permissions.revision,3)
  const request=f.envelope({preset:'danger-full-access',expected_revision:3})
  const changed=(await f.call('session.permissions.set',request)).body
  assert.equal(changed.result,'accepted');assert.equal(changed.permissions.preset,'danger-full-access')
  assert.equal(f.bindings.get('dsh').activationId,undefined)
  const duplicate=(await f.call('session.permissions.set',request)).body
  assert.equal(duplicate.result,'duplicate');assert.equal(f.permissionState.revision,6)
  const stale=(await f.call('session.permissions.set',f.envelope({preset:'workspace-write',expected_revision:3}))).body
  assert.equal(stale.result,'conflict');assert.equal(stale.permissions.preset,'danger-full-access')
  f.ctx.permissionPresets.set(f.handle.agent.session,'workspace-write')
  const state=(await f.call('session.state')).body
  assert.equal(state.permissions.preset,'workspace-write');assert.equal(state.permissions.revision,9)
})
test('权限副作用后落盘失败的同号重试只补保存，不覆盖后续DSH选择',async()=>{
  const f=fixture({permissions:true});await f.call('session.open')
  const request=f.envelope({preset:'danger-full-access',expected_revision:3})
  f.flushGate(Promise.reject(new Error('隔离测试的落盘失败')))
  assert.equal((await f.call('session.permissions.set',request)).body.result,'conflict')
  assert.equal(f.permissionState.revision,6)
  f.ctx.permissionPresets.set(f.handle.agent.session,'workspace-write');f.flushGate(undefined)
  assert.equal((await f.call('session.permissions.set',request)).body.result,'duplicate')
  assert.equal(f.permissionState.preset,'workspace-write');assert.equal(f.permissionState.revision,9)
})
test('首次快照先于激活时，真实模型步骤携带最新客户端执行环境且不重发历史', async () => {
  const f = fixture()
  assert.equal((await f.call('session.open')).body.result, 'accepted')
  const binding = f.bindings.get('dsh')
  binding.execution = new ExecutionContexts()
  binding.contextFrames = new Map()
  binding.execution.setLocal('core', 'D:\\core')
  const snapshot = await f.call('context.snapshot', f.envelope({ context_revision: 1, frames: [
    { revision: 1, origin: 'user', kind: 'user_input', content: { turn_id: 'turn-1', transcript: '查看客户端文件。' } },
  ] }))
  assert.equal(snapshot.body.result, 'accepted', JSON.stringify(snapshot.body))
  const snapshots = f.injected.filter(message => message.content[0].text.startsWith('VOICE AUTHORITATIVE CONTEXT'))
  assert.equal(snapshots.length, 1)
  assert.doesNotMatch(snapshots[0].content[0].text, /当前执行环境/u)
  assert.equal((await f.call('wake', f.envelope({ activation_id: 'client-task', context_revision: 1,
    execution_snapshot: { server_device_id: 'program-host', core_session_id:'fixture-core', interaction_device_id: 'client', devices: [{ device_id: 'client', connected: true,
      connection_generation: 1, executor_generation: 1, capabilities: ['execution_v1'], workspaces: [{
        workspace_id: 'client-workspace', path: 'D:\\client', default: true, scope_id: 'client-scope', temporary_path: 'D:\\tmp',
      }] }] },
  }))).body.result, 'accepted')
  assert.equal(f.followups.length, 1)
  const activation = f.followups[0].content[0].text
  assert.doesNotMatch(activation, /当前执行环境/u)
  const hooks = {}
  const agent = f.handle.agent
  agent.ctx = { on(event, handler) { hooks[event] = handler } }
  binding.callbacks = { async send() { return { result: 'accepted', frames: [] } } }
  installStepExchange(agent, binding)
  const prepare = (step, messages) => hooks['agent/pre-step'](
    { agent, step, messages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  assert.deepEqual((await prepare(1, [])).messages, [])
  const decision = await prepare(1, [f.followups[0]])
  const groups = JSON.parse(decision.messages.at(-1).content[0].text.slice('当前执行环境：'.length))
  const environment = groups.find(group => group.name === '当前执行目标').value
  assert.equal(environment.device_id, 'client')
  assert.equal(environment.cwd, 'D:\\client')
  assert.equal(environment.workspace_id, 'client-workspace')
  assert.equal(f.injected.filter(message => message.content[0].text.startsWith('VOICE AUTHORITATIVE CONTEXT')).length, 1)
})

function direct(mode='workspace-write') {
  const binding={activationId:'a',state:'active'}
  const dispatch=directDeviceDispatch(binding)
  const controller=new AbortController()
  const executed=[]
  const agent={id:'root',session:{},ctx:{get:()=>({resolve:()=>({mode})})}}
  return {binding,controller,executed,set:value=>{mode=value},
    run:(callId,operation=callId,extra={})=>dispatch({agent,callId,signal:controller.signal},
      {toolName:'fixture',operation,...extra,execute:async(_signal,id)=>{executed.push(operation);return {id,operation}}})}
}
for(const path of ['approval.decide','approval.revoke','approval.window','approval.policy']){
  test('退役接口不能改变权限 '+path,async()=>{
    const f=fixture({permissions:true})
    await f.call('session.open')
    const response=await f.call(path,f.envelope({approval_id:'stale',decision:'allowed-once'}))
    assert.equal(response.statusCode,404)
    assert.equal(f.permissionState.preset,'workspace-write')
    assert.equal(f.bindings.get('dsh').pendingApprovals,undefined)
  })
}
test('连续执行超过历史阈值，旧回执可查询且不重复派发',async()=>{
  const f=direct()
  const first=await f.run('0')
  for(let i=1;i<=1100;i++)assert.equal((await f.run(String(i))).operation,String(i))
  assert.deepEqual(await f.run('0'),first)
  assert.equal(f.executed.length,1101)
  assert.equal(new Set(f.executed).size,1101)
  assert.equal(f.binding.pendingApprovals,undefined)
})
test('并发同编号只执行一次，同编号换参数拒绝，新编号同参独立执行',async()=>{
  const f=direct()
  const [a,b]=await Promise.all([f.run('a'),f.run('a')])
  assert.deepEqual(a,b)
  await assert.rejects(f.run('a','b'),/不同操作/)
  assert.notEqual((await f.run('b','a')).id,a.id)
  assert.deepEqual(f.executed,['a','a'])
})
test('同一模型步骤跨评估取原设备回执，下一步同编号对应独立操作', async()=>{
  const binding={state:'active', executionId:'stable-root', activationId:'first'}
  const call=directDeviceDispatch(binding)
  const first={agent:{id:'root'}, signal:new AbortController().signal, toolStep:{},callId:'same-id'}
  let count=0
  const op={toolName:'device_file',operation:'read',execute:async()=>({count:++count})}
  assert.equal((await call(first,op)).count,1)
  binding.activationId='another'
  assert.equal((await call(first,op)).count,1)
  assert.equal((await call({...first,toolStep:{}},op)).count,2)
  assert.equal(count,2)
})
test('完全权限只改变受限文件操作，不登记审批',async()=>{
  const f=direct()
  const spec={outsideWorkspace:true}
  await assert.rejects(f.run('outside','a',spec),/完全权限/)
  assert.equal(f.executed.length,0)
  await f.run('inside','b',{...spec,outsideWorkspace:false})
  f.set('danger-full-access')
  await f.run('full','a',spec)
  assert.deepEqual(f.executed,['b','a'])
  assert.equal(f.binding.pendingApprovals,undefined)
})
test('派发前手动关闭完全权限立即生效',async()=>{
  const f=direct('danger-full-access')
  const call=f.run('outside','a',{outsideWorkspace:true})
  f.set('workspace-write')
  await assert.rejects(call,/完全权限/)
  assert.deepEqual(f.executed,[])
})
test('只读快照不累积响应，导出分页仍以同一导出编号冻结', async () => {
  const f = fixture()
  assert.equal((await f.call('session.open')).body.result, 'accepted')
  const binding = f.bindings.get('dsh'), baseline = binding.requests.size
  f.events.push({ seq: 1, type: 'user/message', data: { text: '原始归档' } })
  const exportBody = f.envelope({ export_id: 'archive', limit: 1 })
  const page = (await f.call('session.export', exportBody)).body
  f.events.push({ seq: 2, type: 'user/message', data: { text: '稍后新增' } })
  assert.deepEqual((await f.call('session.export', exportBody)).body, page)
  for (let index = 0; index < 200; index++) {
    assert.equal((await f.call('session.state')).body.result, 'accepted')
    assert.equal((await f.call('observer.snapshot', f.envelope({ trace_revision: 0 }))).body.result, 'accepted')
  }
  assert.equal(binding.requests.size, baseline)
})

test('同编号并发投递只执行一次，异正文重放仍冲突', async () => {
  const f = fixture()
  await f.call('session.open')
  const gate = deferred()
  f.flushGate(gate.promise)
  const body = f.envelope({ task_id: 'task', occurrence_id: 'occurrence', text: '任务正文' })
  const first = f.call('task.deliver', body), second = f.call('task.deliver', body)
  for (let tick = 0; tick < 12; tick++) await Promise.resolve()
  assert.equal(f.followups.length, 1)
  gate.resolve()
  assert.equal((await first).body.result, 'accepted')
  assert.equal((await second).body.result, 'duplicate')
  assert.equal(f.followups[0].source.kind, 'schedule')
  assert.match(f.followups[0].content[0].text, /已到期.*read_wake_reference.*publish_voice_event/u)
  assert.doesNotMatch(f.followups[0].content[0].text, /VOICE SHADOW ACTIVATION|return_shadow_result/u)
  assert.equal((await f.call('task.deliver', { ...body, text: '不同正文' })).body.result, 'conflict')
  assert.equal(f.followups.length, 1)
})

test('同一会话并发打开不会创建两个官方执行实例', async () => {
  const f = fixture(), gate = deferred()
  f.createGate(gate.promise)
  const first = f.call('session.open')
  for (let tick = 0; tick < 16; tick++) await Promise.resolve()
  const other = await f.call('session.open')
  assert.equal(other.body.result, 'conflict')
  gate.resolve()
  assert.equal((await first).body.result, 'accepted')
  assert.equal(f.creates(), 1)
})

test('副作用已提交后持久化失败，并发与串行重试均不重复投递', async () => {
  const f = fixture()
  await f.call('session.open')
  const gate = deferred()
  f.flushGate(gate.promise)
  const body = f.envelope({ task_id: 'task', occurrence_id: 'occurrence', text: '只投递一次' })
  const first = f.call('task.deliver', body), second = f.call('task.deliver', body)
  for (let tick = 0; tick < 12; tick++) await Promise.resolve()
  assert.equal(f.followups.length, 1)
  gate.reject(new Error('持久化确认失败'))
  const responses = await Promise.all([first, second])
  assert.equal(responses[0].statusCode, 400)
  assert.deepEqual(responses[0].body, responses[1].body)
  assert.equal(f.followups.length, 1)
  assert.equal((await f.call('task.deliver', body)).statusCode, 400)
  assert.equal(f.followups.length, 1)
  f.flushGate(undefined)
  const retried = await f.call('task.deliver', body)
  assert.equal(retried.body.result, 'duplicate')
  assert.equal(retried.body.original.result, 'accepted')
  assert.equal(f.bindings.get('dsh').requests.get(body.request_id).flushPending, false)
  assert.equal(f.followups.length, 1)
})

test('退役开始即停止新工作准入，收尾失败后可重试完成', async () => {
  const f = fixture(), idle = deferred(), flush = deferred()
  await f.call('session.open')
  f.handle.agent.whenIdle = () => idle.promise
  f.flushGate(flush.promise)
  const body = f.envelope(), retiring = f.call('session.retire', body)
  for (let tick = 0; tick < 12; tick++) await Promise.resolve()
  assert.equal(f.bindings.get('dsh').state, 'retired')
  assert.equal((await f.call('wake', f.envelope({ context_revision: 0 }))).body.result, 'stale')
  assert.equal((await f.call('task.deliver', f.envelope({ task_id: 'task', occurrence_id: 'occurrence', text: '过期投递' }))).body.result, 'stale')
  assert.equal((await f.call('session.retire')).body.result, 'conflict')
  assert.equal(f.followups.length, 0)
  idle.resolve()
  flush.reject(new Error('退役落盘失败'))
  assert.equal((await retiring).statusCode, 400)
  assert.equal(f.bindings.size, 1)
  assert.equal(f.retired.size, 0)
  f.flushGate(undefined)
  assert.equal((await f.call('session.retire', body)).body.result, 'accepted')
  assert.equal(f.bindings.size, 0)
  assert.equal(f.retired.size, 1)
  assert.deepEqual(f.archived, ['dsh'], '退役确认包含原生归档，旧会话退出普通列表')
})

test('会话恢复后依据官方收件箱与历史身份去重，不重复投递或接受异正文', async () => {
  const f = fixture()
  await f.call('session.open')
  const body = f.envelope({ task_id: 'task', occurrence_id: 'occurrence', text: '已提交的任务' })
  assert.equal((await f.call('task.deliver', body)).body.result, 'accepted')
  const message = f.followups[0]
  for (const event of [
    { type: 'agent/inbox/spliced', data: { inserted: [message] } },
    { type: 'user/message', data: message },
  ]) {
    // 模拟插件重载丢失进程内回执，官方持久日志已恢复。
    f.bindings.get('dsh').requests.clear()
    f.events.splice(0, f.events.length, event)
    assert.equal((await f.call('task.deliver', body)).body.result, 'duplicate')
    assert.equal(f.followups.length, 1)
    f.bindings.get('dsh').requests.clear()
    assert.equal((await f.call('task.deliver', { ...body, text: '同编号的不同正文' })).body.result, 'conflict')
    assert.equal(f.followups.length, 1)
  }
})

test('任务身份投影只保存摘要，取消和历史整理不会抹掉已经提交的身份', () => {
  const empty = taskDeliveryProjection.init()
  const message = { id: 'occurrence', source: { kind: 'schedule' }, content: [{ type: 'text', text: '用户任务正文' }] }
  assert.equal(taskDeliveryProjection.apply(empty, { type: 'user/message', data: { ...message, source: { kind: 'user' } } }), empty)
  const stored = taskDeliveryProjection.apply(empty, { type: 'agent/inbox/spliced', data: { inserted: [message] } })
  assert.deepEqual(empty, {})
  assert.match(stored.occurrence, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(stored).includes('用户任务正文'))
  for (const event of [
    { type: 'agent/inbox/spliced', data: { inserted: [], removedCount: 1, outcome: 'canceled' } },
    { type: 'user/message', data: message },
    { type: 'compaction/end', data: {} },
  ]) assert.equal(taskDeliveryProjection.apply(stored, event), stored)
  assert.ok(taskDeliveryProjection.stateSchema.safeParse(JSON.parse(JSON.stringify(stored))).success)
})

test('退役只留下身份回执，保留官方历史并拒绝旧会话活动', async () => {
  const f = fixture()
  await f.call('session.open')
  const binding = f.bindings.get('dsh')
  f.events.push({ seq: 1, type: 'user/message', data: { text: '需要保留的官方历史' } })
  binding.records.push({ trace_revision: 1, type: 'test', data: '桥接缓存' })
  await f.call('session.export', f.envelope({ export_id: 'archive' }))
  const body = f.envelope()
  assert.equal((await f.call('session.retire', body)).body.result, 'accepted')
  assert.equal(f.bindings.size, 0)
  assert.equal(f.retired.size, 1)
  assert.equal(binding.requests.size, 0)
  assert.equal(binding.records.length, 0)
  assert.equal(binding.exportSnapshot, undefined)
  assert.equal(f.handle.agent.session.snapshotEvents().length, 1)
  assert.equal((await f.call('session.retire', body)).body.result, 'duplicate')
  assert.equal((await f.call('session.retire')).body.result, 'duplicate')
  assert.equal((await f.call('session.retire', { ...body, context_revision: 99 })).body.result, 'conflict')
  assert.equal((await f.call('session.state')).body.result, 'stale')
  assert.equal((await f.call('session.export', f.envelope({ export_id: 'archive' }))).body.result, 'stale')
})


test('取消先到或在上下文队列等待时到达，旧 wake 都不能复活任务', async () => {
  const f = fixture()
  assert.equal((await f.call('session.open')).body.result, 'accepted')
  const binding = f.bindings.get('dsh')
  const oldWake = f.envelope({ activation_id: 'cancelled-wake', context_revision: 0 })
  const gate = deferred()
  binding.contextOperation = gate.promise
  const waiting = f.call('wake', oldWake)
  for (let tick = 0; tick < 16; tick++) await Promise.resolve()
  assert.equal((await f.call('session.cancel', f.envelope({ control_generation: 1 }))).body.result, 'accepted')
  gate.resolve()
  assert.equal((await waiting).body.result, 'stale')
  assert.equal((await f.call('wake', { ...oldWake, request_id: randomUUID() })).body.result, 'stale')
  assert.equal((await f.call('context.snapshot', f.envelope({ context_revision: 1, frames: [] }))).body.result, 'stale')
  assert.equal(f.followups.length, 0)
  assert.equal(binding.activationId, undefined)
  assert.equal((await f.call('session.state')).body.control_generation, 1)
})


test('切换激活后同编号不复用旧回执',async()=>{
  const f=direct()
  const first=await f.run('id')
  f.binding.activationId='next'
  assert.notEqual((await f.run('id')).id,first.id)
  assert.equal(f.executed.length,2)
})
for(const stop of ['取消','退出','换代'])test('派发前'+stop+'阻止执行且不生成待答项',async()=>{
  const f=direct()
  const call=f.run('a')
  if(stop==='取消')f.controller.abort()
  if(stop==='退出')f.binding.state='retired'
  if(stop==='换代')f.binding.activationId='new'
  await assert.rejects(call,/已结束/)
  assert.deepEqual(f.executed,[])
  assert.equal(f.binding.pendingApprovals,undefined)
})

test('唤醒核对区分同一实例明确缺失、在途、受理和新实例结果未知', async () => {
  const f = fixture()
  const opened = (await f.call('session.open')).body
  const binding = f.bindings.get('dsh')
  const wake = f.envelope({ activation_id: randomUUID(), context_revision: 0, continuous: true })
  const lookup = async (scope = opened.wake_scope) => (await f.call('session.state', f.envelope({
    wake_request_id: wake.request_id, wake_scope: scope,
  }))).body.wake_status
  assert.ok(opened.wake_scope)
  assert.equal(await lookup('old-binding'), 'unknown')
  assert.equal(await lookup(), 'missing')
  const gate = deferred()
  binding.contextOperation = gate.promise
  const pending = f.call('wake', wake)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await lookup(), 'pending')
  gate.resolve()
  assert.equal((await pending).body.result, 'accepted')
  assert.equal(await lookup(), 'accepted')
  assert.equal((await f.call('wake', wake)).body.result, 'duplicate')
  assert.equal(f.followups.length, 1)
  delete binding.activationId
  assert.equal(await lookup(), 'accepted')
  assert.equal(f.followups.length, 1)
})

test('正式结算按持久身份核对，日记预览、工具及其他代次不构成交付', async () => {
  const f = fixture()
  await f.call('session.open')
  const probe = () => f.call('session.state', f.envelope({ settlement_ids: ['s1', 's2', 's3'] }))
  const source = { voice_context: { epoch: 1, voice_session_id: 'voice', frames: {
    '1:settled:s1': 'confirmed', '1:diary:s2': 'preview', '2:settled:s3': 'other',
  } } }
  f.events.push({ type: 'tool/result', data: { source } })
  assert.deepEqual((await probe()).body.written_settlements, [])
  f.events.push({ type: 'user/message', data: { source } })
  assert.deepEqual((await probe()).body.written_settlements, ['s1'])
  assert.equal(f.followups.length, 0)
})
