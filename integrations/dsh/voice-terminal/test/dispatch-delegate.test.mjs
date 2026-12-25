import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../../../.local/build/dsh/rc3/source/apps/cli/package.json', import.meta.url))
const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const { Context } = await load('cordis')
const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await load('dsh-agent-loop-testkit')
const { LlmAdapter, ToolCallId } = await load('dsh-llm')
const { SessionId } = await load('dsh-session')
const Jsonl = await load('dsh-session-persistence-jsonl')
const { default: Query } = await load('dsh-session-query')
const Spawn = await load('dsh-subagent-spawn-in-process')
const Fork = await load('dsh-subagent-fork-in-process')
const build = new URL('../../../../.local/build/dsh/bundles/voice-terminal-test/lib/', import.meta.url)
const { default: Runtime } = await import(new URL('subagents/upstream/index.js', build))
const { registerVoiceScope } = await import(new URL('shared/voice-scope.js', build))
const { installDelegationReports, delegateActivation } = await import(new URL('subagents/delegation.js', build))
const { dispatchDelegate, watchDelegates } = await import(new URL('subagents/dispatch-delegate.js', build))
const { offerPreview } = await import(new URL('context-reuse/managed.js', build))

const makeCommand = (id, action, message = '', options = {}, materials = []) => ({ id, action, message, options, materials })
const makeTask = (type = 'delegate') => ({ id: 'T01', type, name: '核查', status: 'creating', data: {} })
const report = (id, answer) => ({ id, answer })
async function until(test) {
  for (let i = 0; i < 200; i++) {
    if (test()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('未观察到期望的原生事件')
}

async function fixture(t, scripts) {
  const base = fileURLToPath(new URL('../../../../.local/tmp/', import.meta.url))
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'delegate-dispatch-')), ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Jsonl, { root: join(dir, 'sessions') })
  const driver = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(Query)
  await ctx.plugin(Runtime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const requests = []
  ctx.llm.registerAdapter(['mock'], new class extends LlmAdapter {
    async *stream(options) {
      requests.push(options)
      const script = scripts.shift()
      assert.ok(script, '不应产生额外模型请求')
      const value = typeof script === 'function' ? await script(options) : script
      if (value.answer === undefined) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: value.text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: value.text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const id = ToolCallId(value.id), args = JSON.stringify({ answer: value.answer })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'structured_output', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'structured_output', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }())
  const root = await driver.create(SessionId('root'), { provider: 'mock', model: 'mock' }, { cwd: dir })
  registerVoiceScope(root, { voiceSessionId: 'voice', epoch: 1, executionId: 'stable' })
  // 仅消除当前夹具中的网络回调；真实代理收件及落盘仍由原交付服务处理。
  ctx.voiceAgentTasks.deliveries.queueCallback = async () => {}
  for (const [name, provider] of [['subagent', 'spawn'], ['subagent_fork', 'fork']]) {
    ctx.tools.register({ name, description: '原生委派合同',
      parameters: { type: 'object', properties: { description: { type:'string' }, prompt: { type:'string' } }, required:['description','prompt'] },
      output: { schema: { type:'object' }, render: () => [] },
      async execute(args, exec) {
        const started = await ctx.subagents.startActivation({ parent: root, provider, label: args.description, prompt:[{type:'text',text:args.prompt}], signal:exec.signal })
        return { kind:'activation',name:started.name }
      },
    })
  }
  installDelegationReports(root)
  let changes = 0
  watchDelegates(root, () => { changes++ })
  const signal = new AbortController().signal
  const input = { root, binding:{}, exec:{ agent:root, signal, callId:ToolCallId('dispatch') }, tasks:[], save(){},
    async call(name, args) { return root.ctx.tools.get(name, root).execute(args, { agent:root, signal, callId:ToolCallId(name) }) } }
  return { ctx, root, input, requests, changes: () => changes }
}

const contract = { type:'object', properties:{answer:{type:'integer',description:'answer（结果）'}}, required:['answer'], additionalProperties:false }

test('普通结构化委派提交窗口晚到引导持久冻结，结算后同号继续原结构', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const f = await fixture(t, [report('first', 1), options => {
    assert.ok(options.tools.some(tool => tool.name === 'structured_output'))
    assert.match(JSON.stringify(options.messages), /新增核查要求|原版本日记/u)
    assert.doesNotMatch(JSON.stringify(options.messages), /迟到新版本/u)
    return report('second', 2)
  }])
  f.ctx.on('tools/post-execute', async (exec, _value, next) => {
    if (String(exec.callId) === 'first') { entered.resolve(); await release.promise }
    return next()
  })
  const task = makeTask(), created = await dispatchDelegate(f.input, task, makeCommand('create','create','初次核查',{output_schema:contract}))
  assert.equal(created.accepted,true)
  assert.ok(task.agent)
  const id = task.agent, before = f.changes()
  await entered.promise
  offerPreview(f.root,[{instance:'observe',event_seq:7,finding_id:'old',text:'原版本日记',ranges:[]}],()=>{})
  const guide = makeCommand('guide','guide','新增核查要求',{task_id:'observe'},['7'])
  const pending = await dispatchDelegate(f.input,task,guide)
  assert.equal(pending.pending,true)
  offerPreview(f.root,[{instance:'observe',event_seq:8,finding_id:'new',text:'迟到新版本',ranges:[]}],()=>{})
  release.resolve()
  await until(() => !delegateActivation(f.root,id) && f.changes() > before)
  assert.equal((await dispatchDelegate(f.input,task,makeCommand('q','query'))).status,'completed')
  const delivered = await dispatchDelegate(f.input,task,guide)
  assert.equal(delivered.accepted,true)
  assert.equal(task.agent,id)
  await until(() => !delegateActivation(f.root,id) && f.requests.length === 2)
  assert.equal((await dispatchDelegate(f.input,task,makeCommand('q2','query'))).status,'completed')
  assert.equal(f.requests.length,2)
})

test('继承委派返回实际代理，停止原执行并保留逻辑身份', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const f = await fixture(t,[async () => { entered.resolve(); await release.promise; return {text:'原子代理已完成核查'} }])
  const task = makeTask('fork')
  const result = await dispatchDelegate(f.input,task,makeCommand('create','create','继承核查'))
  assert.equal(result.accepted,true)
  await entered.promise
  const id = task.agent
  const stop = await dispatchDelegate(f.input,task,makeCommand('stop','stop'))
  assert.equal(stop.status,'stopping')
  release.resolve()
  await until(() => !delegateActivation(f.root,id))
  const state = await dispatchDelegate(f.input,task,makeCommand('query','query'))
  assert.equal(state.status,'stopped')
  assert.equal(task.agent,id)
  assert.equal(f.requests.length,1)
})
