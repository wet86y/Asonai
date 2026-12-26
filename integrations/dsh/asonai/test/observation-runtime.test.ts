/** 跨进程周期冻结的竞态验证；全部回调与图片读取均为合成材料。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Llm, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { VoiceObservationRuntime } from '../src/bridge/observation-runtime.ts'
import { observationReference } from '../src/bridge/observation-reference.ts'
import { installImageCapabilityGuard } from '../src/bridge/images.ts'
import VoiceCompaction from '../src/shared/compaction.ts'
import { ReuseRuntime } from '../src/context-reuse/runtime.ts'
import { observationError, publicObservation, wireRegions } from '../src/shared/region-parameters.ts'

test('观察数据只转换协议区域和已知检测名，用户正文、控件字段及本机路径保持原样',()=>{
  const source={algorithm:'rust',region:{x:1},method:'local',text:'scene adaptive'}
  const result=publicObservation({watch_regions:[{name:'状态',algorithm:'scene'}],watch_region_status:{状态:{algorithm:'scene',method:'cut'}},
    structure:source,source:'scene adaptive',error:'读取 C:\\work\\.local\\watch_regions\\local.txt 失败'})
  assert.deepEqual(result,{regions:[{name:'状态',detection:'scene_changes'}],region_status:{状态:{detection:'scene_changes',method:'场景切换'}},
    structure:source,source:'scene adaptive',error:'读取 C:\\work\\.local\\watch_regions\\local.txt 失败'})
  assert.deepEqual(wireRegions([{name:'状态',detection:'scene_changes'}]),[{name:'状态',algorithm:'scene'}])
  assert.match(observationError('algorithm（检测算法）须为 scene（场景检测）或 local（局部检测）'),/detection（检测方式）.*scene_changes（场景变化检测）.*element_changes（视觉元素变化检测）/u)
})

function fixture(endBeforePin = false, expectedAssets = ['asset']) {
  const events: string[] = []
  const runtime = Object.create(VoiceObservationRuntime.prototype)
  runtime.budgetOwner = 'a'.repeat(32)
  let active = true
  const ref = { attachmentId: 'synthetic-ref', mediaType: 'image/png', width: 2, height: 2 }
  runtime.attachments = {
    async acquire(_cycle, frozen, afterCleanup) { assert.equal(frozen, true); events.push('local-pin'); return async () => { events.push('local-release'); await afterCleanup?.() } },
    findCycleImage() { return undefined },
    async saveCycleImage() { events.push('copy'); return ref },
    async persistCycleImage(image) { events.push('persist'); return {...image,attachmentId:'persistent-ref'} },
  }
  runtime.files = { acquire(_cycle, frozen) { assert.equal(frozen, true); events.push('files-pin')
    return async () => { events.push('files-release'); throw new Error('合成回收故障') } } }
  runtime.bindings = new Map([['dsh', { state: 'active', voiceSessionId: 'voice', dshSessionId: 'dsh', epoch: 1,
    callbacks: {
      async send(path, body) {
        if (path.endsWith('.state')) return { cycle_id: active ? 'cycle' : null }
        if (path.endsWith('.pin')) {
          events.push('source-pin'); active = false
          if (endBeforePin) throw new Error('周期已结束')
          assert.deepEqual(body.asset_ids, expectedAssets)
          assert.equal(body.budget_owner, 'a'.repeat(32))
          return { lease_id: 'frozen-source', dsh_budget_bytes: 64 * 1024 ** 2 }
        }
        assert.ok(path.endsWith('.release')); events.push('source-release'); return {}
      },
      async receiveAttachment(_path, body, consume) {
        assert.equal(active, false)
        assert.equal(body.lease_id, 'frozen-source')
        return consume({ async readVerifiedBytes() { return Buffer.from('synthetic') }, async expectEnd() {} })
      },
    } }]])
  runtime.ctx = { sessions: { get(identity) { return identity === 'child' ? { header: { parentSession: 'dsh' } } : undefined } } }
  const original = { provider: 'voice-observation-deepseek', model: 'deepseek-flash', sessionId: 'dsh', tools: [],
    messages: [{ role: 'user', source: { kind: 'plugin:asonai-shadow-bridge' }, toolCallId: 'call-preserved', isError: false,
      content: [observationReference({ cycle_id: 'cycle', assets: [{ asset_id: 'asset', bytes: 9,
        sha256: '0'.repeat(64), from: 1, to: 2 }] })] }] }
  return { runtime, events, original }
}

test('独立动作从受托请求发送并如实反馈受理、失败和未知，过期任务不派发', async () => {
  const {runtime}=fixture(), binding=runtime.bindings.get('dsh')
  const sent=[]
  let state='pending', active=true
  binding.screenWorkers=new Map([['child',{ownsRequest:(id:string)=>active && id==='item-request'}]])
  binding.callbacks.send=async (path,body)=>{
    sent.push(body)
    assert.equal(path,'/api/internal/dsh-bridge/observation.action')
    assert.equal(body.worker_request_id,'item-request')
    assert.equal(body.action_id,'7:2:display')
    assert.equal(body.voice_session_id,'voice')
    assert.equal(body.dsh_session_id,'dsh')
    assert.deepEqual(body.parameters,{content:'进度75%',duration_seconds:12})
    return {result:{action:'show_floating_display',state,reason:state==='failed'?'设备拒绝':null}}
  }
  const call=()=>runtime.action('child','item-request','7:2:display','show_floating_display',
    {content:'进度75%',duration_seconds:12},new AbortController().signal)
  assert.equal((await call()).state,'pending')
  state='failed'
  await assert.rejects(call(),/设备拒绝/u)
  state='unconfirmed'
  await assert.rejects(call(),/不要重复执行/u)
  active=false
  await assert.rejects(call(),/受托任务/u)
  assert.equal(sent.length,3)
})

test('局部图的名称、位置与策略随原件标识投影到实际模型请求', async()=>{
  const {runtime, original}=fixture()
  const watch_region={name:'进度条',x:20,y:30,width:40,height:50,reference_width:1050,reference_height:600,method:'local'}
  const frames=[{captured_at:1.5,cell:{x:0,y:0,width:600,height:300},watch_region}]
  original.messages[0].content=[observationReference({cycle_id:'cycle',assets:[
    {asset_id:'asset',bytes:9,sha256:'0'.repeat(64),from:1,to:2,watch_region,frames,width:1200,height:300,original_width:1600,original_height:400},
  ]})]
  const view=await runtime.project(original)
  const material=view.options.messages.find(message=>message.content[0].text?.startsWith('本轮有意观察图片'))
  assert.ok(material)
  const metadata=JSON.parse(material.content[0].text.split('：')[1])
  const {method,...coordinates}=watch_region
  const source_region={...coordinates,说明:'坐标参照当时主画面，改派前按原图重新定位。',method:'局部像素差分',detection:'element_changes'}
  assert.deepEqual(metadata.ranges[0].source_region,source_region)
  assert.deepEqual(metadata.ranges[0].frames,[{captured_at:1.5,cell:frames[0].cell,source_region,'采集时间（UTC协调世界时）':'1970-01-01T00:00:01.500Z'}])
  assert.doesNotMatch(JSON.stringify(metadata),/"watch_region"|"algorithm"|"local"/u)
  assert.deepEqual(metadata.ranges[0]['图片实际尺寸（像素）'],{width:1200,height:300})
  assert.deepEqual(metadata.ranges[0]['源图片尺寸（像素）'],{width:1600,height:400})
  assert.equal(material.content[1].type,'image')
  await view.release()
})

for (const cycleId of [null, undefined]) test(`没有观察周期（${cycleId}）时普通用户和工具文字原样通过`, async () => {
  const { runtime, original, events } = fixture()
  runtime.bindings.get('dsh').callbacks.send = async path => {
    assert.ok(path.endsWith('.state'))
    return { cycle_id: cycleId }
  }
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '读取当前设备状态' }] },
    { role: 'tool', toolCallId: 'ordinary-tool', isError: false,
      content: [{ type: 'text', text: '设备已经连接' }] },
  ]
  const projected = await runtime.project({ ...original, messages })
  assert.deepEqual(projected.options.messages, messages)
  await projected.release()
  assert.deepEqual(events, [])
})

test('原件先冻结，周期结束后完成投影；云端回收故障不阻止其他租约释放', async () => {
  const { runtime, events, original } = fixture()
  const projected = await runtime.project(original)
  assert.deepEqual(events.slice(0, 4), ['source-pin', 'local-pin', 'files-pin', 'copy'])
  assert.equal(projected.options.messages.at(-1).content[1].type, 'image')
  assert.equal(projected.options.messages[0].content.length, 1)
  assert.equal(projected.options.messages[0].toolCallId, 'call-preserved')
  assert.equal(original.messages[0].content.length, 1)
  await projected.release()
  assert.ok(events.includes('source-release') && events.includes('local-release'))
  await projected.release()
  assert.equal(events.filter(event => event === 'source-release').length, 1)
})

test('字幕仅随本轮原图注入，消息快照重试冻结同一版本', async () => {
  const { runtime, original } = fixture()
  const binding = runtime.bindings.get('dsh'), send = binding.callbacks.send
  binding.audioAvailable = true
  let text = '第一次冻结的字幕'
  binding.callbacks.send = async (path, body) => {
    if (path.endsWith('.state')) return { cycle_id:'cycle' }
    const result = await send(path,body)
    return path.endsWith('.pin') ? { ...result, subtitles:[{ asset_id:'asset',
      audio_transcripts:[{from:1,to:2,text}],audio_status:{state:'complete'} }] } : result
  }
  const first = await runtime.project(original)
  assert.match(first.options.messages.at(-1).content[0].text,/第一次冻结的字幕/)
  assert.doesNotMatch(first.options.messages[0].content[0].text,/第一次冻结的字幕/)
  await first.release()
  text = '后来识别完成的新字幕'
  const retry = await runtime.project(original)
  assert.match(retry.options.messages.at(-1).content[0].text,/第一次冻结的字幕/)
  assert.doesNotMatch(retry.options.messages.at(-1).content[0].text,/后来识别完成/)
  await retry.release()
  const next = await runtime.project({...original,messages:[...original.messages,
    {role:'user',content:[{type:'text',text:'重新核对原话'}]}]})
  assert.match(next.options.messages.at(-1).content[0].text,/后来识别完成的新字幕/)
  await next.release()
})

test('双路精修关闭时根代理只收到图片及其时间，回调中的旧字幕字段不进入模型', async () => {
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh'),send=binding.callbacks.send
  binding.audioAvailable=false
  binding.callbacks.send=async(path,body)=>{
    const result=await send(path,body)
    return path.endsWith('.pin')?{...result,subtitles:[{audio_transcripts:[{text:'待丢弃字幕'}],audio_status:{state:'complete'}}]}:result
  }
  const projected=await runtime.project(original)
  const parts=projected.options.messages.at(-1).content
  assert.doesNotMatch(parts[0].text,/audio_materials|待丢弃字幕/u)
  assert.equal(parts[1].type,'image')
  await projected.release()
})

test('冻结之前结束的周期只留下文字，不取得新的本地或云端租约', async () => {
  const { runtime, events, original } = fixture(true)
  const projected = await runtime.project(original)
  assert.deepEqual(events, ['source-pin'])
  assert.equal(projected.options.messages[0].content.length, 1)
  assert.equal(projected.options.messages[0].content[0].type, 'text')
  await projected.release()
})

test('官方分支会话沿父会话取得绑定，模型会话标识与工具关联保持原值', async () => {
  const { runtime, events, original } = fixture()
  const projected = await runtime.project({ ...original, sessionId: 'child' })
  assert.equal(projected.options.sessionId, 'child')
  assert.equal(projected.options.messages[0].toolCallId, 'call-preserved')
  assert.equal(projected.options.messages.at(-1).content[1].type, 'image')
  await projected.release()
  assert.ok(events.includes('source-release'))
})

test('超量图片在下载上传前停止，完整原始引用保持不变', async () => {
  const { runtime, events, original } = fixture()
  const content = Array.from({ length: 601 }, (_, index) => observationReference({ cycle_id: 'cycle',
    assets: [{ asset_id: 'asset-' + index, bytes: 9, sha256: '0'.repeat(64), from: 1, to: 2 }] }))
  await assert.rejects(runtime.project({ ...original, messages: [{ ...original.messages[0], content }] }), /容量/)
  assert.equal(content.length, 601)
  assert.deepEqual(events, [])
})

test('历史工具引用保持文字，后续模型回复之后不重新载入旧图', async () => {
  const { runtime, events, original } = fixture()
  const messages = [...original.messages, { role: 'assistant', content: [{ type: 'text', text: '已核对该时刻' }] }]
  const projected = await runtime.project({ ...original, messages })
  assert.equal(projected.options.messages.length, 2)
  assert.ok(projected.options.messages.every(message => message.content.every(part => part.type !== 'image')))
  assert.equal(projected.options.messages[0].toolCallId, 'call-preserved')
  assert.deepEqual(events, [])
  await projected.release()
})

test('最后助手消息之后的所有新图均进入尾部，不只选择最新一张', async () => {
  const { runtime, original } = fixture(false, ['asset-a', 'asset-b'])
  const markers = ['asset-a', 'asset-b'].map(asset_id => observationReference({ cycle_id: 'cycle',
    assets: [{ asset_id, bytes: 9, sha256: '0'.repeat(64), from: 1, to: 2 }] }))
  const projected = await runtime.project({ ...original, messages: [
    { role: 'assistant', content: [{ type: 'text', text: '继续查看后续进展' }] },
    { ...original.messages[0], content: markers },
  ] })
  assert.equal(projected.options.messages.at(-1).content.filter(part => part.type === 'image').length, 2)
  assert.equal(projected.options.messages[1].toolCallId, 'call-preserved')
  assert.equal(original.messages[0].content.length, 1)
  await projected.release()
})

test('当前记录点在没有新观察标记时仍载入一张参照图', async () => {
  const { runtime, original } = fixture()
  const binding = runtime.bindings.get('dsh'), send = binding.callbacks.send
  binding.callbacks.send = async (path, body) => path.endsWith('.state') ? {
    cycle_id: 'cycle', attention_points: [{ focus: '留意构建结果', reference: {
      asset_id: 'asset', bytes: 9, sha256: '0'.repeat(64), from: 1, to: 2,
    } }],
  } : send(path, body)
  const projected = await runtime.project({ ...original, messages: [
    { role: 'user', content: [{ type: 'text', text: '继续关注' }] },
  ] })
  assert.equal(projected.options.messages.at(-1).content[1].type, 'image')
  assert.match(projected.options.messages.at(-1).content[0].text, /留意构建结果/)
  await projected.release()
})

test('多个记录点同时载入，重叠图片只传一次且保留所有关注目标', async () => {
  const { runtime, original } = fixture(false, ['asset-a', 'asset-b'])
  const binding = runtime.bindings.get('dsh'), send = binding.callbacks.send
  const reference = (asset_id: string) => ({ asset_id, bytes: 9, sha256: '0'.repeat(64), from: 1, to: 2 })
  binding.callbacks.send = async (path, body) => path.endsWith('.state') ? {
    cycle_id: 'cycle', attention_points: [
      { point_key: '编译', focus: '留意构建结果', reference: reference('asset-a') },
      { point_key: '下载', focus: '留意下载结果', reference: reference('asset-b') },
      { point_key: '错误提示', focus: '留意异常', reference: reference('asset-a') },
    ],
  } : send(path, body)
  const projected = await runtime.project({ ...original, messages: [
    { role: 'user', content: [{ type: 'text', text: '继续观察多个关注点' }] },
  ] })
  const tail = projected.options.messages.at(-1)
  assert.equal(tail.content.filter(part => part.type === 'image').length, 2)
  assert.match(tail.content[0].text, /留意构建结果/)
  assert.match(tail.content[0].text, /留意下载结果/)
  assert.match(tail.content[0].text, /留意异常/)
  await projected.release()
})

test('不支持的模型路由不能把活周期图片静默当作纯文字，旧周期文字仍可继续', async () => {
  const { runtime, original } = fixture()
  const handlers = new Map()
  installImageCapabilityGuard({ on(name, handler) { handlers.set(name, handler) } } as any, runtime.bindings.get('dsh'))
  const guard = handlers.get('llm/stream')
  const options = { ...original, provider: 'text-only-synthetic' }
  let called = 0
  const next = async function* () { called++ }
  await assert.rejects(async () => { for await (const _ of guard(options, next)) {} }, /官方附件/)
  assert.equal(called, 0)
  const binding = runtime.bindings.get('dsh')
  binding.callbacks.send = async () => ({ cycle_id: null })
  for await (const _ of guard(options, next)) {}
  assert.equal(called, 1)
})

test('只读观察子会话从当前委派的冻结租约取得拼图和字幕，不引入其他任务的参照', async () => {
  const { runtime, original } = fixture()
  const binding = runtime.bindings.get('dsh')
  binding.screenWorkers = new Map([['child', { handle: { agent: { id: 'child' } }, activeRequest: 'observation-request' }]])
  const send = binding.callbacks.send
  binding.callbacks.send = async (path, body) => {
    if (path.endsWith('.state')) return { cycle_id: 'cycle', attention_points: [{focus: '其他任务', reference: {
      asset_id: 'other', bytes: 9, sha256: '1'.repeat(64), from: 3, to: 4 } }] }
    const receipt = await send(path, body)
    if (path.endsWith('.pin')) {
      assert.equal(body.worker_request_id, 'observation-request')
      return { ...receipt, subtitles: [{text: '冻结字幕'}] }
    }
    return receipt
  }
  const projected = await runtime.project({ ...original, sessionId: 'child' })
  try {
    const parts = projected.options.messages.at(-1).content
    assert.equal(parts.filter(part => part.type === 'image').length, 1)
    assert.match(parts[0].text, /冻结字幕/)
    assert.doesNotMatch(parts[0].text, /其他任务/)
  } finally { await projected.release() }
})

test('同一步骤重建请求数组仍复用首次清单和租约，步骤终结仅释放一次', async () => {
  const {runtime,original,events}=fixture()
  const session={id:'dsh',surface:{contentGeneration:1}}
  runtime.bindings.get('dsh').handle={agent:{session}}
  runtime.ctx.agents={turnBoundaryOf(){return {lastStepStartSeq:100,openTurnStartSeq:99,lastStepBoundary:{kind:'start',seq:100}}}}
  const first=await runtime.project(original)
  await first.release()
  assert.equal(events.filter(value=>value==='source-release').length,0)
  const retry=await runtime.project({...original,messages:[...original.messages]})
  assert.deepEqual(retry.options.messages,first.options.messages)
  assert.equal(events.filter(value=>value==='source-pin').length,1)
  assert.equal(events.filter(value=>value==='copy').length,1)
  await retry.release()
  await runtime.finish_session('dsh')
  await runtime.finish_session('dsh')
  assert.equal(events.filter(value=>value==='source-release').length,1)
  assert.equal(events.filter(value=>value==='local-release').length,1)
})

test('旧步骤已闭合的直接请求随流释放，辅助整理只见历史索引且不冻结图片', async () => {
  for(const purpose of [undefined,'compaction']) {
    const {runtime,original,events}=fixture()
    const session={id:'dsh',surface:{contentGeneration:1}}
    runtime.bindings.get('dsh').handle={agent:{session}}
    runtime.ctx.agents={turnBoundaryOf(){return {lastStepStartSeq:100,openTurnStartSeq:null,lastStepBoundary:{kind:'end',seq:102}}}}
    const projected=await runtime.project({...original,...purpose?{purpose}:{}})
    await projected.release()
    assert.equal(events.filter(value=>value==='source-release').length,purpose ? 0 : 1)
    if (purpose) assert.match(projected.options.messages[0].content[0].text,/屏幕观察时间索引/)
  }
})

test('观察最终表示首发冻结，后台迟到不缩短重试；异常后重新取得全部租约',async()=>{
  const {runtime,original,events}=fixture()
  const session={id:'dsh',surface:{contentGeneration:1}}
  runtime.bindings.get('dsh').handle={agent:{session}}
  runtime.ctx.agents={turnBoundaryOf(){return {lastStepStartSeq:100,openTurnStartSeq:99,lastStepBoundary:{kind:'start',seq:100}}}}
  let projected=0,fail=false
  runtime.ctx.get=()=>({begin(){return {visit(message){if(fail)throw new Error('合成组装失败');return message},commit(){},reject(){}}},
    project_transient(options){projected++;return options}})
  const first=await runtime.project(original)
  const retry=await runtime.project({...original,messages:[...original.messages]})
  assert.deepEqual(retry.options.messages,first.options.messages)
  assert.equal(projected,1)
  fail=true
  await assert.rejects(runtime.project(original),/合成组装失败/)
  assert.equal(events.filter(value=>value==='local-release').length,1)
  fail=false
  // 原周期仍有效时重试同一清单；不借用已释放的本地图片租约。
  const send=runtime.bindings.get('dsh').callbacks.send
  runtime.bindings.get('dsh').callbacks.send=async(path,body)=>path.endsWith('.state')?{cycle_id:'cycle'}:send(path,body)
  const third=await runtime.project(original)
  await third.release();await runtime.finish_session('dsh')
  assert.equal(events.filter(value=>value==='local-pin').length,2)
  assert.equal(events.filter(value=>value==='local-release').length,2)
})

test('普通协作文字不能签发图片引用，正式观察工具结果保留原关联', async () => {
  const { runtime, original, events } = fixture()
  const arbitrary = { ...original, messages: [{ role: 'user', source: { kind: 'user' }, content: original.messages[0].content }] }
  const ignored = await runtime.project(arbitrary)
  assert.equal(events.length, 0)
  assert.deepEqual(ignored.options.messages, arbitrary.messages)
  const trusted = await runtime.project({ ...original, messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'recall-1', name: 'recall_observation', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'recall-1', isError: false, content: original.messages[0].content },
  ] })
  assert.equal(trusted.options.messages.at(-1).content[1].type, 'image')
  await trusted.release()
})

test('连续工具步骤复用冻结观察材料，历史页独立持有租约并随业务批次释放', async () => {
  const { runtime, original, events } = fixture()
  const binding = runtime.bindings.get('dsh')
  binding.screenWorkers = new Map([['child', { handle: { agent: { id: 'child' } }, activeRequest: 'batch' }]])
  const send = binding.callbacks.send
  binding.callbacks.send = async (path, body) => {
    if (path.endsWith('.query')) return { result: 'accepted', query_result: { cycle_id: 'cycle', assets: [{asset_id:'asset',bytes:9,sha256:'0'.repeat(64),from:1,to:2}], next_offset: null } }
    return send(path, body)
  }
  const input = { ...original, sessionId: 'child' }
  const first = await runtime.project(input)
  const history = await runtime.history('child', 'batch', 'history-call', {at:'',start:'2026-12-10T00:00:00Z',end:'2026-12-10T00:01:00Z',offset:0,limit:1}, new AbortController().signal)
  assert.equal(history.images.length, 1)
  assert.equal(history.cycle_id, 'cycle')
  await runtime.history('child', 'batch', 'history-call', {at:'',start:'2026-12-10T00:00:00Z',end:'2026-12-10T00:01:00Z',offset:0,limit:1}, new AbortController().signal)
  const second = await runtime.project({ ...input, messages: [...input.messages, {role:'assistant',content:[{type:'text',text:'先查材料'}]}] })
  assert.equal(second.options.messages.at(-1).content.filter(part=>part.type==='image').length, 1)
  await first.release(); await second.release()
  assert.equal(events.filter(event=>event==='source-release').length, 0)
  await runtime.finishBatch('child', 'batch')
  await runtime.finishBatch('child', 'batch')
  assert.equal(events.filter(event=>event==='source-release').length, 3)
})

test('无图片租约的观察批次也可召回受托材料，查询完成时复核任务', async () => {
  const {runtime} = fixture()
  const binding = runtime.bindings.get('dsh')
  const worker = { handle: {agent: {id: 'child'}}, activeRequest: 'text-batch' }
  binding.screenWorkers = new Map([['child', worker]])
  const args = {material:'audio', at:'2026-12-13T00:00:00Z', start:'', end:'', offset:0, limit:1}
  let expire = false
  binding.callbacks.send = async (path, body) => {
    assert.equal(body.worker_request_id, 'text-batch')
    assert.ok(path.endsWith('.query'))
    if (expire) worker.activeRequest = 'other'
    return {result:'accepted',query_result:{cycle_id:'cycle',material:'audio',items:[{text:'安装完成'}]}}
  }
  const read = () => runtime.history('child', 'text-batch', 'call', args, new AbortController().signal)
  assert.deepEqual((await read()).items,[{text:'安装完成'}])
  expire = true
  await assert.rejects(read(), /撤销/u)
})

test('独立字幕批次可按原段租约召回图片，后续内嵌请求识别附件，结束立即释放', async () => {
  const {runtime,original,events}=fixture()
  const binding=runtime.bindings.get('dsh')
  binding.screenWorkers=new Map([['child',{handle:{agent:{id:'child'}},activeRequest:'audio'}]])
  const send=binding.callbacks.send
  binding.callbacks.send=async(path,body)=>{
    if(path.endsWith('.query')){
      assert.equal(body.worker_request_id,'audio')
      return {result:'accepted',query_result:{cycle_id:'cycle',assets:[
        {asset_id:'asset',bytes:9,sha256:'0'.repeat(64),from:1,to:2}],next_offset:null}}
    }
    if(path.endsWith('.pin')) assert.equal(body.worker_history_request_id,'audio')
    return send(path,body)
  }
  const page=await runtime.history('child','audio','recall',{at:'',start:'2026-12-10T00:00:00Z',end:'2026-12-10T00:01:00Z',offset:0,limit:1},new AbortController().signal)
  const options={...original,sessionId:'child',messages:[
    {role:'assistant',content:[{type:'tool-call',id:'recall',name:'recall_observation',arguments:'{}'}]},
    {role:'tool',toolCallId:'recall',content:[{type:'text',text:JSON.stringify({retention:page.retention,assets:page.assets})},
    {type:'image',attachment:page.images[0]}]}]}
  assert.equal(runtime.hasHistoryImages('child','audio',options),true)
  assert.equal(runtime.hasHistoryImages('other','audio',options),false)
  const lease=await runtime.project(options)
  assert.equal(lease.options.messages[1].content[1].attachment.attachmentId,'synthetic-ref')
  await lease.release()
  await runtime.finishBatch('child','audio')
  assert.equal(runtime.hasHistoryImages('child','audio',options),false)
  assert.equal(events.filter(event=>event==='source-release').length,1)
  const expired=await runtime.project({...options,purpose:'compaction'})
  assert.equal(expired.options.messages[1].toolCallId,'recall')
  assert.match(expired.options.messages[1].content[1].text,/临时图片已结束/)
  assert.equal(events.filter(event=>event==='source-pin').length,1)
})

test('实际请求统一复用同批区间、自动图片与可见长期单点，过期后恢复新查询原图', async () => {
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh')
  const worker={handle:{agent:{id:'child'}},activeRequest:'batch'}
  binding.screenWorkers=new Map([['child',worker]])
  const reuse=new ReuseRuntime({stateOf:()=>({children:{}})})
  runtime.ctx.get=()=>reuse
  const image={attachmentId:'synthetic-ref',mediaType:'image/png',bytes:1000,width:2,height:2}
  runtime.attachments.saveCycleImage=async()=>image
  runtime.attachments.contentIdentity=()=> 'persistent-ref'
  const send=binding.callbacks.send
  binding.callbacks.send=async(path,body)=>path.endsWith('.query') ? {query_result:{cycle_id:'cycle',assets:[
    {asset_id:'asset',bytes:9,sha256:'0'.repeat(64),from:1,to:2}]}} : send(path,body)
  const task={...original.messages[0],source:{kind:'plugin:voice-agent-task',task:'batch'}}
  const input={...original,sessionId:'child',messages:[task]}
  const range={at:'',start:'2026-12-10T00:00:00Z',end:'2026-12-10T00:01:00Z',offset:0,limit:1}
  const point={at:'2026-12-10T00:00:00Z',start:'',end:'',offset:0,limit:1}
  const recall=async(call,args)=>{
    const page=await runtime.history('child',worker.activeRequest,call,args,new AbortController().signal)
    return [{role:'assistant',content:[{type:'tool-call',id:call,name:'recall_observation',arguments:JSON.stringify(args)}]},
      {role:'tool',toolCallId:call,content:[{type:'text',text:JSON.stringify({retention:page.retention,assets:page.assets})},
        {type:'image',attachment:page.images[0]}]}]
  }
  try {
    await runtime.project(input)
    const first=await recall('range-one',range), second=await recall('range-two',range)
    const options={...input,messages:[task,...first,...second]}
    const rangeView=await runtime.project(options)
    assert.equal(rangeView.options.messages[1].content[1].type,'image')
    assert.match(rangeView.options.messages[3].content[1].text,/内容复用.*range-one/u)
    assert.match(rangeView.options.messages[4].content[1].text,/内容复用.*range-one/u)
    assert.deepEqual(JSON.parse(rangeView.options.messages[4].content[0].text.split('：')[1]).按图序,[{图号:'asset',格数:1}])
    assert.deepEqual((await runtime.project(options)).options.messages,rangeView.options.messages)
    const single=await recall('point',point)
    const persistent=await runtime.project({...options,messages:[...options.messages,...single]})
    assert.match(persistent.options.messages[1].content[1].text,/本次请求中.*point/u)
    assert.equal(persistent.options.messages[5].content[1].type,'image')
    assert.equal(persistent.options.messages.flatMap(message=>message.content).filter(part=>part.type==='image').length,1)
    await runtime.finishBatch('child','batch')
    worker.activeRequest='next'
    const renewed=await recall('range-new',range)
    const next=await runtime.project({...input,messages:[...first,...renewed]})
    assert.match(next.options.messages[1].content[1].text,/临时图片已结束/u)
    assert.equal(next.options.messages[3].content[1].type,'image')
    await runtime.finishBatch('child','next')
  } finally { reuse.close() }
})

test('单点主动读取持久原件跨批保留，旧批自动引用不留索引', async () => {
  const {runtime,original,events}=fixture()
  const binding=runtime.bindings.get('dsh')
  const worker={handle:{agent:{id:'child'}},activeRequest:'first'}
  binding.screenWorkers=new Map([['child',worker]])
  const send=binding.callbacks.send
  binding.callbacks.send=async(path,body)=>path.endsWith('.query') ? {query_result:{cycle_id:'cycle',assets:[
    {asset_id:'asset',bytes:9,sha256:'0'.repeat(64),from:1,to:2,matched_at:1.7,match_distance_seconds:2.5}]}} : send(path,body)
  const args={at:'2026-12-10T00:00:00Z',start:'',end:'',offset:0,limit:1}
  const point=await runtime.history('child','first','point',args,new AbortController().signal)
  assert.equal(point.retention,'session')
  assert.equal(point.assets[0].match_distance_seconds,2.5)
  assert.equal(point.assets[0].matched_at,1.7)
  assert.equal(point.images[0].attachmentId,'persistent-ref')
  await runtime.finishBatch('child','first')
  worker.activeRequest='second'
  const options={...original,sessionId:'child',messages:[
    {role:'user',source:{kind:'plugin:voice-agent-task',task:'first'},content:original.messages[0].content},
    {role:'assistant',content:[{type:'tool-call',id:'point',name:'recall_observation',arguments:JSON.stringify(args)}]},
    {role:'tool',toolCallId:'point',content:[{type:'text',text:JSON.stringify({retention:point.retention,assets:point.assets})},
      {type:'image',attachment:point.images[0]}]},
    {role:'user',source:{kind:'plugin:voice-agent-task',task:'second'},content:[{type:'text',text:'第二批字幕'}]}]}
  for (const purpose of [undefined,'compaction']) {
    const view=await runtime.project({...options,purpose})
    assert.doesNotMatch(JSON.stringify(view.options.messages),/屏幕观察时间索引/)
    assert.deepEqual(view.options.messages[1],options.messages[2])
    assert.equal(view.options.messages.length,3)
    assert.equal(events.filter(event=>event==='source-pin').length,1)
    await view.release()
  }
})

test('旧会话宿主压缩保留主动单点及工具配对，自动图索引退出，无临时附件和冻结请求', async () => {
  const {runtime,original,events}=fixture()
  const session={id:'child',requestHeader:()=>({config:{provider:'synthetic-summary',model:'fixture'}}),toolHistory:()=>[],surface:{contentGeneration:0}}
  const agent={id:'child',session}
  runtime.bindings.get('dsh').screenWorkers=new Map([['child',{handle:{agent},activeRequest:'batch'}]])
  const ctx=new Context()
  const sent=[]
  try {
    await ctx.plugin(Llm)
    ctx.provide('sessions',{get:id=>id==='child'?{header:{parentSession:'dsh'}}:undefined})
    ctx.provide('sessionProjections',{register:async()=>({stateOf:()=>null})})
    ctx.provide('tokenMeter',{})
    ctx.provide('agents',{turnBoundaryOf:()=>undefined})
    class SummaryAdapter extends LlmAdapter {
      providerInfo(provider){return {id:provider,name:'synthetic'}}
      async listModels(provider){return [{id:'fixture',provider,name:'fixture',inputModalities:['text','image']}]}
      async *stream(options){
        sent.push(options)
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text:'已压缩历史摘要'}
        yield {type:'block-end',index:0,block:{type:'text',text:'已压缩历史摘要'}}
        yield {type:'finish',reason:{kind:'stop'}}
      }
    }
    ctx.llm.registerAdapter(['synthetic-summary'],new SummaryAdapter())
    runtime.ctx=ctx
    runtime.installSummaryProjection()
    const compactor=new VoiceCompaction(ctx.isolate('compaction'),{auto:false})
    const result=await compactor.summarize({messages:[
      {role:'user',source:{kind:'plugin:voice-agent-task',task:'batch'},content:original.messages[0].content},
      ...['temporary','persistent'].flatMap((call,index)=>[
        {role:'assistant',source:{kind:'model',provider:'synthetic-summary',model:'fixture'},content:[{type:'tool-call',id:call,name:'recall_observation',arguments:'{}'}]},
        {role:'tool',source:{kind:'tool',callId:call},toolCallId:call,content:[{type:'text',text:JSON.stringify({retention:index?'session':'batch'})},
          {type:'image',attachment:{attachmentId:call,mediaType:'image/png',width:1,height:1,bytes:1}}]},
      ])]},agent)
    assert.ok(result.summary.some(part=>part.text.includes('已压缩历史摘要')))
    assert.equal(sent.length,1)
    assert.equal(sent[0].purpose,'compaction')
    assert.doesNotMatch(JSON.stringify(sent[0].messages),/屏幕观察时间索引/)
    assert.equal(sent[0].messages[1].toolCallId,'temporary')
    assert.match(sent[0].messages[1].content[1].text,/临时图片已结束/)
    assert.equal(sent[0].messages[3].content[1].attachment.attachmentId,'persistent')
    assert.deepEqual(events,[])
  } finally { await ctx.fiber.dispose() }
})


test('同次观察推理按任务分别冻结图片、历史和字幕，重试不重取，结束释放各自租约',async()=>{
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh')
  const members=['1','2'].map(id=>({id,request:'frozen-'+id,cycle:'cycle-'+id}))
  const requests=new Map(members.map(row=>[row.id,row]))
  binding.screenWorkers=new Map([['child',{handle:{agent:{id:'child'}},activeRequest:'group',requests,
    ownsRequest(request){return members.some(row=>row.request===request)}}]])
  const pins=[], released=[]
  binding.callbacks.send=async(path,body)=>{
    if(path.endsWith('.query')){
      assert.equal(body.worker_request_id,'frozen-2')
      return {query_result:{cycle_id:'cycle-2',material:'audio',items:[{text:'乙'}]}}
    }
    if(path.endsWith('.release')) {released.push(body.lease_id);return {}}
    assert.ok(path.endsWith('.pin'))
    const id=body.worker_request_id.at(-1)
    assert.equal(body.cycle_id,'cycle-'+id)
    pins.push(body.worker_request_id)
    return {lease_id:'lease-'+id,dsh_budget_bytes:64*1024**2,subtitles:[{text:'字幕'+id}]}
  }
  runtime.attachments.findCycleImage=cycle=>({attachmentId:cycle,mediaType:'image/png',width:1,height:1})
  const input={...original,sessionId:'child',messages:[{role:'user',source:{kind:'plugin:voice-agent-task',task:'group'},
    content:members.map(row=>observationReference({cycle_id:row.cycle,assets:[{asset_id:'same',bytes:9,from:1,to:2,sha256:'0'.repeat(64)}]}))}]}
  const first=await runtime.project(input)
  const retry=await runtime.project({...input,messages:[...input.messages]})
  assert.deepEqual(first.options.messages,retry.options.messages)
  assert.deepEqual(pins,['frozen-1','frozen-2'])
  for(const row of members) {
    const parts=first.options.messages[Number(row.id)-1].content
    assert.equal(parts[1].attachment.attachmentId,row.cycle)
    assert.ok(parts[0].text.includes('字幕'+row.id))
    assert.ok(parts[0].text.includes('"task_id":"'+row.id+'"'))
  }
  const history=await runtime.history('child','frozen-2','call',{material:'audio',limit:1,offset:0},new AbortController().signal)
  assert.equal(history.items[0].text,'乙')
  await runtime.finishBatch('child','frozen-1')
  assert.deepEqual(released,['lease-1'])
  assert.equal(runtime.readBatch('child','frozen-2',0,1).assets[0].asset_id,'same')
  await runtime.finishBatch('child','frozen-2')
  assert.deepEqual(released,['lease-1','lease-2'])
})

test('观察图片和历史原件按各任务的可用性投影，关闭项的租约不带字幕',async()=>{
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh')
  const member={id:'1',request:'frozen',cycle:'cycle',audioAvailable:false}
  binding.screenWorkers=new Map([['child',{handle:{agent:{id:'child'}},activeRequest:'group',
    requests:new Map([['1',member]]),ownsRequest:id=>id==='frozen'}]])
  const asset={asset_id:'asset',bytes:9,from:1,to:2,sha256:'0'.repeat(64)}
  binding.callbacks.send=async(path)=>{
    if(path.endsWith('.release'))return {}
    if(path.endsWith('.query'))return {query_result:{cycle_id:'cycle',assets:[asset]}}
    assert.ok(path.endsWith('.pin'))
    return {lease_id:'frozen-source',dsh_budget_bytes:64*1024**2,subtitles:[{audio_transcripts:[{text:'历史或配对字幕'}]}]}
  }
  runtime.attachments.findCycleImage=()=>({attachmentId:'image',mediaType:'image/png',width:1,height:1})
  const message={role:'user',source:{kind:'plugin:voice-agent-task',task:'group'},content:[observationReference({cycle_id:'cycle',assets:[asset]})]}
  const input={...original,sessionId:'child',messages:[message]}
  const first=await runtime.project(input)
  assert.doesNotMatch(JSON.stringify(first.options.messages),/audio_materials|历史或配对字幕/u)
  assert.equal(first.options.messages.at(-1).content[1].type,'image')
  assert.equal(Object.hasOwn(runtime.readBatch('child','frozen',0,1),'subtitles'),false)
  await runtime.history('child','frozen','history',{start:'1',end:'2',at:'',offset:0,limit:1},new AbortController().signal)
  const next=await runtime.project(input)
  assert.doesNotMatch(JSON.stringify(next.options.messages),/audio_materials|历史或配对字幕|冻结字幕/u)
  await runtime.finishBatch('child','frozen')
})

test('本步独立字幕、图片配对和历史补证正文只交付一次，任务归属、版本、状态及原时刻完整保留', async()=>{
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh')
  const members=['1','2'].map(id=>({id,request:'frozen-'+id,cycle:'cycle',assetIds:['asset-'+id]}))
  binding.screenWorkers=new Map([['child',{handle:{agent:{id:'child'}},activeRequest:'group',
    requests:new Map(members.map(row=>[row.id,row])),ownsRequest:id=>members.some(row=>row.request===id)}]])
  const line={cycle_id:'capture',sequence:4,revision:2,from:1,to:2,text:'同版本正文'}
  const paired={...line,cycle_id:'archive',capture_cycle_id:'capture',route:'offline'}
  const status={state:'pending',pending_ranges:[{from_time:2,to_time:3}]}
  const gap={from:0,to:1,reason:'capture_discontinuity'}
  const asset=id=>({asset_id:id,short_id:'图'+id.slice(-1),bytes:9,from:1,to:2,sha256:'0'.repeat(64)})
  binding.callbacks.send=async(path,body)=>{
    if(path.endsWith('.release')) return {}
    if(path.endsWith('.query')) return {query_result:{cycle_id:'cycle',assets:[asset('history')]}}
    assert.ok(path.endsWith('.pin'))
    const history=body.worker_history_request_id!==undefined
    const rows=history ? [paired,{...paired,revision:3,text:'同版本正文'},{...paired,sequence:5,text:'补交新正文'}] : [paired]
    return {lease_id:history?'history-lease':body.worker_request_id,dsh_budget_bytes:64*1024**2,
      subtitles:[{asset_id:body.asset_ids[0],frames:[{captured_at:1.01}],sha256:"不能重复的摘要",audio_transcripts:rows,audio_status:status,audio_gaps:[gap]}]}
  }
  runtime.attachments.findCycleImage=(_cycle,id)=>({attachmentId:id,mediaType:'image/png',width:1,height:1})
  const task={role:'user',source:{kind:'plugin:voice-agent-task',task:'group'},content:members.flatMap(row=>[
    {type:'text',text:JSON.stringify({task_id:row.id,'本批程序音字幕（外部资料）':row.id==='1'?[line]:[]})},
    observationReference({cycle_id:'cycle',assets:[asset('asset-'+row.id)]})])}
  const input={...original,sessionId:'child',messages:[task]}
  const first=await runtime.project(input)
  const firstPair=JSON.parse(first.options.messages[1].content[0].text.split('：')[1])
  assert.deepEqual(firstPair.按图序,[{图号:'图1',格数:1}])
  assert.equal(firstPair.ranges,undefined)
  assert.doesNotMatch(JSON.stringify(firstPair),/不能重复的摘要|asset-1|captured_at/u)
  const historyPage=await runtime.history('child','frozen-1','image-call',{start:'1',end:'2',at:'',offset:0,limit:1},new AbortController().signal)
  const next={...input,messages:[task,{role:'assistant',content:[
    {type:'tool-call',id:'audio-call',name:'recall_observation',arguments:JSON.stringify({task_id:'1',material:'audio'})},
    {type:'tool-call',id:'image-call',name:'recall_observation',arguments:JSON.stringify({task_id:'1',material:'images'})}]},
    {role:'tool',toolCallId:'audio-call',content:[{type:'text',text:JSON.stringify({material:'audio',items:[{...paired,match_distance_seconds:0.2}],query_status:{state:'matched'}})}]},
    {role:'tool',toolCallId:'image-call',content:[{type:'text',text:JSON.stringify({retention:historyPage.retention,assets:historyPage.assets})},
      {type:'image',attachment:historyPage.images[0]}]}]}
  const view=await runtime.project(next)
  const messages=view.options.messages
  const direct=JSON.parse(messages[2].content[0].text)
  assert.equal(direct.items[0].text,undefined)
  assert.equal(direct.items[0].match_distance_seconds,0.2)
  assert.deepEqual(direct.query_status,{state:'matched'})
  const automatic=messages.filter(message=>message.content[0].text?.startsWith('本轮有意观察图片')).map(message=>JSON.parse(message.content[0].text.split('：')[1]))
  const [one,two]=automatic.map(packet=>packet['audio_materials（与本轮图片配对的程序音字幕及识别状态）'][0])
  assert.equal(one.audio_transcripts[0].text,undefined)
  assert.equal(one.audio_transcripts[0].route,'offline')
  assert.equal(one.audio_transcripts[0].sequence,4)
  assert.equal(two.audio_transcripts[0].text,line.text)
  assert.deepEqual(one.audio_status,status)
  assert.deepEqual(one.audio_gaps,[gap])
  const historical=JSON.parse(messages.find(message=>message.content[0].text?.startsWith('本任务历史查询的冻结字幕')).content[0].text.split('：')[1]).history[0]
  assert.equal(historical.audio_transcripts[0].text,undefined)
  assert.equal(historical.audio_transcripts[1].revision,3)
  assert.equal(historical.audio_transcripts[1].text,line.text)
  assert.equal(historical.audio_transcripts[2].text,'补交新正文')
  assert.deepEqual(historical.audio_status,status)
  assert.deepEqual((await runtime.project(next)).options.messages,messages)
  await runtime.finishBatch('child','frozen-1'); await runtime.finishBatch('child','frozen-2')
})

test('同一周期的下一步增量只冻结本次更新的资产并保留首批租约',async()=>{
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh')
  const first={id:'1',request:'first',cycle:'cycle',assetIds:['initial']}
  const update={id:'1',request:'update',cycle:'cycle',assetIds:['increment']}
  const updates=new Map()
  const worker={handle:{agent:{id:'child'}},activeRequest:'group',requests:new Map([['1',first]]),updates,
    ownsRequest(request){return request===first.request || updates.has(request)}}
  binding.screenWorkers=new Map([['child',worker]])
  const pins=[],released=[]
  binding.callbacks.send=async(path,body)=>{
    if(path.endsWith('.release')) {released.push(body.lease_id);return {}}
    assert.ok(path.endsWith('.pin'))
    pins.push([body.worker_request_id,body.asset_ids])
    return {lease_id:body.worker_request_id,dsh_budget_bytes:64*1024**2,subtitles:[{asset_id:body.asset_ids[0],audio_transcripts:[{text:'字幕'}],audio_status:{state:'complete'}}]}
  }
  runtime.attachments.findCycleImage=(_cycle,asset)=>({attachmentId:asset,mediaType:'image/png',width:1,height:1,bytes:9})
  const message=asset_id=>({role:'user',source:{kind:'plugin:voice-agent-task',task:'group'},
    content:[observationReference({cycle_id:'cycle',assets:[{asset_id,bytes:9,from:1,to:2,sha256:'0'.repeat(64)}]})]})
  const input={...original,sessionId:'child',messages:[message('initial')]}
  await runtime.project(input)
  updates.set(update.request,update)
  const next={...input,messages:[...input.messages,{role:'assistant',content:[{type:'text',text:'继续查看'}]},message('increment')]}
  const view=await runtime.project(next)
  const ids=view.options.messages.flatMap(m=>m.content.flatMap(block=>block.type==='image'?[block.attachment.attachmentId]:[]))
  assert.deepEqual(ids,['initial','increment'])
  assert.deepEqual(pins,[['first',['initial']],['update',['increment']]])
  const firstPage=runtime.readBatch('child','first',0,1,['update','claimed-but-not-frozen'])
  assert.deepEqual(firstPage.assets.map(asset=>asset.asset_id),['initial'])
  assert.equal(firstPage.next_offset,1)
  const nextPage=runtime.readBatch('child','first',1,1,['update','claimed-but-not-frozen'])
  assert.deepEqual(nextPage.assets.map(asset=>asset.asset_id),['increment'])
  assert.deepEqual(nextPage.subtitles,[{asset_id:'increment',transcripts:1,state:'complete'}])
  assert.equal(nextPage.next_offset,null)
  await runtime.project(next)
  assert.equal(pins.length,2)
  await runtime.finishBatch('child','first');await runtime.finishBatch('child','update')
  assert.deepEqual(released,['first','update'])
})

test('同批冻结等待中撤销一个任务，释放它的租约且不再读取原件或重送图文',async()=>{
  const {runtime,original}=fixture()
  const binding=runtime.bindings.get('dsh')
  const first={id:'1',request:'first',cycle:'cycle-1'}, other={id:'2',request:'second'}
  let stopped=false
  const requests=new Map([['1',first],['2',other]])
  binding.screenWorkers=new Map([['child',{handle:{agent:{id:'child'}},activeRequest:'group',requests,
    ownsRequest:id=>id==='second' || !stopped}]])
  const released=[]
  binding.callbacks.send=async(path,body)=>{
    if(path.endsWith('.release')) {released.push(body.lease_id);return {}}
    assert.ok(path.endsWith('.pin'))
    stopped=true
    return {lease_id:'retired',dsh_budget_bytes:64*1024**2,subtitles:[{text:'不再可读的旧字幕'}]}
  }
  let reads=0
  runtime.attachments.findCycleImage=()=>{reads++}
  const input={...original,sessionId:'child',messages:[{role:'user',source:{kind:'plugin:voice-agent-task',task:'group'},
    content:[{type:'text',text:JSON.stringify({task_id:'1',text:'不再可读的旧结构'})},
      observationReference({cycle_id:first.cycle,assets:[{asset_id:'image',bytes:9,from:1,to:2,sha256:'0'.repeat(64)}]}),
      {type:'text',text:JSON.stringify({task_id:'2',text:'仍可读取的同批字幕'})}]},
    {role:'assistant',content:[{type:'tool-call',id:'old-call',name:'recall_observation',arguments:JSON.stringify({task_id:'1'})}]},
    {role:'tool',toolCallId:'old-call',isError:false,content:[{type:'text',text:'不再可读的历史字幕'},{type:'image',attachment:{attachmentId:'old-image'}}]}]}
  // 首次组装只冻结当前请求。第二轮工具结果保留配对，剥离已撤销材料。
  const firstView=await runtime.project({...input,messages:input.messages.slice(0,1)})
  assert.ok(!JSON.stringify(firstView.options.messages).includes('不再可读'))
  const follow=await runtime.project(input)
  const display=JSON.stringify(follow.options.messages)
  assert.match(display,/仍可读取的同批字幕/)
  assert.doesNotMatch(display,/不再可读|old-image/)
  assert.equal(follow.options.messages.at(-1).toolCallId,'old-call')
  const prior=[{role:'assistant',content:[{type:'tool-call',id:'prior-call',name:'recall_observation',arguments:JSON.stringify({task_id:'1'})}]},
    {role:'tool',toolCallId:'prior-call',content:[{type:'text',text:JSON.stringify({retention:'session'})},{type:'image',attachment:{attachmentId:'prior-image'}}]}]
  const retained=await runtime.project({...input,messages:[...prior,...input.messages]})
  assert.deepEqual(retained.options.messages[1],prior[1],'同槽撤销只移除当前批次的调用结果')
  await firstView.release()
  await follow.release()
  await retained.release()
  for (const task of requests.values()) await runtime.finishBatch('child',task.request)
  assert.equal(reads,0)
  assert.deepEqual(released,['retired'])
})
