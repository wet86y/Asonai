import { executeTool } from '../fixtures/execute-tool.mjs'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { CallbackError } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/callback.js'
import { computerResult } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/device-control/computer-tools.js'
import { fixture } from '../fixtures/computer-tools.mjs'

for (const source of ['standard','admin_startup']) {
  test('手动启动身份只读，查询不创建审批 '+source, async()=>{
    const f=fixture()
    f.state.permissionStatus=source==='standard'?'普通权限':'管理员权限'
    f.state.permissionState=source==='standard'?'standard':'elevated'
    f.state.permissionSource=source
    const value=await f.call('device_permission',{device_id:'remote',action:'status'})
    assert.equal(value.status,f.state.permissionStatus)
    assert.equal(value.permission_source,source)
    assert.equal(f.calls.filter(c=>c.op==='device.permission').length,1)
    assert.equal(f.approvals.length,0)
    assert.equal(f.tools.has('device_elevate'),false)
  })
}
for(const action of ['request','release','request_elevation','release_elevation','focus_once','elevate','stop_assist']){
  for(const changed of ['旧观察','换代','取消']){
    test('旧提权请求不触发系统交互 '+action+' '+changed,async()=>{
      const f=fixture()
      const view=await f.observe('remote')
      const before=f.calls.length
      if(changed==='换代')f.state.native='other'
      if(changed==='取消')f.binding.activationId=undefined
      await assert.rejects(f.call('device_permission',{device_id:'remote',action,reason:'拒绝旧接口',target:view.window.ref}))
      assert.equal(f.calls.length,before)
      assert.equal(f.approvals.length,0)
      assert.ok(!f.calls.some(c=>c.action===action && c.op==='device.permission'))
    })
  }
}
test('二次切换时迟到的观察不能覆盖后一次核验',async()=>{
  const {ComputerViews}=await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/device-control/computer-view.js')
  const views=new ComputerViews({})
  const page={kind:'observation',route:{device_id:'remote'},window:{},observation:'old',elements:[]}
  const ref=views.add(page)
  views.retire('remote',Date.now())
  const first=views.pending(ref)
  views.beginRenewal(first)
  views.retire('remote',Date.now())
  const second=views.pending(ref)
  views.beginRenewal(second)
  assert.throws(()=>views.add({...page,observation:'late'},first),/再次切换/u)
  views.endRenewal(first)
  const fresh=views.add({...page,observation:'latest'},second)
  assert.equal(views.resolve(fresh).page.observation,'latest')
})

test('旧提权请求被拒绝后重连，旧观察不转交新连接',async()=>{
  const f=fixture()
  f.state.native='native-a'
  f.state.origin='a'.repeat(32)
  const old=await f.observe()
  await assert.rejects(f.call('device_permission',{action:'request_elevation',device_id:'remote',reason:'测试窗口'}))
  f.state.generation++
  const invoke=()=>f.call('device_control',{steps:[{target:old.controls[0].ref,action:'click_control'}]})
  await assert.rejects(invoke())
  const count=f.calls.length
  await assert.rejects(invoke(),/设备连接已变化/u)
  assert.deepEqual(f.calls.slice(count).map(c=>c.op),['device.observe'])
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,0)
})

test('权限复核绑定设备代次，不能更改设备或传入命令', async () => {
  const f = fixture()
  const result = await f.call('device_permission', {device_id:'remote', action:'status'})
  assert.equal(result.status, '普通权限')
  assert.equal(f.calls.at(-1).connection_generation, 2)
  assert.equal(f.calls.at(-1).executor_generation, 5)
  await assert.rejects(f.call('device_permission', {device_id:'remote', action:'request'}))
  await assert.rejects(f.call('device_permission', {device_id:'remote', action:'request',reason:'核验窗口',command:'bad'}))
  assert.equal(f.calls.filter(item => item.op === 'device.permission').length, 1)
  assert.equal(f.approvals.length, 0)
})

for (const device of ['host-real', 'remote']) {
  test('实际插件入口使用同一界面在固定设备上查看、点击及读取正文：' + device, async () => {
    const f = fixture()
    const view = await f.observe(device)
    assert.equal([...f.tools.keys()].filter(n => !['research_cards','agent_checklists','device_materials'].includes(n)).length, 12)
    assert.equal(f.tools.has('device_elevate'),false)
    assert.ok(f.tools.has('device_permission'))
    assert.ok(f.tools.has('device_application'))
    assert.equal(f.tools.has('device_terminal'), false)
    assert.ok(f.tools.has('device_audio'))
    for (const name of ['device_list','device_windows','device_apps','device_displays','device_cursor']) assert.ok(!f.tools.has(name))
    assert.equal(view.window.foreground, true)
    assert.deepEqual(view.controls[0].actions, ['click_control', 'double_click_control', 'middle_click_control', 'set_text', 'text'])
    assert.equal(f.calls.length, 2)
    assert.equal(view.image.style, '标尺图')
    assert.deepEqual(f.contents.get(view).map(b => b.type), ['text', 'image'])
    for (const field of ['connection_generation', 'executor_generation', 'treeHash', 'element_id', 'private-control', 'data_base64']) {
      assert.equal(JSON.stringify(view).includes(field), false)
    }
    const target = view.controls[0].ref
    const retryCallId = f.nextCallId()
    const receipt = await f.call('device_control', {steps:[{target,action:'click_control'}]}, retryCallId)
    assert.equal(receipt.status, 'delivered')
    assert.deepEqual(await f.call('device_control', {steps:[{target,action:'click_control'}]}, retryCallId), receipt)
    assert.equal(f.calls.filter(call => call.op === 'device.action').length, 1)
    assert.equal(f.calls.at(-1).arguments.steps[0].input.elementId, '42.5.9')
    const read = await f.call('device_observation_read', { kind:'text', target })
    assert.equal(read.data.text, '读回内容')
    assert.ok(f.calls.every(call => call.device_id === device))
    assert.equal(f.approvals.length, 1)
    f.state.receipt = { delivered: 'uia', textMatches: true }
    assert.equal((await f.call('device_control', {steps:[{target,action:'set_text',text:'A'}]})).verification, 'confirmed')
  })
}

test('根代理同一阅读入口在研究模块卸载时继续提供设备资料，其他代理无法继承设备读取', async () => {
  const f = fixture()
  const reader = f.tools.get('research_cards')
  const card = input => f.call('research_cards', input)
  assert.equal((await card({action:'list'})).enabled, false)
  assert.equal((await f.call('device_materials',{action:'list'})).items[0].id, 'remote')
  f.binding.researchCards = { execute: async args => ({handled:args}) }
  assert.deepEqual((await card({action:'create',title:'fixture'})).handled, {action:'create',title:'fixture'})
  assert.deepEqual((await card({action:'list'})).handled, {action:'list'})
  delete f.binding.researchCards
  assert.equal((await f.call('device_materials',{action:'list'})).items[0].id, 'remote')
  await assert.rejects(reader.execute({ source: 'device', action: 'list' },
    {...f.exec, agent:{id:'private-worker'}}), /根代理/)
})

test('根代理按页呈现进程表，保留程序可读的对象、同名进程和续页依据', async () => {
  const f = fixture()
  const items = Array.from({ length: 8 }, (_, i) => ({
    name: 'editor', mainWindowTitle: i === 6 ? '目标报告' : '', pid: 300 + i, executablePath: null,
  }))
  const first = { source: 'device', section: 'processes', status: 'ready', id: 'remote',
    revision: 5, captured_at: 123, total: 9, next_offset: 8, items }
  const query = { source: 'device', action: 'read', id: 'remote', section: 'processes' }
  const read = async (page, paging) => {
    f.state.processPage = structuredClone(page)
    const value = await f.call('device_materials', { action:'read',device_id:query.id,section:query.section, ...paging })
    assert.deepEqual(value, page)
    return JSON.parse(f.contents.get(value)[0].text)
  }
  const projected = await read(first, {})
  const { columns, rows } = projected.items
  assert.deepEqual(columns, ['pid', 'name', 'executablePath', 'mainWindowTitle'])
  const restored = rows.map(cells => Object.fromEntries(columns.map((key, i) => [key, cells[i]])))
  assert.deepEqual({ ...projected, items: restored }, first)
  assert.equal(restored.find(item => item.mainWindowTitle === '目标报告').pid, 306)

  const { next_offset, ...last } = first
  last.items = [{ ...items[0], pid: 308 }]
  assert.deepEqual(await read(last, { revision: projected.revision, offset: projected.next_offset }), last)
  assert.deepEqual(f.calls.at(-1).input, { ...query, revision: first.revision, offset: next_offset })

  const render = page => JSON.parse(f.tools.get('device_materials').output.render({}, page)[0].text)
  for (const page of [
    { ...first, items: items.slice(0, 7) },
    { ...first, items: [...items.slice(0, 7), { ...items[7], cpu: 0 }] },
    { ...first, items: [...items.slice(0, 7), { pid: 307, name: 'editor', executablePath: null, other: '' }] },
    { ...first, status: 'preparing' }, { ...first, section: 'windows' }, { ...first, source: 'research_card' },
  ]) assert.deepEqual(render(page), page)
})

test('普通权限设备目录的直接呈现、作业领取及完成通知共用列名，规范回执保留对象', async () => {
  const f = fixture({ finishApprovals: false })
  const entries = Array.from({ length: 8 }, (_, i) => ({
    name: '条目' + i, kind: ['file', 'directory', 'link', 'other'][i % 4], bytes: i % 4 === 0 ? 0 : null,
  }))
  f.state.directory = { entries, truncated: true }
  const args = { action: 'list', device_id: 'remote', path: 'C:\\fixture', limit: 8 }
  const tool = f.tools.get('device_file')
  const pending = await tool.execute(args, f.exec)
  assert.equal(pending.status, 'running')
  assert.deepEqual(JSON.parse(tool.output.render(args, pending)[0].text), pending)
  const completed = await f.approvalJobs.completion(pending.job_id)
  assert.equal(completed.status, 'completed')
  const lookup = { job_id: pending.job_id }
  const resultTool = f.approvalJobs.resultTool
  const receipt = await resultTool.execute(lookup, f.exec)
  assert.equal(receipt.status, 'completed')
  assert.deepEqual(receipt.outcome.entries, entries)
  assert.equal(receipt.outcome.path, args.path)
  assert.equal(receipt.outcome.truncated, true)
  const table = { columns: ['name', 'kind', 'bytes'], rows: entries.map(e => [e.name, e.kind, e.bytes]) }
  const shown = { ...receipt.outcome, entries: table }
  assert.deepEqual(JSON.parse(tool.output.render(args, receipt.outcome)[0].text), shown)
  assert.deepEqual(JSON.parse(resultTool.output.render(lookup, receipt)[0].text), shown)
  assert.deepEqual(JSON.parse(completed.result), { ...receipt, outcome: shown })
  assert.equal(f.calls.filter(call => call.op === 'device.file').length, 1)
  for (const page of [
    { ...receipt.outcome, entries: entries.slice(0, 7) },
    { ...receipt.outcome, entries: [...entries.slice(0, 7), { ...entries[7], modified: 1 }] },
    { ...receipt.outcome, action: 'write' }, { ...receipt.outcome, result: 'failed' },
  ]) assert.deepEqual(JSON.parse(tool.output.render(args, page)[0].text), page)
})

for (const structure of ['empty', 'unavailable']) {
  test('无结构时标尺图可直接点击，回执不暴露截图字节及坐标换算：' + structure, async () => {
    const f = fixture({ structure })
    const view = await f.observe()
    assert.equal(view.controls, undefined)
    assert.equal(view.image.style, '标尺图')
    const [summary, picture] = f.contents.get(view)
    assert.equal(picture.attachment.attachmentId, 'marked')
    assert.doesNotMatch(summary.text, /attachmentId|data_base64|screen_rect|tree_hash/)
    const target = view.window.ref
    const same = await f.call('device_observation_read', { kind:'image', target, original: true })
    assert.equal(f.contents.get(same)[1].attachment.attachmentId, 'original')
    assert.doesNotMatch(JSON.stringify(view), /attachmentId|private-tree|private-shot|data_base64/)
    assert.equal(f.calls.length, 2)
    await assert.rejects(f.call('device_control', {steps:[{target,action:'click_point',point:{ x: 100, y: 49 }}]}), /范围/)
    assert.equal(f.approvals.length, 0)
    await f.call('device_control', {steps:[{target,action:'click_point',point:{ x: 0, y: 0 }}]})
    assert.equal(f.calls.at(-2).visual_only, true)
    assert.equal(f.calls.at(-1).arguments.steps[0].input.x, -229)
    assert.equal(f.calls.at(-1).arguments.steps[0].input.y, 11)
    f.state.x++
    await assert.rejects(f.call('device_control', {steps:[{target,action:'click_point',point:{ x: 10, y: 2 }}]}), /no longer matches|变化/)
    assert.equal(f.calls.filter(x => x.op === 'device.action').length, 1)
  })
}

test('无结构且没有可用图片时返回失败；有结构时允许纯文本模型读取', async () => {
  for (const options of [{ structure: 'empty', capture: false }, { structure: 'unavailable', images: false }]) {
    await assert.rejects(fixture(options).observe(), /没有可读控件/)
  }
  assert.ok((await fixture({ images: false }).observe()).controls.length)
})

test('键盘动作指出可直接使用的 window.ref，并且正确引用可执行', async () => {
  const f = fixture()
  const view = await f.observe()
  const before = f.calls.filter(call => call.op === 'device.action').length
  await assert.rejects(f.call('device_control', {steps:[{target: view.controls[0].ref,action:'press_key',key:'ENTER'}]}), error =>
    error.message.includes(view.window.ref) && error.message.includes('"action":"press_key"'))
  assert.equal(f.calls.filter(call => call.op === 'device.action').length, before)
  const result = await f.call('device_control', {steps:[{target: view.window.ref,action:'press_key',key:'ENTER'}]})
  assert.equal(result.status, 'delivered')
  const dispatched = f.calls.findLast(call => call.op === 'device.action')
  assert.equal(dispatched.arguments.steps[0].input.keys, 'ENTER')
})

test('标题变化可重新观察，但动作复核仍保留 STALE_IDENTITY 及原因', async () => {
  const f = fixture()
  const list = await f.call('device_observe', { device_id: 'remote' })
  f.state.title = '新标题'
  const view = await f.call('device_observe', { target: list.windows[0].ref })
  assert.equal(view.window.title, '新标题')
  f.state.title = '操作前再次变化'
  await assert.rejects(f.call('device_control', {steps:[{target: view.controls[0].ref,action:'click_control'}]}), error =>
    error.message.includes('STALE_IDENTITY') && error.message.includes('title/class/process or rect changed'))
  assert.equal(f.calls.filter(call => call.op === 'device.action').length, 0)
})

test('即时输入读回不匹配只标记尚未确认，后续读取仍能确认控件文本', async () => {
  const f = fixture()
  const view = await f.observe()
  f.state.receipt = { delivered: 'uia', textMatches: false }
  const result = await f.call('device_control', {steps:[{target: view.controls[0].ref,action:'set_text',text:'稍后更新的内容'}]})
  assert.equal(result.status, 'failed')
  assert.match(result.detail, /可用 device_observation_read（观察资料）再次读取/)
  assert.equal(f.calls.filter(call => call.op === 'device.action').length, 1)
  const read = await f.call('device_observation_read', { kind:'text', target: view.controls[0].ref })
  assert.equal(read.data.text, '读回内容')
  assert.equal(f.calls.filter(call => call.op === 'device.action').length, 1)
})

test('模型可见参数说明列出包装器实际执行的范围与默认值', () => {
  const f = fixture()
  assert.match(f.tools.get('device_control').parameters.properties.steps.items.oneOf.find(s=>s.properties.amount).properties.amount.description, /1～100.*默认 3/)
  assert.match(f.tools.get('device_observation_read').parameters.properties.limit.description, /1～20000.*默认 20000/)
  assert.match(f.tools.get('device_observation_read').parameters.properties.limit.description, /1～2000.*默认 500/)
  assert.deepEqual(f.tools.get('device_process').parameters.properties.action.enum, ['kill'])
  assert.deepEqual(f.tools.get('device_clipboard').parameters.properties.action.enum, ['set'])
  assert.match(f.tools.get('research_cards').parameters.properties.offset.description + f.tools.get('research_cards').parameters.properties.limit.description, /起点.*分页条数/)
})

test('过期引用、跨设备、跨激活、重连或审批拒绝均不派发动作', async t => {
  const f = fixture({ denied: true })
  const win = (await f.call('device_materials', { action: 'read', device_id: 'remote', section: 'windows' })).items[0].ref
  await assert.rejects(f.call('device_observe', { device_id: 'host-real', target: win }), /不属于/)
  const view = await f.call('device_observe', { target: win })
  const action = {steps:[{target: view.controls[0].ref,action:'click_control'}]}
  await assert.rejects(f.call('device_control', action), /未获授权/)
  f.state.generation++
  await assert.rejects(f.call('device_observe', { target: win }), /连接已变化/)
  f.binding.activationId = 'second'
  await assert.rejects(f.call('device_control', action), /已失效/)
  const fresh = await f.observe()
  t.mock.method(Date, 'now', () => new Date().getTime() + 31_000)
  await assert.rejects(f.call('device_control', {steps:[{...action.steps[0],target:fresh.controls[0].ref}]}), /已失效/)
  assert.ok(f.calls.every(x => x.op !== 'device.action'))
})

test('固定宿主的真实工具调度向模型呈现标尺图，公开值仅含窗口引用和参考信息', async () => {
  const require = createRequire(join(fileURLToPath(new URL('../../../../../.local/build/dsh/alpha1/source/', import.meta.url)), 'apps/cli/package.json'))
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
  const [{ Context }, { default: SystemPrompt }] = await Promise.all([load('cordis'), load('dsh-system-prompt')])
  const { default: ToolRuntime } = await import(pathToFileURL(join(fileURLToPath(new URL('../../../../../.local/build/dsh/alpha1/source/', import.meta.url)), 'packages/core/tools/lib/index.js')).href)
  const ctx = new Context()
  try {
    await ctx.plugin((await load('dsh-agent-loop-testkit')).MemorySessionDataService)
    await ctx.plugin((await load('dsh-session-projection')).default)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(await load('dsh-tool-registry-native'))
    const f = fixture({ structure: 'empty' })
    for (const tool of f.tools.values()) ctx.tools.register(tool)
    const agent = { ...f.exec.agent, model: { current: () => ({ provider: 'fixture', model: 'fixture' }) }, ctx, session: { id: 'fixture-session', header: { delegationDepth: 0 } } }
    let seq = 0
    const dispatch = async (name, args) => {
      const result = await executeTool(ctx.tools, { name, agent, arguments: args, signal: new AbortController().signal,
        callId: 'isolated-' + (++seq) })
      assert.equal(result.isError, false, JSON.stringify(result.content))
      return result
    }
    const visible = await dispatch('device_observe', { device_id: 'remote' })
    const observed = await dispatch('device_observe', { target: visible.value.windows[0].ref })
    assert.deepEqual(observed.content.map(block => block.type), ['text', 'image'])
    assert.equal(observed.content[1].attachment.attachmentId, 'marked')
    assert.doesNotMatch(JSON.stringify(observed.value), /attachmentId|connection_generation|screen_rect|based_on|sha256|elementId/)
    const click = await dispatch('device_control', {steps:[{target: observed.value.window.ref,action:'click_point',point:{ x: 20, y: 12 }}]})
    assert.equal(click.value.status, 'delivered')
    assert.equal(f.approvals.length, 1)
  } finally { await ctx.fiber.dispose() }
})

test('已提交动作断线后返回可直接查询的原任务编号，不再次投递', async () => {
  const f = fixture({ lost: true })
  const view = await f.observe()
  const result = await f.call('device_control', {steps:[{target: view.controls[0].ref,action:'click_control'}]})
  assert.equal(result.status, '待确认')
  assert.equal(result.task_id, f.calls.at(-1).request_id)
  const found = await f.call('device_task_query', { device_id: result.device_id, task_id: result.task_id })
  assert.equal(found.status, 'succeeded')
  assert.equal(f.calls.filter(entry => entry.op === 'device.action').length, 1)
})

test('控件提供方超时并更换执行器时，同一连接可取得标尺图并用新执行器复核', async () => {
  const f = fixture({ structure: 'unavailable', replaceHelper: true })
  const view = await f.observe()
  assert.equal(view.image.style, '标尺图')
  const probes = f.calls.filter(x => x.op === 'device.observe')
  assert.equal(probes.length, 2)
  assert.equal(probes[1].visual_only, true)
  assert.equal(probes[1].connection_generation, probes[0].connection_generation)
  assert.equal(probes[1].executor_generation, probes[0].executor_generation + 1)
  await f.call('device_control', {steps:[{target: view.window.ref,action:'click_point',point:{ x: 12, y: 10 }}]})
  assert.equal(f.calls.at(-1).executor_generation, probes[1].executor_generation)
})

test('预览与清单不会启动陪伴，窗口观察复核后才绑定当前设备和窗口', async () => {
  const f = fixture()
  const list = await f.call('device_materials', { action: 'read', device_id: 'remote', section: 'windows' })
  assert.deepEqual(f.calls.map(call => call.op), ['device.materials'])
  const target = list.items[0].ref
  const guide = { focus: '检查窗口状态', wake_voice_when: '完成', wake_root_when: '失败' }
  await assert.rejects(f.call('screen_companion', { target, operation: 'start' }), /唤醒条件/)
  const started = await f.call('screen_companion', { ...guide, target, operation: 'start' })
  assert.deepEqual(f.calls.at(-1).assignment, guide)
  assert.equal(started.companion.state, 'running')
  assert.deepEqual(f.calls.map(call => call.op), ['device.materials', 'observation.control'])
  assert.deepEqual(f.calls.at(-1).window, { window_id: 10, process_id: 20, class_name: 'Fixture' })
  assert.deepEqual(f.calls.at(-1).route, { device_id: 'remote', connection_generation: 2, executor_generation: 5 })
  assert.deepEqual((await f.call('screen_companion', { operation: 'stop' })).companion, { state: 'idle' })
  await f.call('screen_companion', { ...guide, operation: 'start', target: 'desktop' })
  assert.equal(f.calls.at(-1).target, 'desktop')
  assert.equal(f.calls.at(-1).window, undefined)
  await assert.rejects(f.call('screen_companion', { operation: 'start' }), /选择整屏或窗口/)
  await assert.rejects(f.call('device_observe', { target, companion: 'start' }), /未知参数/)
})

test('旧持续观察选区内部兼容且不再公布，单次观察仍只有六个坐标字段', async () => {
  const f = fixture()
  const captureRegion = f.tools.get('device_observe').parameters.properties.region
  const properties = f.tools.get('screen_companion').parameters.properties
  const coordinates = ['x','y','width','height','reference_width','reference_height']
  assert.deepEqual(Object.keys(captureRegion.properties), coordinates)
  assert.equal(properties.region,undefined)
  assert.deepEqual(properties.regions.items.properties.detection.enum,['scene_changes','element_changes'])
  assert.equal(properties.regions.items.properties.focus_color,undefined)
  assert.equal(properties.regions.items.properties.color_tolerance,undefined)
  const bounds = {x:1,y:2,width:3,height:4,reference_width:10,reference_height:10}
  const guide = {operation:'start',target:'desktop',monitor_id:'display-1',focus:'检查指示灯',
    wake_voice_when:'完成',wake_root_when:'异常'}
  for (const options of [{}, {detection:'local'}, {focus_color:'#00aA33',color_tolerance:0},
    {detection:'local',focus_color:'#00AA33',color_tolerance:127}]) {
    await f.call('screen_companion',{...guide,region:{...bounds,...options}})
    assert.deepEqual(f.calls.at(-1).region,{...bounds,...options})
  }
  assert.equal(f.approvals.length,0)
})

test('持续观察局部列表仅包含名称及六个坐标，开启与热更新均按原字段派发', async () => {
  const f=fixture()
  assert.equal(f.tools.get('screen_companion').parameters.properties.watch_regions,undefined)
  const watch_regions=[{name:'状态灯',x:30,y:50,width:40,height:50,reference_width:1050,reference_height:600}]
  const guide={focus:'检查指示灯',wake_voice_when:'完成',wake_root_when:'异常'}
  await f.call('screen_companion',{...guide,operation:'start',target:'desktop',watch_regions})
  assert.deepEqual(f.calls.at(-1).watch_regions,watch_regions)
  await f.call('screen_companion',{...guide,operation:'update',task_id:'1',watch_regions:[]})
  assert.deepEqual(f.calls.at(-1).watch_regions,[])
  await f.call('screen_companion',{...guide,operation:'update',task_id:'1'})
  assert.equal(f.calls.at(-1).watch_regions,undefined)
  assert.equal(f.approvals.length,0)
})

test('统一观察区域不传主选区，场景全幅与自适应小框经原观察列表送达',async()=>{
  const f=fixture(), tool=f.tools.get('screen_companion')
  assert.deepEqual(tool.parameters.properties.regions.items.required,['name','detection'])
  const regions=[{name:'场景',detection:'scene_changes'},{name:'字幕',detection:'element_changes',x:0,y:500,width:1000,height:100,reference_width:1050,reference_height:600}]
  const wire=regions.map(({detection,...row})=>({...row,algorithm:detection==='scene_changes'?'scene':'adaptive'}))
  const guide={focus:'持续翻译',wake_voice_when:'无需',wake_root_when:'异常'}
  await f.call('screen_companion',{...guide,operation:'start',target:'desktop',regions})
  assert.deepEqual(f.calls.at(-1).watch_regions,wire)
  await assert.rejects(f.call('screen_companion',{...guide,operation:'start',target:'desktop',
    regions:[{...regions[1],focus_color:'#ffffff',color_tolerance:12}]}),/not a declared property/u)
  assert.equal(f.calls.at(-1).region,undefined)
  await f.call('screen_companion',{...guide,operation:'update',task_id:'1',regions:[regions[1]]})
  assert.deepEqual(f.calls.at(-1).watch_regions,[wire[1]])
  await assert.rejects(f.call('screen_companion',{...guide,operation:'start',target:'desktop',regions,watch_regions:[]}),/混传/u)
  await assert.rejects(f.call('screen_companion',{...guide,operation:'update',task_id:'1',regions:[]}),/1至4项/u)
})

test('13 个窗口使用冻结只读续页，拒绝转交其他激活或设备',async()=>{
  const f=fixture()
  f.state.windows=13
  const first=await f.call('device_observe',{device_id:'remote'})
  assert.equal(first.windows.length,12)
  assert.ok(first.next_cursor)
  assert.doesNotMatch(first.more,/research_cards/u)
  f.state.windows=1
  const page={device_id:'remote',cursor:first.next_cursor}
  const second=await f.call('device_observe',page)
  assert.equal(second.windows.length,1)
  assert.equal(second.next_cursor,undefined)
  assert.equal(f.calls.filter(x=>x.op==='device.windows').length,1)
  await assert.rejects(f.call('device_observe',{...page,device_id:'other'}),/不匹配/)
  await assert.rejects(fixture().call('device_observe',page),/失效/)
  f.binding.activationId='next'
  await assert.rejects(f.call('device_observe',page),/失效/)
})
test('过期短引用只作定位证据，复核一次后将恢复次数传递给正式观察',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10000})
  const f=fixture()
  const first=await f.call('device_observe',{device_id:'remote'})
  t.mock.timers.tick(30_001)
  const target=first.windows[0].ref
  await assert.rejects(f.call('device_observe',{target}),/失效/)
  await f.call('screen_companion',{operation:'start',target,focus:'处理状态',wake_voice_when:'无需',wake_root_when:'完成'})
  assert.deepEqual(f.calls.map(x=>x.op),['device.windows','device.windows','observation.control'])
  assert.equal(f.calls.at(-1).recovery_used,true)
  f.state.generation++
  await assert.rejects(f.call('screen_companion',{operation:'start',target,focus:'处理状态',wake_voice_when:'无需',wake_root_when:'完成'}),/STALE_TARGET/)
  assert.equal(f.calls.filter(x=>x.op==='observation.control').length,1)
})

test('观察失败只复用同设备、同代次、同显示器的回执，独立查验和改换目标仍可执行',async()=>{
  const f=fixture()
  f.binding.traceRevision=0
  f.binding.records=[]
  f.state.rejectStart=true
  f.binding.resolveExecutionDevice=(_exec,id)=>({deviceId:id==='server'?'host-real':id,
    connectionGeneration:f.state.generation,executorGeneration:f.state.executor})
  const guide={operation:'start',target:'desktop',device_id:'server',monitor_id:'left',focus:'不可写入诊断的正文',
    wake_voice_when:'无需',wake_root_when:'完成'}
  const start=(overrides={})=>f.call('screen_companion',{...guide,...overrides})
  const rejected=options=>assert.rejects(start(options),/SESSION_MISMATCH/u)
  const count=()=>f.calls.filter(item=>item.op==='observation.control').length
  await rejected()
  await rejected({device_id:'host-real'})
  assert.equal(count(),1)
  assert.deepEqual(f.binding.records.map(r=>r.data.phase),['blocked','suppressed'])
  const [blocked,suppressed]=f.binding.records.map(r=>r.data)
  assert.equal(blocked.call_id,suppressed.prior_call_id)
  assert.equal(blocked.target_hash,suppressed.target_hash)
  assert.doesNotMatch(JSON.stringify(f.binding.records),/不可写入|host-real|left/u)
  await rejected({device_id:'remote'})
  await rejected({device_id:'remote',monitor_id:'right'})
  f.state.generation++
  await rejected({device_id:'remote',monitor_id:'right'})
  f.state.executor++
  await rejected({device_id:'remote',monitor_id:'right'})
  assert.equal(count(),5)
  assert.equal((await f.call('device_observe',{device_id:'remote'})).windows.length,1)
  f.state.rejectStart=false
  assert.equal((await start({device_id:'remote',monitor_id:'third'})).companion.state,'running')
  assert.equal(count(),6)
})

test('同窗受阻后单次复核仅记入诊断，不拦截、不推断为重复执行',async()=>{
  const f=fixture()
  f.binding.traceRevision=0
  f.binding.records=[]
  f.state.rejectStart=true
  const list=await f.call('device_observe',{device_id:'remote'})
  const target=list.windows[0].ref
  await assert.rejects(f.call('screen_companion',{operation:'start',target,focus:'跟进验收',
    wake_voice_when:'无需',wake_root_when:'完成'}),/SESSION_MISMATCH/u)
  const view=await f.call('device_observe',{target})
  assert.ok(view.window.ref)
  assert.deepEqual(f.binding.records.map(r=>r.data.phase),['blocked','single_check'])
  assert.equal(f.binding.records[1].data.prior_call_id,f.binding.records[0].data.call_id)
  f.binding.revision++
  await f.call('device_observe',{target})
  assert.equal(f.binding.records.length,2)
})


test('原生发现仅允许当前激活和目标上的同名应用引用，启动逐次核对回执', async () => {
  const f = fixture()
  const find = { action: 'find', device_id: 'remote', query: '同名应用' }
  await assert.rejects(f.call('device_application', find), /未登记/)
  f.state.native = 'native-a'
  const list = await f.call('device_application', find)
  assert.equal(list.apps.length, 2)
  assert.notEqual(list.apps[0].app_ref, list.apps[1].app_ref)
  assert.notEqual(list.apps[0].identity, list.apps[1].identity)
  assert.equal(JSON.stringify(list).includes('a'.repeat(32)), false)
  assert.equal(f.approvals.length, 0)
  const launch = { action: 'launch', app_ref: list.apps[1].app_ref }
  await assert.rejects(f.call('device_application', { ...launch, path: '直接路径' }), /未知参数/)
  await assert.rejects(f.call('device_application', { ...launch, device_id: 'host-real' }), /不属于/)
  await assert.rejects(f.call('device_application', { ...launch, app_ref: 'b'.repeat(32) }), /失效/)
  f.state.receipt = { generation: 'native-a', name: '同名应用', running: true, state: 'reused', dispatched: false }
  const call = f.nextCallId()
  const reused = await f.call('device_application', launch, call)
  assert.equal(reused.state, 'reused')
  assert.deepEqual(await f.call('device_application', launch, call), reused)
  assert.equal(f.calls.filter(c => c.operation === 'cua.launch').length, 1)
  assert.match(f.approvals[0].reason, /同名应用.*示例-b/)
  assert.deepEqual(f.calls.find(c => c.operation === 'cua.launch').arguments,
    { id: 'b'.repeat(32), generation: 'native-a', newInstance: false })
  for (const state of ['new_window', 'no_window']) {
    f.state.receipt = { ...f.state.receipt, state, dispatched: true }
    assert.equal((await f.call('device_application', { ...launch, new_instance: true })).state, state)
  }
  f.state.executor++
  await assert.rejects(f.call('device_application', launch), /执行器/)
  f.binding.activationId = 'next'
  await assert.rejects(f.call('device_application', launch), /已失效/)
  assert.equal(f.calls.filter(c => c.operation === 'cua.launch').length, 3)
})

test('原生应用启动回执丢失只返回原任务，不自动重发或回退', async () => {
  const f = fixture({ lost: true })
  f.state.native = 'instance'
  const list = await f.call('device_application', { action: 'find', device_id: 'remote' })
  const result = await f.call('device_application', { action: 'launch', app_ref: list.apps[0].app_ref })
  assert.equal(result.status, '待确认')
  assert.equal(result.task_id, f.calls.at(-1).request_id)
  assert.equal(f.calls.filter(c => c.operation === 'cua.launch').length, 1)
})

test('原生窗口默认后台方式，系统输入需明确选择并使用原标尺图坐标', async () => {
  const f = fixture()
  f.state.native = 'instance'
  const view = await f.observe('remote', { include_actions: true })
  const target = view.window.ref
  assert.deepEqual(view.window_activity, ['keyboard'])
  assert.deepEqual(view.controls[0].native_actions, [{ action: 'setValue', argument: '文本' }])
  await f.call('device_control', {steps:[{target,action:'press_key',key:'ENTER'}]})
  assert.equal(f.calls.at(-1).operation, 'desktop.batch')
  assert.equal(f.calls.at(-1).arguments.steps[0].kind, 'key')
  // 独立核对真实输入首次申请的告知内容，先撤销后台输入已取得的本轮窗口权限。
  f.binding.authorization.revoke('remote', 'window_control')
  await f.call('device_control', {steps:[{target,action:'click_point',point:{ x: 1, y: 2 },input_mode:'system'}]})
  assert.equal(f.approvals.length, 2)
  const sent = f.calls.at(-1)
  assert.equal(sent.operation, 'desktop.batch')
  assert.equal(sent.arguments.steps[0].kind,'native_control')
  assert.deepEqual({...sent.arguments.steps[0].window,...sent.arguments.steps[0].input}, { windowId: 10, processId: 20, executablePath: 'sample.exe',
    title: f.state.title, className: 'Fixture', rect: { x: -230, y: 10, width: 200, height: 100 },
    action: 'click', x: -227, y: 15, button: 'left', generation: 'instance', origin:f.state.origin })
  assert.match(f.approvals.at(-1).reason, /真实系统键鼠/)
  for (const action of [{action:'show'}, {action:'activate'}, {action:'press_key', key:'ENTER',input_mode:'system'}, {action:'type_text',text:'输入正文',input_mode:'system'}, {action:'wheel',point:{x:2,y:3},delta_y:-1,input_mode:'system'},
    {action:'drag',from:{x:4,y:2},to:{x:20,y:3},input_mode:'system'}]) {
    const result = await f.call('device_control', {steps:[{target,...action}]})
    assert.equal(result.status, 'delivered')
  }
  assert.equal(f.calls.at(-1).arguments.steps[0].input.toX, -189)
  assert.equal(f.calls.at(-1).arguments.steps[0].input.toY, 17)
  assert.equal(f.approvals.length, 2)
  f.state.dispatched = false
  const uncertain = await f.call('device_control', {steps:[{target,action:'press_key',key:'ENTER',input_mode:'system'}]})
  assert.equal(uncertain.status, 'unknown')
  assert.equal(f.calls.filter(c => c.arguments?.steps?.[0]?.kind === 'key').length, 1)
})

test('真实输入焦点漂移与组件换代均拒绝，旧设备不能借用原生能力', async () => {
  const f = fixture()
  const old = await f.observe()
  const command = {steps:[{target: old.window.ref,action:'press_key',key:'ENTER',input_mode:'system'}]}
  await assert.rejects(f.call('device_control', command), /原生电脑操控能力/)
  f.state.native = 'before-restart'
  command.steps[0].target = (await f.observe()).window.ref
  f.state.foreground = false
  await assert.rejects(f.call('device_control', command), /前台/)
  f.state.foreground = true
  f.state.native = 'after-restart'
  await assert.rejects(f.call('device_control', command), /STALE_DEVICE/)
  assert.equal(f.calls.filter(c => c.op === 'device.action').length, 0)
})

test('粘贴要求两类授权，未获授权时剪贴板及输入均不派发', async () => {
  for (const denied of [true, false]) {
    const f = fixture({ denied })
    f.state.native = 'instance'
    const target = (await f.observe()).window.ref
    const paste = {steps:[{target,action:'paste',text:'示例文本'}]}
    await assert.rejects(f.call('device_control', paste), /oneOf/)
    const result = f.call('device_control', {steps:[{...paste.steps[0],input_mode:'system'}]})
    if (denied) await assert.rejects(result, /未获|拒绝/)
    else {
      assert.equal((await result).status, 'delivered')
      assert.equal(f.approvals.length, 2)
      assert.ok(f.approvals.every(a => a.reason.includes('替换并保留剪贴板')))
    }
    assert.equal(f.calls.filter(c => c.arguments?.steps?.[0]?.kind === 'native_control').length, denied ? 0 : 1)
  }
})

test('增量模式重新读取完整树，独立比较同窗口控件并报告近期活动', async () => {
  const f = fixture()
  f.state.native = 'instance'
  const initial = await f.observe()
  const delta = await f.call('device_observe', { target: initial.window.ref, show_diff: true })
  assert.deepEqual(delta.controls, [])
  assert.equal(delta.diff.changed, 0)
  assert.match(delta.diff.notice, /不代表/)
  assert.equal(f.calls.at(-1).show_diff, true)
  f.state.control = '已更新'
  const changed = await f.call('device_observe', { target: delta.window.ref, show_diff: true })
  assert.equal(changed.controls[0].name, '已更新')
  assert.equal(changed.diff.changed, 1)
  f.state.native = 'restarted'
  const replaced = await f.call('device_observe', { target: changed.window.ref, show_diff: true })
  assert.equal(replaced.diff, undefined)
  assert.match(replaced.notice, /换代/)
})

test('系统输入审批、首次回执与原号查询一致，不把焦点或输入消息视为效果确认', async () => {
  const f=fixture()
  f.state.native='keyboard'
  const target=(await f.observe()).window.ref
  for(const [action,delivered,approval,detail] of [
    [{action:'type_text',text:'测试'},'posted_text',/字符消息/,/字符消息/],
    [{action:'paste',text:'测试'},'clipboard_paste',/替换并保留剪贴板/,/剪贴板/],
    [{action:'press_key',key:'Q'},'hardware',/真实系统键鼠/,/系统发送键鼠/],
  ]) {
    f.state.nativeReply={delivered,targetForeground:false,foregroundChanged:null}
    // 每种动作都要检验全新授权提示；粘贴另需文件写入类别。
    f.binding.authorization.revoke('remote')
    const before=f.approvals.length
    const current=await f.call('device_control',{steps:[{target,...action,input_mode:'system'}]})
    assert.equal(f.approvals.length-before,delivered==='clipboard_paste'?2:1)
    assert.equal(current.status,'delivered')
    assert.match(f.approvals.at(-1).reason,approval)
    assert.match(current.detail,detail)
    assert.match(current.detail,/不在前台.*输入法.*禁止自动重做/)
    const prior=await f.call('device_task_query',{device_id:current.device_id,task_id:current.task_id})
    assert.equal(prior.status,current.status)
    assert.equal(prior.detail,current.detail)
  }
  assert.equal(f.calls.filter(c=>c.arguments?.steps?.[0]?.kind==='native_control').length,3)
})

test('原生回执缺失或焦点拒绝不能误报成功',()=>{
  const reply=(status,result)=>computerResult('device_task_query',{task:{operation:'cua.control',status,result}})
  for(const data of [{},{dispatched:false},{dispatched:1}])assert.equal(reply('succeeded',data).status,'待确认')
  assert.match(reply('succeeded',{dispatched:true,foregroundChanged:false}).detail,/未确认回执时的前台/)
  assert.match(reply('failed','FOREGROUND_REQUIRED').detail,/点选目标控件/)
  assert.equal(reply('unknown',{dispatched:true}).status,'待确认')
})

test('仅明确的派发前拒绝可以不进入原任务核查',async()=>{
  const f=fixture()
  f.state.native='instance'
  const operation={steps:[{target:(await f.observe()).window.ref,action:'press_key',key:'Q',input_mode:'system'}]}
  f.state.refusal=new CallbackError(503,'尚未就绪','DEVICE_NOT_DISPATCHED')
  await assert.rejects(f.call('device_control',operation),/未派发/)
  f.state.refusal=new CallbackError(503,'未获可靠回执')
  const pending=await f.call('device_control',operation)
  assert.equal(pending.status,'待确认')
  assert.ok(pending.task_id)
  assert.equal(f.calls.filter(c=>c.arguments?.steps?.[0]?.kind==='native_control').length,2)
})

test('统一观察筛选唯一目标，歧义不猜，关图不向设备申请图片',async()=>{
  const f=fixture()
  const args={device_id:'remote',title:'隔离测试',foreground:true,mode:'structure'}
  const v=await f.call('device_observe',args)
  assert.equal(v.structure_quality.control_count,1)
  assert.equal(f.calls.at(-1).include_image,false)
  assert.equal(v.image,undefined)
  assert.equal((await f.call('device_observation_read',{target:v.controls[0].ref,kind:'details'})).observed_at,v.observed_at)
  f.state.windows=2
  const multiple=await f.call('device_observe',args)
  assert.equal(multiple.matched,2)
  assert.equal(f.calls.at(-1).op,'device.windows')
  const empty=fixture({structure:'empty'})
  await assert.rejects(empty.call('device_observe',args),/没有可读/)
  assert.equal(empty.calls.at(-1).include_image,false)
})

test('不完整基准不得用于差异，非法资料续页和混合步骤在派发前拒绝',async()=>{
  const f=fixture()
  f.state.native='snapshot'
  f.state.incomplete=true
  const v=await f.observe()
  f.state.incomplete=false
  const next=await f.call('device_observe',{target:v.window.ref,show_diff:true})
  assert.equal(next.diff,undefined)
  assert.equal(next.controls.length,1)
  const count=f.calls.length
  await assert.rejects(f.call('device_materials',{action:'read',device_id:'remote',offset:2}),/原修订/)
  await assert.rejects(f.call('device_control',{target:v.window.ref,action:'click'}),/steps/)
  await assert.rejects(f.call('device_control',{steps:[{action:'press_key',target:v.window.ref,key:'ENTER',point:{x:2,y:2}}]}),/oneOf/)
  assert.equal(f.calls.length,count)
  assert.equal(f.approvals.length,0)
})

for (const seconds of [5,30,35,90]) test('审批等待秒数与观察寿命分离 '+seconds,async t=>{
  const f=fixture()
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const v=await f.observe()
  const submit=target=>f.call('device_control',{steps:[{target,action:'click_control'}]})
  const pending=submit(v.controls[0].ref)
  now+=seconds*1000
  const result=await pending
  if(seconds>=30){
    assert.equal(result.executed,false)
    assert.equal(result.error.code,'EXPIRED')
    assert.equal(f.calls.filter(c=>c.op==='device.action').length,0)
    assert.equal(f.calls.filter(c=>c.op==='device.observe').length,2)
    assert.notEqual(result.observation.window.ref,v.window.ref)
    await submit(result.observation.controls[0].ref)
  }
  assert.equal(f.approvals.length,1)
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,1)
})

test('跨窗口批次逐窗复核，只派发一项设备任务，拒绝跨设备步骤',async()=>{
  const f=fixture()
  f.state.windows=2
  const list=await f.call('device_observe',{device_id:'remote'})
  const first=await f.call('device_observe',{target:list.windows[0].ref})
  const second=await f.call('device_observe',{target:list.windows[1].ref})
  const steps=[{target:first.controls[0].ref,action:'click_control'},
    {target:second.controls[0].ref,action:'set_text',text:'示例'},
    {target:second.window.ref,action:'press_key',key:'ENTER'}]
  await f.call('device_control',{steps})
  const actions=f.calls.filter(c=>c.op==='device.action')
  assert.equal(actions.length,1)
  assert.equal(actions[0].operation,'desktop.batch')
  assert.deepEqual(actions[0].arguments.steps.map(s=>s.window.windowId),[10,11,11])
  assert.deepEqual(actions[0].arguments.steps.map(s=>s.kind),['click','type','key'])
  assert.equal(f.approvals.length,1)
  const foreign=await f.observe('another')
  await assert.rejects(f.call('device_control',{steps:[steps[0],{...steps[2],target:foreign.window.ref}]}),/不能跨设备/)
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,1)
})

test('等待和读回留在同一设备批次，超长等待在派发前拒绝', async () => {
  const f = fixture()
  const view = await f.observe('remote')
  const target = view.controls[0].ref
  const steps = [{action:'wait_control',target,condition:'enabled'}, {action:'click_control',target}, {action:'read_control',target}]
  await assert.rejects(f.call('device_control',{steps:[{...steps[0],timeout_ms:10001},...steps.slice(1)]}),/10000/)
  await f.call('device_control',{steps})
  const calls = f.calls.filter(c=>c.op==='device.action')
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].arguments.steps.map(s=>s.kind),['probe','click','probe'])
  assert.equal(calls[0].arguments.steps[0].input.timeoutMs,3000)
})

test('批次原号查询与即时结算使用相同证据，部分失败不丢后续未派发步骤',()=>{
  const task={operation:'desktop.batch',status:'failed',result:{completed_count:1,total_steps:3,
    completed_steps:[{index:0,ok:true,result:{windowId:11,value:'已保存'}},{index:1,ok:false,executed:false,error:'目标变化'}]}}
  const common={device_id:'server',request_id:'batch-1'}
  const immediate=computerResult('device_control',{...common,outcome:task})
  assert.deepEqual(immediate,computerResult('device_task_query',{...common,task}))
  assert.equal(immediate.status,'partial')
  assert.deepEqual(immediate.steps.map(item=>item.status),['delivered','not_dispatched','not_dispatched'])
  assert.deepEqual(immediate.steps[0].result,{value:'已保存'})
  task.result.completed_steps[0].index=2
  assert.equal(computerResult('device_task_query',{...common,task}).status,'unknown')
})

test('原生后台双击和中键使用控件或内容坐标，一次派发',async()=>{
  const f=fixture()
  const v=await f.observe()
  await f.call('device_control',{steps:[
    {action:'double_click_control',target:v.controls[0].ref},
    {action:'middle_click_point',target:v.window.ref,point:{x:0,y:0}},
  ]})
  const batch=f.calls.filter(c=>c.op==='device.action')
  assert.equal(batch.length,1)
  const steps=batch[0].arguments.steps
  assert.equal(steps[0].input.clickCount,2)
  assert.equal(steps[0].input.button,'left')
  assert.equal(steps[1].input.button,'middle')
})

test('逐窗复核中已检查的较早引用到期时整批未派发，按原窗一次重观', async t => {
  const f = fixture()
  f.state.windows = 2
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const list = await f.call('device_observe',{device_id:'remote'})
  const early = await f.call('device_observe',{target:list.windows[1].ref})
  now += 5000
  const late = await f.call('device_observe',{target:list.windows[0].ref})
  f.state.onObserve = request => {
    if (request.window_id === 10) now += 25000
  }
  const click = view => ({target:view.controls[0].ref,action:'click_control'})
  const result = await f.call('device_control',{steps:[click(late),click(early),click(early)]})
  assert.equal(result.executed,false)
  assert.equal(result.error.code,'EXPIRED')
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,0)
  assert.deepEqual(f.calls.filter(c=>c.op==='device.observe').map(c=>c.window_id),[11,10,11,10,11])
  assert.notEqual(result.observation.window.ref,early.window.ref)
})

test('审批期间多窗全部过期时每个窗口只返回一份新快照，重提复用授权', async t => {
  const f = fixture()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  f.state.windows = 2
  const list = await f.call('device_observe',{device_id:'remote'})
  const first = await f.call('device_observe',{target:list.windows[0].ref})
  const second = await f.call('device_observe',{target:list.windows[1].ref})
  const submit = views => f.call('device_control',{steps:views.map(view=>({target:view.controls[0].ref,action:'click_control'}))})
  const pending = submit([first,second,second])
  now += 90000
  const result = await pending
  assert.equal(result.status,'not_dispatched')
  assert.equal(result.observations.length,2)
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,0)
  assert.equal(f.calls.filter(c=>c.op==='device.observe').length,4)
  await submit(result.observations)
  assert.equal(f.approvals.length,1)
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,1)
})

test('结构订阅限定同一原生快照的控件，已过期、跨窗口和缺少控件均不启动',async t=>{
  const f=fixture()
  f.state.native='a'.repeat(32)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const v=await f.observe()
  const other=await f.observe()
  const input={target:v.window.ref,operation:'start',capture_structure:true,capture_images:false,capture_audio:false,
    structure_target:v.controls[0].ref,structure_property:'value',focus:'检查进度',wake_voice_when:'完成',wake_root_when:'错误'}
  await assert.rejects(f.call('screen_companion',{...input,structure_target:other.controls[0].ref}),/同次原生/)
  const {structure_target,...without}=input
  await assert.rejects(f.call('screen_companion',without),/控件/)
  await assert.rejects(f.call('screen_companion',{...input,capture_structure:false,capture_images:true}),/开启结构/)
  await f.call('screen_companion',input)
  const scoped=f.calls.find(c=>c.op==='observation.control')
  assert.deepEqual(scoped.structure_scope,{elementId:'42.5.9',generation:f.state.native,property:'value'})
  now+=31000
  await assert.rejects(f.call('screen_companion',input),/失效/)
  assert.equal(f.calls.filter(c=>c.op==='observation.control').length,1)
  assert.equal(f.approvals.length,0)
})

test('持续观察根工具随双路精修能力更新字段，新目标不可用时仅委派画面或结构', async () => {
  const f = fixture()
  const tool = f.tools.get('screen_companion')
  assert.match(tool.description, /starting（启动中）表示已受理.*不计时等待或重复启动.*running（采集中）不代表已有观察结果/u)
  assert.ok(tool.parameters.properties.capture_audio)
  f.binding.audioAvailable = false
  assert.doesNotMatch(JSON.stringify(tool.parameters), /capture_audio|程序音/u)
  await f.call('screen_companion', { operation: 'start', target: 'desktop', device_id: 'remote',
    focus: '检查状态', wake_voice_when: '无需', wake_root_when: '变化' })
  assert.equal(f.calls.at(-1).capture_audio, false)
  await f.call('screen_companion', { operation: 'status' })
  assert.ok(!Object.hasOwn(f.calls.at(-1), 'capture_audio'))
  await f.call('screen_companion', { operation: 'update', focus: '继续观察', wake_voice_when: '无需', wake_root_when: '变化' })
  assert.ok(!Object.hasOwn(f.calls.at(-1), 'capture_audio'))
  f.binding.audioAvailable = true
  assert.ok(tool.parameters.properties.capture_audio)
  await f.call('screen_companion', { operation: 'start', target: 'desktop', device_id: 'remote', capture_audio: true,
    focus: '听内容', wake_voice_when: '无需', wake_root_when: '变化' })
  assert.equal(f.calls.at(-1).capture_audio, true)
})

test('最后一次窗口复核中撤销连续授权，设备动作未派发', async () => {
  const f = fixture()
  f.state.windows = 2
  const list = await f.call('device_observe',{device_id:'remote'})
  const first = await f.call('device_observe',{target:list.windows[0].ref})
  const second = await f.call('device_observe',{target:list.windows[1].ref})
  f.binding.authorization.update(['voice',1])
  f.binding.authorization.grant('remote','window_control')
  f.state.onObserve = payload => {
    if (payload.window_id === 10) f.binding.authorization.revoke('remote','window_control')
  }
  await assert.rejects(f.call('device_control',{steps:[first,second].map(view=>({
    action:'click_control',target:view.controls[0].ref
  }))}),/撤销/)
  assert.equal(f.approvals.length,0)
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,0)
})

test('单步、批次和正文读取绑定最初票据，复核不会延长寿命，票据不投影给模型',async()=>{
  const f=fixture()
  f.state.native='b'.repeat(32)
  const origin=f.state.origin='a'.repeat(32)
  const view=await f.observe()
  assert.ok(!JSON.stringify(view).includes(origin))
  f.state.origin='c'.repeat(32)
  const target=view.controls[0].ref
  await f.call('device_observation_read',{target,kind:'text'})
  await f.call('device_control',{steps:[{target,action:'click_control'}]})
  await f.call('device_control',{steps:[{target,action:'click_control'},{target,action:'read_control'}]})
  const [single,batch]=f.calls.filter(c=>c.op==='device.action')
  assert.equal(single.arguments.steps[0].window.origin,origin)
  assert.equal(single.observation_expires_ms,view.observed_at+30000)
  assert.deepEqual(batch.arguments.steps.map(step=>step.window.origin),[origin,origin])
  assert.equal(f.calls.find(c=>c.operation==='readText').arguments.origin,origin)
  assert.ok(!JSON.stringify(f.approvals).includes(origin))
})

test('批次未知回执保留已完成前缀和未发送尾部，原号投影相同',()=>{
  const task={operation:'desktop.batch',status:'unknown',result:{code:'DESKTOP_OUTCOME_UNKNOWN',
    total_steps:3,completed_count:1,completed_steps:[
      {index:0,ok:true,result:{delivered:'posted'}},{index:1,ok:false,unknown:true,error:'未确认'}]}}
  const instant=computerResult('device_control',{device_id:'remote',request_id:'job',outcome:task})
  const queried=computerResult('device_task_query',{task},{device_id:'remote',task_id:'job'})
  assert.deepEqual(instant,queried)
  assert.equal(instant.status,'unknown')
  assert.deepEqual(instant.steps.map(step=>step.status),['delivered','unknown','not_dispatched'])
  assert.match(instant.next_action,/禁止重新派发/)
})


test('已撤销批次保留已投递和已观察事实，原号结果一致',()=>{
  const cancelled = {ok:false,executed:false,error:{code:'BATCH_CANCELLED'}}
  const common = {device_id:'server',request_id:'cancel'}
  for(const write of [true,false]){
    const result = {completed_count:2,total_steps:4,completed_steps:[
      {index:0,ok:true,result:{condition:'read',value:'预览',truncated:true}},
      {index:1,ok:true,result:write?{dispatched:true,textMatches:true,generation:'private'}:{condition:'enabled'}},
      {index:2,...cancelled}]}
    const task = {operation:'desktop.batch',status:'failed',result}
    const receipt = computerResult('device_control',{...common,outcome:task})
    assert.deepEqual(receipt,computerResult('device_task_query',{...common,task}))
    assert.equal(receipt.status,write?'partial':'cancelled')
    assert.equal(receipt.executed,write)
    assert.equal(receipt.error.code,'BATCH_CANCELLED')
    assert.deepEqual(receipt.steps.map(s=>s.status),['observed',write?'delivered':'observed','not_dispatched','not_dispatched'])
    assert.equal(receipt.steps[0].result.truncated,true)
    assert.equal(receipt.steps[1].verification,'confirmed')
    assert.ok(!JSON.stringify(receipt).includes('private'))
  }
})

test('正文替换的读回不可用、匹配及不匹配均按同一原任务证据投影',()=>{
  for (const textMatches of [null,true,false]) {
    const task={operation:'type',status:'succeeded',result:{dispatched:true,textMatches}}
    const common={device_id:'server',request_id:'text'}
    const result=computerResult('device_control',{...common,outcome:task})
    assert.deepEqual(result,computerResult('device_task_query',{...common,task}))
    assert.equal(result.verification,textMatches?'confirmed':'unverified')
    if(textMatches===null) assert.match(result.detail,/未提供即时读回/)
  }
})

test('弹窗和控件查找只引用本批次前面的匹配步骤，不能带入原窗口坐标', async () => {
  const f = fixture()
  const view = await f.observe()
  const target = view.window.ref
  const open = {action:'click_control',target:view.controls[0].ref}
  const dialog = {action:'wait_window',target,title:'输入名称'}
  const field = {action:'find_control',target:'$2',role:'Edit',name:'名称'}
  const write = {action:'set_text',target:'$3',text:'合成数据'}
  for (const invalid of [
    [open,write,field], [open,dialog,{...field,target:'$1'},write],
    [open,dialog,{...write,target:'$2'}], [open,dialog,{...field,name:''},write],
    [open,dialog,{action:'click_point',target:'$2',point:{x:1,y:2}}],
    [open,dialog,field,{action:'find_control',target:'$3',role:'Button',name:'确定'}],
  ]) await assert.rejects(f.call('device_control',{steps:invalid}),/前面|新窗口|完整匹配|查找范围/)
  assert.equal(f.approvals.length,0)
  await f.call('device_control',{steps:[open,dialog,field,write,{action:'read_control',target:'$3'}]})
  const calls = f.calls.filter(c=>c.op==='device.action')
  assert.equal(calls.length,1)
  assert.equal(calls[0].arguments.feedback,'auto')
  const steps = calls[0].arguments.steps
  assert.deepEqual(steps.map(item=>item.window.fromStep),[undefined,undefined,2,2,2])
  assert.equal(steps[3].input.elementId,'$3')
  assert.equal(steps[4].input.elementId,'$3')
})

test('批次反馈使用新票据，过期或换代不得复活，反馈失败保留投递事实', async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const f=fixture()
  f.state.native='fixture-instance'
  f.state.origin='a'.repeat(32)
  const v=await f.observe()
  const target=v.controls[0].ref
  const steps=[{action:'click_control',target},{action:'click_control',target}]
  const observation={
    snapshot:{windowId:10,processId:20,executablePath:'sample.exe',title:f.state.title,className:'Fixture',
      rect:{x:-230,y:10,width:200,height:100},foreground:true,treeHash:'fresh',shotHash:'',elementCount:1},
    elements:[{elementId:'3.8.4',controlType:'Edit',name:'新输入',automationId:'hidden',enabled:true,patterns:['value'],
      rect:{x:0,y:0,width:40,height:15}}],
    cua:{generation:f.state.native,origin:'b'.repeat(32),activity:{windowId:10,sources:[]}},
    structure_status:'available'}
  f.state.receipt={completed_count:2,total_steps:2,completed_steps:[0,1].map(index=>({index,ok:true,result:{dispatched:true}})),observation}
  const first=await f.call('device_control',{steps})
  assert.equal(first.status,'delivered')
  assert.equal(first.observation.controls[0].name,'新输入')
  assert.doesNotMatch(JSON.stringify(first),/hidden|3\.8\.4|fixture-instance|bbbbbbbb/)
  f.state.liveElements=observation.elements // 原生复核仍返回刚取得的新控件
  await f.call('device_control',{steps:[{action:'set_text',target:first.observation.controls[0].ref,text:'ok'}]})
  delete f.state.liveElements
  assert.equal(f.calls.filter(c=>c.op==='device.action').at(-1).arguments.steps[0].window.origin,'b'.repeat(32))
  observation.cua.generation='replacement'
  const failed=await f.call('device_control',{steps})
  assert.equal(failed.status,'delivered')
  assert.ok(!failed.observation)
  assert.ok(failed.next_action)
  now+=30001
  await assert.rejects(f.call('device_control',{steps:[{action:'click_control',target:first.observation.controls[0].ref}]}),/失效/)
})


test('根委派可指定已有观察代理，状态查询和独立重建不接受额外代理',async()=>{
  const f=fixture()
  const guide={operation:'start',target:'desktop',device_id:'server',task_id:'3',worker_id:'related',
    focus:'检查进度',wake_voice_when:'无需',wake_root_when:'完成'}
  await f.call('screen_companion',guide)
  const op=f.calls.find(item=>item.op==='observation.control')
  assert.equal(op.worker_id,'related')
  assert.equal(op.task_id,'3')
  await assert.rejects(f.call('screen_companion',{...guide,restart:true}),/重建/)
  await assert.rejects(f.call('screen_companion',{operation:'status',worker_id:'related'}),/状态和停止/)
})

test('正式资料入口拒绝旧嵌套输入和跨工具字段，未派发任何回调',async()=>{
  const f=fixture()
  for (const [name,args] of [['research_cards',{action:'list',input:'{}'}],
      ['device_materials',{action:'read',device_id:'remote',source:'device'}],['agent_checklists',{action:'list',source:'device'}]]) {
    assert.equal(f.tools.get(name).parameters.additionalProperties,false)
    await assert.rejects(f.call(name,args),/未知参数/)
  }
  assert.equal(f.calls.length,0)
})

test('侧栏三条相对时间更新不阻塞目标未变的后台点击',async()=>{
  const f=fixture()
  const view=await f.observe('remote')
  f.state.treeHash='sidebar-times-updated'
  const result=await f.call('device_control',{steps:[{action:'click_point',target:view.window.ref,point:{x:50,y:40}}]})
  assert.equal(result.status,'delivered')
  assert.equal(f.calls.filter(item=>item.op==='device.action').length,1)
})

test('局部画面复核区分目标附近变化和远处浏览刷新',async()=>{
  const {samePatch}=await import('../../../../../.local/build/dsh/bundles/asonai-test/lib/device-control/target-check.js')
  const pixels=Buffer.alloc(256*160*3)
  const preview=()=>({bounds:{x:-256,y:0,width:512,height:320},rgb:pixels.toString('base64')})
  const first=preview(), point={x:0,y:160}
  pixels.fill(255,0,256*20*3)
  assert.equal(samePatch(first,preview(),point),true)
  pixels.fill(255,256*80*3,256*81*3)
  assert.equal(samePatch(first,preview(),point),false)
  assert.equal(samePatch(first,undefined,point),false)
})
test('目标控件被替换时停止，不能靠整窗画面相同放行',async()=>{
  const f=fixture(), v=await f.observe()
  f.state.liveElements=[]
  await assert.rejects(f.call('device_control',{steps:[{action:'click_control',target:v.controls[0].ref}]}),/目标控件/)
  assert.equal(f.calls.filter(c=>c.op==='device.action').length,0)
})
test('真实原生身份一致且单个控件未变时自动恢复一次',async t=>{
  const f=fixture()
  f.state.native='real-instance'
  f.state.origin='a'.repeat(32)
  let time=Date.now()
  t.mock.method(Date,'now',()=>time)
  const v=await f.observe()
  const pending=f.call('device_control',{steps:[{target:v.controls[0].ref,action:'click_control'}]})
  time+=31000
  f.state.origin='b'.repeat(32)
  const result=await pending
  assert.equal(result.status,'delivered')
  const calls=f.calls.filter(c=>c.op==='device.action')
  assert.equal(calls.length,1)
  assert.equal(calls[0].arguments.steps[0].window.origin,'b'.repeat(32))
  assert.equal(f.approvals.length,1)
})
