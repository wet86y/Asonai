import { fixtureSession } from '../session-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../../../../../.local/build/dsh/rc3/source/apps/cli/package.json', import.meta.url))
const { SessionId } = require('@deepseek-ai/dsh-session')
const base = new URL('../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/', import.meta.url)
const { installReadonlyRouting } = await import(new URL('bridge/readonly-routing.js', base))
const { ExecutionContexts } = await import(new URL('bridge/execution-context.js', base))
const { declareCapability } = await import(new URL('subagents/roles.js', base))

test('缺席直接父的冷恢复沿用自身设备授权，缺失或失效记录不能改读服务端', async () => {
  const contexts = new ExecutionContexts(), calls = []
  const update = scope => contexts.update({core_session_id:'core',server_device_id:'server-real',interaction_device_id:'client',sequence:1,
    devices:[{device_id:'client',connected:true,connection_generation:1,executor_generation:1,capabilities:['execution_v1'],
      workspaces:[{workspace_id:'workspace',path:'D:\\remote',temporary_path:'D:\\remote\\tmp',scope_id:scope,default:true}]}]})
  update('original')
  const parent = {id:'parent'}
  contexts.select(parent, 'active', 'client')
  const agent = (id, session = fixtureSession(SessionId(id))) => {
    const tools = new Map()
    tools.set('read', declareCapability({name:'read',output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},description:'读取授权资料',parameters:{type:'object'},
      execute:()=>{throw new Error('不得回落服务端实现。')}}, 'materials'))
    return {id,session,ctx:{tools:{get:name=>tools.get(name),definitions:()=>[...tools.values()],register:tool=>tools.set(tool.name,tool)}}}
  }
  const binding = {state:'active',activationId:'active',dshSessionId:'root',voiceSessionId:'voice',epoch:1,
    routedExecution:{contexts,install(){},async invoke(exec){const target=contexts.resolve(exec.agent,'active');calls.push(target.device_id);return target}}}
  const first = agent('child')
  installReadonlyRouting(first,parent,binding)
  contexts.forget(first)
  const cold = agent('child',first.session)
  installReadonlyRouting(cold,undefined,binding)
  const execute = instance => instance.ctx.tools.get('read').execute({file_path:'facts.txt'}, {agent:instance,name:'read'})
  assert.equal((await execute(cold)).device_id, 'client')
  const missing = agent('legacy-without-route')
  installReadonlyRouting(missing,undefined,binding)
  await assert.rejects(execute(missing), /不会改读服务端同名路径/u)
  update('replacement')
  const invalid = agent('child',first.session)
  installReadonlyRouting(invalid,undefined,binding)
  await assert.rejects(execute(invalid), /原受托设备或工作区身份已失效/u)
  assert.deepEqual(calls,['client'])
})

test('根空闲时本机资料可读，独立只读捕获不改写根执行作用域', async () => {
  const contexts = new ExecutionContexts(), parent = {id:'root'}, child = {id:'background',session:fixtureSession(SessionId('background'))}
  contexts.update({core_session_id:'core',server_device_id:'host',interaction_device_id:'host',devices:[{device_id:'host',connected:true,
    connection_generation:1,executor_generation:1,capabilities:[],workspaces:[{workspace_id:'local',path:'D:\\approved',temporary_path:'D:\\approved\\tmp',scope_id:'local-scope',default:true}]}]})
  const tools = new Map([['read',declareCapability({name:'read',output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},description:'读取授权原件',parameters:{type:'object'},execute:async()=>({text:'已读取本机材料'})},'materials')],
    ['execution_context',{name:'execution_context',parameters:{type:'object'},execute:async()=>{throw new Error('不得调用根激活查询')}}]])
  child.ctx = {tools:{get:name=>tools.get(name),register:tool=>tools.set(tool.name,tool)}}
  const binding = {state:'active',dshSessionId:'root',voiceSessionId:'voice',epoch:1,
    routedExecution:{contexts,install(){},invoke(){throw new Error('本机查询不得走远端')}}}
  installReadonlyRouting(child,parent,binding)
  assert.equal(contexts.scopes.has(parent),false, '根未被虚构的只读激活覆盖')
  assert.equal((await tools.get('read').execute({file_path:'facts.txt'},{agent:child})).text,'已读取本机材料')
  const view = await tools.get('execution_context').execute({})
  assert.equal(view.context.device_id,'host')
  assert.equal(view.context.workspace_id,'local')
  assert.equal('devices' in view.context,false)
})

test('子代理的设备查询持有独立视图，根和兄弟短引用不能混用', async () => {
  const contexts = new ExecutionContexts(), root = {id:'root'}, calls = []
  contexts.update({core_session_id:'core',server_device_id:'host',interaction_device_id:'client',devices:[{device_id:'client',connected:true,
    connection_generation:1,executor_generation:1,capabilities:['desktop_control'],workspaces:[{workspace_id:'remote',path:'D:\\approved',temporary_path:'D:\\approved\\tmp',scope_id:'remote-scope',default:true}]}]})
  const binding = {state:'active',activationId:'real-root-activation',dshSessionId:'root',voiceSessionId:'voice',epoch:1,revision:1,
    callbacks:{async send(path,payload){calls.push({path,payload});return {device_id:'client',connection_generation:1,executor_generation:1,
      windows:[{windowId:10,processId:20,title:'独立只读查询',className:'Fixture',executablePath:'sample.exe',rect:{x:0,y:0,width:100,height:100},foreground:true,visible:true}]}}},
    routedExecution:{contexts,install(){}}}
  const create = id => {
    const tools = new Map(), child = {id,session:fixtureSession(SessionId(id)),options:{provider:'mock',model:'mock'}}
    child.ctx = {tools:{get:name=>tools.get(name),register:tool=>tools.set(tool.name,tool)}}
    installReadonlyRouting(child,root,binding)
    return {tools,child}
  }
  const first = create('first'), second = create('second'), signal = new AbortController().signal
  const view = await first.tools.get('device_observe').execute({device_id:'client'},{agent:first.child,signal,callId:'query'})
  assert.equal(view.windows[0].title,'独立只读查询')
  assert.equal(calls.length,1)
  assert.equal(calls[0].payload.activation_id,'real-root-activation')
  await assert.rejects(second.tools.get('device_observe').execute({target:view.windows[0].ref},{agent:second.child,signal,callId:'foreign'}),/引用|不存在|失效/u)
  assert.equal(calls.length,1)
  assert.equal(first.tools.has('device_control'),false)
  assert.equal(first.tools.has('device_audio'),false)
  assert.equal(first.tools.has('device_application'),false)
  assert.equal(first.tools.has('computer_run'),false)
  assert.ok(first.tools.has('device_observation_read'))
  assert.equal(first.tools.get('device_observe').parameters.properties.original,undefined)
  assert.deepEqual(first.tools.get('device_file').parameters.properties.action.enum,['list','read'])
})
