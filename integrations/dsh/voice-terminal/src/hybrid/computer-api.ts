/** 官方对象唯一入口。原生观察是执行依据，此处只保存最近观察编号。 */
import {createCuaApi,type CuaApi,type CuaDispatch} from '@deepseek-ai/dsh-cua/api'
/** 构建适配后的官方工厂接收同一观察端口；其余对象合同沿用官方类型。 */
declare module '@deepseek-ai/dsh-cua/api' {
  function createCuaApi(dispatch:CuaDispatch,observationPort:Map<string,{snapshotId:string;windowId:string|undefined}>):CuaApi
}
import { StateResult } from '@deepseek-ai/dsh-cua/protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

declare const tools: Record<string, (args: unknown) => Promise<JsonValue>>
const host = tools // 仅可信初始化闭包捕获，用户程序不取得原始派发函数。
let device: string | undefined
let generation = 0
let changing=false
const observed = new Map<string,{snapshotId:string;windowId:string|undefined}>()
type Target = {appHandle:string;windowId?:string;generation:number}
const targets = new WeakMap<object,Target>()
let lastAction: {app:string;window?:string;epoch:number;time:number}|undefined
let sequence=0
const monitorable=new Set(['launchApp','show','activate','manageWindow','pressKey','typeText','paste','setValue',
  'selectText','invoke','performAction','click','mouseMove','scroll','drag'])
async function dispatch(method:string, params:object) {
  const current=++sequence
  lastAction=undefined
  const result=await (method==='batch'?host.computer_batch??host.cua:host.cua)!({method,params,...(device?{device_id:device}:{})})
  // 单步查找的回执只绑定该步的原窗口。多步批次不能借用首步的就绪证据。
  const steps=method==='batch'?(params as {steps:{method:string;params:object}[]}).steps:undefined
  const find=steps?.length===1&&steps[0]?.method==='findControl'?steps[0]:undefined
  const identity=(find?.params??params) as {appHandle?:string;windowId?:string}
  if(current===sequence&&identity.appHandle&&(monitorable.has(method)||method==='getState'||find)){
    lastAction={app:identity.appHandle,epoch:generation,time:Date.now(),...(identity.windowId?{window:identity.windowId}:{})}
  }
  return result
}
const factory=createCuaApi
function createApi() {
  const epoch=generation,selected=device
  const check=()=>{if(changing||epoch!==generation||selected!==device)throw Error('电脑对象代次已失效，请重新选择应用。')}
  const api=factory(async operation=>{check();const result=await dispatch(operation.method,operation.params);check();return result},observed)
  const getApp=api.getApp.bind(api)
  api.getApp=async selector=>{
    check()
    const app=await getApp(selector);check()
    const appHandle=app.appHandle
    targets.set(app,{appHandle,generation:epoch})
    const getWindow=app.getWindow.bind(app)
    app.getWindow=async id=>{
      check();const window=await getWindow(id);check()
      targets.set(window,{appHandle,windowId:window.windowId,generation:epoch})
      return window
    }
    return app
  }
  return api
}
let api=createApi()
const snapshotMethods=new Set(['invoke','setValue','selectText','click','mouseMove','scroll','drag','readText','readTable','performAction','listActions','waitControl','replaceTextVerified'])
async function transition(action:()=>Promise<JsonValue>,selected?:string){
  if(changing)throw Error('设备或权限正在切换。')
  changing=true;generation++;observed.clear()
  try{const value=await action();if(selected!==undefined)device=selected;return value}
  finally{changing=false;api=createApi()}
}
function target(value:object) {
  const ref=targets.get(value)
  if(!ref||ref.generation!==generation)throw Error('需要本程序当前设备的官方应用或窗口对象。')
  return ref
}
function parameters(window:object,params:Record<string,unknown>={},method?:string) {
  const ref=target(window),current=observed.get(ref.appHandle)
  if(Object.keys(params).some(key=>['appHandle','windowId','snapshotId','owner','generation','device_id'].includes(key)))throw Error('身份与快照字段由可信适配提供。')
  return {...params,appHandle:ref.appHandle,...(ref.windowId?{windowId:ref.windowId}:{}),
    ...(method&&snapshotMethods.has(method)&&current&&current.windowId===ref.windowId?{snapshotId:current.snapshotId}:{})}
}
async function extension(method:string,window:object,params:Record<string,unknown>) {
  return dispatch(method,parameters(window,params,method))
}
// inputWindow（由主动输入定位窗口）。只匹配当前执行设备实际运行的程序。
type InputSource = {窗口?:number;进程?:number;类型?:string;windowId?:number;processId?:number;className?:string}
async function inputWindow(source:InputSource) {
  const pid=source.进程??source.processId
  const id=source.窗口??source.windowId
  const kind=source.类型??source.className
  const current=api
  const apps=await current.listApps()
  const matches=apps.filter(app=>app.pid===pid && app.isRunning)
  if(!pid||!id||matches.length!==1)throw Error('来源程序已变化或不能唯一定位，请按当前设备重新观察。')
  const app=await current.getApp(matches[0]!.id)
  const win=await app.getWindow(String(id))
  const actual=await dispatch('programInputIdentity',parameters(win)) as {windowId:number;processId:number;className:string}
  if(current!==api||actual.windowId!==id||actual.processId!==pid||(kind&&actual.className!==kind))
    throw Error('来源窗口身份已变化，请重新观察。')
  return win
}
const project = {
  inputWindow,
  // inputAt（按同屏控件引用写入完整目标值），复用原值核对与操作回执。
  async inputAt(window:object, ref:string, value:string):Promise<JsonValue> {
    return project.batch([{target:window,method:'sceneAction',params:{ref,action:'setValue',value}}])
  },
  async pointerStep(window:object,intent:string,method:'toggleMouse'|'mouseMove',params:Record<string,unknown>){
    if(!target(window).windowId||!['toggleMouse','mouseMove'].includes(method)||typeof intent!=='string'||!/^[0-9a-f]{32}$/.test(intent))
      throw Error('请提供原手势的窗口、意图编号及按下或移动操作。')
    return dispatch('programPointerStep',{intent,method,fields:parameters(window,{...params,useSystemInput:true},method)})
  },
  async mode(mode:'shared'|'background',window?:object){
    if(mode==='background')return dispatch('programBackground',{})
    if(mode!=='shared'||!window||!target(window).windowId)throw Error('同屏协作需要当前设备的窗口对象。')
    return dispatch('programShared',parameters(window))
  },
  // delay（固定延时）只受宿主取消和总超时约束；拒绝系统计时器会截断的值。
  async delay(ms:number) {
    if(!Number.isInteger(ms)||ms<0||ms>2147483647)throw RangeError('固定延时须为 0 至 2147483647 的整数毫秒。')
    await new Promise<void>(done=>setTimeout(done,ms))
  },
  // 执行器内部的串行缓冲。原计时始终独立；迟到、失败或过期的监听不改变脚本结果。
  _buffer(done:()=>void,ms:number,receiver:()=>object,kind:string,title:string|string[],selector?:{role:string;name:string}) {
    let settled=false
    const timer=setTimeout(()=>{settled=true;done()},ms)
    const prior=lastAction
    try {
      if(!prior||changing||prior.epoch!==generation||Date.now()-prior.time>2000)return
      const ref=targets.get(receiver())
      if(!ref||ref.generation!==generation||ref.appHandle!==prior.app||
        (ref.windowId!==undefined&&prior.window!==ref.windowId))return
      void host.cua!({method:'programReady',params:{kind,title,ms,...(selector?{selector}:{})}}).then(ready=>{
        if(ready===true&&!settled&&prior===lastAction&&!changing&&generation===prior.epoch){
          settled=true;clearTimeout(timer);done()
        }
      }).catch(()=>{})
    }catch{/* 无法确认接收者时原计时继续。 */}
  },
  readText:(window:object,elementId:string,options:object={})=>extension('readText',window,{...options,elementId}),
  readTable:(window:object,elementId:string,options:object={})=>extension('readTable',window,{...options,elementId}),
  async observationTarget(window:object,elementId?:string){
    const ref=target(window),current=observed.get(ref.appHandle)
    if(!ref.windowId)throw Error('观察交接需要当前窗口对象。')
    if(elementId!==undefined&&(!elementId.trim()||current?.windowId!==ref.windowId))throw Error('控件交接需要该窗口最新结构快照中的控件编号。')
    return dispatch('inspectWindow',parameters(window,elementId===undefined?{}:{elementId},elementId===undefined?undefined:'readText'))
  },
  manageWindow:(window:object,operation:string,options:object={})=>extension('manageWindow',window,{...options,operation}),
  async batch(steps:{target:object|{fromStep:number};method:string;params?:Record<string,unknown>}[],options:{feedback?:boolean}={}) {
    if(!Array.isArray(steps)||steps.length<1||steps.length>32)throw Error('批次需要一至三十二步。')
    const input=steps.map((step,index)=>{
      if(!targets.has(step.target)&&'fromStep' in step.target){
        const fromStep=step.target.fromStep
        if(!Number.isInteger(fromStep)||typeof fromStep!=='number'||fromStep<0||fromStep>=index)throw Error('批次目标只能引用前序结果。')
        const params={...step.params}
        if(Object.keys(params).some(key=>['appHandle','windowId','snapshotId','elementId','owner','generation','device_id'].includes(key)))throw Error('身份与快照字段由可信适配提供。')
        return {method:step.method,params,fromStep}
      }
      return {method:step.method,params:parameters(step.target,step.params,step.method)}
    })
    const affected=new Set(input.flatMap(step=>typeof step.params.appHandle==='string'?[step.params.appHandle]:[]))
    try {
      const result=await dispatch('batch',{steps:input,feedback:options.feedback!==false}) as Record<string,JsonValue>
      for(const app of affected)observed.delete(app)
      if(result.observation) {
        const state=StateResult.parse(result.observation)
        if(affected.has(state.appHandle)&&state.windowId)observed.set(state.appHandle,{snapshotId:state.snapshotId,windowId:state.windowId})
      }
      return result
    } catch(error) {for(const app of affected)observed.delete(app);throw error}
  },
  task:(task_id:string,device_id?:string)=>host.device_task_query!({task_id,device_id:device_id??''}),
}
// 内部候选只由运行器生成，不列为公开项目方法。
Object.defineProperty(project,'_buffer',{enumerable:false,writable:false,configurable:false})
const root=Object.fromEntries(Object.keys(api).map(key=>[key,(...args:unknown[])=>{if(changing)throw Error('设备或权限正在切换。');const fn=api[key as keyof typeof api] as (...input:unknown[])=>unknown;return fn.apply(api,args)}]))
// 清单回执独立于设备操作，维护失败时允许程序继续。
const task = {
  async update(update: unknown) {
    try { return await host.computer_progress!({update}) }
    catch (error) { return {accepted:false, detail:String(error)} }
  },
}
Object.assign(globalThis,{task,cua:Object.assign(root,{
  device:(device_id:string)=>transition(()=>host.computer_device!({device_id}),device_id),
  permission:{
    status:(args:object={})=>host.device_permission!({...args,action:'status',...(device?{device_id:device}:{})}),
  },project,
})})
