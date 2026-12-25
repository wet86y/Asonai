/** 将锁定官方电脑对象内联进可信初始化器，源码测试与构建使用同一输入。 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
const root = new URL('../../../.local/build/dsh/alpha1/source/', import.meta.url)
const dependency = createRequire(new URL('apps/cli/package.json', root))
export async function buildComputerBootstrap() {
  const { build } = await import('esbuild')
  const officialApiPath=dependency.resolve('@deepseek-ai/dsh-cua/api')
  let adapted=false
  const result = await build({
    entryPoints: [fileURLToPath(new URL('src/hybrid/computer-api.ts', import.meta.url))],
    alias: {
      '@deepseek-ai/dsh-cua/api': officialApiPath,
      '@deepseek-ai/dsh-cua/protocol': dependency.resolve('@deepseek-ai/dsh-cua/protocol'),
      'node:buffer': fileURLToPath(new URL('src/hybrid/base64-validation.ts', import.meta.url)),
    },
    plugins: [{name:'official-observation-port',setup(builder) {
      builder.onLoad({filter:/[\\/]api\.js$/},async ({path})=>{
        if(path!==officialApiPath)return
        let contents=await readFile(path,'utf8')
        for(const [before,after] of [
          ['function createCuaApi(dispatch) {','function createCuaApi(dispatch, observationPort) {'],
          ['const objects = createCuaObjects(call);','const objects = createCuaObjects(call, observationPort);'],
          ['function createCuaObjects(call) {','function createCuaObjects(call, observationPort) {'],
          ['const observed = /* @__PURE__ */ new Map();','const observed = observationPort;'],
        ]) {
          if(contents.split(before).length!==2)throw Error('官方观察状态适配点不唯一，请复核锁定版本。'+before)
          contents=contents.replace(before,after)
        }
        adapted=true
        return {contents,loader:'js'}
      })
    }}],
    bundle: true, write: false, platform: 'neutral', format: 'iife', target: 'es2022',
  })
  if(!adapted)throw Error('电脑对象未应用锁定观察端口，拒绝生成第二套观察状态。')
  return result.outputFiles[0].text
}
