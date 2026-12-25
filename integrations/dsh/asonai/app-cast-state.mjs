/** 从锁定官方 App Cast（应用投屏）派生产品观看状态机；不注册第二个远程服务。 */
import {readFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'

export async function buildAppCastState() {
  const source=await readFile(new URL('../../../.local/build/dsh/alpha1/source/packages/computer-use/app-cast/lib/index.js',import.meta.url),'utf8')
  const lock=JSON.parse(await readFile(new URL('../../../config/dsh/app-cast.lock.json',import.meta.url),'utf8'))
  if(createHash('sha256').update(source).digest('hex')!==lock.host_sha256)throw Error('官方投屏状态机源码摘要变化，需复核。')
  const start=source.indexOf('\t\tisDismissed(sessionId, windowId) {')
  const end=source.lastIndexOf('\n\t};\n})();')
  if(start<0||end<=start)throw Error('官方投屏状态机边界变化。')
  let methods=source.slice(start,end)
  const change=(before,after)=>{if(methods.split(before).length!==2)throw Error('官方投屏状态机适配点变化：'+before);methods=methods.replace(before,after)}
  change('clearTimeout(capture.idleTimer);\n\t\t\tcapture.idleTimer = setTimeout',
    'delay = Math.min(delay, (capture.viewer.activationUntil ?? Infinity) - performance.now());\n\t\t\tconst deadline=performance.now()+Math.max(0,delay);\n\t\t\tif(capture.expiresAt!==undefined && capture.expiresAt<=deadline)return;\n\t\t\tcapture.expiresAt=deadline;\n\t\t\tclearTimeout(capture.idleTimer);\n\t\t\tcapture.idleTimer = setTimeout')
  change('delete capture.idleTimer;','delete capture.idleTimer;\n\t\t\tdelete capture.expiresAt;')
  change('if (capture.idleTimer || capture.state.status === "failed") return;', 'if (capture.idleTimer) return;')
  change('clearTimeout(capture.idleTimer);\n\t\t\tthis.setOverlayTarget(capture, void 0);\n\t\t\tconst { media:', 'this.expireAfter(capture, this.config.idleTimeoutMs);\n\t\t\tthis.setOverlayTarget(capture, void 0);\n\t\t\tconst { media:')
  change('this.scheduleIdle(capture);\n\t\t\tidleDeadline?.then', 'this.scheduleIdle(capture);\n\t\t\tif(capture.viewer.activationUntil!==undefined)this.expireAfter(capture,capture.viewer.activationUntil-performance.now());\n\t\t\tidleDeadline?.then')
  // 受管观看端由设备提供画面，不启动官方苹果桌面伴随进程。
  change('...this.owner.get("cuaCompanionLauncher") && { companion: new DesktopCapture(this.owner, this.config, fileURLToPath(new URL("..", import.meta.url))) },', '')
  // 产品使用像素媒体描述，和 Electron（桌面宿主）的共享纹理接收号保持独立。
  const failureStart=source.indexOf('var AppCastError = class')
  const failure=source.slice(failureStart,source.indexOf('//#endregion',source.indexOf('function failureOf(',failureStart)))
  return `import {randomUUID} from 'node:crypto';
import {brandString} from '@deepseek-ai/dsh-brand';
import {HarnessError} from '@deepseek-ai/dsh-error';
class HelperError extends Error {}
${failure}
`+`
export function nativeCaptureError(code){const known=['component_missing','component_mismatch','target_changed','permission_denied','capture_failed'];const category=known.includes(code)?code:'capture_failed';return new AppCastError(category==='permission_denied'?'screen-recording-required':'capture-failed',category);}
export class ManagedAppCast {
  sources=new Map();dismissed=new Map();captures=new Map();viewers=new Set();lifetime=new AbortController();
  constructor(owner,output){this.owner=owner;this.output=output;this.config={maxWindowsPerSession:1,idleTimeoutMs:8000,turnEndTimeoutMs:3000};}
  async access(sessionId,event){for(const viewer of this.viewers)if(viewer.sessionId===sessionId&&!viewer.signal.aborted&&performance.now()<(viewer.activationUntil??Infinity))await this.admit(viewer,event);}
  async endActivation(sessionId){const viewers=[...this.viewers].filter(viewer=>viewer.sessionId===sessionId);for(const viewer of viewers){viewer.activationUntil=performance.now()+3000;for(const capture of viewer.windows)this.expireAfter(capture,3000);}await new Promise(resolve=>setTimeout(resolve,3000));for(const viewer of viewers){for(const lookup of viewer.pending.values())lookup.cancel.abort();await viewer.admission;await Promise.all([...viewer.windows].map(capture=>this.close(capture)));}}

  async dispose(){this.lifetime.abort();for(const viewer of this.viewers)viewer.wake?.();await Promise.all([...this.captures.values()].map(capture=>this.close(capture)));}
${methods}
}
`
}
