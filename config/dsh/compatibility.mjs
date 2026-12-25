/** 固定宿主的兼容规则。只处理已合成的运行副本，不改任何配置文件。 */
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

// 仅处理当前网页配置档中的依赖版本切换，不接管模块加载或执行插件代码。
function metadataParent(name, parentURL, missing, home = process.env.DSH_HOME) {
  if (!home || typeof missing !== 'string') return
  const modules = join(home, 'profiles/web/node_modules')
  const store = join(modules, '.pnpm') + sep
  if (!missing.startsWith(store)) return
  try {
    const file = realpathSync.native(join(modules, name, 'package.json'))
    if (!file.startsWith(store) || !file.endsWith(sep + join('node_modules', name, 'package.json'))) return
    const url = pathToFileURL(file).href
    if (parentURL !== url && JSON.parse(readFileSync(file, 'utf8')).name === name) return url
  } catch { /* 正在卸载或清单缺失时保留原诊断。 */ }
}
const json = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8').replace(/^\uFEFF/, ''))
export const catalog = json('./plugin-compatibility.json')
export const presetTools = catalog.rules.filter(rule => rule.strategy === 'local').flatMap(rule => rule.tools ?? [])
export function createPolicy(data, version) {
  const fail = reason => { throw new Error('宿主插件兼容检查失败，' + reason) }
  if (data.schema !== 1 || data.version !== version || data.preset !== 'shadow-agent') fail('请复核宿主版本和规则格式')
  const ids = new Set(), hiddenModules = new Set(), reserved = new Set()
  const keys = new Set()
  for (const rule of data.rules) {
    if (!rule.id || ids.has(rule.id) || !rule.scope || !rule.label ||
        !['local','dispatch','blocked','coexist'].includes(rule.strategy) ||
        !Array.isArray(rule.modules) || !rule.modules.length ||
        !rule.modules.every(name => /^@deepseek-ai\/dsh-[a-z0-9-]+$/.test(name))) fail('无效规则 ' + rule.id)
    ids.add(rule.id)
    for (const field of ['settings', 'tools']) {
      if (rule[field] === undefined) continue
      if (!Array.isArray(rule[field]) || !rule[field].every(key => typeof key === 'string' && /^[a-z][a-zA-Z0-9_]*$/.test(key))) fail(rule.id)
      for (const key of rule[field]) {
        if (keys.has(key)) fail('重复配置或工具 ' + key)
        keys.add(key)
      }
    }
    if (rule.replacement && (!Object.hasOwn(data.required, rule.replacement) || !rule.entry || rule.strategy !== 'dispatch')) fail(rule.id)
    if (rule.strategy === 'blocked' || rule.replacement) {
      if (!rule.entry || reserved.has(rule.entry)) fail(rule.id)
      reserved.add(rule.entry)
      for (const name of rule.modules) hiddenModules.add(name)
    }
  }
  for (const key of ['tools','subagent','log','computer','goals','team']) if (!ids.has(key)) fail('缺少规则 ' + key)
  const hidden = name => hiddenModules.has(name)
  const required = Object.entries(data.required)
  const protectedRow = id => Object.hasOwn(data.required, id) || reserved.has(id)
  const restricted = spec => {
    if (typeof spec !== 'string') return false
    const target = spec.trim().split(/(?:^|@)npm:/).at(-1)
    return [...hiddenModules].some(name => target === name || target.startsWith(name + '@'))
  }
  const check = spec => { if (restricted(spec)) fail('该官方模块已由宿主接管或停用') }
  const singleton = new Set(required.map(([,name]) => name))
  const presetModule = data.required['preset-shadow-agent']
  const isSingleton = row => singleton.has(row.name) && (row.name !== presetModule || row.config?.id === data.preset)
  let manifestOf
  function registerResolver(resolve) { manifestOf = resolve }
  function enforce(tree, root = true, ctx) {
    const rows = []
    function visit(list, parents = []) {
      for (const row of list) {
        if (ctx && manifestOf && typeof row.name === 'string' && !row.name.startsWith('cordis:') && !hidden(row.name)) {
          // 包别名和文件入口按宿主解析出的实际名称判定。只规范受限行的运行副本，
          // 使管理清单和启用检查也能识别它，不改用户的安装声明。
          let actual
          try { actual = manifestOf(ctx, row.name, ctx.baseUrl)?.name }
          catch { /* 缺失或无效清单由宿主自身的加载诊断处理。 */ }
          if (hidden(actual)) row.name = actual
        }
        if (hidden(row.name) || (!root && isSingleton(row))) row.disabled = true
        if ((row.group || row.name === 'cordis:group' || row.name === '@deepseek-ai/cordis-plugin-group') &&
            Array.isArray(row.config)) visit(row.config, [...parents, row])
        else rows.push({row, parents})
      }
    }
    visit(tree)
    if (!root) return tree
    for (const [id, name] of required) {
      const matches = rows.filter(item => item.row.id === id)
      if (matches.length !== 1 || matches[0].row.name !== name || matches[0].parents.some(row => row.disabled)) fail('必要装配缺失或重复 ' + id)
      const target = matches[0].row
      if (target.disabled) fail('禁止停用必要装配 ' + id)
      if (id === 'preset-shadow-agent' && target.config?.id !== data.preset) fail('影子代理预设标识已变更')
      for (const {row} of rows) if (row !== target && row.name === name && isSingleton(row)) row.disabled = true
      const source = data.rules.find(rule => rule.replacement === id)
      if (!source?.settings) continue
      const original = rows.find(({row}) => row.id === source.entry && source.modules.includes(row.name))?.row
      for (const key of source.settings) {
        if (!Object.hasOwn(original?.config ?? {}, key)) continue
        target.config ??= {}
        if (!Object.hasOwn(target.config, key)) target.config[key] = original.config[key]
      }
    }
    return tree
  }
  function shadow(agent) {
    return agent?.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx) === data.preset ||
      agent?.ctx?.get?.('tools')?.isVoiceManaged?.(agent) === true
  }
  function permissionRoot(ctx, session) {
    const agent = ctx.get('agents')?.get(session.id)
    const depth = Math.max(session.header.delegationDepth ?? 0, agent?.options.subagentDepth ?? 0)
    const presets = ctx.get('agentPresets')
    return depth === 0 && !['subagent', 'side'].includes(session.header.origin)
      && (agent ? presets?.composedPreset(agent.ctx) : presets?.presetForSession(session)) === data.preset
  }
  function permissionName(ctx, session, name, service) {
    if (!permissionRoot(ctx, session)) return name
    for (const [key, approval] of [['workspace-write', 'ask'], ['danger-full-access', 'never']]) {
      const spec = service.resolve(key)
      if (spec.sandbox !== key || spec.approval !== approval) fail('语音根权限预设组合不匹配 ' + key)
    }
    return name === 'danger-full-access' ? name : 'workspace-write'
  }
  function initialPermission(ctx, session, state, fallback, service) {
    if (!permissionRoot(ctx, session)) return undefined
    const fresh = state.preset === null && state.sandbox === null && state.approval === null && !state.seeded
    const full = fresh ? fallback === 'danger-full-access' : state.preset === 'danger-full-access'
      && (state.sandbox ?? ctx.get('shell')?.sandboxMode) === 'danger-full-access'
      && (state.approval ?? ctx.get('approval')?.config.policy ?? 'ask') === 'never'
    return permissionName(ctx, session, full ? 'danger-full-access' : 'workspace-write', service)
  }
  function bundles(list) {
    return list.filter(bundle => !hidden(bundle.name)).map(bundle => ({
      ...bundle,
      rows: bundle.rows.filter(row => !hidden(row.moduleName)),
      overrides: bundle.overrides.filter(id => !reserved.has(id)),
    }))
  }
  // environmentRoots（会话登记的本机附加目录），不包含配对设备或独立主机的路径。
  return { environmentRoots: new WeakMap(), environmentListeners: new Set(), metadataParent, enforce, hidden, check, restricted, protectedRow, bundles, shadow, registerResolver, permissionRoot, permissionName, initialPermission }
}
export const policy = createPolicy(catalog, json('./runtime.lock.json').version)
