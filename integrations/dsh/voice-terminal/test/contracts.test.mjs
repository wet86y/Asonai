import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.VOICE_DSH_CALLBACK_ORIGIN = 'http://127.0.0.1:18765'
process.env.VOICE_DSH_BRIDGE_TOKEN = 'isolated-test-token'
const root = new URL('../../../../.local/build/dsh/bundles/voice-terminal-test/lib/', import.meta.url)
const { CallbackScope } = await import(new URL('shared/callback.js', root))
const { installRootTools } = await import(new URL('bridge/tools.js', root))

test('工具输入范围、调用者身份与取消信号保留同一契约', async () => {
  const tools = new Map()
  const agent = { id: 'root' }
  const binding = { handle: { agent }, state: 'active', activationId: 'activation', dshSessionId: 'dsh', voiceSessionId: 'voice', epoch: 1, revision: 0 }
  installRootTools({ tools: { register(tool) { tools.set(tool.name, tool) } } }, binding)
  assert.match(tools.get('publish_voice_information').description, /事实、不确定性和实际阻塞/u)
  assert.match(tools.get('publish_voice_information').description, /措辞由语音主模型决定/u)
  assert.match(tools.get('propose_action').description, /尚未交办的一次动作.*提交成功不代表同意/u)
  assert.doesNotMatch(tools.get('propose_action').description,/抢占焦点|整机交接/u)
  assert.deepEqual([...tools.keys()], ['record_observation_point', 'recall_observation', 'read_transcripts', 'read_interaction_originals', 'get_latest_context', 'publish_voice_information', 'show_floating_display', 'clear_floating_display', 'request_early_silence', 'propose_action', 'user_clarification', 'return_shadow_result', 'finish_shadow_no_action'])
  const originalFetch = globalThis.fetch
  let calls = 0
  const controller = new AbortController()
  const exec = { agent, callId: 'call', signal: controller.signal, concludeTurn() {} }
  globalThis.fetch = async (_url, options) => {
    calls++
    assert.equal(options.signal, controller.signal)
    return { ok: true, status: 200, json: async () => ({ result: 'accepted' }) }
  }
  try {
    for (const [name, args] of [
      ['get_latest_context', { since_revision: -1 }],
      ['publish_voice_information', { text: ' ' }],
      ['publish_voice_information', { text: 'x'.repeat(2001) }],
      ['propose_action', { question: ' ' }], ['propose_action', { question: '问题', permission: true }],
      ['user_clarification', { action: 'ask', question: '问题', options: Array(9).fill('选项') }],
      ['user_clarification', { action: 'ask', question: '问题', options: ['x'.repeat(201)] }],
      ['user_clarification', { action: 'ask', question: 'x'.repeat(1001) }],
      ['user_clarification', { action: 'ask' }],
      ['user_clarification', { action: 'close', question: '不可误投' }],
      ['user_clarification', { action: 'answer', answer: '模拟答案' }],
      ['return_shadow_result', { text: 'x'.repeat(8001) }], ['finish_shadow_no_action', { reason: 'x'.repeat(501) }],
      ['request_early_silence', { unexpected: true }],
    ]) await assert.rejects(tools.get(name).execute(args, exec), undefined, `${name} 保留原有业务限制`)
    assert.equal(calls, 0, '非法参数不能发出回调')
    assert.equal(tools.has('publish_progress'), false, '模型无需手动发布清单进度')
    await assert.rejects(tools.get('publish_voice_information').execute({ text: '合法文本' }, { ...exec, agent: { id: 'child' } }), /active bound root Agent/u)
    assert.match(tools.get('request_early_silence').description, /持续转写.*专用唤醒词/u)
    assert.doesNotMatch(tools.get('request_early_silence').description, /KWS/u)
    await tools.get('request_early_silence').execute({}, exec)
    assert.equal(calls, 1)
    await assert.rejects(tools.get('propose_action').execute({question: '检查日志吗？'},
      {...exec, agent: {id: 'child'}}), /active bound root Agent/u)
    globalThis.fetch = async (url, options) => {
      assert.ok(String(url).endsWith('/api/internal/dsh-bridge/proposal.create'))
      const body = JSON.parse(options.body)
      assert.equal(body.question, '检查日志吗？')
      assert.equal(body.activation_id, 'activation')
      return {ok: true, json: async () => ({result: 'accepted', proposal_id: 'one'})}
    }
    assert.equal((await tools.get('propose_action').execute({question: '检查日志吗？'}, exec)).proposal_id, 'one')
    const pointer_intent='a'.repeat(32)
    globalThis.fetch=async (_url,options)=>{
      assert.equal(JSON.parse(options.body).pointer_intent,pointer_intent)
      return {ok:true,json:async()=>({result:'accepted',proposal_id:'mouse'})}
    }
    assert.equal((await tools.get('propose_action').execute({question:'使用真实鼠标拖动滑块吗？',pointer_intent},
      {...exec,callId:'gesture'})).proposal_id,'mouse')
  } finally { globalThis.fetch = originalFetch }
})

test('用户澄清按原调用可靠投递，追问与关闭不占终态，旧步骤不得维护新执行范围', async () => {
  const tools = new Map(), sent = []
  const agent = { id: 'root' }
  const binding = { handle: { agent }, state: 'active', activationId: 'eval', executionId: 'work',
    dshSessionId: 'dsh', voiceSessionId: 'voice', epoch: 1, stepOwner: { execution: 'work', evaluation: 'eval', sequence: 10 },
    callbacks: { send: async (path, payload) => { sent.push({ path, payload }); return { result: 'accepted' } } } }
  installRootTools({ tools: { register(tool) { tools.set(tool.name, tool) } } }, binding)
  const tool = tools.get('user_clarification')
  const exec = { agent, callId: 'first', signal: new AbortController().signal, concludeTurn: () => assert.fail('不得结束评估') }
  const args = { action: 'ask', question: ' 需要哪天？ ', options: [' 明天 ', '后天'] }
  assert.equal((await tool.execute(args, exec)).result, 'accepted')
  await tool.execute(args, exec)
  assert.deepEqual(sent[0], sent[1])
  assert.ok(sent[0].path.endsWith('/voice.publish'))
  assert.equal(sent[0].payload.delivery, 'user_notice')
  assert.equal(sent[0].payload.text, '需要哪天？')
  assert.deepEqual(sent[0].payload.payload, { root_cause: 'first', kind: 'clarification', options: ['明天', '后天'] })
  assert.deepEqual(sent[0].payload.clarification, { action: 'ask', step: 10, order: 0 })
  await tool.execute({action:'ask',question:'哪座城市？'}, {...exec,callId:'second'})
  assert.equal(sent[2].payload.clarification.order, 1)
  assert.deepEqual(sent[2].payload.payload.options, [])
  binding.stepOwner = {...binding.stepOwner, sequence: 11}
  await tool.execute({action:'close'}, exec)
  assert.deepEqual(sent[3].payload.clarification, { action: 'close', step: 11, order: 0 })
  assert.equal(sent[3].payload.text, undefined)
  assert.equal(sent[3].payload.execution_id, 'work')
  assert.notEqual(sent[3].payload.event_id, sent[0].payload.event_id)
  assert.equal(binding.activationId, 'eval')
  binding.executionId = 'replacement'
  await assert.rejects(tool.execute({action:'close'}, exec), /active bound root Agent/u)
  assert.equal(sent.length, 4)
})

test('CallbackScope（回调生命周期）释放会取消并等待未完成网络请求', async () => {
  const originalFetch = globalThis.fetch
  let cancelled = false
  globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => { cancelled = true; reject(options.signal.reason) }, { once: true })
  })
  try {
    const scope = new CallbackScope()
    const pending = scope.send('/callback', { event: 'test' })
    const rejected = assert.rejects(pending)
    await scope.dispose()
    await rejected
    assert.equal(cancelled, true)
    assert.equal(scope.signal.aborted, true)
  } finally { globalThis.fetch = originalFetch }
})

test('CallbackScope 取消展示请求后不等待其发送器收尾，正式业务仍独立受管', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch
  let release, observedSignal
  globalThis.fetch = (_url, options) => {
    observedSignal = options.signal
    return new Promise(resolve => { release = () => resolve({ ok: true, json: async () => ({ result: 'accepted' }) }) })
  }
  try {
    const scope = new CallbackScope()
    const observation = scope.send('/activity', {}, undefined, true)
    await scope.dispose()
    assert.equal(observedSignal.aborted, true)
    release()
    assert.equal((await observation).result, 'accepted')
  } finally { release?.(); globalThis.fetch = originalFetch }
})

test('二进制响应收到响应头后仍受回调生命周期管理', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch
  let started
  const began = new Promise(resolve => { started = resolve })
  let raw
  globalThis.fetch = async (_url, options) => {
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(Uint8Array.of(42))
      options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true })
    } })
    raw = new Response(stream, { headers: { 'content-type': 'application/octet-stream' } })
    return raw
  }
  try {
    const scope = new CallbackScope()
    const pending = scope.receiveAttachment('/attachment', {}, async body => {
      assert.deepEqual(await body.readBytes(1), Uint8Array.of(42))
      started()
      await body.readBytes(1)
    })
    const rejected = assert.rejects(pending, { name: 'AbortError' })
    await began
    await scope.dispose()
    await rejected
    assert.equal(raw.body.locked, false)
  } finally { globalThis.fetch = originalFetch }
})

test('TaskService（任务服务）关闭时取消后台投递，并保留任务以供重启重试', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'voice-dsh-cancel-'))
  process.env.VOICE_DSH_TASKS_PATH = join(temporary, 'tasks.json')
  const { TaskService } = await import(new URL('wake-tasks/task-service.js', root))
  const originalFetch = globalThis.fetch
  const originalWarn = console.warn
  let service
  let cancelled = false
  let started
  const began = new Promise(resolve => { started = resolve })
  globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
    started()
    options.signal.addEventListener('abort', () => { cancelled = true; reject(options.signal.reason) }, { once: true })
  })
  console.warn = () => {}
  try {
    service = new TaskService()
    const task = await service.create({ title: '取消测试', text: '保留', after_seconds: 1 })
    await began
    await service.close()
    assert.equal(cancelled, true)
    const row = service.list().find(value => value.task_id === task.task_id)
    assert.equal(row.status, 'pending')
    assert.equal(row.occurrence, 1)
  } finally {
    await service?.close()
    globalThis.fetch = originalFetch
    console.warn = originalWarn
    await rm(temporary, { recursive: true, force: true })
  }
})


test('已处置回调作用域仍可按原票号清理，但普通动作继续受取消约束', async()=>{
  const previous=globalThis.fetch
  const seen=[]
  globalThis.fetch=async(url,options)=>{
    seen.push({url:String(url),signal:options.signal,body:JSON.parse(options.body)})
    if(options.signal.aborted)throw options.signal.reason
    return {ok:true,json:async()=>({result:'released'})}
  }
  try{
    const scope=new CallbackScope()
    await scope.dispose()
    await assert.rejects(scope.send('/api/internal/dsh-bridge/device.action',{}))
    assert.equal((await scope.send('/api/internal/dsh-bridge/device.program.release',{release_ticket:'original'})).result,'released')
    assert.equal(seen.at(-1).signal.aborted,false)
    assert.equal(seen.at(-1).body.release_ticket,'original')
    await assert.rejects(scope.send('/api/internal/dsh-bridge/observation.asset',{lease_id:'original'}))
    assert.equal((await scope.send('/api/internal/dsh-bridge/observation.release',{lease_id:'original'})).result,'released')
    assert.equal(seen.at(-1).signal.aborted,false)
    assert.equal(seen.at(-1).body.lease_id,'original')
  }finally{globalThis.fetch=previous}
})


test('定时激活的专用程序释放不注入运行来源，普通回调继续携带来源',async()=>{
  const {bindingCallback}=await import(new URL('bridge/callbacks.js',root))
  const payload={activation_id:'scheduled',release_ticket:'ticket'}
  const binding={activationId:'scheduled',activationOrigin:'schedule',callbacks:{send:async(_path,body)=>body}}
  assert.ok(!('run_origin' in await bindingCallback(binding,'/api/internal/dsh-bridge/device.program.release',payload)))
  assert.equal((await bindingCallback(binding,'/api/internal/dsh-bridge/device.action',payload)).run_origin,'schedule')
})
