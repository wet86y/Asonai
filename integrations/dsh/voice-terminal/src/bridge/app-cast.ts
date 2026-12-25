import { executionId } from '../shared/execution-identity.js'
/** 产品受管投屏：官方状态机唯一持有捕获生命周期，像素始终走原生设备信道。 */
import {randomUUID} from 'node:crypto'
import {ManagedAppCast,nativeCaptureError,type CaptureOutput} from './app-cast-state.js'
import type {Binding} from './contracts.js'
import {record} from '../shared/json-record.js'
import type {Json} from '../shared/protocol.js'

export class ManagedPreviews {
  private viewers=new Map<string,{
    session:string;activation:string;lifetime:AbortController;state:ManagedAppCast;queue:Record<string,Json>[];
    requests:Map<string,(value:Record<string,unknown>)=>void>;finished:Map<string,{promise:Promise<void>;resolve:()=>void;done:boolean}>;authorized:Set<string>;
    casts:Map<string,{callbacks:Parameters<CaptureOutput['run']>[3];reject:(error:Error)=>void}>;last:number;ready:Promise<void>
  }>()
  constructor(private bindings:Map<string,Binding>,private logger:{warn(error:unknown):void}){}
  async exchange(body:Record<string,unknown>):Promise<Record<string,Json>> {
    const key=body.viewer
    if(typeof key!=='string'||!/^[a-f0-9]{32}$/.test(key)||!Array.isArray(body.events)||body.events.length>64)throw Error('投屏交换字段无效。')
    let viewer=this.viewers.get(key)
    if(!viewer){
      const binding=typeof body.dsh_session_id==='string'?this.bindings.get(body.dsh_session_id):undefined
      if(!binding||binding.state!=='active'||!executionId(binding)||body.activation_id!==executionId(binding))throw Error('投屏激活已失效。')
      if(this.viewers.size>=8)throw Error('投屏观看连接已满。')
      const lifetime=new AbortController(),queue:Record<string,Json>[]=[],requests=new Map<string,(value:Record<string,unknown>)=>void>(),finished=new Map<string,{promise:Promise<void>;resolve:()=>void;done:boolean}>(),authorized=new Set<string>(),casts=new Map<string,{callbacks:Parameters<CaptureOutput['run']>[3];reject:(error:Error)=>void}>()
      const send=(message:Record<string,Json>)=>{if(queue.length>=64){lifetime.abort();return}queue.push(message)}
      const output:CaptureOutput={
        check:async()=>{},closeIfIdle:async()=>{},
        resolveWindow:async(windowKey,signal)=>{
          const id=randomUUID();send({kind:'resolve',id,window_key:windowKey})
          return new Promise<string|null>((resolve,reject)=>{
            let timer:ReturnType<typeof setTimeout>|undefined
            const cancel=()=>{clearTimeout(timer);requests.delete(id);reject(Error('投屏窗口解析已取消。'))}
            if(signal.aborted){cancel();return}
            signal.addEventListener('abort',cancel,{once:true})
            timer=setTimeout(cancel,10000)
            requests.set(id,value=>{clearTimeout(timer);signal.removeEventListener('abort',cancel);requests.delete(id);
              if(value.ok!==true)reject(nativeCaptureError(String(value.code??'capture_failed')));else resolve(typeof value.window_key==='string'?value.window_key:null)})
          })
        },
        run:async(id,windowKey,signal,callbacks)=>{
          await new Promise<void>((resolve,reject)=>{casts.set(id,{callbacks,reject});send({kind:'capture',id,window_key:windowKey});const close=()=>{casts.delete(id);try{send({kind:'stop',id})}finally{resolve()}};if(signal.aborted)close();else signal.addEventListener('abort',close,{once:true})})
        },
      }
      const state=new ManagedAppCast({logger:this.logger},output)
      let opened!:()=>void
      const ready=new Promise<void>(resolve=>{opened=resolve})
      viewer={session:String(body.dsh_session_id),activation:String(body.activation_id),lifetime,state,queue,requests,finished,authorized,casts,last:performance.now(),ready}
      this.viewers.set(key,viewer)
      void(async()=>{try{for await(const states of state.events(key,lifetime.signal)){send({kind:'state',windows:states as Json[]});opened()}}catch(error){this.logger.warn(error);lifetime.abort()}finally{opened();for(const done of finished.values())done.resolve();await state.dispose();this.viewers.delete(key)}})()
    }
    viewer.last=performance.now();await viewer.ready
    for(const input of body.events){
      const event=record(input),kind=event.kind
      if(kind==='authorize'&&typeof event.task==='string'){
        const binding=this.bindings.get(viewer.session)
        if((binding && executionId(binding))!==viewer.activation)continue
        if(viewer.authorized.size>=128){const expired=[...viewer.authorized].find(task=>viewer.finished.get(task)?.done);if(!expired)continue;viewer.authorized.delete(expired);viewer.finished.delete(expired)}
        viewer.authorized.add(event.task)
      }
      else if(kind==='access'){
        if(typeof event.window_key!=='string'||typeof event.task!=='string'||!viewer.authorized.has(event.task))continue
        let completion=viewer.finished.get(event.task)
        if(!completion){let finish!:()=>void;const promise=new Promise<void>(resolve=>{finish=resolve});completion={promise,resolve:finish,done:false};viewer.finished.set(event.task,completion)}
        void viewer.state.access(key,{windowId:event.window_key,appName:'电脑窗口',finished:completion.promise}).catch(error=>this.logger.warn(error))
      }else if(kind==='finished'&&typeof event.task==='string'){let completion=viewer.finished.get(event.task);if(!completion){completion={promise:Promise.resolve(),resolve:()=>{},done:true};viewer.finished.set(event.task,completion)}completion.done=true;completion.resolve()}
      else if(kind==='activation-ended'){const owned=viewer;void viewer.state.endActivation(key).then(()=>owned.queue.push({kind:'retired'})).catch(error=>this.logger.warn(error))}
      else if(kind==='close'){viewer.lifetime.abort()}
      else if(kind==='resolved'&&typeof event.id==='string'){viewer.requests.get(event.id)?.(event)}
      else if(typeof event.id==='string'){
        const capture=viewer.casts.get(event.id)
        if(kind==='ready'&&typeof event.width==='number'&&typeof event.height==='number')capture?.callbacks.ready({kind:'project-pixels',capture_id:event.id},{title:'',width:event.width,height:event.height})
        else if(kind==='lost')capture?.reject(nativeCaptureError(String(event.code??'capture_failed')))
      }
    }
    return {commands:viewer.queue.splice(0)}
  }
  check(){for(const viewer of this.viewers.values())if(performance.now()-viewer.last>5000)viewer.lifetime.abort()}
  async dispose(){for(const viewer of this.viewers.values())viewer.lifetime.abort();await Promise.all([...this.viewers.values()].map(viewer=>viewer.state.dispose()))}
}
