import test from 'node:test'
import assert from 'node:assert/strict'
import { ExecutionContexts } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/execution-context.js'
import { RuntimeAuthorization } from '../fixtures/legacy-runtime-authorization.ts'
import { createRequire } from 'node:module'
import { dependencyManifest } from '../bundle-paths.mjs'
import { fixtureSession } from '../session-fixture.mjs'
import { environmentGroups, EnvironmentProjection } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/environment.js'
import { installStepExchange } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/context.js'

const { SessionId } = createRequire(dependencyManifest)('@deepseek-ai/dsh-session')

const workspace = (id, scope = id) => ({workspace_id: id, path: `D:\\${id}`, default: true, scope_id: scope, temporary_path: 'D:\\tmp'})
const device = (id, generation = 1, scope = id) => ({device_id: id, connected: true, connection_generation: generation,
  executor_generation: generation, capabilities: ['execution_v1'], workspaces: [workspace(id, scope)]})
const snapshot = (active = 'client', rows = [device('client'), device('other')]) => ({core_session_id:'core-a',server_device_id:'program-host',interaction_device_id:active,devices:[device('program-host',7),...rows]})

const groupValues = message => JSON.parse(message.content[0].text.slice('当前执行环境：'.length))

test('执行环境按接收会话当前分组发布，目录身份、掉线、删除与切回分别更新', () => {
  const contexts = new ExecutionContexts()
  const agent = {session:fixtureSession(SessionId('environment-groups'))}
  const owner = {voice_session_id:'voice', epoch:1}
  const projection = new EnvironmentProjection()
  const prepare = (projector = projection, scope = owner) => projector.project(agent, scope, 0, environmentGroups(contexts.view(agent,'task')))
  const append = message => agent.session.append('user/message',message,{surfaceOp:'append'})
  contexts.update(snapshot())
  const first = prepare()
  const baseline = groupValues(first)
  assert.equal(baseline.find(group=>group.name==='当前执行目标').value.device_id,'client')
  assert.deepEqual(prepare().content,first.content,'未写入的提议不进入可见基准')
  append(first)
  assert.equal(prepare(),undefined)
  assert.equal(prepare(new EnvironmentProjection()),undefined,'冷恢复比较实际保留原件')
  assert.ok(prepare(projection,{voice_session_id:'voice',epoch:2}),'新代次不继承旧基准')
  assert.equal(prepare(),undefined)
  contexts.update(snapshot('client',[device('client'),device('other',1,'new-identity')]))
  const changed = prepare()
  assert.deepEqual(groupValues(changed),[{name:'设备工作区',value:{device_id:'other',...workspace('other','new-identity')}}])
  append(changed)
  contexts.update(snapshot('client',[device('client'),{...device('other',2,'new-identity'),connected:false}]))
  const offline = prepare()
  assert.equal(groupValues(offline).length,1)
  assert.equal(groupValues(offline)[0].value.connected,false)
  append(offline)
  contexts.update(snapshot('client',[device('client')]))
  const removed=prepare()
  assert.deepEqual(groupValues(removed),[{name:'设备目录（当前完整成员）',value:{device_ids:['client','program-host']}}])
  append(removed)
  contexts.update(snapshot())
  const readded=prepare()
  assert.equal(groupValues(readded).length,5)
  append(readded)
  contexts.select(agent,'task','other')
  const selected=prepare()
  assert.equal(groupValues(selected).length,1)
  append(selected)
  contexts.select(agent,'task','client')
  const returned=prepare()
  assert.equal(groupValues(returned)[0].value.device_id,'client')
  append(returned)
  const seq = agent.session.snapshotEvents().find(event=>event.type==='user/message' && event.data.id===returned.id).seq
  agent.session.append('user/message',{id:'summary',role:'user',source:{kind:'compact-checkpoint',compactionId:'environment'},
    content:[{type:'text',text:'执行汇总'}]},{surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]})
  assert.deepEqual(groupValues(prepare()),groupValues(returned),'压缩只补缺少的实际分组')
})

test('执行环境原样工具回执可替代重复快照，错误或压缩后重新发布', () => {
  const contexts = new ExecutionContexts()
  const agent = {session:fixtureSession(SessionId('environment-tool'))}
  contexts.update(snapshot())
  const view = contexts.view(agent,'task')
  const owner = {voice_session_id:'voice',epoch:1}
  const projection = new EnvironmentProjection()
  const prepare = () => projection.project(agent,owner,0,environmentGroups(view))
  agent.session.append('assistant/message',{message:{id:'call',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},
    content:[{type:'tool-call',id:'execution',name:'execution_context',arguments:'{}'}]},stream:[],turn:1,step:1},{surfaceOp:'append'})
  agent.session.append('tool/result',{message:{id:'result',role:'tool',toolCallId:'execution',isError:false,source:{kind:'tool',callId:'execution'},
    content:[{type:'text',text:JSON.stringify(view)}]},turn:1,step:1},{surfaceOp:'append'})
  assert.equal(prepare(),undefined)
  const [start,end]=agent.session.surface.nodes
  agent.session.append('user/message',{id:'summary',role:'user',source:{kind:'compact-checkpoint',compactionId:'tool-environment'},
    content:[{type:'text',text:'曾查询执行环境'}]},{surfaceOp:{op:'replace',startSeq:start,endSeq:end},sourceEventSeqs:[start,end]})
  assert.equal(groupValues(prepare()).length,environmentGroups(view).size)
})

test('根正常步骤冻结环境，重试只补压缩移出的分组，后到变化交给下一步', async () => {
  const contexts = new ExecutionContexts()
  const hooks = {}
  const agent = {session:fixtureSession(SessionId('environment-retry')),ctx:{on(name,handler){hooks[name]=handler}}}
  const binding = {voiceSessionId:'voice',dshSessionId:'environment-retry',epoch:1,state:'active',
    activationId:'task',revision:1,handle:{agent},execution:contexts,
    callbacks:{async send(){return {result:'accepted',revision:1,frames:[]}}}}
  contexts.update(snapshot())
  installStepExchange(agent,binding)
  const input = {id:'input',role:'user',source:{kind:'user'},content:[{type:'text',text:'执行测试'}]}
  const signal = new AbortController().signal
  const step = {agent,turn:1,step:1,messages:[input],signal}
  const propose = pending => hooks['agent/pre-step'](pending,async()=>({kind:'enter',messages:pending.messages}))
  const attempt = pending => hooks['agent/request'](pending,async()=>({provider:'fixture',model:'fixture'}))
  const first = await propose(step)
  const baseline = first.messages.at(-1)
  await attempt(step)
  assert.equal(agent.session.surface.nodes.length,0,'首次提交由宿主完成')
  for (const message of first.messages) agent.session.append('user/message',message,{surfaceOp:'append'})
  const original = agent.session.surface.nodes.length
  contexts.update(snapshot('client',[device('client'),device('other',1,'changed-while-retrying')]))
  await attempt(step)
  assert.equal(agent.session.surface.nodes.length,original,'正常重试不再追加')
  const seq = agent.session.surface.nodes.at(-1)
  agent.session.append('user/message',{id:'summary',role:'user',source:{kind:'compact-checkpoint',compactionId:'retry-environment'},
    content:[{type:'text',text:'环境历史压缩'}]},{surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]})
  await attempt(step)
  assert.deepEqual(groupValues(agent.session.deriveMessages().at(-1)),groupValues(baseline))
  const next = await propose({...step,step:2})
  assert.equal(groupValues(next.messages.at(-1))[0].value.scope_id,'changed-while-retrying')
})

test('同路径核心子目录替换使隐式调用持续待确认，旧调用身份失效',()=>{
  const contexts=new ExecutionContexts(),agent={}
  contexts.setLocal('core','D:\\core','root-id');contexts.directoryChanged(agent,'D:\\core\\sub')
  contexts.directoryIdentity(agent,'D:\\core\\sub','sub-id-1');contexts.update(snapshot(null,[]))
  const target=contexts.resolve(agent,'task')
  contexts.directoryIdentity(agent,'D:\\core\\sub','sub-id-2')
  assert.throws(()=>contexts.resolve(agent,'task'),/CONFIRMATION_REQUIRED/u)
  assert.throws(()=>contexts.validate(target,agent),/TARGET_STALE/u)
  contexts.select(agent,'task','server');assert.equal(contexts.resolve(agent,'task').cwd_scope_id,'sub-id-2')
})

test('核心重启使用既有实例身份接纳新快照，旧实例迟到结果不能恢复旧作用域或租约',()=>{
  const contexts=new ExecutionContexts(), agent={}, authorization=new RuntimeAuthorization()
  contexts.update({...snapshot(),core_session_id:'old-core',sequence:100})
  contexts.resolve(agent,'task')
  authorization.update(['voice',1],100,'old-core');authorization.grant('client','file_write')
  contexts.update({...snapshot('other'),core_session_id:'new-core',sequence:1})
  authorization.update(['voice',1],1,'new-core')
  assert.equal(contexts.view(agent,'task').device_id,'client')
  assert.equal(contexts.view(agent,'task').confirmation_required,true)
  assert.deepEqual(authorization.snapshot(),[])
  authorization.grant('other','window_control')
  contexts.update({...snapshot(),core_session_id:'old-core',sequence:101})
  authorization.update(null,101,'old-core')
  assert.equal(contexts.view(agent,'task').device_id,'client')
  assert.equal(authorization.snapshot()[0].device_id,'other')
})

test('已确认任务保留原设备，新任务使用新的交互默认，单次覆盖不改变任务', () => {
  const contexts=new ExecutionContexts(),agent={}
  contexts.setLocal('host','D:\\host');contexts.update(snapshot())
  assert.equal(contexts.resolve(agent,'task').device_id,'client')
  contexts.update(snapshot('other'))
  assert.equal(contexts.resolve(agent,'task').device_id,'client')
  assert.equal(contexts.resolve(agent,'task','other').device_id,'other')
  assert.equal(contexts.view(agent,'task').device_id,'client')
  assert.equal(contexts.view(agent,'task').confirmation_required,false)
  contexts.select(agent,'task','program-host');contexts.update(snapshot('other'))
  assert.equal(contexts.resolve(agent,'task').device_id,'program-host')
  assert.equal(contexts.resolve(agent,'new-task').device_id,'other')
})

test('同作用域重连保留确认，旧调用代次失效、掉线不改投及物理替换要求确认', () => {
  const contexts = new ExecutionContexts(), agent = {}
  contexts.update(snapshot()); const original = contexts.resolve(agent, 'task')
  contexts.update(snapshot('client', [device('client', 2)]))
  assert.equal(contexts.view(agent, 'task').confirmation_required, false)
  assert.throws(() => contexts.validate(original), /EXECUTION_TARGET_STALE/)
  contexts.update(snapshot('client', [{...device('client', 2), connected: false}]))
  assert.throws(() => contexts.resolve(agent, 'task'), /EXECUTION_TARGET_UNAVAILABLE/)
  assert.equal(contexts.view(agent, 'task').device_id, 'client')
  contexts.update(snapshot('client', [device('client', 3, 'replacement')]))
  assert.throws(() => contexts.resolve(agent, 'task'), /EXECUTION_CONTEXT_CONFIRMATION_REQUIRED/)
  assert.equal(contexts.resolve(agent, 'task', 'client').scope_id, 'replacement')
  assert.throws(() => contexts.resolve(agent, 'task', 'client', 'other'), /EXECUTION_TARGET_CONFLICT/)
})

test('普通子代理继承创建时作用域后独立选择；未知初始设备不猜测主机', () => {
  const contexts = new ExecutionContexts(), parent = {}, child = {}
  contexts.setLocal('host', 'D:\\host')
  assert.throws(() => contexts.resolve(parent, 'task'), /EXECUTION_CONTEXT_CONFIRMATION_REQUIRED/)
  contexts.update(snapshot()); contexts.select(parent, 'task', 'client')
  contexts.inherit(parent, child, 'task'); contexts.select(parent, 'task', 'other')
  assert.equal(contexts.resolve(child, 'task').device_id, 'client')
  assert.equal(contexts.resolve(parent, 'task').device_id, 'other')
})

test('根代理与子代理的本机目录独立，变化发生在第一次工具前也会截断', () => {
  const contexts = new ExecutionContexts(), parent = {}, child = {}
  contexts.setLocal('host', 'D:\\host')
  contexts.directoryChanged(parent, 'D:\\host'); contexts.directoryChanged(child, 'D:\\host')
  contexts.update(snapshot(null,[]))
  contexts.view(parent, 'task'); contexts.inherit(parent, child, 'task')
  contexts.directoryChanged(child, 'D:\\host\\child')
  assert.equal(contexts.resolve(parent, 'task').cwd, 'D:\\host')
  assert.throws(() => contexts.resolve(child, 'task'), /EXECUTION_CONTEXT_CONFIRMATION_REQUIRED/)
  assert.equal(contexts.resolve(child, 'task', 'server').cwd, 'D:\\host\\child')
  contexts.select(child, 'task', 'server')
  assert.equal(contexts.resolve(child, 'task').cwd, 'D:\\host\\child')
  assert.equal(contexts.resolve(parent, 'task').cwd, 'D:\\host')
})

test('子代理冻结继承时的默认设备，不跟随根的新交互设备或新任务重置', () => {
  const contexts = new ExecutionContexts(), parent = {}, child = {}
  contexts.update(snapshot()); contexts.view(parent, 'task'); contexts.inherit(parent, child, 'task')
  contexts.update(snapshot('other'))
  assert.equal(contexts.resolve(parent, 'task').device_id,'client')
  assert.equal(contexts.resolve(child, 'task').device_id, 'client')
  assert.equal(contexts.resolve(child, 'next-parent-task').device_id, 'client')
  assert.equal(contexts.resolve(parent, 'next-parent-task').device_id, 'other')
})

test('四类租约只按设备、类别和录音窗口生效，撤销及重启不恢复', () => {
  const authorization = new RuntimeAuthorization()
  assert.equal(authorization.grant('client', 'file_write'), undefined)
  authorization.update(['voice', 1])
  const token = authorization.grant('client', 'file_write')
  const other = authorization.grant('client', 'window_control')
  assert.equal(authorization.token('other', 'file_write'), undefined)
  assert.equal(authorization.token('client', 'process_control'), undefined)
  authorization.revoke('client', 'file_write')
  assert.equal(authorization.valid('client', 'file_write', token), false)
  assert.equal(authorization.valid('client', 'window_control', other), true)
  authorization.update(['voice', 2]); assert.deepEqual(authorization.snapshot(), [])
  assert.deepEqual(new RuntimeAuthorization().snapshot(), [])
})
