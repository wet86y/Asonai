/** 受管会话按本步实际声明的工具选取跨调用说明。字段与取值范围由工具定义维护。 */
import type { Context } from '@deepseek-ai/cordis'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import { GENERATED_ROOT_PREFIX, GENERATED_COMPUTER_GUIDANCE } from './generated-prompt.js'

type Step = NonNullable<AssembleContext['toolStep']>
type Role = 'root' | 'observer' | 'delegate'

/** 根代理与观察代理共用图文来源语法。 */
export const displayImageGuidance = '单张图片独占一行 ![图注](来源)。原图直接用 observation:周期号/拼图编号（观察归档的 cycle_id 和 asset_id）' +
  '或 attachment:附件编号（会话图，截屏编号加 -local 局部或 -global 全局）。文件用展示设备的绝对路径或工作区相对路径，服务端文件加 server: 前缀。' +
  '也支持已有 HTTPS（加密网络）图片直链。展示本地图片无需上传图床、重截或配置证书。'

// 两个角色共用选择原则；矩形、面积与颜色取值只在工具参数中定义。
const regionChoice = 'regions（观察区域列表）中，每区按目标选 detection（变化检测方式）。' +
  '看整体画面、转场或操作过程用 scene_changes（场景变化检测）；看固定位置的字幕、数值或图标用 element_changes（视觉元素变化检测）。' +
  '连续字幕优先框住文字行，完整覆盖后尽量缩小，避开背景运动。分散目标分框，同时看全局时另加全幅场景区。'

export const observationTime = '使用带时区的完整日期时间（如 2026-01-02T15:04:05+08:00），不用秒数。填 at（时间点）或同时填 start（起点）和 end（终点），未用的时间字段可省略或填空字符串。查 diary（观察日记）可省略全部时间字段，首页传 offset（偏移）0 和 limit（页大小）8。'

function toolGuidance(role: Role, names: ReadonlySet<string>, computer = false, observerAudio = true, observerSameText = false, kinds?: readonly unknown[]): string {
  const has = (name: string) => names.has(name)
  const lines: string[] = []
  if (role === 'root') {
    if (has('user_clarification')) lines.push('向语音用户提问用 user_clarification（用户澄清）。' +
      (has('propose_action') ? '征询新动作的意愿用 propose_action（动作询问）。' : ''))
    const offers = (type: string) => has('agent_create') && (!kinds || kinds.includes(type))
    if (has('agent_create') && kinds?.length !== 0) {
      lines.push('日常任务直接办。需要独立并发的后台工作或专项委派时用 agent_create（创建代理），不停止已有工作。')
      const research = [
        offers('presearch') && '同一主题的基础概况用 presearch（预调研），一次交代独立方向。',
        offers('research') && '特定问题深入核验用 research（详细调研）。',
      ].filter(Boolean).join('')
      if (research) lines.push(research)
      if (offers('observer')) lines.push('持续观察选 observer（持续观察），用 options.target（观察目标）指定窗口引用或整屏。说明重点、展示要求和分别通知主语音、根代理的条件。卡片和日记同文可设 options.record_display（复用展示正文）为真。')
    }
    if (computer && offers('observer')) lines.push('可交接 observationTarget（观察目标）返回的窗口引用。跟踪其中的控件时一并传 structure_target（结构范围引用）和 capture_structure:true（启用结构）。')
    if (has('agent_guide')) lines.push('相关工作变更用 agent_guide（引导代理）。代理短号作用于当前成员，任务短号只调整该任务。按分项回执区分受理、领取和实际生效。')
    if (has('agent_query')) lines.push('优先用随步目录，缺编号或事实再用 agent_query（查询代理）。需要原始委派时直接设 detail（展开详情）为真。')
    if (has('agent_control')) lines.push('中断、停止、继续用 agent_control（控制代理）。调研卡片编号和观察槽位不能代替短编号。')
    if (has('wake_task_list')) lines.push(
      '语音提醒列表及周期提醒修改、取消默认附 history_summary（历史摘要）。retained_count（留存条数）不是总次数，last_delivered_at（最近留存投递时间）为空不代表未触发。查历史用 wake_task_list（提醒列表）设 detail（完整详情）为真，可附 task_id（任务编号）。')
    if (has('pwsh') || has('bash') || has('host_command')) lines.push(
      '同一设备上的独立系统命令可以同批或跨批并行。由你判断依赖，同一文件、端口等可能冲突的操作按顺序执行。')
    if (has('job_output')) lines.push('用 job_output（读取作业）按原作业编号补查所需内容，已有有效结果无需重读。')
    if (has('wait_agent')) lines.push('wait_agent（等待新输入）遇消息可提前返回，不能用作定时器。')
    if (has('agent_checklists')) lines.push('需要完整分项时用 agent_checklists（代理清单）。用 list（列目录）取得来源会话编号，再用 read（读取）和 id（来源会话编号）查指定清单。')
    if (has('screen_companion')) lines.push('用户要持续看译文或进展时，用 screen_companion（委派观察）。')
    if (offers('observer') || has('screen_companion')) lines.push(
      '实时字幕按来源时间提交全部译文，程序展示最新一句。其他进展由观察代理直接更新观察卡片。普通观察日记不会自动刷新卡片，你无需逐条转发。')
    if (offers('observer') || has('agent_guide') || has('screen_companion')) lines.push(
      regionChoice + '只看字幕就只传字幕框。坐标以原图有效内容区为准，勿用拼图坐标。')
    if (has('execution_context')) lines.push(
      '用 execution_context（执行环境）选择工作区时，将 workspace_id（工作区编号）与 device_id（设备编号）配对。')
    if (has('host_command')) lines.push(
      '独立主机用 host_command（主机命令）。工作目录按目标工作区解析，不能跨主机复用。')
    if (has('device_materials') && computer) lines.push(
      '用 device_materials（设备资料）查清单，用 computer_run（电脑程序）读取实时界面并操作。')
    if (has('device_file')) lines.push(
      '跨设备传原件用 device_file（文件传输）。从源设备读取附件，再将已登记的附件写入目标设备的新路径。两端分别填设备编号和绝对路径。')
    if (has('present')) lines.push(
      '用 present（文件展示）交付已有文件，指明文件实际所在的执行目标。')
    if (has('device_process') && has('device_materials')) lines.push(
      '进程编号只在所属设备有效。调用 device_process（进程操作）前按该设备的最新进程清单核对目标。')
    if (has('pwsh')) lines.push(
      '设备脚本用 pwsh（脚本命令）。返回非零退出码时核对错误输出。中断后只见退出码 1 也可能是进程已终止。')
    if (has('research_tasks') && has('research_cards')) lines.push(
      'research_tasks（调研任务）返回的任务编号与 research_cards（调研卡片）的卡片编号不可互换，也不能当作子代理句柄。阶段成果发布后即可读卡片，续研沿用原卡。')
    if (has('subagent') && has('workflow')) lines.push(
      '需独立并发的后台核查用 subagent（子代理委派）。大批独立任务需要程序化分发和汇总时用 workflow（工作流编排）。')
  }
  const files = [
    has('glob') && '按路径找文件用 glob（路径匹配）',
    has('grep') && '按内容定位用 grep（文本检索）',
    has('read') && '用 read（文件读取）分段查看原文',
  ].filter(Boolean)
  if (role !== 'observer' && files.length) lines.push(files.join('，') + '。')
  if (role === 'root' && (has('edit') || has('write'))) lines.push(
    (has('read') ? '修改已有文件先读当前内容。' : '') +
    (has('edit') ? '局部替换用 edit（编辑）。' : '') +
    (has('write') ? '新建或整体覆盖用 write（写入）。' : ''))
  if (has('web_search') || has('web_fetch')) lines.push(
    (has('web_search') ? '用 web_search（联网检索）定位来源。' : '') +
    (has('web_fetch') ? '用 web_fetch（网页读取）核对原文。' : '') +
    '引用时附对应页面链接。')
  if (role === 'observer') {
    if (has('show_floating_display')) lines.push(
      '普通委派要求展示时，由你直接更新观察卡片。持续任务按委派更新，展示后继续观察。无需播报或唤醒也照常展示。' +
      (has('structured_output') ? '普通发现的正式提交不会代为展示。' : ''))
    lines.push(observerAudio
      ? '已启用的画面、控件结构和程序音字幕自动送达。看屏时以画面为主，程序音字幕只作补充。纯音频或结构任务按对应材料判断。证据足够就直接提交，不例行回查。'
      : '已启用的画面和控件结构自动送达。按委派判断变化，证据足够就直接提交，不因缺图例行回查。')
    if (has('observation_capture')) lines.push(
      '在受托范围内用 observation_capture（调整采集）。' + regionChoice +
      '按局部图定位时填 relative_to（原区域名），使用单格内容坐标和尺寸，勿用拼图坐标。检测只负责选帧，依据彩图判断实际变化。暂无新图时沿用原观察节拍。')
    if (has('computer_run')) lines.push('缺少当前证据时用 computer_run（受托只读电脑程序），例如 inspect(await observation.snapshot({}))（查证单帧），可附 region_name（观察区域名称）。窗口可用 observation.structure_query({search: "进度"})（结构查询），或传 ref（控件引用）及 property（属性）。observation.structure_watch（条件订阅）传 operation（add 添加、remove 移除、list 列出）；添加传 ref 或 search（精确名称）、property、condition（条件对象），删除传 subscription_id（订阅编号）。只有多项任务时附 task_id（任务编号）。请展示实际所需结果，等下一步读取后再引用。历史材料沿用观察回顾。')
    if (has('observation_reasoning')) lines.push('任务规律稳定时可一次调用 observation_reasoning（思考模式）设 stable（稳定），恢复复杂分析时设 analyze（分析）。自动模式在正常结算后改变下一批，无需每批声明。')
    if (has('structured_output')) lines.push('同任务最后一条根代理委派取代此前要求。实时字幕翻译用 translations（逐句译文），在一次正式提交里填完本批新句。source_id（来源短号）照抄图号或音频号，多格图加 cell（格号，从1开始，先横后纵），程序还原采集时间。短号仅本批有效，展示本批图片可用 observation:图2（本批图号）。同句跨帧只记一次，再次出现另记。程序保存全文并展示最新一句，迟到旧句只补日记，无需另行展示。')
    const actions = [has('show_floating_display') && 'show_floating_display（更新观察卡片）', has('clear_floating_display') && 'clear_floating_display（清除展示）',
      has('wake_voice') && 'wake_voice（唤醒主语音）', has('wake_root') && 'wake_root（唤醒根代理）', has('observation_capture') && 'observation_capture（调整采集）'].filter(Boolean)
    if (actions.length) lines.push('按委派独立执行 ' + actions.join('、') + '，各动作即时提交，按真实工具回执判断结果。无依赖的调用尽量同一步并行发出，结论依赖查询时，先读结果再提交。')
    if (has('structured_output') && (has('show_floating_display') || has('wake_voice') || has('wake_root'))) lines.push(
      '同一步可同时调用正文动作和 structured_output（正式提交）。' + (observerSameText
        ? '当前委派要求展示与日记同文，更新卡片并提交 {"status":"running"} 即可自动复用唯一正文。明确无发现填 finding:null（空）；需要不同摘要时直接填写 finding（发现）。通知仅写所需正文。'
        : '委派 record_display（展示与日记同文）为真时，唯一有效卡片正文自动复用，提交可省略 finding（发现）；明确无发现填 null（空）。其他情况可用同一步唯一的 content_ref（短标签），提交二选一填写 finding_ref（发现引用）或 finding（直接正文）。引用错误时直接填发现，已执行动作无需重做。'))
  }
  if (has('recall_observation')) lines.push(
    '仅在缺少历史证据时用 recall_observation（观察回顾）。续页沿用原条件，避免重复读取整段。' +
    (role === 'observer' ? '优先按编号、最新或最近秒数定位，不猜日期。最新和最近秒数以本步快照为准，重复查询不会刷新或消费材料。只有 at（时间点）召回的图片进入长期历史，其他召回图片仅本批展开。'
      : role === 'root' ? '各活动任务每步仅预览最新一条，可能跳过中间记录。补查经过用 diary（观察日记），按采集时间核实，无需轮询。' : ''))
  if (role === 'root' && computer && has('computer_run')) lines.push(GENERATED_COMPUTER_GUIDANCE)
  return lines.join('\n')
}

export function rolePrompt(role: Role, prefix: string, computerDeclared?: (step: Step) => boolean, observerAudio?: () => boolean, observerSameText?:()=>boolean) {
  return ({ toolStep }: AssembleContext) => {
    if (!toolStep) return prefix
    const names = new Set(toolStep.declarations.map(tool => tool.name))
    const parameters = toolStep.declarations.find(tool => tool.name === 'agent_create')?.parameters
    const kinds = (parameters as {properties?: {type?: {enum?: unknown}}} | undefined)?.properties?.type?.enum
    const guidance = toolGuidance(role, names, names.has('computer_run') && computerDeclared?.(toolStep), observerAudio?.(),observerSameText?.(), Array.isArray(kinds) ? kinds : undefined)
    return guidance ? prefix + '\n\n' + guidance : prefix
  }
}

/** 使用官方人设区段和本步工具快照。完整模式下宿主会丢弃所有并列区段。 */
export function installRootGuidance(ctx: Context, computerDeclared?: (step: Step) => boolean) {
  return ctx.systemPrompt.section({
    name: 'deployment:persona-prefix', order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'), complete: true,
    text: rolePrompt('root', GENERATED_ROOT_PREFIX, computerDeclared),
  })
}
