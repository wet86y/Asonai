/** 固定官方 PTC（程序化工具调用）运行器的可信评估适配，共用于构建和源码验收。 */
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {build} from 'esbuild'
import {adaptComputerWaits} from './adaptive-waits.mjs'
export async function computerRuntimeFiles(){
  const upstream=fileURLToPath(new URL('../../../.local/build/dsh/alpha1/source/',import.meta.url))
  const source=resolve(upstream,'packages/ptc-runtime/ptc-runtime-node/lib')
  const lock=JSON.parse(await readFile(new URL('../../../config/dsh/ptc-computer.lock.json',import.meta.url),'utf8'))
  const files={}
  for(const name of ['index.js','process.js','configuration.js']){
    const value=await readFile(resolve(source,name),'utf8')
    if(createHash('sha256').update(value).digest('hex')!==lock.files[name])throw Error('官方电脑程序运行器源码变化：'+name)
    files[name]=value
  }
  const before='if (!canContinue()) return;\n\t\t\t\t\tprogramEvaluator.evaluate(data.code,'
  if(files['process.js'].split(before).length!==2)throw Error('官方电脑程序可信评估适配点变化。')
  // 沿用宿主解析器及求值器生命周期，记住先前可能遮蔽可信入口的绑定。状态不向脚本公开。
  files['process.js']=files['process.js'].replace(before,()=>
    'if (!canContinue()) return;\n\t\t\t\t\tdelete programEvaluator.globals.tools;\n'+
    'const vtWaitCode = ('+adaptComputerWaits.toString()+')(data.code, parse, programEvaluator.vtWaitHistory ??= {});\n'+
    'programEvaluator.evaluate(vtWaitCode,')
  const result=await build({entryPoints:[resolve(source,'index.js')],bundle:true,platform:'node',format:'esm',write:false,
    external:['@deepseek-ai/*'],tsconfigRaw:{},legalComments:'eof',
    banner:{js:"import {createRequire as vtCreateRequire} from 'node:module';const require=vtCreateRequire(import.meta.url);"}})
  files['index.js']=result.outputFiles[0].text
  delete files['configuration.js']
  for(const [name,entry] of Object.entries(lock.licenses)){
    const value=await readFile(resolve(upstream,entry.path),'utf8')
    if(createHash('sha256').update(value).digest('hex')!==entry.sha256)throw Error('程序运行器依赖许可证变化：'+name)
    files[name]=value
  }
  return files
}
