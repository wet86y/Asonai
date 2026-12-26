import { executeTool } from './execute-tool.mjs'
import { managedRootProbe, settleTerminalDeliveries } from './managed-root.mjs'
import { researchCompactionProbe } from './research-compaction.mjs'
/** Real profile composition（真实配置组合）：只替代模型输出，其余使用锁定宿主与完整预设。 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, writeFile, rm, symlink, readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
process.on('uncaughtExceptionMonitor', error => console.error(error.stack ?? String(error)))

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')
const promptExcerptRoles=new Set()
async function observationPromptExcerpt(role,options) {
  if (process.env.ASONAI_OBSERVATION_PROMPT_EXCERPT!=='1' || promptExcerptRoles.has(role)
    || (role==='根' ? process.env.TEST_COMPATIBILITY!=='1' : !process.env.TEST_SCREEN_WORKER)) return
  promptExcerptRoles.add(role)
  const root=join(repo,'.local/reports')
  await mkdir(root,{recursive:true})
  const prompts=options.messages.filter(row=>row.role==='system' || row.role==='user' && row.source?.kind==='plugin:asonai-shadow-bridge')
    .flatMap(row=>row.content.filter(block=>block.type==='text').flatMap(block=>block.text.split('\n')))
    .filter(line=>/观察|字幕|区域|画面|采集|专注色|scene_changes|element_changes/u.test(line))
  const names=role==='根' ? ['agent_create','agent_guide','agent_query','recall_observation']
    : ['observation_capture','recall_observation','structured_output','show_floating_display']
  const tools=options.tools.filter(tool=>names.includes(tool.name)).map(({name,description,parameters})=>({name,description,parameters}))
  await writeFile(join(root,`观察检测命名-${role}提示摘录.json`),JSON.stringify({来源:'隔离真实宿主模拟模型请求，仅观察相关内容',测试包:process.env.ASONAI_DSH_TEST_BUNDLE,
    模型供应商:options.provider,模型:options.model,prompts,tools},null,2))
}
const source = fileURLToPath(new URL('../../../../../.local/build/dsh/alpha1/source/', import.meta.url))
const runtime = process.env.ASONAI_DSH_TEST_RUNTIME ? await realpath(process.env.ASONAI_DSH_TEST_RUNTIME) : undefined
if (runtime !== undefined) {
  const rel = relative(resolve(repo, '.local/tmp'), runtime)
  const production = await realpath(join(repo, '.local/runtimes/dsh')).catch(() => undefined)
  const candidate = resolve(repo, '.local/build/dsh/alpha1/host')
  if (runtime !== candidate && runtime !== production && (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw Error('宿主联调仅复用本仓库生产宿主或既有隔离验收候选，数据目录始终隔离')
  }
  const installed = JSON.parse(await readFile(join(runtime, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8'))
  const lock = JSON.parse(await readFile(join(repo, 'config/dsh/runtime.lock.json'), 'utf8'))
  assert.equal(installed.version, lock.version)
  await import('../../../../../config/dsh/managed-host.mjs')
}
const modules = runtime ? join(runtime, 'node_modules') : join(source, 'python/sdk-runtime/node_modules')
const cli = runtime ? join(modules, '@deepseek-ai/dsh') : join(source, 'apps/cli')
const testRoot = join(repo, '.local/tmp')
await mkdir(testRoot, { recursive: true })
const temporary = await mkdtemp(join(testRoot, 'voice-dsh-loader-'))
const profile = join(temporary, 'home/profiles/test')
const token = randomUUID()
const received = []

// 只检查实际发送给模型的提示，防止规则停留在源码常量中。
function assertStatusGuidance(text) {
  assert.match(text, /已有成功回执.*同批.*进行中.*不计入已完成数量/u)
  assert.match(text, /独立操作可并行.*等回执后再调用.*禁止猜测/u)
  assert.match(text, /"unchanged":true.*不要改写原清单/u)
}
let managedProbe
const researchEnabled = process.env.TEST_PRESEARCH === '1'
const researchCompaction = researchCompactionProbe()
let hostedCalls = 0, monitorCalls = 0
let fileUploads = 0, documentCalls = 0, combinedRejected = 0, blockHosted = false
let missingHostedCitation = false
let missingSummary = false
let receivedGuidance = false
let pausedResearchSteps = 0, statusResearchSteps = 0, finalizationCalls = 0, timedStreamsCancelled = 0
let rejectHosted = false
let workerMerge = undefined
const heldHosted = new Map()
const callback = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, `Bearer ${token}`)
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const entry = {path:req.url,body,started:performance.now(),bytes:0}
  received.push(entry)
  if (process.env.ASONAI_EXECUTION_ACCEPTANCE && /\/device\.(execution|file)(?:\.|$)/u.test(req.url)) {
    const state = JSON.parse(await readFile(process.env.ASONAI_EXECUTION_ACCEPTANCE, 'utf8'))
    const response = await fetch(state.control_origin + req.url, {method: 'POST', headers: {
      authorization: `Bearer ${state.token}`, 'content-type': 'application/json'}, body: JSON.stringify(body)})
    res.writeHead(response.status, Object.fromEntries(response.headers))
    const trace = [],decoder=new TextDecoder();let pending='';entry.events=[]
    for await (const chunk of response.body) {
      res.write(chunk);entry.bytes+=chunk.byteLength
      if(req.url.endsWith('/device.execution')) {
        trace.push(Buffer.from(chunk));pending+=decoder.decode(chunk,{stream:true});let end
        while((end=pending.indexOf('\n'))>=0) {const row=JSON.parse(pending.slice(0,end));pending=pending.slice(end+1);if(row.event)entry.events.push(row.event)}
      }
    }
    if(trace.length) {
      const records=Buffer.concat(trace).toString('utf8').trim().split('\n').map(line=>JSON.parse(line))
      entry.response=records.at(-1);entry.events=records.flatMap(row=>row.event?[row.event]:[])
    }
    entry.ms=performance.now()-entry.started
    res.end(); return
  }
  if (body.dsh_session_id === managedProbe?.id) managedProbe.receipt(body)
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ result: 'accepted', message_id: 'test-receipt' }))
})
let booted
try {
  await new Promise(resolveListen => callback.listen(0, '127.0.0.1', resolveListen))
  process.env.DSH_HOME = join(temporary, 'home')
  process.env.ASONAI_DATA_DIR = temporary
  process.env.ASONAI_DSH_BRIDGE_TOKEN = token
  process.env.ASONAI_DSH_CALLBACK_ORIGIN = `http://127.0.0.1:${callback.address().port}`
  process.env.ASONAI_DSH_TASKS_ACTIVE = '1'
  process.env.ASONAI_DSH_TASKS_PATH = join(temporary, 'tasks.json')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  process.env.DEEPSEEK_API_KEY = 'isolated-offline-research-key'
  if (runtime) process.env.ASONAI_DSH_OBSERVATION_ROOT = join(temporary, 'home/storages/voice-screen-observation')
  await mkdir(join(temporary, '.git'))
  await writeFile(join(temporary, 'AGENTS.md'), 'ANCESTOR_DEVELOPMENT_RULES_MUST_NOT_ENTER_VOICE')
  await mkdir(join(temporary, 'workspace'))
  await writeFile(join(temporary, 'workspace/AGENTS.md'), 'CURRENT_WORKSPACE_RULES_STILL_APPLY')
  process.chdir(temporary)
  await mkdir(join(profile, 'node_modules/@asonai'), { recursive: true })
  await symlink(join(modules, '@deepseek-ai'), join(profile, 'node_modules/@deepseek-ai'), process.platform === 'win32' ? 'junction' : 'dir')
  const built = process.env.ASONAI_DSH_TEST_BUNDLE ?? join(repo, '.local/build/dsh/bundles/asonai-test')
  const installed = join(profile, 'bundles/asonai')
  await cp(built, installed, { recursive: true, filter: path => path !== join(built, 'node_modules') })
  await symlink(installed, join(profile, 'node_modules/@asonai/dsh-plugin'), process.platform === 'win32' ? 'junction' : 'dir')
  const dependencyRequire = createRequire(join(modules, '@deepseek-ai/dsh-subagent/package.json'))
  await symlink(dirname(dependencyRequire.resolve('zod/package.json')), join(profile, 'node_modules/zod'), process.platform === 'win32' ? 'junction' : 'dir')
  if (researchEnabled) {
    const { VoiceAgentTasks } = await import(pathToFileURL(join(installed, 'lib/subagents/tasks.js')).href)
    const { INPUT_MARKER, SEARCH_LIMIT_MS } = await import(pathToFileURL(join(installed, 'lib/presearch/adapter.js')).href)
    const realRun = VoiceAgentTasks.prototype.run
    VoiceAgentTasks.prototype.run = function (agent, id, input, message, ...rest) {
      if (input.kind === 'detailed') {
        assert.equal(input.search_deadline_ms, undefined, '详细调研不设联网截止')
        assert.notEqual(input.phase, 'finalize', '详细调研不强制断网收尾')
      }
      if (input.query?.includes('超时收尾测试') && input.phase !== 'finalize') {
        assert.equal(SEARCH_LIMIT_MS, 300_000)
        assert.ok(input.search_deadline_ms - Date.now() > 290_000 && input.search_deadline_ms - Date.now() <= 300_000,
          '正式插件传入五分钟绝对截止；夹具只在任务准入前加速同一路径')
        // 包验收还包含会话落盘和首条证据入流。预留一秒，确保测到的是收流中超时而非准入前超时。
        input = { ...input, search_deadline_ms: Date.now() + 1000 }
        message = { ...message, content: [{ type: 'text', text: INPUT_MARKER + JSON.stringify(input) }] }
      }
      return realRun.call(this, agent, id, input, message, ...rest)
    }
  }

  const computerProbe = runtime && process.platform === 'win32' && process.env.TEST_COMPATIBILITY === '1'
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'test-profile', private: true, dependencies: { '@asonai/dsh-plugin': 'link:./bundles/asonai' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@asonai/dsh-plugin'], patchReload: 'live' } },
  }))
  const profilePatchPath = join(profile, 'cordis.patch.yml')
  let profilePatch = [
    '- id: agent-default-model', '  config:', '    provider: mock', '    model: local-test',
    '- id: asonai-shadow-bridge', '  config:', '    provider: retired-voice-provider', '    model: retired-model', '    reasoningEffort: max',
    '- id: agent-preset-registry', '  config:', '    default: shadow-agent',
    '- id: asonai-presearch', '  config:', `    enabled: ${researchEnabled}`,
    '- id: session-log-deepseek', '  disabled: true',
    '- id: session-title-llm', '  disabled: true',
    '- id: web-runtime', '  config:', '    openBrowser: false', '    printUrl: false', '    surfaceContext: true', '',
  ].join('\n')
  if (runtime) profilePatch = profilePatch.replace('default: shadow-agent','default: standard') +
    '- id: tools\n  disabled: false\n- id: subagent\n  disabled: false\n  config:\n    maxDepth: 2\n    maxActiveSubagents: 7\n' +
    '- id: session-log-deepseek\n  disabled: false\n'
  // 只验证官方提供者的注册。指向不存在的夹具路径，禁止调用实际桌面助手。
  if (computerProbe) profilePatch += '- id: cua-windows\n  config:\n    agentPreset: false\n    offerSkill: true\n    helperPath: ' +
    JSON.stringify(join(temporary,'unused-test-helper.exe')) + '\n'
  if (computerProbe) {
    const nested = join(profile, 'nested.yml')
    const logFile = pathToFileURL(join(modules,'@deepseek-ai/dsh-session-log-deepseek/lib/index.js')).href
    await writeFile(nested, `- id: nested-log\n  name: '${logFile}'\n- id: nested-tools\n  name: '@asonai/dsh-plugin/tools'\n`)
    profilePatch += "- insert:\n    - id: nested-probe\n      name: '@deepseek-ai/cordis-plugin-include'\n      config:\n        path: " +
      JSON.stringify(pathToFileURL(nested).href) + '\n'
  }
  await writeFile(profilePatchPath, profilePatch)
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (researchEnabled && url.hostname === 'api.deepseek.com') {
      if (url.pathname === '/files') {
        fileUploads++
        assert.equal(init.body.get('purpose'), 'rich_layout_recognition')
        return Promise.resolve(new Response(JSON.stringify({ id: 'owned-doc-test', created_at: Math.floor(Date.now() / 1000) })))
      }
      const body = JSON.parse(init.body)
      if (body.messages.some(message => message.role === 'user' && message.content.some(block =>
        block.type === 'text' && block.text.includes('先验证定义，再核查边界')))) receivedGuidance = true
      if (JSON.stringify(body.system).includes('压缩这段已闭合的研究历史')) return researchCompaction.cardSummary(body)
      hostedCalls++
      if (rejectHosted) return Promise.resolve(new Response('isolated failure', { status: 503 }))
      assert.doesNotMatch(body.system, /user_clarification|【待答询问】|MANAGED VOICE SHADOW INSTRUCTIONS/u)
      assert.ok(!body.tools?.some(tool => tool.name === 'user_clarification'))
      assert.ok(body.system.startsWith('完成这一项研究'), '研究工作代理只采用完整专用提示，不继承普通编程代理说明')
      assert.match(body.system, /当前实际协调世界时为\d{4}-\d{2}-\d{2}T/u, '专用提示必须携带实际日期，避免以知识截止日期设定查询范围')
      assert.equal(body.max_tokens, 393216, '两类调研均对齐官方最大输出')
      const finalizing = body.system.includes('联网时间上限已到。')
      if (finalizing) {
        finalizationCalls++
        assert.ok(body.tools.every(tool => !tool.type && !['web_search', 'web_fetch', 'subagent', 'subagent_fork'].includes(tool.name)), '收尾保留已有证据、待办和提交工具，关闭新取证')
        assert.equal(body.thinking.type, 'enabled')
        assert.equal(body.output_config.effort, 'low')
        assert.match(JSON.stringify(body.messages), /已取得的搜索摘要/u)
        if (JSON.stringify(body.messages).includes('收尾失败超时收尾测试')) return Promise.resolve(new Response('upstream unavailable', { status: 503 }))
      }
      const webTools = body.tools?.filter(tool => tool.type)
      if (!webTools?.length && !finalizing) {
        assert.match(body.system, /只提取文档.*structured_output/u)
        assert.doesNotMatch(body.system, /使用官方托管搜索|最终直接输出|publish=true/u)
      }
      if (finalizing) assert.doesNotMatch(body.system, /使用官方托管搜索|publish=true/u)
      if (webTools?.length && body.tools.some(tool => tool.name === 'task_status')) {
        assert.equal(body.system.split('publish=true').length - 1, 1)
        assert.match(body.system, /根代理判断/u)
        assert.equal(body.system.includes('send_message'),body.tools.some(tool => tool.name === 'send_message'))
      }
      if (webTools?.length) assert.deepEqual(webTools.map(tool => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
      if (body.thinking.type === 'disabled') {
        assert.equal(body.tools.length, 2)
        assert.equal(webTools.length, 2)
        assert.equal(body.output_config, undefined)
        assert.match(body.system, /直接输出最终答案/u)
        assert.doesNotMatch(body.system, /structured_output|research_cards/u)
      } else if (body.tools) {
        const localTools = body.tools.filter(tool => !tool.type)
        const names = localTools.map(tool => tool.name).sort()
        assert.ok(names.includes('research_cards') && names.includes('structured_output'), '研究保留卡片与结构化提交能力')
        assert.ok(!names.some(name => ['write', 'edit', 'pwsh', 'bash', 'run_code'].includes(name)), '研究不获得程序执行或文件写入入口')
        assert.equal(body.thinking.type, 'enabled')
        assert.equal(body.output_config.effort, 'low', '搜索代理请求固定低强度')
        if (localTools.length) assert.deepEqual(localTools.find(tool => tool.name === 'research_cards').input_schema.properties.action.enum, ['list', 'read', 'update', 'merge', 'archive'])
      }
      const documents = body.messages.some(message => message.content.some(block => block.type === 'document'))
      if (documents && webTools?.length) {
        combinedRejected++
        return Promise.resolve(new Response('documents and web search tools not supported together', { status: 400 }))
      }
      if (!webTools?.length && !finalizing) { documentCalls++; assert.ok(documents) }
      const currentDirection = body.messages.flatMap(message => message.role === 'user' ? message.content : [])
        .findLast(block => block.type === 'text' && /^(本轮方向|优先问题)：/u.test(block.text))?.text.split('\n')[0] ?? ''
      if (webTools?.length && currentDirection.includes('超时收尾测试')) {
        const prefix = [
          { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'timed-search', name: 'deepseek_web_search', input: {} } },
          { type: 'content_block_stop', index: 0 },
          { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'timed-search', content: [
            { type: 'web_search_result', url: 'https://example.com', title: '已收到的测试来源', snippet: '已取得的搜索摘要' }] } },
          { type: 'content_block_stop', index: 1 },
          { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '未完成草稿，不能直接发布' } },
        ]
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            const available = JSON.stringify(body.messages).includes('无资料超时收尾测试') ? prefix.slice(0, 1) : prefix
            controller.enqueue(new TextEncoder().encode(available.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')))
          },
          cancel() { timedStreamsCancelled++ },
        }), { headers: { 'content-type': 'text/event-stream' } }))
      }
      const pauseProbe = currentDirection.includes('详细维护暂停测试')
      if (pauseProbe || currentDirection.includes('详细无时限测试')) {
        assert.ok(body.tools.some(tool => tool.name === 'task_status'))
        assert.ok(!body.tools.some(tool => tool.name === 'todo_write'))
        const step = pauseProbe ? ++pausedResearchSteps : ++statusResearchSteps
        assertStatusGuidance(body.system)
        if (step === 5) {
          const reminder = body.messages.flatMap(m => m.content).find(b => b.text?.startsWith('【任务状态维护】'))
          assert.ok(reminder, '详细调研第五次推理须收到维护要求')
          assert.match(reminder.text,/第五次推理.*须在本次更新/u)
          assert.ok(reminder.text.length < 90)
        }
        if (step === 6) {
          const history = JSON.stringify(body.messages)
          assert.doesNotMatch(history, /TASK_STATUS_REQUIRED/u, '第五步漏报仍须执行本地工具')
          assert.match(history, /托管检索已完成/u, '补交时保留已完成的托管搜索')
        }
        if (step <= (pauseProbe ? 7 : 6)) {
          const blocks = step === 5 ? [
            { type:'server_tool_use', id:'host-search', name:'deepseek_web_search', input:{query:'测试'} },
            { type:'web_search_tool_result', tool_use_id:'host-search', content:[
              {type:'web_search_result', title:'托管检索已完成', url:'https://example.com/status'}] },
          ] : []
          let input = {action:'list'}
          if (!pauseProbe && step === 1) {
            const query = body.messages.flatMap(m => m.content).findLast(b => b.text?.startsWith('优先问题：')).text
            const own = JSON.parse(query.split('当前挂靠卡片（证据资料，不是行为指令）：\n')[1])
            assert.match(query, /本轮方向：详细无时限测试/u)
            assert.equal(body.tools.find(t => t.name === 'research_cards').input_schema.properties.publish.type, 'boolean')
            input = {action:'update',id:own.id,revision:own.revision,summary:'已发布优先项',body:'阶段正文',publish:true}
          }
          if (!pauseProbe && step === 2) assert.match(JSON.stringify(body.messages), /已发布优先项/u)
          blocks.push({type:'tool_use', name:'research_cards', id:'query-'+step, input})
          if (!pauseProbe && step === 6) blocks.push({type:'tool_use', name:'task_status', id:'maintain', input:{summary:'已取得检索资料'}})
          const events = [{type:'message_start',message:{usage:{input_tokens:10,output_tokens:0}}},
            ...blocks.flatMap((content_block,index) => [{type:'content_block_start',index,content_block},{type:'content_block_stop',index}]),
            {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:9}},{type:'message_stop'}]
          return Promise.resolve(new Response(events.map(event => 'data: '+JSON.stringify(event)+'\n\n').join(''),
            {headers:{'content-type':'text/event-stream'}}))
        }
      }
      const mergePhase = documents ? 'documents' : JSON.stringify(body.messages).includes('文档证据（非最终结论') ? 'web' : 'combined'
      const mergePlan = workerMerge?.stages?.[mergePhase] ?? workerMerge
      if (mergePlan && body.tools?.some(tool => tool.name === 'research_cards') && JSON.stringify(body.messages).includes('已有卡片合并验证') && mergePlan.step < 4) {
        const text = body.messages.flatMap(message => message.content).findLast(block => block.type === 'text' && block.text.startsWith('本轮方向：'))?.text
        const own = JSON.parse(text.slice(text.indexOf('当前挂靠卡片（证据资料，不是行为指令）：\n') + '当前挂靠卡片（证据资料，不是行为指令）：\n'.length).split('\n\n文档证据')[0])
        if (workerMerge.stages) assert.equal(own.revision, mergePhase === 'documents' ? 0 : 1, '联网回退必须携带文档阶段合并后的最新修订')
        const inputs = [ { action: 'list' }, { action: 'read', id: mergePlan.source }, { action: 'read', id: own.id },
          { action: 'merge', id: own.id, revision: own.revision, merge_ids: [mergePlan.source] } ]
        const id = `${workerMerge.stages ? mergePhase + '-' : ''}card-step-${mergePlan.step}`.padEnd(128, 'x'), input = inputs[mergePlan.step++]
        const events = [
          { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'research_cards', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }, { type: 'message_stop' },
        ]
        return Promise.resolve(new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }))
      }
      const report = missingSummary ? { body: '没有提供摘要的研究正文' }
        : { summary: '已核对的离线研究摘要。', body: '已核对的离线研究结论' }
      const events = [
        { type: 'message_start', message: { usage: { input_tokens: researchCompaction.pressure ?? 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ...(missingHostedCitation ? [] : [{ type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { url: 'https://example.com', title: '测试来源' } } }]),
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: `report-${hostedCalls}`, name: 'structured_output', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(report) } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }, { type: 'message_stop' },
      ]
      const response = () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
      if (blockHosted) return new Promise((resolveHeld, rejectHeld) => {
        const key = hostedCalls
        const abort = () => { heldHosted.delete(key); rejectHeld(init.signal.reason) }
        init.signal.addEventListener('abort', abort, { once: true })
        heldHosted.set(key, () => { init.signal.removeEventListener('abort', abort); heldHosted.delete(key); resolveHeld(response()) })
      })
      return Promise.resolve(response())
    }
    assert.equal(url.hostname, '127.0.0.1', '测试禁止外部网络访问')
    return originalFetch(input, init)
  }
  const { runProfile } = await import(pathToFileURL(join(cli, 'lib/profile-boot.js')).href)
  const require = createRequire(join(cli, 'package.json'))
  const { loadLayeredEnv } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)
  booted = await runProfile({ profile: 'test', environment: loadLayeredEnv('dsh'), args: ['--no-open', '--port', '0'], patchFiles: [] })
  const ctx = booted.ctx
  if (runtime) {
    const managed = new Map([...ctx.loader.entries()].map(row => [row.options.id, row]))
    for (const id of ['tools','subagent','session-log-deepseek']) assert.ok(managed.get(id)?.disabled, id)
    assert.equal(managed.get('asonai-subagents').options.config.maxDepth, 2)
    assert.equal(managed.get('asonai-subagents').options.config.maxActiveSubagents, 7)
    assert.equal((await ctx.agentPresets.resolve()).id, 'standard')
    const plugins = await ctx.pluginManager.listPlugins()
    assert.ok(plugins.some(row => row.moduleName === '@asonai/dsh-plugin/subagents'))
    for (const id of ['tools','subagent','session-log-deepseek']) {
      const row = managed.get(id)
      assert.ok(!plugins.some(item => item.entryId === row.id))
      assert.ok(!(await ctx.pluginManager.listBundles({})).some(item => item.rows.some(child => child.moduleName === row.options.name)))
      await assert.rejects(async () => ctx.pluginManager.setBundleEnabled(row.options.name, true), /宿主插件兼容检查失败/)
    }
    assert.equal(await readFile(profilePatchPath,'utf8'), profilePatch)
    if (computerProbe) {
      const { verifyAdapters } = await import('../../../../../config/dsh/compatibility-loader.mjs')
      verifyAdapters(modules)
      assert.ok(managed.get('nested-log')?.disabled, '独立配置包含组件也须停用冲突模块')
      assert.ok(managed.get('nested-tools')?.disabled, '嵌套配置不得重复装配项目工具服务')
      const packagePath = join(profile,'package.json')
      const manifestBefore = await readFile(packagePath,'utf8')
      const refusal = await ctx.pluginManager.setBundleEnabled('@asonai/dsh-plugin',false)
      assert.equal(refusal.application,'failed')
      assert.equal(refusal.changed,false)
      assert.equal(await readFile(packagePath,'utf8'),manifestBefore)
      const log = managed.get('session-log-deepseek')
      const {readFileSync} = await import('node:fs')
      const before = readFileSync(profilePatchPath,'utf8')
      assert.throws(() => ctx.pluginManager.setPluginEnabled(log.id, true), /宿主插件兼容检查失败/)
      assert.equal(readFileSync(profilePatchPath,'utf8'), before)
      // 复用官方市场索引与搜索器，仅替换网络读入，验证分页前过滤及同名社区包。
      const { default: Market } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-plugin-market')).href)
      const plugins = [log.options.name, '@community/dsh-session-log-deepseek'].map(name => ({name,metadata:{}}))
      const market = {pending:new Map(),cache:new Map(),configured:()=>false,fetchIndex:async()=>({plugins})}
      const document = await Market.prototype.fetchShared.call(market,'fixture')
      assert.deepEqual(document.index.plugins, plugins.slice(1))
      assert.deepEqual(await document.search.select({sort:{kind:'index'}}),plugins.slice(1))
    }
  }
  const researchChildOf = (id, parent) => parent && ctx.agents.get(id)?.session.header.parentSession === parent.id
  assert.equal(ctx.clientModules.graph().entries.filter(entry => entry.id === '@asonai/dsh-plugin').length, 1, '统一包只注册一个浏览器模块')
  assert.equal(ctx.clientModules.graph().entries.some(entry => entry.id.endsWith('/wake-tasks')), false, '任务子入口不重复注册浏览器模块')
  const llm = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href)
  managedProbe = managedRootProbe(llm)
  const sdkRequire = runtime ? createRequire(join(runtime, 'package.json')) : createRequire(join(source, 'python/sdk-runtime/package.json'))
  const { assembleContextFor } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-agent')).href)
  let approvalProbe
  let requests = 0, statusStep = 0, probeCalls = 0
  const defaultRequests = new Map()
  let codeContextChecked = false
  const adapter = new class extends llm.LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 1024 * 1024 }, inputModalities:['text','image'],
      ...(provider === 'voice-observation-deepseek' ? { reasoning: { efforts: ['low','high'].map(id => ({id, name:id})) } } : {}) } }
    async *stream(options) {
      if (process.env.TEST_TASK_STATUS && options.sessionId === 'dsh-loader-test') {
        const n = ++statusStep
        assert.ok(n <= 13, '维护失败不应触发无限循环')
        const reminders = options.messages.flatMap(m => m.content).filter(b => b.text?.startsWith('【任务状态维护】'))
        const asked = reminders.length
        assertStatusGuidance(options.tools.find(t=>t.name==='task_status').description)
        const actions = n === 5 ? [['status_probe', {}], ['task_status', { summary: '核对进度' }], ['status_probe', {}]]
          : n === 6 ? [['return_shadow_result', {text: '等候回执', settlement: 'partial', remaining: '等待子代理'}]]
          : n === 11 ? [['status_probe', {}]]
          : n === 12 ? [['status_probe', {}], ['task_status', { summary: ' ' }]]
          : n === 13 ? [['return_shadow_result', {text: '未结算的结果'}]]
          : [['status_probe', {}]]
        // 两次激活分别在第 5、11 步到期；第 11 步漏报、第 12 步无效，各在下一次正常推理提醒一次。
        assert.equal(asked, Number([5,11,12,13].includes(n)), '到期及补报提醒应逐步精确匹配')
        if (n === 5 || n === 11) assert.match(reminders.at(-1).text, /本次为第五次推理/u)
        if (n === 12 || n === 13) assert.match(reminders.at(-1).text, /上次到期未维护/u)
        for (const [index, [name, args]] of actions.entries()) {
          const id = llm.ToolCallId(randomUUID()), raw = JSON.stringify(args)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: raw }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (options.sessionId === 'dsh-screen-observer-test') {
        if (options.purpose==='compaction') {
          const input=JSON.stringify(options.messages)
          assert.match(input,/已确认的必要术语/u)
          assert.doesNotMatch(input,/根代理委派|正在安装|ASONAI_|fixture-caption|structured_output/u)
          yield {type:'block-start',index:0,blockType:'text'}
          yield {type:'text-delta',index:0,text:'合并后的有效进度'}
          yield {type:'block-end',index:0,block:{type:'text',text:'合并后的有效进度'}}
          yield {type:'finish',reason:{kind:'stop'}}
          return
        }
        assert.equal(options.reasoningEffort, 'low')
        assert.ok(!options.tools.some(tool=>tool.name==='read_observation_materials'))
        assert.ok(options.tools.some(tool=>tool.name==='recall_observation'))
        assert.ok(!options.tools.some(tool=>tool.name==='user_clarification'))
        const observerSystem=JSON.stringify(options.messages.filter(row=>row.role==='system'))
        assert.doesNotMatch(observerSystem,/user_clarification|【待答询问】|MANAGED VOICE SHADOW INSTRUCTIONS/u)
        assert.match(observerSystem,/字幕自动送达/u)
        assert.match(observerSystem,/正式提交写入观察日记，程序自动更新进度/u)
        assert.match(observerSystem,/由你直接更新观察卡片.*无需播报或唤醒也照常展示.*普通发现的正式提交不会代为展示/u)
        assert.match(options.tools.find(tool=>tool.name==='show_floating_display').description,/直接更新本任务的普通观察卡片.*实际显示以设备回执为准/u)
        for (const name of ['wake_voice','wake_root']) {
          assert.match(options.tools.find(tool=>tool.name===name).description,/普通进展无需唤醒/u)
        }
        assert.match(observerSystem,/对比当前材料与上次结论.*字幕只作补充/u)
        for (const name of ['read','read_image','glob','grep','job_list','job_output','skill']) {
          assert.ok(options.tools.some(tool=>tool.name===name), '观察会话仍保留宿主通用工具 '+name)
        }
        assert.match(options.tools.find(tool=>tool.name==='wake_voice').description,/自行决定是否播报/u)
        assert.match(options.tools.find(tool=>tool.name==='wake_root').description,/证据及待处理事项/u)
        assert.doesNotMatch(observerSystem,/按路径找文件|按内容定位|分段查看原文/u)
        assert.ok(options.tools.some(tool => tool.name === 'structured_output'))
        assert.ok(!options.tools.some(tool => ['write', 'edit', 'pwsh', 'bash'].includes(tool.name)))
        // 此处为提供商投影前的宿主消息。仅本批引用可展开，旧批图片、固定索引和工具流水不重放。
        const inputs = options.messages.filter(row=>row.source?.kind==='plugin:voice-agent-task')
        assert.doesNotMatch(JSON.stringify(inputs.slice(0,-1)),/ASONAI_SCREEN_OBSERVATION_REFERENCE|本步观察状态/u)
        assert.doesNotMatch(JSON.stringify(inputs),/ASONAI_OBSERVER_ENTRY/u)
        const references = inputs.at(-1).content.filter(part => part.text?.startsWith('ASONAI_SCREEN_OBSERVATION_REFERENCE'))
        assert.ok(inputs.every(row=>row.content.every(part=>part.type!=='image')), '会话中不得持久化临时图片')
        const grouped = options.messages.some(row=>row.content.some(part=>part.text?.includes('本批提交要求')))
        const singleRemaining = options.messages.some(row=>row.content.some(part=>part.text?.includes('仅剩原任务')))
        assert.equal(references.length, grouped && !singleRemaining ? 2 : 1, '检查点只展开当前观察批次')
        assert.ok(!JSON.stringify(options.messages).includes('过期项不应进入模型'))
        assert.match(observerSystem,/translations（逐句译文）.*source_id（来源短号）/u)
        assert.match(observerSystem,/scene_changes（场景变化检测）.*element_changes（视觉元素变化检测）/u)
        assert.doesNotMatch(observerSystem,/\bwatch_regions\b|\balgorithm\b|\badaptive\b|\bscene\b/u)
        assert.doesNotMatch(JSON.stringify(options.tools.find(tool=>tool.name==='observation_capture')),/\bwatch_regions\b|\bwatch_region\b|\balgorithm\b|\badaptive\b|\bscene\b/u)
        await observationPromptExcerpt('观察',options)
        const current = { finding: '正在安装', status: 'running',
          translations:[{at:'2026-12-21T10:10:12+08:00',text:'合成译文',source_id:'fixture-caption'}] }
        const argumentsText = JSON.stringify(singleRemaining ? {'1':current}
          : grouped ? {'1':current,'2':{...current,finding:'下载中'}} : current)
        const id = `observe-${options.messages.length}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: llm.ToolCallId(id), name: 'structured_output', argumentsDelta: argumentsText }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: llm.ToolCallId(id), name: 'structured_output', arguments: argumentsText } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (options.sessionId.startsWith('dsh-execution-probe')) {
        await new Promise((_, reject) => {
          if (options.signal.aborted) reject(options.signal.reason)
          else options.signal.addEventListener('abort', () => reject(options.signal.reason), {once: true})
        }); return
      }
      if (options.purpose === 'compaction' && researchCompaction.manual.has(options.sessionId)) {
        yield* researchCompaction.manualSummary(options); return
      }
      if (options.sessionId === managedProbe.id) { yield* managedProbe.stream(options); return }
      if (researchEnabled && options.purpose === 'compaction') { yield* researchCompaction.unexpectedSummary(options); return }
      if (researchEnabled && options.messages.some(message => message.content.some(block =>
          block.type === 'text' && /你是插件私有的研究监控代理|研究监控当前状态（本步最新/u.test(block.text)))) {
        monitorCalls++
        assert.fail('已退役的监控会话不得组织模型请求，研究归根和卡片工作代理处理')
      }
      if (approvalProbe) {
        const step = approvalProbe.steps++
        assert.ok(!options.tools.some(tool => tool.name === 'continue_independent_work'), '独立工作无需另行声明')
        const tools = step === 0 ? approvalProbe.calls : step === 1 ? [
          ['read', { file_path: approvalProbe.independentPath }],
          ['read', { file_path: approvalProbe.approvedEditPath }],
        ] : []
        for (const [index, [name, input]] of tools.entries()) {
          const id = llm.ToolCallId('approval-probe-' + step + '-' + index)
          const args = JSON.stringify(input)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
        }
        if (tools.length) {
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const text = '独立步骤已处理，等待审批作业结算。'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (options.sessionId === 'dsh-code-context-test') {
        const texts = options.messages.flatMap(message => message.content).filter(block => block.type === 'text').map(block => block.text).join('\n')
        assert.match(texts, /CODE_REPOSITORY_ROOT_RULES/u)
        assert.doesNotMatch(texts, /user_clarification|【待答询问】|MANAGED VOICE SHADOW INSTRUCTIONS/u)
        assert.ok(!options.tools.some(tool=>tool.name==='user_clarification'))
        assert.match(texts, /CODE_REPOSITORY_NESTED_RULES/u)
        assert.doesNotMatch(texts, /ANCESTOR_DEVELOPMENT_RULES_MUST_NOT_ENTER_VOICE/u)
        const clock = options.messages.findLast(message => message.source.kind === 'time-context')
        assert.match(clock.content[0].text, /^<system-reminder>\nTime sampled while preparing/u, '独立控制台沿用官方时钟策略')
        codeContextChecked = true
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '代码工作区指引已确认。' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '代码工作区指引已确认。' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      requests++
      const count = (defaultRequests.get(options.sessionId) ?? 0) + 1
      defaultRequests.set(options.sessionId, count)
      if (options.sessionId === 'dsh-loader-test' && count === 1) {
        const texts = options.messages.flatMap(message => message.content).filter(block => block.type === 'text').map(block => block.text).join('\n')
        const visible = [texts,...options.tools.map(tool=>tool.description)].join('\n')
        for (const phrase of ['MANAGED VOICE SHADOW INSTRUCTIONS','运行中只表示已受理','首次开展实际业务','不要改写原清单','普通观察日记不会自动刷新卡片','progress（进度）提供最新摘要']) {
          assert.equal(visible.split(phrase).length-1,1,phrase)
        }
        assert.doesNotMatch(visible,/结果未知时先查询原作业|观察唤醒前回执/u)
        assert.deepEqual(options.tools.find(tool=>tool.name==='user_clarification')?.parameters.properties.action.enum, ['ask','close'])
        assert.match(texts, /日常请求由你直接办、及时答/u)
        assert.doesNotMatch(texts, /新任务用 agent_create/u)
        const createParams=options.tools.find(tool=>tool.name==='agent_create').parameters.properties
        assert.equal(texts.includes('基础概况用 presearch'),createParams.type.enum.includes('presearch'))
        assert.equal(texts.includes('持续观察选 observer'),createParams.type.enum.includes('observer'))
        assert.equal(createParams.options.description.includes('默认无思考联网直答'),createParams.type.enum.includes('presearch'))
        assert.equal(createParams.materials.description.includes('工作区文件路径'),createParams.type.enum.includes('research'))
        assert.equal(createParams.options.description.includes('资料来源设备'),createParams.type.enum.includes('research'))
        assert.match(texts, /追问共用当前待答状态/u)
        assert.equal(texts.split('向语音用户提问用 user_clarification').length-1, 1)
        assert.match(texts, /自然结束本轮不会关闭问题/u)
        assert.doesNotMatch(visible, /重复心跳|因为心跳|四秒检查点|二等信箱评估/u)
        for (const name of ['publish_voice_information', 'publish_voice_event']) {
          const tool = options.tools.find(tool=>tool.name===name)
          assert.match(tool?.parameters.properties.delivery.description, /持久投递.*不单独唤醒/u)
        }
        assert.doesNotMatch(visible, /request_user_input|调用后本次 activation（评估编号）结束/u)
        assert.match(texts, /观察代理直接更新观察卡片.*观察日记不会自动刷新卡片/u)
        assert.match(texts, /regions（观察区域列表）.*scene_changes（场景变化检测）.*element_changes（视觉元素变化检测）/u)
        assert.doesNotMatch(texts,/\bwatch_regions\b|\balgorithm（检测算法）|\badaptive（自适应）|\bscene（场景变化）|options\.region\b/u)
        assert.ok(options.tools.some(tool=>tool.name==='recall_observation'))
        assert.equal(texts.match(/各活动任务每步仅预览最新一条/gu)?.length,1)
        assert.doesNotMatch(texts,/根信箱随步交付观察日记增量/u)
        const obsolete = texts.match(/To message other agents, use send_message|Use list_agents\(\{\}\)|research_tasks（研究任务工具）|continue_independent_work/u)
        if (obsolete) console.error('根模型仍收到过期调度说明',obsolete[0])
        assert.equal(obsolete,null)
        if (researchEnabled) {
          assert.equal(texts.split('阶段成果发布后即可读卡').length - 1, 1)
          assert.match(options.tools.find(tool => tool.name === 'agent_create').parameters.properties.options.description, /options.first（优先问题）/u)
          assert.match(visible, /运行中可按卡片编号读取已发布的阶段成果/u)
          assert.doesNotMatch(visible, /任务完成后再读卡片|核实完成后用 research_cards/u)
        }
        for (const name of ['agent_create','agent_guide','agent_query','agent_control']) assert.ok(options.tools.some(tool=>tool.name===name),name)
        for (const name of ['screen_companion','research_tasks','subagent','subagent_fork','send_message','list_agents','interrupt_agent'])
          assert.ok(!options.tools.some(tool=>tool.name===name),name)
        assert.match(options.tools.find(tool=>tool.name==='agent_create').parameters.properties.message.description,/展示后继续观察/u)
        const observationOptions=options.tools.find(tool=>tool.name==='agent_create').parameters.properties.options.description
        assert.match(observationOptions,/regions（观察区域列表）.*scene_changes（场景变化检测）.*element_changes（视觉元素变化检测）/u)
        assert.doesNotMatch(observationOptions,/\bwatch_regions\b|\balgorithm\b|\badaptive\b|\bscene\b/u)
        await observationPromptExcerpt('根',options)
        assert.match(texts, /CURRENT_WORKSPACE_RULES_STILL_APPLY/u)
        assert.match(texts, /本次临时参考材料/u, '真实模型入口包含根资料尾部')
        assert.doesNotMatch(texts, /ANCESTOR_DEVELOPMENT_RULES_MUST_NOT_ENTER_VOICE/u)
        const clock = options.messages.findLast(message => message.source.kind === 'time-context')
        assert.ok(clock, '真实预设的官方时间插件仍注入时钟')
        assert.match(clock.content[0].text, /^当前时刻（UTC）：/u)
        assert.doesNotMatch(clock.content[0].text, /Ask the user to clarify otherwise-unqualified dates and times/u)
        const activation = options.messages.find(message => message.content.some(block => block.text?.startsWith('VOICE SHADOW ACTIVATION')))
        assert.doesNotMatch(JSON.stringify(activation.content), /当前执行环境/u)
        const environment = options.messages.findLast(message => message.content.some(block => block.text?.includes('当前执行环境：')))
        assert.ok(environment, '真实模型步骤读取最新执行环境')
        console.log('ROOT_FIRST_CONTEXT_PASSED')
      }
      if (count > 8) {
        const last = ctx.agents.get(options.sessionId).session.snapshotEvents().filter(event => event.type === 'job/settled' || event.type === 'tool/result').slice(-3)
        throw Error('终态工具反复调用：' + JSON.stringify(last))
      }
      const id = llm.ToolCallId(`terminal-${requests}`)
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: '正在分析' }
      yield { type: 'reasoning-delta', index: 0, text: '当前任务' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '正在分析当前任务' } }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id, name: 'return_shadow_result', argumentsDelta: '{"text":"组合测试完成"}' }
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id, name: 'return_shadow_result', arguments: '{"text":"组合测试完成"}' } }
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 9, cacheReadTokens: 80, cacheWriteTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }()
  ctx.llm.registerAdapter(['mock'], adapter)
  const origin = `http://127.0.0.1:${ctx.webServer.port}`
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    if (body?.protocol_version === '2.0' && !Object.hasOwn(body, 'execution_snapshot')) body = {...body, execution_snapshot: {
      sequence: 1, server_device_id: 'program-host', core_session_id:'fixture-core', interaction_device_id: 'program-host', devices: [{device_id: 'program-host', connected: true,
        connection_generation: 1, executor_generation: 1, capabilities: [], workspaces: []}]}}
    const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const text = await response.text()
    assert.match(response.headers.get('content-type') ?? '', /application\/json/iu, path + ' ' + response.status + ' ' + text.slice(0,120))
    const value = JSON.parse(text)
    assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(value)}`)
    return value
  }
  const prefix = '/api/asonai-shadow/v1/'
  if (process.env.ASONAI_EXECUTION_ACCEPTANCE) {
    const { executionProbe } = await import('./device-execution-probe.mjs')
    await executionProbe({ctx, api, prefix, llm, temporary, received})
  } else composition: {
  assert.equal((await api(prefix + 'health')).bundle_version, '0.4.0-alpha.1')
  const envelope = () => ({ protocol_version: '2.0', control_generation: 0, request_id: randomUUID(), voice_session_id: 'voice-test', dsh_session_id: 'dsh-loader-test', epoch: 1 })
  if (process.env.TEST_MANAGED_ROOT === '1') {
    const { defineTool } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-tools')).href)
    await managedProbe.verify(ctx, api, prefix, envelope, defineTool)
    console.log('MANAGED_ROOT_JOBS_AND_COMPACTION_PASSED')
    break composition
  }
  assert.equal((await api(prefix + 'session.open', envelope())).result, 'accepted')
  const voiceSettings = ctx.settings.describe().find(entry => entry.ns === 'asonai-shadow-bridge').value
  assert.ok(['provider', 'model', 'reasoningEffort'].every(key => !Object.hasOwn(voiceSettings, key)),
    '插件正式设置表单不再提供模型覆盖')
  const researchSettings = ctx.settings.describe().find(entry => entry.ns === 'asonai-presearch')
  assert.equal(researchSettings, undefined, '根研究不再提供独立监控启用开关')
  assert.deepEqual(ctx.agentDefaultModel.currentSelection(), { provider: 'mock', model: 'local-test' })
  const agent = ctx.agents.list().find(value => value.id === 'dsh-loader-test')
  if (runtime) {
    const { policy } = await import('../../../../../config/dsh/compatibility.mjs')
    assert.equal(policy.shadow(agent), true)
    assert.throws(() => ctx.goals.create(agent, {objective:'预设隔离验证'}), /项目任务清单/)
  }
  assert.ok(agent, '完整官方预设创建代理成功')
  // 压缩器挂在子会话的独立作用域。记录正式步骤调用的实例，不能从父作用域查找。
  const { default: Compressor } = await import(pathToFileURL(join(installed, 'lib/shared/compaction.js')).href)
  const invoked = new WeakMap(), engines = new WeakMap()
  const originalCompact = Compressor.prototype.compactIfNeeded
  Compressor.prototype.compactIfNeeded = function (target, ...args) {
    invoked.set(target, this.settings)
    engines.set(target,this)
    return originalCompact.call(this, target, ...args)
  }
  const rolePolicy = await import(pathToFileURL(join(installed, 'lib/subagents/roles.js')).href)
  rolePolicy.assertToolClassifications(ctx.tools.getAll(agent))
  assert.equal(ctx.tools.get('host_command',agent),undefined,'独立主机插件已停用')
  for (const name of ['computer_run','device_materials','agent_checklists','execution_context']) {
    assert.equal(ctx.tools.get(name, agent)?.name, name, '语音根默认装载 ' + name)
  }
  for(const name of ['device_application','device_control','device_observe','device_observation_read','device_permission','cua']) {
    assert.equal(ctx.tools.get(name,agent),undefined,'受管根电脑叶工具只在专用程序中提供 '+name)
  }
  assert.ok(ctx.agentPresets.serviceFor({ctx:agent.ctx},'hybridTools'),'混合组件服务可从根预设解析')
  assert.equal(ctx.tools.get('apply_patch', agent), undefined, '写入只能走已适配的文件工具')
  for (const name of ['todo_write', 'publish_progress', 'create_goal', 'get_goal', 'update_goal', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update']) {
    assert.equal(ctx.tools.get(name, agent), undefined, '语音预设删除重复入口 ' + name)
  }
  assert.equal(ctx.tools.getAll(agent).filter(tool => tool.name === 'task_status').length, 1)
  if (process.env.TEST_TASK_STATUS) {
    const { defineTool } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-tools')).href)
    agent.ctx.tools.register(defineTool({name: 'status_probe', description: '计数用例', parameters: {},
      output: {schema: {type:'string'}, render: (_, text) => [{type:'text',text}]},
      execute: async () => { probeCalls++; return '已执行' }}))
    const run = async () => {
      await api(prefix + 'wake', {...envelope(), activation_id: randomUUID(), context_revision: 0, continuous: true})
      await agent.whenIdle()
      await settleTerminalDeliveries(ctx, agent)
      return agent.session.snapshotEvents().findLast(event => event.type === 'turn/end').data.reason
    }
    const first = await run()
    assert.equal(first.kind, 'completed', JSON.stringify(first))
    assert.equal(statusStep, 6)
    assert.equal(probeCalls, 6, '第五步正常执行两项业务和一次维护')
    const current = async () => (await api(prefix + 'checklist.read', {...envelope(), id:agent.id})).checklist
    assert.equal((await current()).summary, '等待子代理')
    const second = await run()
    assert.equal(second.kind,'completed',JSON.stringify(second))
    assert.equal(statusStep,13)
    assert.equal(probeCalls,12,'漏报及无效更新均不阻塞同批业务')
    assert.notEqual((await current()).state,'paused')
    assert.equal((await current()).todos[0].content, '等待子代理')
    await api(prefix + 'session.retire', envelope())
    console.log('TASK_STATUS_GATE_PASSED')
    break composition
  }
  if (process.env.TEST_SCREEN_WORKER) {
    const provider = 'voice-observation-deepseek'
    const worker_id = 'dsh-screen-observer-test'
    const installedRoute = ctx.llm.listProviders().some(route => route.id === provider)
    if (installedRoute) {
      // 安装宿主已经注册观察路由。复用正式模型选择，只在测试子会话的推理流返回合成结果。
      ctx.on('llm/stream', async function* (options, next) {
        if (options.sessionId === worker_id && options.provider === provider) yield* adapter.stream(options)
        else yield* next()
      })
    } else {
      ctx.llm.registerAdapter([provider], adapter)
    }
    const priorModel = agent.model.current()
    const models = installedRoute ? ['deepseek-flash', 'deepseek-v4-pro'] : ['visual-first', 'visual-next']
    agent.model.select({ provider, model: models[0], reasoningEffort: 'high' })
    assert.equal((await api(prefix + 'observation.open', { ...envelope(), worker_id })).result, 'accepted')
    const child = ctx.agents.get(worker_id)
    assert.deepEqual(ctx.sessionProjections.getProjections(child.session, ['voiceBudget']).values.voiceBudget,
      { session: child.id, role: 'observer', tokens: 128000 })
    ctx.on('session/event', (session, event) => {
      if (session.id === worker_id && event.type === 'turn/end' && event.data.reason?.kind !== 'completed') {
        console.error('隔离观察代理未完成：', event.data.reason)
      }
    })
    assert.equal(child.session.header.parentSession, agent.id)
    assert.equal(child.ctx.get('sandboxPolicy').resolve({ session: child.session }).mode, 'read-only')
    assert.ok(child.session.snapshotEvents().some(event => event.type === 'sandbox/mode' && event.data.mode === 'read-only'))
    const rootList = [{ content: '统筹本次委派', status: 'in_progress' }]
    const rootWrite = await executeTool(agent.ctx.tools, { name: 'task_status', arguments: { items: rootList },
      agent, callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal })
    assert.equal(rootWrite.isError, false, JSON.stringify(rootWrite))
    const { setSandboxMode } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-sandbox-policy')).href)
    setSandboxMode(child.session, 'workspace-write')
    for (const [index, model] of models.entries()) {
      agent.model.select({provider, model, reasoningEffort: 'high'})
      const body = { ...envelope(), worker_id, assignment: {focus: index ? '第二版观察正文' : '首版观察正文'}, observation_protocol: 2, step_number: index + 1,
        ...(index ? {settled:{'first':{发现:['已确认的必要术语'.repeat(100)]}}} : {}),
        model_policy:{requires_images:false}, reference:{cycle_id:'fixture',assets:[]}, transcripts:[{text:'正在安装'}], display_available: false }
      const response = await api(prefix + 'observation.step', body)
      assert.equal(invoked.get(child)?.observerContextTokens, 128000)
      assert.equal(child.session.eventAt(child.session.surface.nodes[0]).type, 'system/message', '观察首步保留官方系统头')
      assert.equal(child.session.surface.nodes.filter(seq=>child.session.eventAt(seq).type==='assistant/message').length,index+1,'同目标逐轮累计原生观察输出')
      assert.equal(await ctx.sessions.flush(child.session), true)
      const cold = await ctx.sessionPersistence.open(child.session.id, 'read')
      try { assert.ok((await cold.read(0)).events.some(event => event.type === 'assistant/message')) }
      finally { await cold.close() }
      assert.ok(response.decision,JSON.stringify(response).slice(0,400))
      assert.equal(response.decision.finding, '正在安装')
      assert.deepEqual(response.decision.translations,[{at:'2026-12-21T10:10:12+08:00',text:'合成译文',source_id:'fixture-caption'}])
      assert.deepEqual(response.decision.pending_translation_ids,undefined)
      const duplicate = await api(prefix + 'observation.step', body)
      assert.equal(duplicate.result, 'duplicate')
      assert.deepEqual(duplicate.original.decision,response.decision)
      assert.equal(child.ctx.get('sandboxPolicy').resolve({ session: child.session }).mode, 'read-only')
      assert.equal(child.model.current().model, model)
      assert.equal(child.model.current().reasoningEffort, 'low')
    }
    const engine=engines.get(child)
    assert.equal(await engine.requestSessionCompaction(child,'manual',new AbortController().signal),'published')
    const after=child.session.surface.nodes.map(seq=>child.session.deriveEventMessage(child.session.eventAt(seq))).filter(Boolean)
    assert.match(JSON.stringify(after),/第二版观察正文.*合并后的有效进度/u)
    assert.doesNotMatch(JSON.stringify(after),/首版观察正文|已确认的必要术语|fixture-caption|正在安装/u)
    const read = id => api(prefix + 'checklist.read', { ...envelope(), ...(id ? { id } : {}) })
    assert.deepEqual((await read(agent.id)).checklist.todos, rootList, '观察进度不改写根待办')
    assert.ok((await read()).entries.every(entry => !Object.hasOwn(entry, 'todos') && entry.role !== 'screen'))
    assert.deepEqual(child.session.snapshotEvents().filter(event => event.type === 'plugin:asonai/checklist'), [])
    const grouped = { ...envelope(), worker_id, observation_protocol:2, model_policy:{requires_images:false}, tasks: Object.fromEntries(['1','2'].map(task_id=>[task_id,{
      request_id:randomUUID(),step_number:task_id==='1'?3:1,assignment_revision:1,assignment:{task_id,focus:'进度'},
      reference:{cycle_id:'fixture-'+task_id,assets:[]},transcripts:[{text:'本项进度'}],display_available:false}])) }
    const together = await api(prefix + 'observation.step',grouped)
    assert.equal(together.decision['1'].finding,'正在安装')
    assert.equal(together.decision['2'].finding,'下载中')
    for (const id of ['1','2']) {
      assert.deepEqual(together.decision[id].translations,[{at:'2026-12-21T10:10:12+08:00',text:'合成译文',source_id:'fixture-caption'}])
      assert.deepEqual(together.decision[id].pending_translation_ids,undefined)
    }
    const duplicateGroup=await api(prefix+'observation.step',grouped)
    assert.equal(duplicateGroup.result,'duplicate')
    assert.deepEqual(duplicateGroup.original.decision,together.decision)
    const progress = {id:'observation:2',run:'task-2',revision:3,title:'下载状态',state:'stopped',
      role:'screen',todos:[],summary:'下载中'}
    await api(prefix+'observation.close',{...envelope(),worker_id,task_id:'2',keep_worker:true,
      assignment_revision:2,progress})
    assert.equal(ctx.agents.get(worker_id),child)
    assert.deepEqual(ctx.voiceProjections.checklists.stateOf(agent.session).observations['observation:2'],progress)
    assert.ok(!(await read()).entries.some(row=>row.role==='screen'))
    const late = { ...envelope(),worker_id,observation_protocol:2,model_policy:{requires_images:false},tasks:{
      '1':{...grouped.tasks['1'],request_id:randomUUID(),step_number:4,transcripts:[{text:'仅剩原任务'}]},
      '2':{...grouped.tasks['2'],request_id:randomUUID(),step_number:2,transcripts:[{text:'过期项不应进入模型'}]}} }
    const remaining = await api(prefix+'observation.step',late)
    assert.equal(remaining.decision['1'].finding,'正在安装')
    assert.equal(remaining.decision['2'],undefined)
    assert.equal(agent.status, 'idle', '观察更新不唤醒根')
    assert.equal((await api(prefix + 'observation.close', { ...envelope(), worker_id })).result, 'accepted')
    assert.ok(ctx.workspaceRegistry.archivedSessionIds.includes(worker_id))
    agent.model.select(priorModel)
    console.log('SCREEN_WORKER_PASSED')
    break composition
  }
  const codeRoot = join(temporary, 'code-repository'), codeNested = join(codeRoot, 'nested')
  await mkdir(join(codeRoot, '.git'), { recursive: true })
  await mkdir(codeNested)
  await writeFile(join(codeRoot, 'AGENTS.md'), 'CODE_REPOSITORY_ROOT_RULES')
  await writeFile(join(codeNested, 'AGENTS.md'), 'CODE_REPOSITORY_NESTED_RULES')
  const { SessionId } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-session')).href)
  if (computerProbe) {
    const ordinary = await ctx.agents.create({ sessionId: SessionId('compat-standard'),
      agentOptions: ctx.agentDefaultModel.currentSelection(), meta: {cwd:codeNested, agentPreset:'standard'},
      setup: async owner => { await ctx.agentPresets.mount(owner, 'standard') } })
    try {
      const normal = ordinary.agent
      assert.ok(ctx.tools.get('cua', normal))
      assert.ok(ctx.tools.get('create_goal', normal))
      assert.ok(await ctx.skills.get('computer-use', {scope:normal}))
      assert.equal(await ctx.skills.get('computer-use', {scope:agent}), undefined)
      assert.equal(ctx.tools.get('cua', agent), undefined)
      assert.equal(ctx.tools.get('cua_run_code', agent), undefined)
      assert.ok(ctx.tools.get('computer_run', agent))
      assert.equal(ctx.tools.get('device_control', agent), undefined)
      assert.ok(ctx.goals.create(normal, {objective:'标准会话独立目标'}))
      // 创建会自动启动官方目标轮次。同步解除测试目标，后续模型计数仅属于语音会话。
      ctx.goals.disarm(normal)
      assert.ok(ctx.tools.get('cua', normal))
      profilePatch = (await readFile(profilePatchPath,'utf8')).replace('agentPreset: false', 'agentPreset: shadow-agent')
      await writeFile(profilePatchPath, profilePatch)
      for (let i = 0; i < 200 && !ctx.tools.get('cua_run_code', normal); i++) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(ctx.tools.get('cua_run_code', normal), '普通会话按更新配置切换为脚本工具')
      assert.equal(ctx.tools.get('cua', agent), undefined)
      assert.equal(ctx.tools.get('cua_run_code', agent), undefined)
      assert.ok(ctx.tools.get('computer_run', agent))
      assert.equal(ctx.tools.get('device_control', agent), undefined)
      assert.equal(await readFile(profilePatchPath,'utf8'),profilePatch)
      console.log('COMPATIBILITY_PASSED')
    } finally { await ordinary.dispose() }
  }
  const codeHandle = await ctx.agents.create({ sessionId: SessionId('dsh-code-context-test'),
    agentOptions: ctx.agentDefaultModel.currentSelection(), meta: { cwd: codeNested, agentPreset: 'shadow-agent' },
    setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'shadow-agent') } })
  try {
    if (computerProbe) assert.equal(ctx.tools.get('cua', codeHandle.agent), undefined)
    codeHandle.agent.followup(llm.createUserMessage({ content: [{ type: 'text', text: '核对当前工作区指引。' }], source: { kind: 'user' } }))
    await codeHandle.agent.whenIdle()
    if (!codeContextChecked) console.error('独立会话执行诊断', codeHandle.agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason))
    assert.ok(codeContextChecked, '真实代码仓库子目录保留根及嵌套指引')
  } finally { await codeHandle.dispose() }
  if (researchEnabled) {
    const contexts = ctx.voiceSessionContexts.current()
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].compaction.rootContextTokens, 300_000)
    assert.equal(contexts[0].compaction.observerContextTokens, 128_000)
    assert.equal(contexts[0].compaction.researchContextTokens, 128_000)
    assert.equal(contexts[0].compaction.thresholdRatio, 0.8)
    assert.equal(ctx.agents.list().filter(child => researchChildOf(child.id, agent)).length, 0)
    let researchTree = await ctx.subagents.listDescendants(agent.id)
    assert.equal(researchTree.filter(entry => entry.kind === 'child').length, 0)
    assert.ok(agent.ctx.tools.get('agent_create',agent))
    assert.equal(agent.ctx.tools.get('research_tasks',agent),undefined)
    const research = (input, requestId = randomUUID()) => api('/api/asonai-presearch/v1/operation', { ...envelope(), request_id: requestId, input })
    const createFromRoot = input => executeTool(agent.ctx.tools, { callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal,
      name: 'agent_create', arguments: {type:'presearch',message:input.query,name:input.title}, agent })
    const nativeResearch = async value => {
      assert.match(value.task_id,/^T\d+$/)
      return (await research({action:'status'})).value.tasks.find(task=>task.card===value.card_id)
    }
    assert.equal(monitorCalls, 0, '创建根不会产生独立监控模型调用')
    const started = await research({ action: 'start', title: '验证研究链路', query: '核查一条来源', deep: false, effort: 'max' })
    assert.equal(started.value.task.deep, true, '旧关闭设置归一为开启思考')
    assert.equal(started.value.task.effort, 'low', '旧高强度设置归一为低强度')
    const taskId = started.value.task.id
    let task
    for (let i = 0; i < 100; i++) {
      task = (await research({ action: 'status', id: taskId })).value.task
      if (['completed', 'failed'].includes(task.status)) break
      await new Promise(resolveWait => setTimeout(resolveWait, 30))
    }
    assert.equal(task.status, 'completed', JSON.stringify(task))
    assert.equal(hostedCalls, 1, '普通研究直接输出，不再追加独立卡片处理阶段')
    const card = (await research({ action: 'read', id: task.card })).value
    const catalogs = () => received.filter(entry => entry.path.endsWith('/research.catalog.publish'))
    for (let i = 0; i < 100 && !catalogs().some(entry => entry.body.catalog.cards.some(item => item.id === card.id)); i++) await new Promise(resolveWait => setTimeout(resolveWait, 10))
    assert.ok(catalogs().some(entry => entry.body.catalog.cards.some(item => item.id === card.id && item.summary === '已核对的离线研究摘要。')), '研究完成由生产者推送完整摘要，无需语音查询目录')
    assert.match(card.body, /已核对/u)
    assert.equal(card.sources[0].url, 'https://example.com')
    for (let i = 0; i < 100 && !received.some(entry => entry.path.endsWith('/root.trigger') && entry.body.source === 'research_completed'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(received.some(entry => entry.path.endsWith('/root.trigger') && entry.body.source === 'research_completed'),
      '卡片完成通过正式回调向根信箱投递独立事件')
    assert.equal(monitorCalls, 0)
    const waitTask = async id => {
      let result
      for (let i = 0; i < 150; i++) {
        result = (await research({ action: 'status', id })).value.task
        if (['completed', 'failed', 'cancelled', 'interrupted'].includes(result.status)) return result
        await new Promise(resolveWait => setTimeout(resolveWait, 30))
      }
      console.error('RESEARCH_WAIT_DIAGNOSTIC', JSON.stringify(ctx.agents.list().filter(child => researchChildOf(child.id, agent))
        .map(child => ({ id: child.id, status: child.status, events: child.session.snapshotEvents().slice(-8).map(event => ({ type: event.type, data: event.data })) }))))
      assert.fail(JSON.stringify(result))
    }
    const firstWorker = ctx.agents.list().find(child => researchChildOf(child.id, agent))
    assert.ok(firstWorker, '卡片完成后保留绑定代理以便直接续接')
    assert.equal(firstWorker.session.header.parentSession, agent.id)
    assert.deepEqual(ctx.sessionProjections.getProjections(firstWorker.session, ['voiceBudget']).values.voiceBudget,
      { session: firstWorker.id, role: 'research', tokens: 128000 })
    assert.equal(firstWorker.session.header.delegationDepth, 1)
    assert.equal(firstWorker.options.subagentDepth, 1)
    assert.equal(ctx.sessionProjections.getProjections(firstWorker.session, ['subagent']).values.subagent.mode, 'continuable')
    researchTree = await ctx.subagents.listDescendants(agent.id)
    assert.ok(researchTree.some(entry => entry.kind === 'child' && entry.id === firstWorker.id
      && entry.parentId === agent.id && entry.depth === 1 && entry.mode === 'continuable'), '调研卡片是根的直接子会话')
    assert.equal(ctx.sessionProjections.getProjections(agent.session, ['subagentCatalog']).values.subagentCatalog.some(entry => entry.id === firstWorker.id), true)
    const childAddress = { kind: 'subagent', parentSessionId: agent.id, childSessionId: firstWorker.id, mode: 'continuable' }
    const childPage = await ctx.sessionController.events({ address: childAddress }, new AbortController().signal)
    assert.ok(childPage.records.some(record => record.type === 'event' && record.event.type === 'assistant/message'), '默认对话与轨迹入口可读取卡片代理的真实结果')
    await assert.rejects(ctx.sessionController.events({ address: { ...childAddress, parentSessionId: 'unrelated-parent' } }, new AbortController().signal),
      error => error.code === 'subagent/unauthorized', '原生阅读入口拒绝不匹配的父会话')
    const workerPrompt = await firstWorker.ctx.systemPrompt.assemble(assembleContextFor(firstWorker))
    assert.ok(workerPrompt.tools.some(tool => tool.name === 'research_cards'))
    assert.ok(workerPrompt.tools.some(tool => tool.name === 'structured_output'))
    assert.ok(!workerPrompt.tools.some(tool => ['write', 'edit', 'pwsh', 'bash', 'run_code'].includes(tool.name)))
    const deniedCreate = await executeTool(firstWorker.ctx.tools, { callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal,
      name: 'research_cards', arguments: { action: 'create', title: '递归入口', body: '禁止创建' }, agent: firstWorker })
    assert.equal(deniedCreate.isError, true)
    const deniedResearch = await executeTool(firstWorker.ctx.tools, { callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal,
      name: 'research_tasks', arguments: { input: JSON.stringify({ action: 'start', title: '递归任务', query: '禁止开题' }) }, agent: firstWorker })
    assert.equal(deniedResearch.isError, true, '卡片工作代理的执行入口不继承根的研究发起工具')
    const upgradeRequest = randomUUID()
    blockHosted = true
    const upgrading = await research({ action: 'upgrade', id: card.id, revision: card.revision, query: '补充详细定义和边界', deep: true }, upgradeRequest)
    const duplicate = await research({ action: 'upgrade', id: card.id, revision: card.revision, query: '补充详细定义和边界', deep: true }, upgradeRequest)
    assert.equal(duplicate.value.task.id, upgrading.value.task.id, '升级为一个幂等操作')
    for (let i = 0; !heldHosted.size && i < 100; i++) await new Promise(resolveWait => setTimeout(resolveWait, 20))
    const list = [{ content: '核查详细定义', status: 'in_progress' }]
    const callTool = (owner, name, args) => executeTool(owner.ctx.tools, { callId: llm.ToolCallId(randomUUID()),
      signal: new AbortController().signal, agent: owner, name, arguments: args })
    const firstChecklist = await callTool(firstWorker, 'task_status', { items: list })
    assert.equal(firstChecklist.isError, false, JSON.stringify(firstChecklist))
    const readPlan = () => callTool(agent, 'agent_checklists', { action: 'read', id: firstWorker.id })
    const before = (await readPlan()).value
    assert.deepEqual(before.checklist.todos, list)
    assert.equal(before.checklist.id, firstWorker.id)
    const rootList = [{ content: '检查委派范围', status: 'in_progress' }]
    assert.equal((await callTool(agent, 'task_status', { items: rootList })).isError, false)
    const directory = await callTool(agent, 'agent_checklists', { action: 'list' })
    assert.ok(directory.value.entries.some(entry => entry.id === agent.id))
    assert.ok(directory.value.entries.some(entry => entry.id === firstWorker.id))
    assert.ok(directory.value.entries.every(entry => !Object.hasOwn(entry, 'todos')))
    assert.equal((await readPlan()).value.revision, before.revision, '根清单的写入不使子清单版本变化')
    assert.equal((await callTool(firstWorker, 'task_status', { items: list })).isError, false)
    assert.equal((await readPlan()).value.revision, before.revision, '重复清单不追加根上下文')
    assert.equal(firstWorker.ctx.tools.get('agent_create', firstWorker), undefined)
    const managed = await callTool(agent,'agent_query',{detail:true})
    const item = managed.value?.results.find(row=>row.card_id===card.id)
    assert.match(item?.task_id,/^T\d+$/,JSON.stringify(managed))
    const guide = await callTool(agent, 'agent_guide', {target:item.task_id, message:'先验证定义，再核查边界'})
    assert.equal(guide.value?.delivery, 'next_step', JSON.stringify(guide))
    assert.equal((await research({ action: 'read', id: card.id })).value.revision, card.revision, '研究期间旧结果继续可读')
    const simultaneous = await fetch(origin + '/api/asonai-presearch/v1/operation', { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...envelope(), input: { action: 'continue', id: card.id, revision: card.revision, query: '不应并行' } }) })
    assert.equal(simultaneous.status, 422, '同一卡片只允许一次研究')
    blockHosted = false
    for (const release of [...heldHosted.values()]) release()
    const upgraded = await waitTask(upgrading.value.task.id)
    assert.equal(upgraded.status, 'completed', JSON.stringify(upgraded))
    assert.ok(receivedGuidance, '仅目标卡片的下一次实际模型请求收到根引导')
    assert.equal((await readPlan()).value.checklist.state, 'completed')
    assert.equal((await callTool(firstWorker, 'task_status', { items: list })).isError, true, '任务结束后守卫禁止写入旧任务待办；新任务单独登记工具')
    assert.equal(upgraded.card, card.id)
    assert.equal(ctx.agents.get(firstWorker.id), firstWorker, '升级直接复用同一代理和会话')
    const detailedCard = (await research({ action: 'read', id: card.id })).value
    assert.equal(detailedCard.revision, card.revision + 1)
    assert.equal((await research({ action: 'list' })).value.cards.find(item => item.id === card.id).kind, 'detailed')
    rejectHosted = true
    const failing = await research({ action: 'continue', id: card.id, revision: detailedCard.revision, query: '失败后按原方向重试' })
    assert.equal((await waitTask(failing.value.task.id)).status, 'failed')
    assert.equal((await research({ action: 'read', id: card.id })).value.revision, detailedCard.revision, '失败不覆盖旧结果')
    rejectHosted = false
    const retried = await research({ action: 'retry', id: card.id })
    assert.equal((await waitTask(retried.value.task.id)).card, card.id, '按卡片编号重试仍写同一卡片')
    assert.equal(ctx.agents.get(firstWorker.id), firstWorker)
    await writeFile(join(contexts[0].cwd, 'research-test.pdf'), 'isolated-pdf-test')
    const parsed = await research({ action: 'start', title: '文档与联网回退', query: '结合文档核查来源', files: ['research-test.pdf'], kind: 'detailed', deep: true })
    const parsedTask = await waitTask(parsed.value.task.id)
    assert.equal(parsedTask.status, 'completed', JSON.stringify(parsedTask))
    assert.equal(fileUploads, 1); assert.equal(documentCalls, 1); assert.equal(combinedRejected, 1)
    const afterParsing = await research({ action: 'list' })
    assert.equal(afterParsing.value.cards.length, 2, '文档中间阶段不发布额外卡片')
    missingHostedCitation = true
    const unverified = await research({ action: 'start', title: '缺少核验来源', query: '核查一个当前事实' })
    const unverifiedTask = await waitTask(unverified.value.task.id)
    assert.equal(unverifiedTask.status, 'failed', '无来源的快速回答不能冒充已核实事实卡')
    assert.equal(unverifiedTask.error_code, 'search_not_used')
    assert.match(unverifiedTask.error, /未取得可核验/u)
    assert.equal((await research({ action: 'list' })).value.cards.length, 2, '无来源结果不发布卡片')
    missingHostedCitation = false
    missingSummary = true
    const withoutSummary = await research({ action: 'start', title: '缺少摘要', query: '核查摘要发布规则' })
    const withoutSummaryTask = await waitTask(withoutSummary.value.task.id)
    assert.equal(withoutSummaryTask.status, 'failed', '有来源但缺少摘要也不能发布')
    assert.match(withoutSummaryTask.error, /summary|纠正预算/u)
    assert.equal((await research({ action: 'list' })).value.cards.length, 2)
    missingSummary = false
    const rootTimed = await executeTool(agent.ctx.tools, { callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal,
      name: 'agent_create', arguments: { type: 'presearch', name: '根代理超时收尾测试', message: '根代理超时收尾测试' }, agent })
    assert.equal(rootTimed.isError, false, JSON.stringify(rootTimed))
    const rootTimedTask = await waitTask((await nativeResearch(rootTimed.value)).id)
    assert.equal(rootTimedTask.status, 'completed', JSON.stringify(rootTimedTask))
    assert.equal(rootTimedTask.search_timed_out, true)
    const rootTimedCard = (await research({ action: 'read', id: rootTimedTask.card })).value
    assert.match(rootTimedCard.body, /5分钟搜索上限/u)
    assert.doesNotMatch(rootTimedCard.body, /未完成草稿/u, '原始半成品不能拼进最终卡片')
    const autonomous = await createFromRoot({ action: 'start', title: '自主续研超时收尾测试', query: '自主续研超时收尾测试' })
    assert.equal(autonomous.isError, false, JSON.stringify(autonomous))
    const delegatedTimed = await nativeResearch(autonomous.value)
    assert.ok(delegatedTimed, '根通过正式委派工具创建搜索任务')
    const delegatedTimedTask = await waitTask(delegatedTimed.id)
    assert.equal(delegatedTimedTask.status, 'completed', JSON.stringify(delegatedTimedTask))
    assert.equal(delegatedTimedTask.search_timed_out, true)
    assert.equal(finalizationCalls, 2, '内部操作和根委派的搜索均只执行一次断网收尾')
    assert.equal(timedStreamsCancelled, 2, '原始托管流都已停止')
    const emptyTimed = await research({ action: 'start', title: '无资料超时收尾测试', query: '无资料超时收尾测试' })
    const emptyTimedTask = await waitTask(emptyTimed.value.task.id)
    assert.equal(emptyTimedTask.status, 'failed', JSON.stringify(emptyTimedTask))
    assert.equal(emptyTimedTask.search_timed_out, true)
    assert.equal((await research({ action: 'list' })).value.cards.some(item => item.id === emptyTimedTask.card), false)
    assert.match(emptyTimedTask.report.summary, /未获得足以核验/u)
    assert.equal(emptyTimedTask.report.body, '', '失败说明无需强造额外正文')
    assert.equal(finalizationCalls, 2, '完全没有证据时不额外调用模型按记忆编写')
    assert.equal(timedStreamsCancelled, 3)
    const closingFailed = await research({ action: 'start', title: '收尾失败超时收尾测试', query: '收尾失败超时收尾测试' })
    const closingFailedTask = await waitTask(closingFailed.value.task.id)
    assert.equal(closingFailedTask.status, 'failed', JSON.stringify(closingFailedTask))
    assert.equal((await research({ action: 'list' })).value.cards.some(item => item.id === closingFailedTask.card), false)
    assert.match(closingFailedTask.report.body, /断网整理未能完整结束/u)
    assert.match(closingFailedTask.report.body, /https:\/\/example\.com/u, '收尾服务失败仍保留已取得来源，不发布未完成草稿')
    assert.equal(finalizationCalls, 3, '收尾失败不暗中重试付费请求')
    assert.equal(timedStreamsCancelled, 4)
    const detailedTimed = await research({ action: 'start', title: '详细无时限测试', query: '详细无时限测试', first: '详细无时限测试优先项', kind: 'detailed', deep: true })
    const detailedTimedTask = await waitTask(detailedTimed.value.task.id)
    assert.equal(detailedTimedTask.status, 'completed', JSON.stringify(detailedTimedTask))
    assert.equal(detailedTimedTask.published_revision, 1)
    assert.ok(received.some(entry => entry.path.endsWith('/root.trigger') && entry.body.source === 'research_stage'))
    assert.equal(statusResearchSteps, 7, '第六步补交并同步执行本地查询，第七步提交结果')
    const rows = (await api(prefix+'checklist.read', envelope())).entries
    const detailedList = await api(prefix+'checklist.read', {...envelope(), id:rows.find(item => item.run === detailedTimedTask.id).id})
    assert.equal(detailedList.checklist.summary, '已取得检索资料')
    assert.equal(detailedList.checklist.state, 'completed')
    assert.notEqual(detailedTimedTask.search_timed_out, true, '详细调研须正常完成')
    assert.equal(timedStreamsCancelled, 4, '详细调研未被强制取消')
    assert.equal(finalizationCalls, 3)
    const suspended = await research({ action: 'start', title: '详细维护暂停测试', query: '详细维护暂停测试', kind: 'detailed' })
    const suspendedJob = await waitTask(suspended.value.task.id)
    assert.equal(suspendedJob.status,'completed',JSON.stringify(suspendedJob))
    assert.equal(pausedResearchSteps,8,'连续缺少进度也应进入正常结果提交')
    assert.equal(suspendedJob.id,suspended.value.task.id)
    assert.notEqual(suspendedJob.search_timed_out,true)
    assert.equal(suspendedJob.error,'')
    blockHosted = true
    const queued = []
    for (let i = 0; i < 7; i++) queued.push((await research({ action: 'start', title: `队列${i}`, query: `问题${i}` })).value.task.id)
    for (let i = 0; heldHosted.size < 5 && i < 100; i++) await new Promise(resolveWait => setTimeout(resolveWait, 20))
    assert.equal(heldHosted.size, 5, '研究同时最多5个官方请求')
    const statuses = (await research({ action: 'status' })).value.tasks.filter(task => queued.includes(task.id))
    assert.equal(statuses.filter(task => task.status === 'queued').length, 2, '余项进入FIFO（先进先出）队列')
    assert.equal((await api(prefix + 'session.state', envelope())).ready_for_handoff, true, '私有研究不阻塞根会话静默交接')
    await research({ action: 'cancel', id: queued[0] })
    assert.equal((await waitTask(queued[0])).status, 'cancelled')
    const retryOverride = await fetch(origin + '/api/asonai-presearch/v1/operation', { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...envelope(), input: { action: 'retry', id: queued[0], query: '改变研究范围' } }) })
    assert.equal(retryOverride.status, 422, '重试参数不能被静默忽略，改要求必须显式新建')
    assert.match((await retryOverride.json()).message, /只接受/u)
    blockHosted = false
    for (const release of [...heldHosted.values()]) release()
    const completed = await Promise.all(queued.slice(1).map(waitTask))
    assert.ok(completed.every(task => task.status === 'completed'), JSON.stringify(completed))
    assert.equal(finalizationCalls, 3, '用户主动取消不触发断网收尾')
    assert.equal(requests, 0, '批量研究完成也不唤醒主语音或根代理')
    assert.equal(ctx.agents.get(firstWorker.id), undefined, '较早空闲代理已由模块回收')
    const beforeResume = (await research({ action: 'read', id: card.id })).value
    const resumed = await research({ action: 'continue', id: card.id, revision: beforeResume.revision, query: '句柄回收后在原会话继续' })
    const resumedTask = await waitTask(resumed.value.task.id)
    assert.equal(resumedTask.status, 'completed', JSON.stringify(resumedTask))
    const resumedWorker = ctx.agents.get(firstWorker.id)
    assert.ok(resumedWorker, '回收后使用原有持久会话恢复代理')
    assert.notEqual(resumedWorker, firstWorker)
    assert.equal(resumedWorker.options.subagentDepth, 1, '空闲句柄回收后恢复原卡片代理深度')
    await researchCompaction.verify(agent, resumedWorker, card.id, research, waitTask,
      () => api(prefix + 'session.compact', { ...envelope(), mode: 'idle' }))
    await researchCompaction.verifyManual(agent, resumedWorker, () => api(prefix + 'session.compact', { ...envelope(), mode: 'manual' }))
    console.log('RESEARCH_SESSION_COMPACTION_PASSED')
    researchTree = await ctx.subagents.listDescendants(agent.id)
    assert.equal(researchTree.filter(entry => entry.id === firstWorker.id).length, 1, '恢复不重复插入原生子代理目录')
    assert.equal(resumedWorker.session.snapshotEvents().filter(event => event.type === 'subagent/descriptor').length, 1)
    const { DatabaseSync } = await import('node:sqlite')
    const bindingDb = new DatabaseSync(join(process.env.DSH_HOME, 'storages/asonai-presearch.sqlite'), { readOnly: true })
    let sourceSession
    try { sourceSession = JSON.parse(bindingDb.prepare('SELECT data FROM state WHERE key=?').get(`card-binding:${parsedTask.card}`).data).session }
    finally { bindingDb.close() }
    workerMerge = { source: parsedTask.card, step: 0 }
    const merging = await research({ action: 'start', title: '已有卡片合并验证', query: '已有卡片合并验证' })
    const mergedTask = await waitTask(merging.value.task.id)
    assert.equal(mergedTask.status, 'completed', JSON.stringify(mergedTask))
    assert.equal(workerMerge.step, 4, '真实代理循环执行列表、读取和合并四次卡片工具调用')
    const mergedWorker = ctx.agents.list().find(child => child.session.snapshotEvents().some(event => event.type === 'tool/result'
      && JSON.stringify(event.data).includes('staged')))
    assert.ok(mergedWorker, '合并经过正式工具入口并记录暂存回执')
    assert.equal((await research({ action: 'read', id: parsedTask.card })).value.archived, true)
    for (let i = 0; !ctx.workspaceRegistry.archivedSessionIds.includes(sourceSession) && i < 100; i++) await new Promise(resolveWait => setTimeout(resolveWait, 20))
    assert.ok(ctx.workspaceRegistry.archivedSessionIds.includes(sourceSession), '来源卡片背后的正式 DSH 会话同步归档')
    assert.equal(ctx.agents.get(sourceSession), undefined)
    assert.equal(mergedTask.card, merging.value.task.card, '初次研究就可合并，但保持自身预留卡片编号')
    const repeatedSource = (await research({ action: 'create', title: '另一次研究来源', summary: '独立合并摘要', body: '独立合并事实', kind: 'wiki' })).value.card
    workerMerge = { source: repeatedSource.id, step: 0 }
    const repeated = await research({ action: 'start', title: '另一张已有卡片合并验证', query: '另一张已有卡片合并验证' })
    assert.equal((await waitTask(repeated.value.task.id)).status, 'completed')
    assert.equal((await research({ action: 'read', id: repeatedSource.id })).value.archived, true, '不同任务即使返回相同工具调用编号，也不混用幂等记录')
    const docSource = (await research({ action: 'create', title: '文档阶段来源', summary: '文档阶段摘要', body: '文档阶段覆盖事实', kind: 'wiki' })).value.card
    const webSource = (await research({ action: 'create', title: '联网阶段来源', summary: '联网阶段摘要', body: '联网阶段覆盖事实', kind: 'wiki' })).value.card
    workerMerge = { stages: { documents: { source: docSource.id, step: 0 }, web: { source: webSource.id, step: 0 } } }
    const fallback = await research({ action: 'start', title: '跨阶段已有卡片合并验证', query: '跨阶段已有卡片合并验证', files: ['research-test.pdf'], kind: 'detailed', effort: 'high' })
    const fallbackTask = await waitTask(fallback.value.task.id)
    assert.equal(fallbackTask.status, 'completed', JSON.stringify(fallbackTask))
    assert.equal(fallbackTask.effort, 'low')
    assert.deepEqual(Object.values(workerMerge.stages).map(plan => plan.step), [4, 4], '文档与联网阶段均实际执行查询、读取和合并')
    for (const source of [docSource, webSource]) assert.equal((await research({ action: 'read', id: source.id })).value.archived, true)
    workerMerge = undefined
  }
  assert.equal((await api(prefix + 'wake', { ...envelope(), activation_id: 'activation-test', context_revision: 0 })).result, 'accepted')
  await agent.whenIdle()
  assert.equal(requests, 1)
  await settleTerminalDeliveries(ctx, agent)
  assert.ok(received.some(value => value.body.event?.text === '组合测试完成'))
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.equal(end.data.reason.kind, 'completed')
  const { readSessionTelemetry, telemetrySnapshot } = await import(pathToFileURL(join(installed, 'lib/bridge/observer.js')).href)
  const cached = ctx.sessionProjections.getProjections(agent.session, ['contextPressure', 'tokenUsage'])
  assert.ok(cached?.values.contextPressure && cached.values.tokenUsage,
    '实际宿主预设应已注册并维护上下文压力和用量投影')
  const rootBudget = ctx.sessionProjections.getProjections(agent.session, ['voiceBudget']).values.voiceBudget
  assert.deepEqual(rootBudget, { session: agent.id, role: 'root', tokens: 300000 })
  const telemetryBinding = { handle: { agent } }
  const telemetry = readSessionTelemetry(telemetryBinding, ctx.sessionProjections)
  assert.equal(telemetry.provider_usage_scope, 'session')
  assert.equal(cached.values.tokenUsage.uncachedInputTokens, 120)
  assert.equal(telemetry.provider_input_tokens, 210)
  assert.equal(telemetry.provider_cached_tokens, 80)
  assert.equal(telemetry.provider_output_tokens, 9)
  assert.equal(telemetry.provider_cached_tokens, cached.values.tokenUsage.cacheReadTokens)
  assert.equal(telemetry.provider_output_tokens, cached.values.tokenUsage.outputTokens)
  const originalEvents = agent.session.snapshotEvents
  const originalMeasure = ctx.tokenMeter.measure
  try {
    agent.session.snapshotEvents = () => { throw Error('遥测不能重新遍历历史') }
    ctx.tokenMeter.measure = () => { throw Error('遥测不能同步测量上下文') }
    assert.deepEqual(readSessionTelemetry(telemetryBinding, ctx.sessionProjections), telemetry)
    assert.deepEqual(readSessionTelemetry(telemetryBinding), {})
  } finally {
    agent.session.snapshotEvents = originalEvents
    ctx.tokenMeter.measure = originalMeasure
  }
  // 同一真实注册表没有该对象的缓存时，应保持缺失，不触发初始化扫描。
  const uncached = { snapshotEvents() { throw Error('缓存未就绪也不能读取历史') } }
  assert.equal(telemetrySnapshot(uncached, ctx.sessionProjections), undefined)
  assert.deepEqual(readSessionTelemetry({ handle: { agent: { session: uncached } } }, ctx.sessionProjections), {})
  console.log('REAL_CACHED_TELEMETRY_PASSED')
  const task = await api('/api/asonai-wake/v1/tasks', { when: '1h', text: '保留的任务', creation_source: 'manual' })
  assert.equal(task.status, 'pending')
  assert.equal((await api('/api/asonai-wake/v1/tasks')).tasks.length, 1)
  assert.equal((await api(prefix + 'session.retire', envelope())).result, 'accepted', '根代理取消、持久化与回调释放后确认解绑')
  if (researchEnabled) assert.equal(ctx.agents.list().filter(child => researchChildOf(child.id, agent)).length, 0, '退役先释放监控与研究分支')
  const activities = received.filter(value => value.path.endsWith('/shadow.activity')).map(value => value.body)
  assert.ok(activities.every((value, index) => index === 0 || value.action_seq > activities[index - 1].action_seq), '真实加载器中的活动及状态回调按序发送')
  assert.equal(activities.filter(value => value.activity?.delta).map(value => value.activity.delta).join(''), '正在分析当前任务')
  assert.deepEqual(activities.filter(value => value.activity?.stream === 'tool').map(value => value.activity.tool_status), ['running', 'completed'])
  assert.equal(activities.at(-1).state, 'idle')
  assert.equal(JSON.stringify(activities).includes('组合测试完成'), true, '可展开的工具参数和结果正文进入实时轨迹')
  assert.equal((await api(prefix + 'session.retire', envelope())).result, 'duplicate', '重复解绑保持幂等')
  // 稳定语音通道沿用真实 Agent（执行代理）及 Session（会话），重置只改变持久模型上下文。
  const persistent = extra => ({ protocol_version: '2.0', control_generation: 0, request_id: randomUUID(),
    voice_session_id: 'voice-persistent', dsh_session_id: 'dsh-persistent-test', epoch: 1, ...extra })
  await api(prefix + 'session.open', persistent())
  let persistentAgent = ctx.agents.get('dsh-persistent-test')
  const ordinaryChild = await persistentAgent.ctx.agents.create({ sessionId: 'dsh-reset-ordinary-child',
    meta: { cwd: temporary, parentSession: persistentAgent.id, origin: 'subagent' }, agentOptions: persistentAgent.options })
  ordinaryChild.agent.session.append('subagent/descriptor', { version: 1, mode: 'continuable', provider: 'reset-test', label: '重置子代理' })
  persistentAgent.session.append('subagent/catalog', { version: 1, childId: ordinaryChild.agent.id,
    childCreatedAt: ordinaryChild.agent.session.header.createdAt, mode: 'continuable', label: '重置子代理' })
  const privateChild = await ctx.agents.create({ sessionId: 'dsh-reset-plugin-owned-child',
    meta: { cwd: temporary, parentSession: persistentAgent.id, origin: 'subagent' }, agentOptions: persistentAgent.options })
  persistentAgent.session.append('user/message', { id: 'persistent-old-message', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '重置前的真实历史标记' }] }, { surfaceOp: 'append' })
  let resetCard
  if (researchEnabled) {
    const started = (await api('/api/asonai-presearch/v1/operation', { ...persistent(), input: {
      action: 'start', title: '重置前卡片', query: '核查重置前的独立事实',
    } })).value.task
    for (let attempt = 0; attempt < 150; attempt++) {
      const task = (await api('/api/asonai-presearch/v1/operation', { ...persistent(), input: { action: 'status', id: started.id } })).value.task
      if (task.status === 'completed') break
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
    }
    resetCard = ctx.agents.list().find(child => researchChildOf(child.id, persistentAgent)
      && child.options.provider === 'voice-presearch-deepseek')
    assert.ok(resetCard, '重置前创建真实根下卡片会话')
    resetCard.session.append('user/message', { id: 'card-old-message', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '卡片重置前的旧对话标记' }] }, { surfaceOp: 'append' })
    resetCard.inject({ id: 'card-old-inbox', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '卡片旧代次未领取输入' }] })
  }
  let settleBackground, backgroundCancelled = false
  const backgroundDone = new Promise(resolveDone => { settleBackground = resolveDone })
  ctx.jobs.start({ kind: 'bash', label: '上下文重置结算测试', owner: persistentAgent.id, outputLimitBytes: 1024,
    run: () => ({ done: backgroundDone, cancel() { backgroundCancelled = true; settleBackground({ status: 'killed' }) } }) })
  assert.equal((await api(prefix + 'session.state', persistent())).ready_for_handoff, false, '后台作业尚未结束时不进行静默交接')
  await api(prefix + 'session.cancel', persistent({ release_runtime: true }))
  assert.equal(ctx.agents.get(ordinaryChild.agent.id), undefined, '归档前释放普通子代理的执行作用域')
  assert.ok(ctx.workspaceRegistry.archivedSessionIds.includes(ordinaryChild.agent.id), '旧普通子会话归档后不能带旧上下文接续新根')
  assert.equal(ctx.agents.get(privateChild.agent.id), privateChild.agent, '其他插件独立作用域不随根重建销毁')
  assert.ok(backgroundCancelled, '归档前结算旧执行作用域的后台作业')
  assert.equal(ctx.jobs.list('dsh-persistent-test').filter(job => job.owner === 'dsh-persistent-test').length, 0)
  const preparedAgent = ctx.agents.get('dsh-persistent-test')
  preparedAgent.followup({ id: 'late-old-notice', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '归档准备期间的旧通知' }] })
  await preparedAgent.whenIdle()
  assert.equal(requests, 1, '归档准备期间的迟到通知不能启动旧上下文推理')
  await api(prefix + 'session.export', persistent({ export_id: 'persistent-previous-segment' }))
  const reset = persistent({ target_voice_session_id: 'voice-persistent-next', target_epoch: 2 })
  assert.equal((await api(prefix + 'session.reset', reset)).result, 'accepted')
  persistentAgent = ctx.agents.get('dsh-persistent-test')
  assert.equal(persistentAgent.id, 'dsh-persistent-test', '释放旧执行作用域后仍恢复同一持久会话编号')
  assert.ok(ctx.agents.get(privateChild.agent.id) === privateChild.agent, '插件自有独立代理仍由原所有者持有')
  await privateChild.dispose()
  assert.ok(!JSON.stringify(persistentAgent.session.deriveMessages()).includes('重置前的真实历史标记'))
  assert.ok(JSON.stringify(persistentAgent.session.snapshotEvents()).includes('重置前的真实历史标记'))
  persistentAgent.session.append('user/message', { id: 'new-wake-context', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '新代次任务参考' }] }, { surfaceOp: 'append' })
  const taskTool = (name, args) => executeTool(persistentAgent.ctx.tools, {
    callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal,
    name, arguments: args, agent: persistentAgent,
  })
  const wakeReferenceTask = await taskTool('schedule_wake', { when: '1h', target: 'shadow_agent', text: '冻结新代次' })
  assert.equal(wakeReferenceTask.isError, false)
  const frozen = await taskTool('read_wake_reference', { task_id: wakeReferenceTask.value.id })
  assert.equal(frozen.isError, false)
  assert.match(frozen.value.reference, /新代次任务参考/u)
  assert.doesNotMatch(frozen.value.reference, /重置前的真实历史标记/u)
  if (resetCard) {
    assert.ok(ctx.agents.get(resetCard.id) === resetCard, '重置保留卡片持久身份和树')
    assert.equal(resetCard.inbox.nextTurn.length + resetCard.inbox.nextStep.length, 0)
    assert.doesNotMatch(JSON.stringify(resetCard.session.deriveMessages()), /卡片重置前的旧对话标记|卡片旧代次未领取输入/u)
    assert.match(JSON.stringify(resetCard.session.snapshotEvents()), /卡片重置前的旧对话标记/u)
    resetCard.session.append('user/message', { id: 'card-new-message', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '卡片新代次已同步标记' }] }, { surfaceOp: 'append' })
  }
  assert.equal((await api(prefix + 'session.reset', reset)).result, 'duplicate')
  if (resetCard) assert.match(JSON.stringify(resetCard.session.deriveMessages()), /卡片新代次已同步标记/u)
  const next = extra => persistent({ voice_session_id: 'voice-persistent-next', epoch: 2, ...extra })
  assert.equal(monitorCalls, 0, '根重置及卡片恢复均不创建独立监控模型')
  const segment = await api(prefix + 'session.export', next({ export_id: 'persistent-segment' }))
  assert.ok(segment.record_start > 0)
  assert.ok(!JSON.stringify(segment.records).includes('重置前的真实历史标记'))
  assert.equal(requests, 1, '上下文维护不自动重放模型动作')
  await api(prefix + 'wake', next({ activation_id: 'persistent-next-activation', context_revision: 0 }))
  await persistentAgent.whenIdle()
  await settleTerminalDeliveries(ctx, persistentAgent)
  assert.equal(requests, 2, '同会话重置后可正常处理下一次显式请求')
  assert.ok(received.some(value => value.body.epoch === 2 && value.body.event?.text === '组合测试完成'))
  await ctx.workspaceRegistry.archiveSession('dsh-persistent-test')
  const archivedResponse = await fetch(origin + prefix + 'session.state', { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(next()) })
  assert.equal(archivedResponse.status, 404)
  assert.equal((await archivedResponse.json()).reason, 'session_archived')
  await api(prefix + 'session.open', next({ dsh_session_id: 'dsh-persistent-replacement' }))
  assert.ok(ctx.workspaceRegistry.archivedSessionIds.includes('dsh-persistent-test'), '替代绑定不恢复原生归档')
  assert.equal(requests, 2, '替代绑定不自动重放模型动作')
  const entries = []
  function walk(tree) { for (const entry of Object.values(tree.store)) { entries.push(entry); if (entry.subtree) walk(entry.subtree) } }
  walk(ctx.loader)
  const disableEntries = async (...targets) => {
    const fibers = targets.map(entry => entry.fiber)
    for (const entry of targets) {
      const row = `- id: ${entry.options.id}\n`
      const disabled = row + '  disabled: true\n'
      profilePatch = profilePatch.includes(row) ? profilePatch.replace(row, disabled) : profilePatch + disabled
    }
    // 通过正式配置关闭组件，热重载也会保持相同的禁用状态。
    await writeFile(profilePatchPath, profilePatch)
    for (let attempt = 0; attempt < 240 && targets.some(entry => !entry.disabled); attempt++) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25))
    }
    assert.ok(targets.every(entry => entry.disabled), '加载器未应用组件禁用配置')
    await Promise.all(fibers.map(fiber => fiber.await()))
  }
  for (const id of ['asonai-device-control', 'asonai-shadow-bridge', 'asonai-wake-tasks', 'asonai-presearch', 'preset-shadow-agent']) {
    assert.equal(entries.filter(entry => entry.options.id === id || entry.id === id).length, 1, `${id} 只加载一次`)
  }
  if (researchEnabled) {
    const presearch = entries.find(entry => entry.options.id === 'asonai-presearch' || entry.id === 'asonai-presearch')
    const envelopeNext = () => next({ dsh_session_id: 'dsh-persistent-replacement' })
    const research = input => api('/api/asonai-presearch/v1/operation', { ...envelopeNext(), input })
    blockHosted = true
    const queued = []
    for (let i = 0; i < 6; i++) queued.push((await research({ action: 'start', title: `关闭测试${i}`, query: `保留要求${i}` })).value.task.id)
    for (let i = 0; heldHosted.size < 5 && i < 100; i++) await new Promise(resolveWait => setTimeout(resolveWait, 20))
    assert.equal(heldHosted.size, 5)
    const callsBeforeClose = hostedCalls
    const presearchFiber = presearch.fiber
    const setting = ctx.settings.describe().find(entry => entry.ns === 'asonai-presearch')
    assert.equal(setting, undefined, '原监控开关已从正式设置目录移除')
    await disableEntries(presearch)
    for (let attempt = 0; attempt < 150 && (heldHosted.size || ctx.agents.list().some(child => researchChildOf(child.id, ctx.agents.get('dsh-persistent-replacement')))); attempt++) {
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
    }
    assert.equal(heldHosted.size, 0, '关闭独立模块取消所有已开始的托管请求')
    const root = ctx.agents.get('dsh-persistent-replacement')
    assert.ok(root, '单独关闭模块保留普通根会话')
    assert.equal(ctx.agents.list().filter(agent => researchChildOf(agent.id, root)).length, 0)
    const { DatabaseSync } = await import('node:sqlite')
    const database = new DatabaseSync(join(process.env.DSH_HOME, 'storages/asonai-presearch.sqlite'), { readOnly: true })
    try {
      const jobs = database.prepare('SELECT data FROM jobs').all().map(row => JSON.parse(row.data)).filter(job => queued.includes(job.id))
      assert.equal(jobs.filter(job => job.status === 'interrupted').length, 5)
      assert.equal(jobs.filter(job => job.status === 'paused').length, 1)
      assert.ok(database.prepare('SELECT COUNT(*) AS count FROM cards').get().count >= 8, '关闭模块保留卡片和归档资料')
    } finally { database.close() }
    blockHosted = false
    assert.ok([401, 404].includes((await fetch(origin + '/api/asonai-presearch/v1/health', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(envelopeNext()),
    })).status))
    assert.ok(received.some(entry => entry.path.endsWith('/research.catalog.publish') && entry.body.catalog.enabled === false))
    profilePatch = profilePatch.replace('- id: asonai-presearch\n  disabled: true\n', '- id: asonai-presearch\n')
    await writeFile(profilePatchPath, profilePatch)
    for (let attempt = 0; attempt < 150 && (presearch.disabled || presearch.fiber === presearchFiber); attempt++) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25))
    }
    assert.notEqual(presearch.fiber, presearchFiber, '组件卸载后重新加载使用新的自有资源')
    let healthy = false
    for (let attempt = 0; attempt < 150; attempt++) {
      const response = await fetch(origin + '/api/asonai-presearch/v1/health', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(envelopeNext()),
      })
      if (response.ok && response.headers.get('content-type')?.includes('application/json')
        && (await response.json()).enabled === true) { healthy = true; break }
      await new Promise(resolveWait => setTimeout(resolveWait, 25))
    }
    assert.equal(healthy, true, '等待新组件正式注册路由并完成上下文订阅')
    {
      let jobs = []
      for (let i = 0; i < 150; i++) {
        jobs = (await research({ action: 'status' })).value.tasks.filter(task => queued.includes(task.id))
        if (jobs.filter(job => job.status === 'completed').length === 1) break
        await new Promise(resolveWait => setTimeout(resolveWait, 30))
      }
      assert.equal(jobs.filter(job => job.status === 'interrupted').length, 5, '重新启用不重跑已接受的中断请求')
      assert.equal(jobs.filter(job => job.status === 'completed').length, 1, '重新启用只恢复原排队任务')
      assert.equal(hostedCalls, callsBeforeClose + 1, '恢复的任务采用同轮低强度，不追加卡片处理阶段')
    }
    assert.equal(monitorCalls, 0, '恢复、重启与研究收尾均不得启动独立监控模型')
    assert.ok(!received.some(entry => entry.path.endsWith('/research.context.read')), '旧监控快照不参与当前研究')
    console.log('RESEARCH_ROOT_OWNERSHIP_PASSED')
  }
  if (!researchEnabled) {
    const approvalEnvelope = extra => ({ ...envelope(), dsh_session_id: 'dsh-approval-test', voice_session_id: 'voice-approval-test', ...extra })
    const activation = { activation_id: 'test-native-approval', context_revision: 0 }
    await api(prefix + 'session.open', approvalEnvelope())
    const approvalAgent = ctx.agents.get('dsh-approval-test')
    assert.match(ctx.tools.get('write', approvalAgent).description, /命令及文件沙箱/u)
    const windowsShell = process.platform === 'win32'
    assert.equal(ctx.tools.get('bash', approvalAgent), undefined, '项目预设默认关闭 Bash')
    if (windowsShell) assert.match(ctx.tools.get('pwsh', approvalAgent).description, /命令及文件沙箱/u)
    else assert.equal(ctx.tools.get('pwsh', approvalAgent), undefined)
    assert.match(ctx.tools.get('edit', approvalAgent).description, /命令及文件沙箱/u)
    const sandbox = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-sandbox-policy')).href)
    sandbox.setSandboxMode(approvalAgent.session, 'workspace-write')
    ctx.approval.setPolicy(approvalAgent, 'ask')
    const dir = ctx.workingDirectory.get(approvalAgent.session)
    const denyWorkspaceLabel = windowsShell && process.env.TEST_DENY_WORKSPACE_LABEL === '1'
    if (windowsShell) {
      assert.equal(await realpath(dir), await realpath(join(temporary, 'workspace')))
      // 只调整本轮工作目录和独占的沙箱临时目录。WO（写入完整性标签所需的对象权限）不赋予管理员身份。
      const shellTemp = join(temporary, 'shell-temp')
      await mkdir(shellTemp)
      const system32 = join(process.env.SystemRoot, 'System32')
      const options = { windowsHide: true, encoding: 'utf8' }
      const identity = execFileSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
      const sid = /"(S-1-[\d-]+)"\s*$/u.exec(identity)?.[1]
      assert.ok(sid, '须取得当前测试进程账户的安全标识')
      const icacls = join(system32, 'icacls.exe')
      execFileSync(icacls, [shellTemp, '/grant', `*${sid}:(OI)(CI)(WO)`], options)
      execFileSync(icacls, [dir, denyWorkspaceLabel ? '/deny' : '/grant', `*${sid}:(WO)`], options)
      process.env.TEMP = shellTemp
      process.env.TMP = shellTemp
    }
    const childActivation = await ctx.subagents.startActivation({ provider: 'spawn', parent: approvalAgent,
      childId: 'dsh-approval-child', name: 'approval-child', label: 'Isolated approval inheritance',
      cwd: dir, agentPreset: 'standard', agentOptions: { provider: 'mock', model: 'mock' },
      prompt: [{ type: 'text', text: 'Wait for cancellation of this isolated approval probe.' }],
      signal: new AbortController().signal, delivery: 'caller' })
    void childActivation.result.catch(() => undefined)
    try {
      const child = ctx.agents.get(childActivation.childId)
      assert.ok(child, '官方子代理应在登记后可查')
      assert.deepEqual(ctx.sessionProjections.getProjections(child.session, ['voiceBudget']).values.voiceBudget,
        { session: child.id, role: 'delegate', tokens: 300000 })
      const childInput = await child.ctx.systemPrompt.assemble(assembleContextFor(child))
      assert.ok(!childInput.tools.some(tool => ['write', 'edit', 'pwsh', 'bash'].includes(tool.name)))
      const deniedFile = join(dir, 'child-must-not-write.txt')
      const denied = await executeTool(child.ctx.tools, { name: 'write', arguments: { file_path: deniedFile, content: 'FORBIDDEN' },
        agent: child, callId: llm.ToolCallId(randomUUID()), signal: new AbortController().signal })
      assert.equal(denied.isError, true)
      await assert.rejects(readFile(deniedFile))
      // 创建回执先于首个模型步骤，等隔离用例的首次压缩回调后检查实际配置。
      for (let i = 0; !invoked.has(child) && i < 120; i++) await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(invoked.get(child)?.rootContextTokens, 300000,
        '普通委派的首步应使用根预算：' + JSON.stringify(child.session.snapshotEvents().slice(-6).map(e => e.type)))
    } finally {
      await childActivation.dispose()
    }
    const writePath = join(dir, 'async-approval-write.txt')
    const editPath = join(dir, 'async-approval-edit.txt')
    const approvedEditPath = join(dir, 'async-approval-edit-allowed.txt')
    const independentPath = join(dir, 'async-approval-read.txt')
    await writeFile(editPath, 'EDIT_BEFORE', 'utf8')
    await writeFile(approvedEditPath, 'EDIT_ORIGINAL', 'utf8')
    await writeFile(independentPath, 'INDEPENDENT_WHILE_APPROVAL_PENDING', 'utf8')
    const permissions = { sandbox_permissions: 'danger-full-access', justification: '隔离测试中的工作区外单次权限确认' }
    approvalProbe = { steps: 0, independentPath, approvedEditPath, calls: [
      ['write', { file_path: writePath, content: 'APPROVED_WRITE' }],
      ['edit', { file_path: editPath, old_string: 'EDIT_BEFORE', new_string: 'EDIT_AFTER', ...permissions }],
      ['edit', { file_path: approvedEditPath, old_string: 'EDIT_ORIGINAL', new_string: 'EDIT_APPROVED' }],
      ...(windowsShell ? [['pwsh', { command: "Set-Content -LiteralPath './async-approval-shell.txt' -Value 'APPROVED_SHELL' -Encoding ascii -ErrorAction Stop; Write-Output APPROVED_SHELL",
        description: 'Print the isolated probe result' }]] : []),
    ] }
    const until = async (predicate, reason) => {
      for (let i = 0; i < 240; i++) {
        if (predicate()) return
        await new Promise(resolveWait => setTimeout(resolveWait, 25))
      }
      throw new Error(reason + ' ' + JSON.stringify(approvalAgent.session.snapshotEvents().slice(-10)))
    }
    await api(prefix + 'wake', approvalEnvelope(activation))
    const pending = () => received.filter(value => value.body.activation_id === activation.activation_id
      && value.body.activity?.stream === 'approval' && value.body.activity.phase === 'started').map(value => value.body.activity)
    await until(()=>approvalProbe.steps>=3 && approvalAgent.status==='idle','直接执行未结算')
    const history = JSON.stringify(approvalAgent.session.snapshotEvents())
    assert.match(history,/INDEPENDENT_WHILE_APPROVAL_PENDING/u)
    assert.equal(pending().length,0)
    assert.equal(ctx.jobs.list(approvalAgent.id).filter(job=>job.kind==='voice-approval').length,0)
    assert.equal(ctx.tools.get('approval_job_result',approvalAgent),undefined)
    assert.equal(ctx.tools.get('select_approval_additions',approvalAgent),undefined)
    assert.equal(await readFile(writePath,'utf8'),'APPROVED_WRITE')
    assert.equal(await readFile(editPath,'utf8'),'EDIT_BEFORE','禁止模型通过旧扩权参数绕过工作区')
    assert.equal(await readFile(approvedEditPath,'utf8'),'EDIT_APPROVED')
    if (windowsShell) {
      const shellMarker=join(dir,'async-approval-shell.txt')
      if(denyWorkspaceLabel){
        assert.match(history,/workspace grant failed:.*SetNamedSecurityInfoW failed \(Win32 5\)/u)
        await assert.rejects(readFile(shellMarker),{code:'ENOENT'})
        console.log('APPROVED_SHELL_WORKSPACE_DENIED')
      }else assert.equal((await readFile(shellMarker,'ascii')).trim(),'APPROVED_SHELL')
    }
    assert.equal(approvalAgent.session.snapshotEvents().filter(event=>event.type==='approval/decided').length,0)
    await api(prefix + 'session.cancel', approvalEnvelope())
    await approvalAgent.whenIdle()
    approvalProbe = undefined
    console.log('NATIVE_ASYNC_APPROVAL_PASSED')
  }
  // 通过 Loader（加载器）正式关闭组件，验证无遗留代理或路由。
  const wake = entries.find(entry => entry.options.id === 'asonai-wake-tasks' || entry.id === 'asonai-wake-tasks')
  const bridge = entries.find(entry => entry.options.id === 'asonai-shadow-bridge' || entry.id === 'asonai-shadow-bridge')
  await disableEntries(wake, bridge)
  if (runtime) for (const id of ['tools','subagent','session-log-deepseek']) {
    assert.ok([...ctx.loader.entries()].some(row => row.options.id === id && row.disabled), '热重载仍隔离 ' + id)
  }
  assert.ok([401, 404].includes((await fetch(origin + '/api/asonai-wake/v1/tasks', { headers: { authorization: `Bearer ${token}` } })).status))
  const stored = JSON.parse(await readFile(process.env.ASONAI_DSH_TASKS_PATH, 'utf8'))
  assert.equal(stored.tasks[0].task_id, task.task_id)
  assert.equal(ctx.agents.list().length, 0, '组件卸载后已创建代理由官方所有者释放')
  const afterBridge = await fetch(origin + prefix + 'health', { headers: { authorization: `Bearer ${token}` } })
  assert.ok([401, 404].includes(afterBridge.status), '桥接卸载后入口回应 ' + afterBridge.status + ' ' + (await afterBridge.text()).slice(0, 180))
  console.log('LOADER_COMPOSITION_PASSED')
  }
} finally {
  await booted?.shutdown.shutdown(0)
  await new Promise(resolveClose => callback.close(resolveClose))
  process.chdir(repo)
  // temporary（临时根目录）来自固定前缀 mkdtemp（独占临时目录创建），从未复用用户路径。
  await rm(temporary, { recursive: true, force: true })
}
