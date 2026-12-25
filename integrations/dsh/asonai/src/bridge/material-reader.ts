import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Context } from '../shared/services.js'
import type { Binding } from './contracts.js'
import type { ReadDeviceMaterials } from '../device-control/types.js'
import { row } from '../device-control/computer-view.js'
import type { Json } from '../shared/protocol.js'
import { compactProcessPage } from '../shared/voice-context-rendering.js'
import { readContextMetadata } from './read-context.js'

/** The bound root owns one public reader across presearch reloads. Research workers keep their own tool. */
export function installMaterialReader(ctx: Context, binding: Binding, readDevice: ReadDeviceMaterials) {
  // 宿主调度使用注册时的执行函数，声明与执行共用同一份字段表。
  const register = (tool:ToolDefinition) => {
    const parameters = {...tool.parameters, additionalProperties:false}
    const fields = row(row(tool.parameters).properties)
    ctx.tools.register({...tool,parameters,async execute(args,exec) {
      checkRoot(exec.agent)
      if (Object.keys(row(args)).some(key=>!Object.hasOwn(fields,key)))
        throw new Error('资料工具包含未知参数，设备资料和清单请使用独立入口。')
      return tool.execute(args,exec)
    }})
  }
  const media = new WeakMap<object, ContentBlock[]>()
  const render = (_args: unknown, value: Record<string, Json>): ContentBlock[] =>
    [{ type: 'text', text: JSON.stringify(compactProcessPage(value) ?? value) }]
  const checkRoot = (agent: unknown) => {
    if (!binding.handle || binding.handle.agent !== agent) throw new Error('资料阅读仅供当前绑定的根代理。')
  }
  const output = { schema: {type:'object',additionalProperties:true}, render } as const
  const devices = defineTool({name:'device_materials',
    description:'列设备或读取指定设备的资料快照。续页沿用原修订号和下一页偏移。窗口清单只供定位，操作前读取实时界面。',
    parameters:{
      action:{type:'string',required:true,enum:['list','read'],description:'list（目录）只填操作，read（读取）可选择设备和分项。'},
      device_id:{type:'string',description:'设备编号，省略沿用已确认的任务设备。'},
      section:{type:'string',enum:['overview','windows','apps','displays','cursor','processes','clipboard','audio_outputs'],
        description:'概况、窗口、运行应用、显示器、光标、进程、剪贴板、播放端点。'},
      revision:{type:'integer',description:'原资料修订号，续页必填。'},
      offset:{type:'integer',description:'分页起点，非零时必须提供原修订号。'},
      limit:{type:'integer',description:'分页条数，1 至 2500。'},
      force_reload:{type:'boolean',description:'强制完整展示原件。'},
    }, output:{...output,presentationMeta:(args:object)=> {
      const metadata=readContextMetadata('device_materials',args)
      return metadata ? {voice_read_context:{...metadata}} : null
    }},
    async execute(args,exec){
      const {device_id,force_reload,...input}=args
      if (args.action === 'list' && Object.keys(args).length !== 1) throw new Error('设备目录只接受操作字段。')
      if ((args.offset ?? 0)<0 || (args.limit ?? 1)<1 || (args.limit ?? 1)>2500) throw new Error('设备资料分页范围无效。')
      if ((args.offset ?? 0)>0 && !args.revision || args.revision !== undefined && args.revision<=0)
        throw new Error('设备资料续页需要原修订号。')
      const id=args.action==='read' ? binding.resolveExecutionDevice?.(exec,device_id)?.deviceId ?? device_id : undefined
      if(args.action==='read' && !id) throw new Error('需要已确认的资料设备。')
      const {value,content}=await readDevice({source:'device',...input,...(id?{id}:{})},exec)
      if(content) media.set(args,content)
      return value
    } })
  register({...devices, projectContent(exec,result){
    if (!exec.arguments || typeof exec.arguments !== 'object') return
    const content = media.get(exec.arguments)
    media.delete(exec.arguments)
    return content && !result.isError ? [...result.content,...content] : undefined
  }})
  register(defineTool({name:'agent_checklists',description:'只读代理清单目录和指定会话清单。',
    parameters:{action:{type:'string',required:true,enum:['list','read'],description:'列目录或读取'},id:{type:'string',description:'读取时提供会话编号'}},
    output,async execute(args){
      if (args.action==='list' && args.id===undefined) return binding.checklists!.directory()
      if (args.action==='read' && args.id) return binding.checklists!.read(args.id)
      throw new Error('读取清单须提供会话编号，列目录时不得附带。')
    }}))
  const tool = defineTool({ name: 'research_cards',
    description:'管理调研卡。运行中可按卡片编号读取已发布的阶段成果。设备资料请用 device_materials（设备资料），清单请用 agent_checklists（代理清单）。',
    parameters:{
      action:{type:'string',required:true,enum:['list','read','create','update','merge','archive'],description:'列表、读取、创建、更新、合并、归档。'},
      id:{type:'string',description:'调研卡编号。'},
      title: { type: 'string', description: 'title（卡片标题）。' },
      summary: { type: 'string', description: 'summary（非空自包含摘要）。' },
      body: { type: 'string', description: 'body（额外正文）。' },
      kind: { type: 'string', enum: ['temporary', 'detailed', 'wiki'], description: 'kind（临时、详细或百科卡片）。' },
      merge_ids: { type: 'array', items: { type: 'string' }, description: 'merge_ids（合并来源卡片编号）。' },
      revision: { type: 'integer', description: 'revision（预期修订号）。' },
      archived: { type: 'boolean', description: 'archived（是否查询归档卡片）。' },
      offset: { type: 'integer', description: 'offset（分页起点）。' },
      limit: { type: 'integer', description: 'limit（分页条数）。' },
      force_reload: { type: 'boolean', description: 'force_reload（本次完整附带已读取原件）。' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render,
      presentationMeta: (args: object) => {
        const metadata = readContextMetadata('research_cards', args)
        return metadata ? { voice_read_context: { ...metadata } } : null
      } },
    async execute(args, exec) {
      const input = row({ ...args })
      if (input.force_reload !== undefined && (input.action !== 'read' || typeof input.force_reload !== 'boolean')) throw new Error('force_reload（强制载入）仅支持读取操作的布尔开关。')
      delete input.force_reload
      const research = binding.researchCards
      if (!research) {
        if (input.action === 'list') return { enabled: false, cards: [] }
        throw new Error('独立预搜索模块未开启。')
      }
      return row(await research.execute(input,exec))
    } })
  register(tool)
}
