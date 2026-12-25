import assert from 'node:assert/strict'
import test from 'node:test'
import { bindResearchDispatch, dispatchResearch, researchChanged, watchResearch } from '../../../../.local/build/dsh/bundles/voice-terminal-test/lib/subagents/dispatch-research.js'

function fixture(kind = 'temporary') {
  const root = {}, calls = [], states = new Map(), task = { id: '短任务', type: kind === 'detailed' ? 'research' : 'presearch', name: '核查问题', status: '', data: {} }
  let sequence = 0
  const add = (args, card = '卡片') => {
    const id = `运行${++sequence}`
    const state = { id, card, session: '', kind: args.kind ?? kind, status: 'queued', query: args.query, guidable: false, executing: false }
    states.set(id, state)
    return { task: state }
  }
  const port = {
    read: id => states.get(id),
    async capture(paths, _exec, device) {
      calls.push(['capture', paths, device])
      return paths.map(path => ({ argument: path, source_path: path, device_id: device, workspace_id: '工作区', version: '原版本', attachment: { attachmentId: '已授权', name: path, bytes: 1 } }))
    },
    async continue(_request, args, sources) {
      calls.push(['frozen-continue', args, sources])
      return add({...args, kind: args.action === 'upgrade' ? 'detailed' : kind}, args.id)
    },
  }
  const dispose = bindResearchDispatch(root, port)
  const ctx = { root, binding: {}, exec: { agent: root }, tasks: [task], save() {}, async call(name, args) {
    calls.push([name, args])
    if (args.action === 'start') return add(args)
    if (args.action === 'wait') return {task:states.get(args.id),
      ...(['queued','preparing','running'].includes(states.get(args.id).status)?{wait:'subscribed'}:{})}
    if (args.action === 'guide') return { accepted: true, delivery: 'next_step' }
    if (args.action === 'retry') return add({query: states.get(args.id).query}, states.get(args.id).card)
    if (args.action === 'cancel') { states.get(args.id).status = 'cancelled'; return {task: states.get(args.id)} }
    if (args.action === 'continue' || args.action === 'upgrade') return add({...args,kind:args.action === 'upgrade' ? 'detailed' : kind}, args.id)
    throw new Error('意外调用')
  } }
  const invoke = (action, fields = {}) => dispatchResearch(ctx, task, { id: action, action, message: '', materials: [], options: {}, ...fields })
  return { task, root, states, calls, invoke, dispose, port, current: () => states.get(task.data.research_task) }
}

test('首次主题预调研默认纯联网；低强度、文档和专题保留客户端工具', async () => {
  for (const [kind, fields, expected] of [
    ['temporary', {}, true], ['temporary', {options:{reasoning_effort:'low'}}, false],
    ['temporary', {materials:['doc.pdf']}, false], ['detailed', {}, false],
  ]) {
    const f = fixture(kind)
    try {
      await f.invoke('create',{message:'研究方向',...fields})
      assert.equal(f.calls[0][1].web_only === true, expected)
    } finally { f.dispose() }
  }
})

test('预调研排队及运行中补充要求先保留，正常完成后同卡继续', async () => {
  const f = fixture()
  try {
    await f.invoke('create', {message:'原问题'})
    assert.equal(f.task.status, 'queued')
    const guidance = { message:'只核对版本边界' }
    assert.equal((await f.invoke('guide',guidance)).pending,true)
    Object.assign(f.current(), {status:'running',session:'工作会话',guidable:false})
    assert.equal((await f.invoke('guide',guidance)).pending,true)
    assert.equal(f.task.agent,'工作会话')
    Object.assign(f.current(), {status:'completed',revision:1})
    const result = await f.invoke('guide',guidance)
    assert.notEqual(result.pending,true)
    assert.equal(f.current().card,'卡片')
    assert.equal(f.current().query,guidance.message)
    assert.equal(f.task.agent,undefined)
    await f.invoke('guide',guidance)
    assert.equal(f.calls.filter(([,args])=>args.action==='continue').length,1)
  } finally {f.dispose()}
})

test('详细调研正文先入箱，补充资料只捕获一次，正式结算后沿原卡采用冻结引用', async () => {
  const f = fixture('detailed')
  try {
    await f.invoke('create',{message:'原问题',materials:['旧资料']})
    Object.assign(f.current(),{status:'running',session:'工作会话',guidable:true})
    const fields={message:'补充范围',materials:['新资料'],options:{device_id:'原设备'}}
    assert.equal((await f.invoke('guide',fields)).pending,true)
    assert.equal(f.calls[1][1].action,'guide')
    assert.equal(f.calls[2][0],'capture')
    assert.equal((await f.invoke('guide',fields)).pending,true)
    assert.equal(f.calls.length,3)
    Object.assign(f.current(),{status:'completed',revision:8,guidable:false})
    assert.notEqual((await f.invoke('guide',fields)).pending,true)
    const [name,args,sources]=f.calls.at(-1)
    assert.equal(name,'frozen-continue')
    assert.equal(args.id,'卡片')
    assert.equal(args.revision,8)
    assert.deepEqual(args.files,['新资料'])
    assert.equal(sources[0].version,'原版本')
    assert.equal(sources[0].device_id,'原设备')
    assert.doesNotMatch(args.query,/补充范围/)
  } finally {f.dispose()}
})

test('研究升级、停止及明确重试保持原业务边界', async () => {
  const f=fixture()
  try {
    assert.ok((await f.invoke('create',{message:'旧卡',options:{card_id:'既有卡'}})).error)
    await f.invoke('create',{message:'原问题'})
    Object.assign(f.current(),{status:'completed',revision:1})
    await f.invoke('guide',{message:'深挖',options:{upgrade:true}})
    assert.equal(f.current().kind,'detailed')
    assert.equal(f.current().card,'卡片')
    Object.assign(f.current(),{status:'running',session:'工作会话',executing:true})
    assert.ok((await f.invoke('interrupt')).error)
    assert.equal(f.current().status,'running')
    const stopped=await f.invoke('stop')
    assert.equal(f.task.status,'cancelled')
    assert.equal(stopped.executing,true)
    assert.ok((await f.invoke('resume')).error)
    await f.invoke('resume',{options:{retry:true}})
    assert.equal(f.current().status,'queued')
    assert.equal(f.current().card,'卡片')
    assert.equal(f.task.agent,undefined)
  } finally {f.dispose()}
})

test('研究事件异步合并到本根，不触发无关根', async () => {
  const root={}, other={};let count=0, unrelated=0
  watchResearch(root,()=>{ count++ });watchResearch(other,()=>{ unrelated++ })
  await Promise.resolve()
  count=0;unrelated=0
  researchChanged(root);researchChanged(root)
  assert.equal(count,0)
  await Promise.resolve()
  assert.equal(count,1)
  assert.equal(unrelated,0)
})

test('详细调研附加文件读取失败保留已送达正文和独立错误，不触发空续研',async()=>{
  const f=fixture('detailed')
  try {
    await f.invoke('create',{message:'原问题'})
    Object.assign(f.current(),{status:'running',session:'研究者',guidable:true})
    f.port.capture=async()=>{throw Error('文件版本失效')}
    const result=await f.invoke('guide',{message:'核对版本',materials:['资料一']})
    assert.equal(result.delivery,'next_step')
    assert.equal(result.material_error,'文件版本失效')
    assert.ok(!result.pending)
    assert.equal(f.calls.filter(([,args])=>args.action==='guide').length,1)
    assert.match(f.calls.at(-1)[1].query,/资料尚未交付/u)
  } finally {f.dispose()}
})

test('同一详细委派带优先问题和原目标，保留附件与思考路径', async () => {
  const f = fixture('detailed')
  try {
    await f.invoke('create', {message:'完整目标', options:{first:'优先问题'}, materials:['说明.txt']})
    assert.equal(f.calls.length, 1)
    const args = f.calls[0][1]
    assert.equal(args.first, '优先问题')
    assert.equal(args.kind, 'detailed')
    assert.equal(args.web_only, undefined)
    assert.equal(args.query, '完整目标')
    assert.deepEqual(args.files, ['说明.txt'])
  } finally { f.dispose() }
})

test('查询调研订阅区分暂停、运行和已结算',async()=>{
  const f=fixture()
  try {
    await f.invoke('create',{message:'查资料'})
    for (const [status,wait] of [
      ['queued','subscribed'],['preparing','subscribed'],['running','subscribed'],['paused','已暂停'],
      ['accepted_pending','待核实'],['unknown','待核实'],['completed','已结算'],
      ['cancelled','已结算'],['failed','已结算'],['interrupted','已结算'],
    ]){
      f.current().status=status
      const result=await f.invoke('query',{options:{subscribe:true}})
      assert.equal(result.wait,wait)
      assert.equal(f.task.status,status)
      assert.equal(result.card_id,'卡片')
    }
  } finally { f.dispose() }
})
