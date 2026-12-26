/** 只在绑定的语音根发布统一管理工具。原角色消息、资料和执行接口保持独立。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { DispatchBinding as Binding } from './dispatch-types.js'
import { routeRootTools } from '../shared/voice-tools.js'
import { record } from '../shared/json-record.js'
import { DispatchDirectory } from './dispatch.js'
import { dispatchDelegate, watchDelegates } from './dispatch-delegate.js'
import { dispatchObserver } from './dispatch-observer.js'
import { dispatchResearch, watchResearch } from './dispatch-research.js'
import { regionsDescription } from '../shared/region-parameters.js'

const replaced = new Set(['subagent','subagent_fork','send_message','list_agents','interrupt_agent','screen_companion','research_tasks'])
const target = {description:'target（管理对象）：代理短编号或任务短编号，也可传编号数组。名称仅用于查询。',
  oneOf:[{type:'string'},{type:'array',items:{type:'string'}}]}
const message = { type:'string',description:'message（任务要求）：用自然语言说明目标、交付和结束条件。持续字幕翻译请让观察代理按本批来源短号提交逐句译文，自动展示后继续观察。' }
function materialParameter(ordinary: boolean, research: boolean) {
  const uses = [ordinary && '核查传已读日记编号', research && '调研传授权工作区文件路径']
  return {description:'materials（资料引用字符串数组）。' + (uses.filter(Boolean).join('，') || '当前无可接收独立资料的角色') + '。'}
}
const materials = materialParameter(true, true)
const output: ToolDefinition['output'] = {schema:{type:'object',additionalProperties:true},
  render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]}

export function installDispatch(root: Agent,binding: Binding) {
  const lookup = routeRootTools(root,replaced)
  if (!lookup) return
  const directory = new DispatchDirectory(root,binding,lookup,{
    delegate:dispatchDelegate,fork:dispatchDelegate,observer:dispatchObserver,presearch:dispatchResearch,research:dispatchResearch,
  })
  const tools = root.ctx.tools
  // 宿主将代理身份作为必选动态上下文。只在本根覆盖同名说明，子代理仍按原方式向父代理报告。
  root.ctx.systemPrompt.context({
    name:'subagent:identity',order:root.ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    required:true,interpolate:false,
    text:()=> '你是当前语音会话的根代理。用任务短编号（如 T01）指定一项工作，用代理短编号（如 A01）管理它负责的任务。名称只用于检索。',
  })
  function add(name:string,description:string,fields:Record<string,unknown>,required:string[],special?:string) {
    tools.register({name,description,output,
      get parameters(): ToolDefinition['parameters'] {
        const properties = {...fields}
        let observer = true
        let optionsText = special ? 'options（专业选项对象）：'+special+'。' : ''
        if (name === 'agent_create') {
          const kinds = [
            ['delegate','普通核查','subagent'],['fork','继承根已完成轮次','subagent_fork'],
            ['observer','持续观察','screen_companion'],['presearch','快速预调研，覆盖一个主题的基础信息','research_tasks'],
            ['research','详细调研，深入一个专题','research_tasks'],
          ] as const
          const enabled = kinds.filter(([, ,entry])=>lookup?.(entry))
          const supports = (kind: string) => enabled.some(([key]) => key === kind)
          const ordinary = supports('delegate') || supports('fork')
          const research = supports('research') || supports('presearch')
          observer = supports('observer')
          properties.materials = materialParameter(ordinary, research)
          if (!observer) properties.message = {...message, description:'message（任务要求）：说明目标、交付和结束条件。'}
          optionsText = [
            'options（专业选项对象）。',
            observer && '观察须指定画面目标。',
            supports('research') && '详细调研用 message（完整目标）和可选 options.first（优先问题），先交付该项再沿原任务深入。',
            supports('presearch') && '预调研默认无思考联网直答，操作卡片、设备或本地查询用 reasoning_effort（推理强度）为 low（低强度），附文档自动使用低强度。',
            supports('delegate') && '普通委派可选 provider（供应商）、model（模型）、reasoning_effort（推理强度）。',
            ordinary && '核查可选 task_id（关联观察任务短编号）、output_schema（结果结构）。',
            research && '调研文件可指定 device_id（资料来源设备）。',
          ].filter(Boolean).join('')
          properties.type = {type:'string',enum:enabled.map(([kind])=>kind),
            description:'type（委派方式）：'+enabled.map(([kind,title])=>kind+'（'+title+'）').join('、')}
        }
        if (observer && optionsText) {
          const audio = binding.audioAvailable ? '、capture_audio（程序音采集）' : ''
          // 专业选项逐项交给适配器，避免一个无效选区让有效引导在宿主校验时整条丢失。
          if (name === 'agent_guide') optionsText += '观察默认延续。改变目的时按任务号指定单槽，用 restart（重新开始）为真并写完整要求，同目标沿用已确认采集范围。可按需用 agent_query（任务查询）加 detail（详情）读取 effective_assignment（生效要求）。'
          optionsText += '观察可用 target（从当前电脑程序 observationTarget 取得窗口短引用或 desktop 整屏）、device_id（设备）、monitor_id（显示器）、capture_images（采图）、capture_structure（完整窗口结构）、structure_target（控件引用）、structure_property（控件属性）'+audio+
            '。'+regionsDescription+'record_display（普通展示与日记同文，布尔值），要求卡片与日记写同一正文时设为真。wake_voice_when（主语音通知条件）和 wake_root_when（根通知条件）可分别省略。'
        }
        if (optionsText) properties.options = {description:optionsText}
        return {type:'object',properties,required,additionalProperties:false} as ToolDefinition['parameters']
      },
      execute:(args,exec)=>directory.invoke(name,args,exec)})
  }
  add('agent_create','按需创建专项代理或独立并发的后台子代理，不停止已有工作。返回任务短编号，实际分配后才有代理短编号。受理不代表完成。',
    {message,name:{type:'string',description:'name（可读标题，默认从任务正文生成）'},materials},
    ['type','message'])
  add('agent_guide','修订或追加相关工作。观察任务须整合仍有效的全部要求为完整新版，替换旧正文。只改配置时正文可为空。其他任务只写变化。可同时附资料或配置。未领取不等于已执行。无关任务另行创建。',
    {target,message,materials},['target'],'persist（指定代理编号时为真则后续任务沿用正文，为假则清除，省略仅改本次）、upgrade（预调研升级为详细调研）。区域变更沿用可核实的原目标')
  add('agent_query','只读当前任务和代理。省略对象列目录，已知编号可直接引导或控制。结果由原信箱交付，不轮询。delivery（交付状态）中 inbox 表示入箱、claimed 表示领取、next_step 表示待步骤读取、unknown 表示未确认。',
    {target,subscribe:{type:'boolean',description:'subscribe（登记指定调研的后续结果，不阻塞）'},search:{type:'string',description:'search（名称检索）'},detail:{type:'boolean',description:'detail（展开详情）：默认简要，指定编号也一样。为真时含原始委派、最近交互及详细状态。'}},[])
  add('agent_control','按原能力中断当前执行、停止指定任务或继续工作。控制请求与执行器实际停止分别确认。不能用停止代替中断。',
    {target,action:{type:'string',enum:['interrupt','stop','resume'],description:'action（控制动作）：interrupt 中断、stop 停止、resume 继续或恢复。'},
      message:{type:'string',description:'message（继续时的补充要求）'},options:{type:'object',additionalProperties:true,description:'options（恢复选项）：retry（明确按原输入重试失败的调研）。'}},['target','action'])
  watchDelegates(root,()=>directory.changed('delegate','fork'))
  watchResearch(root,()=>directory.changed('presearch','research'))
  root.ctx.on('agent/pre-step', async (_,next) => {
    try { directory.restore(); directory.project() }
    catch { root.ctx.logger.warn('本步调度目录未能更新，原结果交付继续。') }
    return next()
  })
  root.ctx.on('agent/inbox/claimed',({agent,message})=>directory.claimed(String(agent.id),String(message.id)),{global:true})
  root.ctx.on('session/event',(session,event)=>{
    if (session !== root.session) return
    const item = pluginRecordOf(event)
    if (item?.type === 'plugin:asonai/observation-progress') {
      const progress = record(item.data)
      queueMicrotask(()=>directory.observation(progress))
    }
  })
  root.ctx.effect(()=>()=>directory.close())
  return directory
}
