import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { VoiceObservationStore } from '../src/bridge/observation-store.ts'
import { encodePng } from '../../../../modules/screen-observation/index.mjs'
import { ObservationOwnership } from '../src/bridge/observation-ownership.ts'

class Fallback extends AttachmentStore {
  readonly imageLimits = { maxImageBytes: 4 * 1024 ** 2, maxImagesPerMessage: 600,
    maxMessageImageBytes: 200 * 1024 ** 2, maxImagePixels: 4096 ** 2,
    maxImageDimension: 4096, mediaTypes: ['image/png', 'image/jpeg'] }
  async validateImage() {}
  async saveImage() { throw new Error('周期图片不能写入默认持久附件库') }
  async readImage() { throw new Error('周期图片不能从默认附件库读取') }
}

test('带音量条的1050乘630成品保持完整尺寸', async () => {
  const base=process.env.ASONAI_OBSERVATION_TEST_ROOT
  assert.ok(base)
  const root=await mkdtemp(join(base,'dsh-audio-strip-test-'))
  assert.ok(resolve(root).startsWith(resolve(base)))
  const ctx=new Context(), store=new VoiceObservationStore(ctx,new Fallback(ctx),root)
  try {
    const release=await store.acquire('strip')
    const pixels=encodePng(Buffer.alloc(1050*630*3,91),1050,630)
    const ref=await store.saveCycleImage('strip','asset',{data:pixels,mediaType:'image/png'})
    assert.equal(ref.width,1050);assert.equal(ref.height,630)
    store.retire('strip');await release()
  } finally { await store.close();await rm(root,{recursive:true,force:true}) }
})

test('主观察拼图与高清主动单帧均保留实际原件尺寸，并按真实像素分配共享预算', async () => {
  const root=await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-hd-observation-'))
  const ctx=new Context(), store=new VoiceObservationStore(ctx,new Fallback(ctx),root)
  const release=await store.acquire('hd')
  const widths=[1260,1920],heights=[720,1080]
  try {
    for (let i=0;i<2;i++) {
      const width=widths[i]!,height=heights[i]!
      const data=encodePng(Buffer.alloc(width*height*3,90),width,height)
      const ref=await store.saveCycleImage('hd',String(i),{data,mediaType:'image/png'})
      assert.deepEqual([ref.width,ref.height],[width,height])
    }
  } finally {store.retire('hd');await release();await store.close();await rm(root,{recursive:true,force:true})}
})

test('周期存储复用官方编码，隔离默认库，失效后等待租约释放再回收', async () => {
  const base = process.env.ASONAI_OBSERVATION_TEST_ROOT
  assert.ok(base)
  const root = await mkdtemp(join(base, 'dsh-observation-test-'))
  assert.ok(resolve(root).startsWith(resolve(base)))
  const ctx = new Context()
  const fallback = new Fallback(ctx)
  const store = new VoiceObservationStore(ctx, fallback, root)
  const pixels = encodePng(Buffer.alloc(1050 * 600 * 3, 120), 1050, 600)
  try {
    // Cordis（服务框架）公开读取返回作用域代理，因此核对真实服务类型及行为。
    assert.ok(ctx.attachments instanceof Fallback)
    await assert.rejects(ctx.attachments.saveImage({ data: pixels, mediaType: 'image/png' }), /默认持久附件库/)
    const first = await store.acquire('first')
    const ref = await store.saveCycleImage('first', 'asset', { data: pixels, mediaType: 'image/png' })
    assert.equal(ref.width, 1050)
    assert.equal(ref.height, 600)
    const version = await store.readImageRequest(ref, { width: 512, height: 512, maxImageBytes: 100000, imageTargetBytes: 100000 })
    assert.ok(version.width <= 512 && version.height <= 512)
    assert.equal(version.bytes, version.data.byteLength)
    assert.equal(version.attachment, ref)
    const repeated = await store.readImageRequest(ref, { width: 512, height: 512, maxImageBytes: 100000, imageTargetBytes: 100000 })
    assert.equal(repeated.variantId, version.variantId)
    const second = await store.acquire('second')
    const other = await store.saveCycleImage('second', 'asset', { data: pixels, mediaType: 'image/png' })
    assert.notEqual(other.attachmentId, ref.attachmentId)
    store.retire('first')
    await assert.rejects(store.acquire('first'), /结束/)
    assert.equal((await store.readImage(ref)).data.byteLength, ref.bytes)
    assert.equal((await readdir(root)).length, 2)
    await first()
    assert.equal((await readdir(root)).length, 1)
    assert.equal((await store.readImage(other)).data.byteLength, other.bytes)
    store.retire('second')
    await second()
    assert.deepEqual(await readdir(root), [])
  } finally {
    await store.close()
    await rm(root, { recursive: true })
  }
})

test('主动单点原件可保存到常规附件服务，与同一批临时图片身份统一', async () => {
  const root = await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-observation-point-'))
  const ctx = new Context()
  const fallback = new LocalAttachmentStore(ctx,{dshHome:join(root,'persistent')})
  const store = new VoiceObservationStore(ctx,fallback,join(root,'temporary'))
  const release = await store.acquire('cycle')
  try {
    const ref = await store.saveCycleImage('cycle','asset',{data:encodePng(Buffer.alloc(1050*630*3,120),1050,630),mediaType:'image/png'})
    const point = await store.persistCycleImage(ref)
    assert.notEqual(point.attachmentId,ref.attachmentId)
    assert.equal(point.attachmentId,store.contentIdentity(ref))
    const stored = await store.readImage(ref)
    store.retire('cycle'); await release()
    assert.deepEqual((await store.readImage(point)).data,stored.data)
    assert.equal(store.cycleOf(point),undefined)
    assert.deepEqual(await readdir(join(root,'temporary')),[])
  } finally { await release();await store.close();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true}) }
})

test('临时图片预算耗尽时拒绝新增并保留既有周期', async () => {
  const base = process.env.ASONAI_OBSERVATION_TEST_ROOT
  assert.ok(base)
  const root = await mkdtemp(join(base, 'dsh-observation-budget-'))
  const ctx = new Context()
  const store = new VoiceObservationStore(ctx, new Fallback(ctx), root, 100)
  const release = await store.acquire('limited')
  try {
    await assert.rejects(store.saveCycleImage('limited', 'asset', {
      data: encodePng(Buffer.alloc(3), 1, 1), mediaType: 'image/png' }), /预算已满/)
  } finally {
    store.retire('limited')
    await release()
    await store.close()
    await rm(root, { recursive: true })
  }
})

test('临时像素预算随编码完成释放，连续压缩成品按实际字节计入本地容量', async () => {
  const root = await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-server-budget-'))
  const ctx = new Context()
  const store = new VoiceObservationStore(ctx, new Fallback(ctx), root, 32 * 1024)
  const release = await store.acquire('cycle')
  try {
    for (let i=1;i<=15;i++) {
      const input = { data: encodePng(Buffer.alloc(100 * 50 * 3, i), 100, 50), mediaType: 'image/png' as const }
      const ref = await store.saveCycleImage('cycle', String(i), input)
      assert.equal(ref.bytes,input.data.byteLength)
    }
    const ref=store.findCycleImage('cycle','1')!
    assert.ok((await store.readImageRequest(ref, { width: 100, height: 50, maxImageBytes: 10000, imageTargetBytes: 10000 })).bytes > 0)
  } finally {
    store.retire('cycle'); await release(); await store.close(); await rm(root, { recursive: true })
  }
})

test('长观察周期空闲时实际回收副本，最后一个租约释放后才归还预算且可重读',async()=>{
  const root=await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-active-cycle-'))
  const ctx=new Context(), store=new VoiceObservationStore(ctx,new Fallback(ctx),root)
  const input={data:encodePng(Buffer.alloc(100*50*3,80),100,50),mediaType:'image/png' as const}
  const returned:string[]=[]
  try {
    const first=await store.acquire('active',true,async()=>{assert.deepEqual(await readdir(root),[]);returned.push('first')})
    const second=await store.acquire('active',true,async()=>{assert.deepEqual(await readdir(root),[]);returned.push('second')})
    const ref=await store.saveCycleImage('active','asset',input)
    await first();assert.deepEqual(returned,[])
    assert.equal((await store.readImage(ref)).data.byteLength,ref.bytes)
    await second();assert.deepEqual(returned.sort(),['first','second'])
    assert.deepEqual(await readdir(root),[])
    const again=await store.acquire('active',true)
    assert.equal(store.findCycleImage('active','asset'),undefined)
    const restored=await store.saveCycleImage('active','asset',input)
    assert.equal(restored.attachmentId,ref.attachmentId)
    await again();assert.deepEqual(await readdir(root),[])
  } finally {await store.close();await rm(root,{recursive:true,force:true})}
})

test('启动回收仅处理已确认失去进程所有者的图片，保留活跃目录及未知材料', async () => {
  const root = await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-pixels-recovery-'))
  try {
    const live = join(root, 'cycle-live'), stale = join(root, 'cycle-stale'), unknown = join(root, 'cycle-unknown')
    for (const path of [live, stale, unknown]) await mkdir(path)
    const first = new ObservationOwnership(root)
    const owner = await first.prepare()
    await first.mark(live)
    await writeFile(join(live, 'pixels.bin'), 'live synthetic pixels')
    await writeFile(join(stale, '.observation-owner.json'), JSON.stringify({ ...owner, startedAt: '1' }))
    await writeFile(join(stale, 'pixels.bin'), 'stale synthetic pixels')
    await writeFile(join(unknown, 'pixels.bin'), 'unknown material')
    await new ObservationOwnership(root).prepare()
    assert.deepEqual((await readdir(root)).sort(), ['cycle-live', 'cycle-unknown'])
    assert.equal(await readFile(join(live, 'pixels.bin'), 'utf8'), 'live synthetic pixels')
    assert.equal(await readFile(join(unknown, 'pixels.bin'), 'utf8'), 'unknown material')
  } finally { await rm(root, { recursive: true }) }
})

test('宿主崩溃恢复仅为已删死进程目录补交原租约，不碰活进程凭证',async()=>{
  const root=await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-lease-recovery-'))
  const stale=join(root,'cycle-stale'),live=join(root,'cycle-live')
  const lease=(id:string)=>({voice_session_id:'voice',dsh_session_id:'dsh',epoch:1,lease_id:id.repeat(32)})
  const old=lease('a'),current=lease('b'),releases:unknown[]=[]
  try {
    const owner=new ObservationOwnership(root)
    await owner.prepare()
    for (const path of [stale,live]) {await mkdir(path);await owner.mark(path)}
    await owner.recordLease(stale,old);await owner.recordLease(live,current)
    const oldJournal=join(root,`lease-${old.lease_id}.json`), marker=join(stale,'.observation-owner.json')
    const recorded=JSON.parse(await readFile(oldJournal,'utf8')); recorded.owner.startedAt='1'
    await writeFile(oldJournal,JSON.stringify(recorded))
    const oldOwner=JSON.parse(await readFile(marker,'utf8'));oldOwner.startedAt='1'
    await writeFile(marker,JSON.stringify(oldOwner))
    const recovered=new ObservationOwnership(root,async receipt=>{
      assert.ok(!(await readdir(root)).includes('cycle-stale'));releases.push(receipt)
    })
    await recovered.prepare()
    for(let attempt=0;attempt<50 && (await readdir(root)).includes(`lease-${old.lease_id}.json`);attempt++)
      await new Promise(resolve=>setTimeout(resolve,10))
    assert.deepEqual(releases,[old])
    assert.deepEqual((await readdir(root)).sort(),['cycle-live',`lease-${current.lease_id}.json`])
  } finally {await rm(root,{recursive:true,force:true})}
})

test('正常回收先确认目录删除再归还精确租约，成功后清除凭证',async()=>{
  const root=await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-lease-confirm-'))
  const ctx=new Context(), store=new VoiceObservationStore(ctx,new Fallback(ctx),root)
  const receipt={voice_session_id:'voice',dsh_session_id:'dsh',epoch:1,lease_id:'c'.repeat(32)}
  const journal=`lease-${receipt.lease_id}.json`;let returned=0
  try {
    const release=await store.acquire('cycle',true,async()=>{assert.deepEqual(await readdir(root),[journal]);returned++},receipt)
    assert.ok((await readdir(root)).includes(journal))
    await store.saveCycleImage('cycle','asset',{data:encodePng(Buffer.alloc(3),1,1),mediaType:'image/png'})
    await release();assert.equal(returned,1);assert.deepEqual(await readdir(root),[])
  } finally {await store.close();await rm(root,{recursive:true,force:true})}
})

test('恢复根目录创建前拒绝父目录联接，不在链接目标生成目录', async () => {
  const root = await mkdtemp(join(process.env.ASONAI_OBSERVATION_TEST_ROOT!, 'dsh-recovery-link-'))
  try {
    const target = join(root, 'target'), link = join(root, 'link')
    await mkdir(target)
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(new ObservationOwnership(join(link, 'missing', 'pixels')).prepare(), /穿透链接/)
    assert.deepEqual(await readdir(target), [])
    await rm(link)
  } finally { await rm(root, { recursive: true }) }
})
