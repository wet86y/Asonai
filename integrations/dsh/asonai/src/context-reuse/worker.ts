/** Worker（常驻后台准备线程）：原件摘要及字段编码不占用模型装配事件循环。 */
import { parentPort } from 'node:worker_threads'
import { prepareMaterial } from './prepare.js'
parentPort?.on('message', ({ id, content, source, locator }) => {
  try { parentPort!.postMessage({ id, ready: prepareMaterial(content, source, locator) }) }
  catch { parentPort!.postMessage({ id, ready: { parts: [] } }) }
})
