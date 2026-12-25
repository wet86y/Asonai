import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'

/** Keep the real research sessions, provider routing and DSH node replacement; only model outputs are simulated. */
export function researchCompactionProbe() {
  const cardStarted = Promise.withResolvers(), release = Promise.withResolvers()
  const replies = { card: '卡片已核对来源 https://example.com。' }
  const summaries = { monitor: 0, card: 0 }
  const probe = {
    // Outside the probe the ordinary fixture uses its own deterministic usage.
    pressure: undefined,
    manual: new Map(),
    async *manualSummary(options) {
      const target = this.manual.get(options.sessionId)
      assert.ok(JSON.stringify(options.messages).includes(target.tail), '最后一条原文进入本会话的全量摘要')
      target.entered.resolve()
      await target.release
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '本次全量摘要已覆盖末尾。' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    async verifyManual(root, card, compact) {
      const release = Promise.withResolvers()
      const count = agent => agent.session.snapshotEvents().filter(event => event.type === 'compaction/summary').length
      const agents = [root]
      await Promise.all(agents.map(agent => agent.whenIdle()))
      const before = [...agents, card].map(count)
      for (const agent of agents) {
        const tail = '手动压缩末条-' + agent.id
        agent.session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: tail + 'S'.repeat(12_000) }] }, { surfaceOp: 'append' })
        this.manual.set(agent.id, { tail, entered: Promise.withResolvers(), release: release.promise })
      }
      let timer
      const done = compact()
      try {
        await Promise.race([Promise.all([...this.manual.values()].map(target => target.entered.promise)),
          done.then(value => { throw Error('未完成根摘要就返回 ' + JSON.stringify(value)) }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Error('根会话未启动压缩')), 6000) })])
        assert.deepEqual([...agents, card].map(count), before)
        release.resolve()
        const receipt = await done
        assert.deepEqual(receipt.outcomes, { root: 'published', monitor: 'inactive' }, JSON.stringify(receipt))
        assert.deepEqual([...agents, card].map(count), [...before.slice(0, -1).map(value => value + 1), before.at(-1)])
        for (const agent of agents) {
          const messages = JSON.stringify(agent.session.deriveMessages())
          assert.ok(messages.includes('本次全量摘要已覆盖末尾') && !messages.includes(this.manual.get(agent.id).tail))
        }
      } finally { clearTimeout(timer); release.resolve(); this.manual.clear() }
    },
    async *unexpectedSummary(options) {
      summaries.monitor++
      assert.fail('本次研究只应压缩卡片，检测到额外的宿主摘要请求 ' + options.sessionId)
    },
    async cardSummary(body) {
      summaries.card++
      assert.equal(body.tools, undefined)
      assert.deepEqual(body.tool_choice, { type: 'none' })
      assert.equal(body.model, 'deepseek-flash')
      const history = JSON.stringify(body.messages)
      assert.match(history, /卡片独有的旧事实/u)
      assert.doesNotMatch(history, /监控独有的旧事实|卡片保留尾段|当前任务须保留原文/u)
      cardStarted.resolve()
      await release.promise
      const events = [
        { type: 'message_start', message: { role: 'assistant', model: body.model, usage: { input_tokens: 100, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replies.card } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } }, { type: 'message_stop' },
      ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
    },
    async verify(root, worker, card, research, waitTask, idle) {
      const seed = value => worker.session.append('user/message', { id: randomUUID(), role: 'user',
        source: { kind: 'user' }, content: [{ type: 'text', text: value }] }, { surfaceOp: 'append' })
      const count = () => worker.session.snapshotEvents().filter(event => event.type === 'compaction/summary').length
      const round = async () => {
        const before = (await research({ action: 'read', id: card })).value
        const next = await research({ action: 'continue', id: card, revision: before.revision, query: '当前任务须保留原文' })
        const completed = await waitTask(next.value.task.id)
        assert.equal(completed.status, 'completed', JSON.stringify(completed))
      }
      let timer
      try {
        await root.whenIdle()
        seed('卡片独有的旧事实' + 'A'.repeat(16_000))
        seed('卡片保留尾段' + 'B'.repeat(180_000))
        probe.pressure = 180_000
        await round()
        assert.equal(summaries.card, 0)
        probe.pressure = 222_822
        await round()
        await Promise.race([cardStarted.promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('卡片272K预算的80%未启动摘要')), 6000)
        })])
        assert.equal(count(), 0)
        probe.pressure = 100
        release.resolve()
        await tick()
        await round()
        assert.equal(count(), 1)
        const visible = JSON.stringify(worker.session.deriveMessages())
        assert.ok(visible.includes(replies.card) && visible.includes('卡片保留尾段'))
        assert.ok(!visible.includes('卡片独有的旧事实'))
        assert.match(JSON.stringify(worker.session.snapshotEvents()), /卡片独有的旧事实/u)
        assert.equal(summaries.monitor, 0, '没有独立监控摘要')
        await idle()
      } finally { clearTimeout(timer); release.resolve(); probe.pressure = undefined }

    },
  }
  return probe
}
