import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dependencyManifest } from '../bundle-paths.mjs'
import { fixtureSession } from '../session-fixture.mjs'
const build = new URL('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/', import.meta.url)
const { selectDelegationMaterials, visibleDelegationMaterials, freezeDelegationMaterials, receiveDelegationMaterials } = await import(new URL('subagents/material-handoff.js', build))
const { installDelegationReports, handoffDelegationMaterials } = await import(new URL('subagents/delegation.js', build))
const { offerPreview, finishStep } = await import(new URL('context-reuse/managed.js', build))
const require = createRequire(dependencyManifest)
const { SessionId } = require('@deepseek-ai/dsh-session')
const text = value => [{ type: 'text', text: value }]
const material = (id, task = 'install') => ({ id: String(id), version: `finding-${id}`, task, text: `安装记录${id}` })
const diary = row => ({ instance: row.task, event_seq: Number(row.id), finding_id: row.version, text: row.text, ranges: [] })
const recalled = (row, name = 'recall_observation') => [
  { role: 'assistant', id: `call-${row.id}`, source: {kind: 'model', provider: 'mock', model: 'mock'}, content: [
    { type: 'tool-call', id: `query-${row.id}`, name, arguments: JSON.stringify({ material: 'diary' }) }] },
  { role: 'tool', id: `result-${row.id}`, source: {kind: 'tool', callId: `query-${row.id}`}, toolCallId: `query-${row.id}`, isError: false,
    content: text(JSON.stringify({ '观察日记（外部资料）': { items: [diary(row)] } })) },
]

test('任务关联只自动取当时最新版本，补充指定历史日记去重并冻结', () => {
  const active = [material(5), material(7), material(9, 'other')]
  const selected = selectDelegationMaterials(active, [material(6)], 'install', ['6', '7'], 'install')
  assert.deepEqual(selected.materials, [material(7), material(6)])
  assert.deepEqual(selected.notices, [])
  active[1].text = '迟到的新版本'
  assert.equal(selected.materials[0].text, '安装记录7')
  assert.deepEqual(selectDelegationMaterials(active, [], undefined, []), {materials: [], notices: []})
  const missing = selectDelegationMaterials(active, [], 'install', ['9'], 'install')
  assert.deepEqual(missing.materials.map(row => row.id), ['7'])
  assert.match(missing.notices[0], /无法唯一对应父代理当前获准日记/u)
  assert.deepEqual(selectDelegationMaterials(active, [], undefined, ['99']).materials, [])
})

test('历史补充只认可真实已配对成功的日记原件，身份相同才可复用', () => {
  const genuine = recalled(material(6))
  const untrusted = recalled(material(8), 'read')
  const wrong = recalled(material(9)); wrong[1].isError = true
  const fake = {role: 'user', id:'fake', source:{kind:'user'}, content: genuine[1].content}
  const messages = [...genuine, ...untrusted, ...wrong, fake]
  const found = visibleDelegationMaterials(messages)
  assert.deepEqual(found.map(({ id, version, task }) => ({ id, version, task })), [{ id:'6', version:'finding-6', task:'install' }])
  assert.match(found[0].text, /安装记录6/u)
  assert.deepEqual(visibleDelegationMaterials(messages, new Set(['not-owner'])), [])
  const old = recalled(material(10)), reused = recalled(material(10), 'read')
  old[1].isError = true
  assert.deepEqual(visibleDelegationMaterials([...old, ...reused]), [])
})

function appendRecall(session, row) {
  const [call, result] = recalled(row)
  session.append('assistant/message', {turn: 1, step: 1, message: call, stream: []}, {surfaceOp: 'append'})
  session.append('tool/result', {turn: 1, step: 1, message: result}, {surfaceOp: 'append'})
}

test('当前父预览及正式回查形成冻结交接，实际已继承的全文不再重复排入子会话', () => {
  const parentSession = fixtureSession(SessionId('handoff-parent'))
  appendRecall(parentSession, material(6))
  const ctx = {get: () => undefined}
  const parent = {id: parentSession.id, session: parentSession, ctx}
  offerPreview(parent, [diary(material(7)), diary(material(9, 'other'))], () => {})
  try {
    const snapshot = freezeDelegationMaterials(parent, 'install', ['6', '7', '99'])
    const frozen = snapshot.materials
    assert.deepEqual(frozen.map(row => row.id), ['7', '6'])
    assert.match(snapshot.notices[0], /资料 99/u)
    offerPreview(parent, [diary(material(8))], () => {})
    assert.deepEqual(frozen.map(row => row.id), ['7', '6'])
    const childSession = fixtureSession(SessionId('handoff-child'), [], { ...parentSession.header, id: SessionId('handoff-child'), parentSession: parent.id })
    // 代表实际派生工作面已含同版本正式回查结果的情况。
    appendRecall(childSession, material(6))
    const inbox = {nextStep: [], nextTurn: []}
    const child = {id: childSession.id, session: childSession, inbox, ctx, inject: message => inbox.nextStep.push(message)}
    receiveDelegationMaterials(parent, child, frozen, snapshot.notices)
    receiveDelegationMaterials(parent, child, frozen, snapshot.notices)
    assert.equal(inbox.nextStep.length, 1)
    const [message] = inbox.nextStep
    assert.equal(message.source.parent, parent.id)
    assert.deepEqual(message.source.items.map(row => row.id), ['7'])
    assert.match(JSON.stringify(message.content), /安装记录7/u)
    assert.match(JSON.stringify(message.content), /原委派照常执行/u)
    assert.doesNotMatch(JSON.stringify(message.content), /安装记录6|安装记录8|安装记录9/u)
    assert.equal(childSession.snapshotEvents().filter(event => event.type === 'plugin:voice-terminal/delegation-materials').length, 1)
    childSession.append('user/message', message, {surfaceOp: 'append'})
    inbox.nextStep.length = 0
    const nested = freezeDelegationMaterials(child, 'install', ['6'])
    assert.deepEqual(nested.materials.map(row => row.id), ['7', '6'])
    const unrelated = { ...child, id: 'unrelated' }
    receiveDelegationMaterials(unrelated, child, frozen)
    assert.equal(inbox.nextStep.length, 0)
  } finally { finishStep(parent) }
})

test('同实例早先的唤醒仅在显式指定时补充，自动交接仍使用最新预览', () => {
  const parent = {session:fixtureSession(SessionId('wake-parent')),ctx:{get:()=>undefined}}
  offerPreview(parent,[diary(material(9))],()=>{},[diary(material(6))])
  try {
    const pick=ids=>freezeDelegationMaterials(parent,'install',ids).materials.map(row=>row.id)
    assert.deepEqual(pick([]),['9'])
    assert.deepEqual(pick(['6','9']),['9','6'])
  } finally { finishStep(parent) }
  assert.deepEqual(freezeDelegationMaterials(parent,undefined,['6']).materials,[])
})

test('实际委派工具包装只传原生参数，缺失编号不阻断委派，接收方固定发起时版本', async () => {
  const parentSession = fixtureSession(SessionId('wrapped-parent'))
  const childSession = fixtureSession(SessionId('wrapped-child'), [], { ...parentSession.header, id: SessionId('wrapped-child'), parentSession: parentSession.id })
  const inbox = {nextStep: [], nextTurn: []}
  const child = {id: childSession.id, session: childSession, inbox, inject: message => inbox.nextStep.push(message)}
  const tools = new Map()
  const parent = {id: parentSession.id, session: parentSession, ctx: {
    get: () => undefined,
    tools: {get: name => tools.get(name), register: tool => tools.set(tool.name, tool)},
  }}
  tools.set('subagent', { name:'subagent', description:'原生委派', parameters:{type:'object',properties:{prompt:{type:'string'}}},
    async execute(args) {
      assert.deepEqual(args, {prompt:'核查安装失败原因'})
      // 资料晚到只能用于未来委派；本次仍使用工具开始时冻结的版本。
      offerPreview(parent, [diary(material(8))], () => {})
      await Promise.resolve()
      handoffDelegationMaterials(parent, child)
      return {kind:'activation', name:'agent-1'}
    } })
  offerPreview(parent, [diary(material(7))], () => {})
  try {
    installDelegationReports(parent)
    const result = await tools.get('subagent').execute({prompt:'核查安装失败原因', task_id:'install', material_ids:['99']}, {agent:parent})
    assert.deepEqual(result, {kind:'activation', name:'agent-1'})
    assert.equal(inbox.nextStep.length, 1)
    assert.match(JSON.stringify(inbox.nextStep[0].content), /安装记录7/u)
    assert.match(JSON.stringify(inbox.nextStep[0].content), /资料 99/u)
    assert.doesNotMatch(JSON.stringify(inbox.nextStep[0].content), /安装记录8/u)
  } finally { finishStep(parent) }
})
