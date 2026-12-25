/** 验证实际生成的官方对象及扩展绑定，不操作桌面。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {buildComputerBootstrap} from '../../computer-bootstrap.mjs'
import {validateProgramOperation} from '../../../../../.local/build/dsh/bundles/asonai-test/lib/device-control/program-schema.js'
import {computerGuidance} from '../../../../../.local/build/dsh/bundles/asonai-test/lib/hybrid/guidance.js'
import {GENERATED_SHADOW_PROMPT} from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/generated-prompt.js'

test('根指令与电脑指南优先后台操作，已交办任务不增加焦点意图审批',()=>{
  const guide=computerGuidance()
  for(const text of [GENERATED_SHADOW_PROMPT,guide]){
    assert.match(text,/后台读取和定向控件动作/u)
    assert.match(text,/最后手段/u)
    assert.match(text,/原生用户活动等待已关闭/u)
    assert.doesNotMatch(text,/整机交接|必须先走意图审批|未答复只暂缓该步|键鼠空闲 500/u)
  }
  assert.equal(guide.match(/propose_action/gu)?.length,1)
  assert.match(guide,/仅共享设备的真实鼠标使用 propose_action/u)
  assert.match(guide,/独享设备、后台逻辑鼠标、键盘、单纯激活、用户活动和原目标释放均不触发鼠标询问/u)
  assert.match(guide,/mode\("shared",win\).*无需重复截屏/u)
  assert.match(guide,/expandRecord.*稳定且完整的唯一业务名称/u)
  assert.match(guide,/sceneAction.*写入前核对原值/u)
  assert.match(guide,/pointerStep.*原轨迹一致/u)
  assert.match(guide,/mode\("background"\).*停止自动取景/u)
  assert.match(guide,/会移动真实指针，即使未启用系统输入/u)
  assert.match(guide,/提交不代表同意。待答时继续独立工作，不重复提问/u)
  assert.match(GENERATED_SHADOW_PROMPT,/未指定时自行选择同屏协作或后台处理.*两种模式都适用/u)
  assert.match(guide,/用户接管或停止时遵从最新指示/u)
  assert.match(guide,/后台点击并读回结果/u)
  assert.match(guide,/同名实例.*通用浏览器标识/u)
  assert.match(guide,/maxElements（元素数上限）取整数 1–10000.*maxDepth（深度上限）取整数 1–100/u)
  assert.match(guide,/UNSUPPORTED.*listActions.*不连续猜测/u)
})

test('官方对象与批次共用观察编号，旧项目入口缺席，伪造对象拒绝',async()=>{
  const calls=[]
  const state=id=>({appHandle:'app',windowId:'window',snapshotId:id,tree:'结构',windows:[],truncated:false})
  const context={tools:{cua:async args=>{
    calls.push(args)
    if(args.method==='getCapabilities')return {platform:'windows',permissions:{accessibility:true,screenRecording:true},sessionLocked:false,
      appLevelAccessibility:false,systemInput:true,keyboard:['window'],methods:[],coordinateSpace:'screenshot-pixels',browser:false}
    if(args.method==='getApp')return {appHandle:'app',name:'合成应用',running:true}
    if(args.method==='getState')return state('first')
    if(args.method==='batch')return {status:'succeeded',observation:state('second')}
    return {dispatched:true}
  }}}
  runInNewContext(await buildComputerBootstrap(),context)
  const {cua}=context
  assert.equal(typeof cua.project.delay,'function')
  assert.ok(!Object.keys(cua.project).includes('_buffer'))
  for(const retired of ['observe','read','control','application'])assert.equal(cua.project[retired],undefined)
  const app=await cua.getApp('合成应用'),win=await app.getWindow('window')
  await win.getAccessibilityTree()
  await cua.project.observationTarget(win,'1/2')
  assert.equal(calls.at(-1).method,'inspectWindow')
  assert.equal(calls.at(-1).params.windowId,'window')
  assert.equal(calls.at(-1).params.snapshotId,'first')
  await assert.rejects(cua.project.observationTarget({windowId:'window'}),/官方应用或窗口对象/)
  await win.invoke('control')
  assert.equal(calls.at(-1).params.snapshotId,'first','只读交接保留原操作快照')
  await cua.project.batch([{target:win,method:'invoke',params:{elementId:'control'}}])
  await win.invoke('control')
  assert.equal(calls.at(-1).params.snapshotId,'second')
  await assert.rejects(cua.project.readText({windowId:'window'},'control'),/官方应用或窗口对象/)
  await assert.rejects(cua.project.batch([{target:win,method:'invoke',params:{appHandle:'forged'}}]),/身份与快照字段/)
  assert.equal(cua.click,undefined)
})

test('系统输入和业务批次复用官方参数约束，不注入授权字段',()=>{
  assert.equal(validateProgramOperation('pressKey',{appHandle:'a',windowId:'w',key:'Tab',useSystemInput:true}).params.useSystemInput,true)
  assert.throws(()=>validateProgramOperation('scroll',{appHandle:'a',windowId:'w',x:1,y:1,deltaLinesX:0,deltaLinesY:700}))
  const params={steps:[{method:'paste',params:{appHandle:'a',windowId:'w',text:'正文'}},{method:'readText',params:{appHandle:'a',windowId:'w',snapshotId:'s',elementId:'e'}}],feedback:true}
  validateProgramOperation('batch',params)
  assert.deepEqual(validateProgramOperation('batch',params),{method:'batch',params})
  assert.throws(()=>validateProgramOperation('batch',{steps:[{method:'batch',params}],feedback:true}),/嵌套/)
})

test('实际模型引导使用完整官方层级，不宣告低阶工具或错误程序入口',()=>{
  const text=computerGuidance()
  assert.match(text,/app\.getWindows\(\)/)
  assert.match(text,/getAccessibilityTree\(options\?/)
  assert.match(text,/pressKey\(key:/)
  assert.ok(!text.includes('declare const tools'))
  assert.ok(!/\brun_code\b/u.test(text))
})

test('统一指南包含平台输入、动作语义与项目扩展，隔离独立入口',()=>{
  const text=computerGuidance()
  for(const phrase of ['首次操作前请完整阅读','Pattern.Action','Value.SetValue','PostMessage','SendInput','焦点',
    'cua.project.batch','cua.project.task','readText','readTable','manageWindow','replaceTextVerified',
    '独立的 1000 毫秒前台预算','结果直接出现在原工具回执里','job_output（读取作业）',
    'cua.device','cua.permission.status','持续按下','整批重做','剪贴板','隐私','导航']) assert.ok(text.includes(phrase),phrase)
  assert.doesNotMatch(text,/\{\{|cua_run_code|skill\(computer-use\)|requests user consent|requestElevation|手动加载技能/u)
})

test('官方技能、平台与通用指引升级时复核中文操作语义',async()=>{
  const {createHash}=await import('node:crypto')
  const {readFile}=await import('node:fs/promises')
  const root=new URL('../../../../../.local/build/dsh/alpha1/source/packages/computer-use/',import.meta.url)
  for(const [file,expected] of Object.entries({
    'cua/assets/computer-use.md':'5e7aa3b0e231e1ad409c8a4954e5df391ffd1f5618e7486039b5ebe599051e0a',
    'cua-windows/src/guidance.ts':'cbd91ead3a210528fa5be7a6e446beb0c4f75d0b72a6c0ff120448d6f1f02dbe',
    'cua/src/guidance.ts':'41884d62920d4c6fc737ba1c1f13fd9e21676d7911de470085db10af2168d710',
  })){
    const source=(await readFile(new URL(file,root),'utf8')).replaceAll('\r\n','\n')
    assert.equal(createHash('sha256').update(source).digest('hex'),expected,'官方指导已变化，请复核统一指南。'+file)
  }
})

test('相对位移接受负增量，不与窗口千分坐标混用',()=>{
  const params={appHandle:'app',windowId:'1',x:-12,y:3,moveBy:true,useSystemInput:true}
  assert.deepEqual(validateProgramOperation('mouseMove',params).params,params)
  assert.throws(()=>validateProgramOperation('mouseMove',{...params,normalized:true}))
})
