import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PowerShellRuntime, installPowerShellRuntimeContext, POWERSHELL_CONTEXT, POWERSHELL_PROBE } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/powershell-context.js'

const require = createRequire(new URL('../../../../../.local/build/dsh/rc3/source/apps/cli/package.json', import.meta.url))
const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
const [{ Context }, { default: SystemPrompt }] = await Promise.all([load('cordis'), load('dsh-system-prompt')])

async function fixture(t, realAgent=false) {
  const directory = await mkdtemp(resolve('../../../.local/tmp/powershell-context-'))
  const first = join(directory, 'powershell.exe'), second = join(directory, 'pwsh.exe')
  await Promise.all([writeFile(first, 'fixture-5'), writeFile(second, 'fixture-7')])
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  let llm, sessions
  if (realAgent) {
    llm=await load('dsh-llm');sessions=await load('dsh-session')
    await ctx.plugin(llm.default)
    await ctx.plugin((await load('dsh-session-store')).default)
    await ctx.plugin((await load('dsh-session-data-persisted')).default)
  } else await ctx.plugin((await load('dsh-agent-loop-testkit')).MemorySessionDataService)
  await ctx.plugin((await load('dsh-session-projection')).default)
  await ctx.plugin(SystemPrompt)
  if (realAgent) {
    const tools=await load('dsh-tools')
    await ctx.plugin(tools.default)
    await ctx.plugin(await load('dsh-tool-registry-native'))
    await ctx.plugin((await load('dsh-agent')).default)
    await ctx.plugin(await load('dsh-session-persistence-jsonl'),{root:join(directory,'sessions')})
    await ctx.plugin((await load('dsh-agent-loop')).default)
    ctx.tools.register(tools.defineTool({name:'pwsh',description:'夹具命令工具',parameters:{},
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},execute:async()=>''}))
  }
  let version = '5.1.26100.9818', edition = 'Desktop', visible = true, failure = false, hold
  const calls = []
  const executor = {
    pwshPath: first,
    resolve(request) { return {...request, workdir: directory, sandboxPolicy: undefined} },
    async execute(spec) {
      calls.push(spec)
      return { async result() {
        if (hold) await hold(spec.signal)
        return {exitCode: failure ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: spec.timeoutMs,
          stdout: {text: JSON.stringify({version, edition, executable: executor.pwshPath, is_64_bit: true}), truncated: false},
          stderr: {text: failure ? 'fixture failure' : '', truncated: false}}
      } }
    },
  }
  ctx.provide('shell', executor)
  if (!realAgent) ctx.provide('tools', {get: name => visible && name === 'pwsh' ? {name:'pwsh'} : undefined})
  installPowerShellRuntimeContext(ctx)
  const agent = {id:'fixture-agent', ctx}
  const snapshot = async (signal) => {
    const assembly = await ctx.systemPrompt.assemble({agent, scope: agent, ...(signal ? {signal} : {})})
    return assembly.contexts.find(entry => entry.name === POWERSHELL_CONTEXT)?.text ?? ''
  }
  return {directory, first, second, ctx, executor, calls, snapshot, llm, sessions,
    setVersion(next, nextEdition='Core') {version=next;edition=nextEdition},
    setVisible(next) {visible=next}, setFailure(next) {failure=next}, setHold(next) {hold=next}}
}

test('首次声明真实 5.1，未变化的模型请求复用同一结果，路径或原文件变化才更新', async t => {
  const f = await fixture(t)
  const first = await f.snapshot()
  assert.match(first, /server（服务端引用）/u)
  assert.match(first, /5\.1\.26100\.9818/u)
  assert.match(first, /Desktop（Windows 系统版）/u)
  assert.match(first, /远端客户端.*不能用于推断/u)
  assert.equal(await f.snapshot(), first)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].command, POWERSHELL_PROBE)
  assert.equal(f.calls[0].onExpiry, 'kill')
  assert.equal(f.calls[0].timeoutMs, 5000)
  assert.equal(f.calls[0].stdoutMaxBytes, 8192)
  f.executor.pwshPath = f.second
  f.setVersion('7.7.0')
  const second = await f.snapshot()
  assert.match(second, /7\.7\.0/u)
  assert.match(second, /Core（新版）/u)
  assert.doesNotMatch(second, /实际版本：5\.1/u)
  assert.equal(f.calls.length, 2)
  assert.equal(await f.snapshot(), second)
  f.setVersion('7.7.1')
  await writeFile(f.second, 'changed-executable-fixture')
  assert.match(await f.snapshot(), /7\.7\.1/u)
  assert.equal(f.calls.length, 3)
})

test('各会话都可取得当前事实；隐藏命令工具的研究代理不继承主机版本声明', async t => {
  const f = await fixture(t)
  assert.match(await f.snapshot(), /实际版本：5\.1/u)
  const other = {id:'another-session', ctx:f.ctx}
  const assembly = await f.ctx.systemPrompt.assemble({agent:other,scope:other})
  assert.match(assembly.contexts.find(entry => entry.name === POWERSHELL_CONTEXT).text, /实际版本：5\.1/u)
  f.setVisible(false)
  assert.equal(await f.snapshot(), '')
  f.setVisible(true)
  assert.match(await f.snapshot(), /实际版本：5\.1/u)
  assert.equal(f.calls.length, 1)
})

test('探测失败明确声明未知，保持模型可运行，程序变化后可恢复且不保留旧版本', async t => {
  const f = await fixture(t)
  f.setFailure(true)
  assert.match(await f.snapshot(), /当前版本尚未核实/u)
  assert.match(await f.snapshot(), /当前版本尚未核实/u)
  assert.equal(f.calls.length, 1)
  f.setFailure(false)
  f.executor.pwshPath = f.second
  f.setVersion('7.7.0')
  assert.match(await f.snapshot(), /实际版本：7\.7\.0/u)
  f.executor.pwshPath = f.first
  f.setFailure(true)
  const missing = await f.snapshot()
  assert.match(missing, /当前版本尚未核实/u)
  assert.doesNotMatch(missing, /实际版本：7/u)
})

test('并发组装共用一次探测，单个请求取消不取消其他会话的共享探测', async t => {
  const f = await fixture(t)
  let release
  const held = new Promise(resolve => {release=resolve})
  f.setHold(() => held)
  const cancellation = new AbortController()
  const first = f.snapshot(cancellation.signal)
  const rejected = assert.rejects(first, /fixture cancellation/u)
  const second = f.snapshot()
  cancellation.abort(new Error('fixture cancellation'))
  release()
  await rejected
  assert.match(await second, /实际版本：5\.1/u)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].signal.aborted, false)
})

test('卸载停止正在执行的只读探测', async t => {
  const directory = await mkdtemp(resolve('../../../.local/tmp/powershell-dispose-'))
  t.after(() => rm(directory, {recursive:true,force:true}))
  const path = join(directory,'powershell.exe')
  await writeFile(path,'fixture')
  let entered
  const started = new Promise(resolve => {entered=resolve})
  let signal
  const runtime = new PowerShellRuntime({pwshPath:path,resolve:request=>request,async execute(spec) {
    signal=spec.signal
    return {result: () => new Promise((resolve,reject) => {
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
      entered()
    })}
  }})
  const pending=runtime.refresh()
  await started
  await runtime.close()
  await pending
  assert.equal(signal.aborted,true)
})

test('真实宿主会话首次追加、版本变化后追加；未变化和恢复会话不重复，旧日志保留', async t => {
  const f=await fixture(t,true)
  const requests=[],errors=[]
  const adapter=new class extends f.llm.LlmAdapter {
    resolveModel(provider,model) {return Promise.resolve({provider,id:model,name:model})}
    async *stream(options) {
      requests.push(options)
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text:'已收到环境信息'}
      yield {type:'block-end',index:0,block:{type:'text',text:'已收到环境信息'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }()
  f.ctx.llm.registerAdapter(['fixture'],adapter)
  f.ctx.on('agent/error',({error})=>errors.push(error))
  const handle=await f.ctx.agents.create({sessionId:f.sessions.SessionId('powershell-reminder'),
    agentOptions:{provider:'fixture',model:'fixture'},meta:{cwd:f.directory}})
  const send=async agent=>{
    agent.followup(f.llm.createUserMessage({content:[{type:'text',text:'继续当前任务'}],source:{kind:'user'}}))
    await agent.whenIdle()
    assert.deepEqual(errors,[])
  }
  const notices=agent=>agent.session.snapshotEvents().filter(event=>event.type==='user/message'
    && event.data.source.kind==='runtime-context' && event.data.source.sections?.some(section=>section.name===POWERSHELL_CONTEXT))
  await send(handle.agent)
  assert.equal(requests.length,1)
  assert.equal(notices(handle.agent).length,1)
  assert.match(JSON.stringify(requests[0].messages),/实际版本：5\.1/u)
  await send(handle.agent)
  assert.equal(notices(handle.agent).length,1)
  f.executor.pwshPath=f.second;f.setVersion('7.7.0')
  await send(handle.agent)
  const changed=notices(handle.agent)
  assert.equal(changed.length,2)
  assert.match(JSON.stringify(changed[0].data),/实际版本：5\.1/u)
  assert.match(JSON.stringify(changed[1].data),/实际版本：7\.7\.0/u)
  assert.match(JSON.stringify(changed[1].data),/replaces earlier versions/u)
  await handle.dispose()
  const resumed=await f.ctx.agents.resume({resumeSessionId:f.sessions.SessionId('powershell-reminder')})
  await send(resumed.agent)
  assert.equal(notices(resumed.agent).length,2)
  assert.equal(f.calls.length,2)
  await resumed.dispose()
})
