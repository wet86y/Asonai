import test from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { NativeApprovalTools } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/native-approval-tools.js'

// 模拟受管工具登记和出站执行通道，不加载个人资料或连接真实设备。
test('独立主机命令在同一作用域只登记一次，审批前零派发，审批与成功回执均通过官方校验',async()=>{
  const listeners=new Map(), tools=new Map(), jobs=[], sent=[]
  const signal=new AbortController().signal
  const target={host_id:'主机',device_id:'execution-host:fixture:1',workspace_id:'目录',path:'/fixture',cwd:'/fixture',
    display_name:'独立夹具',server:false}
  const agent={id:'root',session:{id:'root'},ctx:{
    plugin(){},effect(){},tools:{setRoot(){return ()=>{}},guard(){},get:name=>tools.get(name),
      register(tool){assert.equal(tools.has(tool.name),false,tool.name+' 重复登记');tools.set(tool.name,tool)},
      async resolve(){return {dispose(){}}},
      async execute({calls}){
        const results=[]
        for(const call of calls){
          const value=await invoke(call.id,JSON.parse(call.arguments))
          results.push({callId:call.id,result:{isError:false,value,content:[]}})
        }
        return {results,additionalContexts:[]}
      }} }}
  const ctx={on:(name,listener)=>listeners.set(name,listener),agents:{list:()=>[agent]},
    get:name=>name==='sandboxPolicy'?{resolve:()=>({mode:'read-only'})}:name==='workingDirectory'?{get:()=>'/controller'}:undefined}
  Object.assign(agent.ctx,ctx)
  const receipt={job_id:'作业',approval_id:'审批',request_id:'请求',status:'waiting_approval'}
  const binding={state:'active',activationId:'激活',epoch:1,dshSessionId:'root',
    approvalJobs:{submit(_exec,spec){jobs.push(spec);return receipt}},
    routedExecution:{install(){},contexts:{hostsEnabled:true,validate(value){assert.equal(value,target)}},
      async prepare(){return target},
      async invoke(_exec,args,_background,approved){
        sent.push({args,approved})
        return {execution_device:target.device_id,host_id:target.host_id,workspace_id:target.workspace_id,output:'完成'}
      }}}
  const native=new NativeApprovalTools(ctx)
  native.install(agent,binding)
  native.install(agent,binding)
  const tool=tools.get('host_command')
  assert.equal(tool.isConcurrencySafe(),true)
  assert.ok(tool)
  async function invoke(callId,args){
    const exec={agent,name:tool.name,arguments:args,signal,callId}
    const verdict=await listeners.get('tools/pre-execute')(exec,async()=>({kind:'ask',reason:'策略要求确认'}))
    assert.equal(verdict.kind,'deny')
    assert.match(verdict.reason,/完全权限/)
    assert.equal(jobs.length,0)
    assert.equal(sent.length,0)
    const allowed=await listeners.get('tools/pre-execute')(exec,async()=>({kind:'allow'}))
    assert.equal(allowed.kind,'allow')
    return tool.execute(args,exec)
  }
  const args={host_id:target.host_id,command:':',description:'检查'}
  const result=await invoke('原请求',args)
  assert.deepEqual(sent,[{args:{command:':',description:'检查'},approved:false}])
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema,result),[])
  assert.equal(result.execution_device,target.device_id)
  assert.equal(jobs.length,0)
})
