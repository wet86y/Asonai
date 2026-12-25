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
// 仅给本次 Windows（微软系统）受限命令补入官方派生的目录 SID（安全标识符）。
// 使用原生执行器的内存释放清单，主目录、私有临时区及只读令牌仍由上游管理。
export function installDirectorySids(sids) {
  const anchor = 'this.writeSidPtr, this.tempWriteSidPtr].filter((sid) => sid !== void 0)'
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (!/\/sandbox-windows-acl\/lib\/types-[\w-]+\.js$|\/dsh-sandbox-windows-acl\/lib\/types-[\w-]+\.js$/.test(url)) return result
      const source = Buffer.from(result.source).toString('utf8')
      if (source.split(anchor).length !== 2) throw Error('受限令牌的官方目录接口已变化')
      hooks.deregister()
      const extra = JSON.stringify(sids) + '.map(id => { const ptr = parseSid(id); this.sidAllocations.push(ptr); return ptr; })'
      return {...result, source: source.replace(anchor, anchor + '.concat(' + extra + ')')}
    },
  })
}

const adapters = {
  'sandbox-policy': [
    ['On Windows, these additional grants apply to file tools only, not sandboxed processes.',
      'On Windows, file tools can use these directories. Confined commands can also write to registered session directories when the system grants access.'],
  ],
  'workspace': [
    ['return environmentOf(id, await table.update(id, (record) => ({',
      'const updated = environmentOf(id, await table.update(id, (record) => ({'],
    ['resources: tuple,\n\t\t\t\tupdatedAt: (/* @__PURE__ */ new Date()).toISOString()\n\t\t\t})));',
      `resources: tuple, updatedAt: new Date().toISOString() })));
       for (const notify of vtPolicy.environmentListeners) notify(this, id);
       return updated;`],
    guard('await this.host.table().delete(id);', 'for (const notify of vtPolicy.environmentListeners) notify(this, id);'),
  ],
  'sandbox-local': [
    ['materializeAclGrant(sessionId, workspaceRoot) {', 'materializeAclGrant(sessionId, workspaceRoot, directoryOnly = false) {'],
    ['const key = JSON.stringify([String(sessionId), workspaceRoot]);',
      'if (directoryOnly) return; const key = JSON.stringify([String(sessionId), workspaceRoot]);'],
    ['const temp = this.materializeAclGrant(sessionId, policy.workspaceRoot);\n\t\treturn [\n\t\t\t...this.windowsAclRunnerInvocation(),',
      `const temp = this.materializeAclGrant(sessionId, policy.workspaceRoot);
       const runner = this.windowsAclRunnerInvocation();
       const agent = this.ctx.get("agents")?.get(sessionId);
       const registered = vtPolicy.environmentRoots.get(agent?.session);
       const sids = [];
       if (registered && policy.mode === "workspace-write") {
         for (const root of policy.additionalWritableRoots ?? []) {
           if (!registered.includes(root) || root === policy.workspaceRoot) continue;
           try {
             this.materializeAclGrant(sessionId, root, true);
             sids.push(workspaceWriteSid(root));
           } catch(error) {
             this.ctx.logger.warn("附加目录无法取得系统写入权限，其他目录继续使用：" + String(error));
           }
         }
       }
       if (sids.length) {
         const code = 'import { installDirectorySids } from ' + ${JSON.stringify(JSON.stringify(import.meta.url))} + ';installDirectorySids(' + JSON.stringify(sids) + ');';
         runner.splice(1, 0, "--import", "data:text/javascript," + encodeURIComponent(code));
       }
       return [
         ...runner,`],
  ],
  'session-environment': [
    guard('const lifetime = new AbortController();', `
      const managed = new Set();
      const notify = (store, id) => {
        if (store !== ctx.get("workspaceRegistry")?.environments) return;
        for (const state of managed) {
          const session = state.agent.session;
          if (followed.stateOf(session)?.id !== id) continue;
          const roots = otherDirectories(ctx.get("workspaceRegistry"), id, session.header.cwd);
          state.listed = roots;
          register(state, state.directories.filter(path => roots.includes(path)));
          if (roots.length) void refresh(state.agent, undefined, true);
        }
      };
      vtPolicy.environmentListeners.add(notify);
      ctx.effect(() => () => vtPolicy.environmentListeners.delete(notify));`),
    guard('known?.dispose();', 'managed.delete(known);'),
    guard('registered.delete(agent.session);', 'managed.delete(state);'),
    guard('state.directories = directories;', 'vtPolicy.environmentRoots.set(session, directories);'),
    guard('state.directories = [];', 'vtPolicy.environmentRoots.delete(session);'),
    // 主语音只使用已发布的目录。保留上游的物理路径检查与注册、释放实现。
    ['await refresh(agent, signal);',
      'if (vtPolicy.shadow(agent)) { void refresh(agent, signal); return; } await refresh(agent, signal);'],
    ['await refresh(agent, signal, step === 1);', `if (vtPolicy.shadow(agent)) {
      const state = stateOf(agent);
      if (state) {
        managed.add(state);
        const session = agent.session;
        const id = followedAtTurnStart(session);
        const listed = id === undefined ? [] : otherDirectories(ctx.get("workspaceRegistry"), id, session.header.cwd);
        if (!sameOrder(state.listed ?? [], listed)) {
          state.listed = listed;
          register(state, state.directories.filter(path => listed.includes(path)));
        }
        if (!state.refreshing && listed.length) {
          state.refreshing = refresh(agent, undefined, true).finally(() => {state.refreshing = undefined;});
        }
      }
    } else await refresh(agent, signal, step === 1);`],
    ['if (cancelled() || registered.get(session) !== state) return;',
      'if (cancelled() || registered.get(session) !== state || state.listed !== listed) return;'],
  ],
  'compaction-basic': [
    ['const cut = reason.kind === "max-tokens" && reason.maxTokens !== void 0;',
      'const cut = !this.voiceRange?.(agent) && reason.kind === "max-tokens" && reason.maxTokens !== void 0;'],
    guard('async compactRange(start, end, agent, options, signal) {', `
      if (this.voiceRange?.(agent)) {
        const range = this.voiceRange(agent, start, end);
        if (!range) throw new Error("当前任务没有可提交的已闭合历史。");
        ({start, end} = range);
        options = {...options, quoteTokens:0, maxSummaryOmissions:0,
          toolResultLimits:{thresholdChars:Number.MAX_SAFE_INTEGER,headChars:0,tailChars:0}};
      }`),
  ],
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
    guard('function targetOf(bundles, name, desktop) {', 'if (vtPolicy.hidden(name)) return undefined;'),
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
