import { DeviceExecution } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/device-execution.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import { z } from 'zod'
import { ExecutionHosts } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/execution-hosts.js'
import { ordinaryAccount, registration, clientConfig, pinnedLine, singleUseTransport } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/execution-host-ssh.js'
import { hostOperation } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/execution-host-worker.js'
import { ExecutionContexts } from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/bridge/execution-context.js'

// 所有连接均为内存模拟或子进程双向管道。没有真实账号、个人配置或网络。
const publicBytes = Buffer.from('仅用于登记测试')
const config = {display_name:'合成主机',address:'fixture.invalid',port:2222,username:'fixture',
  host_key_sha256:'SHA256:'+createHash('sha256').update(publicBytes).digest('base64url').replaceAll('-','+').replaceAll('_','/'),
  workspaces:['/data/project']}
const signal = new AbortController().signal
async function temporary(t,dispose) {
  const base = await realpath(process.env.VOICE_OBSERVATION_TEST_ROOT ?? tmpdir())
  const dir = await mkdtemp(join(base,'execution-fixture-'))
  t.after(async () => {
    await dispose?.()
    assert.equal(await realpath(dir),dir)
    assert.ok(dir.startsWith(join(base,'execution-fixture-')))
    await rm(dir,{recursive:true,force:true})
  })
  return dir
}
test('登记仅信任手工核对的指纹，拒绝额外凭据字段、非绝对路径、根目录和未知公钥',()=>{
  assert.deepEqual(registration.parse(config),config)
  for (const patch of [{password:'模拟'},{workspaces:['relative']},{workspaces:['/']},{address:'-flag'},{port:0}])
    assert.equal(registration.safeParse({...config,...patch}).success,false)
  const line = 'fixture.invalid ssh-ed25519 '+publicBytes.toString('base64')
  assert.equal(pinnedLine(config,line),'[fixture.invalid]:2222 ssh-ed25519 '+publicBytes.toString('base64')+'\n')
  assert.throws(()=>pinnedLine(config,'fixture.invalid ssh-ed25519 YWJj'),/指纹/)
  const options = clientConfig(config,'/fixture')
  for(const rule of ['StrictHostKeyChecking yes','GlobalKnownHostsFile none','IdentityAgent none','IdentitiesOnly yes','PasswordAuthentication no','UpdateHostKeys no'])
    assert.ok(options.includes(rule))
})

test('准备连接仅允许一次，禁止普通调用再次部署或静默信任新指纹',async()=>{
  const ended = Promise.withResolvers()
  let opens=0, disconnected=0
  const transport=singleUseTransport({async open({confirm}) {
    opens++
    assert.equal(await confirm({}),false)
    return {ended:ended.promise}
  }},()=>disconnected++)
  await transport.open({signal,confirm:async()=>true})
  ended.resolve(new Error('模拟断线'))
  await assert.rejects(transport.open({signal}),/失效/)
  assert.equal(opens,1)
  assert.equal(disconnected,1)
  assert.equal(transport.copy,undefined)
})

async function fixture(t, checked=false) {
  const dir=await temporary(t)
  const calls=[], channels=[]
  let arch='x64'
  const provider={
    async identity(){return 'ssh-ed25519 YWJj VoxLock'},
    async inspect(){return {platform:'linux',arch,home:'/fixture',...(checked?{account:{id:'1042',shell:'/bin/sh'}}:{}),daemon_path:'/fixture/daemon.js',directories:config.workspaces,resources:[],components:[]}},
    async open(_dir,_id,_config,_plan,_signal,disconnect){
      const channel={disconnect,closed:0,reply:{version:'v1'}}
      channels.push(channel)
      return {capabilities:['execution_v1','host_read','host_write',...(checked?['host_checked_command']:[])],workspaces:[{path:config.workspaces[0],identity:'目录',writable:true}],
        close(){channel.closed++}, async run(call,mode){
          calls.push({call,mode})
          if (channel.reply instanceof Error) throw channel.reply
          return channel.reply
        }}
    }}
  const service=new ExecutionHosts(dir,provider)
  t.after(()=>service.close())
  const [row]=(await service.manage({operation:'register',config})).hosts
  const manage=(operation,fields={})=>service.manage({operation,host_id:row.host_id,...fields})
  async function wait(state) {
    for(let i=0;i<300;i++){
      const [value]=(await service.manage({operation:'list'})).hosts
      if(value.preparation_state===state)return value
      if(value.preparation_state==='reprepare')assert.fail(value.detail)
      await delay(10)
    }
    assert.fail('未进入预期主机状态 '+state)
  }
  async function inspect(){
    await manage('inspect')
    return (await wait('inspected')).confirmation
  }
  async function prepare(){
    const confirmation=await inspect()
    await manage('prepare',{confirmation})
    await wait('ready')
    return confirmation
  }
  const contexts=new ExecutionContexts(()=>service.devices())
  contexts.update({core_session_id:'核心',server_device_id:'server-local',interaction_device_id:'device-a',
    devices:[{device_id:'device-a',connected:true,connection_generation:1,executor_generation:1,capabilities:[],
      workspaces:[{workspace_id:'workspace',scope_id:'same',path:config.workspaces[0],temporary_path:'/tmp',default:true}]}]})
  return {service,channels,calls,row,manage,wait,prepare,inspect,contexts,dir,provider,change(){arch='arm64'}}
}

test('必须显式登记、核验和确认，检查后计划变化需重新确认，重启不会部署',async t=>{
  const {service,channels,row,manage,wait,prepare,inspect,change,dir,provider}=await fixture(t)
  assert.equal(row.preparation_state,'registered')
  assert.deepEqual(service.devices(),[])
  await assert.rejects(manage('prepare',{confirmation:randomUUID()}),/过期/)
  const confirmation=await inspect()
  assert.equal(channels.length,0)
  change()
  await manage('prepare',{confirmation})
  assert.match((await wait('reprepare')).detail,/发生变化/)
  assert.equal(channels.length,0)
  await assert.rejects(manage('prepare',{confirmation}),/过期/)
  await prepare()
  service.close()
  const cold=new ExecutionHosts(dir,provider)
  t.after(()=>cold.close())
  assert.equal((await cold.manage({operation:'list'})).hosts[0].preparation_state,'reprepare')
  assert.deepEqual(cold.devices(),[])
  assert.equal(channels.length,1)
  assert.equal(channels[0].closed,1)
})

test('同路径设备与主机隔离，单次选择不改默认目标，子代理不能换目标，掉线换代后原授权失效',async t=>{
  const {service,contexts,channels,row,prepare,manage,calls}=await fixture(t)
  const root={}, child={}, task='任务', host_id=row.host_id
  await prepare()
  const device=contexts.resolveCall(root,task,{})
  const target=contexts.resolveCall(root,task,{host_id})
  assert.equal(device.path,target.path)
  assert.notEqual(target.scope_id,device.scope_id)
  assert.equal(contexts.resolveCall(root,task,{}).device_id,device.device_id)
  assert.throws(()=>contexts.resolveCall(root,task,{host_id,device_id:'device-a'}),/CONFLICT/)
  assert.throws(()=>contexts.resolveCall(root,task,{device_id:target.device_id}),/CONFLICT/)
  contexts.selectHost(root,task,host_id)
  contexts.inherit(root,child,task)
  const snapshot=contexts.snapshot(child,task)
  assert.equal(contexts.resolveCall(child,task,{}).host_id,host_id)
  assert.throws(()=>contexts.resolveCall(child,task,{device_id:'device-a'}),/CONFLICT/)
  assert.throws(()=>contexts.select(child,task,'device-a'),/CONFLICT/)
  const execute=(actor,op,mode)=>service.execute(actor,target,op,{file_path:'same.txt'},mode,signal)
  await assert.rejects(execute(root,'host_command','read-only'),/不支持/)
  await assert.rejects(execute(root,'write','read-only'),/写入许可/)
  assert.equal(calls.length,0)
  assert.equal((await execute(root,'read','read-only')).host_id,host_id)
  await execute({},'write','workspace-write')
  assert.equal(calls[1].call.version,undefined)
  await execute(root,'write','workspace-write')
  assert.equal(calls[2].call.version,'v1')
  channels[0].disconnect()
  assert.throws(()=>contexts.resolveCall(root,task,{}),/UNAVAILABLE/)
  await prepare()
  const replacement=contexts.resolveCall(root,task,{host_id})
  assert.notEqual(target.connection_generation,replacement.connection_generation)
  assert.notEqual(target.scope_id,replacement.scope_id)
  assert.throws(()=>contexts.resolveCall(child,task,{}),/UNAVAILABLE/)
  assert.throws(()=>contexts.restoreInherited({},task,snapshot),/失效/)
  assert.throws(()=>contexts.validate(target),/STALE/)
  await assert.rejects(execute(root,'write','workspace-write'),/过期/)
  channels[0].disconnect()
  contexts.validate(replacement)
  await manage('remove')
  assert.deepEqual(service.devices(),[])
  assert.equal(calls.length,3)
})

for(const [label,reply,reason] of [
  ['工作区替换',{stale:true,executed:false},/身份已改变/],
  ['未知写入结果',Object.assign(new Error(),{code:'EXEC_HOST_OUTCOME_UNKNOWN'}),/禁止重放/],
])test(label+'只处理一次，撤销旧代次且不重试',async t=>{
  const {service,contexts,row,channels,prepare,calls}=await fixture(t)
  await prepare()
  const actor={}, target=contexts.resolveCall(actor,'任务',{host_id:row.host_id})
  channels[0].reply=reply
  const run=()=>service.execute(actor,target,'write',{file_path:'same.txt'},'workspace-write',signal)
  await assert.rejects(run(),reason)
  await assert.rejects(run(),/过期/)
  assert.equal(calls.length,1)
  assert.equal(channels.length,1)
  assert.equal(channels[0].closed,1)
})

test('官方执行主机在独立本地管道核验目录、同名材料、文件版本、越界与沙箱拒绝',async t=>{
  const dir=await temporary(t,async()=>{await ctx.fiber.dispose();await ended})
  const daemon=join(dir,'daemon.js')
  await copyFile(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-exec-host/daemon.js')),daemon)
  const ctx=new Context()
  const registry=new ExecHostRegistry(ctx,{maxFrameBytes:65536,maxMessageBytes:1024*1024,maxPending:4,
    cancelGraceMs:10000,killGraceMs:2000,connectTimeoutMs:10000})
  const handle=registry.handle('fixture')
  let ended

  ctx.effect(()=>registry.register({handle,displayName:'独立夹具'},singleUseTransport({
    async open(){
      const child=spawn(process.execPath,[daemon,'serve','--stdio'],{cwd:dir,windowsHide:true,
        env:{HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,TMPDIR:dir,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})},
        stdio:['pipe','pipe','pipe']})
      let error=''
      child.stderr.on('data',chunk=>{error+=chunk})
      ended=new Promise(resolve=>child.once('close',code=>resolve(new Error('守护进程退出 '+code+' '+error))))
      return {input:child.stdout,output:child.stdin,security:{kind:'authenticated-transport'},ended,close(){child.stdin.end()}}
    }
  },()=>{})))
  const run=registry.define(hostOperation,{result:z.record(z.string(),z.json())})
  const capabilities=await registry.capabilities(handle,{signal})
  assert.equal(capabilities.platform,process.platform)
  const a=join(dir,'a'), b=join(dir,'b')
  await mkdir(a);await mkdir(b)
  await writeFile(join(a,'same.txt'),'甲')
  await writeFile(join(b,'same.txt'),'乙')
  const call=(root,operation,identity,fields={},mode='read-only',version)=>run(handle,
    {root,daemon,operation,fields,...(identity?{identity}:{}),...(version?{version}:{})},
    {signal:AbortSignal.timeout(10000),awaitStop:true,sandbox:{mode,workspaceRoot:root}})
  const aa=await call(a,'probe',undefined,{},'workspace-write')
  const bb=await call(b,'probe',undefined,{},'workspace-write')
  assert.equal(typeof aa.identity,'string')
  assert.notEqual(aa.identity,bb.identity)
  if(capabilities.sandbox.enforcement==='none'){
    assert.equal(aa.command,false)
    await assert.rejects(call(a,'host_command',aa.identity,{command:':'}),/受限命令执行器/)
    if (process.platform === 'win32') {
      // 仅在本机临时目录通过官方标准管道执行固定输出，不联网、不读用户资料。
      const system=join(process.env.SystemRoot,'System32')
      const shell=join(system,'WindowsPowerShell','v1.0','powershell.exe')
      const output=execFileSync(shell,['-NoProfile','-NonInteractive','-Command',
        '$user=[Security.Principal.WindowsIdentity]::GetCurrent(); $user.User.Value; (New-Object Security.Principal.WindowsPrincipal($user)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'],
        {windowsHide:true,cwd:dir,encoding:'utf8',timeout:15000}).trim().split(/\r?\n/)
      const account=ordinaryAccount('win32',output[0],system)
      assert.ok(account)
      const request={root:a,identity:aa.identity,daemon,operation:'host_command',account,
        fields:{command:'Write-Output "fixture-confirmed"',justification:'本机隔离测试',sandbox_permissions:'danger-full-access'}}
      const execute=entry=>run(handle,entry,{signal:AbortSignal.timeout(30000),awaitStop:true,sandbox:{mode:'danger-full-access',workspaceRoot:a}})
      const rejected=await execute({...request,account:{...account,id:account.id+'1'}})
      assert.deepEqual(rejected,{accountRejected:true,executed:false})
      const reply=await execute(request)
      if (output[1]==='True') {
        assert.deepEqual(reply,{accountRejected:true,executed:false})
      } else {
        assert.equal(reply.exitCode,0)
        assert.equal(reply.stdout.trim(),'fixture-confirmed')
        assert.equal(reply.process_isolation,false)
        assert.match(reply.execution_policy,/无进程隔离/)
      }
    }
  }
  const fields={file_path:'same.txt'}
  const current=await call(a,'read',aa.identity,fields)
  assert.deepEqual(current.lines,['甲'])
  assert.deepEqual((await call(b,'read',bb.identity,fields)).lines,['乙'])
  await assert.rejects(call(a,'read',aa.identity,{file_path:join(b,'same.txt')}),/超出/)
  await assert.rejects(call(a,'write',aa.identity,{...fields,content:'禁止'}),/写入授权/)
  await call(a,'write',aa.identity,{...fields,content:'新版本'},'workspace-write',current.version)
  await assert.rejects(call(a,'write',aa.identity,{...fields,content:'旧版本'},'workspace-write',current.version),/变化/)
  assert.equal(await readFile(join(a,'same.txt'),'utf8'),'新版本')
  assert.equal(await readFile(join(b,'same.txt'),'utf8'),'乙')
  await rename(a,join(dir,'previous'))
  await mkdir(a)
  assert.deepEqual(await call(a,'write',aa.identity,{...fields,content:'禁止'},'workspace-write'),{stale:true,executed:false})
})

test('写入期间断线换代，旧连接迟到的成功回执不能覆盖现有连接或触发重放',async t=>{
  const {service,contexts,row,channels,prepare,calls}=await fixture(t)
  const actor={}, task='任务', selection={host_id:row.host_id}
  await prepare()
  const old=contexts.resolveCall(actor,task,selection)
  const pending=Promise.withResolvers()
  channels[0].reply=pending.promise
  const result=service.execute(actor,old,'write',{file_path:'same.txt',content:'旧'},'workspace-write',signal)
  assert.equal(calls.length,1)
  channels[0].disconnect()
  await prepare()
  const current=contexts.resolveCall(actor,task,selection)
  pending.resolve({version:'旧版'})
  await assert.rejects(result,/原连接.*禁止重放/)
  contexts.validate(current)
  assert.equal(calls.length,1)
  assert.equal(channels.length,2)
  assert.equal(channels[1].closed,0)
})

test('无隔离执行只接受已核对的普通令牌，不导入系统账号和未知解释器',()=>{
  for (const id of ['0','-','admin','',undefined]) assert.equal(ordinaryAccount('linux',id,'/bin/sh'),undefined)
  assert.deepEqual(ordinaryAccount('darwin','501','/bin/sh'),{id:'501',shell:'/bin/sh'})
  assert.equal(ordinaryAccount('win32','S-1-5-18','C:\\Windows\\System32'),undefined)
  const id='S-1-5-21-10-11-12-1001'
  assert.equal(ordinaryAccount('win32',id,'C:\\untrusted'),undefined)
  assert.equal(ordinaryAccount('win32',id,'C:\\Windows\\System32').id,id)
})

test('独立主机沿用手动权限开关，拒绝受限、越界和变更的执行身份',async t=>{
  const {contexts,service,prepare,row,calls,channels}=await fixture(t,true)
  await prepare()
  const jobs=[], policy={mode:'read-only'}
  const binding={activationId:'a',dshSessionId:'root',approvalJobs:{submit(_exec,job){jobs.push(job);return {job_id:'pending'}}}}
  const ctx={get:key=>key==='sandboxPolicy'?{resolve:()=>({...policy})}:undefined}
  const routing=new DeviceExecution(binding,ctx)
  routing.contexts=contexts
  const actor={id:'root',ctx}
  const input={command:'pwd',description:'获取初始目录',justification:'已知无进程隔离',sandbox_permissions:'danger-full-access'}
  const exec=(fields,agent=actor)=>({name:'host_command',agent,signal,arguments:{host_id:row.host_id,...fields}})
  const target=contexts.resolveCall(actor,'a',{host_id:row.host_id})
  for(const mode of [undefined,'workspace-write','read-only']){
    const args={...input,sandbox_permissions:mode}
    await assert.rejects(routing.invoke(exec(args),args),/无隔离|进程隔离/)
    await assert.rejects(service.execute(actor,target,'host_command',args,mode??'read-only',signal),/无隔离|进程隔离/)
  }
  await assert.rejects(routing.invoke(exec(input,{...actor,id:'child'}),input),/根任务/)
  await assert.rejects(routing.invoke(exec(input),{...input,workdir:'..'}),/登记工作区/)
  assert.equal(calls.length,0)
  assert.equal(jobs.length,0)
  routing.command=async(e,route,fields)=>service.execute(e.agent,route,'host_command',fields,fields.sandbox_permissions,e.signal)
  await assert.rejects(routing.invoke(exec(input),input),/完全权限/)
  assert.equal(calls.length,0)
  assert.equal(jobs.length,0)
  policy.mode='danger-full-access'
  const ordinary={command:'pwd',description:'获取初始目录'}
  await routing.invoke(exec(ordinary),ordinary)
  assert.equal(jobs.length,0)
  assert.equal(calls.length,1)
  assert.equal(calls[0].call.fields.command,'pwd')
  assert.equal(calls[0].call.fields.workdir,'/data/project')
  assert.deepEqual(calls[0].call.account,{id:'1042',shell:'/bin/sh'})
  policy.mode='workspace-write'
  await assert.rejects(routing.invoke(exec(input),input),/完全权限/)
  assert.equal(calls.length,1)
  channels[0].reply={accountRejected:true,executed:false}
  await assert.rejects(service.execute(actor,target,'host_command',input,'danger-full-access',signal),/普通用户身份/)
  assert.equal(service.devices().length,0)
  assert.equal(calls.length,2)
})

test('独立主机工作函数核验账号和目标后单次派发，失败不自动变更模式或解释器',async t=>{
  const root=await temporary(t)
  const daemon=join(root,'fixture-daemon')
  await writeFile(daemon,'test')
  const fs=await import('node:fs/promises'),path=await import('node:path')
  const calls=[]
  let uid='0'
  const env={fs,path,platform:'linux',signal,cwd:root,sandbox:{mode:'danger-full-access',enforcement:'none',canWrite:async()=>true},
    async exec(argv,options){
      calls.push([argv,options])
      return {exitCode:0,signal:null,stdout:(argv[0]==='/usr/bin/id'||argv[0].endsWith('powershell.exe')&&argv.at(-1).includes('GetCurrent()'))?uid+'\n':'完成',
        stderr:'',stdoutTruncated:false,stderrTruncated:false,sandbox:{enforcement:'none',denied:false}}
    }}
  const base={root,daemon,fields:{}}
  const {identity}=await hostOperation({...base,operation:'probe'},env)
  const args={...base,identity,account:{id:'1001',shell:'/bin/sh'},operation:'host_command',
    fields:{sandbox_permissions:'danger-full-access',justification:'受控夹具',command:'pwd'}}
  assert.deepEqual(await hostOperation(args,env),{accountRejected:true,executed:false})
  assert.equal(calls.length,1)
  uid='1001'
  const result=await hostOperation(args,env)
  assert.equal(result.process_isolation,false)
  assert.equal(calls.length,3)
  assert.deepEqual(calls[2],[['/bin/sh','-c','pwd'],{cwd:root}])
  env.sandbox.mode='read-only'
  await assert.rejects(hostOperation(args,env),/未派发/)
  assert.equal(calls.length,3)
  env.platform='win32';env.sandbox.mode='danger-full-access'
  const account=ordinaryAccount('win32','S-1-5-21-1-2-3-1001','C:\\Windows\\System32')
  uid=account.id
  await hostOperation({...args,account},env)
  assert.equal(calls.length,5)
  assert.equal(calls[4][0][0],account.shell)
  assert.ok(calls[4][0].at(-1).endsWith('\npwd'))
  assert.equal(calls[4][1].cwd,root)
})
