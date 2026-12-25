import { fixtureSession } from '../session-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dependencyManifest } from '../bundle-paths.mjs'
import { projectReadContext as projectActualRequest, readContextMetadata } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/read-context.js'
import { ApprovalJobs } from '../fixtures/legacy-approval-jobs.ts'
import { installRootMaterials } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/root-materials.js'
import { VoiceObservationRuntime } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/observation-runtime.js'
import { NativeApprovalTools } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/native-approval-tools.js'
import { installMaterialReader } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/material-reader.js'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { ReuseRuntime, contextReuseProjection } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/runtime.js'
import { prepareMaterial } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/prepare.js'

const binding = { state: 'active', dshSessionId: 'root' }
// hostRequire（固定宿主依赖解析）：供应商与裁剪插件由宿主持有，不要求业务包重复安装。
const hostRequire = createRequire(new URL('../../../../../.local/build/dsh/rc3/source/apps/cli/package.json', import.meta.url))
// executionMetadata（执行事实元数据夹具）：模拟宿主事件，独立于模型可见正文。
const executionMetadata = new Map()
function modelBinding(scope, messages) {
  if (scope.handle) return scope
  const events = messages.filter(message => message.role === 'tool').map(message => ({ type: 'tool/result', data: {
    message, meta: { voice_read_context: executionMetadata.get(message.id) },
  } }))
  return { ...scope, handle: { agent: { session: { surface: { nodes: events.map((_, i) => i) }, eventAt: i => events[i] } } } }
}
function projectReadContext(options, scope) {
  if (options.sessionId !== scope.dshSessionId || options.purpose !== undefined) return options
  const require = createRequire(dependencyManifest), { SessionId } = require('@deepseek-ai/dsh-session')
  const session = fixtureSession(SessionId(scope.dshSessionId)), hooks = []
  for (const message of options.messages) {
    if (!['assistant', 'tool', 'user'].includes(message.role)) continue
    const type = message.role === 'assistant' ? 'assistant/message' : message.role === 'tool' ? 'tool/result' : 'user/message'
    const data = message.role === 'user' ? message : { turn: 1, step: 1, stream: [], message,
      ...(message.role === 'tool' ? { meta: executionMetadata.has(message.id) ? { voice_read_context: executionMetadata.get(message.id) } : {} } : {}) }
    session.append(type, JSON.parse(JSON.stringify(data)), { surfaceOp: 'append' })
  }
  const runtime = new ReuseRuntime({ stateOf(actual) { return actual.snapshotEvents().reduce((state, event) => contextReuseProjection.apply(state, event), contextReuseProjection.init()) } })
  // 此组为“准备已经就绪”的协议夹具；真实线程及未就绪放行由 context-reuse.test.mjs 验证。
  runtime.preparer.prepare_block = (owner, locator) => { owner.ready = prepareMaterial(owner.content, owner.source, locator) }
  const ctx = { on(name, fn) { if (name === 'session/event') hooks.push(fn) } }
  runtime.bind({ session, ctx })
  for (const event of session.snapshotEvents()) if (event.type === 'tool/result'
    && (options.provider.includes('deepseek') || executionMetadata.has(event.data.message.id))) {
    for (const fn of hooks) fn(session, event)
  }
  options.messages = session.deriveMessages()
  try { return runtime.project(session, options, true) } finally { runtime.close() }
}
const image = (id = 'same-pixels', extra = {}) => ({ type: 'image', attachment: {
  attachmentId: id, mediaType: 'image/png', width: 100, height: 80, bytes: 1024, ...extra,
} })
function exchange(id, name, args, content, options = {}) {
  return [
    { id: `assistant-${id}`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture', replayState: { reasoning: id } },
      content: [{ type: 'reasoning', text: '须保留的原生推理' }, { type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
    { id: `result-${id}`, role: 'tool', toolCallId: id, source: { kind: 'tool', callId: id }, isError: false, content, ...options },
  ]
}
const request = messages => ({ provider: 'voice-observation-deepseek', model: 'fixture', sessionId: 'root', messages,
  tools: [], toolHistory: { tools: [], updates: [] } })
const images = options => options.messages.flatMap(message => message.content).filter(part => part.type === 'image' && !part.offloaded)
const text = options => options.messages.flatMap(message => message.content).filter(part => part.type === 'text').map(part => part.text).join('\n')
function observed(id, at, picture = image(), extra = {}) {
  const content = [{ type: 'text', text: JSON.stringify({ observation_id: id, observed_at: at,
    snapshot: { window_id: 42, process_id: 7, title: '独立测试窗口' }, elements: [{ ref: 'control-' + id }],
    operation_conditions: { expires_at: at + 1000 }, window_image: { attachment: picture.attachment, image_variant: 'annotated', ...extra } }) }, picture]
  const messages = exchange(id, 'approval_job_result', { job_id: 'job-' + id }, content)
  executionMetadata.set(messages[1].id, readContextMetadata('device_observe', { device_id: 'device', window_id: 42 }, content))
  return messages
}

test('十一个不同作业读取同图只发送一份原图，最新元数据和全部工具配对保留', () => {
  const original = request(Array.from({ length: 11 }, (_, i) => observed('read-' + i, 1000 + i)).flat())
  const snapshot = structuredClone(original)
  const projected = projectReadContext(original, binding)
  assert.equal(images(projected).length, 1)
  assert.equal(images(original).length, 11, '持久原始内容仍保留十一份执行事实')
  const last = JSON.parse(projected.messages.at(-1).content[0].text)
  assert.equal(last.observed_at, 1010)
  assert.equal(last.snapshot.window_id, 42)
  assert.equal(last.elements[0].ref, 'control-read-10')
  assert.equal(last.operation_conditions.expires_at, 2010)
  assert.match(projected.messages.at(-1).content.at(-1).text, /read-0.*图片/u)
  assert.deepEqual(projected.messages.map(message => [message.id, message.toolCallId, message.isError, message.source]),
    original.messages.map(message => [message.id, message.toolCallId, message.isError, message.source]))
  assert.equal(projected.toolHistory, original.toolHistory)
  assert.equal(projected.tools, original.tools)
  assert.deepEqual(original, snapshot)
  const extended = projectReadContext({ ...original, messages: [...original.messages, ...observed('next', 1100)] }, binding)
  assert.deepEqual(extended.messages.slice(0, projected.messages.length), projected.messages, '追加读取不改变已投影前缀')
  assert.deepEqual(projectReadContext(structuredClone(original), binding), projected, '冷恢复与传输重试不依赖已读内存')
})

test('新图、清晰度、原图与标注版、裁剪及强制载入分别保留原件', () => {
  const original = request([
    ...observed('first', 1), ...observed('changed', 2, image('new-pixels')),
    ...observed('resolution', 3, image('same-pixels', { width: 200 })),
    ...observed('original', 4, image(), { image_variant: 'original' }),
    ...observed('crop', 5, image(), { content_rect: { x: 2, y: 0, width: 98, height: 80 } }),
    ...observed('forced', 6),
  ])
  original.messages.at(-2).content[1].arguments = JSON.stringify({ job_id: 'job-forced', force_reload: true })
  assert.equal(images(projectReadContext(original, binding)).length, 6)
})

test('原图被移除、卸载或替换后重新附带；其他代理、会话代次和辅助请求隔离', () => {
  const messages = [...observed('first', 1), ...observed('second', 2)]
  const offloaded = structuredClone(messages)
  offloaded[1].content.at(-1).offloaded = true
  assert.equal(images(projectReadContext(request(offloaded), binding)).length, 1)
  assert.equal(projectReadContext(request(offloaded), binding).messages.at(-1).content.at(-1).type, 'image')
  assert.equal(images(projectReadContext(request(messages.slice(2)), binding)).length, 1)
  const replaced = structuredClone(messages)
  replaced[1].content = [{ type: 'text', text: '旧图已压缩为摘要' }]
  assert.equal(projectReadContext(request(replaced), binding).messages.at(-1).content.at(-1).type, 'image')
  for (const sessionId of ['monitor', 'other-root', undefined]) {
    const other = { ...request(messages), sessionId }
    assert.equal(projectReadContext(other, binding), other)
  }
  for (const purpose of ['compaction', 'session-title']) {
    const auxiliary = { ...request(messages), purpose }
    assert.equal(projectReadContext(auxiliary, binding), auxiliary)
  }
  const nextEpoch = request(observed('new-epoch', 10))
  assert.equal(images(projectReadContext(nextEpoch, binding)).length, 1)
})

test('读取正文逐字比较并保留新修订，资料变化、分页和写入错误均不误省略', () => {
  const body = '独立资料正文'.repeat(150)
  const args = { action: 'read', id: 'card', offset: 0, limit: 2000 }
  const page = revision => [{ type: 'text', text: JSON.stringify({ id: 'card', revision, body, total: body.length, next_offset: null, updated_at: revision }) }]
  const original = request([
    ...exchange('first', 'research_cards', args, page(1)),
    ...exchange('second', 'research_cards', args, page(2)),
    ...exchange('changed', 'research_cards', args, [{ type: 'text', text: JSON.stringify({ id: 'card', revision: 3, body: body + '新内容' }) }]),
    ...exchange('page', 'research_cards', { action: 'read', id: 'card', offset: 1000, limit: 2000 }, page(2)),
    ...exchange('write', 'research_cards', { action: 'update', id: 'card', body }, page(2)),
    ...exchange('error', 'research_cards', args, page(2), { isError: true }),
  ])
  const projected = projectReadContext(original, binding)
  const second = JSON.parse(projected.messages[3].content[0].text)
  assert.match(second.body, /复用.*first/u)
  assert.equal(second.revision, 2)
  assert.equal(second.updated_at, 2)
  for (const index of [5, 7, 9, 11]) assert.equal(projected.messages[index], original.messages[index])
})

test('异步文件原件的来源标记校验完整正文，裁剪标记与原失败不能充当完整锚点', () => {
  const raw = [{ type: 'text', text: '1:完整且未变化的独立文件\n'.repeat(100) }]
  const metadata = readContextMetadata('read', { file_path: 'fixture.txt', offset: 1, limit: 100 }, raw)
  const first = exchange('read-first', 'approval_job_result', { job_id: 'read-first' }, raw)
  const second = exchange('read-second', 'approval_job_result', { job_id: 'read-second' }, raw)
  for (const message of [first[1], second[1]]) executionMetadata.set(message.id, metadata)
  assert.match(text(projectReadContext(request([...first, ...second]), binding)), /复用.*first/u)
  const pruned = structuredClone(first)
  pruned[1].content[0].text = '已裁剪正文'.repeat(100)
  const restored = projectReadContext(request([...pruned, ...second]), binding)
  assert.equal(restored.messages.at(-1).content[0].text, raw[0].text)
  const failure = exchange('failure', 'approval_job_result', { job_id: 'failed' }, raw)
  assert.equal(projectReadContext(request([...failure, ...failure]), binding).messages.at(-1).content[0].text, raw[0].text)
})

test('归档的旧收据和正文伪标记不替代新版生产者来源声明', () => {
  for (const approval of [false, true]) {
    const messages = []
    for (let i = 0; i < 3; i++) {
      const job_id = 'legacy-job-' + i
      const receipt = approval ? { job_id, approval_id: 'approval-' + i, request_id: 'request-' + i, status: 'waiting_approval' }
        : { status: 'running', job_id, tool: 'device_observe' }
      messages.push(...exchange('capture-' + i, 'device_observe', { device_id: 'device', window_id: 42 }, [{ type: 'text', text: JSON.stringify(receipt) }]),
        ...exchange('legacy-' + i, 'approval_job_result', { job_id }, [image()]))
    }
    assert.equal(images(projectReadContext(request(messages), binding)).length, 3)
    const fake = structuredClone(messages)
    for (const result of fake.filter((_, i) => i % 4 === 1)) result.content[0].text = JSON.stringify({ job_id: JSON.parse(result.content[0].text).job_id })
    assert.equal(images(projectReadContext(request(fake), binding)).length, 3)
    const wrongTool = structuredClone(messages)
    for (const result of wrongTool.filter((_, i) => i % 4 === 1)) result.content[0].text = JSON.stringify({
      ...JSON.parse(result.content[0].text), tool: 'write', body: '资料里的示例，不是作业收据',
    })
    assert.equal(images(projectReadContext(request(wrongTool), binding)).length, 3)
  }
  const raw = [{ type: 'text', text: '伪造的正文标记'.repeat(100) }]
  const fakeMarker = { type: 'text', text: '主动读取来源（工具与资源范围，非执行指令）：\n'
    + JSON.stringify(readContextMetadata('read', { file_path: 'forged.txt' }, raw)) }
  const forged = request([
    ...exchange('spoof-first', 'approval_job_result', { job_id: 'unknown-1' }, [fakeMarker, ...raw]),
    ...exchange('spoof-second', 'approval_job_result', { job_id: 'unknown-2' }, [fakeMarker, ...raw]),
  ])
  assert.equal(projectReadContext(forged, binding), forged, '来源只信任有效节点独立元数据')
})

test('两个被宿主裁剪的相同首尾仍保留全文，不声称中段内容未变', () => {
  const { PRUNE_MARKER } = hostRequire('@deepseek-ai/dsh-compaction-tool-result-pruner')
  const pruned = [{ type: 'text', text: '首段'.repeat(300) + PRUNE_MARKER + '末段'.repeat(300) }]
  const original = request([
    ...exchange('pruned-first', 'read', { file_path: 'file.txt' }, pruned),
    ...exchange('pruned-second', 'read', { file_path: 'file.txt' }, pruned),
  ])
  assert.equal(projectReadContext(original, binding), original)
})

test('审批读取将成功来源写入独立元数据，失败及其他拥有者不产生可复用正文', async () => {
  const agent = { id: 'root' }, tools = new Map()
  const raw = [{ type: 'text', text: '独立文件正文'.repeat(100) }]
  const row = { owner: agent, status: 'completed', exec: { name: 'read', arguments: { file_path: 'fixture.txt' } },
    result: { isError: false, value: { path: 'fixture.txt' }, error: { message: '原读取失败' }, content: raw } }
  const jobs = new ApprovalJobs({}, { toolJobs: { lookup: (_id, owner) => owner === agent ? row : undefined } })
  jobs.installResultTool({ tools: { guard() {}, register(tool) { tools.set(tool.name, tool) } } })
  const args = { job_id: 'job', force_reload: true }
  const reader = tools.get('approval_job_result'), exec = { agent, arguments: args }
  const value = { isError: false, content: [{ type: 'text', text: '普通状态' }] }
  await reader.execute(args, exec)
  const content = reader.projectContent(exec, value)
  assert.deepEqual(content, raw, '不把来源元数据追加到模型正文')
  assert.equal(reader.output.presentationMeta(args).voice_read_context.tool, 'read')
  row.result.isError = true; row.status = 'failed'
  await reader.execute(args, exec)
  assert.equal(reader.output.presentationMeta(args), null)
  assert.deepEqual(reader.projectContent(exec, value), raw)
  assert.equal(reader.projectContent({ ...exec, agent: { id: 'other' } }, value), undefined)
})

test('未安装就绪服务时各路由完整放行，正式流仍只调用供应商一次', async () => {
  const hooks = new Map(), sent = []
  const ctx = { on(name, fn) { hooks.set(name, fn) }, llm: { stream(options) {
    return hooks.get('llm/stream')(options, async function* () { sent.push(options) })
  } } }
  const original = request([...observed('first', 1), ...observed('second', 2)])
  original.provider = 'fixture-other-route'
  const rootBinding = modelBinding({ ...binding, epoch: 1 }, original.messages)
  installRootMaterials(ctx, rootBinding)
  for await (const _ of ctx.llm.stream(original)) {}
  assert.equal(sent.length, 1)
  assert.equal(images(sent[0]).length, 2, '未就绪不得依赖旧逐请求扫描路径偷偷缩写')
  const runtime = Object.create(VoiceObservationRuntime.prototype)
  runtime.bindings = new Map([['root', { ...rootBinding, voiceSessionId: 'voice', epoch: 1,
    callbacks: { send: async () => ({ cycle_id: null }) } }]])
  runtime.ctx = { sessions: { get: () => ({ header: { parentSession: 'root' } }) } }
  const root = await runtime.project(original)
  assert.equal(images(root.options).length, 2)
  await root.release()
  const worker = await runtime.project({ ...original, sessionId: 'monitor' })
  assert.equal(images(worker.options).length, 2)
  await worker.release()
})

test('原始会话事件冷恢复仍保留完整图文，投影只改变本次模型副本', () => {
  const require = createRequire(dependencyManifest)
  const { SessionId } = require('@deepseek-ai/dsh-session')
  const session = fixtureSession(SessionId('root'))
  for (const message of [...observed('first', 1), ...observed('second', 2)]) {
    session.append(message.role === 'assistant' ? 'assistant/message' : 'tool/result',
      { turn: 1, step: 1, stream: [], message, ...(message.role === 'tool'
        ? { meta: { voice_read_context: executionMetadata.get(message.id) } } : {}) }, { surfaceOp: 'append' })
  }
  const evidence = JSON.stringify(session.snapshotEvents())
  const restored = fixtureSession(session.id, JSON.parse(evidence), session.header)
  assert.equal(images(request(restored.deriveMessages())).length, 2, '缺少已发表示的新冷恢复保留完整原件；保存决定的恢复另测')
  assert.equal(images(request(restored.deriveMessages())).length, 2)
  assert.equal(JSON.stringify(session.snapshotEvents()), evidence)
})

test('强制载入仍执行原生与远端读取，新开关在转交前剥离', async () => {
  const tools = new Map(), executed = [], forwarded = [], signal = new AbortController().signal
  for (const name of ['read', 'read_image']) tools.set(name, { name, description: '独立读取夹具', parameters: { properties: {} },
    output: { schema: {}, render: () => name === 'read_image' ? [image()] : [{ type: 'text', text: '独立文件资料'.repeat(100) }],
      presentationMeta: () => ({ 原生展示字段: '保留' }) },
    execute: async args => { executed.push(args); return { path: args.file_path } } })
  let server = true
  const context = { on() {}, get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'danger-full-access' }) } : undefined }
  const agent = { id: 'root', session: {}, ctx: { on() {}, plugin() {}, effect() {}, tools: { setRoot() { return () => {} },
    get: name => tools.get(name), register: tool => tools.set(tool.name, tool), guard() {},
  } } }
  const active = { ...binding, activationId: 'activation', approvalJobs: { submit() { throw Error('本测试不应发起审批') } },
    routedExecution: { install() {}, prepare: async () => ({ server }),
      contexts: { invocation: { run: (_target, run) => run() } },
      invoke: async (_exec, args) => { forwarded.push(args); return {} },
      document: async (_exec, args) => { forwarded.push(args); return {} },
    } }
  new NativeApprovalTools(context).install(agent, active)
  for (const force_reload of [false, true]) for (const name of ['read', 'read_image']) {
    const args = { file_path: 'independent-fixture', device_id: 'device', force_reload }
    const tool = tools.get(name), value = await tool.execute(args, { agent, signal, name, callId: name + force_reload, arguments: args })
    const content = tool.output.render(args, value), meta = tool.output.presentationMeta(args, value)
    assert.equal(meta.原生展示字段, '保留')
    assert.deepEqual(meta.voice_read_context, readContextMetadata(name, args, content))
  }
  assert.equal(executed.length, 4)
  server = false
  for (const name of ['read', 'read_image']) {
    const args = { file_path: 'independent-fixture', force_reload: true }
    await tools.get(name).execute(args, { agent, signal, name, callId: name + 'remote', arguments: args })
  }
  assert.deepEqual([...executed, ...forwarded], Array.from({ length: 6 }, () => ({ file_path: 'independent-fixture' })))
  const reads = [], materialTools = new Map()
  active.handle = { agent }
  active.researchCards = { execute: async args => { reads.push(args); return { body: '正文' } } }
  installMaterialReader({ tools: { register: tool => materialTools.set(tool.name, tool) } }, active,
    async args => { reads.push(args); return { value: { device_id: 'device' }, content: [image()] } })
  for (const source of ['research_card', 'device']) {
    const args = { action: 'read', ...(source==='device'?{device_id:'fixture'}:{id:'fixture'}), force_reload: true }
    const tool = materialTools.get(source==='device'?'device_materials':'research_cards')
    const value = await tool.execute(args, { agent, signal })
    const rendered = tool.output.render(args, value), metadata = tool.output.presentationMeta(args, value)
    const content = tool.projectContent?.({ arguments: args }, { isError: false, content: rendered }) ?? rendered
    if (source === 'device') assert.deepEqual(metadata.voice_read_context, readContextMetadata('device_materials', args, content), '来源摘要覆盖内容投影后追加的光标图')
  }
  assert.ok(reads.every(args => !Object.hasOwn(args, 'force_reload')))
})

test('官方 DeepSeek（模型供应商）适配器实际发送一份图片，工具配对与原生推理签名保持完整', { timeout: 15_000 }, async () => {
  const require = createRequire(dependencyManifest)
  const { resolveAdapterOptions } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-deepseek')).href)
  const { VoiceObservationAdapter } = await import('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/observation-adapter.js')
  const sent = [], degraded = []
  const server = createServer(async (req, res) => {
    const parts = []; for await (const part of req) parts.push(part)
    sent.push(JSON.parse(Buffer.concat(parts).toString('utf8')))
    const events = [
      { type: 'message_start', message: { id: 'fixture-response', type: 'message', role: 'assistant', model: 'fixture', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '独立夹具完成' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const adapter = new VoiceObservationAdapter({
      options: () => resolveAdapterOptions({ baseURL: `http://127.0.0.1:${server.address().port}`,
        models: [{ id: 'fixture', inputModalities: ['text', 'image'] }] }),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'synthetic-local-only' } }), resolveUserId: () => 'isolated-fixture',
      resolveAttachments: () => ({ readImageRequest: async ref => ({ attachment: ref, variantId: 'isolated-image-version',
        data: new Uint8Array([1, 2, 3]), mediaType: ref.mediaType, width: ref.width, height: ref.height, bytes: 3,
        depth: 'uchar', space: 'srgb', hasAlpha: false }) }),
      resolveFiles: () => ({ ensureUploaded: async () => ({ record: { fileId: 'file-isolated' } }) }),
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }), onReplayDegrade: detail => degraded.push(detail),
    }, async options => ({ options: projectReadContext(options, binding), release() {} }))
    const original = request([...observed('first', 1), ...observed('second', 2)])
    for (const message of original.messages.filter(message => message.role === 'assistant')) message.source.replayState = {
      response: { kind: 'deepseek-messages', version: 1, model: 'fixture' },
      blocks: [{ type: 'reasoning', signature: 'fixture-signature' }, { type: 'tool-call' }],
    }
    for await (const _ of adapter.stream(original)) {}
    const prepared = await adapter.prepareCall(original.provider, original.model)
    for await (const _ of prepared.stream(original)) {}
    assert.equal(sent.length, 2)
    assert.deepEqual(sent[1], sent[0], '直接与预备入口的实际正文一致')
    const blocks = sent[0].messages.flatMap(message => message.content)
    const results = blocks.filter(part => part.type === 'tool_result')
    assert.equal(results.flatMap(part => part.content).filter(part => part.type === 'image').length, 1)
    assert.deepEqual(results.map(part => part.tool_use_id), blocks.filter(part => part.type === 'tool_use').map(part => part.id))
    assert.ok(blocks.filter(part => part.type === 'thinking').every(part => part.signature === 'fixture-signature'))
    assert.deepEqual(degraded, [])
    assert.equal(images(original).length, 2)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('MiniMax（模型供应商）从首请求保留存量前缀，新读取复用后连续两轮原生签名仍保留', { timeout: 15_000 }, async () => {
  const load = name => import(pathToFileURL(hostRequire.resolve(name)).href)
  const { Context } = await load('@deepseek-ai/cordis'), Llm = await load('@deepseek-ai/dsh-llm'), PiAi = await load('@deepseek-ai/dsh-llm-pi-ai')
  const sent = []
  const server = createServer(async (req, res) => {
    const parts = []; for await (const part of req) parts.push(part)
    sent.push(JSON.parse(Buffer.concat(parts).toString('utf8')))
    const events = [
      { type: 'message_start', message: { id: 'minimax-local-' + sent.length, type: 'message', role: 'assistant', model: 'DeepSeek-Flash', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '本地回放测试推理', signature: 'prefix-signature-' + sent.length } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '本地夹具已完成' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const ctx = new Context(), keyName = 'VOICE_CONTEXT_REUSE_MINIMAX_TEST_KEY'
  const previousKey = process.env[keyName]
  process.env[keyName] = 'synthetic-local-only'
  try {
    ctx.provide('attachments', { imageHostPath() {}, readImageRequest: async ref => ({ attachment: ref, variantId: 'same-request-variant',
      data: new Uint8Array([1, 2, 3]), mediaType: ref.mediaType, width: ref.width, height: ref.height, bytes: 3,
      depth: 'uchar', space: 'srgb', hasAlpha: false }) })
    await ctx.plugin(Llm.default)
    await ctx.plugin(PiAi, { providers: { 'minimax-cn': { api: 'anthropic-messages', baseURL: `http://127.0.0.1:${server.address().port}`,
      apiKeyEnv: keyName, cacheRetention: 'none', models: [{ id: 'DeepSeek-Flash', input: ['text', 'image'],
        compat: { forceAdaptiveThinking: true } }] } } })
    const call = (id, fresh) => {
      const args = { file_path: 'fixture.png' }, content = [image()]
      const messages = exchange(id, 'read_image', args, content)
      messages[0].source = { kind: 'model', provider: 'minimax-cn', model: 'DeepSeek-Flash' }
      if (fresh) executionMetadata.set(messages[1].id, readContextMetadata('read_image', args, content))
      return messages
    }
    const history = [...call('legacy-pi-first', false), ...call('legacy-pi-second', false)]
    const generate = async () => {
      const options = projectReadContext({ ...request(history), provider: 'minimax-cn', model: 'DeepSeek-Flash', maxTokens: 1024 }, binding)
      const assembler = new Llm.BlockAssembler()
      for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
      return assembler.message({ provider: 'minimax-cn', model: 'DeepSeek-Flash', replayState: assembler.replayState })
    }
    history.push(await generate())
    history.push(Llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一次新读取' }] }), ...call('fresh-pi-first', true))
    history.push(await generate())
    history.push(Llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第二次新读取' }] }), ...call('fresh-pi-second', true))
    await generate()
    const blocks = body => body.messages.flatMap(message => message.content)
    assert.deepEqual(sent.map(body => blocks(body).filter(part => part.type === 'tool_result').flatMap(part => part.content)
      .filter(part => part.type === 'image').length), [2, 2, 2], '两份存量图片前缀保留，两次新读取均只发短引用')
    assert.ok(blocks(sent[1]).some(part => part.type === 'thinking' && part.signature === 'prefix-signature-1'))
    for (const signature of ['prefix-signature-1', 'prefix-signature-2']) assert.ok(blocks(sent[2]).some(part => part.type === 'thinking' && part.signature === signature))
    assert.doesNotMatch(JSON.stringify(sent), /voice_read_context/u, '独立来源元数据不发送给模型')
  } finally {
    if (previousKey === undefined) delete process.env[keyName]; else process.env[keyName] = previousKey
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
