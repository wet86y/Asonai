/** 只在受管电脑进程内使用锁定宿主的 Acorn（脚本语法解析器）。
 * 这里只生成候选，不执行用户表达式，也不提前调用下一动作。 */
export function adaptComputerWaits(code, parse, history) {
  if (typeof code !== 'string' || history?.unsafe) return code
  const hasTimer = code.includes('setTimeout')
  if (!history && !hasTimer) return code
  if (code.length > 200000) {
    if (history) history.unsafe = true
    return code
  }
  try {
    const tree = parse(code,{ecmaVersion:'latest',sourceType:'script',allowAwaitOutsideFunction:true})
    const edits = []
    const helpers=new Map()
    const name = n => n?.type === 'Identifier' ? n.name : ''
    const literal = n => n?.type === 'Literal' ? n.value : undefined
    const expr = s => s?.type==='ExpressionStatement' ? s.expression :
      s?.type==='VariableDeclaration' && s.declarations.length===1 ? s.declarations[0].init : undefined
    // 声明、解构及参数中的同名绑定均可能遮蔽可信入口或定时器。
    // 对所有作用域保守回退，避免未执行的表达式或自定义计时被改写。
    const bindings=new Map(),protectedNames=new Set(['cua','Promise','setTimeout','inspect'])
    let unsafe=false
    function bindingNames(pattern) {
      if(!pattern)return []
      switch(pattern.type){
        case 'Identifier':return [name(pattern)]
        case 'AssignmentPattern':return bindingNames(pattern.left)
        case 'RestElement':return bindingNames(pattern.argument)
        case 'ArrayPattern':return pattern.elements.flatMap(bindingNames)
        case 'ObjectPattern':return pattern.properties.flatMap(p=>bindingNames(p.type==='RestElement'?p:p.value))
        default:return []
      }
    }
    function walk(node, parent, nested = false) {
      if(!node||typeof node.type!=='string')return
      let declared=[]
      if(node.type==='VariableDeclarator'||node.type==='ClassDeclaration'||node.type==='ClassExpression')declared=bindingNames(node.id)
      const fn=['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type)
      if(fn)
        declared=[...bindingNames(node.id),...node.params.flatMap(bindingNames)]
      if(node.type==='CatchClause')declared=bindingNames(node.param)
      for(const id of declared){
        if(protectedNames.has(id)){
          unsafe=true
          // 只有程序级声明和提升至程序作用域的 var（变量）会被宿主复制到下次提交。
          const carried = node.type==='VariableDeclarator' ? !nested && (parent.kind==='var' || tree.body.includes(parent))
            : parent===tree && name(node.id)===id
          if(history && carried)history.unsafe=true
        }
        bindings.set(id,(bindings.get(id)??0)+1)
      }
      if(node.type==='AssignmentExpression'||node.type==='UpdateExpression'||node.type==='UnaryExpression'&&node.operator==='delete'||
        node.type==='ForInStatement'||node.type==='ForOfStatement'){
        const target=node.left??node.argument
        if(bindingNames(target).some(id=>protectedNames.has(id))||target.type==='MemberExpression'&&
          (protectedNames.has(name(target.object))||['globalThis','global','this'].includes(name(target.object))&&
            protectedNames.has(target.computed?literal(target.property):name(target.property))||target.object.type==='ThisExpression')){
          unsafe=true
          if(history)history.unsafe=true
        }
      }
      const scoped = nested || fn || node.type==='ClassBody'
      for(const child of Object.values(node)){
        if(Array.isArray(child))for(const item of child)walk(item,node,scoped)
        else walk(child,node,scoped)
      }
    }
    walk(tree)
    // 常驻求值器保留先前的词法绑定。不能只检查当前提交，否则会绕过自定义计时。
    if(unsafe || !hasTimer)return code
    // 只采用没有展开、访问器、重复或动态键的对象字面量。
    function properties(node) {
      if(node?.type!=='ObjectExpression')return
      const values=new Map()
      for(const prop of node.properties){
        if(prop.type!=='Property'||prop.computed||prop.kind!=='init'||prop.method)return
        const key=name(prop.key)||literal(prop.key)
        if(typeof key!=='string'||values.has(key))return
        values.set(key,prop.value)
      }
      return values
    }
    function findControl(args) {
      const batch=args[0]
      if(batch?.type!=='ArrayExpression'||!batch.elements.length)return
      const first=properties(batch.elements[0])
      if(first?.size!==3||literal(first.get('method'))!=='findControl')return
      const obj=name(first.get('target')),params=properties(first.get('params'))
      if(!obj||!params||![2,3].includes(params.size)||params.size===3&&!params.has('timeoutMs'))return
      const role=literal(params.get('role')),controlName=literal(params.get('name'))
      if(typeof role!=='string'||!/^[A-Za-z]{1,80}$/u.test(role)||typeof controlName!=='string'||
        !controlName.length||controlName.length>256||controlName.includes('\0'))return
      return {obj,method:'findControl',selector:{role,name:controlName},single:batch.elements.length===1}
    }
    function action(s) {
      let e=expr(s)
      if(e?.type==='AssignmentExpression' && name(e.left) && e.operator==='=') e=e.right
      if(e?.type==='CallExpression' && name(e.callee)==='inspect' && e.arguments.length===1) e=e.arguments[0]
      if(e?.type==='CallExpression'&&name(e.callee.property)==='push'&&!e.callee.computed&&name(e.callee.object)&&
        e.arguments.length===1&&e.arguments[0].type==='ArrayExpression'&&e.arguments[0].elements.length===2&&
        e.arguments[0].elements[0]?.type==='Literal')e=e.arguments[0].elements[1]
      const c=e?.type==='AwaitExpression'?e.argument:null
      if(c?.type!=='CallExpression'||c.optional||c.callee.computed||c.callee.optional)return
      const obj=c.callee.object
      if(name(obj?.object)==='cua'&&name(obj.property)==='project'&&!obj.computed){
        if(name(c.callee.property)==='batch')return findControl(c.arguments)
        return {obj:name(c.arguments[0]),method:name(c.callee.property),args:c.arguments.slice(1)}
      }
      if(name(obj))return {obj:name(obj),method:name(c.callee.property),args:c.arguments}
    }
    // 只接纳单一 resolve（完成回调）和整数字面量。异步竞速、带副作用回调均不改。
    function delayCall(p) {
      if(!p)return
      const f=p.arguments?.[0],c=f?.body
      if(p.type!=='NewExpression'||name(p.callee)!=='Promise'||p.arguments.length!==1||
        f?.type!=='ArrowFunctionExpression'||f.async||f.params.length!==1||!name(f.params[0])||
        c?.type!=='CallExpression'||c.optional||name(c.callee)!=='setTimeout'||c.arguments.length!==2||
        name(c.arguments[0])!==name(f.params[0]))return
      return c
    }
    for(const s of tree.body){
      if(s.type!=='VariableDeclaration'||s.kind!=='const'||s.declarations.length!==1)continue
      const {id,init}=s.declarations[0]
      if(!['sleep','delay','wait'].includes(name(id))||bindings.get(name(id))!==1||init?.type!=='ArrowFunctionExpression'||init.async||init.params.length!==1)continue
      const call=delayCall(init.body)
      if(call&&name(init.params[0])&&name(init.params[0])===name(call.arguments[1])&&
        name(call.arguments[0])!==name(init.params[0]))helpers.set(name(id),s.end)
    }
    function timer(s) {
      if(s?.type!=='ExpressionStatement'||s.expression.type!=='AwaitExpression')return
      const p=s.expression.argument,call=delayCall(p)
      const helper=p.type==='CallExpression'&&!p.optional&&helpers.has(name(p.callee))&&
        p.start>=helpers.get(name(p.callee))&&p.arguments.length===1
      const ms=literal(helper?p.arguments[0]:call?.arguments[1])
      if(Number.isInteger(ms)&&ms>=150&&ms<=30000)return {node:helper?p:call,helper,ms}
    }
    // 只读取原循环内的正向字面量标题判断；不解释任意正则，不改变次数或失败轮次。
    function titleOf(query, branch) {
      const assignment=expr(query)
      const id=name(assignment?.left)||name(query?.declarations?.[0]?.id)
      const test=branch?.test, matcher=test?.arguments?.[0], body=matcher?.body
      if(!id||branch?.type!=='IfStatement'||branch.alternate||branch.consequent.type!=='BreakStatement'||
        branch.consequent.label||test.type!=='CallExpression'||name(test.callee.object)!==id||
        name(test.callee.property)!=='some'||test.callee.computed||test.arguments.length!==1||
        matcher?.type!=='ArrowFunctionExpression'||matcher.async||matcher.params.length!==1||
        !name(matcher.params[0]))return
      function terms(node){
        if(node?.type==='LogicalExpression'&&node.operator==='&&'){
          const left=terms(node.left),right=terms(node.right)
          // 只取两侧都明确包含的充分条件。
          return left&&right?left.filter(value=>right.includes(value)):[]
        }
        if(node?.type!=='CallExpression'||node.arguments.length!==1||node.callee.computed)return
        const match=name(node.callee.property)
        const field=match==='test'?node.arguments[0]:node.callee.object
        if(name(field?.object)!==name(matcher.params[0])||field.computed||name(field.property)!=='title')return
        const re=node.callee.object?.regex
        if(match==='includes')return [literal(node.arguments[0])]
        if(match!=='test'||!re||!['','i','u','iu','ui'].includes(re.flags))return
        // 大小写不敏感的判断仍取精确子串作为充分条件，设备不执行正则。
        const parts=re.pattern.split('|')
        if(parts.some(text=>/[\\^$.*+?()[\]{}]/u.test(text.replace(/\\[.()]/gu,''))))return
        return parts.map(text=>text.replace(/\\([.()])/gu,'$1'))
      }
      const values=terms(body)
      if(values?.length&&values.length<=8&&values.every(v=>typeof v==='string'&&v.length>0&&v.length<=128&&!/[\r\n\0]/u.test(v)))
        return values.length===1?values[0]:values
    }
    const effect=new Set(['pressKey','typeText','paste','setValue','selectText','invoke','performAction','click',
      'mouseMove','scroll','drag','manageWindow','show','launch','activate'])
    function refresh(a) {
      if(a?.method!=='pressKey'||a.args.length>2)return false
      const key=literal(a.args[0]),modifiers=a.args[1]
      if(typeof key!=='string')return false
      if(key.toLowerCase()==='f5')return !modifiers||modifiers.type==='ArrayExpression'&&modifiers.elements.length===0
      return key.toLowerCase()==='r'&&modifiers?.type==='ArrayExpression'&&modifiers.elements.length===1&&
        literal(modifiers.elements[0])==='ctrl'
    }
    const input=a=>a?.method==='typeText'||a?.method==='paste'
    function add({node:c,helper,ms}, target, kind, title='',selector) {
      if(!target||['this','cua','globalThis','undefined'].includes(target))return
      // 延迟解析引用，避免提前触发暂时性死区错误。仅替换单行调用，保持行号。
      if(/[\n\r]/u.test(code.slice(c.start,c.end)))return
      const cb=helper?'resolveWait':name(c.arguments[0])
      if(cb===target||cb==='cua'||cb==='setTimeout')return
      const buffer='cua.project._buffer('+cb+','+ms+',()=>'+target+','+JSON.stringify(kind)+','+JSON.stringify(title)+
        (selector?','+JSON.stringify(selector):'')+')'
      edits.push([c.start,c.end,helper?'new Promise(resolveWait=>'+buffer+')':buffer])
    }
    function scan(list) {
      for(let i=0;i<list.length;i++){
        const s=list[i]
        if(s.type==='TryStatement'){scan(s.block.body);continue}
        if(s.type==='BlockStatement'){scan(s.body);continue}
        if(s.type==='IfStatement'){
          if(s.consequent.type==='BlockStatement')scan(s.consequent.body)
          if(s.alternate?.type==='BlockStatement')scan(s.alternate.body)
          continue
        }
        if(s.type==='ForStatement'&&s.body.type==='BlockStatement'&&[3,4].includes(s.body.body.length)){
          const [delay,raw,...tail]=s.body.body,c=timer(delay),branch=tail.pop()
          const query=raw.type==='TryStatement'&&raw.block.body.length===1&&!raw.finalizer?raw.block.body[0]:raw
          const n=action(query)
          if(!c||n?.method!=='getWindows')continue
          if(tail.length){
            const log=expr(tail[0])
            if(name(log?.callee)!=='inspect'||!log.arguments.every(arg=>name(arg)||arg.type==='Literal'||
              /^[\w$]+\.map\(\w+\s*=>\s*(?:\w+\.title|\{?[\s\w.,:]+\}?|\(\{[\s\w.,:]+\}\))\)$/u.test(code.slice(arg.start,arg.end))))continue
          }
          const title=titleOf(query,branch)
          if(title)add(c,n.obj,'title',title)
          else {
            const test=branch?.test,id=name(expr(query)?.left)||name(query?.declarations?.[0]?.id)
            if(id&&test?.operator==='&&'&&name(test.left)===id&&name(test.right.object)===id&&
              !test.right.computed&&name(test.right.property)==='length'&&branch.consequent?.type==='BreakStatement'&&!branch.alternate)
              add(c,n.obj,'window')
          }
          continue
        }
        const c=timer(s)
        if(!c)continue
        let j=i-1
        const report=expr(list[j])
        if(report?.type==='CallExpression'&&name(report.callee)==='inspect'&&
          report.arguments.every(a=>name(a)||a.type==='Literal'))j--
        const prev=action(list[j]),next=action(list[i+1])
        if(!next?.obj)continue
        // 跨程序只接受开头明确的窗口判断，后续还需核对最近动作、对象和窗口。
        if(i===0&&list===tree.body&&next.method==='getWindows'){
          const title=titleOf(list[1],list[2])
          if(title)add(c,next.obj,'title',title)
        }
        if(!prev?.obj)continue
        const same=prev.obj===next.obj
        if(same&&refresh(prev)&&next.method==='findControl'&&next.selector){
          add(c,next.obj,'control','',next.selector)
          continue
        }
        if(same&&prev.method==='findControl'&&prev.single&&prev.selector?.role==='Edit'&&input(next)){
          add(c,next.obj,'edit')
          continue
        }
        // 读树本身只提供快照。仅刷新、读树、输入这组明确的相邻动作可等待新输入焦点。
        if(same&&refresh(prev)&&next.method==='getAccessibilityTree'&&timer(list[i+2])){
          const after=action(list[i+3])
          if(input(after)&&after.obj===next.obj)add(c,next.obj,'freshEdit')
          continue
        }
        if(same&&prev.method==='getAccessibilityTree'&&input(next)&&timer(list[j-1])){
          const before=action(list[j-2])
          if(refresh(before)&&before.obj===prev.obj)add(c,next.obj,'edit')
          continue
        }
        if(!effect.has(prev.method))continue
        if(same&&input(next)&&['click','pressKey','invoke','performAction','selectText'].includes(prev.method))
          add(c,next.obj,'edit')
        else if(same&&['typeText','paste','setValue'].includes(prev.method)&&next.method==='pressKey'&&
          ['enter','tab'].includes(String(literal(next.args[0])).toLowerCase())&&next.args.length===1)
          add(c,next.obj,'submit')
        else if(next.method==='getWindows'){
          const title=titleOf(list[i+1],list[i+2])
          if(title)add(c,next.obj,'title',title)
          else if(['launch','show','activate','manageWindow'].includes(prev.method))add(c,next.obj,'window')
        }else if(same&&next.method==='getAccessibilityTree'&&['manageWindow','show','setValue','typeText','paste'].includes(prev.method))
          add(c,next.obj,'read')
        else if(same&&prev.method==='setValue'&&next.method==='readText'&&typeof literal(prev.args[0])==='string'&&
          literal(prev.args[0]).length>0&&literal(prev.args[0])===literal(next.args[0]))add(c,next.obj,'read')
      }
    }
    // 有自定义计时器、跨调用竞速或持续按键的程序保留原计时。
    if(/\b(?:sendKeyEvent|toggleMouse|setInterval|clearTimeout|holdMs|eval|with)\b|Promise\s*\.\s*(?:race|all|any)/u.test(code))return code
    scan(tree.body)
    for(const [start,end,value] of edits.reverse())code=code.slice(0,start)+value+code.slice(end)
    return code
  }catch(error){
    // 语法错误不会被锁定宿主执行，也不应让后续普通缓冲永久失去优化。
    if(history && !(error instanceof SyntaxError))history.unsafe=true
    return code
  }
}
