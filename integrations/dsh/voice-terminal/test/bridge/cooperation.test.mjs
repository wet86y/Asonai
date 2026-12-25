/** 合成窗口独立记录接收者。只替换设备端口，保留程序对象、参数校验、设备选择和回执。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {createHash} from 'node:crypto'
import {installRootMaterials} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/root-materials.js'
import {SceneControls} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/scene-controls.js'
import {buildComputerBootstrap} from '../../computer-bootstrap.mjs'
import {createProgramTool} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/program-tools.js'
import {registerProgramAuthority} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/program-authority.js'

const bootstrap=buildComputerBootstrap()
test('外部输入必须命中同一控件，缺证、重名和编辑值变化分别处理',()=>{
  const scene=new SceneControls()
  const root={depth:0,controlType:'Window',name:'窗口',automationId:'',enabled:true}
  const field={depth:1,controlType:'Edit',name:'备注',automationId:'notes',enabled:true,elementId:'a'}
  const read=(editProof,hit,incomplete=false)=>scene.observe([root,{...field,editProof}],{processId:1,className:'Demo'},
    {sources:['external-input'],hit},incomplete)
  const initial=read('old','a')
  assert.equal(scene.resolve(initial.controls[1].ref,'setValue').editProof,'old')
  assert.equal(read('new','different').notice,undefined)
  assert.equal(read('newer',undefined).notice,undefined)
  assert.equal(read('latest','a').notice.变化,'编辑内容')
  assert.equal(read('unknown','a',true).notice,undefined)
  assert.equal(read('restored','a').notice,undefined)
  const duplicate=scene.observe([root,field,field],{processId:1,className:'Demo'},{},false)
  assert.ok(duplicate.controls.every(c=>!c.ref))
  assert.equal(scene.resolve(initial.controls[1].ref,'setValue'),undefined)
})
async function fixture(kind){
  const rows=Array.from({length:7},(_,i)=>({id:i===2?4821:7000+i,expanded:false}))
  const received=[],calls=[],sources=[],requests=[]
  const binding={state:'active',activationId:'one',epoch:1,revision:1,voiceSessionId:'v',dshSessionId:'d',
    resolveExecutionDevice:()=>({deviceId:'local',connectionGeneration:1,executorGeneration:1})}
  const exec={agent:{id:'d'},signal:new AbortController().signal}
  registerProgramAuthority(exec,()=>true)
  const tool=createProgramTool(binding,async(path,payload)=>{
    if(path.endsWith('device.observe')){
      calls.push('preview')
      assert.match(payload.request_id,/^scene-/)
      const bytes=Buffer.from('synthetic')
      return {device_id:'local',connection_generation:1,executor_generation:1,
        ...(payload.include_image?{window_image:{media_type:'image/jpeg',width:200,height:200,
          bytes:bytes.length,data_base64:bytes.toString('base64'),sha256:createHash('sha256').update(bytes).digest('hex')}}:{}),
        snapshot:{windowId:1,processId:2,className:'Fixture',foreground:false},
        cua:{activity:{sources:[...sources],hit:'item-4821'}},
        elements:kind==='live'?[{depth:0,controlType:'Window',name:'列表',automationId:'',enabled:true},
          {depth:1,controlType:'Tree',name:'订单',automationId:'orders',enabled:true},
          ...rows.map(r=>({depth:2,controlType:'TreeItem',elementId:'item-'+r.id,name:String(r.id),automationId:'',enabled:true,
            expanded:r.expanded?'Expanded':'Collapsed',editProof:'private'}))]:rows.map(r=>({name:r.id}))}
    }
    assert.equal(payload.operation,'desktop.execute')
    const {method,params}=payload.arguments
    requests.push(payload)
    calls.push(method)
    const tree=kind==='canvas'?'':rows.map((r,i)=>'- ['+i+'] Button expanded='+r.expanded+' "'+(kind==='unique'?r.id:'展开')+'"').join('\n')
    const window={windowId:'1',appName:'合成应用',title:'表格',bounds:{x:0,y:0,width:200,height:200},isOnScreen:true,onCurrentSpace:true}
    const receive=step=>{
      if(step.method==='sceneAction'){
        assert.equal(step.params.ref,undefined)
        assert.equal(step.params.proof.processId,2)
        const record=rows.find(item=>String(item.id)===step.params.proof.path.at(-1).name)
        received.push(record.id)
        record.expanded=true
        return {dispatched:true}
      }
      if(step.method==='expandRecord'){
        const {recordName,position}=step.params
        const matches=position?[rows[position-1]]:rows.filter(r=>kind==='unique'&&String(r.id)===recordName)
        if(matches.length!==1||!matches[0])return {dispatched:false,reason:'RECORD_CHANGED'}
        if(matches[0].expanded)return {satisfied:true,dispatched:false}
        received.push(matches[0].id)
        matches[0].expanded=true
        return {dispatched:true}
      }
      const row=rows[step.method==='click'?Math.floor(step.params.y/20):Number(step.params.elementId)]
      received.push(row.id)
      row.expanded=true
      return {dispatched:true}
    }
    const value=method==='listApps'?[{id:'app',identity:'demo',name:'合成应用',isRunning:true,pid:2}]
      :method==='getApp'?{appHandle:'app',name:'合成应用',running:true}
      :method==='inspectWindow'?{window:{windowId:1,processId:2,className:'Fixture'}}
      :method==='getCapabilities'?{permissions:{accessibility:true,screenRecording:true},sessionLocked:false}
      :method==='getState'?{appHandle:'app',windowId:'1',snapshotId:'s',windows:[window],tree,truncated:false}
      :method==='batch'?{status:'succeeded',completed_steps:params.steps.map(step=>({result:receive(step)}))}
      :method==='toggleMouse'||method==='mouseMove'?{dispatched:true}:receive({method,params})
    return {task:{request_id:payload.request_id,device_id:'local',status:'succeeded',result:{generation:'first',value}}}
  })
  const context={tools:{cua:args=>tool.execute(JSON.parse(JSON.stringify(args)),exec)}}
  runInNewContext(await bootstrap,context)
  const {cua}=context,win=await (await cua.getApp('合成应用')).getWindow('1')
  await win.getAccessibilityTree()
  return {cua,win,rows,received,calls,binding,sources,requests,move(){[rows[2],rows[6]]=[rows[6],rows[2]]}}
}

for(const kind of ['unique','recycled','canvas'])test('位置语义对照，重排后当前第三行与原记录不同 '+kind,async()=>{
  const f=await fixture(kind)
  f.move()
  if(kind==='unique')await f.win.invoke('2')
  else await f.cua.project.batch([{target:f.win,method:kind==='canvas'?'click':'invoke',
    params:kind==='canvas'?{x:100,y:250,relative:true}:{elementId:'2'}}],{feedback:false})
  assert.deepEqual(f.received,[7006])
  assert.equal(f.rows[6].id,4821)
  assert.equal(f.rows[6].expanded,false)
  assert.equal(f.rows[2].expanded,true)
  assert.equal(f.calls.filter(x=>x==='getState').length,1)
})

test('根模型实际请求附带临时图文，流异常也归还图像，压缩不采集',async()=>{
  const {binding,cua,win,calls}=await fixture('unique')
  await cua.project.mode('shared',win)
  const hooks=new Map(),sent=[]
  let held=0
  const attachments={
    async acquire(){held++;return async()=>{held--}},
    async saveWindowPreview(id,data,width,height){
      assert.equal(data.toString(),'synthetic')
      return {attachmentId:id,mediaType:'image/jpeg',bytes:data.length,width,height}
    },
  }
  const ctx={on:(key,handler)=>hooks.set(key,handler),get:key=>key==='voiceObservationRuntime'?{attachments}:undefined,
    llm:{stream:options=>hooks.get('llm/stream')(options,async function*(){
      sent.push(options)
      if(!options.purpose){assert.equal(held,1);throw Error('中断')}
      yield {type:'text-delta',text:'合成'}
    })}}
  installRootMaterials(ctx,binding)
  const request={sessionId:'d',provider:'voice-observation-deepseek',messages:[]}
  const run=async input=>{for await(const chunk of ctx.llm.stream(input))assert.ok(chunk)}
  await assert.rejects(run(request),/中断/)
  assert.equal(held,0)
  assert.deepEqual(sent[0].messages.at(-1).content.map(x=>x.type),['text','image'])
  await run({...request,purpose:'compaction'})
  assert.equal(sent[1].messages.length,0)
  assert.deepEqual(request.messages,[])
  assert.equal(calls.filter(x=>x==='preview').length,1)
})

test('同屏现场仅供当步，重试冻结，后台与换代不继续读取',async()=>{
  const {binding,cua,win,move,calls}=await fixture('unique')
  assert.equal(binding.cooperation,undefined)
  await cua.project.mode('shared',win)
  const session=binding.cooperation
  const options={sessionId:'d',messages:[]}
  const read=async input=>(await session.project(input,input===options?1:2)).messages.at(-1).content[0].text
  const first=await read(options)
  move()
  assert.equal(await read(options),first)
  assert.equal(await session.project({...options,purpose:'compaction'}),undefined)
  assert.equal(await session.project({...options,sessionId:'other'}),undefined)
  assert.notEqual(await read({...options,messages:[]}),first)
  assert.deepEqual(options.messages,[])
  await cua.project.mode('background')
  assert.equal(await session.project(options),undefined)
  await cua.project.mode('shared',win)
  binding.activationId='other'
  assert.equal(await binding.cooperation.project(options),undefined)
  assert.equal(calls.filter(c=>c==='preview').length,2)
})

test('记录与位置分开，已展开不补点，证据不足不回退到第三行',async()=>{
  for(const kind of ['unique','recycled','canvas']){
    const f=await fixture(kind)
    f.move()
    const expand=async params=>(await f.cua.project.batch([{target:f.win,method:'expandRecord',
      params:{containerId:'orders',rowRole:'DataItem',...params}}],{feedback:false})).completed_steps[0].result
    await assert.rejects(expand({recordName:'4821',position:3}))
    assert.equal((await expand({recordName:'4821'})).dispatched,kind==='unique')
    if(kind==='unique'){
      assert.equal((await expand({recordName:'4821'})).satisfied,true)
      assert.deepEqual(f.received,[4821])
      assert.equal((await expand({position:3})).dispatched,true)
      assert.deepEqual(f.received,[4821,7006])
    }else assert.deepEqual(f.received,[])
  }
})

test('同屏引用无需另读快照，重排后仍操作原记录，下一步拒绝旧引用',async()=>{
  const f=await fixture('live')
  await f.cua.project.mode('shared',f.win)
  const session=f.binding.cooperation
  const read=async key=>{
    const text=(await session.project({sessionId:'d',messages:[]},key)).messages.at(-1).content[0].text
    assert.doesNotMatch(text,/private|editProof/)
    return JSON.parse(text.slice(text.indexOf('{')))
  }
  const before=await read(1)
  const ref=before.控件.find(c=>c.name==='4821').ref
  assert.ok(ref)
  assert.deepEqual(await read(1),before)
  const expand=()=>f.cua.project.batch([{target:f.win,method:'sceneAction',params:{ref,action:'expand'}}],{feedback:false})
  f.move()
  await expand()
  assert.deepEqual(f.received,[4821])
  assert.equal(f.calls.filter(m=>m==='getState').length,1)
  f.sources.push('external-input')
  assert.equal((await read(2)).外部输入关联变化,undefined)
  await assert.rejects(expand(),/SCENE_CHANGED/)
  f.rows[6].expanded=false
  const scene=await read(3)
  assert.equal(scene.外部输入关联变化.控件,'4821')
  assert.equal(scene.外部输入关联变化.变化,'展开状态')
  f.sources.push('agent')
  f.rows[6].expanded=true
  assert.equal((await read(4)).外部输入关联变化,undefined)
  f.sources.length=0
  f.rows[6].expanded=false
  assert.equal((await read(5)).外部输入关联变化,undefined)
  assert.deepEqual(f.received,[4821])
})

test('分步手势只向受管后端传递意图引用，原生操作不接收授权字段',async()=>{
  const f=await fixture('unique')
  const intent='b'.repeat(32)
  await f.cua.project.pointerStep(f.win,intent,'toggleMouse',{direction:'down',mouseButton:'left'})
  await f.cua.project.pointerStep(f.win,intent,'mouseMove',{x:120,y:250,relative:true})
  for(const request of f.requests.slice(-2)){
    assert.equal(request.pointer_intent,intent)
    assert.equal(request.arguments.params.useSystemInput,true)
    assert.equal(request.arguments.pointer_intent,undefined)
  }
  await assert.rejects(f.cua.project.pointerStep(f.win,intent,'click',{}))
})

test('主动输入按来源进程和窗口定位，核对类型并返回正式对象',async()=>{
  const {cua}=await fixture('unique')
  const win=await cua.project.inputWindow({窗口:1,进程:2,类型:'Fixture'})
  assert.equal(win.windowId,'1')
  await assert.rejects(cua.project.inputWindow({窗口:1,进程:2,类型:'Other'}),/身份已变化/)
  await assert.rejects(cua.project.inputWindow({窗口:1,进程:3}),/来源程序/)
})
