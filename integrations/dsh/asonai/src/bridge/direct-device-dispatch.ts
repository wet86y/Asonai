import { executionId } from '../shared/execution-identity.js'
import { randomUUID } from 'node:crypto'
import { operationFingerprint, type SubmitDeviceOperation } from '../shared/device-operation.js'
import type { Binding } from './contracts.js'
import type { Json } from '../shared/protocol.js'

type Receipts = Map<string, { digest: string; result: Promise<Record<string, Json>> }>

/** 供应商可能在不同步骤复用调用编号。相同步骤重试仍须取得原有回执。 */
export function directDeviceDispatch(binding: Binding): SubmitDeviceOperation {
  let scope: string | undefined
  const legacy: Receipts = new Map()
  let steps = new WeakMap<object, Receipts>()
  return async (exec,spec)=>{
    const activation=executionId(binding)
    const current=()=>!!activation && activation===executionId(binding) && binding.state==='active' && !exec.signal.aborted
    if (!current()) throw Error('当前任务已结束。')
    if(scope!==activation){legacy.clear();steps=new WeakMap();scope=activation}
    const calls = exec.toolStep ? steps.get(exec.toolStep) ?? new Map() : legacy
    if (exec.toolStep) steps.set(exec.toolStep, calls)
    const key=JSON.stringify([exec.agent?.id,exec.callId,spec.toolName])
    const digest=operationFingerprint([spec.deviceId??null,spec.operation])
    const previous=calls.get(key)
    if(previous){
      if(previous.digest!==digest)throw Error('同一工具调用编号不能用于不同操作。')
      return previous.result
    }
    const result=Promise.resolve().then(()=>{
      if(!current())throw Error('当前任务已结束。')
      if(spec.outsideWorkspace===true &&
          exec.agent?.ctx.get('sandboxPolicy')?.resolve({session:exec.agent.session}).mode!=='danger-full-access')
        throw Error('当前操作超出工作区权限，请开启「完全权限」后重试。')
      return spec.execute(exec.signal,spec.requestId??randomUUID(),current)
    })
    calls.set(key,{digest,result})
    return result
  }
}
