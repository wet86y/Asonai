/** Computer action（代理动作）：公开动作参数均指向当前观察内的控件或图片内容点。 */
import type { ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { ComputerViews, row, type Row } from './computer-view.js'
import type { Json } from '../shared/protocol.js'

const point = { type: 'object', description: '标尺图的内容区坐标，原点在截图左上角。', additionalProperties: false, properties: {
  x: { type: 'integer', required: true, description: '横坐标。' },
  y: { type: 'integer', required: true, description: '纵坐标。' },
} } as const
const text = {type:'string', required:true, description:'文本正文。'} as const
const key = {type:'string', required:true, description:'键名或组合键。'} as const
const mode = {type:'string', enum:['background','system'], description:'默认后台，system（真实系统输入）须复核前台。'} as const
const system = {type:'string', const:'system', required:true, description:'显式选择前台系统输入。'} as const
const position = {...point,required:true} as const
function step(names: string[], description:string, fields: import('@deepseek-ai/dsh-tools').ParameterSchemaSpec = {}) {
  return {type:'object',additionalProperties:false,properties:{
    action:{type:'string',enum:names,required:true,description},
    target:{type:'string',required:true,description:'同设备观察短引用，或 $2（第 2 步查找到的窗口或控件，仅本批次有效）。'}, ...fields,
  }} as const
}
const gesture = {
  hold_ms:{type:'integer',description:'后台按住鼠标后自动释放，1 至 500 毫秒。'},
  modifiers:{type:'array',description:'后台点击同时按下的修饰键，按动作自动释放。',items:{type:'string',enum:['ctrl','shift','alt']}},
} as const
const size = {
  width:{type:'integer',required:true,description:'物理宽度，正整数。'},
  height:{type:'integer',required:true,description:'物理高度，正整数。'},
} as const
const timeout = {type:'integer',description:'通常省略此字段，默认等待 3000 毫秒。仅需改时限时填写 1 至 10000 的整数，不加引号或单位。'} as const
export const stepsParameter = {type:'array',required:true,description:'同设备有序操作 1 至 32 步。可跨已观察窗口，用 $2 引用第 2 步找到的控件或弹窗。等待默认 3 秒，通常省略 timeout_ms（时限毫秒数）。前台输入必须明确选择系统模式，执行时目标须在前台。',items:{oneOf:[
  step(['double_click_control','middle_click_control'],'后台双击或中键点击控件。'),
  step(['double_click_point','middle_click_point'],'按截图内容坐标后台双击或中键点击。',{point:position}),
  step(['click_control','right_click_control'],'点击或右击控件。',gesture),
  step(['move_control'],'移动到控件。'),
  step(['click_point','right_click_point'],'按截图内容坐标点击或右击。修饰键、长按只用于后台。',{point:position,input_mode:mode,...gesture}),
  step(['move_point'],'按截图内容坐标移动。',{point:position,input_mode:mode}),
  step(['press_key'],'窗口按键。',{key,input_mode:mode}),
  step(['wait_window'],'等待当前窗口直接拥有的同进程弹窗，标题须唯一且完全相同。用 $步骤号 引用。',{
    title:{type:'string',required:true,description:'弹窗完整标题。'},timeout_ms:timeout}),
  step(['find_control'],'在已有窗口或前序弹窗内等待唯一控件，后续用 $步骤号 引用。',{
    role:{type:'string',required:true,description:'控件类型，如 Edit（编辑框）、Button（按钮）。'},
    name:{type:'string',required:true,description:'控件的完整可访问名称。'},timeout_ms:timeout}),
  step(['wait_control'],'批次内等待控件满足条件，默认 3 秒。',{
    condition:{type:'string',required:true,enum:['enabled','disabled','focused','gone'],description:'可用、禁用、获得焦点或消失。'},
    timeout_ms:timeout}),
  step(['wait_value'],'等待非密码控件正文与预期完全一致。',{value:text,timeout_ms:timeout}),
  step(['read_control'],'批次内读回控件的可用状态、焦点及非密码值。'),
  step(['set_text'],'整体替换控件正文。',{text}),
  step(['type_text','paste'],'前台字符投递或替换剪贴板后粘贴，使用窗口引用。',{text,input_mode:system}),
  step(['wheel'],'窗口系统滚轮。横向或纵向须至少一个为非零整数。',{point:position,input_mode:system,delta_x:{type:'integer',description:'横向行数。'},delta_y:{type:'integer',description:'纵向行数。'}}),
  step(['drag'],'按图拖动。',{from:position,to:position,input_mode:mode}),
  step(['drag_to'],'拖动至同次观察中的控件。',{to:{type:'string',required:true,description:'终点控件引用。'}}),
  step(['scroll'],'窗口或控件滚动。',{direction:{type:'string',enum:['up','down','page-up','page-down'],required:true,description:'上、下、上一页、下一页。'},amount:{ type:'integer',description:'滚动量 1～100，默认 3。'}}),
  step(['show','activate','minimize','maximize','restore','close'],'显示、激活、最小化、最大化、还原、关闭窗口。'),
  step(['move_window'],'移动窗口。',{x:{type:'integer',required:true,description:'屏幕物理横坐标。'},y:{type:'integer',required:true,description:'屏幕物理纵坐标。'}}),
  step(['resize'],'调整窗口大小。',size),
  step(['transform_move'],'通过控件变换模式移动控件，使用物理屏幕坐标。',{point:{...position,description:'屏幕物理坐标，副屏可为负数。'}}),
  step(['transform_resize'],'通过控件变换模式调整控件大小。',size),
  step(['transform_rotate'],'顺时针旋转控件，负数为逆时针。',{degrees:{type:'number',required:true,description:'旋转角度。'}}),
  step(['scroll_percent'],'按百分比定位控件滚动位置。每轴 0 至 100，保持原位用 -1。',{
    horizontal:{type:'number',required:true,description:'水平百分比。'},vertical:{type:'number',required:true,description:'垂直百分比。'}}),
  step(['toggle','invoke','expand','collapse','select','addToSelection','removeFromSelection','scrollIntoView'],'切换、调用、展开、折叠、选择、加选、移出选择、滚入视野。'),
  step(['setValue'],'按控件模式设文本值。',{value:text}),
  step(['setRangeValue'],'按控件模式设数值。',{value:{type:'number',required:true,description:'有限数值。'}}),
]}} as const satisfies ValueSchemaSpec & {required:true}

export function computerAction(views: ComputerViews, steps: Json): Row {
  if (!Array.isArray(steps) || !steps.length || steps.length>32) throw new Error('操作必须包含 1 至 32 步。')
  if (steps.every(value => ['read_control','wait_control','wait_value','wait_window','find_control'].includes(String(row(value).action))))
    throw new Error('纯读取请使用免审批的观察工具，等待和读回用于含操作的批次。')
  const matches = new Map<string,{anchor:string,windowStep?:number,control:boolean}>()
  const batch = steps.map((value,index) => {
    const item = row(value)
    const previous = index ? row(steps[index - 1]) : undefined
    const target = String(item.target)
    const match = matches.get(target)
    if (target.startsWith('$') && !match) throw new Error('只能引用本批次前面已查找的窗口或控件，序号从 1 开始。')
    if (match && (!match.control && !['find_control','minimize','maximize','restore','close','resize','move_window'].includes(String(item.action))
        || match.control && item.action === 'drag_to')) throw new Error('新窗口只支持窗口管理和按条件查找控件，不能沿用原窗口坐标或拖动目标。')
    const input = convertStep(views,item,previous?.action === 'wait_control' && previous.condition === 'enabled' && previous.target === item.target, match)
    if (match?.windowStep) row(input.arguments).windowStep = match.windowStep
    if (item.action === 'wait_window' || item.action === 'find_control') {
      matches.set('$'+(index+1),{anchor:match?.anchor ?? target,control:item.action === 'find_control',
        ...(item.action === 'wait_window' ? {windowStep:index+1} : match?.windowStep ? {windowStep:match.windowStep} : {})})
    }
    return input
  })
  if (batch.some(step=>step.device_id!==batch[0]!.device_id)) throw new Error('一个操作批次不能跨设备。')
  return {device_id:batch[0]!.device_id!,
    steps:batch.map(step=>({kind:step.action!,based_on:step.based_on!,...row(step.arguments)}))}

}

function convertStep(views: ComputerViews, step: Row, waited = false, match?:{anchor:string,control:boolean}): Row {
  const target = String(step.target)
  const options = {use_system_input:step.input_mode==='system',amount:step.amount}
  const action = String(step.action)
  const name = action === 'set_text' || action === 'type_text' ? 'type' : action === 'press_key' ? 'key'
    : action.replace(/_(point|control)$/u,'')
  const detail = name === 'type' || name === 'paste' ? step.text : name === 'key' ? step.key
    : name === 'wheel' ? {...row(step.point), delta_x:step.delta_x ?? 0, delta_y:step.delta_y ?? 0}
    : name === 'drag' ? {from:step.from!,to:step.to!} : name === 'drag_to' ? step.to
    : name === 'move_window' ? {x:step.x!,y:step.y!} : name === 'resize' ? {width:step.width!,height:step.height!}
    : step.point ?? step.direction ?? step.value
  const { page, index, windowRef } = views.resolve(match?.anchor ?? target)
  if (page.kind !== 'observation') throw new Error('请先用 device_observe 查看窗口，再按动作要求使用返回的 window.ref 或 controls[].ref。')
  const element: Row | undefined = match?.control ? {element_id:target,enabled:true} : index === undefined ? undefined : page.elements[index]
  if (['wait_control','wait_value','read_control','find_control','wait_window'].includes(action)) {
    const timeout = step.timeout_ms ?? 3000
    if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 10000) throw new Error('等待时限须为 1 至 10000 毫秒。')
    const probe = (args: Row):Row => ({device_id:page.route.device_id!,based_on:page.observation,action:'probe',arguments:args})
    if (action === 'wait_window' || action === 'find_control') {
      if (element) throw new Error('查找范围须为窗口引用。')
      const exact = (value: Json | undefined) => {
        if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value)>1024) throw new Error('请提供非空完整匹配条件，最长 1024 字节。')
        return value
      }
      return action === 'wait_window' ? probe({condition:'window',title:exact(step.title),timeoutMs:timeout})
        : probe({condition:'control',role:exact(step.role),name:exact(step.name),timeoutMs:timeout})
    }
    if (!element) throw new Error('等待和读回需要已观察的控件引用。')
    if (action === 'wait_value') {
      if (typeof step.value !== 'string' || step.value.length > 2048) throw new Error('期望值最多 2048 字符。')
      return probe({elementId:element.element_id!,condition:'value',value:step.value,timeoutMs:timeout})
    }
    return probe({elementId:element.element_id!,condition:action === 'read_control' ? 'read' : step.condition!,timeoutMs:action === 'read_control' ? 0 : timeout})
  }
  if (element && !element.enabled && !waited) throw new Error('控件已禁用，请重新查看。')
  const elementArgs = element ? { elementId: element.element_id! } : {}
  const requireElement = () => {
    if (!element) throw new Error('该动作需要观察中的控件引用。')
    return { elementId: element.element_id! }
  }
  const requireWindow = () => {
    if (element) {
      const example = name === 'key' && windowRef ? ` 按键示例：{"steps":[{"action":"press_key","target":"${windowRef}","key":"ENTER"}]}。` : ''
      throw new Error(`该动作需要 window.ref；请把 target 改为同次 device_observe 返回的 ${windowRef ?? 'window.ref'}。${example}`)
    }
  }
  function otherElement(ref: string): string {
    const other = views.resolve(ref)
    if (other.page.kind !== 'observation' || other.page !== page || other.index === undefined || !page.elements[other.index]?.enabled) {
      throw new Error('目标控件须属于同一观察且可用。')
    }
    return String(page.elements[other.index]!.element_id)
  }
  const modified = step.hold_ms !== undefined || step.modifiers !== undefined
  if (modified && options.use_system_input) throw new Error('修饰键、长按只用于后台点击。')
  if (name === 'show' || name === 'activate' || options.use_system_input === true || name === 'paste' || name === 'wheel') {
    requireWindow()
    if (!page.cuaGeneration) throw new Error('该观察未取得原生电脑操控能力，请检查设备后重新观察。')
    if (options.amount !== undefined) throw new Error('原生单次操作不接受批量或普通滚动选项。')
    const args: Row = { action: name }
    if (name === 'show' || name === 'activate') {
      if (options.use_system_input === true || detail !== undefined) throw new Error('显示或激活窗口请直接指定动作。')
    } else {
      if (options.use_system_input !== true) throw new Error('请使用 use_system_input（系统输入开关）明确选择真实键鼠。')
      args.use_system_input = true
      if (name === 'type' || name === 'paste') args.text = detail!
      else if (name === 'key') args.key = detail!
      else if (name === 'drag') {
        const drag = row(detail), from = row(drag.from), to = row(drag.to)
        Object.assign(args, { x: from.x, y: from.y, coordinate_space: 'image_content', drag: { toX: to.x, toY: to.y } })
      } else if (['click', 'right_click', 'move', 'wheel'].includes(name)) {
        const point = row(detail)
        Object.assign(args, { x: point.x, y: point.y, coordinate_space: 'image_content' })
        if (name === 'wheel') Object.assign(args, { action: 'scroll', deltaLinesX: point.delta_x ?? 0, deltaLinesY: point.delta_y ?? 0 })
        else if (name !== 'move') Object.assign(args, { action: 'click', button: name === 'right_click' ? 'right' : 'left' })
      } else throw new Error('系统输入仅支持标尺图点击、移动、拖动、滚轮、按键、文本输入或粘贴。')
    }
    return { device_id: page.route.device_id!, based_on: page.observation, action: 'native_control', arguments: args }
  }
  let operation = name
  let args: Row
  // 可调用按钮的主点击直接使用控件语义。后台鼠标消息可能送达却不触发按钮，禁止事后换路补点。
  if (action === 'click_control' && !modified && element?.control_type === 'Button'
      && Array.isArray(element.patterns) && element.patterns.includes('invoke')) {
    operation = 'invoke'
    args = { ...requireElement(), pattern: 'invoke' }
  } else if (['click','double_click','middle_click','right_click','move'].includes(name)) {
    if (detail !== undefined) requireWindow()
    args = detail === undefined ? requireElement() : { ...row(detail), coordinate_space: 'image_content' }
    if (step.hold_ms !== undefined) args.holdMs = step.hold_ms
    if (step.modifiers !== undefined) args.modifiers = step.modifiers
    if (name === 'double_click') { operation = 'click'; args.clickCount = 2 }
    if (name === 'middle_click') { operation = 'click'; args.button = 'middle' }
    if (name === 'right_click') { operation = 'click'; args.button = 'right' }
  } else if (name === 'drag' || name === 'drag_to') {
    operation = 'move'
    if (name === 'drag') {
      requireWindow()
      const drag = row(detail), to = row(drag.to)
      args = { ...row(drag.from), coordinate_space: 'image_content', drag: { toX: to.x!, toY: to.y! } }
    } else {
      if (typeof detail !== 'string') throw new Error('从控件拖动时请使用目标控件引用；按截图拖动使用 drag 的起点和终点。')
      args = { ...requireElement(), drag: { toElementId: otherElement(detail) } }
    }
  } else if (name === 'type') args = { ...requireElement(), text: detail! }
  else if (name === 'key') { requireWindow(); args = { keys: detail! } }
  else if (name === 'scroll') args = { ...elementArgs, direction: detail!, ...(options.amount !== undefined ? { amount: options.amount } : {}) }
  else if (['minimize', 'maximize', 'restore', 'close', 'resize', 'move_window'].includes(name)) {
    requireWindow()
    operation = 'window_control'
    args = { action: name === 'move_window' ? 'move' : name, ...(detail === undefined ? {} : row(detail)) }
  } else {
    operation = 'invoke'
    const value = action==='transform_resize' ? {width:step.width!,height:step.height!}
      : action==='transform_rotate' ? step.degrees
      : action==='scroll_percent' ? {horizontalPercent:step.horizontal!,verticalPercent:step.vertical!} : detail
    if (action==='scroll_percent' && ![step.horizontal,step.vertical].every(n=>typeof n==='number' && (n===-1 || n>=0 && n<=100)))
      throw new Error('滚动百分比须为 0 至 100，不调整的一轴填 -1。')
    if (action==='transform_resize' && !(Number(step.width)>0 && Number(step.height)>0)) throw new Error('控件尺寸须为正数。')
    args = { ...requireElement(), pattern: name, ...(value === undefined ? {} : { value }) }
  }
  if (options.amount !== undefined && operation !== 'scroll') {
    throw new Error('滚动量仅限滚动，继续执行仅限批量动作。')
  }
  return { device_id: page.route.device_id!, based_on: page.observation, action: operation, arguments: args }
}
