// Test runner（插件测试执行器）：复用受控源码依赖，成功后回收临时功能包。
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allTests } from './test-files.mjs'
const here = fileURLToPath(new URL('.', import.meta.url))
const bundles = fileURLToPath(new URL('../../../.local/build/dsh/bundles/', import.meta.url))
mkdirSync(bundles, { recursive: true })
const bundle = mkdtempSync(join(bundles, 'voice-terminal-test-'))
const temporaryRoot = fileURLToPath(new URL('../../../.local/tmp/', import.meta.url))
mkdirSync(temporaryRoot, {recursive:true})
const temporary = mkdtempSync(join(temporaryRoot, 'dsh-package-test-'))
// TEMP/TMP/TMPDIR（子进程临时目录）只指向本仓库，失败现场保留供诊断。
const environment = {...process.env, TEMP:temporary, TMP:temporary, TMPDIR:temporary}
console.log('本次包验收目录：' + bundle)
const build = spawnSync(process.execPath, ['build.mjs', bundle, '--test'], { cwd: here, stdio: 'inherit', windowsHide: true, env:environment })
if (build.status !== 0) process.exit(build.status ?? 1)
const result = spawnSync(process.execPath, ['--import', './test/source-register.mjs', '--test', '--test-concurrency=4', ...allTests], {
  cwd: here, stdio: 'inherit', windowsHide: true,
  env: { ...environment, VOICE_DSH_SOURCE_TEST: '0', VOICE_DSH_TEST_BUNDLE: bundle,
    VOICE_OBSERVATION_TEST_ROOT: fileURLToPath(new URL('../../../.local/tmp/', import.meta.url)) },
})
if (result.status === 0) {
  rmSync(bundle, { recursive: true, force: true })
  rmSync(temporary, { recursive: true, force: true })
}
process.exit(result.status ?? 1)
