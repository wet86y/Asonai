/** 编译及源码测试时由锁定官方操作实现生成。 */
import type { CuaOperation } from '@deepseek-ai/dsh-cua/api'
import type { Json } from '../shared/protocol.js'

export declare class CuaCoordinates {
  parameters(request: CuaOperation): Record<string, Json>
  screenshot(appHandle: string, windowId: string, bounds: {width:number;height:number}, image: {width:number;height:number}): void
}

export declare function observeNativeWindows(request: Extract<CuaOperation, {method:'getState'|'listWindows'}>, result: Json, coordinates: CuaCoordinates): Json
export declare class NativeError extends Error { readonly code: string }
