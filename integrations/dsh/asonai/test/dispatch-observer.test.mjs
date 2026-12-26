import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchObserver } from '../../../../.local/build/dsh/bundles/asonai-test/lib/subagents/dispatch-observer.js'

test('选区切换回执未知不重复派发，旧状态不能当成新选区已应用',async()=>{
  const task=newTask('T01'), f=fixture([task])
  await dispatchObserver(f.ctx,task,command('create','继续翻译',{target:'窗口甲'}))
  f.setStartError('OUTCOME_UNKNOWN 回执未知')
  const result=await dispatchObserver(f.ctx,task,command('guide','改为总结',{target:'窗口乙'}))
  assert.match(result.error,/回执未知/u)
  assert.equal(task.data.pendingGuide,undefined)
  assert.equal(task.data.selection.target,'窗口甲')
  assert.equal(f.calls.filter(call=>call.operation==='update').length,0)
  assert.equal(f.calls.filter(call=>call.target==='窗口乙').length,1)
})
const command = (action, message = '', options = {}, id = action) => ({ id, action, message, options, materials: [] })
const newTask = id => ({ id, type: 'observer', name: id, status: 'creating', data: {} })

function fixture(tasks = []) {
  const slots = new Map(), calls = [], binding = {}, events = []
  let number = 0, rejectStart, rejectUpdate, gate
  const idle = id => ({ task_id:id, requested:false, state:'idle' })
  const status = id => slots.get(id) ?? idle(id)
  const ctx = {
    tasks, binding, root:{session:{snapshotEvents:()=>events}}, save(){},
    async call(name,args,suffix) {
      assert.equal(name,'screen_companion')
      const id = args.task_id ?? '1'
      calls.push({ ...args, suffix })
      if (args.operation === 'status') return { companion: { ...status(id), ...(args.task_id ? {} : {
        tasks:[...slots.values()].filter(item=>item.task_id!=='1'),
      }) } }
      if (args.operation === 'start') {
        if (rejectStart) throw new Error(rejectStart)
        if (gate) await gate.promise
        const previous = slots.get(id)
        const worker = previous && !args.restart ? previous.observer.worker_id : `worker-${++number}`
        const assignment = Object.fromEntries(['focus','wake_voice_when','wake_root_when'].map(key=>[key,args[key]]))
        const facts = { task_id:id, requested:true, state:'running', device_id:args.device_id ?? 'device',
          capture_images:true, capture_structure:false, capture_audio:false, ...(args.region ? {region:args.region} : {}),
          watch_regions:args.regions ?? args.watch_regions ?? (args.target===previous?.target && !args.restart ? previous.watch_regions : []),
          target:args.target,
          observer:{ worker_id:worker, revision:(previous?.observer?.revision ?? 0)+1, assignment, status:'running' } }
        slots.set(id,facts)
        return {companion:facts}
      }
      if (args.operation === 'update') {
        if (rejectUpdate) throw new Error(rejectUpdate)
        const prior = status(id)
        assert.equal(prior.requested,true)
        const assignment = Object.fromEntries(['focus','wake_voice_when','wake_root_when'].map(key=>[key,args[key]]))
        const facts = { ...prior,watch_regions:args.regions ?? args.watch_regions ?? prior.watch_regions,observer:{...prior.observer,assignment,revision:prior.observer.revision+1} }
        slots.set(id,facts)
        return {companion:facts}
      }
      assert.equal(args.operation,'stop')
      slots.set(id,idle(id))
      return {companion:status(id)}
    },
  }
  return {ctx,calls,slots,setStartError:value=>rejectStart=value,setUpdateError:value=>rejectUpdate=value,
    setGate:value=>gate=value, status}
}

test('观察创建占用独立空闲槽、继承通知条件，仅发送一次旧工具指导', async()=>{
  const first=newTask('T01'), second=newTask('T02'), f=fixture([first,second])
  const done=await dispatchObserver(f.ctx,first,command('create','跟踪下载',{target:'window.ref',wake_voice_when:'完成时告知'}))
  assert.equal(done.capture_state,'running')
  await dispatchObserver(f.ctx,second,command('create','跟踪下载',{target:'desktop'}))
  assert.notEqual(first.data.slot,second.data.slot)
  assert.notEqual(first.agent,second.agent)
  assert.ok(f.calls.filter(row=>row.operation==='start').every(row=>row.restart===true))
  const updated=await dispatchObserver(f.ctx,first,command('guide','另外记录错误码'))
  assert.doesNotMatch(f.calls.at(-1).focus,/跟踪下载|最新要求/s)
  assert.match(f.calls.at(-1).focus,/另外记录错误码/)
  assert.equal(f.calls.at(-1).wake_voice_when,'完成时告知')
  assert.equal(f.calls.at(-1).operation,'update')
  assert.equal(updated.effective_assignment.focus,first.data.assignment.focus)
  assert.equal(first.data.selection.target,'window.ref')
})

test('观察修改选区被拒时仍应用自然语言引导，保留已确认目标及失败说明', async()=>{
  const task=newTask('T01'), f=fixture([task])
  await dispatchObserver(f.ctx,task,command('create','初始任务',{target:'window.ref'}))
  f.setStartError('选区参数不合法')
  const result=await dispatchObserver(f.ctx,task,command('guide','展示最新结论',{region:{x:-1}}))
  assert.match(result.configuration_error,/选区参数不合法/)
  assert.match(task.data.assignment.focus,/展示最新结论/)
  assert.equal(task.data.selection.region,undefined)
  assert.equal(task.data.selection.target,'window.ref')
  assert.deepEqual(f.calls.slice(-4).map(row=>row.operation),['status','start','status','update'])
})

test('观察专业配置成功后继承已确认目标与设备，停止后可以继续原逻辑任务', async()=>{
  const task=newTask('T01'), f=fixture([task])
  const target='window.ref', region={x:1,y:2,width:3,height:4,reference_width:10,reference_height:10}
  await dispatchObserver(f.ctx,task,command('create','原要求',{target}))
  const original=task.agent
  const result=await dispatchObserver(f.ctx,task,command('guide','关注右边区域',{region}))
  assert.deepEqual(result.existing_main_view,{name:'既有主画面（历史配置）',...region,说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。',detection:'scene_changes'})
  assert.equal(f.calls.at(-1).target,target)
  assert.equal(f.calls.at(-1).device_id,'device')
  assert.equal(f.calls.at(-1).restart,false)
  const interrupted=await dispatchObserver(f.ctx,task,command('interrupt'))
  assert.match(interrupted.error,/没有独立的在途中断/)
  assert.equal(f.calls.at(-1).operation,'status')
  await dispatchObserver(f.ctx,task,command('stop'))
  assert.equal(task.status,'stopped')
  await dispatchObserver(f.ctx,task,command('resume'))
  assert.equal(task.status,'running')
  assert.notEqual(task.agent,original)
  assert.equal(f.calls.at(-1).target,target)
  assert.deepEqual(f.calls.at(-1).region,region)
})

test('旧颜色配置仅保留局部检测含义，正文更新不改采集配置，显式切回场景后旧颜色不会遗留', async()=>{
  const task=newTask('T01'), f=fixture([task])
  const bounds={x:1,y:2,width:3,height:4,reference_width:10,reference_height:10}
  const focused={...bounds,focus_color:'#00aA33',color_tolerance:12}
  const created=await dispatchObserver(f.ctx,task,command('create','检查指示灯',{target:'desktop',region:focused}))
  assert.deepEqual(created.existing_main_view,{name:'既有主画面（历史配置）',...bounds,说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。',detection:'element_changes'})
  await dispatchObserver(f.ctx,task,command('guide','只记录位置变化'))
  assert.equal(f.calls.at(-1).operation,'update')
  assert.equal(f.calls.at(-1).region,undefined)
  assert.deepEqual(task.data.selection.region,focused)
  const scene={...bounds,detection:'scene'}
  const changed=await dispatchObserver(f.ctx,task,command('guide','同时观察附近内容',{region:scene},'scene'))
  assert.deepEqual(changed.existing_main_view,{name:'既有主画面（历史配置）',...scene,说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。',detection:'scene_changes'})
  assert.equal(f.calls.at(-1).operation,'start')
  assert.deepEqual(f.calls.at(-1).region,scene)
  await dispatchObserver(f.ctx,task,command('stop'))
  await dispatchObserver(f.ctx,task,command('resume'))
  assert.deepEqual(f.calls.at(-1).region,scene)
})

test('观察在途指导明确失败后终态续接，只合并一次正文，同槽身份被替换时拒绝误派', async()=>{
  const task=newTask('T01'), f=fixture([task])
  await dispatchObserver(f.ctx,task,command('create','原要求',{target:'desktop'}))
  const guide=command('guide','追加条件',{},'guide-1')
  f.setUpdateError('旧批次刚刚结束，不能更新')
  assert.equal((await dispatchObserver(f.ctx,task,guide)).pending,true)
  const slot=task.data.slot, prev=f.status(slot)
  f.slots.set(slot,{...prev,requested:false,state:'idle',observer:{...prev.observer,status:'completed'}})
  f.setUpdateError(undefined)
  const resumed=await dispatchObserver(f.ctx,task,guide)
  assert.equal(resumed.requested,true)
  assert.equal((task.data.assignment.focus.match(/追加条件/g)??[]).length,1)
  assert.equal(task.data.pendingGuide,undefined)
  f.slots.set(slot,{...f.status(slot),observer:{worker_id:'foreign'}})
  const before=f.calls.length
  assert.match((await dispatchObserver(f.ctx,task,command('stop'))).error,/其他任务使用/)
  assert.deepEqual(f.calls.slice(before).map(row=>row.operation),['status'])
})

test('并发新建观察不会同时占用同一物理槽位', async()=>{
  const first=newTask('T01'), second=newTask('T02'), f=fixture([first,second])
  const gate=Promise.withResolvers()
  f.setGate(gate)
  const a=dispatchObserver(f.ctx,first,command('create','第一任务',{target:'desktop'}))
  const b=dispatchObserver(f.ctx,second,command('create','第二任务',{target:'desktop'}))
  await new Promise(resolve=>setImmediate(resolve))
  const starts=f.calls.filter(row=>row.operation==='start')
  assert.equal(starts.length,2)
  assert.notEqual(starts[0].task_id,starts[1].task_id)
  gate.resolve()
  await Promise.all([a,b])
  assert.notEqual(first.agent,second.agent)
})

test('未指定观察目标不会扩大为全屏采集',async()=>{
  const task=newTask('T01'), f=fixture([task])
  assert.match((await dispatchObserver(f.ctx,task,command('create','观察'))).error,/目标/u)
  assert.equal(f.calls.length,0)
})

test('局部跟踪列表热更新及清空，不覆盖观察代理修改后的当前列表，更换目标时不继承',async()=>{
  const task=newTask('T01'), f=fixture([task])
  const bounds={x:20,y:30,width:40,height:50,reference_width:1050,reference_height:600}
  const initial=[{name:'甲',...bounds},{name:'乙',...bounds,x:150}]
  const created=await dispatchObserver(f.ctx,task,command('create','观察',{target:'desktop',watch_regions:initial}))
  assert.deepEqual(created.regions,initial.map(row=>({...row,detection:'element_changes'})))
  assert.deepEqual(f.calls.at(-1).watch_regions,initial)
  const local=[{name:'丙',...bounds}]
  f.slots.get(task.data.slot).watch_regions=local
  const guided=await dispatchObserver(f.ctx,task,command('guide','继续观察',{},'guide-1'))
  assert.equal(f.calls.at(-1).operation,'update')
  assert.equal(f.calls.at(-1).watch_regions,undefined)
  assert.deepEqual(guided.regions,local.map(row=>({...row,detection:'element_changes'})))
  const cleared=await dispatchObserver(f.ctx,task,command('guide','清空局部列表',{watch_regions:[]},'guide-2'))
  assert.equal(f.calls.at(-1).operation,'update')
  assert.deepEqual(f.calls.at(-1).watch_regions,[])
  assert.deepEqual(cleared.regions,[])
  f.slots.get(task.data.slot).watch_regions=local
  const changed=await dispatchObserver(f.ctx,task,command('guide','观察甲窗口',{target:'window.ref'},'guide-3'))
  assert.equal(f.calls.at(-1).operation,'start')
  assert.equal(f.calls.at(-1).watch_regions,undefined)
  assert.deepEqual(changed.regions,[])
})

test('统一观察区域区分全幅场景及局部自适应，更新时不重启采集目标',async()=>{
  const task=newTask('T01'), f=fixture([task])
  const subtitle={name:'字幕',detection:'element_changes',x:20,y:30,width:40,height:50,reference_width:1050,reference_height:600}
  const regions=[{name:'场景',detection:'scene_changes'},subtitle]
  const created=await dispatchObserver(f.ctx,task,command('create','持续翻译',{target:'desktop',regions}))
  assert.deepEqual(created.regions,regions)
  assert.deepEqual(f.calls.at(-1).regions,regions)
  assert.equal(f.calls.at(-1).region,undefined)
  const changed=await dispatchObserver(f.ctx,task,command('guide','只看字幕',{regions:[subtitle]}))
  assert.equal(f.calls.at(-1).operation,'update')
  assert.deepEqual(changed.regions,[subtitle])
  const details={字幕:{source_bounds:[20,30,60,80]}}
  const status={字幕:{changes:3,method:'stroke'}}
  Object.assign(f.slots.get(task.data.slot),{watch_region_details:details,watch_region_status:status})
  const queried=await dispatchObserver(f.ctx,task,command('query'))
  assert.deepEqual(queried.region_details,details)
  assert.deepEqual(queried.region_status,{字幕:{changes:3,method:'笔画变化'}})
})

test('同槽重新开始沿用已确认区域，失败时不回退为引导旧任务',async()=>{
  const task=newTask('T01'),f=fixture([task])
  const regions=[{name:'字幕',detection:'element_changes'}]
  await dispatchObserver(f.ctx,task,command('create','翻译视频',{target:'desktop',regions}))
  const previous=task.agent,slot=task.data.slot
  await dispatchObserver(f.ctx,task,command('guide','只观察卡顿',{restart:true},'again'))
  assert.equal(f.calls.at(-1).restart,true)
  assert.equal(f.calls.at(-1).task_id,slot)
  assert.deepEqual(f.calls.at(-1).regions,regions)
  assert.notEqual(task.agent,previous)
  assert.equal(task.data.assignment.focus,'只观察卡顿')
  f.setStartError('采集失败')
  const failed=await dispatchObserver(f.ctx,task,command('guide','新目标',{restart:true},'unknown'))
  assert.match(failed.error,/采集失败/)
  assert.equal(f.calls.at(-1).operation,'start')
  assert.equal(task.data.assignment.focus,'只观察卡顿')
})
