/**
 * Node.js（脚本运行环境）同步加载适配。只在项目受管宿主内处理固定官方包，
 * 不写安装文件。上游来源与许可见同目录 runtime.lock.json（版本锁）及 licenses（许可）。
 */
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { catalog } from './compatibility.mjs'

const policyURL = new URL('./compatibility.mjs', import.meta.url).href
const guard = (signature, code) => [signature, signature + '\n' + code]
const reject = 'throw new Error("项目受管装配不可修改")'
const adapters = {
  'permission-presets': [
    guard('apply(session, name, setApproval) {',
      'this.resolve(name); name = vtPolicy.permissionName(this.ctx, session, name, this);'),
    guard('pinInitialPermission(session) {',
      'const voiceState = this.permissionState(session); const voicePermission = vtPolicy.initialPermission(this.ctx, session, voiceState, this.defaultPreset, this); if (voicePermission !== undefined) { const spec = this.resolve(voicePermission); if (voiceState.preset !== voicePermission) session.append("permission/preset", { preset: voicePermission }); if (voiceState.sandbox !== spec.sandbox) setSandboxMode(session, spec.sandbox); if (voiceState.approval !== spec.approval) setApprovalPolicy(session, spec.approval); return; }'),
    ['text: `preset ${name}`', 'text: `preset ${this.current(agent.session)}`'],
  ],
  'app-boot': [
    // 更新后旧版本目录已失效时，仅重读一次包元信息，仍由官方解析器处理导出和图标。
    ['function readPluginMeta(specifier, parentURL) {', 'function readPluginMeta(specifier, parentURL, retry = true) {'],
    ['return { error: `Plugin metadata for ${specifier}: ${String(error)}` };',
      'const live = retry && error?.code === "ENOENT" && vtPolicy.metadataParent(packageName, parentURL, error.path); if (live) return readPluginMeta(specifier, live, false); return { error: `Plugin metadata for ${specifier}: ${String(error)}` };'],
    ['function manifestOf(ctx, name, parentURL) {', 'vtPolicy.registerResolver(manifestOf);\nfunction manifestOf(ctx, name, parentURL) {'],
    // 拒绝不完整的热更新时，不能先卸载旧服务。
    guard('const entry = bootstrapIncludes.get(ctx);',
      'vtPolicy.enforce(composeEntries([patches]));'),
    // 完整合成、版本预检和未落盘的编辑日志均已完成。只在根配置要求必要行。
    ['await this.root.update(tree);', 'await this.root.update(vtPolicy.enforce(tree, this.ctx.fiber.entry?.parent === this.ctx.loader.root && this.ctx.fiber.entry?.options.id === "include", this.ctx));'],
  ],
  'hmr': [
    // 同一轮可能既有配置变动又有模块替换，必须在停止运行中的组件之前检查。
    ['import { PROFILE_PATCH_FILENAME, readProfileManifest, readProfilePatches, recomposeProfile }',
      'import { composeEntries, PROFILE_PATCH_FILENAME, readProfileManifest, readProfilePatches, recomposeProfile }'],
    guard('const patches = readProfilePatches("dsh", profile);','vtPolicy.enforce(composeEntries([patches]));'),
  ],
  'host-plugin-inventory': [
    ['if (entry.options.group) continue;', 'if (entry.options.group || vtPolicy.hidden(entry.options.name)) continue;'],
    ['rows: composition.rows.map(', 'rows: composition.rows.filter(row => !vtPolicy.hidden(row.moduleName)).map('],
  ],
  'plugin-manager': [
    ['return this.readBundles(only).map(', 'return vtPolicy.bundles(this.readBundles(only)).map('],
    ['if (PROTECTED_PLUGINS.has(entry.moduleName) ||', 'if (vtPolicy.protectedRow(actual?.options.id) || PROTECTED_PLUGINS.has(entry.moduleName) ||'],
    // 复用宿主自身的只读判定，避免先写入停用整个项目包的选择，随后才在重载时失败。
    guard('protectsManager(name) {', 'if (name === "@asonai/dsh-plugin") return true;'),
    guard('setPluginEnabled(id, enabled) {',
      'vtPolicy.check([...this.ctx.loader.entries()].find(entry => entry.id === id)?.options.name);'),
    guard('setBundleEnabled(name, enabled) {', 'vtPolicy.check(name);'),
    guard('installBundle(spec, options) {', 'vtPolicy.check(spec);'),
    guard('const known = specPackageName(spec, before, this.profile.dir);',
      'if (vtPolicy.hidden(known)) throw new ManagementFailure("management-required");'),
    guard('async updateBundle(name, version, options) {', 'vtPolicy.check(name);'),
    guard('removeBundle(name) {', 'vtPolicy.check(name);'),
    // 本地包和版本库来源在解析清单前可能没有包名。使用宿主现有失败回滚。
    guard('if (installed.length !== 1 || target === void 0) throw new ManagementFailure("ambiguous-install");',
      'if (vtPolicy.hidden(target)) throw new ManagementFailure("management-required");'),
    guard('if (manifest?.dsh?.bundle === void 0) throw new ManagementFailure("not-bundle");',
      'if (vtPolicy.hidden(manifest.name)) throw new ManagementFailure("management-required");'),
  ],
  'config-editor': [
    ['return candidates.filter((entry) => counts.get(entry.options.id) === 1);',
      'return candidates.filter((entry) => !vtPolicy.hidden(entry.options.name) && counts.get(entry.options.id) === 1);'],
    guard('async replaceConfig(entry, change, requireActive) {', 'vtPolicy.check(entry.options.name);'),
    guard('async insert(row) {', 'vtPolicy.check(row.name); if (vtPolicy.protectedRow(row.id)) ' + reject + ';'),
    guard('async remove(entry) {', 'if (vtPolicy.protectedRow(entry.options.id) || vtPolicy.hidden(entry.options.name)) ' + reject + ';'),
  ],
  'plugin-market': [
    guard('this.fetchIndex(url).then((index) => {', 'index = {...index, plugins: index.plugins.filter(item => !vtPolicy.hidden(item.name))};'),
  ],
  'plugin-recommendations': [
    guard('function targetOf(bundles, name) {', 'if (vtPolicy.hidden(name)) return undefined;'),
  ],
  'command-goal': [
    ['handler: (invocation) => executeGoalCommand(ctx, invocation)',
      'handler: (invocation) => vtPolicy.shadow(invocation.agent) ? {kind:"error",text:"影子代理使用项目任务清单。"} : executeGoalCommand(ctx, invocation)'],
  ],
  'goal-round-driver': [
    guard('function currentGoal(state) {', 'if (vtPolicy.shadow(state.agent)) return undefined;'),
  ],
  'goal': [
    guard('prepareMutation(agent) {', 'if (vtPolicy.shadow(agent)) throw new Error("影子代理使用项目任务清单。");'),
  ],
  'tool-goal': [
    ['text: guidance(resolved.blockedAfterConsecutiveRounds),',
      'text: ({agent}) => vtPolicy.shadow(agent) ? "" : guidance(resolved.blockedAfterConsecutiveRounds),'],
  ],
  'tool-agent-team': [
    guard('const enabled = (agent) => {', 'if (vtPolicy.shadow(agent)) return false;'),
  ],
  'skill': [
    // 仅去掉官方电脑控制提供的运行时技能，保留同名的用户或工作区技能。
    guard('for (const skill of [...layer.runtime.values()].sort((a, b) => compareCodePoints(a.name, b.name))) {',
      'if (skill.provider === "dsh-cua" && skill.name === "computer-use" && vtPolicy.shadow(options.scope)) continue;'),
    ['const key = this.collectCacheKey(options.cwd, scopeChainOf(options.scope), revision);',
      'const key = (vtPolicy.shadow(options.scope) ? "shadow:" : "normal:") + this.collectCacheKey(options.cwd, scopeChainOf(options.scope), revision);'],
  ],
  'cua': [
    // 官方的全局原始工具模式也按代理发布，确保提示词和工具同时退出。
    ['if (config.agentPreset === false) return register(ctx, tool, rawPrompt);', ''],
    ['const modeOf = (agent) => base.get("agentPresets")?.composedPreset(agent.ctx) === config.agentPreset ? "raw" : "program";',
      'const modeOf = (agent) => vtPolicy.shadow(agent) ? "off" : config.agentPreset === false || base.get("agentPresets")?.composedPreset(agent.ctx) === config.agentPreset ? "raw" : "program";'],
    ['const source = mode === "raw" ? tool : program;', 'const source = mode === "off" ? undefined : mode === "raw" ? tool : program;'],
    // 全局原始模式沿用原来的轻量路径，不创建脚本运行环境。
    guard('base.effect(function* () {', `if (config.agentPreset === false) {
      yield () => Promise.all([...scopes.values()].map(({scope}) => scope.dispose()));
      yield base.on("agent/created", ({agent}) => sync(agent));
      yield base.on("agent-preset/selected", resyncAll);
      syncAll();
      return;
    }`),
  ],
}

const include = '@deepseek-ai/cordis-plugin-include'
const versions = new Map(Object.keys(adapters).map(key => ['@deepseek-ai/dsh-' + key, catalog.version]))
versions.set(include, catalog.includeVersion)
export const packages = [...versions.keys()]
export function adapt(name, source) {
  const edits = name === include
    ? [['await this.root.update(tree);', 'await this.root.update(vtPolicy.enforce(tree, false, this.ctx));']]
    : adapters[name.slice('@deepseek-ai/dsh-'.length)]
  for (const [before, after] of edits) {
    const position = source.indexOf(before)
    if (position < 0 || position !== source.lastIndexOf(before)) throw new Error('官方插件接口变化，请复核 ' + name + '（适配点）' + before)
    source = source.replace(before, () => after)
  }
  return 'import {policy as vtPolicy} from ' + JSON.stringify(policyURL) + ';\n' + source
}

export function inventoryDiff(names) {
  const current = new Set(names)
  const previous = new Set(Object.keys(catalog.officialInventory))
  return {
    added: [...current].filter(name => !previous.has(name)),
    removed: [...previous].filter(name => !current.has(name)),
  }
}

export function verifyAdapters(modules) {
  const failures = []
  const fromHost = createRequire(join(modules, '@deepseek-ai/dsh/package.json'))
  const official = fromHost('@deepseek-ai/dsh-official-bundles')
  const diff = inventoryDiff([...official.OPTIONAL_BUNDLES, ...official.ON_DEMAND_BUNDLES, ...official.CONNECTOR_BUNDLES])
  if (diff.added.length || diff.removed.length) {
    console.warn('官方插件目录变化，请复核兼容规则。新增 %s，移除 %s', diff.added.join('、') || '无', diff.removed.join('、') || '无')
  }
  for (const name of packages) {
    try {
      const manifest = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8'))
      if (manifest.name !== name || manifest.version !== versions.get(name)) throw new Error('模块身份或版本不匹配')
      adapt(name, readFileSync(join(modules, name, 'lib/index.js'), 'utf8'))
    } catch (error) { failures.push(name + '（官方模块）' + error.message) }
  }
  if (failures.length) throw new Error('宿主兼容接口复核失败\n' + failures.join('\n'))
  return diff
}

export function installCompatibility() {
  return registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (!url.startsWith('file:') || !url.includes('/@deepseek-ai/')) return result
      const match = /\/node_modules\/(@deepseek-ai\/[a-z-]+)\/lib\/index\.js$/.exec(new URL(url).pathname)
      if (!match || !versions.has(match[1])) return result
      const manifest = JSON.parse(readFileSync(new URL('../package.json', url), 'utf8'))
      if (manifest.name !== match[1] || manifest.version !== versions.get(match[1])) throw new Error('官方插件标识或版本变化，请复核 ' + match[1])
      return { ...result, source: adapt(match[1], Buffer.from(result.source).toString('utf8')) }
    },
  })
}
