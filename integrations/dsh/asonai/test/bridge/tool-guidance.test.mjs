import assert from 'node:assert/strict'
import test from 'node:test'
import { installRootGuidance, rolePrompt } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/tool-guidance.js'
import { installMaterialReader } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/material-reader.js'
import { installObservationTools } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/bridge/observation-tools.js'
import { regionsDescription, observerRegionsParameter } from '../../../../../.local/build/dsh/bundles/asonai-test/lib/shared/region-parameters.js'

const step = (...names) => ({toolStep:{declarations:names.map(name=>({name}))}})

test('根代理按本步工具快照组装，撤下工具、重装及同名降级均不复用旧说明',()=>{
  const sections=[]
  const ctx={systemPrompt:{section:entry=>sections.push(entry),getSectionOrder:()=>0}}
  const ready=step('computer_run','execution_context','device_materials','device_file','present','read','write','edit')
  installRootGuidance(ctx, candidate=>candidate===ready.toolStep)
  const [{text,complete}]=sections
  assert.equal(complete,true)
  const first=text(ready)
  assert.match(first,/相互独立的工具调用尽量在同一步并行发出.*真实回执/u)
  assert.match(first,/工作区编号.*设备编号/u)
  assert.doesNotMatch(first,/独立主机|host_id|host_command/u)
  assert.match(first,/跨设备传原件/u)
  assert.match(first,/修改已有文件先读当前内容/u)
  assert.match(first,/# 电脑控制操作指南/u)
  assert.doesNotMatch(first,/agent_create|agent_guide|observation_capture|observation\.snapshot/u)
  const root=rolePrompt('root','',()=>true)
  const delegate=root(step('computer_run','agent_create'))
  assert.match(delegate,/基础概况用 presearch.*深入核验用 research/u)
  assert.match(delegate,/连续字幕优先框住文字行/u)
  assert.match(delegate,/observationTarget.*structure_target/u)
  assert.doesNotMatch(delegate,/agent_guide|observation_capture/u)
  assert.doesNotMatch(root(step('agent_create')), /observationTarget/u)
  assert.doesNotMatch(first,/device_observe|研究任务|历史证据/u)
  assert.doesNotMatch(text(step('computer_run','device_materials')),/电脑控制操作指南|实时界面/u)
  assert.match(text(step('recall_observation')), /各活动任务.*最新一条.*中间记录.*diary（观察日记）.*无需轮询/u)
  assert.doesNotMatch(text(step()), /各活动任务.*最新一条|diary（观察日记）/u)
  assert.equal(text(step()),text({}))
  assert.equal(text(ready),first)
  assert.doesNotMatch(text(step('present','read')),/device_file|write|电脑控制操作指南/u)
  const partial=text(step('host_command','read','edit','web_search'))
  assert.match(partial,/独立主机用 host_command/u)
  assert.match(partial,/分段查看原文.*\n修改已有文件先读当前内容。局部替换/u)
  assert.match(partial,/联网检索/u)
  assert.doesNotMatch(partial,/pwsh|write|web_fetch|glob|grep/u)
})

test('观察和核查只接收本角色的已声明能力，程序音字幕不依赖图片索引',()=>{
  const snapshot=step('computer_run','recall_observation','read','glob','grep','web_search','web_fetch')
  const observe=rolePrompt('observer','观察')(snapshot)
  assert.match(observe,/自动送达.*以画面为主.*字幕只作补充.*直接提交/u)
  assert.doesNotMatch(observe,/按路径找文件|按内容定位|分段查看原文/u)
  assert.match(observe,/避免重复读取整段/u)
  assert.doesNotMatch(observe,/电脑控制操作指南/u)
  const delegate=rolePrompt('delegate','核查')(snapshot)
  assert.doesNotMatch(observe + delegate, /各活动任务.*最新一条|diary（观察日记）/u)
  assert.match(delegate,/文本检索/u)
  assert.match(delegate,/对应页面链接/u)
  assert.doesNotMatch(delegate,/自动送达|电脑控制操作指南/u)
})

test('同设备命令并行指引只随根代理当步的命令工具提供',()=>{
  const root=rolePrompt('root','根')
  for(const name of ['pwsh','bash','host_command']) {
    assert.match(root(step(name)),/同批或跨批并行.*判断依赖.*按顺序执行/u)
    assert.doesNotMatch(rolePrompt('delegate','委派')(step(name)),/同批或跨批并行/u)
  }
  assert.doesNotMatch(root(step('computer_run','read')),/同批或跨批并行/u)
})

test('持续展示按本步能力分工，普通核查和撤下展示工具后的观察步骤不接管卡片',()=>{
  const root=rolePrompt('root','根')
  const observer=rolePrompt('observer','观察')
  const assign=step('screen_companion')
  const show=step('show_floating_display')
  const both=step('show_floating_display','structured_output')
  const bothEntries=root(step('screen_companion','agent_create','job_output','wait_agent','agent_checklists'))
  for(const phrase of ['普通观察日记不会自动刷新卡片','job_output（读取作业）','wait_agent（等待新输入）','agent_checklists（代理清单）']){
    assert.equal(bothEntries.split(phrase).length-1,1,phrase)
  }
  assert.doesNotMatch(root(assign),/job_output|wait_agent|agent_checklists/u)
  assert.match(root(assign),/观察代理直接更新观察卡片.*观察日记不会自动刷新卡片.*无需逐条转发/u)
  assert.doesNotMatch(root(show),/观察代理直接更新|由你直接更新/u)
  assert.match(observer(show),/由你直接更新观察卡片.*展示后继续观察.*无需播报或唤醒也照常展示/u)
  assert.doesNotMatch(observer(show),/正式提交不会代为展示|structured_output/u)
  assert.match(observer(both),/普通发现的正式提交不会代为展示.*\n[\s\S]*保存全文并展示最新一句/u)
  assert.doesNotMatch(observer(step('structured_output','wake_root')),/观察卡片|show_floating_display/u)
  assert.doesNotMatch(rolePrompt('delegate','核查')(step('screen_companion','show_floating_display')),/观察卡片/u)
})

test('观察动作及正文复用说明随工具组合提供，其他角色不出现观察专用指引',()=>{
  const prompt=rolePrompt('observer','观察')
  const both=step('structured_output','wake_root','show_floating_display')
  assert.match(prompt(both),/content_ref（短标签）.*finding_ref（发现引用）/u)
  assert.match(prompt(both),/wake_root（唤醒根代理）/u)
  assert.doesNotMatch(prompt(both),/clear_floating_display|observation_capture|wake_voice/u)
  assert.doesNotMatch(prompt(step('wake_root')),/finding_ref/u)
  assert.doesNotMatch(rolePrompt('delegate','核查')(both),/finding_ref|唤醒根代理/u)
})

test('两个角色只在有区域入口时收到一致的变化检测指引，坐标和限制按角色提供',()=>{
  const root=rolePrompt('root','根')
  const observer=rolePrompt('observer','观察')
  for (const prompt of [root(step('agent_create')),root(step('agent_guide')),root(step('screen_companion')),
    root(step('agent_create','agent_guide')),observer(step('observation_capture'))]) {
    assert.match(prompt,/整体画面.*scene_changes（场景变化检测）.*固定位置的字幕.*element_changes（视觉元素变化检测）.*分散目标分框.*全幅/u)
    assert.equal(prompt.split('element_changes').length,2)
    assert.doesNotMatch(prompt,/\b(?:algorithm|adaptive|watch_regions|scene|local)\b/u)
  }
  assert.match(regionsDescription,/1至4.*视觉元素变化/u)
  assert.doesNotMatch(regionsDescription,/专注色|focus_color|color_tolerance/u)
  assert.match(regionsDescription,/921600.*4096/u)
  assert.deepEqual(observerRegionsParameter.items.properties.detection.enum,['scene_changes','element_changes'])
  assert.match(root(step('agent_create')), /只传字幕框.*原图.*勿用拼图坐标/u)
  assert.match(observer(step('observation_capture')), /受托范围.*relative_to.*单格.*检测只负责选帧.*彩图/u)
  assert.match(observer(step('structured_output')),/translations（逐句译文）.*source_id（来源短号）.*cell（格号.*迟到旧句只补日记/u)
  for (const other of [root(step('agent_query','device_materials')),observer(step('structured_output')),
    rolePrompt('delegate','核查')(step('agent_create','agent_guide','screen_companion'))])
    assert.doesNotMatch(other,/专注色|scene_changes|element_changes|relative_to/u)
})

test('实际设备资料与历史查询定义去除退役入口并明确时间互斥和分页',()=>{
  const tools=new Map()
  const ctx={tools:{register:t=>tools.set(t.name,t)}}
  installMaterialReader(ctx,{},async()=>({}))
  installObservationTools(ctx,{},()=> 'root')
  assert.doesNotMatch(tools.get('device_materials').description,/device_observe/u)
  const recall=tools.get('recall_observation')
  assert.match(recall.description,/带时区.*不用秒数.*at.*start.*end.*空字符串/u)
  assert.match(recall.parameters.properties.offset.description,/单点或首页填0/u)
})

test('自然语言澄清和动作询问按当前根工具目录区分，子代理不继承根指引', () => {
  const root = rolePrompt('root', '根')
  const both = step('user_clarification', 'propose_action')
  assert.match(root(both), /user_clarification.*propose_action/u)
  assert.doesNotMatch(root(step('user_clarification')), /propose_action/u)
  assert.doesNotMatch(root(step()), /user_clarification/u)
  for (const role of ['observer','delegate']) {
    assert.doesNotMatch(rolePrompt(role, '子代理')(both), /user_clarification|propose_action/u)
  }
})

test('根按当步可创建的角色提示，提醒查询说明随工具装卸',()=>{
  const root=rolePrompt('root','根')
  const request=(...kinds)=>({toolStep:{declarations:[
    {name:'agent_create',parameters:{properties:{type:{enum:kinds}}}}
  ]}})
  const simple=root(request('delegate'))
  assert.match(simple,/日常任务直接办.*独立并发/)
  assert.doesNotMatch(simple,/新任务用|预调研|详细调研|字幕|history_summary/)
  assert.match(root(request('delegate','observer','presearch','research')),/预调研.*详细调研/)
  assert.match(root(request('observer')), /options.target.*窗口引用或整屏.*主语音、根代理/u)
  assert.doesNotMatch(root(request()), /创建代理|预调研|详细调研|持续观察/u)
  assert.match(root(request('research')), /详细调研/u)
  assert.doesNotMatch(root(request('research')), /预调研|持续观察/u)
  assert.match(root(request('presearch')), /预调研/u)
  assert.doesNotMatch(root(request('presearch')), /详细调研|持续观察/u)
  assert.equal(root(request('delegate')),simple)
  assert.match(root(step('wake_task_list')),/留存条数.*完整详情.*任务编号/)
})
