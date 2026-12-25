import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { testBundle } from './bundle-paths.mjs'

test('浏览器安装包在会话输入区和工具历史分别渲染任务状态', async () => {
  const require = createRequire(new URL('../../../../.local/build/dsh/alpha1/source/packages/client/ui-conversation/package.json', import.meta.url))
  const { createElement } = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const views = new Map()
  const load = ({ factory }) => {
    const plugin = factory(name => name === '@deepseek-ai/dsh-client-ui-primitives/client' ? {} : require(name))
    plugin.apply({
      effect: run => run(), locale: { register() {}, bind() {} },
      uiConversation: { events: { register() {} } }, configForms: { get() {}, whileServed() {} },
      slots: { inject: (_, run) => run(), register: (entry, view) => views.set(entry.key ?? entry.id, view) },
    })
  }
  runInNewContext(await readFile(new URL('lib/client.js', testBundle), 'utf8'), { window: { __ModuleLoader__: { load } } })
  const dock = rows => renderToStaticMarkup(createElement(views.get('voice-task-status'), {
    useProjection: key => { assert.equal(key, 'voiceChecklists'); return rows },
  }))
  assert.equal(dock(null), '')
  const items = [{ status: 'waiting', content: '等待确认' }, { status: 'blocked', content: '缺少资料' }]
  const html = dock([{ role: 'root', id: 'main', summary: '正在核查', todos: [] },
    { role: 'research', id: 'child', title: '调研', todos: items }])
  assert.match(html, /根代理.*正在核查.*调研.*等待确认.*缺少资料/u)
  const history = isError => renderToStaticMarkup(createElement(views.get('task_status'), {
    block: { kind: 'tool-result', isError, call: { argsRaw: JSON.stringify({ items }) } },
  }))
  assert.match(history(false), /已确认.*等待确认/u)
  assert.match(history(true), /提交失败/u)
})

async function runLoader(env = {}) {
  const script = fileURLToPath(new URL('./fixtures/loader-run.mjs', import.meta.url))
  const child = spawn(process.execPath, [script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 80_000)
  // close（管道关闭）后再核对完成标记，避免 exit（进程退出）早于末尾输出到达。
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    assert.equal(code, 0, output)
    return output
  } finally {
    clearTimeout(timer)
  }
}

test('真实 Loader（加载器）组合：单包、预设、工具、界面及组件释放', { timeout: 90_000 }, async () => {
  const output = await runLoader({ TEST_DENY_WORKSPACE_LABEL: '0', TEST_COMPATIBILITY: '1' })
  if (process.env.ASONAI_DSH_TEST_RUNTIME && process.platform === 'win32') assert.match(output, /COMPATIBILITY_PASSED/u)
  assert.match(output, /ROOT_FIRST_CONTEXT_PASSED/u)
  assert.match(output, /NATIVE_ASYNC_APPROVAL_PASSED/u)
  assert.match(output, /REAL_CACHED_TELEMETRY_PASSED/u)
  assert.match(output, /LOADER_COMPOSITION_PASSED/u)
})

test('脚本审批通过但 Windows（操作系统）拒绝写入工作区完整性标签时，作业失败且脚本未执行',
  { skip: process.platform !== 'win32', timeout: 90_000 }, async () => {
    const output = await runLoader({ TEST_DENY_WORKSPACE_LABEL: '1' })
    assert.match(output, /APPROVED_SHELL_WORKSPACE_DENIED/u)
    assert.match(output, /LOADER_COMPOSITION_PASSED/u)
  })

test('真实 Loader（加载器）启用研究：原生研究树、托管适配、卡片提交及根退役', { timeout: 90_000 }, async () => {
  const output = await runLoader({ TEST_PRESEARCH: '1' })
  assert.match(output, /ROOT_FIRST_CONTEXT_PASSED/u)
  assert.match(output, /RESEARCH_ROOT_OWNERSHIP_PASSED/u)
  assert.match(output, /RESEARCH_SESSION_COMPACTION_PASSED/u)
  assert.match(output, /REAL_CACHED_TELEMETRY_PASSED/u)
  assert.match(output, /LOADER_COMPOSITION_PASSED/u)
})

test('真实观察子会话沿用根模型、低推理强度及独立检查点', { timeout: 90000 }, async () => {
  const output = await runLoader({ TEST_SCREEN_WORKER: '1' })
  assert.match(output, /SCREEN_WORKER_PASSED/u)
})

test('真实加载器独立验证根作业与静默摘要', { timeout: 90_000 }, async () => {
  const output = await runLoader({ TEST_MANAGED_ROOT: '1' })
  assert.match(output, /MANAGED_ROOT_JOBS_AND_COMPACTION_PASSED/u)
})

test('真实宿主第五步同批维护和业务，跨激活漏报及无效更新后提醒补报，业务不暂停', {timeout: 90_000}, async () => {
  assert.match(await runLoader({TEST_TASK_STATUS: '1'}), /TASK_STATUS_GATE_PASSED/u)
})
