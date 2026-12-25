/** 受管电脑缓冲的识别、设备归属及计时验收。只用本地合成窗口。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {writeFile} from 'node:fs/promises'
import {performance} from 'node:perf_hooks'
import {parse} from '../../../../../.local/build/dsh/rc3/source/node_modules/.pnpm/acorn@8.18.0/node_modules/acorn/dist/acorn.mjs'
import {adaptComputerWaits} from '../../adaptive-waits.mjs'
import {buildComputerBootstrap} from '../../computer-bootstrap.mjs'
import {createProgramTool} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/device-control/program-tools.js'
import {registerProgramAuthority,clearProgramAuthority} from '../../../../../.local/build/dsh/bundles/voice-terminal-test/lib/shared/program-authority.js'

const timer=ms=>'await new Promise(r=>setTimeout(r,'+ms+'));'
const edit="await w.pressKey('l',['ctrl']);"
const type="await w.typeText('example');"
const enter="await w.pressKey('Enter');"
const loop='for(let i=0;i<18;i++){'+timer(1200)+'ws=await e.getWindows();if(ws.some(x=>/目标页/.test(x.title)))break;}'
const code=edit+timer(500)+type+timer(800)+enter+loop+timer(4500)+'await w.getScreenshot()'
const rewrite=s=>adaptComputerWaits(s,parse)
test('识别普通串行等待、简单封装及原有正向标题判断，保留截图时间',()=>{
  const out=rewrite(code)
  assert.equal(out.split('._buffer(').length,4)
  for(const part of ['"edit"','"submit"','"title","目标页"',timer(4500)])assert.ok(out.includes(part),out)
  for(const s of [
    'const sleep=ms=>new Promise(r=>setTimeout(r,ms));'+edit+'await sleep(500);'+type,
    'try{r=await w.pressKey("l",["ctrl"]);inspect("结果",r);'+timer(500)+type+'}catch{}',
    'await cua.project.manageWindow(w,"restore");'+timer(500)+'await e.getWindows()',
    'await w.setValue("id","文本");'+timer(500)+'await w.getAccessibilityTree()',
    'trace.push(["快捷键",await w.pressKey("l",["ctrl"])]);'+timer(500)+'trace.push(["输入",await w.typeText("文本")]);',
    loop.replace('if(ws','inspect(i,ws.map(x=>x.title));if(ws').replace('/目标页/','/目标页|页面/i'),
    loop.replace('/目标页/.test(x.title)','/目标页|主页/.test(x.title)&&/主页/.test(x.title)'),
    'for(let i=0;i<5;i++){'+timer(500)+'try{ws=await e.getWindows()}catch(e){break}if(ws&&ws.length)break;}',
  ])assert.match(rewrite(s),/_buffer/u)
})
test('复杂计时、跨窗口写入、错误脚本、条件等待及副作用不得改变',()=>{
  for(const s of [
    edit+timer(500)+type.replace('w.','another.'), edit+'await cua.project.delay(500);'+type,
    'await w.sendKeyEvent("down");'+edit+timer(500)+type,
    'const setTimeout=fn;'+edit+timer(500)+type,
    edit+'await new Promise(r=>setTimeout(()=>{other();r()},500));'+type,
    edit+'await new Promise(r=>setTimeout(r,ms++));'+type,
    'Promise.race([]);'+code, 'const ='+code, loop.replace('/目标页/','/目标.*/'),
    loop.replace('break;','other();'),timer(500)+'await w.getScreenshot()',
    loop.replace('if(ws','inspect(other());if(ws'),loop.replace('/目标页/','/目标页/g'),
    edit+timer(500)+'await w.getScreenshot()', 'await w.click({holdMs:300});'+code,
    'await cua.project.batch([{method:"waitControl"}]);'+timer(700)+type
  ])assert.equal(rewrite(s),s)
})

const bootstrap=await buildComputerBootstrap()
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function fixture(mode,clock={setTimeout,clearTimeout}) {
  let current=1
  const calls=[],probes=[],binding={state:'active',activationId:'one',epoch:1,revision:1,voiceSessionId:'voice',dshSessionId:'mock',
    resolveExecutionDevice:()=>({deviceId:'fixture',connectionGeneration:1,executorGeneration:current})}
  const tool=createProgramTool(binding,async(_path,p,signal)=>{
    if(_path.endsWith('device.program.release'))return {result:'released'}
    const {method,params}=p.arguments
    calls.push(method)
    let value={dispatched:true}
    if(method==='getCapabilities')value={permissions:{accessibility:true,screenRecording:true},sessionLocked:false}
    if(method==='getApp')value={appHandle:'app',name:'测试',running:true}
    const state={appHandle:'app',windowId:'1',snapshotId:'shot',tree:'Edit 搜索',windows:[],truncated:false}
    if(method==='getState')value=state
    if(method==='batch')value={status:'succeeded',total_steps:1,completed_steps:[
      {index:0,status:'succeeded',dispatched:false,result:{elementId:'target',appHandle:'app',windowId:'1',snapshotId:'shot'}}
    ],observation:state}
    if(method==='listWindows')value=[{windowId:'1',appName:'测试',title:'目标页',bounds:{x:0,y:0,width:200,height:200},isOnScreen:true,onCurrentSpace:true}]
    if(method==='programReady'){
      probes.push(params.kind)
      if(mode==='失败')throw Error('模拟断线')
      if(mode==='迟到')await delay(350)
      if(mode==='换设备')current++
      value=typeof mode==='function'?await mode(params,signal):mode==='未就绪'?'pending':'ready'
    }
    const marker=mode!=='旧设备'&&['pressKey','typeText','batch','getState'].includes(method)?{readinessId:'a'.repeat(32)}:{}
    return {task:{request_id:p.request_id,device_id:p.device_id,status:'succeeded',result:{
      generation:mode==='代次错误'&&method==='programReady'?'stale':'g',value,...marker}}}
  })
  const context={...clock,tools:{cua:async args=>{
    const exec={token:Symbol(),signal:new AbortController().signal,agent:{id:'root'}}
    registerProgramAuthority(exec,()=>true)
    try{return await tool.execute(args,exec)}finally{clearProgramAuthority(exec)}
  }}}
  runInNewContext(bootstrap,context)
  context.e=await context.cua.getApp('测试')
  context.w=await context.e.getWindow('1')
  return {calls,probes,context,run:s=>runInNewContext('(async()=>{let ws;'+s+'})()',context)}
}
test('固定计时不派发，参数越界不能被系统截成短等待',async()=>{
  const f=await fixture('正常'),before=f.calls.length
  for(const ms of [-1,0.1,2147483648,NaN,Infinity,'100'])await assert.rejects(f.context.cua.project.delay(ms),/固定延时/u)
  const start=performance.now()
  await f.context.cua.project.delay(45)
  assert.ok(performance.now()-start>=42)
  assert.equal(f.calls.length,before)
})
for(const mode of ['正常','旧设备','失败','迟到','未就绪','代次错误','换设备']){
  test('原计时独立，后续动作恰好一次：'+mode,async()=>{
    let expired=0
    const f=await fixture(mode,{setTimeout:(cb,ms)=>setTimeout(()=>{expired++;cb()},ms),clearTimeout})
    const running=f.run(rewrite(edit+timer(220)+type))
    if(mode==='换设备'){
      // 计时照常结束，但换代后旧窗口不得把文字发到新设备。重新选择后才能输入。
      await assert.rejects(running,/STALE_APP/u)
      assert.equal(f.calls.filter(m=>m==='typeText').length,0)
      await f.run('e=await cua.getApp("测试");w=await e.getWindow("1");'+type)
    }else await running
    assert.equal(expired,mode==='正常'?0:1)
    if(mode==='迟到')await delay(180)
    assert.equal(f.calls.filter(m=>m==='typeText').length,1)
    if(mode==='旧设备')assert.equal(f.probes.length,0)
  })
}
for(const [query,method,kind] of [
  ['const tree=await w.getAccessibilityTree();','getState','freshEdit'],
  ['const found=await cua.project.batch([{target:w,method:"findControl",params:{role:"Edit",name:"搜索"}}]);','batch','control'],
]){
  test('刷新后按就绪事件复查，再向原窗口输入一次：'+method,async()=>{
    let expired=0
    const seen=[]
    const f=await fixture(params=>{
      seen.push(params)
      return seen.length%2?'changed':'ready'
    },{setTimeout:(cb,ms)=>setTimeout(()=>{expired++;cb()},ms),clearTimeout})
    const script='const sleep=ms=>new Promise(r=>setTimeout(r,ms));await w.pressKey("F5");await sleep(500);'+query+'await sleep(500);'+type
    await f.run(rewrite(script))
    assert.equal(expired,0)
    assert.deepEqual(f.probes,[kind,kind,'edit','edit'])
    assert.deepEqual(f.calls.filter(m=>m!=='programReady'),['getCapabilities','getApp','pressKey',method,'typeText'])
    for(const p of seen){
      assert.ok(Number.isInteger(p.waitMs)&&p.waitMs>0&&p.waitMs<500)
      assert.deepEqual(structuredClone(p.selector),p.kind==='control'?{role:'Edit',name:'搜索'}:undefined)
    }
  })
}
test('事件到达时目标又失效，必须保留原计时且只输入一次',async()=>{
  let expired=0,count=0
  const f=await fixture(()=>++count===1?'changed':'unavailable',
    {setTimeout:(cb,ms)=>setTimeout(()=>{expired++;cb()},ms),clearTimeout})
  await f.run(rewrite(edit+timer(220)+type))
  assert.equal(expired,1)
  assert.equal(count,2)
  assert.equal(f.calls.filter(m=>m==='typeText').length,1)
})
test('旧式探测在等待后半段就绪，不错过三百毫秒附近的状态变化',async()=>{
  let expired=0,start
  const f=await fixture(()=>{
    start??=performance.now()
    return performance.now()-start>=300?'ready':'pending'
  },{setTimeout:(cb,ms)=>setTimeout(()=>{expired++;cb()},ms),clearTimeout})
  await f.run(rewrite(edit+timer(500)+type))
  assert.equal(expired,0)
  assert.ok(f.probes.length<=10)
  assert.equal(f.calls.filter(m=>m==='typeText').length,1)
})
test('可选监听自身到期后仍按原计时继续且不释放程序',async()=>{
  let expired=0,aborted=false
  const f=await fixture((_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>{aborted=true;reject(Error('查询到期'))},{once:true})
  }),{setTimeout:(cb,ms)=>setTimeout(()=>{expired++;cb()},ms),clearTimeout})
  await f.run(rewrite(edit+timer(240)+type))
  assert.ok(aborted)
  assert.equal(expired,1)
  assert.deepEqual(f.calls,['getCapabilities','getApp','pressKey','programReady','typeText'])
})
test('四段导航缓冲中仅三段具备证据，不补拍图片或增加业务动作',async()=>{
  const original=[]
  const f=await fixture('正常',{setTimeout:(cb,ms)=>setTimeout(()=>{original.push(ms);cb()},10),clearTimeout})
  await f.run(rewrite(code.replace('await w.getScreenshot()','void 0')))
  assert.deepEqual(f.probes,['edit','submit','title'])
  assert.deepEqual(original,[4500])
  assert.deepEqual(f.calls.filter(m=>m!=='programReady'),['getCapabilities','getApp','pressKey','typeText','pressKey','listWindows'])
})
if(process.env.VOICE_WAIT_BENCH==='1')test('本地合成导航配对计时',async()=>{
  const rows=[]
  for(let i=0;i<5;i++)for(const optimized of i%2?[true,false]:[false,true]){
    const times=[],start=performance.now()
    const f=await fixture('正常',{setTimeout:(cb,ms)=>{
      const row={原毫秒:ms},at=performance.now();times.push(row)
      const timer=setTimeout(()=>{row.实际毫秒=performance.now()-at;cb()},ms)
      return {timer,row,at}
    },clearTimeout:({timer,row,at})=>{clearTimeout(timer);row.实际毫秒=performance.now()-at}})
    const script=code.replace('await w.getScreenshot()','void 0')
    const begin=performance.now()
    await f.run(optimized?rewrite(script):script)
    rows.push({配对:i+1,开启:optimized,准备毫秒:begin-start,运行毫秒:performance.now()-begin,各段:times,就绪查询:f.probes.length})
    assert.equal(times.length,4)
    assert.equal(f.probes.length,optimized?3:0)
  }
  await writeFile(new URL('../../../../../.local/reports/ptc-wait-benchmark.json',import.meta.url),JSON.stringify({
    说明:'真实语法转换、电脑对象和派发适配，设备即时就绪模拟，保留截图前等待，不采图。计时含脚本求值，不含模型与真实设备耗时。',记录:rows},null,2))
})
