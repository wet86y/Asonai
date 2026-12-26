import assert from 'node:assert/strict'
import test from 'node:test'
import { registerSessionEvents, sendRuntimeActivity, stopRuntimeActivity } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/events.js'
import { installRootTools } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/tools.js'
import { stopRuntimeReminder } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/context.js'
import { clearActivationIfCurrent } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/messages.js'
import { createProgramTool } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/device-control/program-tools.js'
import { registerProgramAuthority } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/program-authority.js'

function fixture(t) {
  const listeners = new Map()
  const received = []
  const session = { id: 'dsh-root', snapshotEvents: () => [], requestContext: () => ({}) }
  const agent = { id: session.id, session }
  const controller = new AbortController()
  const binding = {
    voiceSessionId: 'voice-test', dshSessionId: session.id, epoch: 1, revision: 2,
    state: 'active', activationId: 'activation-a', handle: { agent },
    records: [], traceRevision: 0, agentState: 'running', committedSteps: 0,
    pendingTools: new Map(), pendingToolActivations: new Map(),
    actionSeq: 0, actionQueue: Promise.resolve(), assistantStreamRevision: 0,
    pendingThinkingDelta: '', queuedMessages: new Map(),
    callbacks: { signal: controller.signal, async send(path, payload) {
      received.push({ path, payload }); return { result: 'accepted' }
    } },
  }
  registerSessionEvents({ on(name, listener) { listeners.set(name, listener) }, get() {} }, new Map([[agent.id, binding]]))
  t.after(async () => { stopRuntimeActivity(binding); stopRuntimeReminder(binding, true); controller.abort(); await binding.actionQueue })
  let revision = 0
  const frame = (attemptId, value, owner = agent) => listeners.get('agent/assistant-stream')({ agent: owner, frame: { attemptId, revision: ++revision, ...value } })
  const start = (id = 'attempt-a') => frame(id, { type: 'start', turn: 1, step: 0 })
  const delta = (text, index = 0, id = 'attempt-a') => frame(id, { type: 'chunk', index: revision, time: Date.now(), chunk: { type: 'reasoning-delta', index, text } })
  const end = (id = 'attempt-a') => frame(id, { type: 'end', index: revision, outcome: { kind: 'abandoned' } })
  const event = (type, data, owner = session) => listeners.get('session/event')(owner, { type, data })
  const status = value => listeners.get('agent/status')({ agent, status: value })
  const callbacks = () => received.filter(value => value.path.endsWith('/shadow.activity')).map(value => value.payload)
  const claim = (source, owner = agent) => listeners.get('agent/inbox/claimed')?.({ agent: owner, message: { id: 'task-input', source: { kind: source } } })
  return { binding, received, frame, start, delta, end, event, status, callbacks, agent, controller, claim }
}

function blockActivity(f) {
  const send = f.binding.callbacks.send
  let release
  f.binding.callbacks.send = async (path, payload, signal) => {
    if (path.endsWith('/shadow.activity') && payload.activity?.stream !== 'approval') {
      await new Promise((resolve, reject) => {
        release = resolve
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    return send(path, payload, signal)
  }
  return { release: () => { f.binding.callbacks.send = send; release?.() } }
}

test('执行异常直接回传原始错误，不伪装为缺少结束工具或重复恢复执行', async t => {
  const f = fixture(t)
  f.event('turn/end', { turn: 1, reason: { kind: 'error', error: {
    message: "Cannot read properties of undefined (reading 'assets')", code: 'UNKNOWN',
  } } })
  await new Promise(resolve => setImmediate(resolve))
  const rows = f.received.filter(row => row.path.endsWith('/shadow.event'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].payload.event.code, 'agent_execution_error')
  assert.match(rows[0].payload.event.message, /reading 'assets'/)
  assert.equal(rows[0].payload.event.infrastructure, true)
  assert.equal(f.binding.activationId, undefined)
  assert.equal(Boolean(f.binding.protocolRecoveryPending), false)
})

test('正常结束却遗漏终态工具时仍只允许一次协议恢复', async t => {
  const f = fixture(t)
  f.event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(f.binding.protocolRecoveryAttempted, true)
  assert.equal(f.binding.protocolRecoveryPending, true)
  assert.equal(f.received.filter(row => row.path.endsWith('/shadow.event')).length, 0)
  f.binding.protocolRecoveryPending = false
  f.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  const rows = f.received.filter(row => row.path.endsWith('/shadow.event'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].payload.event.code, 'missing_terminal_tool')
  assert.match(rows[0].payload.event.message, /结束回合工具/)
})

test('长期根评估自然结束只确认本次运行，不生成恢复或语音提醒', async t => {
  const f = fixture(t)
  f.binding.continuous = true
  f.event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  const rows = f.received.filter(row => row.path.endsWith('/shadow.event'))
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].payload.event, { type: 'no_action' })
  assert.equal(f.binding.activationId, undefined)
  assert.equal(Boolean(f.binding.protocolRecoveryPending), false)
  assert.equal(f.received.filter(row => row.path.endsWith('/voice.publish')).length, 0)
})

test('定时任务沿用会话执行资格，真实推理步骤按顺序回传思考、工具及终态', async t => {
  const f = fixture(t)
  delete f.binding.activationId
  f.binding.terminalActivationId = 'old-activation'
  f.binding.reminderIntervalMs = 60_000
  f.binding.nextReminderMs = 60_000
  f.claim('unrelated')
  assert.equal(f.binding.activationId, undefined)
  f.binding.executionId = 'stable-root'
  f.claim('schedule')
  assert.equal(f.binding.activationId, undefined)
  f.event('step/start', {turn: 1, step: 1})
  const activation = f.binding.activationId
  assert.ok(activation && activation !== 'old-activation')
  f.claim('schedule')
  assert.equal(f.binding.activationId, activation)
  f.start(); f.delta('定时任务处理中'); f.end()
  f.event('tool/call', { callId: 'task-tool', name: 'read_file' })
  f.event('tool/result', { message: { source: { callId: 'task-tool' } } })
  await f.binding.actionQueue
  clearActivationIfCurrent(f.binding, activation)
  f.status('idle')
  await f.binding.actionQueue
  const rows = f.callbacks()
  assert.equal(rows[0].run_origin, 'host')
  assert.equal(rows[0].execution_id, 'stable-root')
  assert.equal(rows[0].action_seq, 1)
  assert.ok(rows.every(row => row.activation_id === activation))
  assert.deepEqual(rows.map(row => row.action_seq), [1, 2, 3, 4, 5, 6])
  assert.equal(rows.at(-1).state, 'idle')
})

test('定时起始活动挂起时正式工具、主语音提醒和本轮结束直接交付并携带原生归属', async t => {
  const f = fixture(t)
  delete f.binding.activationId
  f.binding.reminderIntervalMs = 60_000
  f.binding.nextReminderMs = 60_000
  const blocked = blockActivity(f)
  f.binding.executionId = 'stable-root'
  f.claim('schedule')
  assert.equal(f.binding.activationId, undefined)
  f.event('step/start', {turn: 1, step: 1})
  const activation = f.binding.activationId
  const tools = new Map()
  installRootTools({ tools: { register(tool) { tools.set(tool.name, tool) } } }, f.binding)
  let concluded = 0
  const exec = { agent: f.agent, callId: 'result-1', signal: f.controller.signal, concludeTurn() { concluded++ } }
  assert.equal((await tools.get('publish_voice_information').execute({
    text:'当前操作超出工作区权限，请开启「完全权限」后重试。',delivery:'user_notice',
  },exec)).result,'accepted')
  assert.equal(f.received.at(-1).payload.delivery,'user_notice')
  assert.equal(concluded,0)
  assert.equal(tools.has('publish_progress'), false)
  assert.equal((await tools.get('show_floating_display').execute({ content: '任务进度', duration_seconds: 10 }, exec)).result, 'accepted')
  assert.equal((await tools.get('return_shadow_result').execute({ text: '任务完成' }, exec)).result, 'accepted')
  assert.equal(concluded, 1)
  assert.equal(f.binding.activationId, undefined)
  assert.equal(f.received.length, 3)
  for (const {path,payload} of f.received){
    if(path.endsWith('/voice.publish')){
      assert.equal(payload.source_session_id,f.binding.dshSessionId)
      assert.equal(payload.voice_session_id,f.binding.voiceSessionId)
      assert.equal(payload.epoch,f.binding.epoch)
      assert.equal(payload.execution_id,'stable-root')
      assert.equal(payload.payload.root_cause,exec.callId)
    }else if(path.endsWith('/display.publish')){
      assert.equal(payload.activation_id,'stable-root')
      assert.equal(payload.run_origin,undefined)
    }else{
      assert.equal(payload.run_origin,'host')
      assert.equal(payload.execution_id,'stable-root')
      assert.equal(payload.activation_id,activation)
    }
  }
  blocked.release()
  await f.binding.actionQueue
  assert.equal(f.callbacks().filter(row => !row.activity).length, 1)
})

test('慢活动发送期间合并增量并限制积压，发送失败不重试也不影响后续通知', async t => {
  const f = fixture(t)
  const blocked = blockActivity(f)
  sendRuntimeActivity(f.binding, 'activation-a', { stream: 'tool', phase: 'started', item_id: 'blocked-first', tool_name: 'read_file' })
  for (let index = 0; index < 300; index++) {
    sendRuntimeActivity(f.binding, 'activation-a', { stream: 'tool', phase: 'started', item_id: `tool-${index}`, tool_name: 'read_file' })
  }
  blocked.release()
  await f.binding.actionQueue
  const tools = f.callbacks().filter(row => row.activity?.stream === 'tool')
  assert.equal(tools.length, 97)
  assert.equal(tools[0].activity.item_id, 'blocked-first')
  assert.equal(tools[1].activity.item_id, 'tool-204')
  assert.equal(tools.at(-1).activity.item_id, 'tool-299')
  const send = f.binding.callbacks.send
  let attempts = 0
  f.binding.callbacks.send = async () => { attempts++; throw new Error('发送失败') }
  sendRuntimeActivity(f.binding, 'activation-a', { stream: 'tool', phase: 'started', item_id: 'failed-once', tool_name: 'read_file' })
  await f.binding.actionQueue
  assert.equal(attempts, 1)
  f.binding.callbacks.send = send
  f.status('idle')
  await f.binding.actionQueue
  assert.equal(f.callbacks().at(-1).state, 'idle')
})

test('根代理思考保留空白并累加，新块与工具按同一动作序号发送', async t => {
  const f = fixture(t)
  f.start(); f.delta('正在'); f.delta(' 思考\n')
  f.frame('attempt-a', { type: 'chunk', chunk: { type: 'text-delta', index: 1, text: '助手正文不进入单槽' } })
  f.delta('新思考块', 2); f.end()
  f.event('assistant/message', { content: [{ type: 'text', text: '助手完整消息' }] })
  f.event('tool/call', { callId: 'tool-a', name: 'read_file', arguments: { path: '演示文件', api_key: 'private-test-key' } })
  f.event('tool/result', { message: { content: [{ toolCallId: 'tool-a', isError: true, content: ['可展开结果正文'] }] } })
  f.status('idle')
  await f.binding.actionQueue
  const rows = f.callbacks()
  assert.deepEqual(rows.map(value => value.action_seq), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(rows.filter(value => value.activity?.delta).map(value => value.activity.delta), ['正在 思考\n', '新思考块'])
  assert.equal(rows[4].activity.tool_status, 'running')
  assert.ok(rows[4].activity.text.includes('演示文件'))
  assert.equal(rows[5].activity.tool_status, 'failed')
  assert.ok(rows[5].activity.text.includes('演示文件'))
  assert.ok(rows[5].activity.text.includes('可展开结果正文'))
  assert.equal(rows[6].state, 'idle')
  assert.equal(JSON.stringify(rows).includes('private-test-key'), false)
  assert.equal(JSON.stringify(rows).includes('助手'), false)
})

test('根代理过滤跨分片前置签名块、清理换行并继续脱敏正文', async t => {
  const f = fixture(t)
  f.start()
  f.delta('<sig')
  f.delta('nature>内部签名内容</sign')
  f.delta('ature>\r')
  f.delta('\n\n正文 password=private-test-key')
  f.end()
  await f.binding.actionQueue
  const deltas = f.callbacks().filter(value => value.activity?.delta).map(value => value.activity.delta)
  assert.deepEqual(deltas, ['正文 password=[REDACTED]'])
  assert.equal(JSON.stringify(f.callbacks()).includes('内部签名内容'), false)
  assert.equal(JSON.stringify(f.callbacks()).includes('private-test-key'), false)
})

test('根代理保留普通前缀和正文中间标记，未闭合前置签名不会泄漏', async t => {
  const f = fixture(t)
  f.start()
  f.delta('普通文本 <signature>正文标记</signature> 保留')
  f.end()
  f.start('attempt-b')
  f.delta('<signature>未闭合的内部内容')
  f.end('attempt-b')
  await f.binding.actionQueue
  const deltas = f.callbacks().filter(value => value.activity?.delta).map(value => value.activity.delta)
  assert.deepEqual(deltas, ['普通文本 <signature>正文标记</signature> 保留'])
  assert.equal(JSON.stringify(f.callbacks()).includes('未闭合的内部内容'), false)
})

test('取消清理旧过滤状态，后续激活从新的普通正文开始', async t => {
  const f = fixture(t)
  f.start()
  f.delta('<sig')
  f.binding.waitingForTool=true
  stopRuntimeActivity(f.binding)
  assert.equal(f.binding.waitingForTool,false)
  f.binding.activationId = 'activation-b'
  f.start('attempt-b')
  f.delta('新激活正文', 0, 'attempt-b')
  f.end('attempt-b')
  await f.binding.actionQueue
  const rows = f.callbacks().filter(value => value.activity?.delta)
  assert.deepEqual(rows.map(value => value.activity.delta), ['新激活正文'])
  assert.ok(rows.every(value => value.activation_id === 'activation-b'))
})

test('旧修订帧和旧尝试结束不能刷新或替换新思考块', async t => {
  const f = fixture(t)
  f.start(); f.delta('旧思考')
  f.start('attempt-b'); f.delta('新', 0, 'attempt-b')
  f.end('attempt-a')
  assert.equal(f.binding.pendingThinkingDelta, '新')
  f.delta('迟到旧思考', 0, 'attempt-a')
  f.frame('attempt-b', { type: 'chunk', revision: 2, chunk: { type: 'reasoning-delta', index: 0, text: '乱序' } })
  f.delta('思考', 0, 'attempt-b'); f.end('attempt-b')
  await f.binding.actionQueue
  assert.deepEqual(f.callbacks().filter(value => value.activity?.delta).map(value => value.activity.delta), ['旧思考', '新思考'])
})

test('激活替换丢弃旧缓冲与排队回调，旧工具结果不能进入新激活', async t => {
  const f = fixture(t)
  const blocked = blockActivity(f)
  f.start(); f.delta('尚未发送的旧思考')
  f.event('tool/call', { callId: 'old-tool', name: 'old_name' })
  stopRuntimeActivity(f.binding)
  blocked.release()
  f.binding.activationId = 'activation-b'; f.binding.actionSeq = 0
  f.delta('旧尝试在新激活内迟到')
  f.event('tool/result', { message: { source: { callId: 'old-tool' } } })
  f.start('attempt-b'); f.delta('当前思考', 0, 'attempt-b'); f.end('attempt-b')
  await f.binding.actionQueue
  assert.deepEqual(f.callbacks().map(value => value.activation_id), ['activation-b', 'activation-b'])
  assert.deepEqual(f.callbacks().map(value => value.action_seq), [1, 2])
  assert.equal(f.callbacks()[0].activity.delta, '当前思考')
})

test('相同标识的其他代理或会话对象没有实时投影权限', async t => {
  const f = fixture(t)
  f.frame('forged', { type: 'start' }, { ...f.agent })
  f.frame('forged', { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '错误代理' } }, { ...f.agent })
  f.event('tool/call', { callId: 'forged', name: 'forged' }, { ...f.agent.session })
  await f.binding.actionQueue
  assert.equal(f.callbacks().length, 0)
})

test('终态工具结果仍绑定原激活，空闲回调排在结果之后', async t => {
  const f = fixture(t)
  f.event('tool/call', { callId: 'terminal', name: 'return_shadow_result' })
  assert.equal(clearActivationIfCurrent(f.binding, 'activation-a'), true)
  f.event('tool/result', { message: { source: { callId: 'terminal' } } })
  f.status('idle')
  await f.binding.actionQueue
  assert.deepEqual(f.callbacks().map(value => value.action_seq), [1, 2, 3])
  assert.equal(f.callbacks()[1].activity.tool_status, 'completed')
  assert.equal(f.callbacks()[2].state, 'idle')
  assert.ok(f.callbacks().every(value => value.activation_id === 'activation-a'))
})

test('长思考分片保留 Unicode（统一字符编码）且自动刷新缓冲', async t => {
  const f = fixture(t)
  const text = '思考🙂'.repeat(2000)
  f.start(); f.delta(text); f.end()
  await f.binding.actionQueue
  const pieces = f.callbacks().filter(value => value.activity?.delta).map(value => value.activity.delta)
  assert.equal(pieces.join(''), text)
  assert.ok(pieces.every(value => Array.from(value).length <= 1800))
  f.start('attempt-b'); f.delta('短思考', 0, 'attempt-b')
  await new Promise(resolve => setTimeout(resolve, 100))
  await f.binding.actionQueue
  assert.equal(f.callbacks().at(-1).activity.delta, '短思考')
  assert.equal(f.binding.thinkingTimer, undefined)
})

test('释放绑定后停止定时器，排队工作与后续事件不再发送', async t => {
  const f = fixture(t)
  const blocked = blockActivity(f)
  f.start(); f.delta('待清理')
  assert.ok(f.binding.thinkingTimer)
  f.event('tool/call', { callId: 'queued', name: 'queued_tool' })
  f.delta('已清理尝试')
  stopRuntimeActivity(f.binding); f.binding.state = 'retired'; f.controller.abort()
  blocked.release(); await f.binding.actionQueue
  f.start(); f.delta('卸载后'); f.event('tool/call', { callId: 'late', name: 'late' }); f.status('idle')
  await f.binding.actionQueue
  assert.equal(f.received.length, 0)
  assert.equal(f.binding.thinkingTimer, undefined)
  assert.equal(f.binding.pendingThinkingDelta, '')
})

test('根工具沿用会话执行身份，评估交错不借用新终态，明确撤销仍隔离', async t => {
  const {rootExecutionId} = await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/execution-identity.js')
  const f = fixture(t), binding = f.binding
  assert.equal(rootExecutionId({voiceSessionId:'voice-http',dshSessionId:'dsh-http',epoch:1}), '3266e78bc1a24c4739f755f82ebc7b6b')
  binding.controlGeneration = 0
  Object.defineProperty(binding, 'executionId', { get: () => rootExecutionId(binding) })
  const execution = binding.executionId
  const tools = new Map()
  installRootTools({tools:{register(tool){tools.set(tool.name,tool)}}},binding)
  const exec = {agent:f.agent,callId:'old-step',signal:f.controller.signal,concludeTurn(){assert.fail('旧终态不能结束新评估')}}
  f.event('step/start',{turn:1,step:1})
  let reset = 0, released = 0
  binding.resetComputerProgram = () => { reset++ }
  binding.releaseHeldInputs = async () => { released++ }
  assert.ok(clearActivationIfCurrent(binding, 'activation-a'))
  assert.equal(reset,0)
  assert.equal(released,1)
  f.agent.model = { current: () => ({provider:'fixture'}) }
  const query = () => tools.get('recall_observation').execute({material:'diary',at:'',start:'',end:'',offset:0,limit:8},exec)
  await query()
  assert.equal(f.received.at(-1).payload.activation_id,execution)
  binding.activationId = 'next-evaluation'
  await query()
  assert.equal(f.received.at(-1).payload.activation_id,execution)
  assert.equal((await tools.get('finish_shadow_no_action').execute({},exec)).result,'duplicate')
  assert.equal(binding.activationId,'next-evaluation')
  assert.equal(f.received.some(x=>x.path.endsWith('/shadow.event')),false)
  binding.controlGeneration++
  assert.notEqual(binding.executionId, execution)
  await assert.rejects(query, /rejected/)
})

test('独立消息只在真实宿主步骤开始后登记评估，纯认领不分配执行资格', async t => {
  const f = fixture(t)
  f.binding.executionId='stable-execution'
  delete f.binding.activationId
  f.claim('schedule')
  assert.equal(f.binding.activationId, undefined)
  f.event('step/start',{turn:1,step:1})
  const first=f.binding.activationId
  assert.ok(first)
  assert.equal(f.callbacks()[0].run_origin,'host')
  assert.equal(f.callbacks()[0].execution_id,'stable-execution')
  f.event('step/start',{turn:1,step:2})
  assert.equal(f.binding.activationId,first)
  f.binding.nativeJobs = new Map([['pending',()=>{}]])
  f.event('turn/end',{turn:1,reason:{kind:'completed'}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.binding.activationId,undefined)
  assert.equal(f.binding.nativeJobs.size,1)
  assert.equal(f.binding.executionId,'stable-execution')
})

test('自然终态确认在途时开始独立工作，迟到回执不能清除后继评估', async t => {
  const f=fixture(t)
  const ack=Promise.withResolvers()
  const send=f.binding.callbacks.send
  f.binding.executionId='same-session'
  f.binding.continuous=true
  f.binding.callbacks.send=async (path,payload,...args) => path.endsWith('/shadow.event') ? ack.promise : send(path,payload,...args)
  f.event('step/start',{turn:1,step:1})
  f.event('turn/end',{turn:1,reason:{kind:'completed'}})
  f.event('step/start',{turn:2,step:1})
  const next=f.binding.activationId
  assert.ok(next && next!=='activation-a')
  assert.equal(f.callbacks().at(-1).previous_evaluation,'activation-a')
  ack.resolve({result:'accepted'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.binding.activationId,next)
  assert.equal(f.binding.executionId,'same-session')
})

test('只为等待受管作业收尾时保留持续输入，恢复后的正常结束才释放一次', async t => {
  const f=fixture(t)
  let releases=0
  Object.assign(f.binding,{continuous:true,executionId:'same-session',releaseHeldInputs:async()=>{releases++}})
  f.event('step/start',{turn:1,step:1})
  f.binding.waitingForTool=true
  f.event('turn/end',{turn:1,reason:{kind:'completed'}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(releases,0)
  assert.equal(f.binding.activationId,undefined)
  f.event('step/start',{turn:2,step:1})
  f.binding.waitingForTool=true
  f.event('step/start',{turn:2,step:2})
  f.event('turn/end',{turn:2,reason:{kind:'completed'}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(releases,1)
})

test('自然评估结束即释放原设备持续输入，下一评估不等待终态网络回执', async t => {
  const f = fixture(t)
  const binding = f.binding
  Object.assign(binding, { continuous: true, executionId: 'same-session', reminderIntervalMs: 60_000,
    nextReminderMs: 60_000, resolveExecutionDevice: () => ({deviceId: 'remote', connectionGeneration: 1, executorGeneration: 1}) })
  const ack = Promise.withResolvers()
  const release = Promise.withResolvers()
  const send = binding.callbacks.send
  binding.callbacks.send = async (path, payload, signal) => {
    if (path.endsWith('/shadow.event')) await ack.promise
    return send(path, payload, signal)
  }
  const calls = [], releases = []
  const tool = createProgramTool(binding, async (path, payload) => {
    if (path.endsWith('device.program.release')) {
      releases.push(payload)
      calls.push('松开持续输入')
      await release.promise
      return {result: 'released'}
    }
    calls.push(payload.arguments.method)
    return {release_ticket: 'original', task: {request_id: payload.request_id, device_id: 'remote', status: 'succeeded', result: {
      generation: 'native', value: payload.arguments.method === 'getApp' ? {appHandle:'app', name:'程序', running: true} : {dispatched: true},
    }}}
  })
  const run = (method, params) => {
    const exec = {token: Symbol(), agent: {id: 'dsh-root'}, signal: f.controller.signal}
    registerProgramAuthority(exec, () => true)
    return tool.execute({method, params}, exec)
  }
  try {
    f.event('step/start', {turn: 1, step: 1})
    await run('getApp', {selector: '程序'})
    await run('sendKeyEvent', {appHandle: 'app', windowId: 'window', key: 'Shift', direction: 'down'})
    f.event('turn/end', {turn: 1, reason: {kind: 'completed'}})
    f.status('idle')
    f.event('step/start', {turn: 2, step: 1})
    assert.notEqual(binding.activationId, 'activation-a')
    const next = run('pressKey', {appHandle: 'app', windowId: 'window', key: 'b'})
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, ['getApp', 'sendKeyEvent', '松开持续输入'])
    assert.equal(releases[0].held_only, true)
    release.resolve()
    await next
    assert.deepEqual(calls, ['getApp', 'sendKeyEvent', '松开持续输入', 'pressKey'])
    ack.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(releases.length, 1)
    assert.notEqual(binding.activationId, 'activation-a')
  } finally {
    release.resolve()
    ack.resolve()
  }
})
