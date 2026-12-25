import assert from 'node:assert/strict'
import { spawn,execFileSync } from 'node:child_process'
import {readFileSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
const helper=fileURLToPath(new URL('../../../../../.local/build/tools/dsh-cua/win-x64/dsh-cua-windows.exe',import.meta.url))

function frame(value) {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(payload.length)
  return Buffer.concat([length, payload])
}

test('设备辅助进程复用管道，拒绝任意 PowerShell（系统命令行）入口', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const session=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','[Diagnostics.Process]::GetCurrentProcess().SessionId'],{encoding:'utf8',windowsHide:true}).trim()
  const digest=createHash('sha256').update(readFileSync(helper)).digest('hex')
  const child = spawn(helper, ['--private',digest,session,randomUUID().replaceAll('-','')],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const stdout = [], stderr = []
  const requests=[
    frame({protocol_version:1,request_id:'health-1',op:'health',args:{}}),
    frame({protocol_version:1,request_id:'deny-2',op:'powershell',args:{script:'exit 99'}}),
    frame({protocol_version:1,request_id:'health-3',op:'health',args:{}}),
  ]
  let pending=Buffer.alloc(0),received=0
  child.stdout.on('data',chunk=>{
    stdout.push(chunk);pending=Buffer.concat([pending,chunk])
    while(pending.length>=4&&pending.length>=4+pending.readUInt32BE()){
      pending=pending.subarray(4+pending.readUInt32BE());received++
      if(received===requests.length)child.stdin.end();else child.stdin.write(requests[received])
    }
  })
  child.stderr.on('data', chunk => stderr.push(chunk))
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`设备辅助进程退出：${code}，${Buffer.concat(stderr).toString('utf8')}`)))
  })
  child.stdin.write(requests[0])
  await completed
  let data = Buffer.concat(stdout)
  const messages = []
  while (data.length) {
    assert.ok(data.length >= 4)
    const length = data.readUInt32BE()
    assert.ok(length > 0 && length <= 8 * 1024 * 1024 && data.length >= 4 + length)
    messages.push(JSON.parse(data.subarray(4, 4 + length).toString('utf8')))
    data = data.subarray(4 + length)
  }
  assert.deepEqual(messages.map(item => [item.request_id, item.ok]), [['health-1', true], ['deny-2', false], ['health-3', true]])
  assert.equal(typeof messages[0].result.session_id, 'number')
})

test('辅助正文、选区、表格及剪贴板有界读取，夹具不访问真实用户资料', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const fixture = fileURLToPath(new URL('./device-helper-bounds.ps1', import.meta.url))
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File', fixture, '-Helper', helper],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(chunk))
  child.stdout.resume()
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(Buffer.concat(stderr).toString('utf8'))))
  })
})

test('窗口图像、无结构降级与坐标路径使用独立夹具验证，不访问真实桌面', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const fixture = fileURLToPath(new URL('./device-window-fixture.ps1', import.meta.url))
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File', fixture, '-Helper', helper],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(chunk))
  child.stdout.resume()
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(Buffer.concat(stderr).toString('utf8'))))
  })
})

test('有边框及无边框隐藏窗口实际收到正确客户区坐标，标题栏和越界拒绝', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const fixture = fileURLToPath(new URL('./device-client-coordinates.ps1', import.meta.url))
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File', fixture, '-Helper', helper],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(chunk))
  child.stdout.resume()
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(Buffer.concat(stderr).toString('utf8'))))
  })
})
