import { fixtureSession } from './session-fixture.mjs'
/** Research invariants（研究不变量）：验证原子提交、重启、隔离路由和官方流协议。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const build = new URL('../../../../.local/build/dsh/bundles/asonai-test/lib/', import.meta.url)
const { ResearchStore } = await import(new URL('presearch/store.js', build))
const { missingResearchSources, researchSubmission } = await import(new URL('presearch/result.js', build))
const { researchResultContract } = await import(new URL('subagents/result-contracts.js', build))
const { ResearchAdapter, INPUT_MARKER, SEARCH_LIMIT_MS } = await import(new URL('presearch/adapter.js', build))
const { VoiceSessionContexts } = await import(new URL('shared/voice-session-context.js', build))
const { bindChildCompaction, roleBudget } = await import(new URL('shared/compaction.js', build))
const { ResearchFiles } = await import(new URL('presearch/files.js', build))
const { PresearchService, researchBudget } = await import(new URL('presearch/service.js', build))
const { apply: applyPresearch } = await import(new URL('presearch/plugin.js', build))
const { publishResearchAgent, researchAgentOptions } = await import(new URL('presearch/agent-view.js', build))
const { cardCompactionRange } = await import(new URL('presearch/card-context.js', build))
const { contextFrameHashes, freshContextFrames, voiceContextFramesOf } = await import(new URL('shared/voice-context-frames.js', build))
const { voiceContextProjection } = await import(new URL('bridge/image-history.js', build))
const hostRequire = createRequire(new URL('../../../../.local/build/dsh/alpha1/source/apps/cli/package.json', import.meta.url))
const { SessionId } = hostRequire('@deepseek-ai/dsh-session')
const { createMessage, createToolResultMessage } = hostRequire('@deepseek-ai/dsh-llm')
const { voiceBoundaryProjection } = await import(new URL('bridge/session-lifecycle.js', build))

test('研究空交互面重置被动保存通知与边界，冷投影重试不重复入箱', async () => {
  const session = fixtureSession(SessionId('empty-research-reset'))
  const service = Object.create(PresearchService.prototype)
  service.ctx = { sessions: { flush: async () => true }, sessionProjections: {
    snapshot: () => ({ values: { voiceSessionBoundary: session.snapshotEvents().reduce(
      (state, event) => voiceBoundaryProjection.apply(state, event), null) } }),
  } }
  const agent = { id: session.id, session, runMaintenance: async work => work(),
    inject: input => session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [input] }) }
  const context = { voiceSessionId: 'new-voice', epoch: 2 }
  await service.clearWorker({ agent }, '研究重置通知', -1, context)
  assert.equal(session.surface.nodes.length, 0)
  assert.equal(session.snapshotEvents().reduce((state, event) => voiceBoundaryProjection.apply(state, event), null).epoch, 2)
  assert.equal(session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced').length, 1)
  await service.clearWorker({ agent }, '研究重置通知', -1, context)
  assert.equal(session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced').length, 1)
})

test('根会话事实去重保留拒绝重投、压缩恢复、修订及新代次', () => {
  const session = fixtureSession(SessionId('root-cache'))
  const scope = { voiceSessionId: 'voice', epoch: 1 }
  const frames = [{ revision: 0, kind: 'session_environment', content: { date: '2026-12-05' } },
    { revision: 1, kind: 'user_input', content: { transcript: '唯一用户事实'.repeat(2000) } }]
  const ctx = { voiceProjections: { context: { stateOf: () => session.snapshotEvents().reduce(
    (state, event) => voiceContextProjection.apply(state, event), voiceContextProjection.init()) } } }
  const select = (owner = scope, values = frames) => {
    const seen = voiceContextFramesOf(ctx, session, owner)
    return freshContextFrames(owner.epoch, values, key => seen[key])
  }
  const append = values => session.append('user/message', { id: `input-${session.seq}`, role: 'user',
    source: { kind: 'plugin:asonai-presearch', voice_context: { epoch: scope.epoch,
      voice_session_id: scope.voiceSessionId, frames: contextFrameHashes(scope.epoch, values) } },
    content: values.map(frame => ({ type: 'text', text: JSON.stringify(frame) })) }, { surfaceOp: 'append' })
  const prepared = select()
  assert.deepEqual(prepared, frames)
  assert.deepEqual(select(), frames, '未提交选择不能提前推进投影')
  const original = append(prepared).seq
  for (let i = 0; i < 70; i++) assert.deepEqual(select(), [], '重复完整快照不能膨胀历史')
  session.append('user/message', { id: 'summary', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '摘要保留唯一用户事实' }] },
    { surfaceOp: { op: 'replace', startSeq: original, endSeq: original }, sourceEventSeqs: [original] })
  assert.doesNotMatch(JSON.stringify(session.deriveMessages()), /唯一用户事实唯一用户事实/u)
  assert.deepEqual(select(), [], '从完整日志冷恢复身份，不能因模型表面已压缩而重灌')
  const changed = [{ ...frames[0], content: { date: '2026-12-06' } }, frames[1],
    { revision: 2, kind: 'asr_refinement', content: { refined_text: '保留精修修订' } }]
  assert.deepEqual(select(scope, changed), [changed[0], changed[2]])
  append(select(scope, changed))
  assert.deepEqual(select(scope, changed), [])
  assert.deepEqual(select({ ...scope, epoch: 2 }, changed), changed)
  assert.deepEqual(select({ ...scope, voiceSessionId: 'another' }, changed), changed)
  assert.throws(() => select(scope, [frames[0], { ...frames[1], content: { transcript: '改写旧修订' } }]), /摘要冲突/u)
})
const discoveryProjections = { snapshot(session) { return { values: session.nativeViews } } }
function discoveryAgent(id, parentSession, depth = 0) {
  const values = { subagent: null, subagentCatalog: [] }, events = []
  return { id, options: { subagentDepth: depth }, projections: { values }, session: {
    header: { id, parentSession, delegationDepth: depth, createdAt: 1 }, nativeViews: values,
    append(type, data) {
      events.push({ type, data })
      if (type === 'subagent/descriptor') values.subagent = data
      if (type === 'subagent/catalog') values.subagentCatalog.push({ id: data.childId })
    }, snapshotEvents() { return events },
  } }
}

test('现行调研会话直接归属根，恢复不重复挂靠或创建监控层', () => {
  const root = discoveryAgent('root'), card = discoveryAgent('card', 'root', 1)
  for (let i = 0; i < 2; i++) publishResearchAgent(discoveryProjections, root, card, '调研卡片 · 定义')
  assert.deepEqual(root.projections.values.subagentCatalog.map(entry => entry.id), ['card'])
  assert.equal(card.session.snapshotEvents().filter(event => event.type === 'subagent/descriptor').length, 1)
  assert.equal(researchAgentOptions(root, { model: 'worker' }).subagentDepth, 1)
})

test('历史研究树仍按原父级恢复，不重复登记或改挂异父会话', () => {
  const root = discoveryAgent('root'), monitor = discoveryAgent('monitor', 'root', 1), card = discoveryAgent('card', 'monitor', 2)
  for (let i = 0; i < 2; i++) {
    publishResearchAgent(discoveryProjections, root, monitor, '预调研监控')
    publishResearchAgent(discoveryProjections, monitor, card, '调研卡片 · 定义')
  }
  assert.deepEqual(root.projections.values.subagentCatalog.map(entry => entry.id), ['monitor'])
  assert.deepEqual(monitor.projections.values.subagentCatalog.map(entry => entry.id), ['card'])
  assert.equal(card.projections.values.subagent.mode, 'one-shot', '原生页面只读，冷恢复仍由研究模块负责')
  assert.equal(card.session.snapshotEvents().filter(event => event.type === 'subagent/descriptor').length, 1)
  assert.throws(() => publishResearchAgent(discoveryProjections, root, card, '错误挂靠'), /父会话/u)
  assert.equal(researchAgentOptions(root, { model: 'monitor' }).subagentDepth, 1)
  assert.deepEqual(researchAgentOptions(monitor, { model: 'worker', maxTokens: 8192 }), { model: 'worker', maxTokens: 8192, subagentDepth: 2 })
  assert.equal(researchAgentOptions({ ...monitor, options: { subagentDepth: 0 } }, {}).subagentDepth, 2, '恢复不能把父会话已持久化的深度降为根')
})
const job = (extra = {}) => ({ id: 'job', workspace: 'w', root: 'r', epoch: 1, title: '测试', query: '问题', files: [],
  kind: 'temporary', deep: false, status: 'queued', session: '', card: '', error: '', ...extra })
test('研究等待沿原任务自动交付，工具与内部转发均只取一次当前状态', async () => {
  const store = new ResearchStore(':memory:')
  try {
    const service = new PresearchService({}, store, undefined, '', async () => '')
    service.roots.set('r', { context: { rootId: 'r', epoch: 1, workspaceId: 'w' } })
    store.saveJob(job({ status: 'running' }))
    const cancelled = AbortSignal.abort(new Error('取消内部等待'))
    await assert.rejects(service.execute('r', 1, 'cancelled-wait', { action: 'wait', id: 'job' },
      true, cancelled), /取消内部等待/u)
    assert.equal(store.job('job').status, 'running')
    const lookup = store.job.bind(store)
    let reads = 0
    store.job = id => {
      assert.equal(++reads, 1, '同一等待请求不重复读取任务')
      return lookup(id)
    }
    for (const status of ['queued', 'preparing', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'paused']) {
      store.saveJob(job({ status }))
      for (const exec of [undefined, { name: 'research_tasks' }]) {
        reads = 0
        const result = await service.execute('r', 1, 'wait-' + status, { action: 'wait', id: 'job' },
          true, undefined, undefined, exec)
        assert.equal(result.task.status, status)
        assert.equal(reads, 1)
        if (['queued', 'preparing', 'running'].includes(status)) {
          assert.equal(result.wait, 'subscribed')
          assert.match(result.message, /终态自动送达/u)
        } else assert.equal(result.wait, undefined)
      }
    }
  } finally { store.close() }
})

const events = [
  { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', name: 'deepseek_web_search', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"证据"}' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', content: [{ url: 'https://example.com' }] } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: '核对' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '最终结论' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { url: 'https://example.com', title: '证据' } } },
  { type: 'content_block_stop', index: 3 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 37, cache_read_input_tokens: 11, cache_creation_input_tokens: 0, output_tokens: 8,
    output_tokens_details: { thinking_tokens: 3 }, server_tool_use: { tool_search: 1 } } },
  { type: 'message_stop' },
]
function stream(items) {
  const bytes = new TextEncoder().encode(items.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''))
  // 按单字节切分，覆盖 UTF-8（统一字符编码）与 CRLF（回车换行）跨分片。
  return new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close() } }),
    { headers: { 'content-type': 'text/event-stream' } })
}
function options(extra = {}) {
  return { provider: 'voice-presearch-deepseek', model: 'deepseek-flash', sessionId: 'worker', messages: [{ role: 'user', content: [{ type: 'text',
    text: INPUT_MARKER + JSON.stringify({ version: 1, task: 'job', query: '问题', phase: 'combined', deep: true, documents: [] }) }] }], ...extra }
}
function researchOptions(input, extra = {}) {
  const value = options(extra)
  value.messages[0].content[0].text = INPUT_MARKER + JSON.stringify({ version: 1, task: 'job', query: '问题', phase: 'combined', deep: false, documents: [], ...input })
  return value
}
function heldStream(items, cancelled, heartbeat = false) {
  let timer
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(items.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
      if (heartbeat) timer = setInterval(() => controller.enqueue(new TextEncoder().encode(': keep-alive\n\n')), 10)
    },
    cancel() { clearInterval(timer); cancelled?.() },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

test('卡片正式入账钩子：首次和续研保留必需提醒，工具回传及已提交前缀不重排', async () => {
  const hooks = [], original = globalThis.fetch, requests = []
  const agentCtx = { tools: { restrict() {} }, systemPrompt: { suppressRuntimeContext() {} },
    on(name, callback) { assert.equal(name, 'agent/pre-step'); hooks.push(callback) } }
  const service = new PresearchService({}, undefined, undefined, '', async () => '')
  service.bindCompaction = async () => {}
  await service.configureResearchAgent(agentCtx, {}, { context: {} }, 'card')
  await service.configureResearchAgent(agentCtx, {}, { context: {} })
  assert.equal(hooks.length, 1, '只有卡片工作代理安装本轮排列钩子')
  const enter = async messages => (await hooks[0]({}, async () => ({ kind: 'enter', messages }))).messages
  const rejected = { kind: 'reject' }
  assert.equal(await hooks[0]({}, async () => rejected), rejected)
  const session = fixtureSession(SessionId('research-message-order'))
  session.append('user/message', createMessage({ role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '已提交的旧研究历史' }] }), { surfaceOp: 'append' })
  const historical = structuredClone(session.snapshotEvents())
  const input = (task, query) => createMessage({ role: 'user', source: { kind: 'plugin:asonai-presearch' },
    content: [{ type: 'text', text: INPUT_MARKER + JSON.stringify({ version: 1, task, query, phase: 'combined', deep: true, documents: [] }) }] })
  const reminder = text => createMessage({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot',
    sections: [{ name: 'working-directory:current', text }] }, content: [{ type: 'text', text }] })
  const commit = async messages => { for (const message of await enter(messages)) session.append('user/message', message, { surfaceOp: 'append' }) }
  const adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  const tools = [{ name: 'research_cards', description: '已有卡片', parameters: { type: 'object', properties: {} } }]
  globalThis.fetch = async (_url, init) => { requests.push(JSON.parse(init.body)); return stream(events) }
  const request = async () => { for await (const _ of adapter.stream(options({ messages: session.deriveMessages(), tools }))) {} }
  try {
    const first = input('first', '首次研究问题'), context = reminder('Current working directory: D:\\workspace.')
    const pending = [first, context]
    await commit(pending)
    assert.deepEqual(pending, [first, context], '不修改宿主持有的待提交容器')
    await request()
    assert.equal(requests[0].messages.at(-1).content.at(-1).text, '首次研究问题')
    assert.equal(requests[0].messages.at(-2).content[0].text, context.content[0].text)
    const callId = 'retained-card-call'
    session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createMessage({ role: 'assistant',
      source: { kind: 'model', provider: 'voice-presearch-deepseek', model: 'deepseek-flash', replayState: { response: { content_blocks: [
        { type: 'thinking', thinking: '保留思考', signature: 'unchanged-signature' },
        { type: 'tool_use', id: callId, name: 'research_cards', input: { action: 'list' } },
      ] } } }, content: [{ type: 'tool-call', id: callId, name: 'research_cards', arguments: '{"action":"list"}' }] }) }, { surfaceOp: 'append' })
    session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId,
      content: [{ type: 'text', text: '{"cards":[]}' }], isError: false }) }, { surfaceOp: 'append' })
    const empty = []
    assert.equal(await enter(empty), empty, '本地工具后没有新研究输入时保持原回传顺序')
    await request()
    assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages)
    assert.equal(requests[1].messages.at(-2).content[0].signature, 'unchanged-signature')
    assert.equal(requests[1].messages.at(-2).content[1].id, callId)
    assert.equal(requests[1].messages.at(-1).content[0].tool_use_id, callId)
    session.append('assistant/message', { turn: 1, step: 2, stream: [], message: createMessage({ role: 'assistant',
      source: { kind: 'model', provider: 'voice-presearch-deepseek', model: 'deepseek-flash' },
      content: [{ type: 'text', text: '上轮已完成' }] }) }, { surfaceOp: 'append' })
    await commit([input('continue', '同卡继续研究问题'), reminder('Current working directory: D:\\new-workspace.')])
    await request()
    assert.deepEqual(requests[2].messages.slice(0, requests[1].messages.length), requests[1].messages)
    assert.equal(requests[2].messages.at(-1).content.at(-1).text, '同卡继续研究问题')
    assert.match(requests[2].messages.at(-2).content[0].text, /new-workspace/u)
    assert.deepEqual(session.snapshotEvents().slice(0, historical.length), historical)
  } finally { globalThis.fetch = original; adapter.release('worker') }
})

test('来源失败分类使用已有操作及供应商计数，不将检索失败说成工具未执行', () => {
  assert.equal(missingResearchSources({}).code, 'search_not_used')
  assert.equal(missingResearchSources({ operations: [{ type: 'server_tool_use', name: 'deepseek_web_search' }] }).code, 'search_no_sources')
  assert.equal(missingResearchSources({ providerUsage: { server_tool_use: { web_fetch_requests: 1 } } }).code, 'search_no_sources')
})

for (const scenario of [
  { code: 'search_not_used', response: {}, report: { summary: '本轮没有取得来源。' }, newCard: true },
  { code: 'search_no_sources', response: { operations: [{ type: 'server_tool_use', name: 'deepseek_web_search' }] }, report: { summary: '没有取得有效检索结果。' } },
  { code: 'request_failed', response: {}, body: '', reason: { kind: 'error', error: { code: 'RESEARCH_HTTP_503', message: '官方研究接口失败（HTTP 503）。' } } },
  { code: 'invalid_result', response: { citations: [{ url: 'https://example.com' }] }, report: { body: '缺少必需的摘要字段。' } },
  ...['documents', 'finalize'].flatMap(stage => [
    { code:'TASK_OUTCOME_UNKNOWN', stage, status:'unknown', response:{} },
    { code:'RESULT_AWAITING_PERSISTENCE', stage, status:'accepted_pending', accepted:true, response:{} },
  ]),
]) test(`研究失败交接 ${scenario.code}：保留具体原因与原卡片，不发布失败占位`, async () => {
  const store = new ResearchStore(':memory:'), adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  const card = store.createCard('w', '已发布卡片', '原摘要', '原正文', 'temporary')
  const task = job({ card: scenario.newCard ? 'unpublished' : card.id, base_revision: scenario.newCard ? 0 : card.revision,
    action: scenario.newCard ? 'start' : 'continue' })
  store.saveJob(task)
  const session = fixtureSession(SessionId('failure-' + scenario.code))
  session.append('user/message', createMessage({ role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '已提交研究历史' }] }), { surfaceOp: 'append' })
  let followups = 0
  const handle = { agent: { id: session.id, session, ctx: { systemPrompt: { section: () => () => {} } },
    cancel() {}, async whenIdle() {}, async runMaintenance(run) { return run() }, followup(message) {
      followups++
      session.append('user/message', message, { surfaceOp: 'append' })
      session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createMessage({ role: 'assistant',
        source: { kind: 'model', provider: 'voice-presearch-deepseek', model: 'deepseek-flash', replayState: { response: scenario.response } },
        content: scenario.body ? [{ type: 'text', text: scenario.body }] : [] }) }, { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: scenario.reason ?? { kind: 'completed' } })
    } } }
  const bound = { handle, used: 0 }, runtime = { context: { rootId: 'r', voiceSessionId: 'v', epoch: 1, workspaceId: 'w', cwd: 'D:\\workspace' },
    workers: new Map(), cardAgents: new Map([[task.card, bound]]), closing: false, detached: false }
  const voiceAgentTasks = {
    hasAccepted(_agent, id) { return scenario.accepted === true && id.endsWith(':' + scenario.stage) },
    async lookup() { throw new Error('RESULT_AWAITING_PERSISTENCE（原结果保存待确认）') },
    evidence() { return { citations:[], operations:[] } },
    async run(agent, _id, phase, input, contract) {
      agent.followup(input)
      if (scenario.stage) {
        if (phase.phase === 'combined') {
          if (scenario.stage === 'documents') adapter.combinedUnsupported.add(session.id)
          else adapter.searchTimeouts.add(session.id)
          throw new Error('进入兼容或断网收尾阶段。')
        }
        assert.equal(phase.phase, scenario.stage)
        throw Object.assign(new Error(scenario.code + '（原任务不能替换）'), {code:scenario.code})
      }
      if (scenario.reason) throw Object.assign(new Error(`[${scenario.reason.error.code}] ${scenario.reason.error.message}`), { code: scenario.reason.error.code })
      const parsed = contract.safeParse(scenario.report)
      if (!parsed.success) throw Object.assign(new Error('结构化结果缺少有效 summary（摘要）。'), { code: 'INVALID_RESULT' })
      return parsed.data
    },
    metadata() { return scenario.response },
  }
  if (scenario.reason) adapter.checkpoint = () => ({
    citations: [{ url: 'https://example.com/', snippet: '先前已获得的证据' }],
    operations: [{ type: 'server_tool_use', id: '原始动作记录' }],
  })
  if (scenario.stage === 'finalize') adapter.checkpoint = () => ({citations:[{url:'https://example.com'}],operations:[]})
  const service = new PresearchService({ voiceAgentTasks, sessions: { flush: async () => true }, sessionTitle: { rename() {} } }, store, adapter, '', async () => '')
  service.files = { prepare: async () => [] }
  service.cardAgent = async () => bound
  service.roots.set('r', runtime)
  let evaluated = 0
  service.evaluate = async () => { evaluated++ }
  try {
    await service.run(runtime, task, new AbortController().signal)
    const failed = store.job(task.id)
    assert.equal(failed.status, scenario.status ?? 'failed')
    assert.equal(failed.error_code, scenario.status ? undefined : scenario.code)
    assert.ok(failed.error)
    if (scenario.reason) assert.match(failed.error, /RESEARCH_HTTP_503/u)
    const visible = JSON.stringify(session.deriveMessages())
    if (scenario.reason) {
      assert.match(visible, /先前已获得的证据/u)
      assert.doesNotMatch(visible, /原始动作记录/u)
      assert.equal(failed.report.sources.at(-1).operations[0].id, '原始动作记录')
    }
    assert.match(visible, /已提交研究历史/u)
    assert.ok(visible.includes(scenario.code) && visible.includes(failed.error), '撤下失败草稿后仍传达确切失败分类和说明')
    assert.doesNotMatch(visible, /ASONAI_RESEARCH_INPUT/u)
    assert.deepEqual(store.card(card.id, 'w'), card)
    if (scenario.newCard) assert.equal(store.findCard(task.card, 'w'), undefined)
    assert.equal(service.publicJob(failed).error_code, scenario.status ? undefined : scenario.code)
    assert.equal(evaluated, 0, '失败交接不新增监控付费调用')
    assert.equal(followups, scenario.stage ? 2 : 1, '发布失败不隐式追加工作代理请求')
  } finally { store.close() }
})

test('详细研究完整流达到上限后仅整理已收来源，正式提交且不冒充搜索超时', async () => {
  const store = new ResearchStore(':memory:'), adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  const task = store.saveJob(job({ card: 'initial', kind: 'detailed', base_revision: 0 }))
  const agent = { id: 'worker', session: { seq: 1 }, ctx: { systemPrompt: { section() {} } }, cancel() {}, async whenIdle() {} }
  const stages = [], citations = [{ url: 'https://example.com/', snippet: '可验证的材料' }]
  adapter.checkpoint = () => ({ blocks: [{ type: 'thinking' }], draft: '', citations, operations: [] })
  const tasks = {
    hasAccepted: () => false, metadata: () => ({ citations }), evidence: () => ({ citations: [], operations: [] }),
    async run(_agent, _id, input) {
      stages.push(input.phase)
      if (input.phase === 'combined') {
        adapter.exhausted.add(agent.id)
        throw new Error('输出达到上限')
      }
      assert.equal(input.finalize_deadline_ms, undefined)
      assert.deepEqual(input.evidence.blocks, [])
      assert.deepEqual(input.evidence.citations, citations)
      return { summary: '来自材料的结论', body: '' }
    },
  }
  const service = new PresearchService({ voiceAgentTasks: tasks, sessions: { flush: async () => true }, sessionTitle: { rename() {} } },
    store, adapter, '', async () => '')
  const rt = { context: { rootId: 'r', workspaceId: 'w', epoch: 1, requestEvaluation: async () => {} },
    workers: new Map(), running: new Map(), cardAgents: new Map() }
  service.roots.set('r', rt)
  service.files = { prepare: async () => [] }
  service.cardAgent = async () => ({ handle: { agent } })
  service.clearWorker = async () => {}
  service.publishCatalog = () => {}
  try {
    await service.run(rt, task, new AbortController().signal)
    assert.deepEqual(stages, ['combined', 'finalize'])
    assert.equal(store.job(task.id).status, 'completed')
    assert.equal(store.card(task.card, 'w').summary, '来自材料的结论')
    assert.deepEqual(store.card(task.card, 'w').sources[0], citations[0])
  } finally { store.close() }
})

test('断网成果已接受后恢复原发布，保留搜索超时说明与完整来源', async () => {
  const store = new ResearchStore(':memory:')
  const card = store.createCard('w', '原卡片', '原摘要', '原正文', 'temporary')
  const task = job({card:card.id,base_revision:card.revision,session:'cold-research',status:'interrupted',search_timed_out:true})
  store.saveJob(task)
  const accepted = {value:{summary:'依据已有来源形成的结论。',body:'保留的完整说明。'},metadata:{citations:[{url:'https://example.com'}],operations:[{name:'deepseek_web_search'}]}}
  const voiceAgentTasks = {accepted:async()=>accepted}
  const service = new PresearchService({voiceAgentTasks,get:name=>name==='voiceAgentTasks'?voiceAgentTasks:undefined},store,undefined,'',async()=> '')
  try {
    await service.recoverPublication(task)
    const result = store.card(card.id,'w')
    assert.match(result.summary,/已达到5分钟搜索上限/u)
    assert.match(result.body,/已达到5分钟搜索上限/u)
    assert.match(result.summary,/依据已有来源/u)
    assert.match(JSON.stringify(result.sources),/https:\/\/example.com/u)
    assert.equal(store.job(task.id).status,'completed')
  } finally { store.close() }
})

test('详细调研冷恢复只接续原联网阶段，不重读文档或继承旧版截止时间', async () => {
  const store = new ResearchStore(':memory:'), adapter = new ResearchAdapter('https://api.deepseek.com',async()=> 'test')
  const card = store.createCard('w','原卡片','原摘要','原正文','detailed')
  const task = job({kind:'detailed',card:card.id,base_revision:card.revision,status:'accepted_pending',session:'resume-documents'})
  store.saveJob(task)
  const source = store.createCard('w', '文档阶段合并来源', '来源结论', '来源正文', 'detailed')
  const draft = store.draft(task)
  const updated = store.saveDraft(task, { ...draft, body: '文档阶段修改后的完整草稿', sources: [{ type: 'card', id: source.id }] }, draft.revision)
  store.stageMerge(task, 'documents-merge', [source])
  store.put(`research-guidance:${task.id}`, [{ id: 'guide-a', query: '只核查正式接口' }, { id: 'guide-b', query: '保留版本限制' }])
  const deadline = Date.now()+20000, documents = [{file_id:'original-document',sha256:'a'.repeat(64),name:'证据.pdf'}]
  store.put(`research-input:${task.id}:documents`,{version:1,task:task.id,query:'冻结的研究方向',kind:'detailed',deep:true,
    phase:'documents',documents,search_deadline_ms:deadline})
  const session = fixtureSession(SessionId(task.session)), phases = []
  const handle = {agent:{id:session.id,session,ctx:{systemPrompt:{section:()=>()=>{}}},cancel(){},async whenIdle(){},async runMaintenance(work){return work()}}}
  const bound = {handle,used:0}, runtime = {context:{rootId:'r',voiceSessionId:'v',epoch:1,workspaceId:'w',cwd:'D:\\workspace',requestEvaluation:async()=>{}},
    workers:new Map(),cardAgents:new Map([[card.id,bound]]),closing:false,detached:false}
  const tasks = {
    accepted:async(_session,_id,stage)=>stage==='documents'?{value:{summary:'已经确认的文档证据',body:'完整文档说明'},metadata:{citations:[],operations:[]}}:undefined,
    unknown:async()=>false,failure:async(_session,_task,stages)=> stages.includes('combined')
      ? {code:'RESEARCH_COMBINED_UNSUPPORTED',error:'早期已完成兼容切换'} : undefined,hasAccepted:()=>false,
    async run(_agent,id,input){
      phases.push(input.phase)
      assert.equal(id,task.id+':web')
      assert.equal(input.search_deadline_ms,undefined)
      assert.deepEqual(input.documents,documents)
      assert.match(input.query,/已经确认的文档证据/u)
      assert.match(input.query,/文档阶段修改后的完整草稿/u)
      assert.ok(input.query.includes(source.id))
      assert.ok(input.query.includes(`"revision":${updated.revision}`))
      assert.match(input.query,/只核查正式接口/u)
      assert.match(input.query,/保留版本限制/u)
      return {summary:'文档和网页的最终结论',body:'完整最终正文'}
    },metadata:()=>({citations:[{url:'https://example.com'}],operations:[]}),
  }
  const service = new PresearchService({voiceAgentTasks:tasks,get:name=>name==='voiceAgentTasks'?tasks:undefined,
    sessions:{flush:async()=>true},sessionTitle:{rename(){}}},store,adapter,'',async()=> '')
  service.files={prepare:async()=>{throw new Error('已确认文档不得重新取得。')}}
  service.cardAgent=async()=>bound
  service.publishCatalog=()=>{}
  service.roots.set('r',runtime)
  try {
    await service.recoverPublication(task)
    assert.equal(store.job(task.id).status,'queued')
    await service.run(runtime,store.job(task.id),new AbortController().signal)
    assert.equal(store.job(task.id).status,'completed')
    assert.deepEqual(phases,['web'])
    assert.equal(store.card(card.id,'w').summary,'文档和网页的最终结论')
  } finally {store.close()}
})

for (const failure of ['search_no_sources', 'request_failed']) test(`失败说明 ${failure} 可恢复发布，保留旧结论与暂存合并来源`, async () => {
  const store = new ResearchStore(':memory:')
  const card = store.createCard('w', '既有结论', '旧摘要', '旧正文', 'detailed')
  const source = store.createCard('w', '原来源', '来源摘要', '来源正文', 'detailed')
  const task = job({ status: 'running', kind: 'detailed', card: card.id, base_revision: card.revision })
  store.saveJob(task); store.stageMerge(task, 'staged-merge', [source])
  const effect = { request: 'independent-update', action: 'update', card: 'another-card', before: 2, after: 3 }
  store.recordEffect(task, effect)
  const submission = researchSubmission({ summary: '未形成可靠的合并成果', body: '已有材料供后续核查' }, true, [], [], [], failure)
  store.put(`research-submission:${task.id}`, submission)
  const service = new PresearchService({}, store, undefined, '', async () => '')
  try {
    await service.recoverPublication(task)
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.deepEqual(store.card(source.id, 'w'), source)
    assert.deepEqual(store.pendingArchives(), [])
    const failed = store.job(task.id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error_code, failure)
    assert.deepEqual(failed.report.unapplied_merges, [source.id])
    assert.deepEqual(failed.report.applied_operations, [effect])
    assert.deepEqual(store.pendingNotifications('r', 1).map(notice => notice.source), ['research_failed'])
    await service.recoverPublication(failed)
    assert.equal(store.pendingNotifications('r', 1).length, 1, '补应用不产生新通知编号')
    assert.deepEqual(store.card(source.id, 'w'), source)
  } finally { store.close() }
})

test('合并提交复核暂存后来源新开的研究，先完成的事务决定归档资格', () => {
  const store = new ResearchStore(':memory:')
  const card = store.createCard('w', '目标', '原结论', '原正文', 'detailed')
  const source = store.createCard('w', '来源', '来源结论', '来源正文', 'detailed')
  const task = job({ status: 'running', card: card.id, base_revision: card.revision })
  store.saveJob(task); store.stageMerge(task, 'merge-before-start', [source])
  store.saveJob(job({ id: 'source-research', status: 'queued', card: source.id }))
  try {
    assert.throws(() => store.complete(task, '合格合并结论', '完整正文', []), /未结算研究/u)
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.deepEqual(store.card(source.id, 'w'), source)
    store.saveJob({ ...store.job('source-research'), status: 'completed' })
    assert.equal(store.complete(task, '合格合并结论', '完整正文', []).summary, '合格合并结论')
    assert.equal(store.card(source.id, 'w').archived, true)
  } finally { store.close() }
})

test('一条失败通知等待确认不会阻塞同根其他通知，回执保留真实失败报告', async () => {
  const store = new ResearchStore(':memory:'), first = Promise.withResolvers(), received = []
  for (const id of ['blocked-notice', 'ready-notice']) {
    const task = job({ id, status: 'running' }); store.saveJob(task)
    store.apply(task, researchSubmission({ summary: id + '：未完成', body: '' }, false, [], [], [], 'request_failed'))
  }
  const service = new PresearchService({}, store, undefined, '', async () => '')
  const runtime = { context: { rootId: 'r', epoch: 1, requestEvaluation: async (source, id, report) => {
    received.push({ source, id, report }); if (id === 'blocked-notice') await first.promise
  } } }
  service.roots.set('r', runtime)
  try {
    const work = service.deliverNotifications(runtime)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(received.length, 2)
    assert.deepEqual(store.pendingNotifications('r', 1).map(notice => notice.id), ['blocked-notice'])
    assert.equal(received[1].source, 'research_failed')
    assert.match(received[1].report.summary, /未完成/u)
    first.resolve(); await work
    assert.deepEqual(store.pendingNotifications('r', 1), [])
  } finally { first.resolve(); store.close() }
})

test('跨卡独立写入保持生效，后续失败报告按原调用准确列出而不重复操作', async () => {
  const store = new ResearchStore(':memory:')
  const card = store.createCard('w', '挂靠卡', '旧结论', '旧正文', 'detailed')
  const other = store.createCard('w', '另一张卡', '旧摘要', '旧资料', 'wiki')
  const task = job({ status: 'running', card: card.id, base_revision: card.revision })
  store.saveJob(task)
  const service = new PresearchService({}, store, undefined, '', async () => '')
  service.roots.set('r', { context: { rootId: 'r', epoch: 1, workspaceId: 'w' } })
  service.publishCatalog = () => {}; service.archiveSessions = async () => {}; service.pump = () => {}
  try {
    const args = { action: 'update', id: other.id, revision: other.revision, summary: '已独立修改', body: '新资料' }
    const first = await service.execute('r', 1, 'cross-edit', args, false, undefined, card.id)
    assert.deepEqual(await service.execute('r', 1, 'cross-edit', args, false, undefined, card.id), first)
    store.apply(task, researchSubmission({ summary: '后续研究失败', body: '' }, false, [], [], [], 'request_failed'))
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.equal(store.card(other.id, 'w').summary, '已独立修改')
    assert.deepEqual(store.job(task.id).report.applied_operations, [
      { request: 'cross-edit', action: 'update', card: other.id, before: other.revision, after: other.revision + 1 },
    ])
  } finally { store.close() }
})

test('失败报告确认后即使后续研究创建原卡，旧回执和通知正文也保持冻结', async () => {
  const store = new ResearchStore(':memory:'), task = job({ status: 'running', card: 'reserved-card' })
  store.saveJob(task)
  const submission = researchSubmission({ summary: '首次未取得证据', body: '' }, false, [], [], [], 'search_no_sources')
  store.put(`research-submission:${task.id}`, submission); store.apply(task, submission)
  store.acknowledgeNotification(task.id)
  const original = store.job(task.id), notice = store.state('research-notice:' + task.id)
  const card = store.saveCard({ id: task.card, workspace: 'w', title: '后续合格成果', summary: '新结论', body: '完整正文',
    sources: [], revision: 0, archived: false, kind: 'temporary' })
  const service = new PresearchService({}, store, undefined, '', async () => '')
  try {
    await service.recoverPublication(original)
    store.apply(original, submission)
    assert.deepEqual(store.job(task.id), original)
    assert.deepEqual(store.state('research-notice:' + task.id), notice)
    assert.equal(store.state('research-notice:' + task.id).acknowledged, true)
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.equal(store.job(task.id).report.retained_card, null)
  } finally { store.close() }
})

for (const scenario of ['first-failed', 'missing-sources']) test(`冷恢复补发真实研究失败 ${scenario}，不遗漏原失败或伪造合格成果`, async () => {
  const store = new ResearchStore(':memory:'), card = store.createCard('w', '旧卡', '旧结论', '旧正文', 'temporary')
  const task = job({ card: card.id, status: 'interrupted', session: 'crashed-research' }); store.saveJob(task)
  const tasks = {
    accepted: async () => scenario === 'missing-sources' ? { id: task.id + ':combined', value: { summary: '没有来源的候选', body: '' },
      metadata: { citations: [], operations: [{ type: 'client_tool_use', name: 'web_search' }] } } : undefined,
    unknown: async () => false, failure: async () => ({ code: 'INVALID_RESULT', error: 'summary（摘要）缺失' }),
  }
  const service = new PresearchService({ voiceAgentTasks: tasks, get: () => tasks }, store, undefined, '', async () => '')
  try {
    await service.recoverPublication(task)
    const failed = store.job(task.id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error_code, scenario === 'first-failed' ? 'invalid_result' : 'search_no_sources')
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.equal(store.pendingNotifications('r', 1)[0].source, 'research_failed')
  } finally { store.close() }
})

for (const scenario of ['revision-conflict', 'source-busy']) test(`补应用区分确定冲突和暂时等待 ${scenario}`, async () => {
  const store = new ResearchStore(':memory:'), card = store.createCard('w', '目标', '旧结论', '旧正文', 'detailed')
  const source = store.createCard('w', '来源', '来源结论', '来源正文', 'detailed')
  const task = job({ card: card.id, base_revision: card.revision, status: 'accepted_pending' }); store.saveJob(task)
  store.stageMerge(task, 'pending-merge', [source])
  store.put(`research-submission:${task.id}`, researchSubmission({ summary: '正式完整成果', body: '合并正文' }, false, [], [], []))
  if (scenario === 'revision-conflict') store.saveCard({ ...card, summary: '其他任务的新结论' }, card.revision)
  else store.saveJob(job({ id: 'source-active', card: source.id, status: 'running' }))
  const service = new PresearchService({}, store, undefined, '', async () => '')
  try {
    await service.recoverPublication(task)
    const result = store.job(task.id)
    assert.equal(result.status, scenario === 'revision-conflict' ? 'failed' : 'accepted_pending')
    assert.equal(store.card(source.id, 'w').archived, false)
    if (scenario === 'revision-conflict') assert.equal(store.pendingNotifications('r', 1)[0].source, 'research_failed')
    else {
      assert.deepEqual(store.pendingNotifications('r', 1), [])
      store.saveJob({ ...store.job('source-active'), status: 'completed' })
      await service.recoverPublication(result)
      assert.equal(store.job(task.id).status, 'completed')
      assert.equal(store.job(task.id).error, '')
      assert.equal(store.card(source.id, 'w').archived, true)
    }
  } finally { store.close() }
})

test('纯网页收尾明确失败的冷恢复保留最新失败及已收到来源', async () => {
  const store = new ResearchStore(':memory:'), task = job({ status: 'interrupted', search_timed_out: true, session: 'research' })
  store.saveJob(task)
  const evidence = { blocks: [], draft: '已收到的局部材料', citations: [{ url: 'https://example.com/frozen', title: '实际来源' }], operations: [] }
  store.put(`research-input:${task.id}:finalize`, { version: 1, task: task.id, phase: 'finalize', documents: [], evidence })
  const tasks = { accepted: async () => undefined, unknown: async () => false,
    failure: async (_session, _task, stages) => !stages || stages.includes('finalize')
      ? { code: 'INVALID_RESULT', error: '断网收尾摘要三次无效' } : { code: 'ABORTED', error: '先前网页搜索超时' } }
  const service = new PresearchService({ voiceAgentTasks: tasks, get: () => tasks }, store, undefined, '', async () => '')
  try {
    await service.recoverPublication(task)
    const result = store.job(task.id)
    assert.equal(result.status, 'failed')
    assert.match(result.report.summary, /断网收尾摘要三次无效/u)
    assert.ok(result.report.sources.some(value => value.url === evidence.citations[0].url))
    assert.equal(store.pendingNotifications('r', 1)[0].source, 'research_failed')
  } finally { store.close() }
})

for (const crossRoot of [false, true]) test(`来源取消后同进程补应用原成果，不再派发模型 crossRoot=${crossRoot}`, async () => {
  const store = new ResearchStore(':memory:')
  const card = store.createCard('w', '目标', '原结论', '', 'detailed'), source = store.createCard('w', '来源', '来源结论', '', 'detailed')
  const target = job({ card: card.id, base_revision: card.revision, status: 'accepted_pending' })
  const active = job({ id: 'source-active', root: crossRoot ? 'other-root' : 'r', card: source.id, status: 'running' })
  store.saveJob(target); store.saveJob(active); store.stageMerge(target, 'merge-waiting', [source])
  store.put(`research-submission:${target.id}`, researchSubmission({ summary: '合格合并成果', body: '' }, false, [], [], []))
  const runtime = { context: { rootId: 'r', epoch: 1, workspaceId: 'w', requestEvaluation: async () => {} },
    workers: new Map(), running: new Map(), controllers: new Map(), closing: false, detached: false }
  const service = new PresearchService({}, store, undefined, '', async () => '')
  service.roots.set('r', runtime); service.publishCatalog = () => {}; service.archiveSessions = async () => {}
  if (crossRoot) service.roots.set(active.root, { ...runtime, context: { ...runtime.context, rootId: active.root } })
  try {
    await service.recoverPublication(target)
    assert.equal(store.job(target.id).status, 'accepted_pending')
    await service.execute(active.root, 1, 'cancel-source', { action: 'cancel', id: active.id }, true)
    assert.equal(store.job(active.id).status, 'cancelled')
    assert.equal(store.job(target.id).status, 'completed')
    assert.equal(store.card(card.id, 'w').summary, '合格合并成果')
    assert.equal(store.card(source.id, 'w').archived, true)
  } finally { store.close() }
})

test('卡片代理打开期间取消，保留取消终态并释放实际打开的句柄', async () => {
  const store = new ResearchStore(':memory:'), released = []
  const task = store.saveJob(job({ card: 'reserved' })), controller = new AbortController()
  const rt = { context: { rootId: 'r', workspaceId: 'w', epoch: 1 }, workers: new Map(), cardAgents: new Map() }
  const service = new PresearchService({ sessions: { flush: async () => true } }, store,
    { release: id => released.push(id) }, '', async () => '')
  service.roots.set('r', rt)
  service.files = { prepare: async () => [] }
  service.cardAgent = async () => {
    store.saveJob({ ...store.job(task.id), status: 'cancelled' })
    controller.abort()
    return { handle: { agent: { id: 'actual-worker', session: {}, cancel() {}, async whenIdle() {} } } }
  }
  try {
    await service.run(rt, task, controller.signal)
    assert.equal(store.job(task.id).status, 'cancelled')
    assert.equal(store.binding(task.card).session, 'actual-worker')
    assert.deepEqual(released, ['actual-worker'])
    assert.deepEqual(store.pendingNotifications('r', 1), [])
  } finally { store.close() }
})

test('并发补应用按最新终态结算，旧快照不重开任务或改写已确认通知', async () => {
  const store = new ResearchStore(':memory:'), service = new PresearchService({}, store, undefined, '', async () => '')
  const notices = []
  const rt = { context: { rootId: 'r', epoch: 1, workspaceId: 'w', requestEvaluation: async (source, id) => notices.push([source, id]) },
    running: new Map(), cardAgents: new Map() }
  service.roots.set('r', rt)
  service.publishCatalog = () => {}
  try {
    const pending = ['a', 'b'].map(id => {
      const task = store.saveJob(job({ id, card: id, base_revision: 0, status: 'accepted_pending' }))
      store.put(`research-submission:${id}`, researchSubmission({ summary: '原成果' + id, body: '' }, false, [], [], []))
      return task
    })
    await Promise.all([service.reconcilePublications(rt), service.reconcilePublications(rt)])
    for (const previous of pending) {
      const before = store.state(`research-notice:${previous.id}`)
      assert.ok(before.acknowledged)
      await service.recoverPublication(previous)
      store.apply(previous, researchSubmission({ summary: '过期失败', body: '' }, false, [], [], [], 'request_failed'))
      assert.deepEqual(store.state(`research-notice:${previous.id}`), before)
      assert.equal(store.job(previous.id).status, 'completed')
      assert.equal(store.card(previous.id, 'w').revision, 1)
      assert.equal(store.card(previous.id, 'w').summary, '原成果' + previous.id)
    }
    assert.deepEqual(notices, [['research_completed', 'a'], ['research_completed', 'b']])
  } finally { store.close() }
})

for (const status of ['running', 'accepted_pending', 'unknown']) test(`直接合并和暂存合并统一保护未结算来源 ${status}`, async () => {
  const store = new ResearchStore(':memory:'), service = new PresearchService({}, store, undefined, '', async () => '')
  const card = store.createCard('w', '目标', '原结论', '', 'detailed'), source = store.createCard('w', '来源', '原来源', '', 'detailed')
  service.roots.set('r', { context: { rootId: 'r', epoch: 1, workspaceId: 'w' } })
  store.saveJob(job({ id: 'source-work', card: source.id, status }))
  try {
    const request = { action: 'merge', id: card.id, revision: card.revision, merge_ids: [source.id] }
    await assert.rejects(service.execute('r', 1, 'direct', request), /未结束研究/u)
    const target = store.saveJob(job({ id: 'target-work', card: card.id, base_revision: card.revision, status: 'running' }))
    store.stageMerge(target, 'staged', [source])
    assert.throws(() => store.complete(target, '合格成果', '', []), /未结算研究/u)
    assert.deepEqual(store.card(source.id, 'w'), source)
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.deepEqual(store.pendingNotifications('r', 1), [])
  } finally { store.close() }
})

for (const point of ['research-submission', 'research-notice']) test(`已受理成果在 ${point} 首次写入失败只补应用原成果`, async () => {
  const store = new ResearchStore(':memory:'), notices = []
  const card = store.createCard('w', '原卡', '旧结论', '', 'detailed'), source = store.createCard('w', '合并来源', '原资料', '', 'wiki')
  const task = store.saveJob(job({ card: card.id, kind: 'detailed', base_revision: card.revision }))
  store.stageMerge(task, 'staged', [source])
  let calls = 0, injected = false
  const put = store.put.bind(store)
  store.put = (key, value) => {
    if (!injected && key === point + ':' + task.id) { injected = true; throw new Error('一次写入失败') }
    put(key, value)
  }
  const agent = { id: 'worker', session: { seq: 1 }, ctx: { systemPrompt: { section() {} } }, cancel() {}, async whenIdle() {} }
  const tasks = { run: async () => { calls++; return { summary: '合格合并成果', body: '完整证据' } }, metadata: () => ({ citations: [], operations: [] }) }
  const service = new PresearchService({ voiceAgentTasks: tasks, sessions: { flush: async () => true }, sessionTitle: { rename() {} } },
    store, { invalidFiles: new Set(), release() {}, bindPersona(session, id, prompt) {
      assert.equal(session, agent.id)
      assert.equal(id, task.id)
      assert.match(prompt, /^完成这一项研究/u)
      assert.doesNotMatch(prompt, /本项是快速预调研/u)
    } }, '', async () => '')
  const rt = { context: { rootId: 'r', workspaceId: 'w', epoch: 1, requestEvaluation: async source => notices.push(source) },
    workers: new Map(), running: new Map(), cardAgents: new Map() }
  service.roots.set('r', rt)
  service.files = { prepare: async () => [] }
  service.cardAgent = async () => ({ handle: { agent } })
  service.clearWorker = async () => {}
  service.publishCatalog = () => {}
  try {
    await service.run(rt, task, new AbortController().signal)
    assert.equal(injected, true)
    assert.equal(store.job(task.id).status, 'accepted_pending')
    assert.equal(store.state('research-submission:' + task.id).kind, 'result')
    assert.deepEqual(store.card(card.id, 'w'), card)
    assert.deepEqual(store.card(source.id, 'w'), source)
    assert.deepEqual(notices, [])
    await service.reconcilePublications(rt)
    assert.equal(store.job(task.id).status, 'completed')
    assert.equal(store.card(card.id, 'w').summary, '合格合并成果')
    assert.equal(store.card(source.id, 'w').archived, true)
    assert.deepEqual(notices, ['research_completed'])
    assert.equal(calls, 1)
  } finally { store.close() }
})

test('卸载等待已开始的补应用归档交接，再关闭资料库', async () => {
  const store = new ResearchStore(':memory:'), entered = Promise.withResolvers(), release = Promise.withResolvers()
  const runtime = { context: { rootId: 'r', epoch: 1, workspaceId: 'w' }, running: new Map(), closing: false, detached: false }
  const service = new PresearchService({}, store, undefined, '', async () => '')
  service.roots.set('r', runtime); service.publishCatalog = () => {}
  service.archiveSessions = async () => { entered.resolve(); await release.promise; store.put('archive-finished', true) }
  service.closing = async () => { runtime.closing = true; service.roots.delete('r') }
  service.files = { settled: async () => {} }
  service.deliverNotifications = async () => {}
  const application = service.reconcilePublications(runtime)
  await entered.promise
  let closed = false
  const closing = service.close().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  release.resolve()
  await application; await closing
  assert.equal(closed, true)
  assert.throws(() => store.state('archive-finished'), /closed|not open/u)
})

test('模块中断的已取消阶段恢复保留中断，不转换为失败或重跑', async () => {
  const store = new ResearchStore(':memory:'), task = job({ status: 'interrupted', session: 'cancelled-stage' })
  store.saveJob(task)
  const tasks = { accepted: async () => undefined, unknown: async () => false,
    failure: async () => ({ code: 'TASK_CANCELLED', error: '模块关闭，原运行已停止' }) }
  const service = new PresearchService({ voiceAgentTasks: tasks, get: () => tasks }, store, undefined, '', async () => '')
  try {
    await service.recoverPublication(task)
    assert.equal(store.job(task.id).status, 'interrupted')
    assert.deepEqual(store.pendingNotifications('r', 1), [])
  } finally { store.close() }
})

test('资料发布：摘要必填、正文可选，额外正文和来源完整保留', () => {
  assert.deepEqual(researchResultContract.parse({ summary: '已确认的事实。' }), { summary: '已确认的事实。', body: '' })
  const body = '完整资料与来源[1](https://example.com)\n'.repeat(300)
  assert.deepEqual(researchResultContract.parse({ summary: '可独立理解的结论。', body }),
    { summary: '可独立理解的结论。', body })
  assert.equal(researchResultContract.safeParse('只有未分离的正文').success, false)
  assert.equal(researchResultContract.safeParse({ summary: '', body: '有正文但没有摘要' }).success, false)
  const store = new ResearchStore(':memory:')
  try {
    assert.throws(() => store.createCard('w', '无摘要', ' ', '正文', 'temporary'), /非空摘要/u)
    assert.equal(store.cards('w').length, 0)
    const card = store.createCard('w', '只有摘要', '完整结论', '', 'wiki')
    assert.equal(store.card(card.id, 'w').summary, '完整结论')
    assert.equal(store.card(card.id, 'w').body, '')
    assert.throws(() => store.saveCard({ ...card, summary: '' }, card.revision), /非空摘要/u)
    assert.equal(store.card(card.id, 'w').revision, card.revision)
  } finally { store.close() }
})

test('旧资料兼容：原正文补为摘要，修订、归档、来源和幂等回执不变', async () => {
  const base = new URL('../../../../.local/cache/tests/', import.meta.url)
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(fileURLToPath(base), 'presearch-summary-'))
  const path = join(directory, 'research.sqlite')
  let store = new ResearchStore(path)
  try {
    const body = '既有完整证据与结论。\n'.repeat(1000)
    const card = store.once('legacy-request', { operation: 'create' },
      () => store.createCard('w', '旧资料', '待移除的测试摘要', body, 'wiki', [{ url: 'https://example.com' }]))
    const { summary: _summary, ...legacy } = { ...card, archived: true }
    store.db.prepare('UPDATE cards SET data=? WHERE id=?').run(JSON.stringify(legacy), card.id)
    store.close(); store = new ResearchStore(path)
    assert.deepEqual(store.card(card.id, 'w'), { ...legacy, summary: body.trim() })
    assert.equal(store.once('legacy-request', { operation: 'create' }, () => assert.fail()).id, card.id)
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1)
    store.close(); store = new ResearchStore(path)
    assert.deepEqual(store.card(card.id, 'w'), { ...legacy, summary: body.trim() }, '兼容补齐可重复打开')
  } finally { store.close(); await rm(directory, { recursive: true, force: true }) }
})

test('联网总时限：保留已收证据与签名、关闭原流，收尾请求强制禁用联网', async () => {
  assert.equal(SEARCH_LIMIT_MS, 300_000, '正式临时任务上限固定五分钟')
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  let cancelled = false
  const prefix = [
    { type: 'message_start', message: { usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'read', name: 'deepseek_read_url', input: { url: 'https://example.com' } } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'web_fetch_tool_result', tool_use_id: 'read', kind: 'read_link', signature: 'preserve-signature',
      content: { type: 'web_fetch_result', url: 'https://example.com', content: { title: '已读页面' } } } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'server_tool_use', id: 'unfinished', name: 'deepseek_web_search', input: {} } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '未完成草稿' } },
  ]
  globalThis.fetch = async () => heldStream(prefix, () => { cancelled = true }, true)
  const chunks = []
  try {
    // 缩短截止时刻以验证同一条真实取消路径，不等待五分钟。
    await assert.rejects(async () => { for await (const chunk of adapter.stream(researchOptions({ search_deadline_ms: Date.now() + 100 }))) chunks.push(chunk) }, /5分钟/u)
    assert.equal(cancelled, true)
    assert.equal(adapter.searchTimeouts.has('worker'), true)
    assert.equal(chunks.some(chunk => chunk.type === 'finish'), false, '原始未完成回复不能作为成功结果')
    assert.equal(chunks.at(-1).usage.inputTokens, 20, '超时仍保留服务端已报告用量')
    const evidence = adapter.checkpoint('worker')
    assert.equal(evidence.draft, '未完成草稿')
    assert.equal(evidence.citations[0].url, 'https://example.com')
    assert.equal(evidence.blocks.find(block => block.type === 'web_fetch_tool_result').signature, 'preserve-signature')
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body)
      assert.equal(body.tools, undefined, '收尾请求没有联网工具声明')
      assert.deepEqual(body.tool_choice, { type: 'none' })
      assert.deepEqual(body.thinking, { type: 'enabled' })
      assert.deepEqual(body.output_config, { effort: 'low' })
      assert.match(body.system, /只根据上述已实际接收的资料/u)
      const replayed = body.messages.find(message => message.role === 'assistant').content
      assert.equal(replayed.some(block => block.id === 'unfinished'), false, '未匹配的工具调用不能回传')
      assert.equal(replayed.find(block => block.type === 'web_fetch_tool_result').signature, 'preserve-signature')
      assert.match(JSON.stringify(body.messages.at(-1)), /未完成草稿/u)
      return stream(events.filter(event => event.index === undefined || event.index === 3))
    }
    const final = []
    for await (const chunk of adapter.stream(researchOptions({ phase: 'finalize', deep: true, evidence }))) final.push(chunk)
    assert.equal(final.at(-1).reason.kind, 'stop')
    assert.equal(final.at(-1).replayState.response.citations[0].url, 'https://example.com')
    adapter.release('worker')
    assert.equal(adapter.checkpoint('worker').blocks.length, 0)
    assert.equal(adapter.searchTimeouts.size, 0)
  } finally { globalThis.fetch = original; adapter.release('worker') }
})
test('联网总时限：过期后不发新请求；主动取消不冒充搜索超时', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  let calls = 0, cancelled = false
  globalThis.fetch = async () => { calls++; return heldStream([], () => { cancelled = true }) }
  try {
    await assert.rejects(async () => { for await (const _ of adapter.stream(researchOptions({ search_deadline_ms: Date.now() - 1 }))) {} }, /5分钟/u)
    assert.equal(calls, 0)
    adapter.searchTimeouts.clear()
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(new Error('用户主动取消')), 30)
    try {
      await assert.rejects(async () => { for await (const _ of adapter.stream(researchOptions({ search_deadline_ms: Date.now() + 1000 }, { signal: abort.signal }))) {} }, /用户主动取消/u)
    } finally { clearTimeout(timer) }
    assert.equal(calls, 1)
    assert.equal(cancelled, true)
    assert.equal(adapter.searchTimeouts.has('worker'), false)
  } finally { globalThis.fetch = original; adapter.release('worker') }
})
test('资料库：幂等冲突、CAS（修订比较）、原子卡片及通知、重启不重跑、临时归档', async () => {
  const base = new URL('../../../../.local/cache/tests/', import.meta.url)
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(fileURLToPath(base), 'presearch-'))
  const path = join(directory, 'research.sqlite')
  let store = new ResearchStore(path)
  try {
    const card = store.once('create', { title: '临时' }, () => store.createCard('w', '临时', '临时摘要', '正文', 'temporary'))
    assert.equal(store.once('create', { title: '临时' }, () => assert.fail()).id, card.id)
    assert.throws(() => store.once('create', { title: '变更' }, () => ({})), /冲突/u)
    assert.throws(() => store.saveCard({ ...card, body: '错写' }, 7), /修订冲突/u)
    store.createCard('w', '长期', '长期摘要', '保留', 'wiki')
    store.saveJob(job({ status: 'running' }))
    const result = store.complete(store.job('job'), '研究摘要', '完整研究', [{ url: 'https://example.com' }])
    assert.equal(store.job('job').card, result.id)
    assert.equal(store.pendingNotifications('r', 1).length, 1)
    assert.throws(() => store.complete(store.job('job'), '重复摘要', '重复', []), /取消或失效/u)
    store.saveJob(job({ id: 'queued' })); store.saveJob(job({ id: 'active', status: 'preparing' }))
    store.close(); store = new ResearchStore(path)
    assert.equal(store.job('queued').status, 'queued')
    assert.equal(store.job('active').status, 'interrupted')
    assert.equal(store.job('job').status, 'completed')
    store.transaction(() => store.archiveTemporary('w'))
    assert.deepEqual(store.cards('w').map(card => card.kind), ['wiki'])
    assert.equal(store.cards('w', true).length, 2)
  } finally { store.close(); await rm(directory, { recursive: true, force: true }) }
})
test('研究用量缺失和非法数值不伪造零，明确零和分帧回执仍保留', async () => {
  const original = globalThis.fetch
  for (const [raw, expected] of [[undefined, false], [{ input_tokens: 10 }, false],
    [{ input_tokens: -1, output_tokens: 0 }, false], [{ input_tokens: true, output_tokens: 0 }, false],
    [{ input_tokens: '10', output_tokens: 0 }, false], [{ input_tokens: 0, output_tokens: 0 }, true]]) {
    const adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test-key')
    adapter.sessions.add('worker')
    globalThis.fetch = async () => stream(events.map(event => event.type === 'message_start'
      ? { ...event, message: {} } : event.type === 'message_delta' ? { ...event, usage: raw } : event))
    try {
      const chunks = []; for await (const chunk of adapter.stream(options())) chunks.push(chunk)
      const receipts = chunks.filter(chunk => chunk.type === 'usage')
      assert.equal(receipts.length, Number(expected))
      if (expected) { assert.equal(receipts[0].usage.inputTokens, 0); assert.equal(receipts[0].usage.outputTokens, 0) }
      else assert.equal(chunks.at(-1).replayState.response.usage, undefined)
    } finally { globalThis.fetch = original }
  }
})

test('专用适配器：托管工具、引用、思考和用量持久保留，普通会话无法调用', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (_url, init) => {
    calls++
    const body = JSON.parse(init.body)
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.tools.map(tool => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
    assert.ok(init.headers['user-agent'])
    assert.equal(init.headers['x-api-key'], 'test-key')
    return stream(events)
  }
  const adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test-key')
  try {
    await assert.rejects(async () => { for await (const _ of adapter.stream(options())) {} }, /仅限研究/u)
    assert.equal(calls, 0)
    adapter.sessions.add('worker')
    const chunks = []; for await (const chunk of adapter.stream(options())) chunks.push(chunk)
    assert.equal(chunks.filter(chunk => chunk.type === 'block-start').length, 2)
    const finish = chunks.at(-1)
    assert.equal(finish.reason.kind, 'stop')
    assert.equal(finish.replayState.response.citations[0].url, 'https://example.com')
    assert.equal(finish.replayState.response.operations[0].input.query, '证据')
    assert.match(chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').block.text,
      /最终结论\[1\]\(https:\/\/example\.com\/\)/u, '正文引用位置必须能对应来源链接')
    assert.equal(chunks.at(-2).usage.outputTokens, 8)
    assert.equal(chunks.at(-2).usage.inputTokens, 37, '最终累计计费用量覆盖开始帧')
    assert.equal(chunks.at(-2).usage.totalTokens, 56)
    assert.equal(chunks.at(-2).usage.reasoningTokens, 3)
    assert.equal(finish.replayState.response.providerUsage.server_tool_use.tool_search, 1)
    assert.equal(calls, 1)
  } finally { globalThis.fetch = original }
})

test('同卡研究：升级保留编号；暂存合并成功后才归档来源；来源冲突原子回滚', () => {
  const store = new ResearchStore(':memory:')
  try {
    const first = job({ card: 'stable-card', base_revision: 0, status: 'running' })
    store.saveJob(first)
    assert.equal(store.cards('w').length, 0, '预留编号不是公开占位卡片')
    const original = store.complete(first, '原始摘要', '原始事实', [{ url: 'https://example.com/old' }])
    const source = store.createCard('w', '已覆盖资料', '来源摘要', '合并证据', 'wiki', [{ url: 'https://example.com/source' }])
    const upgrade = job({ id: 'upgrade', card: original.id, base_revision: original.revision, status: 'running', kind: 'detailed' })
    store.saveJob(upgrade)
    store.bind(source.id, { version: 1, root: 'r', epoch: 1, session: 'source-session' })
    store.transaction(() => {
      store.saveDraft(upgrade, { ...original, summary: '待提交合并摘要', body: '待提交合并', sources: [...original.sources, ...source.sources] }, original.revision)
      store.stageMerge(upgrade, 'merge-request', [source])
    })
    assert.equal(store.card(original.id, 'w').body, '原始事实')
    assert.equal(store.card(source.id, 'w').archived, false)
    assert.equal(store.pendingArchives().length, 0)
    const detailed = store.complete(upgrade, '完整详细摘要', '完整详细结论', [{ url: 'https://example.com/new' }])
    assert.equal(detailed.id, 'stable-card')
    assert.equal(detailed.kind, 'detailed')
    assert.equal(detailed.revision, original.revision + 1)
    assert.equal(detailed.sources.length, 3)
    assert.equal(detailed.summary, '完整详细摘要')
    assert.equal(store.card(source.id, 'w').archived, true)
    assert.deepEqual(store.pendingArchives(), [{ card: source.id, sessions: ['source-session'] }])
    assert.equal(store.state('merge:merge-request').target, original.id)
    const other = store.createCard('w', '竞争来源', '旧摘要', '旧正文', 'temporary')
    const next = job({ id: 'conflict', card: detailed.id, base_revision: detailed.revision, status: 'running', kind: 'detailed' })
    store.saveJob(next)
    store.stageMerge(next, 'conflicting-merge', [other])
    store.saveCard({ ...other, summary: '刚被修订的摘要', body: '刚被修订' }, other.revision)
    assert.throws(() => store.complete(next, '不应发布的摘要', '不应发布', []), /来源修订/u)
    assert.equal(store.card(detailed.id, 'w').body, '完整详细结论')
    assert.equal(store.card(detailed.id, 'w').summary, '完整详细摘要', '冲突不能部分覆盖摘要')
    assert.equal(store.card(other.id, 'w').archived, false)
    assert.equal(store.job(next.id).status, 'running')
    assert.equal(store.state('merge:conflicting-merge'), undefined)
  } finally { store.close() }
})

test('卡片工具回合：托管签名和本地调用完整回放，跨步骤保留证据且拒绝其他工具', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  const tools = [{ name: 'research_cards', description: '已有卡片', parameters: { type: 'object', properties: { action: { enum: ['list', 'read', 'merge'] } } } }]
  const firstEvents = [
    ...events.filter(event => event.index === 0 || event.index === 1 || event.type === 'message_start'),
    { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'card-call', name: 'research_cards', input: {} } },
    { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '{"action":"list"}' } },
    { type: 'content_block_stop', index: 4 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 12, output_tokens: 4 } },
    { type: 'message_stop' },
  ]
  firstEvents.find(event => event.content_block?.type === 'web_search_tool_result').content_block.signature = 'signed-web'
  let calls = 0
  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(init.body)
    assert.deepEqual(payload.tools.map(tool => tool.name), ['deepseek_web_search', 'deepseek_read_url', 'research_cards'])
    if (++calls === 1) return stream(firstEvents)
    const replay = payload.messages.find(message => message.role === 'assistant').content
    assert.equal(replay.find(block => block.type === 'web_search_tool_result').signature, 'signed-web')
    assert.deepEqual(replay.find(block => block.type === 'tool_use').input, { action: 'list' })
    assert.deepEqual(payload.messages.at(-1).content[0], { type: 'tool_result', tool_use_id: 'card-call', is_error: false, content: [{ type: 'text', text: '{"cards":[]}' }] })
    return stream(events.filter(event => event.index === 3 || event.index === undefined))
  }
  try {
    const first = []; for await (const chunk of adapter.stream(researchOptions({ deep: true }, { tools }))) first.push(chunk)
    assert.equal(first.at(-1).reason.kind, 'tool-calls')
    assert.deepEqual(first.find(chunk => chunk.type === 'block-end').block, { type: 'tool-call', id: 'card-call', name: 'research_cards', arguments: '{"action":"list"}' })
    const followup = researchOptions({ deep: true }, { tools })
    followup.messages.push({ role: 'assistant', source: { kind: 'model', provider: 'voice-presearch-deepseek', model: 'deepseek-flash', replayState: first.at(-1).replayState },
      content: [{ type: 'tool-call', id: 'card-call', name: 'research_cards', arguments: '{"action":"list"}' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'card-call' }, toolCallId: 'card-call', content: [{ type: 'text', text: '{"cards":[]}' }] })
    const second = []; for await (const chunk of adapter.stream(followup)) second.push(chunk)
    assert.equal(second.at(-1).replayState.response.operations.length, 2, '第一次模型请求的检索记录不能丢失')
    assert.equal(second.at(-1).replayState.response.citations.length, 1)
    await assert.rejects(async () => { for await (const _ of adapter.stream(researchOptions({}, { tools: [{ ...tools[0], name: 'research_tasks' }] }))) {} }, /受限卡片/u)
    assert.equal(calls, 2)
  } finally { globalThis.fetch = original; adapter.release('worker') }
})

for (const ended of [true, false]) test(`研究达到输出上限，结束帧存在=${ended}：仅完整流允许证据收尾，用量交付一次`, async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  const chunks = []
  globalThis.fetch = async (_, init) => {
    assert.equal(JSON.parse(init.body).max_tokens, 393216)
    return stream([...events.filter(e => e.index < 3),
      { ...events.at(-2), delta: { stop_reason: 'max_tokens' } }, ...(ended ? [events.at(-1)] : [])])
  }
  try {
    await assert.rejects(async () => {
      for await (const chunk of adapter.stream(researchOptions({ kind: 'detailed' }))) chunks.push(chunk)
    }, ended ? /输出或上下文上限/u : /缺少消息结束事件/u)
    assert.deepEqual(chunks.filter(c => c.type === 'usage').map(c => c.usage.totalTokens), [56])
    assert.equal(chunks.some(c => c.type === 'finish'), false)
    assert.equal(adapter.exhausted.has('worker'), ended)
    assert.equal(adapter.checkpoint('worker').citations[0].url, 'https://example.com')
  } finally { globalThis.fetch = original; adapter.release('worker') }
})

test('官方流失败也记录已报告的计费用量，不产出成功终态', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test'), chunks = []
  adapter.sessions.add('worker')
  globalThis.fetch = async () => stream([{ type: 'error', error: { type: 'api_error' }, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }])
  try {
    await assert.rejects(async () => { for await (const chunk of adapter.stream(options())) chunks.push(chunk) }, /计费用量/u)
    assert.equal(chunks.at(-1).type, 'usage')
    assert.equal(chunks.filter(c => c.type === 'usage').length, 1)
    assert.equal(chunks.at(-1).usage.totalTokens, 120)
    assert.equal(chunks.some(chunk => chunk.type === 'finish'), false)
  } finally { globalThis.fetch = original }
})

test('官方组合准入拒绝：关闭思考的搜索和本地工具组合保留明确原因，不暗中切换模式', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  let calls = 0
  globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
    message: 'tools: client tools can only be used together with `deepseek_web_search` in thinking mode' } }), { status: 400 }) }
  try {
    await assert.rejects(async () => { for await (const _ of adapter.stream(researchOptions({}, { tools: [
      { name: 'research_cards', description: '卡片工具', parameters: { type: 'object', properties: {} } },
    ] }))) {} }, error => error.code === 'RESEARCH_CLIENT_TOOL_THINKING_REQUIRED')
    assert.equal(calls, 1, '接口拒绝不擅自开启思考或产生额外付费调用')
  } finally { globalThis.fetch = original; adapter.release('worker') }
})

test('统一低强度：旧开关不能改变思考策略，合并、文档和联网各阶段均保留卡片工具', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  const tools = [{ name: 'research_cards', description: '已有卡片', parameters: { type: 'object', properties: {} } }]
  let calls = 0
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.max_tokens, 393216, '预调研使用官方最大输出')
    assert.deepEqual(body.thinking, { type: 'enabled' })
    assert.deepEqual(body.output_config, { effort: 'low' }, '历史高强度或关闭设置不能覆盖模块策略')
    if (++calls === 3) {
      assert.deepEqual(body.tools.map(tool => tool.name), ['research_cards'])
    } else if (calls === 5) {
      assert.deepEqual(body.tools.map(tool => tool.name), ['research_cards'], '到期收尾保留卡片整理能力，不声明托管联网')
      assert.equal(body.tool_choice, undefined)
    } else {
      assert.deepEqual(body.tools.map(tool => tool.name), ['deepseek_web_search', 'deepseek_read_url', 'research_cards'])
    }
    return stream([3, 5].includes(calls) ? events.filter(event => event.index === undefined || event.index === 3) : events)
  }
  try {
    for (const input of [{ deep: false, effort: 'max' }, { deep: true, effort: 'high' },
      { phase: 'documents', deep: false }, { phase: 'web', deep: false }, { phase: 'finalize', deep: false }]) {
      for await (const _ of adapter.stream(researchOptions({ kind: 'temporary', ...input }, { tools }))) {}
    }
    assert.equal(calls, 5)
  } finally { globalThis.fetch = original; adapter.release('worker') }
})

test('混合工具来源：无引用增量时仍保留实际托管检索来源，不从正文链接制造检索证据', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  globalThis.fetch = async () => stream(events.filter(event => event.delta?.type !== 'citations_delta'))
  try {
    const chunks = []; for await (const chunk of adapter.stream(researchOptions({ deep: true }))) chunks.push(chunk)
    const replay = chunks.at(-1).replayState.response
    assert.equal(replay.citations.length, 0, '结构化引用与检索来源保留各自原始含义')
    assert.equal(replay.retrieved_sources[0].url, 'https://example.com')
    globalThis.fetch = async () => stream(events.filter(event => event.index === undefined || event.index === 3).map(event => event.delta?.type === 'citations_delta'
      ? { ...event, delta: { type: 'text_delta', text: '自行写入https://example.com/fake' } } : event))
    const fabricated = []; for await (const chunk of adapter.stream(researchOptions({ task: 'different-task', deep: true }))) fabricated.push(chunk)
    assert.deepEqual(fabricated.at(-1).replayState.response.retrieved_sources, [], '正文链接不能冒充服务端检索结果')
  } finally { globalThis.fetch = original; adapter.release('worker') }
})

test('联网回退：持久会话中的历史文件不重新加入联网请求，保留文档证据和卡片工具', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  const tools = [{ name: 'research_cards', description: '已有卡片', parameters: { type: 'object', properties: {} } }]
  const history = researchOptions({ task: 'old-task', phase: 'documents', documents: [{ file_id: 'old-file', sha256: 'old', expires: Date.now() + 100000 }] })
  const current = researchOptions({ phase: 'web', query: '文档证据：已有文件结论' }, { tools })
  current.messages.unshift(...history.messages)
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.messages.some(message => message.content.some(block => block.type === 'document')), false)
    assert.match(JSON.stringify(body.messages), /已有文件结论/u)
    assert.deepEqual(body.tools.map(tool => tool.name), ['deepseek_web_search', 'deepseek_read_url', 'research_cards'])
    assert.deepEqual(body.output_config, { effort: 'low' })
    return stream(events)
  }
  try { for await (const _ of adapter.stream(current)) {} }
  finally { globalThis.fetch = original; adapter.release('worker') }
})

test('并行卡片读取：同一轮全部工具结果合并为一条用户消息，保持调用编号配对', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  const tools = [{ name: 'research_cards', description: '已有卡片', parameters: { type: 'object', properties: {} } }]
  const parallel = [ { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    ...['read-one', 'read-two'].flatMap((id, index) => [
      { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'research_cards', input: { action: 'read', id } } },
      { type: 'content_block_stop', index },
    ]), { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' } ]
  let calls = 0
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (++calls === 1) return stream(parallel)
    const results = body.messages.at(-1)
    assert.equal(results.role, 'user')
    assert.deepEqual(results.content.map(block => block.tool_use_id), ['read-one', 'read-two'])
    assert.ok(results.content.every(block => block.type === 'tool_result'))
    return stream(events)
  }
  try {
    const first = []; for await (const chunk of adapter.stream(researchOptions({}, { tools }))) first.push(chunk)
    const next = researchOptions({}, { tools })
    next.messages.push({ role: 'assistant', source: { kind: 'model', provider: 'voice-presearch-deepseek', model: 'deepseek-flash', replayState: first.at(-1).replayState },
      content: first.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block) })
    for (const id of ['read-one', 'read-two']) next.messages.push({ role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id,
      content: [{ type: 'text', text: '{"body":"已读资料"}' }] })
    for await (const _ of adapter.stream(next)) {}
    assert.equal(calls, 2)
  } finally { globalThis.fetch = original; adapter.release('worker') }
})
test('专用适配器：断流拒绝部分结论；明确组合不兼容只报告一次，不在适配器暗中重发', async () => {
  const original = globalThis.fetch, adapter = new ResearchAdapter('https://api.deepseek.com', async () => 'test')
  adapter.sessions.add('worker')
  try {
    globalThis.fetch = async () => stream(events.slice(0, -1))
    await assert.rejects(async () => { for await (const _ of adapter.stream(options())) {} }, /中断/u)
    let calls = 0
    globalThis.fetch = async () => { calls++; return new Response('documents and web search tools not supported together', { status: 400 }) }
    const input = options(); input.messages[0].content[0].text = INPUT_MARKER + JSON.stringify({ version: 1, task: 'job', query: '问', phase: 'combined', documents: [{ file_id: 'file-test' }] })
    await assert.rejects(async () => { for await (const _ of adapter.stream(input)) {} }, /不支持/u)
    assert.equal(adapter.combinedUnsupported.has('worker'), true)
    assert.equal(calls, 1)
  } finally { globalThis.fetch = original }
})
test('公开生命周期：扩展关闭先结算，普通根身份不可被扩展错误破坏', async () => {
  const service = new VoiceSessionContexts(), seen = [], context = { rootId: 'r', root: {}, voiceSessionId: 'v', epoch: 1, workspaceId: 'w', cwd: 'D:\\w' }
  await service.subscribe({ opened: async () => { seen.push('opened') }, closing: async () => { await Promise.resolve(); seen.push('closed') } })
  await service.open(context); await service.close('r', 'replace')
  assert.deepEqual(seen, ['opened', 'closed']); assert.equal(service.current().length, 0)
})

test('根重置同步清空卡片上下文，单纯执行作用域替换保留对话与卡片代理', async () => {
  const store = new ResearchStore(':memory:')
  let cancelled = 0, disposed = 0, oldToolsRemoved = 0, installed = 0
  const handle = { agent: { id: 'private-monitor', session: { header: { parentSession: 'r' } },
    cancel() { cancelled++ }, async whenIdle() {} }, async dispose() { disposed++ } }
  const worker = { ...handle, agent: { ...handle.agent, id: 'private-worker' } }
  const controller = new AbortController()
  const rootCtx = { on() { return () => {} }, systemPrompt: { section() { installed++; return () => {} } },
    tools: { register() { installed++; return () => {} } } }
  const context = { rootId: 'r', root: { id: 'r', session: {}, ctx: rootCtx, options: {} }, voiceSessionId: 'old', epoch: 1, workspaceId: 'w', cwd: 'D:\\w' }
  const service = new PresearchService({ sessionProjections: { snapshot: () => ({ values: {
    subagent: {}, subagentCatalog: [{ id: 'private-monitor' }],
  } }) } }, store, new ResearchAdapter('https://api.deepseek.com', async () => 'test'),
    'https://api.deepseek.com', async () => 'test')
  service.publishCatalog = () => {}
  const resets = []
  service.clearWorker = async (target, notice, _after, context) => { resets.push({ target, notice, context }) }
  const runtime = { context, workers: new Map([['job', worker]]), cardAgents: new Map(),
    running: new Map(), controllers: new Map([['job', controller]]), disposeTools: [() => { oldToolsRemoved++ }],
    closing: false, detached: false, busy: false, pending: 3, evaluated: 1, silent: true, predictionPending: true, predictionAllowed: true }
  service.roots.set('r', runtime)
  store.saveJob(job({ status: 'queued' }))
  try {
    await service.closing(context, 'reset')
    await service.closing(context, 'reset')
    await service.closing(context, 'replace')
    assert.equal(oldToolsRemoved, 1)
    assert.equal(cancelled, 1); assert.equal(disposed, 0); assert.equal(controller.signal.aborted, true)
    assert.equal(resets.length, 0, '关闭阶段先结算，拿到新根代次后再统一提交上下文')
    assert.equal(store.job('job').status, 'cancelled')
    assert.throws(() => service.root('r', 1), /失效/u, '换绑期间拒绝旧根的新操作')
    const next = { ...context, root: { id: 'r', session: {}, ctx: rootCtx, options: {} }, voiceSessionId: 'new', epoch: 2 }
    await service.opened(next)
    assert.equal(service.root('r', 2).context.root, next.root)
    assert.equal(service.root('r', 2).monitor, undefined)
    assert.equal(runtime.workers.get('job'), worker)
    assert.equal(runtime.context, next)
    assert.equal(runtime.detached, false)
    assert.equal(installed, 3)
    assert.equal(cancelled, 1); assert.equal(disposed, 0)
    assert.equal(resets.length, 1)
    assert.deepEqual(new Set(resets.map(item => item.target)), new Set([worker]))
    assert.ok(resets.every(item => item.context.epoch === 2 && item.context.voiceSessionId === 'new'))
    await service.closing(next, 'replace')
    await service.opened({ ...next, root: { ...next.root } })
    assert.equal(resets.length, 1, '同一语音代次的普通执行作用域替换不重复清理上下文')
    assert.throws(() => service.root('r', 1), /失效/u)
    await service.closing(next, 'unload')
    assert.equal(cancelled, 2, '根重置及卸载均结算卡片代理，根代理由桥接持有')
    assert.equal(disposed, 0)
  } finally { store.close() }
})

test('驻留研究角色随根预设换绑预算，同一配置只挂载一次，卸载回收原压缩器', async () => {
  const mounted = [], disposed = [], agent = {}, scope = { role: 'research', context: () => undefined }
  const ctx = { isolate(name) { assert.equal(name, 'compaction'); return { plugin(_engine, config) {
    mounted.push(config.researchContextTokens)
    return { ownerBudget: config.researchContextTokens, async dispose() {
      assert.equal(this.ownerBudget, config.researchContextTokens, '释放器必须保留真实宿主fiber（组件实例）的this归属')
      disposed.push(config.researchContextTokens)
    } }
  } } } }
  const original = { rootContextTokens: 300000, observerContextTokens: 128000, researchContextTokens: 128000, thresholdRatio: 0.8 }
  assert.deepEqual([undefined, 'delegate', 'observer', 'research'].map(role => roleBudget(original, role) * original.thresholdRatio),
    [240000, 240000, 102400, 102400])
  assert.equal(roleBudget({ ...original, rootContextTokens: 90000 }, 'delegate'), 90000)
  assert.equal(roleBudget({ ...original, observerContextTokens: 80000 }, 'observer'), 80000)
  const updated = { ...original, researchContextTokens: 200000 }
  await bindChildCompaction(ctx, agent, original, scope)
  await bindChildCompaction(ctx, agent, original, scope)
  await Promise.all([bindChildCompaction(ctx, agent, updated, scope), bindChildCompaction(ctx, agent, updated, scope)])
  assert.deepEqual(mounted, [128000, 200000])
  assert.deepEqual(disposed, [128000])
  await bindChildCompaction(ctx, agent, undefined, scope)
  assert.deepEqual(disposed, mounted)
})

test('卡片长任务在阶段输入后压缩闭合工具对，保留托管签名；失败只回滚本任务检查点', async () => {
  const session = fixtureSession(SessionId('card-compaction-rollback'))
  const user = (text, source = { kind: 'user' }, options = { surfaceOp: 'append' }) => session.append('user/message', createMessage({
    role: 'user', content: [{ type: 'text', text }], source,
  }), options).seq
  const replace = (startSeq, endSeq, label) => user(label, { kind: 'compact-checkpoint', compactionId: label },
    { surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: session.surface.nodes.slice(session.surface.nodes.indexOf(startSeq), session.surface.nodes.indexOf(endSeq) + 1) })
  const closed = user('上轮已提交结论')
  const baseline = Number(session.seq) - 1
  const input = user(INPUT_MARKER + '{"version":1,"task":"current"}', { kind: 'plugin:asonai-presearch' })
  const source = { kind: 'model', provider: 'voice-presearch-deepseek', model: 'deepseek-flash' }
  const signed = session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createMessage({
    role: 'assistant', content: [{ type: 'text', text: '托管检索证据' }],
    source: { ...source, replayState: { response: { content_blocks: [{ type: 'web_fetch_tool_result', signature: 'keep-signed' }] } } },
  }) }, { surfaceOp: 'append' }).seq
  const callId = 'research-cards-read'
  const call = session.append('assistant/message', { turn: 1, step: 2, stream: [], message: createMessage({
    role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'research_cards', arguments: '{}' }], source,
  }) }, { surfaceOp: 'append' }).seq
  const result = session.append('tool/result', { turn: 1, step: 2, message: createToolResultMessage({ callId,
    content: [{ type: 'text', text: '已完成的本地读取' }], isError: false }) }, { surfaceOp: 'append' }).seq
  assert.deepEqual(cardCompactionRange(session, baseline, closed, result), { start: closed, end: closed })
  const oldCheckpoint = replace(closed, closed, '已提交历史检查点')
  assert.equal(cardCompactionRange(session, baseline, oldCheckpoint, call), undefined, '不能切开未回执的调用')
  assert.deepEqual(cardCompactionRange(session, baseline, oldCheckpoint, result), { start: call, end: result })
  replace(call, result, '本轮暂存检查点')
  assert.ok(session.surface.nodes.includes(input) && session.surface.nodes.includes(signed))
  const service = new PresearchService({ sessions: { flush: async () => true } }, undefined, undefined, '', async () => '')
  await service.clearWorker({ agent: { session, runMaintenance: run => run() } }, '本轮失败，按原卡片继续', baseline)
  const visible = JSON.stringify(session.deriveMessages())
  assert.match(visible, /已提交历史检查点/u)
  assert.doesNotMatch(visible, /本轮暂存检查点|keep-signed|ASONAI_RESEARCH_INPUT/u)
  assert.match(JSON.stringify(session.snapshotEvents()), /keep-signed/u)
})

test('闲置卡片的摘要授权和进行中的联网研究分开结算', async () => {
  const adapter = new ResearchAdapter('https://api.deepseek.com', () => assert.fail('被拒绝的请求不能访问凭据'))
  const rejected = request => assert.rejects(adapter.stream(request).next(), error => error.code === 'RESEARCH_SCOPE_REJECTED')
  adapter.sessions.add('worker')
  await rejected(options({ purpose: 'compaction' }))
  adapter.summarySessions.add('worker')
  adapter.release('worker')
  await rejected(options())
  await rejected(options({ purpose: 'compaction', sessionId: 'another-card' }))
  await rejected(options({ purpose: 'compaction', model: 'another-model' }))
  adapter.summarySessions.delete('worker')
  await rejected(options({ purpose: 'compaction' }))
})

test('私有代理在同一语音边界替换真实模型表面，落盘失败重试不重复清除', async () => {
  const store = new ResearchStore(':memory:')
  const session = fixtureSession(SessionId('monitor-reset'))
  session.append('system/message', { turn: 1, step: 1, message: { id: 'system', role: 'system',
    source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '保留监控系统角色' }] } }, { surfaceOp: 'append' })
  session.append('user/message', { id: 'old', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '监控旧上下文唯一标记' }] }, { surfaceOp: 'append' })
  let flush = false
  const readBoundary = () => session.snapshotEvents().reduce((state, event) => voiceBoundaryProjection.apply(state, event), null)
  const service = new PresearchService({ sessions: { flush: async () => flush },
    sessionProjections: { snapshot: () => ({ values: { voiceSessionBoundary: readBoundary() } }) } },
    store, new ResearchAdapter('https://api.deepseek.com', async () => 'test'), 'https://api.deepseek.com', async () => 'test')
  const handle = { agent: { id: session.id, session, runMaintenance: async run => run() } }
  const context = { rootId: 'root', voiceSessionId: 'voice-new', epoch: 2 }
  try {
    await assert.rejects(service.clearWorker(handle, '仅处理新代次上下文', -1, context), /未落盘/u)
    const seq = session.seq
    flush = true
    await service.clearWorker(handle, '仅处理新代次上下文', -1, context)
    assert.equal(session.seq, seq)
    assert.equal(readBoundary().epoch, 2)
    assert.equal(readBoundary().voice_session_id, 'voice-new')
    assert.ok(!JSON.stringify(session.deriveMessages()).includes('监控旧上下文唯一标记'))
    assert.ok(JSON.stringify(session.deriveMessages()).includes('保留监控系统角色'))
    assert.ok(JSON.stringify(session.snapshotEvents()).includes('监控旧上下文唯一标记'))
  } finally { store.close() }
})

test('研究关闭等待原在途opened，根不被回收且不创建监控模型', async () => {
  const store = new ResearchStore(':memory:')
  let release, begin, removed = 0, created = 0
  const held = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { begin = resolve })
  const rootCtx = { on() { return () => { removed++ } }, systemPrompt: { section() { return () => { removed++ } } },
    tools: { register() { return () => { removed++ } } } }
  const ctx = { agents: { create() { created++; assert.fail('打开根不得创建独立监控模型') } } }
  const service = new PresearchService(ctx, store, new ResearchAdapter('https://api.deepseek.com', async () => 'test'),
    'https://api.deepseek.com', async () => 'test')
  service.publishCatalog = () => {}
  service.archiveSessions = async () => { begin(); await held }
  const context = { rootId: 'r', root: { id: 'r', ctx: rootCtx }, voiceSessionId: 'voice', epoch: 1, workspaceId: 'w' }
  const opening = service.opened(context)
  await started
  let finished = false
  const closing = service.close().then(() => { finished = true })
  await Promise.resolve()
  assert.equal(removed, 4)
  assert.equal(finished, false)
  assert.equal(created, 0)
  await assert.rejects(service.execute('r', 1, 'late', { action: 'list' }), /未启用|失效/u)
  assert.doesNotThrow(() => store.db.prepare('SELECT 1').get())
  release()
  await Promise.all([opening, closing])
  assert.equal(finished, true)
  assert.throws(() => store.db.prepare('SELECT 1'), /not open|closed/u)
})

test('旧关闭设置不阻止根研究，卸载仍撤销路由及原资源', async () => {
  const base = new URL('../../../../.local/tmp/', import.meta.url)
  await mkdir(base, { recursive: true })
  const home = await mkdtemp(join(fileURLToPath(base), 'research-owned-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const cleanups = []
  let subscribed = 0, released = 0, unsubscribed = 0
  const ctx = {
    credentials: {},
    llm: { registerAdapter() { return () => { released++ } } },
    voiceSessionContexts: { async subscribe() { subscribed++; return () => { unsubscribed++ } } },
    webServer: { register() { return () => {} } },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
  }
  try {
    await applyPresearch(ctx, { enabled: { get: () => false }, baseUrl: 'https://api.deepseek.com', credentialRef: 'DEEPSEEK_API_KEY' })
    assert.equal(subscribed, 1, '旧enabled=false（关闭设置）不再停用根研究')
    for (const cleanup of cleanups.reverse()) await cleanup()
    assert.equal(unsubscribed, 1)
    assert.equal(released, 1)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('结果发布后立即同卡续研，等待旧执行器释放授权再派发', async () => {
  const store = new ResearchStore(':memory:')
  const service = new PresearchService({}, store, new ResearchAdapter('https://api.deepseek.com', async () => 'test'),
    'https://api.deepseek.com', async () => 'test')
  store.saveJob(job({ id: 'previous', card: 'same-card', status: 'completed' }))
  store.saveJob(job({ id: 'next', card: 'same-card', status: 'queued' }))
  const rt = { context: { rootId: 'r', epoch: 1 }, closing: false, detached: false,
    running: new Map([['previous', Promise.resolve()]]), controllers: new Map() }
  const started = []
  service.run = async (_rt, task) => {
    started.push(task.id)
    store.saveJob({ ...task, status: 'completed' })
  }
  try {
    service.pump(rt)
    assert.deepEqual(started, [], '旧任务已发布完成但仍在释放句柄，同卡继续保持排队')
    rt.running.delete('previous')
    service.pump(rt)
    await Promise.all(rt.running.values())
    assert.deepEqual(started, ['next'])
  } finally { store.close() }
})

test('冷恢复事件按当前任务状态编号，新中断任务不会被旧回执去重', async () => {
  const store = new ResearchStore(':memory:')
  const service = new PresearchService({}, store, new ResearchAdapter('https://api.deepseek.com', async () => 'test'),
    'https://api.deepseek.com', async () => 'test')
  service.installTools = () => {}
  service.publishCatalog = () => {}
  service.archiveSessions = async () => {}
  const events = []
  const context = { rootId: 'r', root: {}, epoch: 1, voiceSessionId: 'v', workspaceId: 'w',
    async requestEvaluation(source, id) { events.push({ source, id }) } }
  try {
    store.saveJob(job({ id: 'old', status: 'interrupted' }))
    await service.opened(context)
    await service.closing(context, 'replace')
    await service.opened({ ...context, root: {} })
    assert.equal(events[0].id, events[1].id, '同一恢复事实可以幂等重投')
    store.saveJob(job({ id: 'new', status: 'interrupted' }))
    await service.closing(context, 'replace')
    await service.opened({ ...context, root: {} })
    assert.notEqual(events[1].id, events[2].id, '同代次新中断任务具备新的触发身份')
    assert.ok(events.every(event => event.source === 'research_restored'))
  } finally { store.close() }
})

test('文档：图文解析、七日过期、并发上传合并、独立取消、凭据隔离与局部失效', async () => {
  const base = new URL('../../../../.local/cache/tests/', import.meta.url)
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(fileURLToPath(base), 'presearch-files-'))
  await writeFile(join(directory, 'report.pdf'), 'isolated-document-bytes')
  const store = new ResearchStore(':memory:'), shutdown = new AbortController(), cancel = new AbortController()
  let secret = 'one', uploads = 0, release, began
  const started = new Promise(resolveStarted => { began = resolveStarted })
  const held = new Promise(resolveHeld => { release = resolveHeld })
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    uploads++
    assert.equal(init.body.get('purpose'), 'rich_layout_recognition')
    assert.equal(init.body.get('expires_after[seconds]'), String(7 * 86400))
    assert.equal([...init.body.keys()][0], 'purpose')
    began(); await held
    return new Response(JSON.stringify({ id: `owned-${uploads}`, created_at: Math.floor(Date.now() / 1000) }))
  }
  const files = new ResearchFiles(store, 'https://api.deepseek.com', async () => secret, shutdown.signal)
  try {
    const first = files.prepare(['report.pdf'], directory, new AbortController().signal)
    await started
    const second = files.prepare(['report.pdf'], directory, cancel.signal)
    await new Promise(resolveWait => setTimeout(resolveWait, 20))
    cancel.abort(new Error('取消本任务'))
    await assert.rejects(second, /取消/u)
    assert.equal(uploads, 1, '一个调用者取消不重传或中止其他调用者的共享上传')
    release()
    const refs = await first
    assert.equal((await files.prepare(['report.pdf'], directory, new AbortController().signal))[0].file_id, refs[0].file_id)
    await writeFile(join(directory, '..meeting.pdf'), 'isolated-document-bytes')
    const [dotFile] = await files.prepare(['..meeting.pdf'], directory, shutdown.signal)
    assert.equal(dotFile.file_id, refs[0].file_id)
    assert.equal(dotFile.path, join(directory, '..meeting.pdf'))
    assert.equal(uploads, 1)
    assert.ok(refs[0].expires > Date.now() + 6 * 86400_000)
    store.forgetUploads([refs[0].file_id])
    await files.prepare(['report.pdf'], directory, new AbortController().signal)
    assert.equal(uploads, 2)
    secret = 'two'
    await files.prepare(['report.pdf'], directory, new AbortController().signal)
    assert.equal(uploads, 3, '换凭据不能复用别的凭据范围的文件编号')
    const child = join(directory, 'child')
    await mkdir(child)
    await assert.rejects(files.prepare(['../report.pdf'], child, shutdown.signal), /工作区内/u)
  } finally { globalThis.fetch = original; shutdown.abort(); await files.settled(); store.close(); await rm(directory, { recursive: true, force: true }) }
})

test('仅详细调研取消截止，其他卡片沿用原绝对截止，持久输入保持不可变', () => {
  const frozen = Object.freeze({ search_deadline_ms: 30, finalize_deadline_ms: 60, phase:'web', task:'resume' })
  for (const kind of ['temporary','wiki']) assert.equal(researchBudget(frozen,kind),frozen)
  assert.deepEqual(researchBudget(frozen,'detailed'), {phase:'web', task:'resume'})
})

for (const end of ['success','failure','ordinary']) test('运行中发布、通知去重、终态留存 ' + end, async () => {
  const store = new ResearchStore(':memory:'), notices = []
  const voiceAgentTasks = {
    input:()=>({documents:[{path:'说明.txt',file_id:'file-test'}],evidence:{citations:[{url:'https://example.test/prior'}]}}),
    evidence:()=>({citations:[]}),
  }
  const service = new PresearchService({voiceAgentTasks}, store, {checkpoint:()=>({citations:[{url:'https://example.test/a'}]})}, '', async () => '')
  const root = {}, context = {root, rootId:'r', epoch:1, workspaceId:'w', unfinishedResearch:()=>['例外条件'], requestEvaluation:async (...args)=>{ notices.push(args) }}
  service.roots.set('r', {context, workers:new Map([['job',{agent:{}}]]), running:new Map(), controllers:new Map()})
  service.publishCatalog = () => {}
  service.archiveSessions = async () => {}
  service.pump = () => {}
  const task = store.saveJob(job({kind:'detailed', card:'c', status:'running', base_revision:0, first:end==='ordinary'?undefined:'版本'}))
  const update = (id, revision, summary, publish=true) => service.execute('r',1,id,
    {action:'update',id:'c',revision,summary,body:summary+'正文',publish},false,undefined,'c')
  const read = () => service.execute('r',1,'read',{action:'read',id:'c'},true)
  try {
    assert.equal(service.researchQuery(task).includes('优先问题'),end!=='ordinary')
    assert.doesNotMatch(service.researchQuery(task,true), /发布后继续完整目标/u)
    const one = await update('p1',0,'甲')
    assert.equal(one.published,true)
    assert.doesNotMatch(service.researchQuery(task), /优先问题|首版自动通知/u)
    assert.deepEqual(one.card.sources.map(row=>row.file_id ?? row.url),['file-test','https://example.test/prior','https://example.test/a'])
    assert.equal((await read()).summary,'甲')
    assert.equal(store.job(task.id).status,'running')
    await update('p1',0,'甲')
    await update('p2',1,'乙')
    await update('draft',2,'丙',false)
    assert.equal((await read()).body,'乙正文')
    assert.deepEqual(notices.map(n=>n[0]),end==='ordinary'?[]:['research_stage'])
    if (end==='failure') {
      service.applySubmission(task,researchSubmission({summary:'剩余工作失败',body:''},false,[],[],[],'request_failed'))
      assert.equal(store.job(task.id).report.retained_card,'c')
      assert.equal(store.job(task.id).report.retained_revision,2)
      assert.deepEqual(store.job(task.id).report.unfinished,['例外条件'])
      assert.equal((await read()).summary,'乙')
    } else {
      store.complete(task,'最终','完整正文',[])
      assert.equal((await read()).body,'完整正文')
    }
    await service.deliverNotifications(service.roots.get('r'))
    assert.equal(notices.at(-1)[0],end==='failure'?'research_failed':'research_completed')
    assert.equal(store.pendingNotifications('r',1).length,0)
  } finally { store.close() }
})
