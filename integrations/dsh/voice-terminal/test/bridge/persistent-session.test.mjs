import { fixtureSession } from '../session-fixture.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { dependencyManifest } from '../bundle-paths.mjs'
import { randomUUID } from 'node:crypto'

process.env.VOICE_DSH_BRIDGE_TOKEN = 'isolated-persistent-session'
const build = '../../../../../.local/build/dsh/bundles/voice-terminal-test'
const require = createRequire(dependencyManifest)
const { SessionId } = require('@deepseek-ai/dsh-session')
const { createBridgeRoute } = await import(`${build}/lib/bridge/http.js`)
const { voiceBoundaryProjection } = await import(`${build}/lib/bridge/session-lifecycle.js`)
const { voiceContextProjection } = await import(`${build}/lib/bridge/image-history.js`)
const { voiceScope, toolResultWakeEnabled } = await import(`${build}/lib/shared/voice-scope.js`)
const { markPrivateResearchAgent } = await import(`${build}/lib/shared/voice-session-context.js`)
const { ScreenWorker, observationModel, ObservationModelUnavailable } = await import(`${build}/lib/bridge/screen-worker.js`)
const { TOKEN } = await import(`${build}/lib/shared/protocol.js`)
const { installManagedInstructions, MANAGED_INSTRUCTIONS } = await import(`${build}/lib/bridge/managed-instructions.js`)

function fixture({ empty = false } = {}) {
  let session = fixtureSession(SessionId('dsh'))
  if (!empty) session.append('system/message', { turn: 1, step: 1, message: {
    id: 'system', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '保留系统指令' }],
  } }, { surfaceOp: 'append' })
  let flush = true, missing = false, statError, creates = 0, beforeMaintenance, disposed = 0, resumeError, descendants = [], storedHeader
  const agentsById = new Map()
  const archived = [], bindings = new Map()
  const agent = { get session() { return session }, status: 'idle',
    inject(message) {
      if (empty) {
        session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] })
        return
      }
      session.append('user/message', message, { surfaceOp: 'append' })
    },
    cancel(_cause, { keepInbox = false } = {}) {
      if (empty && !keepInbox && this.inbox.nextStep.length) session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, removedCount: this.inbox.nextStep.length, inserted: [], outcome: 'canceled',
      })
    }, whenIdle: async () => {}, runMaintenance: async task => {
      await beforeMaintenance?.()
      return task(new AbortController().signal)
    },
    inbox: {
      get nextStep() {
        return session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced' && event.data.target === 'next-step')
          .reduce((items, event) => items.toSpliced(event.data.start, event.data.removedCount ?? 0, ...event.data.inserted), [])
      },
      nextTurn: [],
      replace(id, message) {
        const start = this.nextStep.findIndex(item => item.id === id)
        if (start < 0) return false
        session.append('agent/inbox/spliced', { target: 'next-step', start, removedCount: 1, inserted: [message] })
        return true
      },
      remove(id) {
        const start = this.nextStep.findIndex(item => item.id === id)
        if (start < 0) return false
        session.append('agent/inbox/spliced', { target: 'next-step', start, removedCount: 1, inserted: [] })
        return true
      },
    } }
  const handle = { agent, async dispose() { disposed++ } }
  const workspace = { id: 'workspace', path: process.cwd(), status: async () => 'ok', attachSession: async () => {} }
  const ctx = {
    agents: { get: id => agentsById.get(id), create: async () => { creates++; return handle }, resume: async () => {
      if (resumeError) throw resumeError
      return handle
    } },
    agentPresets: { resolve: async () => ({ id: 'shadow-agent' }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
    sessionTitle: { rename() {} }, sessions: { flush: async () => flush },
    voiceProjections: {
      boundary: { stateOf: () => session.snapshotEvents().reduce((state, event) => voiceBoundaryProjection.apply(state, event), null) },
      context: { stateOf: () => session.snapshotEvents().reduce((state, event) => voiceContextProjection.apply(state, event), voiceContextProjection.init()) },
    },
    workspaceRegistry: { archivedSessionIds: archived, resolveByPath: async () => workspace,
      archiveSession: async id => { if (!archived.includes(id)) archived.push(id) } },
    get: key => key === 'subagents' ? { listDescendants: async () => descendants } : key === 'sessionPersistence' ? { stat: async () => {
      if (statError) throw statError
      return missing ? undefined : { header: storedHeader ?? session.header }
    } } : undefined,
  }
  const route = createBridgeRoute(ctx, { routePrefix: '/bridge', maxBodyBytes: 1000000 }, bindings,
    Promise.resolve({ settings: { get: () => ({}), update: async () => {} } }), () => undefined)
  const envelope = extra => ({ protocol_version: '2.0', control_generation: 0, request_id: randomUUID(),
    voice_session_id: 'voice-old', dsh_session_id: 'dsh', epoch: 1, ...extra })
  async function call(path, body = envelope()) {
    const request = { method: 'POST', url: `/bridge/${path}`,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
    const response = { statusCode: 200, setHeader() {}, end(value) { this.body = JSON.parse(value) } }
    await route.handler(request, response)
    return response
  }
  return { agent, bindings, archived, envelope, call, creates: () => creates, disposed: () => disposed,
    setFlush(value) { flush = value }, setMissing() { missing = true }, setStatError(error) { statError = error },
    beforeMaintenance(action) { beforeMaintenance = action },
    setResumeError(error) { resumeError = error },
    setDescendants(value) { descendants = value },
    setStoredHeader(value) { storedHeader = value },
    addAgent(value) { agentsById.set(value.id, value) },
    restore() { session = fixtureSession(session.id, JSON.parse(JSON.stringify(session.snapshotEvents())), session.header) } }
}

test('版本切换的旧根冷退役只归档持久会话及其后代，不恢复执行', async () => {
  const f = fixture()
  const rootId = 'voice-shadow-00000000-0000-4000-8000-000000000001'
  f.setStoredHeader({ agentPreset: 'shadow-agent' })
  f.setResumeError(new Error('旧代理不可恢复'))
  f.setDescendants([{ id: SessionId('old-child') }])
  const envelope = f.envelope({ dsh_session_id: rootId, voice_session_id: 'conversation-old', archive_only: true })
  assert.equal((await f.call('session.retire', envelope)).body.result, 'accepted')
  assert.equal((await f.call('session.retire', envelope)).body.result, 'duplicate')
  assert.deepEqual(f.archived, ['old-child', rootId])
  assert.equal(f.creates(), 0)
  assert.equal(f.bindings.size, 0)
  assert.equal(f.agent.session.snapshotEvents().filter(event => event.type === 'user/message').length, 0)

  const foreign = fixture()
  foreign.setStoredHeader({ agentPreset: 'ordinary-agent' })
  assert.equal((await foreign.call('session.retire', envelope)).body.result, 'conflict')
  assert.deepEqual(foreign.archived, [])
})

test('首次推理前重置只保存持久边界，系统头仍是首个模型节点', async () => {
  const f = fixture({ empty: true })
  assert.equal((await f.call('session.open')).body.result, 'accepted')
  const body = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  assert.equal((await f.call('session.reset', body)).body.result, 'accepted')
  assert.deepEqual([...f.agent.session.surface.nodes], [])
  const count = () => new Set(f.agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).map(message => message.source.voice_session_boundary?.request_id).filter(Boolean)).size
  assert.equal(count(), 1)
  f.restore()
  f.bindings.clear()
  assert.equal((await f.call('session.resume', f.envelope({ voice_session_id: 'voice-new', epoch: 2 }))).body.result, 'accepted')
  f.agent.session.append('system/message', { turn: 1, step: 1, message: {
    id: 'first-system', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '官方首次系统头' }],
  } }, { surfaceOp: 'append' })
  assert.equal(f.agent.session.eventAt([...f.agent.session.surface.nodes][0]).type, 'system/message')
  assert.equal(count(), 1)
})

test('空交互面重置落盘失败后冷恢复只保留一份边界说明，旧代次拒绝释放句柄', async () => {
  const f = fixture({ empty: true })
  await f.call('session.open')
  f.setFlush(false)
  const reset = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  assert.equal((await f.call('session.reset', reset)).statusCode, 400)
  f.setFlush(true); f.restore(); f.bindings.clear()
  const disposed = f.disposed()
  assert.equal((await f.call('session.resume', f.envelope())).body.result, 'stale')
  assert.equal(f.disposed(), disposed + 1)
  assert.equal((await f.call('session.resume', f.envelope({ voice_session_id: 'voice-new', epoch: 2 }))).body.result, 'accepted')
  const pending = f.agent.inbox.nextStep.filter(message => message.content[0]?.text.startsWith('MANAGED VOICE SHADOW INSTRUCTIONS'))
  assert.equal(pending.length, 1)
  assert.equal(pending[0].source.voice_session_boundary.epoch, 2)
})

test('同一观察代理创建名额跨请求编号独占，重置期间迟到句柄被释放', async t => {
  const f = fixture(); await f.call('session.open')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const close = t.mock.fn()
  const open = t.mock.method(ScreenWorker, 'open', async () => {
    entered.resolve()
    await release.promise
    return { close }
  })
  try {
    const first = f.call('observation.open', f.envelope({ worker_id: 'observer-first' }))
    await entered.promise
    assert.equal((await f.call('observation.open', f.envelope({ worker_id: 'observer-first' }))).body.result, 'conflict')
    assert.equal(open.mock.callCount(), 1)
    assert.equal((await f.call('session.reset', f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 }))).body.result, 'accepted')
    release.resolve()
    assert.equal((await first).body.result, 'conflict')
    assert.equal(close.mock.callCount(), 1)
    assert.equal(f.bindings.get('dsh').screenWorkers?.size ?? 0, 0)
  } finally { release.resolve() }
})

test('根实例重建期间重发旧重置请求，观察只可在重建完成后创建', async t => {
  const f = fixture(); await f.call('session.open')
  const reset = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  assert.equal((await f.call('session.reset', reset)).body.result, 'accepted')
  const current = extra => f.envelope({ voice_session_id: 'voice-new', epoch: 2, ...extra })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  f.bindings.get('dsh').contextPort = {
    async closing() { entered.resolve(); await release.promise },
    async opened() {},
  }
  const open = t.mock.method(ScreenWorker, 'open', async () => ({ close: async () => {} }))
  const replacing = f.call('session.cancel', current({ release_runtime: true }))
  try {
    await entered.promise
    assert.equal((await f.call('session.reset', reset)).body.result, 'duplicate')
    const refused = await f.call('observation.open', current({ worker_id: 'observer' }))
    assert.equal(refused.body.result, 'conflict')
    assert.match(refused.body.message, /重建/)
    assert.equal(open.mock.callCount(), 0)
  } finally { release.resolve() }
  assert.equal((await replacing).body.result, 'accepted')
  assert.equal((await f.call('observation.open', current({ worker_id: 'observer' }))).body.result, 'accepted')
  assert.equal(open.mock.callCount(), 1)
})

test('观察请求沿原契约不携带控制代次，使用当前绑定的父实例', async t => {
  const f = fixture(); await f.call('session.open')
  const open = t.mock.method(ScreenWorker, 'open', async () => ({ handle: { agent: { id: 'observer' } } }))
  const body = f.envelope({ worker_id: 'observer' })
  delete body.control_generation
  assert.equal((await f.call('observation.open', body)).body.result, 'accepted')
  assert.equal(open.mock.calls[0].arguments[1], f.agent)
  assert.equal(f.bindings.get('dsh').screenWorkers.get('observer').handle.agent.id, 'observer')
})

test('同会话重置持久替换模型上下文，原始证据保留并按新边界分段导出', async () => {
  const f = fixture()
  assert.equal((await f.call('session.open')).body.result, 'accepted')
  f.agent.inject({ id: 'old-input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '旧正文唯一标记' }] })
  const oldScope = voiceScope(f.agent)
  const body = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  assert.equal((await f.call('session.reset', body)).body.result, 'accepted')
  assert.equal(f.creates(), 1)
  assert.equal(f.disposed(), 1, '释放旧执行作用域及其后台任务')
  assert.equal(f.agent.session.id, 'dsh')
  assert.ok(JSON.stringify(f.agent.session.snapshotEvents()).includes('旧正文唯一标记'))
  assert.ok(!JSON.stringify(f.agent.session.deriveMessages()).includes('旧正文唯一标记'))
  assert.ok(JSON.stringify(f.agent.session.deriveMessages()).includes('保留系统指令'))
  const boundary = f.agent.session.snapshotEvents().reduce((state, event) => voiceBoundaryProjection.apply(state, event), null)
  assert.deepEqual(voiceBoundaryProjection.wire.view(boundary), {
    voice_session_id: 'voice-new', epoch: 2, record_start: boundary.record_start,
  }, '沿原生投影发布界面重置边界，不暴露请求摘要')
  assert.equal(voiceBoundaryProjection.wire.summary, false, '边界不进入普通会话列表摘要')
  assert.deepEqual(oldScope, { voice_session_id: 'voice-old', epoch: 1 })
  assert.deepEqual(voiceScope(f.agent), { voice_session_id: 'voice-new', epoch: 2 })
  const current = extra => f.envelope({ voice_session_id: 'voice-new', epoch: 2, ...extra })
  const exported = await f.call('session.export', current({ export_id: 'segment-new' }))
  assert.ok(exported.body.record_start > 0)
  assert.ok(!JSON.stringify(exported.body.records).includes('旧正文唯一标记'))
  assert.equal(exported.body.record_end - exported.body.record_start, exported.body.total)
  assert.equal((await f.call('wake', f.envelope({ context_revision: 0 }))).body.result, 'not_found')
  f.restore()
  f.bindings.clear()
  assert.equal((await f.call('session.resume', current())).body.result, 'accepted')
  assert.ok(!JSON.stringify(f.agent.session.deriveMessages()).includes('旧正文唯一标记'))
  assert.equal((await f.call('session.export', current({ export_id: 'restored-segment' }))).body.record_start, exported.body.record_start)
})

test('普通旧子会话原生归档，插件持有的私有代理由生命周期统一重置', async () => {
  const f = fixture()
  await f.call('session.open')
  const monitor = { id: 'monitor-child' }
  markPrivateResearchAgent(monitor)
  f.addAgent(monitor)
  f.setDescendants([{ kind: 'child', id: 'ordinary-child' }, { kind: 'child', id: monitor.id }])
  const result = await f.call('session.reset', f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 }))
  assert.equal(result.body.result, 'accepted')
  assert.deepEqual(f.archived, ['ordinary-child'])
})

test('扩展代理未确认上下文重置时不确认成功，同一边界可继续提交', async () => {
  const f = fixture()
  await f.call('session.open')
  let fail = true, opened = 0
  f.bindings.get('dsh').contextPort = { closing: async () => {}, opened: async strict => {
    assert.equal(strict, true); opened++
    if (fail) throw new Error('监控上下文落盘未确认')
  } }
  const body = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  assert.equal((await f.call('session.reset', body)).statusCode, 400)
  assert.equal(f.bindings.get('dsh').state, 'resetting')
  fail = false
  assert.equal((await f.call('session.reset', body)).body.result, 'duplicate')
  assert.equal(f.bindings.get('dsh').state, 'active')
  assert.equal(opened, 2)
  assert.equal(f.agent.session.snapshotEvents().filter(event => event.data?.source?.voice_session_boundary).length, 1)
})

test('上下文替换落盘失败后可重试，同一边界只写一次且重复回执不清除新运行', async () => {
  const f = fixture()
  await f.call('session.open')
  const body = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  f.setFlush(false)
  assert.equal((await f.call('session.reset', body)).statusCode, 400)
  assert.equal(f.bindings.get('dsh').state, 'resetting')
  const count = () => f.agent.session.snapshotEvents().filter(event => event.data?.source?.voice_session_boundary).length
  assert.equal(count(), 1)
  f.setFlush(true)
  assert.equal((await f.call('session.reset', body)).body.result, 'duplicate')
  assert.equal(count(), 1)
  const binding = f.bindings.get('dsh')
  binding.activationId = 'new-activation'
  binding.revision = 10
  assert.equal((await f.call('session.reset', body)).body.result, 'duplicate')
  assert.equal(binding.activationId, 'new-activation')
  assert.equal(binding.revision, 10)
  assert.equal((await f.call('session.reset', { ...body, target_voice_session_id: 'different' })).body.result, 'conflict')
})

test('远端完成重置后进程退出，可按旧身份恢复同一提交而不再次追加边界', async () => {
  const f = fixture()
  await f.call('session.open')
  const body = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  await f.call('session.reset', body)
  f.restore()
  f.bindings.clear()
  assert.equal((await f.call('session.resume', f.envelope({ archive_only: true }))).body.result, 'accepted')
  assert.equal((await f.call('session.reset', body)).body.result, 'duplicate')
  assert.equal(f.bindings.get('dsh').voiceSessionId, 'voice-new')
  assert.equal(f.agent.session.snapshotEvents().filter(event => event.data?.source?.voice_session_boundary).length, 1)
})

test('明确消失和原生归档有独立失效原因，保留归档状态且不自动重建原身份', async () => {
  for (const reason of ['session_missing', 'session_archived']) {
    const f = fixture()
    await f.call('session.open')
    if (reason === 'session_missing') f.setMissing()
    else {
      f.archived.push('dsh')
      assert.equal((await f.call('session.state', f.envelope({ archive_only: true }))).body.result, 'accepted')
    }
    const response = await f.call('session.state')
    assert.equal(response.body.result, 'not_found')
    assert.equal(response.body.reason, reason)
    assert.equal(f.bindings.size, 0)
    assert.equal(f.creates(), 1)
    assert.equal((await f.call('session.resume')).body.reason, reason)
    assert.deepEqual(f.archived, reason === 'session_archived' ? ['dsh'] : [])
  }
})

test('持久记录的读取错误不伪装为会话消失，也不释放原绑定', async () => {
  const f = fixture()
  await f.call('session.open')
  f.setStatError(new Error('记录读取失败'))
  const response = await f.call('session.state')
  assert.equal(response.statusCode, 400)
  assert.equal(response.body.result, 'conflict')
  assert.equal(response.body.reason, undefined)
  assert.equal(f.bindings.size, 1)
})

test('结算期间手动归档时返回明确失效原因，不向原会话写入新上下文边界', async () => {
  const f = fixture()
  await f.call('session.open')
  f.beforeMaintenance(() => f.archived.push('dsh'))
  const response = await f.call('session.reset', f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 }))
  assert.equal(response.body.reason, 'session_archived')
  assert.equal(f.bindings.size, 0)
  assert.equal(f.agent.session.snapshotEvents().filter(event => event.data?.source?.voice_session_boundary).length, 0)
  assert.deepEqual(f.archived, ['dsh'])
})

test('归档准备的执行作用域恢复失败后，可继续原准备请求且成功回执保持幂等', async () => {
  const f = fixture()
  await f.call('session.open')
  const body = f.envelope({ release_runtime: true })
  f.setResumeError(new Error('模拟执行作用域恢复失败'))
  assert.equal((await f.call('session.cancel', body)).statusCode, 400)
  assert.equal(f.bindings.get('dsh').state, 'resetting')
  assert.equal((await f.call('session.state', f.envelope({ archive_only: true }))).body.result, 'accepted')
  f.setResumeError(undefined)
  assert.equal((await f.call('session.cancel', body)).body.result, 'accepted')
  const disposals = f.disposed()
  assert.equal((await f.call('session.cancel', body)).body.result, 'duplicate')
  assert.equal(f.disposed(), disposals)
  assert.equal(f.bindings.get('dsh').runtimePrepared, true)
  assert.equal(f.creates(), 1)
})


test('压缩专用冷恢复只接回已有根，普通输入才激活正式上下文', async () => {
  const f = fixture()
  const managed = () => f.agent.session.snapshotEvents().filter(e => e.type === 'user/message'
    && JSON.stringify(e.data).includes('MANAGED VOICE SHADOW INSTRUCTIONS')).length
  assert.equal((await f.call('session.resume', f.envelope({ compact_only: true }))).body.result, 'accepted')
  assert.equal(managed(), 0)
  assert.equal(typeof f.bindings.get('dsh').resumeForInput, 'function')
  const input = f.envelope({ context_revision: 1, frames: [] })
  const accepted = (await f.call('context.snapshot', input)).body
  assert.equal(accepted.result, 'accepted', JSON.stringify(accepted))
  assert.equal(managed(), 1)
  assert.equal(f.bindings.get('dsh').resumeForInput, undefined)
  assert.equal((await f.call('context.snapshot', input)).body.result, 'duplicate')
  assert.equal(managed(), 1)
})

test('已消费的受管规则在多次冷恢复、普通激活及延迟激活后不再追加', async () => {
  const f = fixture()
  await f.call('session.open')
  const count = () => f.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
    && event.data.content?.[0]?.text?.startsWith('MANAGED VOICE SHADOW INSTRUCTIONS')).length
  assert.equal(count(), 1)
  for (const compact_only of [false, false, true, false]) {
    f.restore(); f.bindings.clear()
    assert.equal((await f.call('session.resume', f.envelope({ compact_only }))).body.result, 'accepted')
    if (compact_only) await f.call('context.snapshot', f.envelope({ context_revision: 1, frames: [] }))
    assert.equal(count(), 1)
  }
  const nodes = [...f.agent.session.surface.nodes].filter(seq => f.agent.session.eventAt(seq).type !== 'system/message')
  f.agent.session.append('user/message', { id: 'summary', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '压缩后没有原规则' }] },
    { surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes })
  f.restore(); f.bindings.clear()
  await f.call('session.resume')
  assert.equal(count(), 2, '原规则离开有效上下文后重新载入；旧原始证据继续保留')
})

test('待领规则重复恢复不改写收件箱，重置说明在消费后仍可识别', async () => {
  const f = fixture({ empty: true })
  await f.call('session.open')
  const pendingWrites = () => f.agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced').length
  const events = pendingWrites()
  f.restore(); f.bindings.clear()
  await f.call('session.resume')
  assert.equal(pendingWrites(), events, '相同待领内容无需再写替换事件')
  const reset = f.envelope({ target_voice_session_id: 'voice-new', target_epoch: 2 })
  await f.call('session.reset', reset)
  const pending = f.agent.inbox.nextStep[0]
  f.agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
  f.agent.session.append('user/message', pending, { surfaceOp: 'append' })
  const ruleEvents = () => f.agent.session.snapshotEvents().filter(event => ['agent/inbox/spliced', 'user/message'].includes(event.type))
  const afterReset = ruleEvents()
  f.restore(); f.bindings.clear()
  await f.call('session.resume', f.envelope({ voice_session_id: 'voice-new', epoch: 2 }))
  assert.deepEqual(ruleEvents(), afterReset, '宿主可追加恢复状态，受管规则及收件箱记录不再追加或改写')
})

test('同绑定压缩后的普通唤醒补回规则，在途认领和空结束检查不新增重复规则或模型步骤', async () => {
  const f = fixture(), wakes = []
  let preStep
  f.agent.ctx = { on(_name, hook) { preStep = hook } }
  f.agent.followup = message => wakes.push(message)
  installManagedInstructions(f.agent)
  await f.call('session.open')
  const nodes = [...f.agent.session.surface.nodes].filter(seq => f.agent.session.eventAt(seq).type !== 'system/message')
  f.agent.session.append('user/message', { id: 'compacted', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '压缩摘要，原规则已离开工作面' }] },
    { surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes })
  const empty = { kind: 'enter', messages: [] }
  assert.equal(await preStep({ agent: f.agent }, async () => empty), empty, '空结束检查不补规则或触发额外推理')
  await f.call('wake', f.envelope({ context_revision: 0, activation_id: 'after-compact' }))
  const decision = await preStep({ agent: f.agent }, async () => ({ kind: 'enter', messages: wakes.splice(0) }))
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0].content[0].text, MANAGED_INSTRUCTIONS)
  const claimed = await preStep({ agent: f.agent }, async () => decision)
  assert.equal(claimed, decision, '已认领尚未提交的规则也视为当前有效')
  const old = { ...decision.messages[0], id: 'claimed-old-version', content: [{ type: 'text', text:
    'MANAGED VOICE SHADOW INSTRUCTIONS\nSource: config/shadow_agent/instructions.md\n\n旧版规则' }] }
  const updated = await preStep({ agent: f.agent }, async () => ({ kind: 'enter', messages: [old] }))
  assert.equal(updated.messages.length, 1)
  assert.equal(updated.messages[0].id, old.id)
  assert.equal(updated.messages[0].source, old.source)
  assert.equal(updated.messages[0].content[0].text, MANAGED_INSTRUCTIONS, '已认领旧版原位升级，不能让旧规则在新版后生效')
  for (const message of decision.messages) f.agent.inject(message)
  await f.call('wake', f.envelope({ context_revision: 0, activation_id: 'again' }))
  const again = await preStep({ agent: f.agent }, async () => ({ kind: 'enter', messages: wakes.splice(0) }))
  assert.equal(again.messages.length, 1, '同绑定再次激活只带本次激活说明')
})

test('不同观察代理允许独立创建和关闭',async t=>{
  const f=fixture()
  await f.call('session.open')
  const closed=[]
  const runs = []
  t.mock.method(ScreenWorker,'open',async (_ctx,_parent,id)=>({handle:{agent:{id}},async close(){closed.push(id)},
    async step(){ runs.push(id); return {checkpoint:id} }, captureRequest(){ return {} }}))
  for (const id of ['one','two']) {
    const response=await f.call('observation.open',f.envelope({worker_id:id}))
    assert.equal(response.body.result,'accepted')
  }
  const state=f.bindings.get('dsh')
  assert.equal(state.screenWorkers.size,2)
  const first = f.envelope({worker_id:'one',step_number:1})
  for (const body of [first, f.envelope({worker_id:'two',step_number:1}), first]) {
    const result = await f.call('observation.step',body)
    assert.equal(result.body.result,body===first && runs.length===2 ? 'duplicate' : 'accepted')
  }
  assert.deepEqual(runs,['one','two'])
  assert.equal((await f.call('observation.close',f.envelope({worker_id:'one'}))).body.result,'accepted')
  assert.deepEqual(closed,['one'])
  assert.equal(state.screenWorkers.get('two').handle.agent.id,'two')
})

test('观察模型只在指定列表内选择，显式强度不被默认低档覆盖',async()=>{
  const seen=[]
  const parent={ctx:{llm:{listModels:async()=>[{id:'DeepSeek-Flash'}],resolveModelInfo:async provider=>{
    seen.push(provider)
    if (provider==='minimax-cn') return {inputModalities:['text'],reasoning:{efforts:[{id:'high'}]}}
    return {inputModalities:['text','image']}
  }}},model:{current:()=>({provider:'minimax-cn',model:'DeepSeek-Flash'})}}
  assert.equal((await observationModel(parent,{strategy:'inherit',effort:'high',requires_images:false})).reasoningEffort,'high')
  await assert.rejects(observationModel(parent,{strategy:'dedicated',candidates:['minimax']}),/没有可用/)
  const result=await observationModel(parent,{strategy:'auto',candidates:['minimax','deepseek']})
  assert.equal(result.provider,'voice-observation-deepseek')
  assert.deepEqual(seen,['minimax-cn','minimax-cn','minimax-cn','voice-observation-deepseek'])
})

test('观察模型切换后缺少图片能力时明确未开始，保留原观察会话', async t => {
  const f = fixture()
  await f.call('session.open')
  const parent = {ctx:{llm:{resolveModelInfo:async()=>({inputModalities:['text']})}},model:{current:()=>({provider:'text-only',model:'text'})}}
  t.mock.method(ScreenWorker,'open',async (_ctx,_parent,id)=>({
    handle:{agent:{id}},async close(){}, captureRequest(){return {}},
    async step(body) {
      const selection = await observationModel(parent,body.model_policy)
      return {checkpoint:selection.model}
    },
  }))
  await assert.rejects(observationModel(parent,{requires_images:true}), ObservationModelUnavailable)
  const worker_id = 'observer'
  await f.call('observation.open',f.envelope({worker_id}))
  const first = await f.call('observation.step',f.envelope({worker_id,step_number:1,model_policy:{requires_images:true}}))
  assert.equal(first.body.result,'not_started')
  assert.equal(first.body.code,'OBSERVATION_MODEL_UNAVAILABLE')
  const second = await f.call('observation.step',f.envelope({worker_id,step_number:2,model_policy:{requires_images:false}}))
  assert.equal(second.body.result,'accepted')
  assert.equal(second.body.decision.checkpoint,'text')
})

test('观察模型按实际图像能力、已配置候选和可用推理档位选择', async () => {
  const deep = 'voice-observation-deepseek'
  const parent = {model:{current:()=>({provider:deep,model:'text',reasoningEffort:'high'})},ctx:{llm:{
    listModels:async()=>[],resolveModelInfo:async(_provider,model)=>model==='text'
      ? {inputModalities:['text']} : {inputModalities:['text','image'],reasoning:{efforts:[{id:'low'}]}},
  }}}
  await assert.rejects(observationModel(parent,{requires_images:true}),ObservationModelUnavailable)
  const text = await observationModel(parent,{requires_images:false})
  assert.equal(text.reasoningEffort,undefined)
  const policy = {strategy:'auto',candidates:['minimax','deepseek'],requires_images:true}
  assert.deepEqual(await observationModel(parent,policy),{provider:deep,model:'deepseek-flash',reasoningEffort:'low'})
  parent.ctx.get=()=>({deepseekConfigured:async()=>false})
  await assert.rejects(observationModel(parent,policy),ObservationModelUnavailable)
})

test('助手关停保留在途任务和未领取输入，原票据仅续办一次，空闲不发消息', async () => {
  const f = fixture({empty:true})
  await f.call('session.open')
  const binding = f.bindings.get('dsh')
  const messages = []
  f.agent.followup = message => messages.push(message)
  const pauseIdle = await f.call('session.pause')
  assert.equal(pauseIdle.body.unfinished, false)
  assert.equal((await f.call('session.continue')).body.result,'accepted')
  assert.equal(messages.length,0)
  f.agent.inject({id:'queued',role:'user',source:{kind:'user'},content:[{type:'text',text:'待办'}]})
  binding.activationId = 'original-run'
  f.agent.status = 'running'
  const pause = f.envelope()
  const paused = await f.call('session.pause',pause)
  assert.equal(paused.body.result,'accepted')
  assert.equal(paused.body.activation_id,'original-run')
  assert.equal(paused.body.unfinished,true)
  assert.equal((await f.call('session.pause',pause)).body.result,'duplicate')
  assert.equal(f.agent.inbox.nextStep[0].id,'queued')
  assert.equal((await f.call('wake')).body.result,'stale')
  assert.equal((await f.call('task.deliver')).body.result,'stale')
  f.agent.status = 'idle'
  const resume = f.envelope({activation_id:'original-run'})
  assert.equal((await f.call('session.continue',resume)).body.result,'accepted')
  assert.equal((await f.call('session.continue',resume)).body.result,'duplicate')
  assert.equal(messages.length,1)
  assert.match(messages[0].content[0].text,/原任务编号/u)
  assert.equal(f.creates(),1)
})

test('关停后清除并重开只解除暂停，不续办旧会话', async () => {
  const f = fixture({empty:true}), messages = []
  f.agent.followup = message => messages.push(message)
  await f.call('session.open')
  await f.call('session.pause')
  await f.call('session.cancel', f.envelope({control_generation:1, release_runtime:true}))
  await f.call('session.reset', f.envelope({control_generation:1,target_voice_session_id:'new',target_epoch:2}))
  const fresh = () => f.envelope({control_generation:1,voice_session_id:'new',epoch:2,context_revision:0})
  assert.equal((await f.call('session.state', fresh())).body.assistant_paused,true)
  assert.equal((await f.call('session.continue', fresh())).body.result,'accepted')
  assert.equal(messages.length,0)
  assert.equal((await f.call('wake',{...fresh(), activation_id:'first'})).body.result,'accepted')
  assert.equal(messages.length,1)
})

for (const path of ['wake','task.deliver']) test('关闭开关期间不派发正在恢复的工作 '+path, async () => {
  const f = fixture({empty:true}), sent = []
  await f.call('session.resume',f.envelope({compact_only:true}))
  const binding = f.bindings.get('dsh')
  f.agent.followup = message => sent.push(message)
  let release, enter
  const started = new Promise(resolve => { enter = resolve })
  binding.contextPort = {opened:async () => { enter(); await new Promise(resolve => { release = resolve }) }}
  const pending = f.call(path,f.envelope({context_revision:0,activation_id:'old',task_id:'t',occurrence_id:'o',text:'定时通知'}))
  await started
  assert.equal((await f.call('session.pause')).body.result,'accepted')
  release()
  assert.equal((await pending).body.result,'stale')
  assert.equal(sent.length,0)
  assert.equal(binding.assistantPaused,true)
})

test('暂停覆盖语音子树，普通会话保持原来的唤起策略', async () => {
  const f = fixture()
  const child = {ctx:{get:()=>({rootOf:()=>f.agent})}}
  await f.call('session.open')
  assert.equal(toolResultWakeEnabled(child),true)
  await f.call('session.pause')
  assert.equal(toolResultWakeEnabled(child),false)
  assert.equal(toolResultWakeEnabled({}),true)
  await f.call('session.continue')
  assert.equal(toolResultWakeEnabled(child),true)
})

test('关停立即受理，原设备迟到释放单独核对，程序只重置一次', async () => {
  const f = fixture()
  await f.call('session.open')
  let release, resets = 0
  f.bindings.get('dsh').resetComputerProgram = () => { resets++; return new Promise(resolve => { release = resolve }) }
  assert.equal((await f.call('session.pause')).body.program_cleanup,'pending')
  assert.equal((await f.call('session.state')).body.program_cleanup,'pending')
  release()
  assert.equal((await f.call('session.state')).body.program_cleanup,'released')
  assert.equal(resets,1)
})
