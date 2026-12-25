import { testBundle } from '../bundle-paths.mjs'
import test from 'node:test'
/** 合成窗口，项目工具与审批逻辑，模拟模型及设备，读取合成窗口控件。 */
import { createRequire } from 'node:module'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFile, mkdtemp, readFile, mkdir, realpath } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
const base = fileURLToPath(new URL('../../../../../', import.meta.url))
const source = join(base, '.local/build/dsh/rc3/source')
const fromCli = createRequire(join(source,'apps/cli/package.json'))
const mod = name => import(pathToFileURL(fromCli.resolve('@deepseek-ai/'+name)).href)
const {Context} = await mod('cordis')
const {mountAgentLoopTestDependencies, mountAgentLoopTestHarness} = await mod('dsh-agent-loop-testkit')
const {SessionId} = await mod('dsh-session')
const {defineTool} = await mod('dsh-tools')
const {createUserMessage, ToolCallId, LlmAdapter} = await mod('dsh-llm')
const {default: NodePtc} = await import(pathToFileURL(join(source,'packages/ptc-runtime/ptc-runtime-node/lib/index.js')).href)
const tmp = join(base,'.local/tmp')
assert.equal(await realpath(tmp),tmp)
const isolated = await mkdtemp(join(tmp,'ptc-desktop-'))
const cwd = join(isolated,'fixture')
await mkdir(cwd)
process.env.TEMP=process.env.TMP=isolated
const wait = (ctx,subject) => new Promise((ok,bad)=>{
  const timer=setTimeout(()=>bad(Error('未等到代理空闲 '+JSON.stringify({jobs:ctx.jobs.list(subject.id).map(j=>({id:j.id,status:j.status,label:j.label})),events:subject.session.snapshotEvents().slice(-12).map(e=>({type:e.type,data:e.data}))}))),20000)
  const off=ctx.on('agent/status',({agent,status})=>{if (subject===agent && status==='idle'){clearTimeout(timer);off();ok()}})
})
function* issue(name,inputs,step) {
  for (const [index,obj] of inputs.entries()){
    const id=ToolCallId('t'+step+'-'+index), s=JSON.stringify(obj)
    yield {type:'block-start',index,blockType:'tool-call'}
    yield {type:'tool-call-delta',index,id,name,argumentsDelta:s}
    yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:s}}
  }
  yield {type:'finish',reason:{kind:'tool-calls'}}
}
const project=n=>import(new URL('lib/'+n+'.js',testBundle).href)
const {default:Voice}=await project('shared/voice-tools')
const {NativeApprovalTools}=await project('bridge/native-approval-tools')
const {ApprovalJobs}=await import('../fixtures/legacy-approval-jobs.ts')
const {createProgramTool}=await project('device-control/program-tools')
const measurements=[]
async function run(scenario){
 const ctx=new Context(),requests=[],elapsed=[]
 const manualFinish=Promise.withResolvers()
 const backgroundSeen=Promise.withResolvers(), deliveredNotes=[]
  // 冷启动也可能转后台。模拟模型必须等原作业终态再执行依赖步骤，不能用受理回执冒充结果。
  const completedPlan=Promise.withResolvers(), acceptedJobs=new Set(), terminalJobs=new Set()
  const automatic=!['手工领取','取消清理','子调用异常'].includes(scenario)
  let awaitingJob
 let inputBytes=0
 const started=performance.now()
 ctx.on('tools/execute',async(exec,next)=>{
   if(scenario==='手工领取'&&exec.name==='job_output')manualFinish.resolve()
   if(exec.name!=='computer_run')return next()
   const begin=performance.now()
   try{return await next()}finally{elapsed.push(performance.now()-begin)}
 })
 try{
  for(const n of ['llm','session-store','session-data-persisted','session-projection','system-prompt','fs-local','working-directory','working-directory-context']){
   const plugin=n==='working-directory-context'?await import(pathToFileURL(createRequire(fromCli.resolve('@deepseek-ai/dsh-agent-loop-testkit')).resolve('@deepseek-ai/dsh-working-directory-context')).href):await mod('dsh-'+n)
   await ctx.plugin(plugin.default??plugin)
  }
  if(['图片','沙箱诊断'].includes(scenario))await ctx.plugin((await mod('dsh-attachment-local')).default,{dshHome:join(isolated,'attachments')})
  await ctx.plugin(Voice)
  await ctx.plugin(await mod('dsh-tool-registry-native'))
  await ctx.plugin((await mod('dsh-agent')).default)
  await ctx.plugin((await mod('dsh-subprocess-local')).default)
  await ctx.plugin((await mod('dsh-sandbox-local')).default,{})
  await ctx.plugin((await mod('dsh-sandbox-policy')).default,{mode:'read-only',workspaceRoot:cwd})
  const driver=await mountAgentLoopTestHarness(ctx)
  await ctx.plugin((await mod('dsh-jobs-local')).default)
  await ctx.plugin(await project('bridge/job-controls/index'))
  // 和根预设一样先挂载独占人设。没有这一步，并列指南也会通过测试。
  const { GENERATED_ROOT_PREFIX } = await project('shared/generated-prompt')
  await ctx.plugin(await mod('dsh-persona'), {prefix:GENERATED_ROOT_PREFIX,complete:true,includeRuntimeContext:false})
  const agent=await driver.create(SessionId('root'),{provider:'mock',model:'mock'},{cwd})
  const {fixture}=await import(pathToFileURL(join(base,'integrations/dsh/voice-terminal/test/fixtures/computer-tools.mjs')).href)
  const f=fixture({finishApprovals:false,denied:scenario==='拒绝'?value=>value.toolName==='device_permission':false})
  const binding=f.binding
  if(scenario==='跨评估常驻')binding.executionId='stable-root'
  binding.handle.agent=agent
  const progress=[]
  if(scenario==='连续操作') binding.checklists={updateFromProgram(owner,update){
    assert.equal(owner,agent)
    if(!update.summary) throw Error('模拟维护失败')
    progress.push([actionCount,update.summary])
    return {accepted:true}
  }}
  Object.assign(binding,{dshSessionId:'root',records:[],traceRevision:0,queuedMessages:new Map()})
  binding.approvalJobs=f.approvalJobs.jobs
  if(['图片','沙箱诊断'].includes(scenario))binding.attachments=ctx.attachments
  // 替换夹具的内存登记表，内外两层共同使用真实作业服务。保留夹具的审批策略与模拟设备。
  const services=binding.approvalJobs.ctx, previous=services.get.bind(services)
  services.get=name=>name==='jobs'?ctx.jobs:previous(name)
  const send=binding.callbacks.send, delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
  binding.callbacks.send=async (...args)=>{if(args[1]?.activity?.phase==='started')await delay(450);return send(...args)}
  binding.approvalJobs.installResultTool(agent.ctx)
  new NativeApprovalTools(ctx).install(agent,binding)
  binding.execution.update({core_session_id:'test',server_device_id:'remote',interaction_device_id:'remote',devices:[{device_id:'remote',connected:true,connection_generation:2,executor_generation:5,capabilities:['desktop_control','desktop_cua_v8'],workspaces:[]}]})
  const nativeCalls=[]
  const nativeImage=['图片','沙箱诊断'].includes(scenario)?await createRequire(fromCli.resolve('@deepseek-ai/dsh-attachment-local'))('sharp')({create:{width:2,height:2,channels:3,background:{r:20,g:40,b:60}}}).png().toBuffer():undefined
  const nativeCallback=async(path,payload)=>{
    nativeCalls.push({path,...payload})
    if(path.endsWith('device.program.release')){
      if(scenario==='跨激活')throw Error('原连接已退役')
      return {result:'released'}
    }
    if(['手工领取','取消清理'].includes(scenario))setTimeout(()=>agent.steer(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'读取原程序状态并核对独立事项'}]})),50)
    if(scenario==='手工领取')await manualFinish.promise
    const method=payload.arguments.method
    if(scenario==='子调用异常' && method==='getCapabilities'){
      return {task:{request_id:payload.request_id,device_id:payload.device_id,status:'failed',
        result:{error:{code:'SESSION_LOCKED',message:'合成设备已锁屏',dispatched:false}}}}
    }
    let value
    if(method==='getCapabilities')value={platform:'windows',permissions:{accessibility:true,screenRecording:true},sessionLocked:false,appLevelAccessibility:false,
      systemInput:true,keyboard:['window'],methods:[],coordinateSpace:'screenshot-pixels',browser:false}
    else if(method==='getApp')value={appHandle:'app-'+f.state.native,name:'合成应用',running:true}
    else if(method==='getState')value={appHandle:payload.arguments.params.appHandle,windowId:'window',snapshotId:f.state.native,tree:scenario==='控件已变'&&nativeCalls.filter(c=>c.arguments?.method==='getState').length>1?'Edit 已替换':'Edit 备注',windows:[],truncated:false}
    else if(method==='screenshot')value={mimeType:'image/png',data:nativeImage.toString('base64'),
      windowId:'window',pixelWidth:2,pixelHeight:2,coordinateSpace:'window-pixels',bounds:{x:0,y:0,width:2,height:2}}
    else if(method==='readText')value={text:'读回内容'}
    else if(method==='batch'){await f.state.onAction();value={status:'succeeded',completed_steps:[{index:0,status:'succeeded',dispatched:true}],total_steps:1,observation:{appHandle:payload.arguments.params.steps[0].params.appHandle,windowId:'window',snapshotId:f.state.native+'-'+actionCount,tree:'Edit 备注',windows:[],truncated:false}}}
    else value={private:'未展示的秘密结构正文'}
    const monitor=['自适应等待','常驻自定义计时'].includes(scenario)&&['pressKey','typeText','batch','getState'].includes(method)
    if(monitor&&['pressKey','typeText'].includes(method))value={dispatched:true}
    if(method==='programReady')value='ready'
    return {release_ticket:'release-native-'+f.state.native,task:{request_id:payload.request_id,device_id:payload.device_id,status:'succeeded',result:{generation:f.state.native,value,...(monitor?{readinessId:'b'.repeat(32)}:{})}}}
  }
  f.tools.set('cua',createProgramTool(binding,nativeCallback,binding.approvalJobs.submit))
  const {installHybridTools}=await project('hybrid/plugin')
  await installHybridTools(agent.ctx,binding,f.tools)
  f.state.native='native-a'
  f.state.origin='a'.repeat(32)
  const program=code=>['computer_run',{code,description:'合成窗口核验'}]
  const read=program('var tree=await win.getAccessibilityTree();inspect(tree.includes("备注")?(await cua.project.readText(win,"control")).text:"重新定位")')
  let actionCount=0
  f.state.onAction=async()=>{assert.equal(f.approvals.length,0);await delay(50);actionCount++}
  let req=[
    program('await cua.device("remote");var app=await cua.getApp("合成应用");var win=await app.getWindow("window");await win.getAccessibilityTree();inspect("已保存引用:备注")'),
    program('if(cua.permission.requestElevation||cua.permission.releaseElevation||cua.permission.focusOnce)throw Error("存在提权接口");inspect("仅查询身份")'),
    ...(scenario==='拒绝'?[]:[read]),
  ]
  if(scenario==='连续操作') req=[program(`
    await cua.device("remote");var app=await cua.getApp("合成应用");var win=await app.getWindow("window");await win.getAccessibilityTree();
    for(var i=0;i<2;i++){
      var result=await cua.project.batch([{target:win,method:"setValue",params:{elementId:"control",value:"合成输入"+i}}]);
      if(i===0 && (await task.update({})).accepted!==false)throw Error("应返回维护失败");
      if(!(await task.update({summary:"进度"+i})).accepted)throw Error("维护未接受");
      if(result.job_id || result.status==="waiting_approval")throw Error("尚未取得真实结果");
    }
    inspect("两个动作已结算");
  `)]
  if(scenario==='接口隔离') req=[program(`
    function globalThis(){return {tools:"遮蔽陷阱"}}
    if(typeof tools!=="undefined")throw Error("低阶工具命名空间泄漏");
    if(typeof process!=="undefined"||typeof require!=="undefined")throw Error("系统接口泄漏");
    var blocked=false;try{await import("node:fs")}catch{blocked=true}if(!blocked)throw Error("模块导入未阻止");
    blocked=false;try{Function("return 1")()}catch{blocked=true}if(!blocked)throw Error("动态生成未阻止");
    inspect("接口隔离通过");
  `),program('if(typeof tools!=="undefined")throw Error("第二轮重新发布了低阶工具");inspect("接口隔离通过")')]
  if(scenario==='异常清理')req=[
    req[0],
    program('throw Error("模拟程序失败")'),
    read,
  ]
  if(scenario==='子调用异常')req=[
    program('try { await cua.getCapabilities() } catch(e) { inspect([e.name,e.toolName,e.message].join("|")) } inspect("捕获后继续")'),
    program('inspect("失败前证据");await cua.getCapabilities();inspect("不可达")'),
    program('await new Promise(done=>setTimeout(done,1200));inspect("后台失败前证据");await cua.getCapabilities()'),
  ]
  if(['跨激活','跨评估常驻'].includes(scenario))req=[program('var kept=23;await cua.getCapabilities()'),program('await cua.getCapabilities();inspect(typeof kept)')]
  if(scenario==='常驻自定义计时')req=[
    program('var app=await cua.getApp("合成应用");var win=await app.getWindow("window");var timerCalls={count:0};const setTimeout=(done,ms)=>{timerCalls.count++;done()};inspect("已定义计时")'),
    program("await win.pressKey('l',['ctrl']);await new Promise(done=>setTimeout(done,500));await win.typeText('合成输入');inspect('自定义计时调用 '+timerCalls.count)"),
  ]
  if(scenario==='自适应等待')req=[program(`
    await cua.device('remote');var app=await cua.getApp("合成应用");var win=await app.getWindow("window");
    await win.pressKey('l',['ctrl']);
    await new Promise(done=>setTimeout(done,2200));
    await win.typeText('合成输入');
    await new Promise(done=>setTimeout(done,2200));
    await win.pressKey('Enter');
    const sleep=ms=>new Promise(done=>setTimeout(done,ms));
    await win.pressKey('F5');
    await sleep(500);
    await cua.project.batch([{target:win,method:'findControl',params:{role:'Edit',name:'备注'}}]);
    await sleep(500);
    await win.typeText('刷新后输入');
    await win.pressKey('r',['ctrl']);
    await sleep(500);
    var view=await win.getAccessibilityTree();
    await sleep(500);
    await win.typeText('按焦点输入');
    await cua.project.delay(30);
    inspect('顺序完成')
  `)]
  if(scenario==='取消清理')req=[program('await cua.getCapabilities();await new Promise(()=>{})')]
  if(scenario==='手工领取')req=[program('await cua.getCapabilities();inspect("外层完成")')]
  if(scenario==='图片')req=[program('var app=await cua.getApp("合成应用");var win=await app.getWindow("window");var image=await win.getScreenshot();inspect(image)')]
  if(scenario==='沙箱诊断')req=[
    program('var app=await cua.getApp("合成应用");var win=await app.getWindow("window");inspect(await win.getScreenshot());throw Error("合成拒绝")'),
    program('inspect("已读取结果")'),
  ]
  const replies=[]
  ctx.llm.registerAdapter(['mock'],new class extends LlmAdapter{
    async *stream(opts){
      inputBytes+=Buffer.byteLength(JSON.stringify({tools:opts.tools,messages:opts.messages}))
      const names=opts.tools.map(t=>t.name)
      const prompt=JSON.stringify(opts.messages)
      const system=JSON.stringify(opts.messages.filter(message=>message.role==='system'))
      assert.equal(system.split('一体化助手的后台根执行环节').length,2)
      assert.equal(system.split('# 电脑控制操作指南').length,2)
      assert.ok(system.includes('避免每步固定等待') && system.includes('deltaLinesY:-5'))
      assert.match(system,/提前结束.*cua\.project\.delay\(5000\).*程序总超时/u)
      assert.match(system,/刷新后有明确目标.*findControl.*查到控件不会自动聚焦.*不重发刷新或输入/u)
      assert.match(system,/按用户目标判断完成.*立即读回目标状态/u)
      assert.match(system,/除非用户要求计时.*不单独运行程序等通知.*满足即停.*不为报进度另起推理/u)
      assert.match(system,/只要求打开时.*要求阅读时须取得目标正文/u)
      assert.match(system,/滚动边界.*最新标签栏.*盲目补关/u)
      assert.match(system,/明确未派发时直接修正，不等界面变化/u)
      assert.ok(system.includes('立即读回当前值，不代表已加载') && system.includes('condition: \\"enabled\\"'))
      assert.ok(!system.includes('{{model}}') && !system.includes('{{scroll}}'))
      assert.ok(prompt.includes('后台组合键沿用官方投递流程'))
      assert.ok(prompt.includes('保留用户当前前台、输入焦点和窗口布局') && prompt.includes('真实系统键鼠）是最后手段'))
      assert.doesNotMatch(prompt,/必须先走意图审批|整机交接|不要把询问和抢焦点动作同批发出/u)
      assert.ok(prompt.includes('前台激活前说明焦点变化') && prompt.includes('用户接管或停止时遵从最新指示'))
      assert.ok(prompt.includes('后台操作也可能改变前台') && prompt.includes('先读标签栏，无需逐个切换'))
      assert.ok(prompt.includes('保持窗口或标签不变') && prompt.includes('SelectionItem.Select（选择标签）'))
      assert.ok(prompt.includes('标签栏缺失') && prompt.includes('Ctrl+Tab（下一标签）'))
      assert.ok(prompt.includes('后台编辑框也读取应用提供的选区') && prompt.includes('使用原始输入的游戏'))
      assert.ok(prompt.includes('区分计划、尝试和成功次数'))
      assert.equal(prompt.split('# 电脑控制操作指南').length,2,'每次发送给模型的请求仅包含一份统一指南')
      for(const phrase of ['模式不改变执行设备或鼠标授权','从下一步起','引用过期、原值改变或目标有歧义',
        '后台模式也适用','真实鼠标待答时不重试','提前松开或清理即结束']){
        assert.equal(prompt.split(phrase).length,2,'协作指引只出现一次 '+phrase)
      }
      assert.ok(prompt.includes('Value.SetValue') && prompt.includes('整批重做'),'平台方法与恢复说明均到达模型')
      assert.ok(prompt.includes('旧设备清理不阻塞新设备'),'清理行为说明到达模型')
      assert.ok(prompt.includes('松开时可省略 useSystemInput'),'鼠标释放方式说明到达模型')
      assert.ok(prompt.includes('TEXT_NOT_POSTED（文本未投递）') && prompt.includes('TEXT_PARTIAL（文本部分投递）'),'模型能区分全部失败和部分投递')
      assert.ok(prompt.includes('普通脚本异常后可继续使用仍有效的变量和对象') && prompt.includes('同一根执行会话内跨正常评估保留'),'模型收到常驻环境恢复说明')
      assert.ok(system.includes('默认执行超时 120 秒') && system.includes('timeoutMs（执行超时毫秒数，正数，最高 600000）'))
      assert.match(JSON.stringify(opts.tools.find(tool=>tool.name==='computer_run')), /Default 120000; capped at 600000/u, '模型收到官方超时参数')
      assert.doesNotMatch(JSON.stringify(opts.tools.find(tool=>tool.name==='computer_run')), /sandbox_permissions|justification|sandbox escalation|approval waits|Request wider access/iu)
      assert.ok(system.includes('ToolCallError') && system.includes('error.message') && system.includes('try/catch'))
      assert.ok(system.includes('mode: \\"original\\"') && system.includes('next_cursor'),'终态裁剪后可按原件续读')
      assert.ok(system.includes('操作不等待投屏订阅或首帧') && system.includes('同一根执行会话内跨评估或切换设备后仍按原设备查询'))
      assert.ok(system.includes('原生用户活动等待已关闭') && !system.includes('键鼠空闲 500 毫秒') && system.includes('最高 5000'))
      assert.ok(prompt.includes('普通原生动作、控件访问和截图时限为 4 秒') && prompt.includes('点击另加每次按住时长'))
      assert.ok(prompt.includes('ACTION_TIMEOUT（动作超时）') && prompt.includes('批次和主动等待沿用各自预算'))
      assert.ok(prompt.includes('原生组件不限制活动程序数量'),'模型收到原生程序实例说明')
      assert.ok(prompt.includes('await task.update') && !names.includes('computer_progress'))
      assert.ok(!names.includes('cua_run_code'))
      assert.ok(names.includes('computer_run')&&!names.includes('device_permission')&&!names.includes('device_observe')&&!names.includes('run_code'))
      const ix=requests.length-acceptedJobs.size
      requests.push(names)
      const notes=opts.messages.filter(m=>m.role==='tool'||m.source?.voice_job)
      const body=notes.at(-1)?.content.map(b=>b.text).join(' ')??''
      const noteTexts=notes.map(note=>note.content.map(part=>part.text??'').join(' '))
      deliveredNotes.push(...noteTexts)
      const expectedBackground = scenario==='连续操作' ? '两个动作已结算' : scenario==='自适应等待' ? '顺序完成' : '后台失败前证据'
      if(noteTexts.some(value=>value.includes(expectedBackground)))backgroundSeen.resolve()
      assert.ok(prompt.includes('独立的 1000 毫秒前台预算') && prompt.includes('结果直接出现在原工具回执里'),'模型收到前台预算和完成结果交付说明')
      assert.match(prompt,/同一轮紧接的下一步.*可配对.*跨轮或晚到的终态独立通知/u)
      assert.match(prompt,/同一有效根执行范围内可跨评估补读已保存的原件/u)
      assert.doesNotMatch(prompt,/原件读取在当前激活内有效|observation\.snapshot/u)
      let pending
      if(automatic&&ix){
        try {pending=JSON.parse(body)}catch{/* 普通结果可为脚本文字。 */}
      }
      if(pending?.status==='running'&&pending.tool==='computer_run'){
        assert.equal(awaitingJob,undefined)
        assert.ok(pending.job_id&&!acceptedJobs.has(pending.job_id),'同一作业只能受理一次')
        acceptedJobs.add(pending.job_id)
        awaitingJob=pending.job_id
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text:'电脑程序仍在运行'}
        yield {type:'block-end',index:0,block:{type:'text',text:'电脑程序仍在运行'}}
        yield {type:'finish',reason:{kind:'stop'}}
        return
      }
      // 终态可能直接合入下一次请求，也可能在运行中回执之后独立送达。
      const terminal=notes.at(-1)?.source?.voice_job?.job_id ??
        body.match(/"job_id":"([^"]+)","tool":"computer_run","status":"(?:completed|failed)"/u)?.[1]
      if(terminal){
        assert.ok(!terminalJobs.has(terminal),'同一后台作业的终态不得重复消费')
        terminalJobs.add(terminal)
      }
      if(awaitingJob){
        assert.ok(notes.at(-1)?.source?.voice_job?.job_id===awaitingJob||body.includes(awaitingJob),'后台终态须归属已受理的原作业')
        awaitingJob=undefined
      }
      if(ix)replies.push(body)
      if(['跨激活','跨评估常驻'].includes(scenario) && ix===1)binding.activationId='second'
      if(['手工领取','取消清理'].includes(scenario) && ix===1){
        const receipt=opts.messages.filter(m=>m.role==='tool').flatMap(m=>m.content).find(b=>b.type==='text'&&b.text.includes('"job_id"'))
        assert.ok(receipt,'外层必须先按前台预算转入后台')
        const job=JSON.parse(receipt.text).job_id
        if(scenario==='取消清理'){
          await delay(600)
          yield* issue('job_kill',[{job_id:job}],ix+1);return
        }
        yield* issue('job_output',[{job_id:job,wait:true,timeout_ms:10000}],ix+1);return
      }
      if(ix<req.length){yield* issue(req[ix][0],[req[ix][1]],ix+1);return}
      completedPlan.resolve()
      const text='核对结束'
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }())
  const done=wait(ctx,agent)
  agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'核对合成窗口权限'}]}))
  await done
  if(automatic){
    await completedPlan.promise
    await agent.whenIdle()
    const promoted=agent.session.snapshotEvents().filter(e=>e.type==='tool/result'&&e.data.meta?.voice_job?.phase==='promoted')
    assert.equal(promoted.length,terminalJobs.size,'每个转后台的程序必须有唯一终态')
    for(const job of acceptedJobs)assert.ok(terminalJobs.has(job),'受理回执必须与终态配对')
    assert.equal(requests.length,req.length+1+acceptedJobs.size,'每次晋升只增加一次终态交付')
    assert.equal(replies.length,req.length,'每次电脑程序恰好交付一个终态')
  }
  if(['子调用异常','连续操作','自适应等待'].includes(scenario)){
    await backgroundSeen.promise
    await agent.whenIdle()
  }
  if(scenario==='取消清理'){
    const original=ctx.jobs.list(agent.id).find(job=>job.label==='computer_run')
    assert.ok(original)
    await ctx.jobs.wait(original.id,5000,agent.id)
    assert.ok(['killed','failed'].includes(ctx.jobs.get(original.id,agent.id).status),'取消请求必须实际结算后才验收清理')
  }
  const tokens=f.calls.filter(c=>c.op==='device.auxiliary').map(c=>c.arguments.origin[0])
  const elevation=f.calls.filter(c=>c.op==='device.permission'&&c.action==='request_elevation')
  const actions=nativeCalls.filter(c=>c.path.endsWith('device.action')&&c.arguments.method==='batch').length
  const row={场景:scenario,审批:f.approvals.length,模拟提权请求:elevation.length,实际读取票据:tokens,动作:actions,结果:replies.map(x=>['已保存引用:备注','管理员权限已获取','读回内容','重新定位','已释放','拒绝'].find(s=>x.includes(s))??x.slice(-360))}
  measurements.push({场景:scenario,模拟模型请求次数:requests.length,请求消息及定义总字节:inputBytes,
    已记录结果文字字节:Buffer.byteLength(replies.join('')),首个程序耗时毫秒:elapsed[0]??null,后续程序耗时毫秒:elapsed.slice(1),
    模拟任务总耗时毫秒:performance.now()-started,通过:false})
  if(!replies.length) console.log(agent.session.snapshotEvents().slice(-5).map(e=>[e.type, JSON.stringify(e.data).slice(-350)]))
  if(scenario==='自适应等待'){
    const calls=nativeCalls.filter(c=>c.arguments).map(c=>c.arguments)
    const queries=calls.filter(c=>c.method==='programReady')
    assert.deepEqual(queries.map(c=>c.params.kind),['edit','submit','control','edit','freshEdit','edit'],JSON.stringify(row))
    assert.deepEqual(queries[2].params.selector,{role:'Edit',name:'备注'})
    assert.deepEqual(calls.filter(c=>['pressKey','typeText','screenshot','batch','getState'].includes(c.method)).map(c=>c.method),
      ['pressKey','typeText','pressKey','pressKey','batch','typeText','pressKey','getState','typeText'])
    assert.doesNotMatch(replies.join(''),/readinessId|programReady|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/u)
    assert.ok(elapsed[0]<4400,'两段普通缓冲应提前结束')
    assert.equal(requests.length,2+acceptedJobs.size)
    assert.match(deliveredNotes.join(''),/顺序完成/)
    return
  }
  if(['手工领取','取消清理'].includes(scenario)){
    const result=agent.session.snapshotEvents().find(e=>e.type==='tool/result'&&e.data.meta?.voice_job?.phase==='promoted')
    assert.deepEqual(result?.data.meta.voice_job,{phase:'promoted',budget_ms:1000},'电脑程序独立使用一秒前台预算')
  }

  if(scenario==='取消清理'){
    assert.equal(nativeCalls.filter(c=>c.path.endsWith('device.program.release')).length,1,'独立取消程序必须释放已结算操作的原设备状态')
    for(const id of binding.approvalJobs.jobs.keys())assert.equal(binding.pendingResults?.has(id)??false,false,'取消正式交付后不得滞留子通知')
    return
  }
  if(scenario==='图片'){
    const images=agent.session.snapshotEvents().filter(e=>e.type==='tool/result'||e.type==='user/message').flatMap(e=>e.data.message?.content??e.data.content??[]).filter(p=>p.type==='image')
    assert.equal(images.length,1,'官方窗口截图必须经真实附件和程序 Image（图片）交付一次 '+replies.join('\n'))
    assert.ok(!replies.join('').includes('iVBORw0K'),'原始图片编码不得进入模型文字')
    return
  }
  if(scenario==='沙箱诊断'){
    assert.match(replies[0],/合成拒绝/u)
    assert.match(replies[0],/read-only; enforcement: partial; operation denied/u)
    assert.match(replies[1],/已读取结果/u)
    assert.match(replies[1],/read-only file sandbox denied/u)
    assert.doesNotMatch(replies.join('\n'),/sandbox escalation|Request wider access/iu)
    const images=agent.session.snapshotEvents().filter(e=>e.type==='tool/result'||e.type==='user/message').flatMap(e=>e.data.message?.content??e.data.content??[]).filter(p=>p.type==='image')
    assert.equal(images.length,1,'移除无效扩权建议后仍保留错误发生前已经展示的图片')
    return
  }
  if(scenario==='子调用异常'){
    const caught=deliveredNotes.find(value=>value.includes('捕获后继续'))
    assert.match(caught??'',/ToolCallError\|cua\|.*SESSION_LOCKED.*合成设备已锁屏/su)
    const secondFailure=deliveredNotes.find(value=>value.includes('失败前证据')&&!value.includes('后台失败前证据')&&value.includes('SESSION_LOCKED'))
    assert.match(secondFailure??'',/code run failed.*SESSION_LOCKED.*合成设备已锁屏/su)
    assert.ok(!secondFailure.includes('不可达'))
    assert.ok(agent.session.snapshotEvents().some(e=>e.type==='tool/result'&&e.data.meta?.voice_job?.phase==='promoted'))
    const backgroundFailure=deliveredNotes.find(value=>value.includes('后台失败前证据')&&value.includes('SESSION_LOCKED'))
    assert.match(backgroundFailure??'',/code run failed.*SESSION_LOCKED.*合成设备已锁屏/su)
    const failedCalls=nativeCalls.filter(c=>c.arguments?.method==='getCapabilities')
    assert.equal(failedCalls.length,3)
    for(const call of failedCalls){
      assert.ok(deliveredNotes.some(reply=>reply.includes(call.request_id)),'保留失败操作的原设备任务编号')
    }
    return
  }
  if(scenario==='跨评估常驻'){
    assert.ok(replies.at(-1).includes('number'),'正常评估结束仍保留程序变量')
    const actions=nativeCalls.filter(c=>c.path.endsWith('device.action'))
    assert.deepEqual(actions.map(c=>c.activation_id),['stable-root','stable-root'])
    assert.equal(actions[0].arguments.owner,actions[1].arguments.owner)
    assert.equal(nativeCalls.filter(c=>c.path.endsWith('device.program.release')).length,0)
    return
  }
  if(scenario==='常驻自定义计时'){
    assert.deepEqual(nativeCalls.filter(c=>['pressKey','typeText','programReady'].includes(c.arguments?.method)).map(c=>c.arguments.method),['pressKey','typeText'])
    assert.match(replies.at(-1),/自定义计时调用 1/u)
    return
  }
  if(['异常清理','跨激活','手工领取'].includes(scenario)){
    assert.ok(!replies.join('').includes('未展示的秘密结构正文'),'只读原件不能随补交通知进入模型')
    if(scenario==='手工领取'){
      assert.equal(replies.join('').split('外层完成').length,2,'手工领取的终态只交付一次')
      for(const id of binding.approvalJobs.jobs.keys())assert.equal(binding.pendingResults?.has(id)??false,false,'正式手工领取后不得滞留内层通知')
    }else if(scenario==='异常清理'){
      assert.match(replies[1],/模拟程序失败/u)
      assert.match(replies.at(-1),/读回内容/u,'未捕获异常后仍能使用原窗口对象')
      assert.equal(nativeCalls.filter(c=>c.path.endsWith('device.program.release')).length,0)
      assert.equal(nativeCalls.filter(c=>c.arguments?.method==='getApp').length,1)
      assert.equal(new Set(nativeCalls.filter(c=>c.path.endsWith('device.action')).map(c=>c.arguments.owner)).size,1)
    }else{
      assert.ok(replies.at(-1).includes('undefined'),'换激活必须清空程序变量')
      const release=nativeCalls.filter(c=>c.path.endsWith('device.program.release'))
      if(scenario==='跨激活'){
        const actions=nativeCalls.filter(c=>c.path.endsWith('device.action'))
        assert.deepEqual(actions.map(c=>c.activation_id),['first','second'])
        assert.notEqual(actions[0].arguments.owner,actions[1].arguments.owner)
      }
      assert.equal(release.length,1)
      assert.equal(release[0].activation_id,'first','清理使用原激活票号')
    }
    return
  }
  if(scenario==='接口隔离'){
    assert.equal(requests.length-acceptedJobs.size,3,'两轮程序均须隐藏低阶工具')
    assert.equal(actions,0)
    assert.equal(f.approvals.length,0)
    assert.ok(replies.at(-1).includes('接口隔离通过'))
    return
  }
  if(scenario==='连续操作'){
    assert.equal(actionCount,2)
    assert.equal(actions,2)
    assert.deepEqual(progress,[[1,'进度0'],[2,'进度1']])
    assert.deepEqual(nativeCalls.filter(item=>item.arguments?.method==='batch').map(item=>item.arguments.params.steps[0].params.snapshotId),['native-a','native-a-1'],'第二次批次须使用真实末态观察编号')
    assert.equal(f.approvals.length,0,'选择应用及操作控件均直接执行')
    const starts=binding.records.filter(r=>r.type==='tool/ptc-dispatch-start')
    const settled=binding.records.filter(r=>r.type==='tool/ptc-dispatch')
    assert.ok(starts.length>=3)
    assert.equal(starts.length,settled.length,'程序内部调用审计必须完整配对')
    assert.equal(binding.records.filter(r=>r.type==='voice/program-job').length,0)
    assert.equal(requests.length-acceptedJobs.size,2)
    const notices=agent.session.snapshotEvents().filter(e=>e.type==='user/message'&&e.data.source.voice_job)
    assert.ok(notices.length<=1,'内部动作不得独立唤醒模型')
    assert.ok(replies.some(value=>value.includes('两个动作已结算')))
    return
  }
  assert.equal(f.approvals.length,0)
  assert.equal(elevation.length,0)
  assert.equal(actions,0)
  assert.equal(row.结果[0],'已保存引用:备注')
  assert.ok(replies[1].includes('仅查询身份'))
  if(scenario==='拒绝')assert.equal(nativeCalls.filter(c=>c.arguments?.method==='readText').length,0)
  else {
    assert.equal(row.结果[2],scenario==='同一目标'?'读回内容':'重新定位')
    assert.equal(nativeCalls.filter(c=>c.arguments?.method==='getApp').length,1)
  }

  return row
 }finally{manualFinish.resolve();await ctx.fiber.dispose()}
}
async function verifyRuntimeDefaults(t){
  const {default: ComputerRuntime}=await project('hybrid/runtime')
  const resolveRun=t.mock.method(ComputerRuntime.prototype,'resolve')
  await run('同一目标')
  const actual=resolveRun.mock.calls[0].this.config
  const defaults=NodePtc.Config({})
  for(const key of ['timeoutMs','maxTimeoutMs','maxOutputBytes','maxMessageBytes','maxPendingCalls','maxOldGenerationSizeMb']){
    assert.equal(actual[key],defaults[key],key)
  }
}
for (const scenario of ['同一目标','控件已变','拒绝','连续操作','自适应等待','接口隔离','异常清理','子调用异常','跨激活','跨评估常驻','常驻自定义计时','手工领取','图片','沙箱诊断','取消清理']) {
  test('根混合程序真实宿主、免审批执行与身份隔离 '+scenario, {timeout:30000}, async t=>{
    if(scenario==='同一目标') await verifyRuntimeDefaults(t)
    else if(scenario==='沙箱诊断') {
      const {default: ComputerRuntime}=await project('hybrid/runtime')
      const runProgram=ComputerRuntime.prototype.run
      t.mock.method(ComputerRuntime.prototype,'run',async function(spec){
        const result=await runProgram.call(this,spec)
        assert.equal(spec.sandboxPolicy.mode,'read-only')
        return {...result,sandbox:{mode:'read-only',enforcement:'partial',denied:true}}
      })
      await run(scenario)
    }
    else await run(scenario)
    measurements.find(m=>m.场景===scenario).通过=true
  })
}


test.after(async()=>{
  const output=process.env.VOICE_DSH_COMPUTER_METRICS
  if(output)await writeFile(output,JSON.stringify({口径:'合成应用和模拟模型，真实宿主、程序进程和审批作业；审批活动含固定450毫秒延迟。字节不等于计费词元，耗时不代表在线语音性能。',记录:measurements},null,2))
})
