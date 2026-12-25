import test from 'node:test'
import assert from 'node:assert/strict'
import { fields, jobAccounting } from '../scripts/dsh-diagnose/lib/job-accounting.mjs'

const tool = (step, job_id, text, time) => [
  {type:'step/start',time:time-2,data:{turn:1,step}},
  {type:'tool/call',time,data:{turn:1,step,callId:'c'+step,name:'job_output',arguments:JSON.stringify({job_id})}},
  {type:'tool/result',time:time+1,data:{message:{toolCallId:'c'+step,content:[{text}]}}},
]
const notice = {id:'n',source:{kind:'tool-jobs'},content:[{text:'background job j (voice-tool: observe) finished [status: completed]. Output:\n原始图文已就绪'}]}
const registered = {type:'job/registered',time:1,data:{jobId:'j',owner:'root',label:'observe',toolCall:{callId:'a'}}}
const inserted = {type:'agent/inbox/spliced',time:10,data:{target:'next-step',start:0,inserted:[notice]}}
const settled = {type:'job/settled',time:9,data:{jobId:'j',status:'completed'}}
test('只入箱又撤回不会计为正式交付，运行中空读与必要终态读取分开统计',()=>{
  const {totals,jobs}=jobAccounting([registered,...tool(1,'j','(no new output)\n[status: running]',5),
    settled,inserted,...tool(2,'j','完成',14),{type:'agent/inbox/spliced',time:16,data:{
      target:'next-step',start:0,removedCount:1,outcome:'canceled',inserted:[]}},
    {type:'step/start',time:20,data:{turn:1,step:3}}])
  assert.equal(Object.keys(fields).length,23)
  assert.equal(totals.manual_result_reads,2)
  assert.equal(totals.empty_running_reads,1)
  assert.equal(totals.same_job_repeat_reads,1)
  assert.equal(totals.delivery_only_steps,1)
  assert.equal(totals.no_new_information_steps,1)
  assert.equal(totals.automatic_deliveries,0)
  assert.equal(totals.estimated_cost_usd,null)
  assert.equal(jobs[0].messages[0].withdrawn,16)
  assert.deepEqual(totals.settlement_to_model_input_ms,[11])
})
test('图文就绪与原件分别归因，正式消息不自带步骤号，暂停记录按轮次结算',()=>{
  const {totals}=jobAccounting([registered,settled,inserted,{type:'step/start',time:14,data:{turn:1,step:2}},
    {type:'user/message',time:16,data:notice},
    {type:'user/message',time:17,data:{id:'n2',source:{voice_job:{job_id:'j'}}}},
    {type:'user/message',time:19,data:{id:'n3',source:{voice_job:{job_id:'j'}}}},
  ],[true,false].map(paused=>({type:'voice/batch',data:{turn:1,step:1,paused,at_ms:paused?1:8,reason:'job'}})))
  assert.equal(totals.rich_handoff_steps,1)
  assert.equal(totals.automatic_deliveries,2)
  assert.equal(totals.duplicate_deliveries,1)
  assert.deepEqual(totals.settlement_to_model_input_ms,[8])
  assert.deepEqual(totals.actual_wait_ms,[7])
})

test('追踪区分同一步内多次准备、不同角色、失败复用和独立单次查验',()=>{
  const events=[{type:'step/start',time:1,data:{turn:1,step:1}},
    {type:'tool/call',time:2,data:{turn:1,step:1,callId:'c',name:'continue_independent_work',arguments:'{}'}}]
  const request=(phase,at_ms,transport_index,owner='parent')=>({type:'voice/request',
    data:{owner,attempt_id:'a',activation_id:'p',turn:1,step:1,phase,at_ms,transport_index}})
  const observe=(phase,call_id,prior_call_id,purpose_hash)=>({type:'voice/observation',
    data:{owner:'parent',phase,call_id,prior_call_id,purpose_hash,activation_id:'p'}})
  const {diagnostics,totals}=jobAccounting(events,[request('host_started',1),request('host_started',2,0,'child'),
    request('prepared',3,1),request('prepared',4,2),request('http_accepted',6,2),request('recorded',9),
    observe('blocked','x',undefined,'h'),observe('suppressed','y','x','h'),observe('single_check','z','x')],'parent')
  assert.equal(diagnostics.attempts.length,1)
  assert.deepEqual(diagnostics.attempts[0].transports,[{index:1,prepared_ms:3},{index:2,prepared_ms:4,http_accepted_ms:6}])
  assert.equal(diagnostics.standalone_declarations,1)
  assert.equal(diagnostics.repeated_starts,1)
  assert.equal(diagnostics.single_checks_after_block,1)
  assert.deepEqual(diagnostics.observations.map(r=>r.same_purpose),[null,true,null])
  assert.equal(totals.same_failure_reissues,null)
})

test('重复资料读取只报告同轮同参数的调用关联，不保存路径或认定空转',()=>{
  const call=(turn,step,resource)=>({type:'tool/call',time:step,data:{turn,step,name:'read',callId:turn+'-'+step,arguments:JSON.stringify({file_path:resource})}})
  const result=jobAccounting([call(1,1,'private-a'),call(1,2,'private-b'),call(1,3,'private-a'),call(2,1,'private-a')])
  assert.deepEqual(result.diagnostics.repeated_queries,[{tool:'read',step:'1/3',call_id:'1-3',prior_call_id:'1-1'}])
  assert.equal(result.totals.no_new_information_steps,0)
  assert.doesNotMatch(JSON.stringify(result),/private-/u)
})

test('委派结果进消息的同一步查看作业列表，单列记录而不推断空转',()=>{
  const result=jobAccounting([
    {type:'step/start',time:0,data:{turn:2,step:4}},
    {type:'user/message',time:1,data:{id:'m',source:{kind:'plugin:voice-agent-delivery'}}},
    {type:'tool/call',time:2,data:{turn:2,step:4,name:'job_list',callId:'c',arguments:'{}'}},
    {type:'step/start',time:3,data:{turn:2,step:5}},
    {type:'tool/call',time:4,data:{turn:2,step:5,name:'job_list',callId:'d',arguments:'{}'}},
  ])
  assert.equal(result.diagnostics.job_lists_on_delivery,1)
  assert.equal(result.diagnostics.repeated_queries.length,1)
  assert.equal(result.totals.no_new_information_steps,0)
})
