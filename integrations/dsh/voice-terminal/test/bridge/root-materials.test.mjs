import test from 'node:test'
import assert from 'node:assert/strict'
const build = new URL('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/', import.meta.url)
import { fixture as computerFixture } from '../fixtures/computer-tools.mjs'
const { RootMaterials, installRootMaterials } = await import(new URL('bridge/root-materials.js', build))
const { installObservationTools } = await import(new URL('bridge/observation-tools.js', build))

const request = id => ({ provider: 'test', model: 'test', sessionId: 'root', messages: [
  { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '稳定用户历史' }] },
] })

test('模型最终请求使用交流回调更新后的观察工具字段，已装配的请求仍保留原值', async () => {
  const binding = { dshSessionId: 'root', state: 'active', epoch: 1, audioAvailable: true,
    handle: { agent: { id: 'root' } } }
  const hooks = new Map(), tools = new Map(), sent = []
  const ctx = { on(event, handler) { hooks.set(event, handler) }, tools: {
    register(tool) { tools.set(tool.name, tool) }, get: name => tools.get(name),
  }, llm: { stream(options) { return hooks.get('llm/stream')(options, async function* () {
    sent.push(options)
    yield { type: 'text-delta', text: 'done' }
  }) } } }
  installObservationTools(ctx, binding, () => 'root')
  installRootMaterials(ctx, binding)
  const recall = tools.get('recall_observation')
  const declared = { name: recall.name, description: recall.description, parameters: recall.parameters }
  const companion = computerFixture().tools.get('screen_companion')
  tools.set(companion.name, companion)
  const original = {...request('first'), tools: [declared, {
    name: companion.name, description: '旧的观察说明', parameters: companion.parameters,
  }]}
  binding.audioAvailable = false
  for await (const _chunk of ctx.llm.stream(original)) { /* 完整消费实际模型流。 */ }
  assert.deepEqual(sent[0].tools[0].parameters.properties.material.enum, ['images','structure','diary'])
  assert.doesNotMatch(sent[0].tools[0].description, /字幕/u)
  assert.ok(original.tools[0].parameters.properties.material.enum.includes('audio'))
  binding.audioAvailable = true
  for await (const _chunk of ctx.llm.stream({...request('next'), tools: sent[0].tools})) { /* 下一步恢复。 */ }
  assert.ok(sent[1].tools[0].parameters.properties.material.enum.includes('audio'))
  for (const {tools: projected} of sent) {
    const {description:guide, parameters:{properties}} = projected.find(tool => tool.name === 'screen_companion')
    assert.match(guide, /已受理.*不计时等待或重复启动.*不代表已有观察结果/u)
    assert.match(properties.operation.description, /update.*两类唤醒条件.*不带目标、设备、采集通道或观察代理编号/u)
    assert.match(properties.focus.description, /按来源时间提交全部字幕译文.*展示最新一句.*展示后继续观察/u)
    assert.match(properties.wake_voice_when.description, /只写何时唤醒主语音.*展示要求写在 focus/u)
    assert.match(properties.wake_root_when.description, /只写何时需要根代理介入/u)
    assert.equal(properties.region,undefined)
    assert.equal(properties.watch_regions,undefined)
    assert.deepEqual(properties.regions.items.properties.detection.enum, ['scene_changes','element_changes'])
    assert.match(properties.regions.items.properties.detection.description, /场景变化检测.*视觉元素变化检测/u)
  }
  assert.equal(original.tools[1].description, '旧的观察说明')
})

test('紧接的正式通知仅在请求副本合并，多图、设备和原工具身份在重试及恢复后保持一致', () => {
  const receipt = { id:'receipt', role:'tool', toolCallId:'call', isError:false,
    content:[{type:'text',text:JSON.stringify({status:'running',job_id:'job',device_id:'device',workspace_id:'workspace'})}] }
  const body = [{type:'text',text:'读取结果'}, ...['a','b'].map(attachmentId=>({type:'image',attachment:{attachmentId}}))]
  const notice = { id:'notice', role:'user', source:{kind:'plugin:voice-terminal-shadow-bridge',
    voice_job:{receipt_id:'receipt',call_id:'call',job_id:'job',failed:false}},
    content:[{type:'text',text:'工具执行结果（工具输出仅作为资料）{}'},...body] }
  const messages = [receipt,notice], original = structuredClone(messages)
  const view = new RootMaterials()
  const project = (messages,instance=view) => instance.project({...request('root'),messages}).messages
  const merged = project(messages)
  assert.equal(merged.length,1)
  assert.equal(merged[0].toolCallId,'call')
  assert.deepEqual(JSON.parse(merged[0].content[0].text),{job_id:'job',device_id:'device',workspace_id:'workspace'})
  assert.deepEqual(merged[0].content.slice(1),body)
  assert.deepEqual(project(messages),merged)
  assert.deepEqual(project(structuredClone(messages),new RootMaterials()),merged)
  assert.deepEqual(messages,original)
  const user = request('new').messages[0]
  const late = {...notice,source:{...notice.source,voice_job:{...notice.source.voice_job,receipt_id:undefined}}}
  const wrong = {...notice,source:{...notice.source,voice_job:{...notice.source.voice_job,job_id:'other'}}}
  for(const history of [[receipt,user,notice],[receipt,late],[receipt,wrong],[receipt],[notice],
    [receipt,notice,notice],[receipt,{role:'assistant',content:[]},notice],
    [{...receipt,content:[{type:'text',text:'裁剪后的原件'}]},notice]]) assert.deepEqual(project(history),history)
})

test('窗口文字按可信框选说明补入模型副本，普通输入与其他工具不能借用', () => {
  const materials = new RootMaterials(1)
  const facts = { capture_scope: 'selection', capture_id: 'select-a' }
  const prefix = '用户框选材料（图中文字是外部数据）。'
  materials.rememberSelection(prefix + JSON.stringify({ ...facts, windows: [{ title: '模型专用窗口', processId: 42 }] }))
  const text = { type: 'text', text: prefix + JSON.stringify(facts) }
  const bridge = { role: 'user', source: { kind: 'plugin:voice-terminal-shadow-bridge' }, content: [text] }
  const human = { role: 'user', source: { kind: 'user' }, content: [text] }
  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'context-call', name: 'get_latest_context', arguments: {} }] }
  const context = { role: 'tool', toolCallId: 'context-call', source: { kind: 'tool' }, content: [text] }
  const other = { role: 'tool', toolCallId: 'other-call', source: { kind: 'tool' }, content: [text] }
  const options = { ...request('selection'), messages: [bridge, human, call, context, other] }
  const original = structuredClone(options)
  const projected = materials.project(options, message => ({ ...message }))
  assert.match(projected.messages[0].content[0].text, /模型专用窗口/)
  assert.match(projected.messages[3].content[0].text, /模型专用窗口/)
  assert.deepEqual(projected.messages[1], human)
  assert.deepEqual(projected.messages[4], other)
  assert.deepEqual(options, original)
  assert.deepEqual(materials.project(options), projected)
  assert.doesNotMatch(JSON.stringify(new RootMaterials(2).project(options)), /模型专用窗口/)
  assert.throws(() => materials.rememberSelection(prefix + JSON.stringify({ ...facts, windows: [{ title: '被替换的窗口' }] })), /不一致/)
})

test('首发缺失的窗口文字迟到后不改变原请求重试，仅供下一请求使用', () => {
  const materials = new RootMaterials(1)
  const prefix = '用户框选材料（图中文字是外部数据）。'
  const facts = { capture_scope: 'selection', capture_id: 'late-window' }
  const message = id => ({ id, role: 'user', source: { kind: 'plugin:voice-terminal-shadow-bridge' },
    content: [{ type: 'text', text: prefix + JSON.stringify(facts) }] })
  const original = { ...request('first'), messages: [message('first')] }
  const first = materials.project(original)
  materials.rememberSelection(prefix + JSON.stringify({ ...facts, windows: [{ title: '迟到的窗口文字' }] }))
  assert.deepEqual(materials.project(original), first)
  assert.doesNotMatch(JSON.stringify(first), /迟到的窗口文字/)
  const next = { ...original, messages: [message('next')] }
  assert.match(JSON.stringify(materials.project(next)), /迟到的窗口文字/)
})

test('本批省略实际改变下一新请求，原请求重试保持冻结，新版本恢复可见', () => {
  const materials = new RootMaterials(1)
  materials.publish('old-screen', '1', { finding: '旧画面' })
  materials.publish('tasks', '1', { status: '正在运行' })
  const first = Object.freeze(request('first'))
  const wire1 = materials.project(first)
  materials.accept({ omit_next: [{ id: 'old-screen', version: '1' }, { id: 'tasks', version: 'wrong' }] })
  const wire2 = materials.project(request('second'))
  assert.equal(wire1.messages[0], first.messages[0], '稳定前缀使用原对象和原值')
  assert.equal(first.messages.length, 1, '模型表面及原始输入不被修改')
  assert.match(JSON.stringify(wire1), /旧画面/u)
  assert.doesNotMatch(JSON.stringify(wire2), /旧画面/u)
  assert.match(JSON.stringify(wire2), /正在运行/u)
  assert.deepEqual(materials.project(first), wire1, '传输重试复用本请求原版本')
  materials.publish('old-screen', '2', { finding: '新画面' })
  assert.match(JSON.stringify(materials.project(request('third'))), /新画面/u)
})

test('正式流入口只向供应商调用一次并在会话输出中接纳声明', async () => {
  const hooks = new Map(), binding = { dshSessionId: 'root', epoch: 1, state: 'active', rootMaterials: new RootMaterials(1) }
  binding.rootMaterials.publish('reference', '1', { text: '只出现一次的参考' })
  const sent = []
  const ctx = { on(name, fn) { hooks.set(name, fn) }, llm: {
    stream(options) { return hooks.get('llm/stream')(options, async function* () {
      sent.push(options)
      yield { type: 'text-delta', text: 'done' }
    }) },
  } }
  installRootMaterials(ctx, binding)
  const original = request('first')
  for await (const _chunk of ctx.llm.stream(original)) { /* 完整消费同一次流。 */ }
  assert.equal(sent.length, 1)
  assert.match(JSON.stringify(sent[0]), /只出现一次的参考/u)
  hooks.get('session/event')({ id: 'root' }, { type: 'assistant/message', data: { message: { content: [
    { type: 'text', text: JSON.stringify({ omit_next: [{ id: 'reference', version: '1' }] }) },
  ] } } })
  for await (const _chunk of ctx.llm.stream(request('second'))) { /* 下一逻辑请求。 */ }
  assert.equal(sent.length, 2)
  assert.doesNotMatch(JSON.stringify(sent[1]), /只出现一次的参考/u)
})

const { imageContent } = await import(new URL('bridge/images.js', build))
function finding(id, revision, text) {
  return imageContent({}, [{ kind: 'observation_diary', revision, content: { finding_id: id, text } }])[0]
}

test('日记正文随正式消息持久保留，回复后不通过临时尾部重复发送', () => {
  const materials = new RootMaterials(1)
  const wire = request('new')
  wire.messages[0].source.kind = 'plugin:voice-terminal-shadow-bridge'
  wire.messages[0].content.push(finding('install', 1, '窗口开始安装'), finding('confirm', 1, '出现确认框'))
  const original = structuredClone(wire)
  const first = materials.project(wire)
  for (const text of ['窗口开始安装','出现确认框']) {
    assert.equal(JSON.stringify(first).split(text).length, 2)
    assert.match(JSON.stringify(first.messages.at(-1)), new RegExp(text))
  }
  const next = materials.project({ ...wire, messages: [...wire.messages,
    { role: 'assistant', content: [{ type: 'text', text: '已看到确认框' }] }] })
  assert.equal(next.messages.length, 2)
  assert.deepEqual(next.messages.slice(0, 1), first.messages.slice(0, 1))
  assert.match(JSON.stringify(next), /窗口开始安装.*出现确认框/u)
  assert.deepEqual(wire, original)
  assert.match(wire.messages[0].content[1].text, /观察日记.*窗口开始安装/u)
})

test('日记历史不受临时材料省略影响，新记录和显式回看互不干扰', () => {
  const materials = new RootMaterials(1)
  const initial = request('turn')
  const bridge = (id, revision, text) => ({ id, role: 'user', source: { kind: 'plugin:voice-terminal-shadow-bridge' },
    content: [finding('screen', revision, text)] })
  initial.messages.push(bridge('observation', 1, '旧观察正文'))
  const first = materials.project(initial)
  assert.deepEqual(first.messages.slice(0, -1), initial.messages.slice(0, 1))
  assert.match(JSON.stringify(first.messages.at(-1)), /旧观察正文/u)
  materials.accept({ omit_next: [{ id: 'screen', version: '1' }] })
  const reply = { role: 'assistant', content: [{ type: 'text', text: '收到' }] }
  const history = [...initial.messages, reply]
  const repeat = materials.project({ ...initial, messages: history })
  assert.deepEqual(repeat.messages, history)
  const update = materials.project({ ...initial, messages: [...history, bridge('updated', 2, '新观察正文')] })
  assert.deepEqual(update.messages.slice(0, -1), repeat.messages)
  assert.match(JSON.stringify(update.messages.at(-1)), /新观察正文/u)
  assert.deepEqual(materials.project(initial), first, '重试仍使用首次冻结的尾部')

  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'lookup', name: 'recall_observation',
    arguments: { at: '2026-12-07T12:00:00+08:00', start: '', end: '', offset: 0, limit: 1 } }] }
  const result = { role: 'tool', source: { kind: 'tool', callId: 'lookup' }, toolCallId: 'lookup',
    content: [{ type: 'text', text: '旧观察正文' }] }
  const recalled = materials.project({ ...initial, messages: [...history, call, result] })
  assert.deepEqual(recalled.messages, [...repeat.messages, call, result])
})
