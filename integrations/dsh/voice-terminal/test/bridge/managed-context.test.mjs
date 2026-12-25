import assert from 'node:assert/strict'
import test from 'node:test'
import { fixtureSession } from '../session-fixture.mjs'
import { projectManaged, offerPreview, finishStep, currentMaterials, setReminder } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/managed.js'
import { rootHistory, observationStart } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/voice-context-rendering.js'
import { installStepExchange } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/context.js'

import { MANAGED_INSTRUCTIONS, CONTEXT_RESET_NOTICE } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/managed-rules.js'

test('升级后模型与压缩只收到当前规则，保留重置语义、用户引文和原始记录',()=>{
  const rule=text=>({role:'user',source:{kind:'plugin:voice-terminal-shadow-bridge'},content:[{type:'text',text}]})
  const old=rule('MANAGED VOICE SHADOW INSTRUCTIONS\nSource: config/shadow_agent/instructions.md\n\n旧规则')
  old.source.voice_session_boundary={epoch:2}
  const quoted={...old,source:{kind:'user'}}
  const latest=rule(MANAGED_INSTRUCTIONS)
  const original=[old,quoted,latest,latest]
  for(const compact of [false,true]){
    assert.deepEqual(rootHistory(original,'root',compact),[quoted,rule(MANAGED_INSTRUCTIONS+CONTEXT_RESET_NOTICE)])
    assert.deepEqual(rootHistory([latest,old],'root',compact),[rule(MANAGED_INSTRUCTIONS+CONTEXT_RESET_NOTICE)])
  }
  assert.equal(latest.content[0].text,MANAGED_INSTRUCTIONS)
  assert.match(old.content[0].text,/旧规则$/u)
})

const row=(id,instance='left')=>({task_id:'1',instance,event_seq:id,text:'证据'+id,finding_id:'f'+id})
const wire=agent=>({sessionId:agent.id,messages:[{role:'user',content:[{type:'text',text:'已有稳定历史'}]}]})
test('每个代理只看自己的临时材料，重试不换快照，持续观察不增长历史',()=>{
  const root={id:'root'}, child={id:'research'}
  const input=wire(root)
  for(let n=1;n<=100;n++){
    offerPreview(root,[row(n),row(n-1),row(n,'right')],()=>{})
    if(n%5===0)setReminder(root,'当步进度到期')
    const request=projectManaged(root,input)
    assert.equal(request.messages.length,2)
    assert.equal(request.messages[0],input.messages[0])
    assert.equal(request.messages[1].content.length,n%5===0?3:2)
    assert.equal(currentMaterials(root).length,2)
    assert.equal(currentMaterials(root)[0].id,String(n))
    assert.equal(projectManaged(root,wire(root)).messages[1],request.messages[1])
    assert.equal(projectManaged(child,wire(child)).messages.length,1)
    for (const purpose of ['compaction','session-title']) assert.equal(projectManaged(root,{...input,purpose}).messages.length,1)
    finishStep(root)
    assert.equal(currentMaterials(root).length,0)
  }
  assert.equal(input.messages.length,1)
})
test('旧回执与子清单不进入根请求和压缩，用户原文和工具配对不受影响',()=>{
  const frame = kind => ({type:'text',text:JSON.stringify({revision:1,origin:'runtime',kind,content:{ranges:['私有证据']}})})
  const bridge = {kind:'plugin:voice-terminal-shadow-bridge',voice_context:{frames:{}}}
  const user = {type:'text',text:'用户要求继续'}
  const raw = frame('observation_receipt_delivery')
  const original = [
    {role:'user',source:bridge,content:[frame('observation_receipt'),user,raw]},
    {role:'user',source:{kind:'user'},content:[raw]},
    {role:'user',source:{kind:'plugin:voice-checklist',id:'child'},content:[user]},
    {role:'user',source:{kind:'plugin:voice-checklist',id:'root'},content:[user]},
    {role:'assistant',content:[{type:'tool-call',name:'get_latest_context',id:'read'}]},
    {role:'tool',toolCallId:'read',content:[user,raw]},
    {role:'user',source:bridge,content:[{type:'text',text:observationStart}]},
  ]
  const expected=[{...original[0],content:[user]},original[1],original[3],original[4],{...original[5],content:[user]}]
  assert.deepEqual(rootHistory(original,'root'),[...expected,original[6]])
  assert.deepEqual(rootHistory(original,'root',true),expected)
  assert.deepEqual(rootHistory([...original,original[4]],'root'),[...expected,original[4]])
  assert.equal(original[0].content.length,3)
})
test('重要发现独立持久交付，即使任务已退出预览，响应中断也不重复投递',async()=>{
  const listeners={}, acks=[]
  const session=fixtureSession('root')
  const agent={id:'root',session,ctx:{on(name,fn){listeners[name]=fn}}}
  const alarm=row(48,'closed')
  const frame={revision:5,origin:'runtime',kind:'observation_notice',content:{...alarm,notice_id:'n48'}}
  const batch={result:'accepted',revision:5,frames:[frame],diary_preview:[]}
  const binding={handle:{agent},state:'active',activationId:'run',voiceSessionId:'voice',dshSessionId:'root',epoch:1,revision:5,
    callbacks:{async send(_,body){if(body.written_revisions)acks.push(...body.written_revisions);return batch}}}
  installStepExchange(agent,binding)
  const prepare=()=>listeners['agent/pre-step']({agent,step:1,messages:[],signal:new AbortController().signal},
    async()=>({kind:'enter',messages:[{id:'input'}]}))
  const respond=async interrupted=>{
    listeners['session/event'](session,{type:'assistant/message',data:{interrupted,message:{content:[]}}})
    await new Promise(resolve=>setImmediate(resolve))
    finishStep(agent)
  }
  const initial=await prepare()
  assert.equal(initial.messages.length,2)
  listeners['session/event'](session,{type:'user/message',data:initial.messages[1]})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(acks,[5])
  assert.match(JSON.stringify(initial.messages[1]),/观察通知.*证据48/u)
  assert.equal(projectManaged(agent,{...wire(agent),purpose:'compaction'}).messages.length,1)
  assert.doesNotMatch(JSON.stringify(projectManaged(agent,wire(agent))),/证据48/u)
  await respond(true)
  assert.equal((await prepare()).messages.length,1,'已保存的重要通知不重复追加')
  await respond(false)
  assert.deepEqual(acks,[5,5], '后端仍投递同一修订时只补写入确认，不重复提交正文')
})
test('根随步领取只预览最新日记，确认与精简结算独立，重复回执不重写',async()=>{
  const listeners={},requests=[]
  const session=fixtureSession('root')
  const agent={id:'root',session,ctx:{on(name,fn){listeners[name]=fn}}}
  const value={result:'accepted',frames:[],revision:9,diary:[row(1),row(2)],diary_through:2,diary_preview:[row(2)],diary_settlements:[]}
  const binding={handle:{agent},state:'active',activationId:'run',voiceSessionId:'voice',dshSessionId:'root',epoch:1,revision:9,
    callbacks:{async send(_,body){requests.push(body);return value}}}
  installStepExchange(agent,binding)
  const prepare=()=>listeners['agent/pre-step']({agent,step:2,messages:[],signal:new AbortController().signal},
    async()=>({kind:'enter',messages:[]}))
  assert.deepEqual((await prepare()).messages,[])
  assert.equal(requests.length,1)
  const projected=projectManaged(agent,wire(agent))
  assert.match(JSON.stringify(projected),/证据2/)
  assert.doesNotMatch(JSON.stringify(projected),/证据1/)
  listeners['session/event'](session,{type:'assistant/message',data:{message:{content:[{type:'tool-call',name:'read'}]}}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(requests.at(-1).diary_through,2)
  assert.doesNotMatch(JSON.stringify(session.snapshotEvents()),/证据2/)
  finishStep(agent)
  delete value.diary;delete value.diary_through
  value.diary_preview=[]
  const from='2026-12-19T19:22:43+08:00',to='2026-12-19T19:22:44+08:00'
  value.diary_settlements=[{...row(3),status:'completed',settlement_id:'done',recorded_at:to,ranges:[{asset_id:'private-asset',from,to}]}]
  const next=await prepare()
  assert.equal(next.messages.length,1)
  assert.match(JSON.stringify(next.messages),/观察结算.*证据3/)
  const text=next.messages[0].content.map(part=>part.text).join('')
  assert.ok(text.includes(from)&&text.includes(to))
  assert.doesNotMatch(text,/private-asset/u)
  listeners['session/event'](session,{type:'user/message',data:next.messages[0]})
  assert.deepEqual(requests.at(-1).diary_settlement_ids,['done'])
  assert.deepEqual((await prepare()).messages,[])
  assert.deepEqual(requests.at(-1).diary_settlement_ids,['done'])
})
