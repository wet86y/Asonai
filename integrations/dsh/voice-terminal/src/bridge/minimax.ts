/** MiniMax（受管供应商）：复用原生 PiAi；旧 M3 会话退役，不迁移选择历史。 */
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '../shared/services.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
const namespace = 'llm-pi-ai'
export const MINIMAX_ROUTE = 'minimax-cn'
export const MINIMAX_MODEL = 'DeepSeek-Flash'
const retiredModel = 'MiniMax-M3.1-Flash'
export const MINIMAX_BOOTSTRAP_VERSION = 2
const endpoint = 'https://api.minimax.cn/anthropic'
const bounded = (value: unknown, fallback: number, limit: number) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.min(value, limit) : fallback
// 配置模式会物化缺省空字典；只核对本次写入及保留字段，不拒绝模式新增默认值。
function contains(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((value,index)=>contains(actual[index],value))
  if (expected && typeof expected === 'object') return Object.entries(expected).every(([key,value])=>contains(object(actual)[key],value))
  return isDeepStrictEqual(actual,expected)
}

/** 在周期展开后按完整请求检查供应商限制，实际图像字节继续由原生 PiAi 预算限制。 */
export function validateMiniMaxImages(options: GenerateOptions): void {
  if (options.provider !== MINIMAX_ROUTE || options.model !== MINIMAX_MODEL) return
  let count = 0
  for (const message of options.messages) for (const part of message.content) {
    if (part.type !== 'image') continue
    count++
    const {width,height} = part.attachment
    if (part.offloaded === true || count > 200 || Math.min(width,height) <= 0 || Math.max(width,height) > 200 * Math.min(width,height)) {
      throw new LlmError('MiniMax 图片超过数量或宽高比限制；已保留全部材料。', 'UNSUPPORTED_CONTENT')
    }
  }
}
const isRetired = (selection: Readonly<ModelSelection> | undefined) => selection?.provider === MINIMAX_ROUTE && selection.model === retiredModel

export class RetiredMiniMaxSessionError extends Error {
  constructor() {
    super('旧 MiniMax M3 会话已退役，请新建会话使用 DeepSeek Flash（MiniMax 提供）；原历史保留。')
  }
}

/** 旧会话只允许读取归档，不兼容恢复或改写历史选择。 */
export function assertMiniMaxSessionActive(selection: Readonly<ModelSelection> | undefined): void {
  if (isRetired(selection)) throw new RetiredMiniMaxSessionError()
}

/** 项目宿主统一拒绝旧模型代理恢复；历史查询使用只读会话接口，不创建代理。 */
export function rejectRetiredMiniMaxSessions(ctx: Context): void {
  ctx.on('agent/created', ({agent}) => { assertMiniMaxSessionActive(agent.model.current()) })
}

async function registerMiniMax(ctx: Context): Promise<void> {
  const describe = () => {
    const descriptor = ctx.settings.describe({redactSecrets:false}).find(item=>item.ns===namespace)
    if(!descriptor) throw new Error('MiniMax 模型适配器尚未就绪')
    return descriptor
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const descriptor = describe()
    const routes = object(object(descriptor.value).providers)
    const previous = structuredClone(object(routes[MINIMAX_ROUTE]))
    const address = typeof previous.baseURL === 'string' && previous.baseURL && !['https://api.minimaxi.com/anthropic', endpoint].includes(previous.baseURL) ? previous.baseURL : endpoint
    const connection = {...previous, api:'anthropic-messages', baseURL:address, apiKeyEnv:'MINIMAX_API_KEY',
      maxRequestImages:bounded(previous.maxRequestImages,50,200),
      requestImageMaxBytes:bounded(previous.requestImageMaxBytes,1024 ** 2,10_000_000)}
    try {
      if (!routes[MINIMAX_ROUTE]) {
        await ctx.settings.mutate(namespace,[{op:'set',path:['providers',MINIMAX_ROUTE],value:connection}],descriptor.revision)
        continue
      }
      const explicit = Array.isArray(previous.models) && previous.models.length > 0
      const catalog = explicit ? previous.models : await ctx.llm.listModels(MINIMAX_ROUTE)
      if (!Array.isArray(catalog) || !catalog.length) throw new Error('MiniMax 原模型目录尚不可读')
      const overrides = object(previous.modelOverrides)
      const models = catalog.map(value => {const item=object(value); return explicit ? structuredClone(item) : {id:item.id,...structuredClone(object(overrides[String(item.id)]))}})
      const existing = models.find(item=>item.id===MINIMAX_MODEL) ?? {}
      const inherited = existing
      const budget = (value:unknown, maximum:number) => typeof value==='number' && Number.isSafeInteger(value) && value>0 && value<=maximum ? value : maximum
      const model = {...inherited, id:MINIMAX_MODEL,
        name:typeof inherited.name==='string' && inherited.name !== MINIMAX_MODEL ? inherited.name : 'DeepSeek Flash（MiniMax 提供）',
        contextWindow:budget(inherited.contextWindow,1_000_000), maxTokens:budget(inherited.maxTokens,393_216),
        input:['text','image'], reasoningEfforts:{off:null,low:'low',medium:'medium',high:'high',xhigh:'xhigh',max:'max'},
        compat:{...object(existing.compat),forceAdaptiveThinking:true}}
      const next:RecordValue = {...connection,models:[...models.filter(item=>item.id!==MINIMAX_MODEL && item.id!==retiredModel),model]}
      delete next.modelOverrides
      if (!contains(previous,next)) await ctx.settings.mutate(namespace,[{op:'set',path:['providers',MINIMAX_ROUTE],value:next}],descriptor.revision)
      const readback = object(object(object(describe().value).providers)[MINIMAX_ROUTE])
      if (!contains(readback,next)) throw new Error('MiniMax 配置读回校验失败')
      if (!(await ctx.llm.listModels(MINIMAX_ROUTE)).some(item=>item.id===MINIMAX_MODEL)) throw new Error('MiniMax 模型目录尚未就绪')
      return
    } catch(error) {
      if (object(error).code==='SETTINGS_CONFLICT' && attempt<2) continue
      throw error
    }
  }
  throw new Error('MiniMax 配置尚未完成')
}


/** 仅替换失效的旧默认；用户已选其他模型时保持原值。 */
async function replaceRetiredDefault(ctx: Context): Promise<void> {
  for(let attempt=0;attempt<3;attempt++) {
    const descriptor=ctx.settings.describe({redactSecrets:false}).find(item=>item.ns==='agent-default-model')
    const current=ctx.agentDefaultModel.currentSelection()
    if(!isRetired(current)) return
    if(!descriptor) throw new Error('默认模型设置尚不可写')
    try {
      await ctx.settings.mutate('agent-default-model',[{op:'set',path:['model'],value:MINIMAX_MODEL},
        ...(current.reasoningEffort===undefined ? [{op:'set' as const,path:['reasoningEffort'],value:'low'}] : [])],descriptor.revision)
      if(isRetired(ctx.agentDefaultModel.currentSelection())) throw new Error('默认模型读回失败')
      return
    } catch(error) {
      if(object(error).code==='SETTINGS_CONFLICT' && attempt<2) continue
      throw error
    }
  }
}

/** 注册确认后才允许记录初始化版本；后续同步仅更新共享凭据。 */
export async function syncMiniMax(ctx: Context, key: string, initialize: boolean): Promise<void> {
  await ctx.credentials.set(credentialRef('MINIMAX_API_KEY'),key)
  if(!initialize) return
  await registerMiniMax(ctx)
  await replaceRetiredDefault(ctx)
}
