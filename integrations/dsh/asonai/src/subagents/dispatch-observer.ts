import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { isDeepStrictEqual } from 'node:util'
import type { Adapter, Command, DispatchContext, Outcome, Row, Task } from './dispatch-types.js'
import { record } from '../shared/json-record.js'
import { isUnifiedRegions, observationError, publicObservation, regionRequestRows } from '../shared/region-parameters.js'

const selectionKeys = ['target', 'device_id', 'region', 'monitor_id', 'capture_audio', 'capture_images',
  'capture_structure', 'structure_target', 'structure_property'] as const
const defaultVoice = '无需主动唤醒；用户要求即时播报时按要求执行。'
const defaultRoot = '需要根代理介入或出现无法继续的异常时通知。'
const reservations = new WeakMap<DispatchContext['binding'], Set<string>>()

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function reason(error: unknown) {
  return observationError(error instanceof Error ? error.message : error)
}

async function companion(ctx: DispatchContext, args: Row, suffix: string): Promise<Row> {
  const response = await ctx.call('screen_companion', args, `observer-${suffix}`)
  const facts = record(response.companion)
  if (!Object.hasOwn(facts, 'requested')) throw new Error('持续观察未返回可确认状态。')
  return facts
}

function guideIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

function assignment(task: Task, command: Command): Row {
  const pending = record(task.data.pendingGuide)
  if (guideIds(pending.ids).includes(command.id)) return record(pending.assignment)
  const base = command.options.restart === true ? {} : record(pending.assignment ?? task.data.assignment)
  const previous = text(base.focus)
  const message = command.message.trim()
  const focus = message || previous
  const wake = (v: unknown) => (text(v)?.length ?? 0) <= 2000 ? text(v) : undefined
  const recordDisplay = typeof command.options.record_display === 'boolean' ? command.options.record_display : base.record_display
  return { focus, ...(typeof recordDisplay === 'boolean' ? {record_display:recordDisplay} : {}), wake_voice_when: wake(command.options.wake_voice_when) ?? text(base.wake_voice_when) ?? defaultVoice,
    wake_root_when: wake(command.options.wake_root_when) ?? text(base.wake_root_when) ?? defaultRoot }
}

function selection(task: Task, options: Row): Row {
  const previous = record(options.restart===true ? task.data.selection : record(task.data.pendingGuide).selection ?? task.data.selection)
  const same = options.target === undefined || options.target === previous.target
  const next: Row = same ? { ...previous } : {}
  for (const key of selectionKeys) {
    if (!Object.hasOwn(options, key)) continue
    if (options[key] === null) delete next[key]
    else next[key] = options[key]
  }
  if (Object.hasOwn(options, 'regions')) delete next.region
  return next
}

function observer(facts: Row) { return record(facts.observer) }

function owned(task: Task, facts: Row) {
  const id = text(observer(facts).worker_id)
  // 一个槽位不会永久属于某个逻辑任务；外部复用后禁止误操作新观察。
  return id ? task.agent === id : facts.requested === false
}

function updateState(task: Task, facts: Row) {
  const observation = observer(facts)
  if (observation.status === 'completed' || observation.status === 'blocked') task.status = String(observation.status)
  else if (facts.state === 'paused') task.status = 'paused'
  else if (facts.requested === true) task.status = String(facts.state ?? observation.status ?? 'starting')
  else if (!['interrupted', 'stopped', 'completed', 'blocked', 'failed'].includes(task.status)) task.status = 'stopped'
  if (observation.revision !== undefined) task.data.revision = observation.revision
  if ((facts.requested === true || observation.worker_id) && Array.isArray(facts.watch_regions))
    task.data.watch_regions = facts.watch_regions
}

function captureInstance(ctx: DispatchContext, task: Task) {
  // 原桥接修订已持久写入观察进度，再记录实例归属，防止旧槽位终态触发新任务。
  for (const event of ctx.root.session.snapshotEvents().toReversed()) {
    const plugin = pluginRecordOf(event), progress = record(plugin?.data)
    if (plugin?.type !== 'plugin:asonai/observation-progress' || progress.id !== `observation:${task.data.slot}`) continue
    if (typeof progress.run === 'string') task.data.instance = progress.run
    return
  }
}

function confirm(ctx: DispatchContext, task: Task, facts: Row, guide: Row, command: Command, target?: Row) {
  const current = observer(facts)
  const identity = text(current.worker_id)
  if (identity) task.agent = identity
  task.data.assignment = { ...guide, ...record(current.assignment) }
  if (target) {
    const effective: Row = { ...target }
    if (typeof facts.device_id === 'string') effective.device_id = facts.device_id
    for (const key of ['capture_audio', 'capture_images', 'capture_structure'] as const) {
      if (typeof facts[key] === 'boolean') effective[key] = facts[key]
    }
    if (facts.region) effective.region = facts.region
    if (typeof facts.monitor_id === 'string') effective.monitor_id = facts.monitor_id
    task.data.selection = effective
  }
  const included = guideIds(record(task.data.pendingGuide).ids)
  if (command.action === 'guide') included.push(command.id)
  if (included.length) task.data.guidanceIds = [...new Set([...guideIds(task.data.guidanceIds), ...included])]
  delete task.data.pendingGuide
  updateState(task, facts)
  captureInstance(ctx, task)
  ctx.save()
}

function projection(facts: Row): Outcome {
  const current = observer(facts)
  const application = record(current.application_receipt)
  return publicObservation({
    capture_state: facts.state, // 采集状态（启动不代表已有观察结果）
    requested: facts.requested, // 采集是否仍在受托运行
    revision: current.revision, // 委派修订号
    effective_assignment: current.assignment, // 旧入口确认的委派正文
    interval_ticks: current.interval_ticks, // 当前实际推理节拍
    scope: facts.scope, device_id: facts.device_id, region: facts.region, monitor_id: facts.monitor_id,
    watch_regions: facts.watch_regions,
    watch_region_details: facts.watch_region_details, watch_region_status: facts.watch_region_status, watch_regions_error: facts.watch_regions_error,
    capture_images: facts.capture_images, capture_audio: facts.capture_audio, capture_structure: facts.capture_structure,
    ...(facts.error || current.error || current.model_block ? { detail: facts.error ?? current.error ?? current.model_block } : {}),
    ...(application.error ? { application_error: application.error } : {}), // 程序应用异常
  }) as Outcome
}

async function query(ctx: DispatchContext, task: Task, suffix: string): Promise<Row> {
  if (typeof task.data.slot !== 'string') throw new Error('观察任务尚未获得采集槽位。')
  const facts = await companion(ctx, { operation: 'status', task_id: task.data.slot }, suffix)
  if (!owned(task, facts)) throw new Error('原观察槽位现由其他任务使用，未向新任务派发操作。')
  updateState(task, facts)
  if (facts.requested === true && task.data.selection) {
    // 启动受理时设备和通道可能尚未就绪，只补齐权威状态中已有的绑定。
    const confirmed = record(task.data.selection)
    if (confirmed.device_id === undefined && typeof facts.device_id === 'string') confirmed.device_id = facts.device_id
    if (confirmed.monitor_id === undefined && typeof facts.monitor_id === 'string') confirmed.monitor_id = facts.monitor_id
  }
  return facts
}

async function freeSlot(ctx: DispatchContext, task: Task) {
  const primary = await companion(ctx, { operation: 'status' }, 'slots')
  const active = new Set([primary, ...(Array.isArray(primary.tasks) ? primary.tasks.map(record) : [])]
    .filter(row => row.requested === true).map(row => String(row.task_id)))
  let reserved = reservations.get(ctx.binding)
  if (!reserved) { reserved = new Set(); reservations.set(ctx.binding, reserved) }
  for (const id of reserved) active.add(id)
  for (const other of ctx.tasks) {
    if (other === task || other.type !== 'observer' || ['completed', 'stopped', 'interrupted', 'failed'].includes(other.status)) continue
    if (typeof other.data.slot === 'string') active.add(other.data.slot)
  }
  const preferred = text(task.data.slot)
  const slot = preferred && !active.has(preferred) ? preferred
    : Array.from({ length: 8 }, (_, index) => String(index + 1)).find(id => !active.has(id))
  if (!slot) throw new Error('当前没有可用观察槽位。')
  task.data.slot = slot
  reserved.add(slot)
  try { ctx.save() }
  catch (error) { reserved.delete(slot); throw error }
  return () => reserved.delete(slot)
}

function queue(ctx: DispatchContext, task: Task, command: Command, guide: Row, target: Row, watch: Row | undefined) {
  task.data.pendingGuide = { ids: [...new Set([...guideIds(record(task.data.pendingGuide).ids), command.id])], assignment: guide, selection: target,
    ...watch }
  ctx.save()
}

function extras(command: Command): Outcome {
  const unsupported = Object.keys(command.options).filter(key => ['wake_voice_when','wake_root_when'].includes(key)
    ? !text(command.options[key]) || String(command.options[key]).length > 2000
    : key === 'record_display' || key === 'restart' ? typeof command.options[key] !== 'boolean'
    : !['regions','watch_regions'].includes(key) && !selectionKeys.includes(key as typeof selectionKeys[number]))
  return {
    ...(unsupported.length ? { unsupported_options: unsupported, options_detail: '这些专业配置没有既有观察入口，未直接应用。频率等要求可写入正文，由观察代理按原机制处理。' } : {}),
    ...(command.materials.length ? { materials_detail: '既有持续观察入口不接收独立资料编号或文件路径，未直接传送这些资料。' } : {}),
  }
}

/** 观察交互适配器。沿用原观察工具确认结果，不将旧宿主受理当作模型已领取。 */
export const dispatchObserver: Adapter = async (ctx, task, command) => {
  if (command.action === 'query') {
    try { return projection(await query(ctx, task, 'query')) }
    catch (error) { return { error: reason(error) } }
  }

  if (command.action === 'interrupt') {
    try {
      const facts = await query(ctx, task, 'interrupt-status')
      return { ...projection(facts), error: '现有持续观察入口没有独立的在途中断能力；当前观察保持原状态，可通过停止操作结束任务。' }
    } catch (error) { return { error: reason(error) } }
  }

  if (command.action === 'stop') {
    try {
      const before = await query(ctx, task, 'before-stop')
      const facts = before.requested === true || observer(before).worker_id
        ? await companion(ctx, { operation: 'stop', task_id: task.data.slot }, 'stop') : before
      updateState(task, facts)
      if (facts.requested === false && !observer(facts).worker_id) {
        task.status = 'stopped'
        delete task.data.pendingGuide
        ctx.save()
      }
      return projection(facts)
    } catch (error) { return { error: reason(error) } }
  }

  const creates = command.action === 'create'
  let before: Row | undefined
  let releaseSlot: (() => boolean) | undefined
  try {
    if (!creates) before = await query(ctx, task, 'before-change')
    if (command.action === 'guide' && guideIds(task.data.guidanceIds).includes(command.id)) return projection(before!)
    const guide = assignment(task, command)
    const queued = record(command.options.restart===true ? undefined : task.data.pendingGuide)
    const options = guideIds(queued.ids).includes(command.id) ? {} : command.options
    const restart = command.action === 'guide' && options.restart === true
    const target = selection(task, options)
    const previous = record(task.data.selection)
    const targetChanged = target.target !== previous.target || target.device_id !== previous.device_id || target.monitor_id !== previous.monitor_id
    if (restart && !targetChanged && before) {
      for (const key of ['capture_audio','capture_images','capture_structure'] as const) {
        if (options[key] === undefined && typeof before[key] === 'boolean') target[key] = before[key]
      }
    }
    if (Object.hasOwn(options, 'regions') && (Object.hasOwn(options, 'watch_regions') || Object.hasOwn(options, 'region')))
      return {error:'统一观察区域与旧选区字段不能混传。'}
    const watch = Object.hasOwn(options, 'regions') ? {regions:options.regions}
      : Object.hasOwn(options, 'watch_regions') ? {watch_regions:options.watch_regions}
      : options.target !== undefined && options.target !== record(queued.selection ?? previous).target ? undefined
      : Object.hasOwn(queued, 'regions') ? {regions:queued.regions}
      : Object.hasOwn(queued, 'watch_regions') ? {watch_regions:queued.watch_regions} : undefined
    if (!text(guide.focus)) return { error: '请提供观察要求。' }
    if (creates && !text(target.target)) return {error:'请指定有效窗口引用或 desktop（整屏）作为观察目标。'}
    const profileChange = selectionKeys.some(key => !isDeepStrictEqual(target[key], previous[key]))
    const active = before?.requested === true

    if (!creates && !active && command.action === 'guide' && task.status !== 'completed') {
      queue(ctx, task, command, guide, target, watch)
      return { ...projection(before!), ...extras(command), pending: true, detail: '最新要求已登记，观察当前未运行；后续恢复时采用。' }
    }

    if (command.action === 'resume' && active && !profileChange && watch === undefined && !command.message.trim()
        && !Object.hasOwn(command.options, 'wake_voice_when') && !Object.hasOwn(command.options, 'wake_root_when') && !Object.hasOwn(command.options, 'record_display')
        && !task.data.pendingGuide && task.status !== 'blocked') return projection(before!)

    const starts = creates || !active || restart || profileChange
    if (starts && !text(target.target)) {
      if (command.action === 'guide') queue(ctx, task, command, guide, target, watch)
      return { ...extras(command), ...(command.action === 'guide' ? { pending: true } : {}), error: '当前没有可核实的观察目标，请提供有效窗口引用或 desktop（桌面）。' }
    }
    if (creates || !active) releaseSlot = await freeSlot(ctx, task)
    // 重建时底层会清空区域。显式沿用同目标已确认配置，不能把有框任务扩大为全屏。
    const savedWatch = active ? before?.watch_regions ?? task.data.watch_regions : task.data.watch_regions
    const requestedWatch = watch ?? ((!active || restart) && !targetChanged && Array.isArray(savedWatch)
      ? isUnifiedRegions(savedWatch) ? {regions:regionRequestRows(savedWatch)}
        : savedWatch.some(entry=>record(entry).detection) ? {regions:savedWatch} : {watch_regions:savedWatch} : undefined)
    const args: Row = { operation: starts ? 'start' : 'update', task_id: task.data.slot, ...guide,
      ...(starts ? { ...target, restart: creates || !active || restart } : {}),
      ...requestedWatch }
    try {
      const facts = await companion(ctx, args, starts ? 'start' : 'guide')
      if (!text(observer(facts).worker_id) || restart && active && observer(facts).worker_id === observer(before!).worker_id || record(observer(facts).assignment).focus !== guide.focus) {
        if (creates) task.status = 'unknown'
        return {...projection(facts),...extras(command),delivery:'unknown',error:'尚无匹配的新委派回执，请核对原任务状态。'}
      }
      confirm(ctx, task, facts, guide, command, starts ? target : undefined)
      return { ...projection(facts), ...extras(command), guidance: '已由原观察入口确认新委派；观察代理将在后续实际推理中领取。' }
    } catch (error) {
      const failed = reason(error)
      if (restart) return { ...extras(command), error:failed, guidance:'重新开始未获确认，未向旧任务追加要求。' }
      // 选区等专业配置失败时优先投递文字要求。先确认原槽位和真实状态，未知回执不重派不确定操作。
      if (creates || !active || !profileChange) {
        if (creates) task.status = /OUTCOME_UNKNOWN|回执未知|未获确认/.test(failed) ? 'unknown' : 'failed'
        if (command.action === 'guide' && !/OUTCOME_UNKNOWN|回执未知|未获确认/.test(failed)) queue(ctx, task, command, guide, target, watch)
        return { ...extras(command), ...(command.action === 'guide' && task.data.pendingGuide ? { pending: true } : {}), error: failed }
      }
      let current: Row | undefined
      try { current = await query(ctx, task, 'after-selection-failed') }
      catch { return { ...extras(command), error: failed } }
      if (record(observer(current).assignment).focus === guide.focus) {
        confirm(ctx, task, current, guide, command)
        return { ...projection(current), ...extras(command), configuration_error: failed,
          guidance: '查询已确认新正文；专业配置没有获得独立成功回执。' }
      }
      if (current.requested !== true || /OUTCOME_UNKNOWN|回执未知|未获确认/.test(failed)) {
        if (current.requested !== true && command.action === 'guide' && !/OUTCOME_UNKNOWN|回执未知|未获确认/.test(failed)) queue(ctx, task, command, guide, target, watch)
        return { ...projection(current), ...extras(command), error: failed, ...(task.data.pendingGuide ? { pending: true } : {}) }
      }
      try {
        const updated = await companion(ctx, { operation: 'update', task_id: task.data.slot, ...guide }, 'guide-after-selection-failed')
        confirm(ctx, task, updated, guide, command)
        return { ...projection(updated), ...extras(command), configuration_error: failed,
          guidance: '正文已确认投递；专业配置未确认生效，采集范围以本次查询返回为准。' }
      } catch (updateError) {
        if (command.action === 'guide' && !/OUTCOME_UNKNOWN|回执未知|未获确认/.test(reason(updateError))) queue(ctx, task, command, guide, target, watch)
        return { ...projection(current), ...extras(command), configuration_error: failed, error: reason(updateError), ...(task.data.pendingGuide ? { pending: true } : {}) }
      }
    }
  } catch (error) {
    if (creates) task.status = 'failed'
    return { ...extras(command), error: reason(error) }
  } finally { releaseSlot?.() }
}
