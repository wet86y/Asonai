import assert from 'node:assert/strict'
import test from 'node:test'
import { installComputerTools } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/computer-tools.js'
import { installMaterialReader } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/material-reader.js'

function fixture() {
  const tools = new Map(), calls = []
  const agent = { id: 'root' }
  const binding = { handle: { agent }, state: 'active', activationId: 'a', dshSessionId: 'd', voiceSessionId: 'v',
    epoch: 1, revision: 2, activationReady: Promise.resolve(), callbacks: { async send(path, value, signal) {
      calls.push({ path, value, signal }); return { status: 'ready', items: [{ id: 'host-real', connected: true }] }
    } } }
  const callback = (path, value, signal) => binding.callbacks.send(path, value, signal)
  const ctx={ tools: { register(tool) { tools.set(tool.name, tool) } } }
  installMaterialReader(ctx,binding,installComputerTools(ctx,binding,callback))
  assert.equal(tools.has('device_list'),false)
  return { tool: tools.get('device_materials'), agent, binding, calls }
}

test('设备列表只由已绑定根代理读取，保留激活及取消信号', async () => {
  const f = fixture(), controller = new AbortController()
  const result = await f.tool.execute({action:'list'}, { agent: f.agent, callId: 'call', signal: controller.signal })
  assert.equal(result.items[0].id, 'host-real')
  assert.equal(f.calls[0].path, '/api/internal/dsh-bridge/device.materials')
  assert.equal(f.calls[0].value.activation_id, 'a')
  assert.equal(f.calls[0].signal, controller.signal)
  await assert.rejects(f.tool.execute({action:'list'}, { agent: { id: 'child' }, signal: controller.signal }), /根代理/)
  await assert.rejects(f.tool.execute({action:'list',device_id:'B'}, { agent: f.agent, signal: controller.signal }), /只接受操作字段/)
  assert.equal(f.calls.length, 1)
})

test('请求期间激活变化时丢弃设备结果', async () => {
  const f = fixture()
  f.binding.callbacks.send = async () => { f.binding.activationId = 'b'; return { result: 'accepted', devices: [] } }
  await assert.rejects(f.tool.execute({action:'list'}, { agent: f.agent, signal: new AbortController().signal }), /执行范围已结束/)
})

test('读设备资料期间结束评估仍交付原回执，控制撤销后不能沿用', async () => {
  const f = fixture()
  f.binding.executionId = 'root-scope'
  const read = () => f.tool.execute({action:'list'}, {agent:f.agent, signal:new AbortController().signal})
  f.binding.callbacks.send = async (_, body) => {
    assert.equal(body.activation_id, 'root-scope')
    delete f.binding.activationId
    return {status:'ready', items:[{id:'server'}]}
  }
  assert.equal((await read()).items[0].id, 'server')
  f.binding.callbacks.send = async () => {
    f.binding.executionId = 'revoked-scope'
    return {status:'ready', items:[]}
  }
  await assert.rejects(read, /执行范围已结束/)
})

test('缺少已绑定根代理时不能以空身份调用', async () => {
  const f = fixture()
  f.binding.handle = undefined
  await assert.rejects(f.tool.execute({action:'list'}, { signal: new AbortController().signal }), /根代理/)
  assert.equal(f.calls.length, 0)
})
