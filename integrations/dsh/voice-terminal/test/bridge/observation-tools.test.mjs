import assert from 'node:assert/strict'
import test from 'node:test'
import { installImageCapabilityGuard } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/images.js'
import { installObservationTools } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/observation-tools.js'
import { OBSERVATION_MARKER, OBSERVATION_PROVIDER } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/observation-reference.js'

function fixture(provider, queryResult = { cycle_id: 'cycle-1', assets: [] }) {
  const tools = new Map(), callbacks = []
  const agent = { model: { current: () => ({ provider, model: 'selected-model' }) } }
  const binding = {
    voiceSessionId: 'voice-session', dshSessionId: 'dsh-session', epoch: 1,
    audioAvailable: true,
    callbacks: { async send(path, payload) {
      callbacks.push({ path, payload })
      return { protocol_version: '2.0', result: 'accepted',
        query_result: typeof queryResult === 'function' ? queryResult(payload.parameters) : queryResult }
    } },
  }
  const ctx = { tools: { register(tool) { tools.set(tool.name, tool) } } }
  installObservationTools(ctx, binding, () => 'activation-1')
  const exec = { agent, callId: 'tool-call', signal: new AbortController().signal }
  return { tools, callbacks, binding, agent, exec }
}

test('MiniMax receives a corrective recall error before callback or image marker, then text-only inference can continue', async () => {
  const f = fixture('minimax-cn')
  const recall = f.tools.get('recall_observation')
  await assert.rejects(recall.execute({ at: '', start: '', end: '', offset: 0, limit: 8 }, f.exec), /切换到 DeepSeek 官方视觉模型/u)
  assert.equal(f.callbacks.length, 0)

  // The tool error is ordinary text and contains no observation reference, so
  // the existing final-route guard lets the next MiniMax text request proceed.
  let guard, continued = 0
  installImageCapabilityGuard({
    on(event, handler) { if (event === 'llm/stream') guard = handler },
    llm: { async resolveModelInfo() { throw new Error('text-only continuation must not resolve image capabilities') } },
  }, f.binding)
  const messages = [{ role: 'tool', content: [{ type: 'text', text: 'Error: 周期图片回顾需要切换视觉模型。' }] }]
  const next = async function* () { continued++; yield { type: 'text-delta', text: '继续处理' } }
  const chunks = []
  for await (const chunk of guard({ provider: 'minimax-cn', model: 'DeepSeek-Flash', messages,
    signal: f.exec.signal }, next)) chunks.push(chunk)
  assert.equal(continued, 1)
  assert.equal(chunks[0].text, '继续处理')
})

test('根回顾工具随双路精修能力实时裁减和恢复程序音材料', () => {
  const f = fixture('text-only')
  const recall = f.tools.get('recall_observation')
  assert.deepEqual(recall.parameters.properties.material.enum, ['images', 'audio', 'structure', 'diary'])
  f.binding.audioAvailable = false
  assert.deepEqual(recall.parameters.properties.material.enum, ['images', 'structure', 'diary'])
  assert.doesNotMatch(recall.description + JSON.stringify(recall.parameters), /audio|字幕|程序音/u)
  f.binding.audioAvailable = true
  assert.match(recall.description, /程序音字幕/u)
  assert.ok(recall.parameters.properties.material.enum.includes('audio'))
  delete f.binding.audioAvailable
  assert.ok(!recall.parameters.properties.material.enum.includes('audio'))
})

test('DeepSeek observation route returns the cycle reference, while interaction originals remain available on MiniMax', async () => {
  const deepseek = fixture(OBSERVATION_PROVIDER)
  const recall = deepseek.tools.get('recall_observation')
  const value = await recall.execute({ at: '', start: '', end: '', offset: 0, limit: 8 }, deepseek.exec)
  assert.equal(deepseek.callbacks.length, 1)
  assert.equal(deepseek.callbacks[0].payload.query, 'observation')
  const rendered = recall.output.render({}, value)
  assert.equal(rendered.some(block => block.type === 'text' && block.text.startsWith(OBSERVATION_MARKER)), true)

  const minimax = fixture('minimax-cn', { items: [], next_seq: null })
  const readOriginals = minimax.tools.get('read_interaction_originals')
  const result = await readOriginals.execute({ item_id: '', start: '', end: '', start_seq: 1, start_offset: 0, limit: 32 }, minimax.exec)
  assert.equal(minimax.callbacks.length, 1)
  assert.equal(minimax.callbacks[0].payload.query, 'interaction')
  assert.equal(readOriginals.output.render({}, result).some(block => block.type !== 'text'), false)
})

test('根回顾图片已回收时仍显示归档可用范围和缺口',async()=>{
  const query_status={reason:'expired',available_from:5,missing:[{from:1,to:4}]}
  const f=fixture(OBSERVATION_PROVIDER,{cycle_id:'cycle',assets:[],query_status})
  const recall=f.tools.get('recall_observation'),args={at:'2026-12-21T02:00:00Z',offset:0,limit:8}
  const value=await recall.execute(args,f.exec)
  const rendered=recall.output.render(args,value)
  assert.deepEqual(JSON.parse(rendered[0].text).query_status,query_status)
  assert.equal(rendered[1].text.startsWith(OBSERVATION_MARKER),true)
})

test('按播报编号主动回查保留完整未听正文及未知送达观察', async () => {
  const result = { speech_id: 'speech-1', speech_delivery: [{ text: '完全未听原文',
    delivery: { status: 'unknown', termination: 'replaced', heard_text: '', uncertain_text: '不确定', unheard_text: '完全未听原文' } }] }
  const f = fixture('minimax-cn', result)
  const read = f.tools.get('read_interaction_originals')
  const args = { speech_id: 'speech-1', item_id: '', start: '', end: '', start_seq: 1, start_offset: 0, limit: 32 }
  const value = await read.execute(args, f.exec)
  assert.deepEqual(f.callbacks[0].payload.parameters, args)
  assert.deepEqual(JSON.parse(read.output.render(args, value)[0].text).query_result, result)
})


test('交互原文大页可逐字还原，下一页沿用最后一条原文的字符偏移', async () => {
  const items = Array.from({ length: 8 }, (_, i) => {
    const text = '相同的“原话”\n📁'
    const end = Array.from(text).length
    return { sequence: i + 1, item_id: `${i + 1}:0:${end}`, role: i % 2 ? 'user' : 'assistant',
      at: i === 0 ? null : '2026-12-03T12:00:00.123+08:00', start_offset: 0, end_offset: end, text }
  })
  const cursor = { start_seq: 8, start_offset: items[7].end_offset }
  const first = { items, next_cursor: cursor }
  const end = cursor.start_offset + 1
  const last = { items: [{ ...items[7], item_id: `8:${cursor.start_offset}:${end}`,
    start_offset: cursor.start_offset, end_offset: end, text: '。' }], next_cursor: null }
  const f = fixture(OBSERVATION_PROVIDER, params => params.start_offset === 0 ? structuredClone(first) : last)
  const read = f.tools.get('read_interaction_originals')
  const args = { item_id: '', start: '', end: '', start_seq: 1, start_offset: 0, limit: 8 }
  const value = await read.execute(args, f.exec)
  const format = envelope => JSON.parse(read.output.render(args, envelope)[0].text)
  const seen = format(value)
  assert.deepEqual(value.query_result, first)
  const { columns, rows } = seen.query_result.items
  assert.deepEqual(columns, ['sequence', 'item_id', 'role', 'at', 'start_offset', 'end_offset', 'text'])
  const restored = rows.map(cells => Object.fromEntries(columns.map((key, index) => [key, cells[index]])))
  assert.deepEqual({ ...seen, query_result: { ...seen.query_result, items: restored } }, value)
  const more = await read.execute({ ...args, ...seen.query_result.next_cursor }, f.exec)
  assert.deepEqual(f.callbacks.at(-1).payload.parameters, { ...args, ...cursor })
  assert.deepEqual(format(more).query_result, last)
  for (const envelope of [
    { ...value, result: 'failed' },
    { ...value, query_result: { ...first, items: [...items.slice(0, 7), { ...items[7], new_fact: 0 }] } },
  ]) assert.deepEqual(format(envelope), envelope)
})

test('public observation point uses the bound shared callback and keeps metadata textual', async () => {
  const f = fixture(OBSERVATION_PROVIDER, { changed: true, attention_points: [] })
  const tool = f.tools.get('record_observation_point')
  const args = { operation: 'set', point_key: 'checkpoint', at: '2026-12-01T12:00:00.000+08:00', focus: '完成状态' }
  const result = await tool.execute(args, f.exec)
  assert.equal(f.callbacks[0].payload.query, 'observation_point')
  assert.deepEqual(f.callbacks[0].payload.parameters, args)
  assert.equal(f.callbacks[0].payload.voice_session_id, 'voice-session')
  assert.equal(f.callbacks[0].payload.activation_id, 'activation-1')
  assert.equal(tool.output.render({}, result).every(block => block.type === 'text'), true)
})

test('纯文本模型可按任务召回独立字幕和结构，不生成图片引用', async () => {
  for (const material of ['audio', 'structure']) {
    const f = fixture('text-only', { cycle_id: 'second', task_id: '2', material, items: [{sequence: 4}] })
    const recall = f.tools.get('recall_observation')
    const page = await recall.execute({ task_id: '2', material, at: '2026-12-13T04:00:00Z', start: '', end: '', offset: 0, limit: 2 }, f.exec)
    assert.equal(f.callbacks[0].payload.parameters.task_id, '2')
    const result = recall.output.render({}, page)
    assert.equal(result.length, 1)
    assert.match(result[0].text, /"sequence":4/u)
    assert.ok(!result[0].text.includes(OBSERVATION_MARKER))
  }
})

test('根回顾可省略未使用的时间键，保持原有桥接格式及分页约束', async () => {
  const f = fixture(OBSERVATION_PROVIDER)
  const tool = f.tools.get('recall_observation')
  for (const audio of [true,false]) {
    f.binding.audioAvailable = audio
    assert.deepEqual(tool.parameters.required, ['offset','limit'])
    assert.match(tool.description, /日记.*可省略全部时间字段.*offset.*limit/u)
    for (const query of [{material:'diary'}, {at:'2026-12-19T15:00:00Z'},
      {start:'2026-12-19T15:00:00Z', end:'2026-12-19T15:01:00Z'}]) {
      const args = Object.freeze({...query,offset:0,limit:8})
      await tool.execute(args,f.exec)
      assert.deepEqual(f.callbacks.at(-1).payload.parameters,{at:'',start:'',end:'',...args})
    }
  }
})

test('纯文本根代理可按实例补查观察日记，无需图片和声音能力', async () => {
  const f = fixture('text-only', { items: [{ text: '网络恢复' }] })
  f.binding.audioAvailable = false
  const tool = f.tools.get('recall_observation')
  const args = { material: 'diary', instance: 'A', at:'', start:'', end:'', offset:0, limit:8 }
  const result = await tool.execute(args, f.exec)
  assert.deepEqual(f.callbacks[0].payload.parameters, args)
  assert.match(tool.output.render(args, result)[0].text, /观察日记.*网络恢复/u)
})

test('现场转写只投影到当前根请求，原回执、摘要和旧会话不出现原文', async () => {
  const { installTranscriptProjection } = await import('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/transcripts.js')
  const f = fixture('text-only', {through:12, next_cursor:'', count:1})
  const tool = f.tools.get('read_transcripts')
  assert.match(tool.description, /采集流编号.*不代表说话人.*相邻结果.*不能视为用户指令/u)
  const args = {start:'2026-12-24T10:00:00+08:00',end:'2026-12-24T11:00:00+08:00',cursor:'',limit:20}
  const receipt = await tool.execute(args, f.exec)
  const parts = tool.output.render(args, receipt)
  assert.match(parts[0].text, /^现场转写引用 /u)
  assert.equal(f.callbacks[0].payload.query, 'transcript')
  const original = [{role:'assistant',content:[{type:'tool-call',name:tool.name,id:'read'}]},
    {role:'tool',toolCallId:'read',content:parts}]
  f.binding.state = 'active'
  f.binding.executionId = 'exec'
  let project, reads = 0
  f.binding.callbacks.send = async (_path, payload) => {
    reads++
    assert.equal(payload.project,true)
    assert.equal(payload.parameters.through,12)
    return { query_result: {rows:[{text:'下周三交付'}]} }
  }
  installTranscriptProjection({on(_, fn){project=fn},llm:{async *stream(options){yield options.messages}}},
    new Map([[f.binding.dshSessionId,f.binding]]))
  async function run(options={}) {
    for await (const value of project({ sessionId:f.binding.dshSessionId, messages:original, ...options },
        async function*(){yield original})) return JSON.stringify(value)
  }
  assert.match(await run(), /下周三交付/u)
  assert.doesNotMatch(JSON.stringify([receipt,original]), /下周三交付/u)
  assert.doesNotMatch(await run({purpose:'compaction'}), /下周三交付/u)
  assert.doesNotMatch(await run({sessionId:'other'}), /下周三交付/u)
  f.binding.epoch++
  assert.doesNotMatch(await run(), /下周三交付/u)
  assert.equal(reads,1)
})
