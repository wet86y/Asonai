/** 仅用于测试：不读取旧编译模块，不写入 lib 或生成另一份源码树。 */
import { readFile,mkdir,writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defaultBundle, testBundle } from './bundle-paths.mjs'

const bundle = new URL('lib/', defaultBundle).href
const packageLib = process.env.ASONAI_DSH_SOURCE_TEST !== '1' && process.env.ASONAI_DSH_TEST_BUNDLE
  ? new URL('lib/', testBundle) : undefined
const source = new URL('../src/', import.meta.url)
const plugin = new URL('../', import.meta.url).href
const repo = new URL('../../../../', import.meta.url)
const host = fileURLToPath(new URL('.local/build/dsh/alpha1/source/', repo))
const hostRequire = createRequire(new URL('.local/build/dsh/alpha1/source/apps/cli/package.json', repo))
// JSON5 已在锁定宿主的 pnpm hoist（依赖解析目录）中；不绑定版本目录或增加依赖。
const configRequire = createRequire(resolvePath(host, 'node_modules/.pnpm/package.json'))
let hostPathsPromise
function loadHostPaths() {
  // 纯工具测试不读取宿主配置；需要宿主别名时只解析一次现有 JSONC 文件。
  return hostPathsPromise ??= readFile(resolvePath(host, 'tsconfig.base.json'), 'utf8')
    .then(text => configRequire('json5').parse(text).compilerOptions.paths)
}

let runtimeAdapter
async function adaptedRuntime(){
  return runtimeAdapter??= (async()=>{
    const {computerRuntimeFiles}=await import('../computer-runtime-adapter.mjs')
    const target=new URL(`.local/tmp/ptc-runtime-adapter-${process.pid}/`,repo)
    await mkdir(target,{recursive:true})
    for(const [name,source]of Object.entries(await computerRuntimeFiles()))await writeFile(new URL(name,target),source)
    // 派生文件的同级依赖使用固定宿主模块，子进程也能独立解析。
    const {symlink}=await import('node:fs/promises')
    try{await symlink(resolvePath(host,'packages/ptc-runtime/ptc-runtime-node/node_modules'),new URL('node_modules',target),'junction')}catch(error){if(error.code!=='EEXIST')throw error}
    return new URL('index.js',target).href
  })()
}
export async function resolve(specifier, context, nextResolve) {
  if(specifier==='@deepseek-ai/dsh-ptc-runtime-node'&&context.parentURL===new URL('hybrid/runtime.ts',source).href)return nextResolve(await adaptedRuntime(),context)

  // 复用锁定宿主已安装依赖，避免依赖旧测试包中的链接或另建依赖环境。
  if (specifier.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(plugin)
      && !context.parentURL.startsWith(`${plugin}node_modules/`)) {
    const name = specifier.split('/').slice(0, 2).join('/')
    const alias = (await loadHostPaths())[name]?.[0]
    const packageRoot = alias ? dirname(alias.endsWith('/src') ? alias : dirname(alias)) : undefined
    const dependency = packageRoot ? createRequire(resolvePath(host, packageRoot, 'package.json')) : hostRequire
    return nextResolve(pathToFileURL(dependency.resolve(specifier)).href, context)
  }
  if (specifier.startsWith('.') || specifier.startsWith('file:')) {
    const target = new URL(specifier, context.parentURL).href
    if (target.startsWith(bundle)) {
      if (packageLib) return nextResolve(new URL(target.slice(bundle.length), packageLib).href, context)
      return nextResolve(new URL(target.slice(bundle.length).replace(/\.js$/u, '.ts'), source).href, context)
    }
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  const target = new URL(url)
  target.search = ''
  if (target.href === new URL('hybrid/computer-bootstrap.ts', source).href) {
    const { buildComputerBootstrap } = await import('../computer-bootstrap.mjs')
    return { format: 'module', source: `export const computerBootstrap = ${JSON.stringify(await buildComputerBootstrap())}`, shortCircuit: true }
  }
  if(target.href===new URL('bridge/app-cast-state.ts',source).href){const {buildAppCastState}=await import('../app-cast-state.mjs');return {format:'module',source:await buildAppCastState(),shortCircuit:true}}
  if(target.href===new URL('device-control/official-computer-operations.ts',source).href){const {buildOfficialComputerOperations}=await import('../official-computer-operations.mjs');return {format:'module',source:await buildOfficialComputerOperations(),shortCircuit:true}}
  // 与安装包使用同一说明生成器，不运行构建。
  if (target.href === new URL('shared/generated-prompt.ts', source).href) {
    const { managedPrompts } = await import('../managed-prompts.mjs')
    return { format: 'module', source: await managedPrompts(), shortCircuit: true }
  }
  if (target.href === new URL('shared/version.ts', source).href) {
    const manifest = JSON.parse(await readFile(new URL('../package.json', source), 'utf8'))
    return { format: 'module', source: `export const BUNDLE_VERSION = ${JSON.stringify(manifest.version)}`, shortCircuit: true }
  }
  return nextLoad(url, context)
}
