/** 派生锁定官方坐标与观察处理，不装配许可、工具注册或原生连接。 */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const source = new URL('../../../.local/build/dsh/alpha1/source/packages/computer-use/cua/src/', import.meta.url)
const files = {
  'coordinates.ts': '7de16124d099c7ce48ac9fbe7ae35449884b52f59cf19754e3b08b71c81e1e24',
  'native-observation.ts': '9e3e4c4c2d46cf030a3504e82f13690f8be0c4cb524218f01eaac93f0b56cc28',
  'native-client.ts': '09160247ffa7526fa1b76f723873f825d832e69163a236d6e4065fe198bb8bd2',
}

export async function buildOfficialComputerOperations() {
  for (const [file, expected] of Object.entries(files)) {
    const bytes = await readFile(new URL(file, source))
    if (createHash('sha256').update(bytes).digest('hex') !== expected) {
      throw Error('官方电脑操作来源变化：' + file)
    }
  }
  const result = await build({
    stdin: {
      contents: "export { CuaCoordinates } from './coordinates.ts'; export { observeNativeWindows } from './native-observation.ts'; export { NativeError } from './native-client.ts';",
      resolveDir: fileURLToPath(source), loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', write: false,
    external: ['@deepseek-ai/*', 'zod'], tsconfigRaw: {},
  })
  return result.outputFiles[0].text
}
