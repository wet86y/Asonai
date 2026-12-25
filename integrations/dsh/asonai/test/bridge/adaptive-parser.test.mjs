/** 脚本等待候选的语法及兼容回归，只解析代码，不访问真实设备。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {parse} from '../../../../../.local/build/dsh/alpha1/source/node_modules/.pnpm/acorn@8.18.0/node_modules/acorn/dist/acorn.mjs'
import {adaptComputerWaits} from '../../adaptive-waits.mjs'

const rewrite=code=>adaptComputerWaits(code,parse)
const wait='await new Promise(resolve=>setTimeout(resolve,500));'
const refresh="await w.pressKey('F5');"
const readTree='const tree=await w.getAccessibilityTree();'
const type="await w.typeText('内容');"
const findStep="{target:w,method:'findControl',params:{role:'Edit',name:'Search'}}"
const find=`const result=await cua.project.batch([${findStep}]);`
const kinds=code=>[...rewrite(code).matchAll(/\._buffer\([^,]+,\d+,\(\)=>\w+,"(\w+)"/gu)].map(match=>match[1])

test('刷新后等待指定控件，单步查找后等待同一窗口输入就绪',()=>{
  for(const key of [refresh,"await w.pressKey('r',['ctrl']);","await w.pressKey('F5',[]);"]){
    const code=key+wait+find+wait+type
    const output=rewrite(code)
    assert.deepEqual(kinds(code),['control','edit'])
    assert.match(output,/"control","",\{"role":"Edit","name":"Search"\}/u)
    assert.match(output,/"edit",""\)/u)
    for(const operation of [key,find,type])assert.ok(output.includes(operation))
  }
  const multi=`await cua.project.batch([${findStep},{target:{fromStep:0},method:'waitControl',params:{condition:'enabled'}}]);`
  assert.deepEqual(kinds(refresh+wait+multi+wait+type),['control'])
  assert.deepEqual(kinds(find+wait+type),['edit'])
  assert.deepEqual(kinds(find+wait+"await w.paste('文本');"),['edit'])
  assert.equal(rewrite(find+wait+type.replace('w.','other.')),find+wait+type.replace('w.','other.'))
})

test('刷新、读树和输入的明确相邻链按新焦点就绪提前结束两段缓冲',()=>{
  const code=refresh+wait+readTree+wait+type
  assert.deepEqual(kinds(code),['freshEdit','edit'])
  assert.deepEqual(kinds(code.replace(type,"await w.paste('文本');")),['freshEdit','edit'])
  for(const source of [
    refresh+wait+readTree,
    readTree+wait+type,
    refresh+wait+readTree+wait+type.replace('w.','other.'),
    refresh+wait+readTree+'const selected=tree.elements.find(x=>x.name==="Search");'+wait+type,
    refresh+wait+readTree+wait+'await w.getScreenshot();',
    refresh.replace('F5','Enter')+wait+readTree+wait+type,
  ])assert.equal(rewrite(source),source)
})

test('控件查询条件只取可核实的非空角色和名称字面量',()=>{
  for(const step of [
    findStep.replace("'Search'",'getTargetName()'),
    findStep.replace("'Edit'",'role'),
    findStep.replace("'Edit'","'Edit-2'"),
    findStep.replace("'Edit'","''"),
    findStep.replace("'Search'","''"),
    findStep.replace("'Search'","'Search\\0'"),
    findStep.replace("'Search'",JSON.stringify('a'.repeat(257))),
    findStep.replace("'Edit'",JSON.stringify('a'.repeat(81))),
    findStep.replace("params:{","params:{...options,"),
    findStep.replace("role:'Edit'","role:'Edit',role:'Button'"),
    findStep.replace('target:w','target:getWindow()'),
    findStep.replace('target:w','target:other'),
  ]){
    const code=refresh+wait+`await cua.project.batch([${step}]);`+wait+type
    assert.equal(rewrite(code),code)
  }
  assert.deepEqual(kinds(refresh+wait+find.replace("'Edit'","'Button'")+wait+type),['control'])
})

test('共用一次声明的延时辅助函数可识别多次调用，遮蔽和提前使用保留原样',()=>{
  const helper='const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));'
  const key="await w.pressKey('l',['ctrl']);"
  const delay='await sleep(500);'
  const code=helper+key+delay+type+delay+"await w.pressKey('Enter');"
  assert.deepEqual(kinds(code),['edit','submit'])
  assert.deepEqual(kinds(helper+refresh+delay+readTree+delay+type),['freshEdit','edit'])
  for(const source of [
    key+delay+type+helper,
    helper+'{const {sleep}={sleep:fn};'+key+delay+type+'}',
    helper+'function other(sleep){}'+key+delay+type,
    'const sleep=async ms=>new Promise(resolve=>setTimeout(resolve,ms));'+key+delay+type,
  ])assert.equal(rewrite(source),source)
})

test('同名词法绑定及明显的全局改写保留原计时，避免转换引发脚本异常',()=>{
  const code="await w.pressKey('l',['ctrl']);"+wait+type
  for(const source of [
    '{const {cua}={cua:{}};'+code+'}',
    '{const [cua]=[{}];'+code+'}',
    'let {value:Promise}=custom;'+code,
    'const {setTimeout}=custom;'+code,
    'const {nested:{setTimeout}}=custom;'+code,
    'try{throw {}}catch(cua){'+code+'}',
    'function helper({setTimeout}){}'+code,
    'globalThis.setTimeout=custom;'+code,
    '({Promise}=custom);'+code,
    'cua=custom;'+code,
  ])assert.equal(rewrite(source),source)
})

test('常驻提交检查先前的词法绑定和改写，并在新环境恢复识别',()=>{
  const next="await w.pressKey('l',['ctrl']);"+wait+type
  for(const previous of [
    'const Promise=customPromise;',
    'const {setTimeout}=timers;',
    'if(flag){var setTimeout=custom;}',
    'function setTimeout(cb){cb()}',
    'globalThis.setTimeout=custom;',
    'for(setTimeout of timers){}',
  ]){
    const history={}
    assert.equal(adaptComputerWaits(previous,parse,history),previous)
    assert.equal(adaptComputerWaits(next,parse,history),next)
  }
  const history={}
  for (const safe of ['const value=123;','function f(setTimeout){return setTimeout}', '{const Promise=other;}', 'let = ;']) {
    assert.equal(adaptComputerWaits(safe,parse,history),safe)
  }
  assert.match(adaptComputerWaits(next,parse,history),/\._buffer\(/u)
})

test('只允许写入控件自身的正文读回，保留读树正例和其它目标的原等待',()=>{
  const write="await w.setValue('id','内容');"
  const read="await cua.project.readText(w,'id');"
  assert.deepEqual(kinds(write+wait+read),['read'])
  assert.deepEqual(kinds(write+wait+readTree),['read'])
  for(const code of [
    write+wait+read.replace("'id'","'different'"),
    write+wait+read.replace("'id'",'id'),
    write.replace("'id'","''")+wait+read.replace("'id'","''"),
    write+wait+read.replace('w,','other,'),
    write+wait+read.replace('readText','readTable'),
    type+wait+read,
  ])assert.equal(rewrite(code),code)
})
