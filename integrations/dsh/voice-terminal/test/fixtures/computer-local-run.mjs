import { executeTool } from './execute-tool.mjs'
import { approvalHarness } from './approval-harness.mjs'
// 本机端到端工具测试。固定宿主真实调度；目标窗口、附件库和任务台账均属于本轮夹具。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, copyFile, mkdir, mkdtemp, open, readFile, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const scenarioNames = new Map([
  ['devices', '设备、窗口、应用、进程、显示器和光标'],
  ['audio-outputs', '本机扬声器清单、音量与静音读回，零增量操作免审批（模拟写回）'],
  ['controls', '控件观察、真实输入、独立读回、点击及原任务查询'],
  ['incremental', '原生增量观察、动作参数及同帧图像按需取回'],
  ['batch', '同窗批量操作共用一次审批，窗口独立确认输入及按钮计数'],
  ['batch-targets', '同批打开弹窗、定位输入框、写入和读回，使用结束现场继续操作并核对重名拒绝'],
  ['batch-latency', '同一测试窗体有序填写，逐步与批次实际设备往返对照'],
  ['batch-read', '同一批次等待控件、写入及读回，保留截断标记和原任务证据'],
  ['table', '表格语义读取'],
  ['structure', '同窗双订阅，普通观察隔离、局部属性和逐任务回收'],
  ['occluded-capture', '完全遮盖的窗口截图仍包含窗口自身的绿色标记'],
  ['canvas', '画布的自然观察'],
  ['capture-exit', '窗口摘要和图片采集后立即回收进程'],
  ['visual-actions', '控件树不可用时标尺截图、同帧原图、视觉点击、过时引用'],
  ['latency', '连续取帧与热运行耗时（七轮）'],
  ['terminal-files', '退役终端入口拒绝及小文件双向传输（统一命令另经执行合同验收）'],
  ['file-receipt', '大文件经真实附件库存取，丢弃写入回执后按本机原号查证'],
  ['clipboard', '非交互窗口站中串行隔离的系统剪贴板读写'],
  ['pending-approval', '真实观察在桌面操作待批期间继续，重复决定只执行一次'],
  ['notify-process', '固定测试通知免审批，终止本轮独立子进程须审批'],
  ['denied-approval', '拒绝授权的点击、剪贴板写入和进程终止均不派发'],
])
const { values: options } = parseArgs({ options: {
  scenario: { type: 'string', multiple: true }, benchmark: { type: 'boolean' },
  list: { type: 'boolean' }, help: { type: 'boolean' },
} })
if (options.help || options.list) {
  console.log('本机真实夹具：默认执行全部功能场景；--scenario table 可重复选择；--benchmark 执行七轮取帧和分步、批次对照采样，或与 --scenario 组合。插件直接加载源码，原生夹具由 Cargo 增量构建。\n' +
    [...scenarioNames].map(([id, name]) => `${id}: ${name}`).join('\n'))
  process.exit(0)
}
const functionalScenarios = [...scenarioNames.keys()].filter(id => !['latency','batch-latency'].includes(id))
const selected = new Set(options.scenario?.length ? options.scenario : options.benchmark ? ['latency'] : functionalScenarios)
if (options.benchmark) {selected.add('latency');selected.add('batch-latency')}
for (const id of selected) if (!scenarioNames.has(id)) throw new Error(`未知场景：${id}；使用 --list 查看可选场景。`)
const complete = functionalScenarios.every(id => selected.has(id))
if (process.platform !== 'win32') throw new Error('需要本机 Windows 交互式会话')
await import('../source-register.mjs')
const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const local = join(root, '.local'), plugin = join(root, 'integrations/dsh/voice-terminal')
const work = await mkdtemp(join(local, 'tmp/computer-local-'))
const reports = join(local, 'reports/computer-local')
await mkdir(reports, { recursive: true })
const reportDir = await mkdtemp(join(reports, 'run-'))
const files = join(work, 'files')
await mkdir(files)
const env = { ...process.env, TEMP: work, TMP: work, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', DSH_HOME: join(work, 'dsh'),
  CARGO_HOME: join(local, 'tools/rust/cargo'), RUSTUP_HOME: join(local, 'tools/rust/rustup'),
  CARGO_TARGET_DIR: join(local, 'build/desktop/product'), RUSTFLAGS: '-C target-feature=+crt-static' }
for (const key of Object.keys(env)) {
  if (/^VOICE_|^DSH_(?!HOME$)|^PYTHONPATH$|^PYTHONHOME$|^CARGO_ENCODED_RUSTFLAGS$/i.test(key)) delete env[key]
}
env.PATH = join(env.CARGO_HOME, 'bin') + ';' + process.env.PATH
// 采用和两个安装包相同的相对路径，只在本轮临时目录装配离线副本。
const installed = join(work, 'app/config/dsh/profile/bundles/voice-terminal')
env.VOXLOCK_FIXTURE_DEVICE_HELPER = join(work,'app/tools/dsh-cua/win-x64/dsh-cua-windows.exe')
await cp(join(local, 'build/tools/dsh-cua/win-x64'), join(work, 'app/tools/dsh-cua/win-x64'), { recursive:true })
env.VOXLOCK_FIXTURE_CONTENTION_DIR = work
env.VOXLOCK_FIXTURE_CLIPBOARD = 'VoxLock-' + work.split(/[\\/]/u).at(-1)
const preparation = {}
async function build(exe, args) {
  const start = performance.now()
  const log = join(reportDir, 'native-build.log')
  const handle = await open(log, 'w')
  let result
  try { result = spawnSync(exe, args, { cwd: root, env, stdio: ['ignore', handle.fd, handle.fd], windowsHide: true }) }
  finally { await handle.close() }
  preparation.native_build_ms = Math.round(performance.now() - start)
  if (result.error || result.status !== 0) throw result.error ?? new Error(`夹具构建失败；日志：${log}。软件源配置由 scripts/test-native.ps1 维护，缺少时请通过正式原生入口准备。`)
  console.log(`原生夹具增量构建：${preparation.native_build_ms} 毫秒；日志：${log}`)
}
const moduleStart = performance.now()
const { ApprovalJobs } = await import('./legacy-approval-jobs.ts')
const native = join(env.CARGO_TARGET_DIR, 'release/examples/computer-fixture.exe')
const load = name => import('@deepseek-ai/' + name)
const [{ Context }, { default: SystemPrompt }, { default: Tools }, { default: Attachments }, devicePlugin] = await Promise.all([
  load('cordis'), load('dsh-system-prompt'), load('dsh-tools'), load('dsh-attachment-local'),
  import('../../src/device-control/plugin.ts'),
])
preparation.source_modules_ms = Math.round(performance.now() - moduleStart)
// 先加载当前源码；语法/依赖错误无需等原生编译。复用正式软件源身份及 target。
await build(join(env.CARGO_HOME, 'bin/cargo.exe'), ['--config', join(local, 'cache/cargo/source.toml'), 'build', '--locked', '--offline', '--release', '--manifest-path', 'apps/desktop/Cargo.toml',
  '-p', 'voice-desktop-common', '--features', 'ssh-device,native-audio', '--example', 'computer-fixture'])
const ctx = new Context()
const fixtureStart = performance.now()
const child = spawn(join(local, 'runtimes/python/python.exe'), ['-I', '-B', '-X', 'utf8', join(plugin, 'test/fixtures/computer-local-bridge.py'),
  work, native, installed], { env, cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
const exited = once(child, 'exit')
const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
async function line() {
  let timer
  try {
    const next = await Promise.race([reader.next(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('本机夹具管道超时')), 60000)
    })])
    if (next.done) throw new Error('本机夹具提前退出')
    return JSON.parse(next.value)
  } finally { clearTimeout(timer) }
}
async function rpc(request) {
  child.stdin.write(JSON.stringify(request) + '\n')
  const response = await line()
  if (!response.ok) throw new Error(response.error)
  return response
}
const cases = [], measurements = [], operations = [], approvals = [], latency = {}
const currentTools = new Set()
let allow = true, holdApproval = false, dropFinishedWrite = false, terminalRejected = false
async function scenario(id, run) {
  if (!selected.has(id)) return
  const name = scenarioNames.get(id)
  const start = performance.now()
  try { await run(); cases.push({ id, name, passed: true }) }
  catch (e) { cases.push({ id, name, passed: false, error: e.stack }); process.exitCode = 1 }
  cases.at(-1).ms = Math.round(performance.now() - start)
  console.log(JSON.stringify(cases.at(-1)))
}
try {
  const ready = await line()
  preparation.fixture_start_ms = Math.round(performance.now() - fixtureStart)
  assert.equal(ready.ready, true)
  await ctx.plugin((await load('dsh-agent-loop-testkit')).MemorySessionDataService)
  await ctx.plugin((await load('dsh-session-projection')).default)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin(Attachments, { dshHome: join(work, 'dsh') })
  await ctx.plugin(devicePlugin)
  const agent = { id: 'fixture-root', options: {}, model: { current: () => ({ provider: 'fixture', model: 'fixture' }) },
    ctx, session: { id: 'fixture-dsh', header: { delegationDepth: 0 } } }
  const binding = { handle: { agent }, state: 'active', activationId: 'fixture-active', dshSessionId: 'fixture-dsh',
    voiceSessionId: 'fixture-voice', epoch: 1, revision: 1, attachments: ctx.attachments }
  const serverId=ready.server_device_id
  assert.ok(serverId,'就绪握手必须给出真实服务端编号')
  binding.isServer=id=>id==='server'||id===serverId
  binding.resolveExecutionDevice=(_exec,id,reference)=>{
    const selected=id==='server'?serverId:id??reference??serverId
    assert.equal(selected,serverId,'本机桌面夹具不能改投其他设备')
    if(reference) assert.equal(reference,serverId)
    return {deviceId:serverId,connectionGeneration:ready.connection_generation,executorGeneration:ready.executor_generation}
  }
  binding.executionTarget=(exec,id)=>binding.resolveExecutionDevice(exec,id)
  const approvalJobs = approvalHarness(binding, async request => { approvals.push(request.toolName); return holdApproval ? null : allow ? 'allowed-once' : 'rejected' }, ApprovalJobs)
  approvalJobs.jobs.installResultTool(ctx)
  const existingTools = new Set(ctx.tools.getAll(agent).map(tool => tool.name))
  const readDevice = ctx.deviceControl.installAgentTools(ctx, binding, async (path, body) => {
    const response = await rpc({ path, body })
    operations.push(...response.native)
    if (dropFinishedWrite && body.action === 'finish_upload') {
      dropFinishedWrite = false
      throw new Error('测试注入：文件完成回执在送回插件前丢失')
    }
    return response.result
  }, async (path, body, consume, signal) => {
    const { AttachmentBody } = await import('../../src/shared/attachment-transport.ts')
    const response = await rpc({ path, body })
    operations.push(...response.native)
    const contents = new AttachmentBody(new Response(Buffer.from(response.result.stream, 'base64')).body.getReader())
    try { return await consume(contents, signal) } finally { await contents.close() }
  }, approvalJobs.submit)
  const { installMaterialReader } = await import('../../src/bridge/material-reader.ts')
  installMaterialReader(ctx, binding, readDevice)
  const { installObservationTools } = await import('../../src/bridge/observation-tools.ts')
  installObservationTools(ctx, binding, () => binding.activationId)
  // 本地桌面夹具没有语音历史。仅对历史与清单提供合成索引，设备操作仍走真实分发。
  binding.checklists = { directory: () => ({ items: [] }) }
  const send = binding.callbacks.send
  binding.callbacks.send = (path, payload, ...rest) => path.endsWith('/observation.query')
    ? { result:'accepted', query_result: { query:payload.query, items:[], attention_points:[] } }
    : send(path, payload, ...rest)
  const desktopTools = new Set(ctx.tools.getAll(agent).map(tool => tool.name).filter(name => !existingTools.has(name)))
  let sequence = 0
  async function dispatch(name, args, expectedError, { waitForApproval = true } = {}) {
    const begin = performance.now(), cursor = operations.length
    let result = await executeTool(ctx.tools, { callId: 'local-' + (++sequence), name, arguments: args, agent, signal: AbortSignal.timeout(55000) })
    if (waitForApproval && !result.isError && result.value?.job_id) {
      try {
        await approvalJobs.finish(result.value, { agent, signal: AbortSignal.timeout(55000) })
        const completed = await executeTool(ctx.tools, { callId: 'result-' + sequence, name: 'approval_job_result',
          arguments: { job_id: result.value.job_id }, agent, signal: AbortSignal.timeout(55000) })
        result = { ...completed, value: completed.value?.outcome }
      } catch (error) { result = { ...result, isError: true, content: [{ type: 'text', text: String(error) }] } }
    }
    measurements.push({ tool: name, ms: Math.round(performance.now()-begin), native: operations.slice(cursor), failed: result.isError,
      ...(!waitForApproval && result.value?.job_id ? { waiting_approval: true } : {}) })
    if (expectedError) {
      assert.ok(result.isError, '预期拒绝却成功')
      assert.match(JSON.stringify(result.content), expectedError)
    } else assert.equal(result.isError, false, name + ' ' + JSON.stringify(result.content).slice(0,900))
    if (desktopTools.has(name)) currentTools.add(name)
    return result
  }
  const call = async (...args) => (await dispatch(...args)).value
  const localDevice = { device_id: serverId }
  const materials = (section, extra = {}) => call('device_materials', {
    action: 'read', device_id: serverId, section, ...extra })
  async function readyMaterial(section, extra = {}) {
    const until = performance.now() + 15000
    for (;;) {
      const sample = await materials(section, extra)
      if (sample.status !== 'preparing') return sample
      assert.ok(performance.now() < until, section + ' 资料未就绪')
      await delay(60)
    }
  }
  async function view(kind, image = false) {
    const summary = await call('device_observe', localDevice)
    const win = summary.windows.find(w => w.title === 'VoxLock ' + kind + ' ' + ready.pid)
    assert.ok(win, '未找到自己的窗口 ' + kind)
    return dispatch('device_observe', { target: win.ref, ...(image ? { mode:'hybrid' } : {}) })
  }
  async function evidence(pattern) {
    const until = performance.now() + 3000
    do {
      const text = await readFile(join(work, 'window-events.txt'), 'utf8').catch(() => '')
      if (pattern.test(text)) return
      await delay(60)
    } while (performance.now() < until)
    throw new Error('目标窗口未产生预期事件 ' + pattern)
  }
  function control(view, name) {
    const item = view.value.controls?.find(el => el.name === name)
    assert.ok(item, '缺少控件 ' + name + '，实际控件：' + JSON.stringify(view.value.controls)?.slice(0,1400))
    return item.ref
  }
  await scenario('audio-outputs', async () => {
    const list = await readyMaterial('audio_outputs')
    assert.equal(list.id, serverId)
    assert.ok(list.captured_at > 0)
    assert.equal(list.total, list.items.length)
    for (const item of list.items) {
      assert.ok(item.endpoint_id && item.name)
      assert.ok(Array.isArray(item.default_roles))
      assert.ok(item.default_roles.every(role => ['console', 'multimedia', 'communications'].includes(role)))
      assert.ok(item.volume_percent === null ? item.volume_error :
        Number.isInteger(item.volume_percent) && item.volume_percent >= 0 && item.volume_percent <= 100)
      assert.ok(item.muted === null ? item.volume_error : typeof item.muted === 'boolean')
    }
    const readable = list.items.filter(item => Number.isInteger(item.volume_percent))
    const endpoint = readable.find(item => item.default_roles.includes('console')) ?? readable[0]
    assert.ok(endpoint, '本机验收需要可用播放端点')
    const approvalsBefore = approvals.length
    allow = false
    try {
      const result = await call('device_audio', { ...localDevice, action: 'adjust_volume', endpoint_id: endpoint.endpoint_id, delta_percent: 0 })
      assert.equal(result.status, 'succeeded')
      assert.equal(result.data.fixture_read_only, true, '本机验收只读端点，禁止写入实际音量')
      assert.equal(result.data.endpoint_id, endpoint.endpoint_id)
      assert.equal(result.data.volume_percent, endpoint.volume_percent)
      assert.equal(approvals.length, approvalsBefore, '音量操作不进入执行审批')
    } finally { allow = true }
  })
  await scenario('devices', async () => {
    const applications = await call('device_application', { ...localDevice, action:'find', query:'VoxLock-fixture-missing', limit:1 })
    assert.deepEqual(applications.apps, [], '原生应用发现只查询本轮专用标记，不暴露用户应用')
    const beforeIndex = operations.length
    assert.deepEqual(await call('research_cards', {action:'list'}), {enabled:false, cards:[]})
    assert.deepEqual(await call('agent_checklists', {action:'list'}), {items:[]})
    for (const [name, query, args] of [
      ['recall_observation', 'observation', {task_id:'1',material:'structure',at:'2026-12-13T10:00:00+08:00',start:'',end:'',offset:0,limit:1}],
      ['record_observation_point', 'observation_point', {task_id:'1',operation:'clear',point_key:'',at:'',focus:''}],
      ['read_interaction_originals', 'interaction', {item_id:'',start:'',end:'',start_seq:1,start_offset:0,limit:1}],
    ]) assert.equal((await call(name,args)).query_result.query, query)
    assert.equal(operations.length,beforeIndex,'清单、调研和历史不派发桌面操作')
    const devices = await call('device_materials', { action: 'list' })
    assert.ok(devices.items.some(d => d.id === serverId && d.connected))
    const list = await readyMaterial('windows')
    const selected = list.items.find(w => w.title === 'VoxLock form ' + ready.pid)
    assert.ok(selected)
    const cursor = operations.length
    const screenshot = await dispatch('device_observe', {mode:'visual',original:true,target:selected.ref})
    const pictures = screenshot.content.filter(block => block.type === 'image')
    assert.equal(pictures.length, 1)
    assert.equal(screenshot.value.capture.reference_width, pictures[0].attachment.width)
    assert.equal(screenshot.value.capture.reference_height, pictures[0].attachment.height)
    assert.deepEqual(operations.slice(cursor), ['window.capture'])
    const region = { x: 10, y: 10, width: 40, height: 40, reference_width: 100, reference_height: 100 }
    const start = await call('screen_companion', { focus: '检查窗口状态', wake_voice_when: '完成', wake_root_when: '失败', operation: 'start', target: selected.ref, region })
    assert.equal(start.companion.scope, '指定窗口')
    assert.deepEqual(start.companion.region, region)
    assert.equal((await call('screen_companion', { operation: 'status' })).companion.requested, true)
    assert.equal((await call('screen_companion', { operation: 'stop' })).companion.requested, false)
    assert.equal(list.items.filter(w => w.title.startsWith('VoxLock ')).length, 2)
    const apps = await readyMaterial('apps', {limit:200})
    assert.ok(apps.items.some(a => a.windows.some(w => w.title === 'VoxLock form ' + ready.pid)))
    let offset = 0, found = false, revision
    do {
      const p = await readyMaterial('processes', {offset, limit:200, revision})
      assert.equal(p.status, 'ready')
      revision = p.revision
      found = p.items.some(v => v.pid === ready.pid)
      offset = p.next_offset ?? 0
    } while (!found && offset)
    assert.ok(found, '进程清单缺少夹具进程')
    const displays = await readyMaterial('displays')
    const pointer = await readyMaterial('cursor')
    assert.equal(displays.status, 'ready')
    assert.equal(pointer.status, 'ready')
    const [x, y] = pointer.center_point
    assert.equal(pointer.width, 1280)
    assert.equal(pointer.height, 720)
    assert.ok(pointer.captured_at > 0)
    assert.ok(displays.items.some(d => d.primary && d.monitor_id))
    assert.ok(displays.items.some(({rect}) => x >= rect.x && x < rect.x + rect.width
      && y >= rect.y && y < rect.y + rect.height))
  })
  await scenario('controls', async () => {
    const v = await view('form',true)
    assert.equal(v.value.image.style, '标尺图')
    assert.equal(v.content.filter(block => block.type === 'image').length, 1)
    const field = control(v, 'Fixture note')
    const typed = await call('device_control', {steps:[{target:field,action:'set_text',text:'夹具回读-42'}]})
    assert.equal(typed.verification, 'confirmed')
    await evidence(/text=夹具回读-42/)
    const read = await call('device_observation_read', { kind:'text', target: field })
    assert.equal(read.status, 'succeeded')
    assert.ok(read.data.text.includes('夹具回读-42'))
    const clicked = await call('device_control', {steps:[{target:control(v,'Fixture submit'),action:'click_control'}]})
    assert.equal(clicked.status, 'delivered')
    await evidence(/button=clicked/)
    assert.equal((await call('device_task_query', { ...localDevice, task_id: clicked.task_id })).status, 'delivered')
    await call('device_control', {steps:[{target:control(v,'Fixture check'),action:'toggle'}]})
    await evidence(/flag=checked/)
  })
  await scenario('incremental', async () => {
    const initial = await view('form')
    const full = await dispatch('device_observe', { target:initial.value.window.ref, include_actions:true, mode:'structure' })
    assert.equal(full.value.native_control, true)
    assert.ok(Array.isArray(full.value.window_activity))
    assert.ok(full.value.controls.some(el => el.native_actions.some(action => action.action && action.argument)))
    const delta = await dispatch('device_observe', { target:full.value.window.ref, show_diff:true, include_actions:true })
    assert.equal(delta.value.native_control, true)
    assert.equal(delta.value.diff.total, full.value.controls.length)
    assert.equal(delta.value.diff.changed, delta.value.controls.length)
    assert.equal(delta.value.diff.removed, 0)
    assert.ok(delta.value.diff.changed < delta.value.diff.total)
    assert.ok(!delta.content.some(block => block.type === 'image'))
    const bytes = result => Buffer.byteLength(JSON.stringify(result.value))
    latency.incremental = { full_bytes:bytes(full), diff_bytes:bytes(delta), unchanged:delta.value.diff.total - delta.value.diff.changed }
    assert.ok(bytes(delta) < bytes(full))
    await dispatch('device_observation_read', { kind:'image', target:delta.value.window.ref }, /没有保留可用图片/)
    const joint = await dispatch('device_observe',{target:delta.value.window.ref,mode:'hybrid',show_diff:true})
    const calls = operations.length
    const picture = await dispatch('device_observation_read', { kind:'image', target:joint.value.window.ref })
    assert.ok(picture.content.some(block => block.type === 'image'))
    assert.equal(operations.length,calls,'同帧图像不得重拍')
  })
  await scenario('batch', async () => {
    const v = await view('form')
    const before = (await readFile(join(work,'window-events.txt'),'utf8').catch(()=>'' )).split('button=clicked').length
    binding.authorization.revoke(serverId,'window_control')
    const approved = approvals.length
    const cursor = operations.length
    const result = await call('device_control',{steps:[
      {action:'set_text',target:control(v,'Fixture note'),text:'batch-2718'}, {action:'click_control',target:control(v,'Fixture submit')}]})
    assert.equal(result.status,'delivered',JSON.stringify(result))
    assert.deepEqual(result.steps.map(step=>step.status),['delivered','delivered'])
    assert.equal(result.steps[0].result.textMatches,true)
    const sent = operations.slice(cursor)
    assert.equal(sent.filter(op=>op==='desktop.batch').length,1)
    assert.equal(sent.filter(op=>op==='tree').length,1)
    assert.equal(sent.includes('window.capture'),false)
    assert.equal(approvals.length, approved+1)
    await evidence(/text=batch-2718/)
    await evidence(new RegExp('(?:button=clicked[\\s\\S]*?){'+before+'}'))
  })
  await scenario('batch-targets', async () => {
    const v = await view('form')
    const cursor = operations.length
    const outcome = await call('device_control',{steps:[
      {action:'click_control',target:control(v,'Fixture open')},
      {action:'wait_window',target:v.value.window.ref,title:'Fixture dialog'},
      {action:'find_control',target:'$2',role:'Edit',name:'Fixture entry'},
      {action:'set_text',target:'$3',text:'bound-357'},
      {action:'read_control',target:'$3'},
    ]})
    assert.equal(outcome.status,'delivered',JSON.stringify(outcome).slice(0,1200))
    assert.equal(outcome.steps[4].result.value,'bound-357')
    assert.equal(operations.slice(cursor).filter(op=>op==='desktop.batch').length,1)
    assert.equal(operations.slice(cursor).filter(op=>op==='tree').length,1)
    assert.equal(operations.slice(cursor).includes('window.capture'),false)
    assert.equal(outcome.observation?.window.title,'Fixture dialog',JSON.stringify(outcome).slice(0,1400))
    assert.doesNotMatch(JSON.stringify(outcome),/"(?:origin|elementId|windowId|generation|executablePath)"/)
    await evidence(/dialog=bound-357/)
    const fresh = control({value:outcome.observation},'Fixture accept')
    const rejected = await dispatch('device_control',{steps:[
      {action:'find_control',target:outcome.observation.window.ref,role:'Button',name:'Duplicate'},
      {action:'click_control',target:'$1'}, {action:'click_control',target:fresh}]})
    const refused = rejected.value
    assert.equal(refused.executed,false,JSON.stringify(refused))
    assert.ok(rejected.content.some(part=>part.type==='image'),'异常批次应交付末帧原生图片')
    assert.doesNotMatch(JSON.stringify(refused),/attachmentId|data_base64/)
    assert.match(JSON.stringify(refused),/AMBIGUOUS_CONTROL/)
    assert.ok(refused.observation?.image,JSON.stringify(refused).slice(-500))
    assert.equal(refused.observation.window.title,'Fixture dialog')
    assert.doesNotMatch(await readFile(join(work,'window-events.txt'),'utf8'),/dialog=accepted/)
    const next = await call('device_control',{steps:[{action:'click_control',target:fresh}]})
    await evidence(/dialog=accepted/)
    assert.ok(next.task_id)
  })
  await scenario('batch-read', async () => {
    const v = await view('form')
    const target = control(v, 'Fixture note')
    const text = '甲'.repeat(2047) + '🌙乙'
    const cursor = operations.length
    const receipt = await call('device_control',{steps:[
      {action:'wait_control',target,condition:'enabled'}, {action:'set_text',target,text}, {action:'read_control',target}]})
    assert.equal(receipt.verification,'confirmed',JSON.stringify(receipt).slice(0,600))
    assert.deepEqual(receipt.steps.map(step=>step.status),['observed','delivered','observed'])
    const read = receipt.steps[2].result
    assert.equal(read.truncated,true)
    assert.equal(read.value,'甲'.repeat(2047))
    assert.equal(operations.slice(cursor).filter(op=>op==='desktop.batch').length,1)
    const query = await call('device_task_query',{...localDevice,task_id:receipt.task_id})
    assert.deepEqual(query,receipt)
    const verified = await call('device_control',{steps:[
      {action:'set_text',target,text:'verify-51'},{action:'wait_value',target,value:'verify-51'}]})
    assert.equal(verified.steps[1].result.value,'verify-51')
  })
  await scenario('table', async () => {
    const v = await view('form')
    const result = await call('device_observation_read', { kind:'table', target: control(v, 'Fixture table') })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.data.rowCount, 2)
    assert.equal(result.data.columnCount, 2)
    assert.ok(JSON.stringify(result.data.cells).includes('Harbor'), JSON.stringify(result.data).slice(0,550))
  })
  await scenario('structure', async () => {
    const v = await view('form')
    const field = control(v, 'Fixture note')
    const subscribe = (task_id, scope) => call('screen_companion',{
      operation:'start',task_id,target:v.value.window.ref,focus:'观察夹具文字变化',
      wake_voice_when:'无需',wake_root_when:'无需',capture_images:false,capture_audio:false,
      capture_structure:true,...scope})
    const read = async (task_id,refresh=false) => (await rpc({fixture:'watch',task_id,refresh})).result
    const scoped = await call('device_observe',{target:v.value.window.ref,mode:'structure',
      inspect:[{target:field,property:'enabled'},{target:field}]})
    assert.deepEqual(scoped.items[0].controls,[{enabled:true}])
    assert.equal(scoped.items[1].controls[0].name,'Fixture note')
    assert.ok(!JSON.stringify(scoped).includes('elementId'))
    await subscribe('1',{structure_target:field,structure_property:'value'})
    try {
      const first = await read('1')
      assert.equal(first.capabilities.scope,'property')
      assert.deepEqual(Object.keys(first.controls[0]),['value'])
      await subscribe('2',{})
      const second = await read('2')
      assert.equal(second.capabilities.scope,'window')
      assert.equal(second.capabilities.reused,true)
      assert.ok(second.controls.length>1)
      await view('form')
      const check = await read('1',true)
      assert.equal(check.sequence,first.sequence)
      const write = await call('device_control',{steps:[{action:'set_text',target:field,text:'结构订阅检查-318'}]})
      assert.equal(write.verification,'confirmed')
      const until = Date.now()+8000
      let next
      do {
        await delay(250)
        next = await read('1',true)
      } while(next.sequence === first.sequence && Date.now()<until)
      assert.deepEqual(next.controls,[{value:'结构订阅检查-318'}])
      assert.equal(next.sequence,first.sequence+1)
      await call('screen_companion',{operation:'stop',task_id:'1'})
      assert.ok((await read('2',true)).controls.length>1)
      await call('screen_companion',{operation:'stop',task_id:'2'})
    } finally {
      for (const task_id of ['1','2']) await call('screen_companion',{operation:'stop',task_id}).catch(()=>{})
    }
  })
  await scenario('occluded-capture', async () => {
    const list = await readyMaterial('windows')
    const win = list.items.find(w => w.title === 'VoxLock canvas ' + ready.pid)
    assert.ok(win)
    const request = join(work, 'cover-request')
    await writeFile(request, 'cover')
    try {
      const until = performance.now() + 4000
      while (!await readFile(join(work, 'cover-ready'), 'utf8').catch(() => '')) {
        assert.ok(performance.now() < until, '遮挡窗口未就绪')
        await delay(50)
      }
      const result = await dispatch('device_observe', {mode:'visual',original:true,target:win.ref})
      const images = result.content.filter(b => b.type === 'image')
      assert.equal(images.length, 1)
      const image = images[0].attachment
      await writeFile(join(work, 'marked.png'), (await ctx.attachments.readImage(image)).data)
      const point = (await rpc({fixture:'point', width:image.width, height:image.height})).result
      assert.ok(point.x >= 72 && point.x < 154 && point.y >= 42 && point.y < 96)
    } finally { await unlink(request) }
  })
  await scenario('capture-exit', async () => {
    assert.equal((await rpc({fixture:'capture-exit'})).result.exited,true)
  })
  await scenario('canvas', async () => {
    const v = await view('canvas')
    const crop = await dispatch('device_observe',{target:v.value.window.ref,mode:'visual',
      region:{x:0,y:0,width:1,height:1,reference_width:2,reference_height:2}})
    assert.equal(crop.value.capture.capture_scope,'region')
    assert.ok(crop.value.capture.reference_width < v.value.image.width)
    assert.ok(crop.content.some(part=>part.type==='image'))
    const visual = v.content.find(b => b.type === 'image')
    assert.equal(v.value.structure_quality.readable,false)
    assert.ok(visual, '纯绘制窗口只返回结构外壳，未显示标尺图：' + JSON.stringify(v.value).slice(0,750))
  })
  await scenario('visual-actions', async () => {
    await rpc({ fixture: 'structure', empty: true })
    try {
      const v = await view('canvas')
      assert.equal(v.value.image.style, '标尺图')
      const marked = v.content.find(b => b.type === 'image').attachment
      await writeFile(join(work, 'marked.png'), (await ctx.attachments.readImage(marked)).data)
      const cursor = operations.length, target = v.value.window.ref
      const original = (await dispatch('device_observation_read', { kind:'image', target, original: true })).content.find(b => b.type === 'image')
      assert.ok(original && original.attachment.attachmentId !== marked.attachmentId)
      assert.equal(operations.length, cursor, '同帧原图不应重新捕获')
      const point = (await rpc({ fixture:'point', width:v.value.image.width, height:v.value.image.height })).result
      const before = operations.length
      await dispatch('device_control', { steps:[{target,action:'click_point',point:{x:-1,y:0}}] }, /范围/)
      assert.equal(operations.length, before)
      const clicked = await call('device_control', {steps:[{target,action:'click_point',point:point}]})
      assert.equal(clicked.status, 'delivered')
      assert.ok(clicked.observation?.image,JSON.stringify(clicked).slice(-650))
      await evidence(/canvas=\d+,\d+,True/)
      await call('device_control',{steps:[{target,action:'drag',from:point,to:{x:point.x+22,y:point.y+12}}]})
      await evidence(new RegExp('release=' + (point.x+22) + ',' + (point.y+12)))
      await call('device_control',{steps:[{target,action:'press_key',key:'F8'}]})
      await evidence(/key=F8/)
      await call('device_control',{steps:[{target,action:'scroll',direction:'down'}]})
      await evidence(/wheel=-\d+/)
      await call('device_control', {steps:[{target,action:'move_window',x:500,y:125}]})
      await dispatch('device_control', {steps:[{target,action:'click_point',point:{ x:point.x+1, y:point.y }}]}, /失效|变化/)
    } finally { await rpc({ fixture:'structure', empty:false }) }
  })
  await scenario('batch-latency', async () => {
    // 性能对照独占一组审批作业，避免此前已结算的功能样本占满本组额度。
    approvalJobs.jobs.cancel()
    const samples = []
    const warm = await view('form')
    await call('device_control',{steps:[{action:'set_text',target:control(warm,'Fixture note'),text:'warm'}]})
    const approved = approvals.length
    for (const count of [3,4,5]) {
      for (const grouped of count===4?[true,false]:[false,true]) {
        const field = control(await view('form'),'Fixture note')
        const steps = Array.from({length:count},(_,i)=>({action:'set_text',target:field,text:'sample-'+count+'-'+i}))
        const cursor=operations.length, start=performance.now()
        const calls=grouped?[steps]:steps.map(item=>[item])
        for (const order of calls) {
          const receipt=await call('device_control',{steps:order})
          assert.equal(receipt.verification,'confirmed',JSON.stringify(receipt).slice(0,350))
          assert.equal(receipt.steps.length,order.length)
        }
        const ms=Math.round(performance.now()-start), sent=operations.slice(cursor)
        const batches=sent.filter(op=>op==='desktop.batch').length
        assert.equal(batches,calls.length)
        assert.equal(sent.filter(op=>op==='tree').length,calls.length)
        const value = await call('device_observation_read',{kind:'text',target:field})
        assert.ok(value.data.text.includes(steps.at(-1).text))
        samples.push({count,grouped,batches,ms,roundtrips:sent.length,operations:sent})
      }
    }
    assert.equal(approvals.length,approved)
    latency.control=samples
    approvalJobs.jobs.cancel()
  })
  await scenario('latency', async () => {
    const samples = { overview: [], controls: [], visual: [] }
    for (let i=0; i<7; i++) {
      let start = performance.now()
      const overview = await call('device_observe', localDevice)
      samples.overview.push(performance.now()-start)
      for (const [kind, label] of [['form','controls'],['canvas','visual']]) {
        const win = overview.windows.find(w => w.title === 'VoxLock ' + kind + ' ' + ready.pid)
        assert.ok(win)
        start = performance.now()
        const result = await dispatch('device_observe',{ target:win.ref })
        samples[label].push(performance.now()-start)
        if (kind === 'form') assert.ok(control(result, 'Fixture note'))
        else assert.ok(result.content.some(b => b.type === 'image'))
      }
    }
    for (const [label, values] of Object.entries(samples)) {
      values.sort((a,b)=>a-b)
      latency[label] = { n:values.length, median_ms:Math.round(values[3]), max_ms:Math.round(values.at(-1)) }
    }
  })
  await scenario('terminal-files', async () => {
    const before = operations.length
    await dispatch('device_terminal', { ...localDevice, action:'create' }, /unknown tool/u)
    assert.equal(operations.length, before, '退役入口不得到达设备')
    terminalRejected = true
    const input = join(files,'sample.txt'), out = join(files,'copy.bin')
    await writeFile(input,'你好 local fixture')
    assert.ok((await call('device_file',{...localDevice,action:'list',path:files})).entries.some(f=>f.name==='sample.txt'))
    const sample = await dispatch('device_file',{...localDevice,action:'read',path:input})
    assert.ok(sample.content.some(block => block.type === 'file'))
    const chunks = []
    for await (const bytes of ctx.attachments.readFileStream(sample.value.attachment)) chunks.push(bytes)
    assert.equal(Buffer.concat(chunks).toString('utf8'), '你好 local fixture')
    const bytes = Buffer.from([0,1,2,255])
    const attachment = await ctx.attachments.saveFile({ name:'copy.bin',data:bytes })
    const written = await call('device_file',{...localDevice,action:'write',path:out,attachment})
    assert.equal(written.status,'succeeded')
    assert.deepEqual(await readFile(out),bytes)
  })
  await scenario('file-receipt', async () => {
    const bytes = Buffer.alloc(256 * 1024)
    for(let i=0;i<bytes.length;i++) bytes[i] = i % 251
    const source = join(files,'larger.bin'), out = join(files,'larger-copy.bin')
    await writeFile(source, bytes)
    const received = await dispatch('device_file',{...localDevice,action:'read',path:source,max_bytes:bytes.length})
    assert.ok(received.content.some(b=>b.type==='file'))
    dropFinishedWrite = true
    const write = await call('device_file',{...localDevice,action:'write',path:out,attachment:received.value.attachment})
    assert.equal(write.status, 'unknown')
    assert.deepEqual(await readFile(out), bytes)
    const status = await call('device_task_query',{...localDevice,task_id:write.task_id})
    assert.equal(status.status, 'succeeded', '写入完成后按成功回执中的原任务编号查询')
  })
  await scenario('clipboard', async () => {
    const text = env.VOXLOCK_FIXTURE_CLIPBOARD
    const read = () => readyMaterial('clipboard')
    const empty = await read()
    assert.equal(empty.status, 'ready')
    assert.equal(empty.items.length, 0)
    assert.equal((await call('device_clipboard', { ...localDevice, action:'set', text })).status, 'succeeded')
    const request = join(work, 'hold-clipboard')
    const held = join(work, 'clipboard-held')
    async function waitForHolder(expected) {
      const deadline = performance.now() + 4000
      while (await readFile(held, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e }) !== expected) {
        assert.ok(performance.now() < deadline, '未观察到预期的剪贴板占用状态')
        await delay(25)
      }
    }
    await writeFile(request, 'hold')
    try {
      await waitForHolder('held')
      let busy = await read()
      const deadline = performance.now() + 8000
      while (busy.refresh_pending && !busy.refresh_error && performance.now() < deadline) {
        await delay(60)
        busy = await read()
      }
      assert.equal(busy.status, 'ready', '即时刷新失败时沿用已保存的有效版本')
      assert.ok(busy.refresh_error)
    } finally { await unlink(request) }
    await waitForHolder('')
    const result = await read()
    assert.equal(result.status, 'ready')
    assert.equal(result.items.at(-1).text, text)
  })
  await scenario('pending-approval', async () => {
    const v = await view('form')
    binding.authorization.revoke(serverId,'window_control')
    holdApproval = true
    let approvalId
    const args = {steps:[{target:control(v,'Fixture note'),action:'set_text',text:'待批后执行-73'}]}
    try {
      const pending = await dispatch('device_control', args, undefined, { waitForApproval: false })
      approvalId = pending.value.approval_id
      assert.equal(pending.isError, false)
      assert.equal(pending.value.status, 'waiting_approval')
      const start = operations.length
      const observation = await call('screen_companion', { capture_structure:true,capture_images:false,capture_audio:false,focus: '检查窗口状态', wake_voice_when: '完成', wake_root_when: '失败', operation: 'start', target: v.value.window.ref })
      assert.equal(observation.companion.requested, true)
      assert.equal((await readyMaterial('windows')).status, 'ready')
      assert.ok((await rpc({fixture:'watch',task_id:'1'})).result.controls.length>1)
      await view('form')
      assert.equal(operations.slice(start).includes('desktop.batch'), false)
      const request = binding.pendingApprovals.get(approvalId)
      assert.ok(request)
      assert.equal(request.settle('allowed-once'), true)
      assert.equal(request.settle('allowed-once'), false)
      const completed = await approvalJobs.finish(pending.value, { agent, signal: AbortSignal.timeout(55000) })
      assert.equal(completed.verification, 'confirmed')
      await evidence(/text=待批后执行-73/)
      assert.equal(operations.slice(start).filter(op => op === 'desktop.batch').length, 1)
    } finally {
      holdApproval = false
      binding.pendingApprovals?.get(approvalId)?.settle('cancelled')
      await call('screen_companion', { operation: 'stop' })
    }
  })
  await scenario('notify-process', async () => {
    const count = approvals.length
    allow = false
    try {
      const notice = await call('device_notify', { ...localDevice, title: 'Desktop merge fixture', message: 'Controlled notification acceptance' })
      assert.equal(notice.status, 'succeeded')
      assert.equal(approvals.length, count, '普通通知不进入执行审批')
    } finally { allow = true }
    const killed = await call('device_process', { ...localDevice, action: 'kill', pid: ready.kill_pid, force: true })
    assert.equal(killed.status, 'succeeded')
    assert.deepEqual(approvals.slice(count), ['device_process'])
    assert.ok(killed.data.killedPids.includes(ready.kill_pid))
  })
  await scenario('denied-approval', async () => {
    const v = await view('form'), start = operations.length, approvalsBefore = approvals.length
    binding.authorization.revoke(serverId)
    allow = false
    try {
      await dispatch('device_control',{steps:[{target:control(v,'Fixture submit'),action:'click_control'}]}, /授权|批准/)
      await dispatch('device_clipboard',{...localDevice,action:'set',text:'fixture'}, /授权|批准/)
      await dispatch('device_process',{...localDevice,action:'kill',pid:ready.pid}, /授权|批准/)
      assert.deepEqual(approvals.slice(approvalsBefore), ['device_control', 'device_clipboard', 'device_process'])
      assert.deepEqual(operations.slice(start),[])
    } finally { allow = true }
  })
  if (complete) {
    assert.equal(desktopTools.size, 17, '11 项桌面工具、3 项资料工具、3 项观察与原文工具')
    assert.deepEqual(currentTools, desktopTools, '实际调用须覆盖全部已注册桌面入口')
  }
} catch (e) { cases.push({ name:'夹具启动或调度', passed:false, error:e.stack }); process.exitCode = 1 }
finally {
  child.stdin.end()
  const [exitCode, signal] = await exited
  if (exitCode !== 0) {
    cases.push({ name:'测试窗口及原生执行器回收', passed:false, error:'测试桥接退出 ' + (signal ?? exitCode) })
    process.exitCode = 1
  }
  await ctx.fiber.dispose()
  const executed = new Set(cases.filter(row => row.id).map(row => row.id))
  if ([...selected].some(id => !executed.has(id))) process.exitCode = 1
  const report = { 说明:'本机测试专用窗体，真实插件调度、接口、台账、原生截图及设备执行器；审批响应和控件树失败可控注入，清单及历史使用合成索引。耗时单位为毫秒。',
    模式: complete ? '完整功能' : '定向场景', 选择场景: [...selected], 已执行场景: [...executed], 未执行场景: [...selected].filter(id => !executed.has(id)),
    性能采样: selected.has('latency') || selected.has('batch-latency'), 准备耗时: preparation,
    字段说明: {id:'场景编号', name:'场景名称', passed:'是否通过', error:'失败原因', tool:'插件工具', ms:'耗时（毫秒）',
      native_build_ms:'原生夹具增量构建毫秒', source_modules_ms:'源码模块加载毫秒', fixture_start_ms:'隔离夹具启动毫秒',
      native:'本次调度的原生操作', failed:'工具是否返回错误，预期拒绝在所属场景单独断言', overview:'设备窗口概况',
      waiting_approval:'此调用耗时止于待批响应；获批后恢复执行由所属场景断言',
      incremental:'原生增量观察', full_bytes:'完整结构字节数（不含图像）', diff_bytes:'变化结构字节数（不含图像）', unchanged:'未变化控件数',
      control:'批次对照', count:'步骤数', grouped:'是否合批', batches:'批次数', roundtrips:'设备往返数', operations:'操作序列',
      controls:'结构化窗体观察', visual:'纯绘制画布观察及标尺图', n:'采样次数', median_ms:'中位耗时（毫秒）', max_ms:'最大耗时（毫秒）'},
    结果: cases, 覆盖工具数: currentTools.size, 覆盖工具: [...currentTools].sort(),
    退役入口拒绝验证: terminalRejected,
    热运行耗时: latency, 调用: measurements, 审批: approvals, 工作目录: work }
  await writeFile(join(reportDir,'report.json'), JSON.stringify(report,null,2))
  console.log('本机测试报告 ' + join(reportDir,'report.json'))
}
