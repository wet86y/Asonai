/** 清单及最终装配测试，不读取用户配置。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { catalog, createPolicy, policy, presetTools } from '../../../../config/dsh/compatibility.mjs'
import { adapt, inventoryDiff } from '../../../../config/dsh/compatibility-loader.mjs'

const original = ['tools', 'subagent', 'session-log-deepseek']

test('语音派发不等附加目录检查，撤销后迟到的读盘结果不恢复写入范围', {timeout:5000}, async t => {
  const {registerHooks} = await import('node:module')
  const entry = new URL('../../../../.local/build/dsh/alpha1/source/packages/session/session-environment/lib/index.js',import.meta.url)
  const hook = registerHooks({load(url, context, next) {
    const result = next(url, context)
    return url === entry.href ? {...result, source:adapt('@deepseek-ai/dsh-session-environment',Buffer.from(result.source).toString('utf8'))} : result
  }})
  t.after(() => hook.deregister())
  const {apply} = await import(entry.href)
  const handlers = {}, clean = [], roots = new Set()
  const pending = Promise.withResolvers(), ready = Promise.withResolvers()
  const {resolve} = await import('node:path')
  const paths = [resolve('fixture-main'), resolve('fixture-extra')]
  const environments = {get:()=>({resources:paths.map(path=>({path,kind:'dir'}))})}
  await apply({
    get: key => key === 'workspaceRegistry' ? {environments} : undefined,
    sessionProjections:{register:async()=>({stateOf:()=>({id:'env'})})},
    on:(name, handler)=>{handlers[name]=handler}, effect:f=>clean.push(f()),
    systemPrompt:{context(){},getContextOrder:()=>0},
    fs:{resolve:async path=>{await pending.promise;return path},stat:async()=>({type:'directory'}),processPath:path=>path},
    logger:console,sandboxPolicy:{registerWritableRoot(_,path){roots.add(path);ready.resolve();return ()=>roots.delete(path)}},
  })
  const agent={session:{header:{cwd:paths[0]}},ctx:{get:key=>key==='tools'?{isVoiceManaged:()=>true}:undefined}}
  const signal=new AbortController().signal
  t.after(async()=>{pending.resolve();handlers['agent/disposed']({agent});for(const f of clean.reverse())await f()})
  await handlers['agent/created']({agent,signal})
  const step = () => handlers['agent/pre-step']({agent,signal,step:1},async()=>true)
  assert.equal(await step(),true)
  assert.equal(roots.size,0)
  pending.resolve()
  await ready.promise
  assert.ok(roots.has(paths[1]))
  await step()
  paths.pop()
  for (const notify of policy.environmentListeners) notify(environments,'env')
  assert.equal(roots.size,0)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(roots.size,0)
})
function fixture() {
  const rows = Object.entries(catalog.required).map(([id,name]) => ({id,name,config:{}}))
  rows.find(row => row.id === 'preset-shadow-agent').config.id = catalog.preset
  rows.find(row => row.id === 'agent-preset-registry').config.default = 'standard'
  for (const id of original) rows.push({id,name:'@deepseek-ai/dsh-' + id,disabled:false})
  return rows
}

test('最终装配只覆盖运行副本，继承官方兼容设置并保留显式项目值', () => {
  const user = fixture()
  user.find(row => row.id === 'subagent').config = {maxDepth: 4,maxActiveSubagents: 5,other: 42}
  user.find(row => row.id === 'asonai-subagents').config.maxDepth = 0
  user.push({id:'alternate',name:'@deepseek-ai/dsh-tools'}, {id:'user', name:'@community/dsh-tools'})
  const live = policy.enforce(structuredClone(user))
  assert.deepEqual(policy.enforce(structuredClone(live)), live)
  assert.deepEqual(live.find(row => row.id === 'asonai-subagents').config,{maxDepth:0,maxActiveSubagents:5})
  assert.equal(live.find(row => row.id === 'agent-preset-registry').config.default,'standard')
  for (const id of [...original,'alternate']) {
    assert.equal(live.find(row => row.id === id).disabled,true)
    assert.ok(!user.find(row => row.id === id).disabled)
  }
  assert.equal(live.find(row => row.id === 'user').disabled,undefined)
})

test('必要装配被停用、移除、冒名或重复时拒绝，分组无法绕开检查', () => {
  for (const change of [list => { list[0].disabled = true }, list => list.shift(),
    list => { list[0].name = '@community/dsh-tools' }, list => list.push({...list[0]})]) {
    const rows = fixture()
    change(rows)
    assert.throws(() => policy.enforce([{group:true,config:rows}]), /必要装配/)
  }
  const rows = fixture()
  rows.push({group:true,config:[{name:'@deepseek-ai/dsh-subagent'}]})
  assert.equal(policy.enforce(rows).at(-1).config[0].disabled,true)
})

test('按真实包名处理别名，嵌套配置保留其他预设并拒绝重复服务', () => {
  const local = createPolicy(catalog,catalog.version)
  local.registerResolver((_ctx,name) => ({name:name === 'legacy-log' ? '@deepseek-ai/dsh-session-log-deepseek' : name}))
  const rows = local.enforce([
    {name:'legacy-log'}, {name:'@community/legacy-log'},
    {name:'@asonai/dsh-plugin/tools'},
    {name:'@deepseek-ai/dsh-agent-preset',config:{id:'shadow-agent'}},
    {name:'@deepseek-ai/dsh-agent-preset',config:{id:'custom'}},
  ],false,{})
  assert.deepEqual(rows.map(row => Boolean(row.disabled)),[true,false,true,true,false])
  assert.ok(local.hidden(rows[0].name))
})

test('官方原装配隐藏，混合功能包仍保留兼容行和社区插件', () => {
  const blocked = '@deepseek-ai/dsh-session-log-deepseek'
  const bundles = [blocked,'@community/dsh-session-log-deepseek','@deepseek-ai/dsh-base'].map(name =>
    ({name, rows:[{moduleName:blocked},{moduleName:'@community/dsh-tools'}],overrides:['tools','keep']}))
  const result = policy.bundles(bundles)
  assert.deepEqual(result.map(item => item.name),bundles.slice(1).map(item => item.name))
  assert.deepEqual(result[1].rows,[{moduleName:'@community/dsh-tools'}])
  assert.deepEqual(result[1].overrides,['keep'])
  assert.equal(bundles[2].rows.length,2)
  for (const spec of [blocked, blocked+'@latest','alias@npm:'+blocked+'@1.0.0']) assert.throws(() => policy.check(spec))
  for (const spec of ['@community/dsh-tools',blocked+'-helper','@deepseek-ai/dsh-cua-bundle']) policy.check(spec)
})

test('预设隔离不依赖语音绑定，普通预设及无代理查询不误判', () => {
  const mock = id => ({ctx:{get: () => ({composedPreset: () => id})}})
  assert.ok(policy.shadow(mock('shadow-agent')))
  assert.ok(!policy.shadow(mock('standard')))
  assert.ok(!policy.shadow(undefined))
  for (const key of ['cua','cua_run_code','todo_write','create_goal','team_task_list']) assert.ok(presetTools.includes(key))
  for (const key of ['device_control','task_status','ask_user_question','schedule_create']) assert.ok(!presetTools.includes(key))
})

test('宿主版本、格式、重复规则、错误来源和官方接口漂移均能定位', () => {
  const [retired,...current] = Object.keys(catalog.officialInventory)
  assert.deepEqual(inventoryDiff([...current,'future']),{added:['future'],removed:[retired]})
  assert.throws(() => createPolicy(catalog, 'future'))
  for (const change of [data => { data.schema++ },data => data.rules.push(data.rules[0]),
    data => { data.rules[0].modules = ['@community/dsh-cua'] }]) {
    const data = structuredClone(catalog)
    change(data)
    assert.throws(() => createPolicy(data, catalog.version))
  }
  assert.throws(() => adapt('@deepseek-ai/dsh-app-boot',''), /接口变化/)
  assert.throws(() => adapt('@deepseek-ai/dsh-app-boot','await this.root.update(tree);'.repeat(2)), /接口变化/)
})

function permissionFixture(preset = 'shadow-agent', header = {}, depth = 0) {
  const session = { id: 'root', header }
  const agent = { ctx: {}, options: { subagentDepth: depth } }
  const service = { resolve: key => ({ sandbox: key, approval: key === 'workspace-write' ? 'ask' : 'never' }) }
  const services = { agents: { get: () => agent }, agentPresets: { composedPreset: () => preset }, shell: { sandboxMode: 'workspace-write' }, approval: { config: { policy: 'ask' } } }
  return { session, service, ctx: { get: key => services[key] } }
}
test('初始适配固定缺失的三项权限事实，恢复不重新套用默认', () => {
  const source = [
    'class Presets {',
    'apply(session, name, setApproval) { throw new Error("unused") }',
    'pinInitialPermission(session) { throw new Error("ordinary path") }',
    'settle() { return { text: `preset ${name}` } }',
    '}', 'globalThis.Presets = Presets',
  ].join('\n')
  const context = { vtPolicy: policy, setSandboxMode(session,mode) {session.append('sandbox/mode',{mode})}, setApprovalPolicy(session,value) {session.append('approval/policy',{policy:value})} }
  runInNewContext(adapt('@deepseek-ai/dsh-permission-presets',source).split('\n').slice(1).join('\n'),context)
  const {ctx,service} = permissionFixture()
  const instance = new context.Presets()
  const state = {preset:null,sandbox:null,approval:null,seeded:false}, events = []
  const session = {id:'root',header:{},append(type,data) {
    events.push({type,data})
    if(type === 'permission/preset') state.preset=data.preset
    if(type === 'sandbox/mode') state.sandbox=data.mode
    if(type === 'approval/policy') state.approval=data.policy
  }}
  Object.assign(instance,{ctx,defaultPreset:'workspace-write',resolve:service.resolve,permissionState:()=>state})
  instance.pinInitialPermission(session)
  assert.deepEqual(events.map(event=>event.type),['permission/preset','sandbox/mode','approval/policy'])
  assert.equal(state.sandbox,'workspace-write');assert.equal(state.approval,'ask')
  instance.defaultPreset='danger-full-access';instance.pinInitialPermission(session)
  assert.equal(events.length,3);assert.equal(state.preset,'workspace-write')
  Object.assign(state,{preset:'auto',sandbox:'danger-full-access',approval:'never',seeded:true})
  instance.pinInitialPermission(session)
  assert.equal(state.preset,'workspace-write');assert.equal(state.sandbox,'workspace-write');assert.equal(state.approval,'ask')
})
test('只有语音预设根映射为两档，普通预设和各类子会话不变', () => {
  for (const [preset, header, depth, root] of [
    ['shadow-agent', {}, 0, true], ['shadow-agent', {parentSession:'source',origin:'rewind'}, 0, true],
    ['standard', {}, 0, false], ['shadow-agent', {origin:'subagent'}, 0, false],
    ['shadow-agent', {origin:'side'}, 0, false], ['shadow-agent', {}, 1, false],
    ['shadow-agent', {delegationDepth:1}, 0, false],
  ]) {
    const {ctx,session,service} = permissionFixture(preset, header, depth)
    assert.equal(policy.permissionRoot(ctx,session),root)
    for (const name of ['read-only','auto','workspace-write','danger-full-access']) {
      assert.equal(policy.permissionName(ctx,session,name,service), root && name !== 'danger-full-access' ? 'workspace-write' : name)
    }
  }
})
test('新根沿全局默认，恢复不用新默认且历史自动审核不会变完全权限', () => {
  const {ctx,session,service} = permissionFixture()
  const empty = {preset:null,sandbox:null,approval:null,seeded:false}
  for (const fallback of ['workspace-write','danger-full-access','read-only','auto']) {
    assert.equal(policy.initialPermission(ctx,session,empty,fallback,service),fallback === 'danger-full-access' ? fallback : 'workspace-write')
  }
  for (const preset of ['auto','danger-full-access','custom','read-only']) {
    assert.equal(policy.initialPermission(ctx,session,{preset,sandbox:'danger-full-access',approval:'never',seeded:true},'workspace-write',service),
      preset === 'danger-full-access' ? preset : 'workspace-write')
  }
  assert.throws(() => policy.permissionName(ctx,session,'auto',{resolve: key => ({sandbox:key,approval:'never'})}), /组合不匹配/)
})


test('插件更新后仅针对已移除的版本目录重读一次元信息', () => {
  const source = [
    'function readPluginMeta(specifier, parentURL) {',
    '  const packageName = specifier',
    '  try { return read(parentURL) } catch (error) {',
    '    return { error: `Plugin metadata for ${specifier}: ${String(error)}` };',
    '  }',
    '}',
    'function manifestOf(ctx, name, parentURL) {}',
    'async function boot(){const entry = bootstrapIncludes.get(ctx);await this.root.update(tree);}',
  ].join('\n')
  const context = { vtPolicy: { registerResolver() {}, metadataParent: () => 'current' }, calls: [] }
  context.read = url => {
    context.calls.push(url)
    if (url === 'current') return '新版'
    throw Object.assign(new Error('旧版本已移除'), { code: 'ENOENT' })
  }
  runInNewContext(adapt('@deepseek-ai/dsh-app-boot',source).split('\n').slice(1).join('\n'),context)
  assert.equal(context.readPluginMeta('example','old'), '新版')
  assert.deepEqual(context.calls,['old','current'])
  context.read = () => { throw Object.assign(new Error('永久缺失'),{code:'ENOENT'}) }
  assert.match(context.readPluginMeta('example','old').error,/永久缺失/)
})
