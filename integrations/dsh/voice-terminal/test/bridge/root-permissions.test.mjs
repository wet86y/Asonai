import assert from 'node:assert/strict'
import test from 'node:test'
import { rootPermissionProjection, ensureRootPermission, isVoicePermissionRoot } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/root-permissions.js'
import { permissionSnapshot, notifyPermissions } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/permissions.js'

function fixture({preset='shadow-agent',depth=0,raw='workspace-write',mode='workspace-write',policy='ask'}={}) {
  let value = raw
  const calls = [], notifications = []
  const state = {revision:3,preset:raw}
  const services = { agentPresets:{composedPreset:()=>preset}, sandboxPolicy:{resolve:()=>({mode})},
    approval:{overrideOf:()=>policy}, permissionPresets:{current:()=>value,set(_session,name){calls.push(name);value=name}},
    voiceProjections:{permissions:{stateOf:()=>state}}, sessions:{flush:async()=>true},
    voiceAgentTasks:{deliveries:{callback:async(_agent,path,payload)=>{notifications.push({path,payload});return {result:'accepted'}}}},
  }
  const ctx = {get:name=>services[name],sessions:services.sessions,logger:{warn:()=>{}}}
  const agent = {ctx,options:{},session:{header:{delegationDepth:depth}}}
  const binding = {state:'active',voiceSessionId:'voice',dshSessionId:'root',epoch:1,handle:{agent}}
  return {ctx,agent,binding,calls,state,notifications}
}
test('根执行前修复低层混合权限，不提升任何子代理或其他预设',()=>{
  for (const input of [{raw:'auto',mode:'danger-full-access',policy:'never'}, {mode:'read-only'}, {policy:'never'}]) {
    const state=fixture(input);ensureRootPermission(state.agent);assert.deepEqual(state.calls,['workspace-write'])
  }
  const full=fixture({raw:'danger-full-access',mode:'danger-full-access',policy:'never'});ensureRootPermission(full.agent);assert.deepEqual(full.calls,['danger-full-access'])
  for (const input of [{depth:1},{preset:'standard'}]) {
    const state=fixture(input);assert.equal(isVoicePermissionRoot(state.agent),false);ensureRootPermission(state.agent);assert.deepEqual(state.calls,[])
  }
})
test('权限修订仅随权限事件变化，保留原始auto身份',()=>{
  const initial=rootPermissionProjection.init()
  assert.equal(rootPermissionProjection.apply(initial,{type:'turn/start',seq:9,data:{turn:1}}),initial)
  const selected=rootPermissionProjection.apply(initial,{type:'permission/preset',seq:10,data:{preset:'auto'}})
  assert.deepEqual(rootPermissionProjection.apply(selected,{type:'approval/policy',seq:11,data:{policy:'never'}}),{revision:12,preset:'auto'})
})
test('空闲根权限通知合并旋钮中间事件，未知和已释放绑定不发送',async()=>{
  const state=fixture()
  notifyPermissions(state.ctx,state.binding);notifyPermissions(state.ctx,state.binding)
  state.state.revision=5
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.notifications.length,1)
  assert.equal(state.notifications[0].path,'/api/internal/dsh-bridge/session.permissions')
  assert.equal(state.notifications[0].payload.permissions.revision,5)
  assert.equal('activation_id' in state.notifications[0].payload,false)
  state.binding.state='retired'
  assert.equal(permissionSnapshot(state.ctx,state.binding),null)
  notifyPermissions(state.ctx,state.binding);await new Promise(resolve=>setImmediate(resolve));assert.equal(state.notifications.length,1)
})
