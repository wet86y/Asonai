/** 官方基础参数只使用官方模式；这里只声明业务扩展的封闭参数。 */
import { z } from 'zod'
import { SystemInputRequest } from '@deepseek-ai/dsh-cua/protocol'
const window = { appHandle:z.string().min(1),windowId:z.string().min(1),snapshotId:z.string().min(1) }
const extensions = {
  inspectWindow:z.object({appHandle:z.string().min(1),windowId:z.string().min(1),snapshotId:z.string().min(1).optional(),elementId:z.string().min(1).optional()}).strict()
    .refine(value=>(value.elementId===undefined)===(value.snapshotId===undefined),'控件交接须来自当前窗口快照。'),
  readText:z.object({...window,elementId:z.string().min(1),maxLength:z.number().int().min(1).max(20000).optional()}).strict(),
  readTable:z.object({...window,elementId:z.string().min(1),maxCells:z.number().int().min(1).max(2000).optional()}).strict(),
  manageWindow:z.object({...window,snapshotId:z.string().min(1).optional(),operation:z.enum(['move','resize','minimize','maximize','restore','close']),
    x:z.number().int().optional(),y:z.number().int().optional(),width:z.number().int().positive().optional(),height:z.number().int().positive().optional()}).strict().superRefine((value,ctx)=>{
    const expected=value.operation==='move'?['x','y']:value.operation==='resize'?['width','height']:[]
    for(const key of ['x','y','width','height'] as const)if(expected.includes(key)!==(value[key]!==undefined))ctx.addIssue({code:'custom',message:'窗口操作字段与动作不符',path:[key]})
  }),
}
const business={
  sceneAction:z.object({appHandle:z.string().min(1),windowId:z.string().min(1),ref:z.string().min(1),
    action:z.enum(['invoke','select','expand','collapse','setValue']),value:z.string().optional()}).strict()
    .refine(p=>(p.action==='setValue')===(p.value!==undefined),'只有写值操作携带目标值。'),
  expandRecord:z.object({appHandle:z.string().min(1),windowId:z.string().min(1),containerId:z.string().min(1),
    rowRole:z.string().min(1),recordName:z.string().min(1).optional(),position:z.number().int().positive().optional(),
    buttonName:z.string().min(1).optional()}).strict().refine(p=>(p.recordName===undefined)!==(p.position===undefined),'记录名称和当前位置必须二选一。'),
  waitWindow:z.object({appHandle:z.string().min(1),windowId:z.string().min(1),title:z.string().min(1).max(2048),timeoutMs:z.number().int().min(1).max(10000).optional()}).strict(),
  findControl:z.object({appHandle:z.string().min(1),windowId:z.string().min(1),role:z.string().min(1).max(80),name:z.string().max(2048),timeoutMs:z.number().int().min(1).max(10000).optional()}).strict(),
  waitControl:z.object({...window,elementId:z.string().min(1),condition:z.enum(['read','value','enabled','disabled','focused','gone']),value:z.string().max(2048).optional(),timeoutMs:z.number().int().min(1).max(10000).optional()}).strict()
    .refine(value=>(value.condition==='value')===(value.value!==undefined),'只有正文匹配条件需要预期值。'),
  replaceTextVerified:z.object({...window,elementId:z.string().min(1),text:z.string().max(10000),rollback:z.boolean().optional()}).strict(),
}
const elementMethods=new Set(['invoke','setValue','selectText','performAction','listActions','readText','readTable','waitControl','replaceTextVerified'])
const produces=(method:string,params:Record<string,unknown>)=>method==='waitWindow'?'window':method==='findControl'||method==='waitControl'&&params.condition!=='gone'?'control':undefined
export function boundProgramParameters(method:string,params:Record<string,unknown>,reference:Record<string,unknown>) {
  if(Object.keys(params).some(key=>['appHandle','windowId','snapshotId','elementId'].includes(key)))throw Error('前序目标的身份与控件字段由原生批次绑定。')
  const element=elementMethods.has(method)||['click','mouseMove'].includes(method)&&!('x' in params)
  if(element&&!reference.elementId)throw Error('该步骤需要前序控件结果。')
  return {...params,appHandle:reference.appHandle,windowId:reference.windowId,...(element?{snapshotId:reference.snapshotId,elementId:reference.elementId}:{})}
}
// 旧 relative（窗口千分坐标）与新 normalized 同义，不能解释为 moveBy（有符号位移）。
function coordinateNames(method:string, params:Record<string,unknown>) {
  if (!['mouseMove','click','drag','scroll'].includes(method) || !Object.hasOwn(params,'relative')) return params
  const {relative, ...rest} = params
  if ('normalized' in rest && rest.normalized !== relative) throw Error('窗口千分坐标参数互相冲突。')
  return {...rest, normalized:relative}
}
export function validateProgramOperation(method:string,params:unknown,batchStep=false): {method:string;params:Record<string,unknown>} {
  if(method==='batch') {
    const value=z.object({steps:z.array(z.object({method:z.string(),params:z.record(z.string(),z.unknown()),fromStep:z.number().int().nonnegative().optional()}).strict()).min(1).max(32),feedback:z.boolean()}).strict().parse(params)
    for(const [index,step] of value.steps.entries()) {
      step.params=coordinateNames(step.method,step.params)
      if(['batch','getApp','launchApp','inspectWindow','getCapabilities','listApps','findApps','getActionSchema','activate'].includes(step.method))throw Error('批次不接受嵌套、应用启动或观察交接；使用对应项目入口。')
      if(step.fromStep!==undefined){
        if(step.method==='sceneAction')throw Error('现场引用仅适用于采集时的原窗口。')
        const prior=value.steps[step.fromStep]
        if(step.fromStep>=index||!prior||!produces(prior.method,prior.params))throw Error('目标引用必须来自前序窗口或控件步骤。')
        const control=produces(prior.method,prior.params)==='control'
        validateProgramOperation(step.method,boundProgramParameters(step.method,step.params,{appHandle:'batch',windowId:'1',...(control?{snapshotId:'snapshot',elementId:'element'}:{})}),true)
      }else validateProgramOperation(step.method,step.params,true)
    }
    return {method,params:value}
  }
  if(method in business){if(!batchStep)throw Error('等待、查找和验证替换仅用于业务批次。');return {method,params:business[method as keyof typeof business].parse(params)}}
  const schema=extensions[method as keyof typeof extensions]
  if (schema) return {method,params:schema.parse(params)}
  if (params && typeof params === 'object' && !Array.isArray(params)) params=coordinateNames(method,params as Record<string,unknown>)
  return SystemInputRequest.parse({method,params})
}
