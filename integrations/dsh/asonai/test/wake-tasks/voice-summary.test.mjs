import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {testBundle} from '../bundle-paths.mjs'
import {executeTool} from '../fixtures/execute-tool.mjs'

const kit=createRequire(new URL('../../../../../.local/build/dsh/alpha1/source/apps/cli/package.json',import.meta.url))

test('仅语音根的提醒正文默认摘要，完整查询与结构化原件保留历史',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voice-summary-'))
  const path=join(dir,'tasks.json')
  const releases=[]
  const env={ASONAI_DSH_TASKS_ACTIVE:'1',ASONAI_DSH_TASKS_PATH:path,
    ASONAI_DSH_LEGACY_WAKE_PATH:'',ASONAI_DSH_CALLBACK_ORIGIN:'',ASONAI_DSH_BRIDGE_TOKEN:''}
  const previous=Object.entries(env).map(([key])=>[key,process.env[key]])
  t.after(async()=>{
    try {
      for(const release of releases.reverse()) if(typeof release==='function') await release()
    } finally {
      for(const [key,value] of previous) {
        if(value===undefined)delete process.env[key]
        else process.env[key]=value
      }
      rmSync(dir,{recursive:true,force:true})
    }
  })
  Object.assign(process.env,env)
  const load=name=>import(new URL('lib/'+name+'.js',testBundle))
  const {TaskService}=await load('wake-tasks/task-service')
  const s=new TaskService()
  const ids=[]
  try {
    for(const n of [0,20,200])ids.push((await s.create({title:'周期'+n,prompt:'喝水',every_seconds:3600})).id)
    ids.push((await s.create({title:'单次',prompt:'开窗',after_seconds:3600})).id)
  } finally {await s.close()}
  const data=JSON.parse(readFileSync(path,'utf8'))
  const stamp='2026-01-01T00:00:00Z'
  for(const [i,n] of [0,20,200].entries()){
    const row=data.tasks[i]
    row.history=Array.from({length:n},(_,j)=>({messageId:'历史'+j,deliveredAt:stamp,prompt:'原正文'}))
    row.last_triggered_at=stamp
    row.occurrence=n+1
  }
  // 既有存储可包含宿主支持的 rrule（日历重复规则），项目创建工具不新增该参数。
  const archiveRow=data.tasks[1]
  archiveRow.status='archived'
  archiveRow.record={id:ids[1],kind:'rrule',title:'日历规则',prompt:'喝水',scheduledAt:'2026-01-01T00:00:00.000Z',
    rrule:'DTSTART:20260101T000000Z\nRRULE:FREQ=DAILY'}
  delete archiveRow.loop
  writeFileSync(path,JSON.stringify(data))
  // 经过锁定宿主的参数冻结、返回值快照和正文渲染，不能直接把原对象传给渲染器。
  const {Context}=kit('@deepseek-ai/cordis')
  const ctx=new Context()
  releases.push(()=>ctx.fiber.dispose())
  await ctx.plugin(kit('@deepseek-ai/dsh-agent-loop-testkit').MemorySessionDataService)
  await ctx.plugin(kit('@deepseek-ai/dsh-session-projection').default)
  await ctx.plugin(kit('@deepseek-ai/dsh-system-prompt').default)
  await ctx.plugin(kit('@deepseek-ai/dsh-tools').default)
  await ctx.plugin(kit('@deepseek-ai/dsh-tool-registry-native'))
  const agent={ctx,id:'fixture',session:{id:'fixture',deriveMessages:()=>[]}}
  const {apply}=await load('wake-tasks/index')
  apply({effect:fn=>{const release=fn();releases.push(release);return release},
    webServer:{register:()=>()=>{}},on:()=>{},agents:{list:()=>[agent]},subagents:{rootOf:a=>a}})
  let sequence=0
  async function call(name,args={}){
    const result=await executeTool(ctx.tools,{agent,name,arguments:args,callId:'wake-'+(++sequence),
      signal:new AbortController().signal})
    if(result.isError)throw new Error(result.error.message)
    return {value:result.value,body:JSON.parse(result.content[0].text)}
  }
  const list=args=>call('wake_task_list',args)
  const ordinary=await list()
  assert.deepEqual(ordinary.body,ordinary.value)
  const {registerVoiceScope}=await load('shared/voice-scope')
  registerVoiceScope(agent,{voiceSessionId:'fixture',epoch:1})
  const short=await list()
  assert.deepEqual(short.value,ordinary.value)
  assert.deepEqual(short.body.map(x=>x.history_summary.retained_count),[0,20,200,0])
  assert.equal(short.body[0].last_triggered_at,stamp)
  assert.equal(short.body[0].history_summary.last_delivered_at,null)
  assert.ok(short.body.every(x=>!('delivery_history' in x)))
  assert.equal(short.body[2].history_summary.last_delivered_at,stamp)
  assert.deepEqual((await list({task_id:ids[2],detail:false})).body,[short.body[2]])
  assert.deepEqual((await list({detail:true})).body,ordinary.body)
  await assert.rejects(list({task_id:'missing'}),/任务不存在/)
  const archive=await call('wake_task_delete',{id:ids[1]})
  assert.equal(archive.body.cancellation,'already_completed')
  assert.ok(archive.body.message)
  assert.equal(archive.body.history_summary.retained_count,20)
  assert.deepEqual(archive.value.delivery_history,ordinary.value[1].delivery_history)
  const update=await call('wake_task_update',{id:ids[2],title:'新名称'})
  assert.equal(update.body.history_summary.retained_count,200)
  assert.equal(update.value.delivery_history.length,200)
  const cancel=await call('cancel_wake',{task_id:ids[2]})
  assert.equal(cancel.body.status,'cancelled')
  assert.ok(!('delivery_history' in cancel.body))
  assert.deepEqual((await list({task_id:ids[2],detail:true})).body,[cancel.value])
  const changed=await call('wake_task_update',{id:ids[0],at:new Date(Date.now()+3600000).toISOString()})
  assert.equal(changed.body.rule_kind,'at')
  assert.equal(changed.body.history_summary?.retained_count,0)
  const next=await call('wake_task_update',{id:ids[0],title:'已改为单次'})
  assert.deepEqual(next.body,next.value)
  const recurring=await call('wake_task_update',{id:ids[0],every_seconds:3600})
  assert.equal(recurring.body.history_summary.retained_count,0)
  const single=await call('wake_task_delete',{id:ids[3]})
  assert.deepEqual(single.body,single.value)
})
