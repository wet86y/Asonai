import test from 'node:test'
import assert from 'node:assert/strict'
import {DeviceExecution} from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/device-execution.js'
import {CallbackError} from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/callback.js'

function frozenFixture() {
  const calls=[]
  const binding={activationId:'active',voiceSessionId:'voice',dshSessionId:'root',epoch:1,revision:1,
    transferFile:async(...args)=>{calls.push(args);return {attachment:{attachmentId:'sha256:'+'a'.repeat(64),name:'input.pdf',bytes:3}}},
    attachments:{async *readFileStream(){yield Buffer.from('pdf')}}}
  const execution=new DeviceExecution(binding,{})
  const update=(generation)=>execution.contexts.update({core_session_id:'core-a',server_device_id:'host-real',
    interaction_device_id:'client',sequence:generation,devices:[{device_id:'client',connected:true,
      connection_generation:generation,executor_generation:generation+1,capabilities:['execution_v1'],
      workspaces:[{workspace_id:'workspace',scope_id:'scope',path:'D:\\client',temporary_path:'D:\\client\\tmp',default:true}]}]})
  update(7)
  const exec={agent:{id:'root'},name:'document_convert',arguments:{},signal:new AbortController().signal}
  return {binding,execution,update,exec,calls}
}

test('工作区写入可直接使用附加目录，但不授予相邻目录或完全权限', async () => {
  const execution = new DeviceExecution({}, {})
  const target = {device_id:'client', workspace_id:'workspace', path:'D:/work', cwd:'D:/work',
    directories:[{path:'E:/docs',scope_id:'docs-id'}]}
  execution.prepare = async () => target
  execution.contexts.validate = () => {}
  execution.dispatch = async (_exec, frozen, args, _signal, allowOutside) => {
    assert.equal(frozen, target)
    assert.equal(allowOutside, false)
    return args
  }
  const agent = {id:'root',session:{},ctx:{get:()=>({resolve:()=>({mode:'workspace-write'})})}}
  const write = file_path => execution.invoke({name:'write',agent,signal:new AbortController().signal},{file_path,content:'ok'})
  assert.equal((await write('E:/docs/result.txt')).file_path.replaceAll('\\','/'), 'E:/docs/result.txt')
  await assert.rejects(write('E:/docs-other/result.txt'), /超出工作区权限/u)
  await assert.rejects(write('E:/docs/../result.txt'), /超出工作区权限/u)
})

test('办公转换期间同设备重连，原产物不能在新代次写回',async()=>{
  const f=frozenFixture(),entered=Promise.withResolvers(),release=Promise.withResolvers()
  const work=f.execution.document(f.exec,{input:'input.pdf'},{async execute(){entered.resolve();await release.promise;return {file:'MUST_NOT_READ_OR_UPLOAD'}}})
  await entered.promise;f.update(9);release.resolve()
  try {await assert.rejects(work,/EXECUTION_TARGET_STALE/u);assert.equal(f.calls.length,1)}
  finally {await f.execution.retireDocuments()}
})

test('大参数附件准备期间同设备重连，原命令不暂存也不派发',async()=>{
  const f=frozenFixture(),entered=Promise.withResolvers(),release=Promise.withResolvers()
  f.binding.attachments.saveFile=async()=>{entered.resolve();await release.promise;return {attachmentId:'sha256:'+'a'.repeat(64),name:'parameters.json',bytes:40000}}
  const target=await f.execution.prepare(f.exec)
  const work=f.execution.dispatch(f.exec,target,{command:'x'.repeat(40000)},f.exec.signal,false)
  await entered.promise;f.update(9);release.resolve()
  await assert.rejects(work,/EXECUTION_TARGET_STALE/u);assert.equal(f.calls.length,0)
})

test('原生执行流断开保留原任务与设备编号，明确准入拒绝保持原原因', async () => {
  const f = frozenFixture(), requests = []
  const target = await f.execution.prepare(f.exec)
  f.binding.callbacks = { stream: async (_path, body) => { requests.push(body); throw new Error('模拟终态回执丢失') } }
  await assert.rejects(f.execution.dispatch(f.exec, target, {}, f.exec.signal, false), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN')
    assert.deepEqual(error.task, { device_id: target.device_id, task_id: requests[0].request_id })
    assert.ok(error.message.includes(requests[0].request_id))
    return true
  })
  assert.equal(requests.length, 1, '丢失回执不重复执行')
  f.binding.callbacks.stream = async (_path, body) => { requests.push(body); return {} }
  await assert.rejects(f.execution.dispatch(f.exec, target, {}, f.exec.signal, false), error => {
    assert.equal(error.code, 'OUTCOME_UNKNOWN')
    assert.equal(error.task.task_id, requests[1].request_id)
    return true
  })
  assert.equal(requests.length, 2, '流结束但缺少终态也只派发一次')
  const denied = new CallbackError(409, '审批或代次已失效，尚未执行')
  f.binding.callbacks.stream = async () => { throw denied }
  await assert.rejects(f.execution.dispatch(f.exec, target, {}, f.exec.signal, false), error => error === denied)
})

for (const description of ['终态未知回归', undefined]) test('命令准备超时后失去原终态时保留未知错误，不合成已停止的成功回执：'+(description ?? '省略说明'),async()=>{
  let task,killCount=0,removeCount=0
  const registry={
    start(spec){assert.ok(!spec.label.includes('undefined'));task=spec.run({append(){},updateProgress(){}});return 'owned-command'},
    async wait(){return {status:'running'}},
    kill(){++killCount;task.cancel()},
    remove(){++removeCount},
  }
  const ctx={get:name=>name==='jobs'?registry:name==='shell'?{resolve:()=>({timeoutMs:1})}:undefined}
  const execution=new DeviceExecution({},ctx)
  const target={device_id:'client',workspace_id:'workspace',path:'D:\\workspace',cwd:'D:\\workspace',scope_id:'scope',
    connection_generation:1,executor_generation:1,capabilities:['execution_v1']}
  execution.prepare=async()=>target
  execution.contexts.validate=()=>{}
  execution.dispatch=async(_exec,frozen,_args,signal)=>{
    assert.equal(frozen,target)
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('UNKNOWN_RESULT: 原命令终态未确认')),{once:true}))
  }
  const agent={id:'agent',session:{},ctx:{get:()=>({resolve:()=>({mode:'workspace-write'})})}}
  await assert.rejects(execution.invoke({agent,name:'pwsh',callId:'original-call',signal:new AbortController().signal},
    {command:'Write-Output value',...(description ? {description} : {})}),/UNKNOWN_RESULT/u)
  assert.equal(killCount,1)
  assert.equal(removeCount,0,'未知操作保留原生作业，不能假装已结算后清除')
})
