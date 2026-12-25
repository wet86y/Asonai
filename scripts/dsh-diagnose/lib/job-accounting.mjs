import { createHash } from 'node:crypto'

/** 单会话事件按真实顺序归因。计数只描述可观察事实，不估算“浪费”。 */
export const fields = {
  model_attempts:'模型请求尝试，优先使用传输出口记录，缺失时仅计宿主持久事件',
  model_steps:'宿主模型步骤，独立主语音按其独立调用记录',
  tool_calls:'模型工具调用次数', foreground_completions:'预算内直接完成',
  background_promotions:'自动转入后台', automatic_deliveries:'记录了正文或正式失败的自动作业消息，排除仅提示就绪的旧通知',
  manual_result_reads:'主动读作业或原件的次数', empty_running_reads:'没有新增输出的运行中读取',
  same_job_repeat_reads:'同作业跨读取入口超过首次的次数', rich_handoff_steps:'出现图文就绪转接提示的步骤，按步骤去重',
  duplicate_deliveries:'同一宿主作业重复进入正式消息的次数', actual_wait_ms:'显式等待调用和自动暂停的耗时样本（毫秒）',
  steer_response_ms:'准入用户插话入箱到下一模型步骤接纳的耗时样本（毫秒）',
  settlement_to_delivery_ms:'实际结算到结果入箱的耗时样本（毫秒）',
  settlement_to_model_input_ms:'结算到正式结果首次写入请求上下文的耗时样本（毫秒），供应商接收另核对',
  wake_source:'自动暂停的解除来源', no_new_information_steps:'无新增输入且只获得未完成空回的步骤',
  same_failure_reissues:'同一未恢复故障下，首次失败后的重复发起，需业务回执确认',
  delivery_only_steps:'只读取调用发出前已结算的作业且获非空回执的步骤，可能有必要读取',
  duplicate_side_effects:'经执行端回执确认的重复副作用，缺少证据时留空',
  stale_wakes:'已失效激活被错误唤醒，缺少证据时留空',
  estimated_cost_usd:'按用量回执估算的模型费（美元）',unconfirmed_attempts:'传输出口记录中未取得完整用量的尝试',
}
function parse(raw){
  if (raw && typeof raw === 'object') return raw
  try {return JSON.parse(raw)} catch {return {}}
}
const queries = new Set(['job_list','read','read_image','web_fetch','web_search','research_cards','device_observe','device_observation_image','capture_screen'])
const readTools = new Set(['job_output','approval_job_result'])
const empty = text => /^\(no new output\)\s*\[status: (running|stopping)\b/u.test(text)
  || ['running','stopping','waiting_approval'].includes(parse(text)?.status)
function jobOf(message) {
  if (message?.source?.voice_job) return message.source.voice_job.job_id
  if (message?.source?.kind==='tool-jobs') return /^background job (\S+)/u.exec(message.content?.[0]?.text)?.[1]
}
/** 保留原 23 项指标，另列可审计的分阶段请求和观察行为，不将模型重问计成实际执行。 */
function requestDiagnostics(records, steps, calls) {
  const observations=[], attempts=[], active=new Map(), failed=new Map()
  for(const {type,data:d} of records){
    if(!d)continue
    if(type==='voice/observation'){
      const prior=failed.get(d.prior_call_id)
      const item={call_id:d.call_id,step:calls.get(d.call_id),activation_id:d.activation_id,phase:d.phase,at_ms:d.at_ms,
        prior_call_id:d.prior_call_id,same_purpose:prior&&d.purpose_hash?prior.purpose_hash===d.purpose_hash:null}
      if(['blocked','unknown'].includes(d.phase))failed.set(d.call_id,d)
      observations.push(item)
      continue
    }
    if(type!=='voice/request')continue
    const key=JSON.stringify([d.owner,d.epoch,d.activation_id,d.turn,d.step,d.attempt_id])
    if(d.phase==='host_started'){
      const attempt={owner:d.owner,turn:d.turn,step:d.step,activation_id:d.activation_id,attempt_id:d.attempt_id,
        host_started_ms:d.at_ms,transports:[]}
      attempts.push(attempt)
      active.set(key,attempt)
      continue
    }
    const attempt=active.get(key)
    if(!attempt)continue // 有界追踪可能从一次调用中段开始，不能补造缺失的发起时间。
    if(d.phase==='prepared')attempt.transports.push({index:d.transport_index,prepared_ms:d.at_ms})
    if(d.phase==='http_accepted'){
      const row=attempt.transports.find(x=>x.index===d.transport_index)
      if(row)row.http_accepted_ms=d.at_ms
    }
    if(['recorded','failed','abandoned'].includes(d.phase)){
      attempt.finished_ms=d.at_ms
      attempt.outcome=d.phase
      active.delete(key)
    }
  }
  return {attempts,observations,
    standalone_declarations:[...steps.values()].filter(s=>s.declarations>0&&s.declarations===s.tool_count).length,
    job_lists_on_delivery:[...steps.values()].reduce((total,s)=>total+(s.delivery_received?s.list_count??0:0),0),
    repeated_starts:observations.filter(x=>x.phase==='suppressed').length,
    single_checks_after_block:observations.filter(x=>x.phase==='single_check').length}
}

export function jobAccounting(events, records=[], owner) {
  // 语音根追踪可同时包含直接子会话的请求，不能按相同轮次混加。
  if(owner!==undefined)records=records.filter(r=>r.data?.owner===owner || (!r.data?.owner && r.type==='voice/batch'))
  const totals=Object.fromEntries(Object.keys(fields).map(k=>[k,k.endsWith('_ms') || k==='wake_source'?[]:0]))
  for(const key of ['same_failure_reissues','duplicate_side_effects','stale_wakes','estimated_cost_usd','unconfirmed_attempts'])totals[key]=null
  const jobs=new Map(),open=new Map(),seen=new Set(),inputs=new Map(),steps=new Map(),pauses=new Map()
  const queues=new Map(), messages=new Map(), calls=new Map(), collected=new Set()
  const queriesInTurn=new Map(), repeated_queries=[]
  let activeStep
  for(const event of events){
    const {type,time,data:d}=event
    if (!d)continue
    const stepKey=d.turn+'/'+d.step
    if(type==='assistant/message'||type==='assistant/attempt')totals.model_attempts++
    if(type==='turn/start')queriesInTurn.clear()
    if(type==='step/start'){
      activeStep = {turn:d.turn, step:d.step, time, reads:[], other:false, input:false}
      steps.set(stepKey,activeStep)
      // 主动领取通过上一批工具回执交给下一步骤。未开始下一步的原件不计入请求时延。
      for(const job of collected){
        if(job.first_input!==undefined)continue
        job.first_input=time
        totals.settlement_to_model_input_ms.push(time-job.settled)
      }
      collected.clear()
      totals.model_steps++
    }
    if(type==='step/end')activeStep=undefined
    if(type==='job/registered')jobs.set(d.jobId,{id:d.jobId,owner:d.owner,tool:d.label,
      call_id:d.toolCall?.callId,step:calls.get(d.toolCall?.callId),registered:time,reads:[],messages:[]})
    if(type==='job/settled'&&jobs.has(d.jobId)) Object.assign(jobs.get(d.jobId),{settled:time,status:d.status})
    if(type==='agent/inbox/spliced'){
      const queue=queues.get(d.target)??[]
      const inserted=d.inserted??[]
      for (const id of queue.splice(d.start,d.removedCount??0,...inserted.map(m=>m.id))){
        const row=messages.get(id)
        if(row)row[d.outcome==='canceled'?'withdrawn':'removed']=time
      }
      queues.set(d.target,queue)
      for(const m of inserted){
        const job=jobs.get(jobOf(m))
        if(job && job.settled!==undefined){
          const entry={id:m.id,inserted:time}
          job.messages.push(entry)
          messages.set(m.id,entry)
          totals.settlement_to_delivery_ms.push(time-job.settled)
        }
        if(m.source?.kind==='user'||m.source?.voice_context?.steer) inputs.set(m.id,inputs.get(m.id)??time)
      }
    }
    if(type==='user/message'){
      // 正式消息自身没有轮次、步骤字段，按所在步骤的起止事件关联。
      const step=activeStep
      if(step && d.source?.kind==='plugin:voice-agent-delivery')step.delivery_received=true
      if(step && !['time-context','runtime-context','plugin:voice-checklist'].includes(d.source?.kind))step.input=true
      if(inputs.has(d.id)&&step?.step>1) totals.steer_response_ms.push(time-inputs.get(d.id))
      const job=jobs.get(jobOf(d))
      if(!job)continue
      const message=job.messages.find(m=>m.id===d.id)
      if(message){
        message.logged=time
        message.input_step=step && step.turn+'/'+step.step
      }
      if(d.source?.kind==='tool-jobs'){
        const body=d.content?.[0]?.text??''
        if(body.includes('原始图文已就绪')){
          if(step)step.rich=true
          continue
        }
        if(!body.includes('Output:')&&job.status==='completed')continue
      }
      if(job.delivered)totals.duplicate_deliveries++
      job.delivered=true
      totals.automatic_deliveries++
      if(job.settled!==undefined&&job.first_input===undefined){
        job.first_input=time
        totals.settlement_to_model_input_ms.push(time-job.settled)
      }
    }
    if(type==='tool/call'){
      calls.set(d.callId,stepKey)
      totals.tool_calls++
      const args=parse(d.arguments)
      // 仅比较同轮同工具的完全相同参数。不输出参数或正文，资料重新读取不据此判作空转。
      if(queries.has(d.name)){
        const key=createHash('sha256').update(JSON.stringify([d.turn,d.name,d.arguments])).digest('hex')
        const previous=queriesInTurn.get(key)
        if(previous)repeated_queries.push({tool:d.name,step:stepKey,call_id:d.callId,prior_call_id:previous})
        queriesInTurn.set(key,d.callId)
      }
      const step=steps.get(stepKey)
      if(step){
        step.tool_count=(step.tool_count??0)+1
        if(d.name==='job_list')step.list_count=(step.list_count??0)+1
        if(d.name==='continue_independent_work')step.declarations=(step.declarations??0)+1
        if(!readTools.has(d.name))step.other=true
      }
      open.set(d.callId,{name:d.name,step,stepKey,time,id:args?.job_id,wait:args?.wait===true||d.name==='wait_agent'})
    }
    if(type!=='tool/result')continue
    const call=open.get(d.message.toolCallId)
    if(!call)continue
    open.delete(d.message.toolCallId)
    const text=d.message.content.map(p=>p.text??'').join('\n')
    const phase=d.meta?.voice_job?.phase
    if(phase==='foreground')totals.foreground_completions++
    if(phase==='promoted'||(!phase&&parse(text)?.status==='running'&&parse(text)?.job_id?.startsWith?.('voice-tool-')&&!readTools.has(call.name)))totals.background_promotions++
    if(call.wait)totals.actual_wait_ms.push(time-call.time)
    if(!readTools.has(call.name))continue
    totals.manual_result_reads++
    const job=jobs.get(call.id)
    const key=call.id
    if(call.id&&seen.has(key))totals.same_job_repeat_reads++
    if(call.id)seen.add(key)
    const noOutput=empty(text)
    if(noOutput&&parse(text)?.status!=='waiting_approval')totals.empty_running_reads++
    const read={step:call.stepKey,call_id:d.message.toolCallId,at:call.time,receipt:time,tool:call.name,empty:noOutput,error:!!d.message.isError,rich:text.startsWith('原始图文已就绪'),
      after_settlement:job?.settled!==undefined&&job.settled<=call.time,
      settled_before_step:job?.settled!==undefined&&job.settled<=call.step?.time,after_delivery:job?.delivered===true}
    if(job?.settled!==undefined&&job.settled<=time&&!read.error&&!read.rich&&!read.empty)collected.add(job)
    job?.reads.push(read)
    call.step?.reads.push(read)
  }
  for(const step of steps.values()){
    if(step.rich||step.reads.some(r=>r.rich))totals.rich_handoff_steps++
    if(step.other||!step.reads.length)continue
    if(!step.input&&step.reads.every(r=>r.empty))totals.no_new_information_steps++
    if(step.reads.every(r=>r.after_settlement&&!r.empty&&!r.error))totals.delivery_only_steps++
  }
  for(const {type,data:d} of records){
    if(type==='voice/job'){
      const job=jobs.get(d.job_id)
      if(job){
        job.activation_id=d.activation_id
        job.call_id??=d.call_id
        const trace = job.trace ??= []
        trace.push({phase:d.phase,at:d.at_ms})
      }
    }
    if(type!=='voice/batch')continue
    const key=d.turn+'/'+d.step
    if(d.paused)pauses.set(key,d.at_ms)
    else{
      totals.wake_source.push(d.reason)
      if(Number.isFinite(pauses.get(key))&&Number.isFinite(d.at_ms))totals.actual_wait_ms.push(d.at_ms-pauses.get(key))
    }
  }
  return {totals,jobs:[...jobs.values()],steps:[...steps.values()],diagnostics:{...requestDiagnostics(records, steps, calls),repeated_queries}}
}
