/** 构建时由锁定官方状态机生成；此处仅声明产品的像素输出端口。 */
export interface CaptureOutput {
  check():Promise<void>
  resolveWindow(key:string,signal:AbortSignal):Promise<string|null>
  run(id:string,key:string,signal:AbortSignal,callbacks:{ready(media:object,window:object):void;resize(width:number,height:number):void;ended():void}):Promise<void>
  closeIfIdle():Promise<void>
}
export declare class ManagedAppCast {
  constructor(owner:{logger:{warn(error:unknown):void}},output:CaptureOutput)
  access(viewer:string,event:{windowId:string;appName:string;finished:Promise<void>}):Promise<void>
  endActivation(viewer:string):Promise<void>
  events(viewer:string,signal:AbortSignal):AsyncGenerator<unknown[]>
  dispose():Promise<void>
}

export declare function nativeCaptureError(code:string):Error
