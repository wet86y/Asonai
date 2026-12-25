import { fixtureSession } from '../session-fixture.mjs'
/** 统一内核验收：真实后台线程、首次表示、冷恢复与实际工具配对。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dependencyManifest } from '../bundle-paths.mjs'
import { BlockPreparer, ContextReuse } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/index.js'
import { prepareMaterial } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/prepare.js'
import { ReuseRuntime, contextReuseProjection } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/runtime.js'
import { readContextMetadata } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/read-context.js'
import { RootMaterials } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/root-materials.js'
import { inheritRequestView } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/context-reuse/request-view.js'
const source = { scope: 'external', text: true, paths: [['body']] }
const content = revision => [{ type: 'text', text: JSON.stringify({ body: '完整资料' .repeat(500), revision }) }]
const picture = (id='pixels', extra={}) => ({ type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', width: 100, height: 80, bytes: 1000, ...extra } })

test('共同契约逐字匹配并使用确定性中文定位', async () => {
  const contract = JSON.parse(await readFile(new URL('../../../../../modules/context-reuse/contract.json', import.meta.url), 'utf8'))
  for (const value of contract.cases) {
    const left = prepareMaterial([{ type:'text', text:value.left }], { scope:'external', text:true }, '记录1').parts[0].slots[0]
    const right = prepareMaterial([{ type:'text', text:value.right }], { scope:'external', text:true }, '记录2').parts[0].slots[0]
    assert.equal(left.key === right.key, value.equal)
    assert.equal(left.notice, contract.notice.replace('{locator}', '记录1中的正文'))
  }
})

test('真实线程准备相同正文，保留元数据，迟到全文不变且只检查新增块', async () => {
  const preparer = new BlockPreparer(), engine = new ContextReuse(preparer)
  try {
    const first = engine.prepare_block('1', content(1), source, '记录1')
    const second = engine.prepare_block('2', content(2), source, '记录2')
    assert.equal(first.ready, undefined)
    const visible = new Set(['1','2','3'])
    assert.equal(engine.freeze_request(first, visible).content, first.content)
    assert.equal(engine.freeze_request(second, visible).content, second.content)
    await preparer.settled()
    assert.equal(engine.freeze_request(second, visible).content, second.content, '迟到准备不改首次全文')
    const third = engine.prepare_block('3', content(3), source, '记录3')
    await preparer.settled()
    const before = engine.stats.checkedBlocks
    const result = engine.freeze_request(third, visible)
    assert.equal(engine.stats.checkedBlocks-before, 1)
    assert.match(result.content[0].text,/内容复用.*记录1/u)
    assert.equal(JSON.parse(result.content[0].text).revision, 3)
    assert.equal(JSON.parse(third.content[0].text).body, '完整资料'.repeat(500))
    engine.publish_delta(['1'])
    assert.deepEqual(engine.freeze_request(third, new Set(['2','3'])).content,result.content,'已冻结提示不因原件退出而改写')
  } finally { preparer.close() }
})

test('数组与字符串、改图、裁剪语义、强制全文及独立接收方不会误合并', async () => {
  const preparer = new BlockPreparer(), engine = new ContextReuse(preparer)
  try {
    const a=engine.prepare_block('a',[{type:'text',text:JSON.stringify({body:['x'.repeat(1000)]})}],source,'a')
    const b=engine.prepare_block('b',[{type:'text',text:JSON.stringify({body:JSON.stringify(['x'.repeat(1000)])})}],source,'b')
    const c=engine.prepare_block('c',content(1),{...source,force:true},'c')
    await preparer.settled()
    for(const owner of [a,b,c])assert.equal(engine.freeze_request(owner,new Set(['a','b','c'])).content,owner.content)
    const other=new ContextReuse(preparer), imageSource={scope:'images',text:false,images:{pixels:'verified',other:'changed'}}
    const first=engine.prepare_block('i1',[picture()],imageSource,'原图')
    const second=engine.prepare_block('i2',[picture()],imageSource,'副本')
    engine.freeze_request(first,new Set(['i1','i2']))
    assert.equal(engine.freeze_request(second,new Set(['i1','i2'])).content[0].type,'text')
    const independent=other.prepare_block('i2',[picture()],imageSource,'另一个代理')
    assert.equal(other.freeze_request(independent,new Set(['i2'])).content[0].type,'image')
    const changed=engine.prepare_block('i3',[picture('other')],imageSource,'新图')
    assert.equal(engine.freeze_request(changed,new Set(['i1','i3'])).content[0].type,'image')
  } finally {preparer.close()}
})

test('超过64个准备任务后台分批完成，装配无需等待队列', async () => {
  const preparer=new BlockPreparer(), engine=new ContextReuse(preparer)
  try {
    const owners=Array.from({length:100},(_,i)=>engine.prepare_block(String(i),content(i),source,'记录'+i))
    for(const owner of owners)assert.equal(engine.freeze_request(owner,new Set()).content,owner.content)
    await preparer.settled()
    assert.ok(owners.every(owner=>owner.ready?.parts.length===1))
  } finally {preparer.close()}
})

test('临时材料只比较本次可见资料，消息冻结身份不重新编码正文',async()=>{
  const preparer=new BlockPreparer(), materials=new RootMaterials(1,preparer)
  try{
    materials.publish('a','1',{body:'相同临时资料'.repeat(300)})
    materials.publish('b','2',{body:'相同临时资料'.repeat(300)})
    await preparer.settled()
    const request={provider:'fixture',model:'fixture',messages:[]}
    const first=materials.project(request)
    assert.match(first.messages[0].content[0].text,/内容复用.*临时资料 a/u)
    materials.publish('a','3',{body:'已变化'.repeat(300)})
    assert.deepEqual(materials.project(request),first)
    await preparer.settled()
    const next=materials.project({...request,messages:[]})
    assert.doesNotMatch(next.messages[0].content[0].text,/内容复用/u)
  }finally{preparer.close()}
})

function fixture(restored) {
  const require=createRequire(dependencyManifest), { SessionId }=require('@deepseek-ai/dsh-session')
  const session=restored ?? fixtureSession(SessionId('reuse-root'))
  const hooks=[],middlewares=[],sent=[]
  const runtime=new ReuseRuntime({stateOf(actual){
    return actual.snapshotEvents().reduce((state,event)=>contextReuseProjection.apply(state,event),contextReuseProjection.init())
  }})
  const ctx={on(name,fn){if(name==='session/event')hooks.push(fn);if(name==='llm/stream')middlewares.push(fn)},
    llm:{async * stream(options){
      const middleware=middlewares[0]
      const supplier=async function*(){sent.push(options)}
      if(middleware)yield*middleware(options,supplier);else yield*supplier()
    }}}
  runtime.bind({session,ctx})
  const append=(id,revision)=>{
    for(const [type,data] of [
      ['assistant/message',{message:{id:'a-'+id,role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'tool-call',id,name:'read',arguments:'{}'}]},stream:[],turn:1,step:1}],
      ['tool/result',{message:{id:'r-'+id,role:'tool',toolCallId:id,isError:false,source:{kind:'tool',callId:id},content:content(revision)},
        meta:{voice_read_context:readContextMetadata('read',{})},turn:1,step:1}]
    ]){const seq=session.seq;session.append(type,data,{surfaceOp:'append'});for(const fn of hooks)fn(session,session.eventAt(seq))}
  }
  const project=()=>runtime.project(session,{provider:'deepseek-official',model:'fixture',sessionId:session.id,messages:session.deriveMessages()},true)
  return {session,runtime,append,project,sent,stream:()=>ctx.llm.stream({provider:'fixture',model:'fixture',sessionId:session.id,messages:session.deriveMessages()}),
    notify(event){for(const fn of hooks)fn(session,event)}}
}

test('正式会话保存实际短提示，冷恢复不重写原始事件且保留工具配对',async()=>{
  const f=fixture()
  try{
    f.append('first',1);await f.runtime.preparer.settled();const first=f.project()
    f.append('second',2);await f.runtime.preparer.settled();const second=f.project()
    assert.deepEqual(second.messages.slice(0,first.messages.length),first.messages)
    assert.match(second.messages.at(-1).content[0].text,/内容复用.*first/u)
    const raw=f.session.snapshotEvents(),original=JSON.stringify(raw)
    assert.equal(raw.filter(event=>event.type==='tool/result').length,2)
    assert.equal(JSON.parse(raw.filter(event=>event.type==='tool/result')[1].data.message.content[0].text).body,'完整资料'.repeat(500))
    const restored=fixture(fixtureSession(f.session.id,JSON.parse(original),f.session.header))
    try{assert.deepEqual(restored.project().messages,second.messages)}finally{restored.runtime.close()}
    assert.equal(JSON.stringify(f.session.snapshotEvents()),original)
  }finally{f.runtime.close()}
})

test('生产者声明的资料消息参与复用，用户原话和运行标题不改写',async()=>{
  const f=fixture()
  try{
    const user=(id,revision)=>{
      const seq=f.session.seq
      f.session.append('user/message',{id,role:'user',source:{kind:'plugin:voice-terminal-shadow-bridge',voice_reuse:{'1':source}},
        content:[{type:'text',text:'本次权威标题'+revision},...content(revision),{type:'text',text:'用户原话'.repeat(300)}]},{surfaceOp:'append'})
      // 此夹具沿公开接入重新绑定，模拟持久原件；新位置通过会话观察进入。
      return f.session.eventAt(seq)
    }
    user('u-first',1)
    // 已存在的冷位置按全文恢复；其准备结果可供下个实时新增位置使用。
    f.project();await f.runtime.preparer.settled();f.project()
    const event=user('u-second',2)
    // 模拟真实会话 carrier（事件载体）通知；裸 Session（会话）夹具没有宿主事件传播。
    f.notify(event)
    await f.runtime.preparer.settled()
    const projected=f.project().messages.at(-1)
    assert.equal(projected.content[0].text,'本次权威标题2')
    assert.match(projected.content[1].text,/内容复用.*u-first/u)
    assert.equal(projected.content[2].text,'用户原话'.repeat(300))
  }finally{f.runtime.close()}
})

test('逆序声明的多个字段仍按原 JSON 位置重组，超大外壳先回退全文',async()=>{
  const preparer=new BlockPreparer(),engine=new ContextReuse(preparer)
  try {
    const make=(id,extra={})=>engine.prepare_block(id,[{type:'text',text:JSON.stringify({text:'甲'.repeat(1000),body:'乙'.repeat(1000),at:id,...extra})}],
      {...source,paths:[['body'],['text']]},'记录'+id)
    const first=make('1'),second=make('2'),large=make('3',{unchanged:'外壳'.repeat(1000000)})
    await preparer.settled()
    const visible=new Set(['1','2','3'])
    engine.freeze_request(first,visible)
    const result=JSON.parse(engine.freeze_request(second,visible).content[0].text)
    assert.match(result.text,/内容复用.*记录1/u);assert.match(result.body,/内容复用.*记录1/u);assert.equal(result.at,'2')
    assert.equal(engine.freeze_request(large,visible).content,large.content)
  }finally{preparer.close()}
})

test('装配回滚后下一次首次引用仍保存，原件退出则完整重载',async()=>{
  const f=fixture()
  try {
    f.append('first',1);await f.runtime.preparer.settled();f.project()
    f.append('second',2);await f.runtime.preparer.settled()
    const options={provider:'deepseek-official',model:'fixture',sessionId:f.session.id,messages:f.session.deriveMessages()}
    const batch=f.runtime.begin(f.session,options,true)
    options.messages.map(batch.visit);batch.reject()
    const result=f.project()
    assert.match(result.messages.at(-1).content[0].text,/内容复用/u)
    assert.equal(f.session.snapshotEvents().filter(event=>event.type==='plugin:voice-terminal/context-reuse').length,1)
    const without={...options,messages:options.messages.filter(message=>!['a-first','r-first'].includes(message.id))}
    const reloaded=f.runtime.project(f.session,without,true)
    assert.doesNotMatch(reloaded.messages.at(-1).content[0].text,/内容复用/u)
  }finally{f.runtime.close()}
})

test('上游已精简消息的原件被移除后显式重载，宿主同编号裁剪不复用旧补丁',async()=>{
  const f=fixture()
  try {
    f.append('first',1);await f.runtime.preparer.settled();f.project()
    f.append('second',2);await f.runtime.preparer.settled();const short=f.project()
    const without={...short,messages:short.messages.filter(message=>!['a-first','r-first'].includes(message.id))}
    assert.doesNotMatch(f.runtime.project(f.session,without,true).messages.at(-1).content[0].text,/内容复用/u)
    const event=f.session.snapshotEvents().find(value=>value.type==='tool/result'&&value.data.message.id==='r-second')
    const data={...event.data,message:{...event.data.message,content:[{type:'text',text:'保留首段[... tool result middle pruned ...]保留末段'}]}}
    const seq=f.session.seq
    f.session.append('tool/result',data,{surfaceOp:{op:'replace',startSeq:event.seq,endSeq:event.seq},sourceEventSeqs:[event.seq]})
    f.notify(f.session.eventAt(seq))
    await f.runtime.preparer.settled()
    assert.equal(f.project().messages.at(-1).content[0].text,data.message.content[0].text)
  }finally{f.runtime.close()}
})

test('稳定原图可供同次自动观察复用，版本和接收会话各自隔离',async()=>{
  const f=fixture()
  try {
    const seq=f.session.seq
    f.session.append('user/message',{id:'stable-image',role:'user',source:{kind:'plugin:voice-terminal-shadow-bridge',
      voice_reuse:{'0':{scope:'stable',text:false,images:{pixels:'canonical-pixels'}}}},content:[picture()]},{surfaceOp:'append'})
    f.notify(f.session.eventAt(seq))
    const original=f.project()
    const messages=[...original.messages,{role:'user',content:[{type:'text',text:'最新采集时间和窗口条件'},picture()]}]
    inheritRequestView(original.messages,messages)
    const options={...original,messages}
    const entries=[{index:messages.length-1,source:{scope:'observation:cycle',text:false,images:{pixels:'canonical-pixels'}},locator:'本轮观察'}]
    const projected=f.runtime.project_transient(options,entries)
    assert.equal(projected.messages.at(-1).content[0].text,'最新采集时间和窗口条件')
    assert.match(projected.messages.at(-1).content[1].text,/内容复用.*stable-image/u)
    const variant=f.runtime.project_transient(options,[{...entries[0],source:{...entries[0].source,imageSemantic:'另一裁剪'}}])
    assert.equal(variant.messages.at(-1).content[1].type,'image')
    const independent=f.runtime.project_transient({...options,sessionId:'monitor'},entries)
    assert.equal(independent.messages.at(-1).content[1].type,'image')
  }finally{f.runtime.close()}
})

test('持续观察的单点原件进入统一复用索引，区间临时图片不成为长期锚点', () => {
  const f=fixture()
  try {
    const append=(id,retention,args)=>{
      for (const [type,data] of [
        ['assistant/message',{message:{id:'a-'+id,role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'tool-call',id,name:'recall_observation',arguments:JSON.stringify(args)}]},stream:[],turn:1,step:1}],
        ['tool/result',{message:{id:'r-'+id,role:'tool',toolCallId:id,isError:false,source:{kind:'tool',callId:id},content:[{type:'text',text:JSON.stringify({retention})},picture('canonical')]},turn:1,step:1}]
      ]) { const seq=f.session.seq;f.session.append(type,data,{surfaceOp:'append'});f.notify(f.session.eventAt(seq)) }
    }
    const range={at:'',start:'2026-12-10T00:00:00Z',end:'2026-12-10T00:01:00Z'}
    const point={at:'2026-12-10T00:00:00Z',start:'',end:''}
    append('range','batch',range)
    const rangeRequest=f.project()
    const build=request=>{
      const messages=[...request.messages,{role:'user',content:[picture('temporary')]}]
      inheritRequestView(request.messages,messages)
      return f.runtime.project_transient({...request,messages},[{index:messages.length-1,
        source:{scope:'observation:cycle',text:false,images:{temporary:'canonical'}},locator:'本轮图片'}])
    }
    assert.equal(build(rangeRequest).messages.at(-1).content[0].type,'image')
    append('point','session',point)
    const first=f.project()
    assert.equal(first.messages.at(-1).content[1].type,'image')
    assert.match(build(first).messages.at(-1).content[0].text,/内容复用.*point/u)
    append('repeat','session',point)
    assert.match(f.project().messages.at(-1).content[1].text,/内容复用.*point/u)
    const start=f.session.snapshotEvents().find(event=>event.type==='assistant/message'&&event.data.message.id==='a-point').seq
    const end=f.session.snapshotEvents().find(event=>event.type==='tool/result'&&event.data.message.id==='r-repeat').seq
    const sourceEventSeqs=f.session.surface.nodes.slice(f.session.surface.nodes.indexOf(start),f.session.surface.nodes.indexOf(end)+1)
    const seq=f.session.seq
    f.session.append('user/message',{id:'compressed',role:'user',source:{kind:'compact-checkpoint',compactionId:'observation-summary'},
      content:[{type:'text',text:'保留长期观察结论'}]},{surfaceOp:{op:'replace',startSeq:start,endSeq:end},sourceEventSeqs})
    f.notify(f.session.eventAt(seq))
    assert.equal(build(f.project()).messages.at(-1).content[0].type,'image','压缩移出完整原件后自动图片必须恢复为全文')
  } finally { f.runtime.close() }
})

test('独立监控的正式流在既有发前边界保存引用，供应商每次只调用一次',async()=>{
  const f=fixture()
  try{
    f.append('monitor-first',1);await f.runtime.preparer.settled()
    for await(const _ of f.stream()){}
    f.append('monitor-second',2);await f.runtime.preparer.settled()
    for await(const _ of f.stream()){}
    assert.equal(f.sent.length,2)
    assert.match(f.sent[1].messages.at(-1).content[0].text,/内容复用.*monitor-first/u)
    assert.equal(f.session.snapshotEvents().filter(event=>event.type==='plugin:voice-terminal/context-reuse').length,1)
  }finally{f.runtime.close()}
})
