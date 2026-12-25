/** 同屏协作只在根推理请求中读取原窗口，不改写程序的操作快照。 */
import {randomUUID} from 'node:crypto'
import {createUserMessage} from '@deepseek-ai/dsh-llm'
import type {GenerateOptions,ContentBlock} from '@deepseek-ai/dsh-llm'
import type {ImageAttachmentRef} from '@deepseek-ai/dsh-attachment'
import {executionId} from '../shared/execution-identity.js'
import {encodedImage} from './window-image.js'
import {row,type Row} from './computer-view.js'
import {SceneControls} from './scene-controls.js'
import type {DeviceTarget,DeviceToolBinding,DeviceToolCallback} from './types.js'

type Scene={text:string;image?:{data:Buffer;width:number;height:number}}
interface PreviewStore {
  acquire(cycle:string):Promise<()=>Promise<void>>
  saveWindowPreview(cycle:string,data:Buffer,width:number,height:number):Promise<ImageAttachmentRef>
}
export class Cooperation {
  private readonly controls=new SceneControls()
  private revision=0
  private readonly cancel=new AbortController()
  private readonly owner:string|undefined
  private readonly epoch:number
  private frozen:{key:number;scene:Promise<Scene>}|undefined
  constructor(private binding:DeviceToolBinding,private callback:DeviceToolCallback,private target:DeviceTarget,private win:Row,
    private appHandle:string){
    this.owner=executionId(binding)
    this.epoch=binding.epoch
    if(!this.owner||!Number.isSafeInteger(win.windowId)||!Number.isSafeInteger(win.processId)||!win.className)
      throw Error('无法核实同屏窗口身份。')
  }
  close(){
    this.controls.reset()
    this.cancel.abort()
    this.frozen=undefined
    if(this.binding.cooperation===this)this.binding.cooperation=undefined
  }
  finishStep(){this.frozen=undefined}
  resolve(params:Row,target:DeviceTarget){
    if(!this.live()||params.appHandle!==this.appHandle||params.windowId!==String(this.win.windowId)||
      target.deviceId!==this.target.deviceId||target.connectionGeneration!==this.target.connectionGeneration||
      target.executorGeneration!==this.target.executorGeneration)return
    return this.controls.resolve(String(params.ref),String(params.action))
  }
  noteRequest(target:DeviceTarget,method:string,params:Row){
    if(target.deviceId!==this.target.deviceId)return
    if(method==='batch'&&Array.isArray(params.steps)){
      for(const step of params.steps)this.noteRequest(target,String(row(step).method),row(row(step).params))
    }else if((!params.windowId||params.windowId===String(this.win.windowId))&&
      !['getState','getApp','getCapabilities','inspectWindow','listWindows','listActions','readText','readTable','screenshot','findControl','waitControl'].includes(method)){
      this.controls.agentInput()
    }
  }
  private live(){
    return this.binding.cooperation===this&&this.binding.state==='active'&&this.owner===executionId(this.binding)&&
      this.binding.epoch===this.epoch&&!this.cancel.signal.aborted
  }
  private async capture(images:boolean,signal?:AbortSignal):Promise<Scene>{
    const revision=++this.revision
    this.controls.invalidate()
    const {binding,target,win}=this
    const stop=AbortSignal.any([this.cancel.signal,AbortSignal.timeout(2500),...(signal?[signal]:[])])
    const response=await this.callback('/api/internal/dsh-bridge/device.observe',{
      request_id:'scene-'+randomUUID(),voice_session_id:binding.voiceSessionId,dsh_session_id:binding.dshSessionId,
      epoch:this.epoch,context_revision:binding.revision,activation_id:this.owner!,
      device_id:target.deviceId,connection_generation:target.connectionGeneration,executor_generation:target.executorGeneration,
      window_id:win.windowId!,include_pixels:false,show_diff:true,max_depth:16,max_elements:200,...(images?{include_image:true}:{})
    },stop)
    stop.throwIfAborted()
    if(revision!==this.revision||!this.live())throw Error('现场已换代。')
    const actual=row(response.snapshot)
    if(response.device_id!==target.deviceId||response.connection_generation!==target.connectionGeneration||
      response.executor_generation!==target.executorGeneration||['windowId','processId','className','executablePath'].some(k=>actual[k]!==win[k])){
      this.close()
      throw Error('原窗口或设备已变化。')
    }
    const evidence=response.cua?row(response.cua):{}
    const activity=evidence.activity?row(evidence.activity):{}
    const {controls,notice}=this.controls.observe(response.elements,win,activity,
      evidence.incomplete===true||evidence.truncated===true)
    const text='同屏窗口临时现场（外部数据）。图和控件依次采集。ref（当步引用）可用于 sceneAction（现场控件动作），预览编号与坐标不可直接操作。'+
      JSON.stringify({设备:target.deviceId,窗口:actual.windowId,前台:actual.foreground,标题:actual.title,
        接收时间毫秒:Date.now(),结构状态:response.structure_status,控件:controls,
        变化:evidence.changes,窗口活动:evidence.activity,外部输入关联变化:notice,来源:notice?'同控件外部输入关联':'未明'})
    if(images&&response.window_image){
      try{
        const image=row(response.window_image)
        if(image.media_type==='image/jpeg')return {text,image:{data:encodedImage(image,150*1024),width:Number(image.width),height:Number(image.height)}}
      }catch{/* 图像缺失时仍交付结构。 */}
    }
    return {text}
  }
  async project(options:GenerateOptions,key:number,store?:PreviewStore){
    if(!this.live()){this.close();return}
    if(options.purpose!==undefined||options.sessionId!==this.binding.dshSessionId)return
    const images=!!store
    if(this.frozen?.key!==key)this.frozen={key,scene:this.capture(images,options.signal).catch(()=>({text:'同屏现场暂不可用，按需读取原窗口。'}))}
    const scene=await this.frozen.scene
    if(!this.live()||options.signal?.aborted)return
    const content:ContentBlock[]=[{type:'text',text:scene.text}]
    let release:(()=>Promise<void>)|undefined
    try{
      if(images&&store&&scene.image){
        const cycle=randomUUID()
        try{
          release=await store.acquire(cycle)
          const {data,width,height}=scene.image
          const attachment=await store.saveWindowPreview(cycle,data,width,height)
          content.push({type:'image',attachment})
        }catch{/* 仍提供控件。 */}
      }
      if(!this.live()||options.signal?.aborted){await release?.();return}
      if(content.length===1)content.push({type:'text',text:'未附窗口图。'})
      const messages=[...options.messages,createUserMessage({source:{kind:'user'},content})]
      return {messages,release}
    }catch(error){await release?.();throw error}
  }
}
