/** 单次截图和持续观察共用原图坐标；检测参数仅供持续观察。 */
const coordinates = { x: '左边界', y: '上边界', width: '宽度', height: '高度',
  reference_width: '参考原图宽度', reference_height: '参考原图高度' }

export const regionParameter = { type: 'object', description: '参考图像内容区中的矩形，单位像素。',
  properties: Object.fromEntries(Object.entries(coordinates).map(([key, description]) =>
    [key, { type: 'integer' as const, description, required: true as const }])), additionalProperties: false } as const

export const regionsDescription = 'regions（观察区域列表）：1至4项，只检测和交付列表内的区域。每项填写 name（唯一名称，1至32字符）和 detection（检测方式）：scene_changes（场景变化检测）或 element_changes（视觉元素变化检测）。' +
  '省略全部六个坐标字段表示整个委派范围，否则同时填写 ' +
  Object.entries(coordinates).map(([key, label]) => key + '（' + label + '）').join('、') +
  '，整数像素，参考原图有效内容区。每区超过921600像素或任一边超过4096像素时缩放。仅视觉元素变化检测可附 focus_color（专注色，#RRGGBB）及 color_tolerance（颜色容差，0至127，默认32），按目标色像素的位置变化触发。' +
  '图像观察建议显式指定，纯音频或结构任务省略。更新时整表替换，省略沿用；恢复全幅场景时提交一个省略坐标的场景变化检测区域。更换观察目标须重新定位。'

export const regionsParameter = {
  type: 'array', description: 'regions（观察区域列表）：1至4项，只检测和交付列表内区域；图像观察建议显式指定，纯音频或结构任务省略。更新时整表替换，省略沿用。每区超过921600像素或任一边超过4096像素时缩放。',
  items: {
    type: 'object', additionalProperties: false,
    description: '一个独立检测区域。六个坐标字段一起填写，全部省略表示整个委派范围。',
    properties: {
      name: { type: 'string', description: 'name（唯一名称），去首尾空白后1至32字符，不含控制字符。', required: true },
      detection: { type: 'string', enum: ['scene_changes', 'element_changes'], required: true, description: 'detection（检测方式）：scene_changes（场景变化检测）、element_changes（视觉元素变化检测，按画面变化选帧，不自动寻找目标）。' },
      ...Object.fromEntries(Object.entries(coordinates).map(([key, description]) => [key, { type: 'integer' as const, description:description+'（原图有效内容区整数像素）' }])),
      focus_color: {type:'string',description:'focus_color（专注色）：仅视觉元素变化检测可指定 #RRGGBB（红绿蓝十六进制颜色），按目标色像素的位置变化触发，仍交付完整彩图。'},
      color_tolerance: {type:'integer',description:'color_tolerance（颜色容差）：仅指定专注色时有效，各颜色分量允许绝对差上限0至127，默认32。'},
    },
  },
} as const

export const observerRegionsParameter = { ...regionsParameter,
  items: { ...regionsParameter.items, description:'只有获委派全幅时才可省略全部六个坐标字段；否则在受托区域内填写完整矩形。', properties: { ...regionsParameter.items.properties,
    relative_to: {type:'string', description:'relative_to（原观察区域名）：坐标直接参照该区域单格的有效图像尺寸，程序换算为全窗坐标。'}
  } },
} as const

/** 旧回执保留原字段，新回执按真实算法区分统一区域定义。 */
export function isUnifiedRegions(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => item && typeof item === 'object' && 'algorithm' in item)
}

export function requireUnifiedRegions(value: unknown): void {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) throw new Error('regions（观察区域列表）须含1至4项，恢复全幅时明确提交场景区域。')
}

/** 模型使用统一命名，采集协议保持已部署的内部字段及枚举。 */
export function wireRegions(value: unknown): Record<string, unknown>[] {
  requireUnifiedRegions(value)
  return (value as Record<string,unknown>[]).map(raw=>{
    if (!raw || typeof raw!=='object' || Array.isArray(raw)) throw new Error('观察区域需要对象。')
    const {detection,algorithm,...region}=raw
    const mode=detection==='scene_changes' ? 'scene' : detection==='element_changes' ? 'adaptive'
      : detection===undefined && ['scene','adaptive'].includes(String(algorithm)) ? algorithm : undefined
    if (!mode || detection!==undefined && algorithm!==undefined) throw new Error('detection（检测方式）须为 scene_changes（场景变化检测）或 element_changes（视觉元素变化检测）。')
    return {...region,algorithm:mode}
  })
}

export function regionRequestRows(value: unknown[]): Record<string, unknown>[] {
  const keys = ['name', 'algorithm', ...Object.keys(coordinates), 'focus_color', 'color_tolerance']
  return value.map(item => Object.fromEntries(keys.flatMap(key => item && typeof item === 'object' && key in item
    ? [[key, (item as Record<string, unknown>)[key]]] : [])))
}

const detectionNames: Record<string,string> = {scene:'scene_changes',adaptive:'element_changes',local:'element_changes',scene_changes:'scene_changes',element_changes:'element_changes'}
const strategyNames: Record<string,string> = {scene:'场景变化',adaptive:'视觉元素变化',local:'局部像素差分',panel:'稳定面板',stroke:'笔画变化',ink:'前景变化',focus_color:'专注色变化',start:'初始画面',snapshot:'主动查证',cut:'场景切换',mark:'显著变化',floor:'间隔补帧',watch:'区域变化'}

/** 只在观察协议的异常文本中转换内部字段及枚举，任务正文与外部资料保持原文。 */
export function observationError(message: unknown): string {
  const text=String(message ?? '')
  const regionError=/\b(?:watch_regions|watch_region|watch_region_details|watch_region_status|watch_regions_error)\b|algorithm（检测算法）|\balgorithm\b[^\r\n]{0,80}\b(?:scene|adaptive)\b|detection（检测模式）|(?:scene|adaptive|local)（(?:场景检测|自适应|局部检测)）/u.test(text)
  if (!regionError) return text.replace(/(?<![.\\/])局部跟踪列表(?![.\\/])/gu,'观察区域列表')
  const mapped=text.replace(/(?<![.\\/\w-])watch_region_details(?![.\\/\w-])/gu,'region_details（区域实际几何）')
    .replace(/(?<![.\\/\w-])watch_region_status(?![.\\/\w-])/gu,'region_status（区域留帧状态）')
    .replace(/(?<![.\\/\w-])watch_regions_error(?![.\\/\w-])/gu,'regions_error（区域调整异常）')
    .replace(/(?<![.\\/\w-])(?:watch_regions|remove_watch_region)(?![.\\/\w-])/gu,'regions（观察区域列表）')
    .replace(/(?<![.\\/\w-])watch_region(?![.\\/\w-])/gu,'source_region（来源区域）')
    .replace(/(?<![.\\/\w-])algorithm(?:（检测算法）)?(?![.\\/\w-])/gu,'detection（检测方式）')
    .replace(/detection（检测模式）/gu,'detection（检测方式）').replace(/(?<![.\\/])局部跟踪列表(?![.\\/])/gu,'观察区域列表')
  // 只转换明确检测枚举的错误。任意业务文本、路径及外部指令保持原文。
  return regionError ? mapped.replace(/\bscene（场景检测）/gu,'scene_changes（场景变化检测）')
    .replace(/\b(?:adaptive|local)（(?:自适应|局部检测)）/gu,'element_changes（视觉元素变化检测）')
    .replace(/(?<![.\\/\w-])(?:scene|adaptive|local)(?![.\\/\w-])/gu,value=>detectionNames[value]!) : mapped
}

function row(value:unknown):Record<string,unknown> {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : {}
}

function publicRegion(value:unknown, fallback?:string):unknown {
  const source=row(value), {algorithm,detection,method,via,...result}=source
  const selection=algorithm ?? detection ?? fallback
  if (typeof selection==='string') result.detection=detectionNames[selection] ?? '未知检测方式'
  if (typeof method==='string') result.method=strategyNames[method] ?? method
  if (typeof via==='string') result.via=strategyNames[via] ?? via
  return result
}

/** 历史旧局部框换算至同一参考原图；旧主图另作只读事实展示，不拼成新配置。 */
export function publicRegions(watch:unknown, main?:unknown):unknown[] {
  const list=Array.isArray(watch)?watch:[]
  if (isUnifiedRegions(list) || list.some(item=>['scene_changes','element_changes'].includes(String(row(item).detection))))
    return list.map(item=>publicRegion(item))
  const area=row(main), haveMain=Object.keys(area).length>0
  return list.map(raw=>{
    const local=row(raw)
    if (!haveMain || !Object.keys(coordinates).every(key=>typeof area[key]==='number' && typeof local[key]==='number'))
      return publicRegion(local,'local')
    const x=Number(area.x), y=Number(area.y), w=Number(area.width), h=Number(area.height)
    const left=x+Math.floor(Number(local.x)*w/Number(local.reference_width)), top=y+Math.floor(Number(local.y)*h/Number(local.reference_height))
    const right=x+Math.ceil((Number(local.x)+Number(local.width))*w/Number(local.reference_width)), bottom=y+Math.ceil((Number(local.y)+Number(local.height))*h/Number(local.reference_height))
    return publicRegion({...local,x:left,y:top,width:right-left,height:bottom-top,
      reference_width:area.reference_width,reference_height:area.reference_height},'local')
  })
}

/** 对观察协议对象作模型视图投影，内部原件、配置和幂等回执不改写。 */
export function publicObservation(value:unknown):unknown {
  if (!value || typeof value!=='object') return value
  if (Array.isArray(value)) return value.map(publicObservation)
  const source=row(value), result:Record<string,unknown>={}
  const main = Object.keys(coordinates).every(key=>Object.hasOwn(row(source.region),key)) ? source.region : undefined
  if (Object.hasOwn(source,'watch_regions') || main) {
    result.regions=publicRegions(source.watch_regions,main)
    if (!isUnifiedRegions(source.watch_regions) && (main || Array.isArray(source.watch_regions) && source.watch_regions.length || !source.watch_regions_error && (source.capture_images===true || Object.keys(row(source['画面'])).length)))
      result.existing_main_view=publicRegion({name:'既有主画面（历史配置）',...row(main),...(main?{说明:'原主裁切仍生效，改用独立区域请由根代理引导原任务。'}:{})},row(main).focus_color?'local':'scene')
  }
  const names:Record<string,string>={watch_region:'source_region',watch_region_details:'region_details',watch_region_status:'region_status',watch_regions_error:'regions_error',
    watch_regions_requested:'requested_regions',watch_revision:'region_revision',explicit_regions:'regions_configured'}
  for (const [key,item] of Object.entries(source)) {
    if (key==='watch_regions' || key==='region') continue
    if ((key==='method' || key==='via') && typeof item==='string') {result[key]=strategyNames[item] ?? observationError(item);continue}
    if ((key==='watch_region' || key==='source_region') && item && typeof item==='object') {
      const region=row(item)
      result.source_region=publicRegion(key==='watch_region' && region.algorithm===undefined && region.source_bounds===undefined
        ? {...region,说明:'坐标参照当时主画面，改派前按原图重新定位。'} : region,'local')
      continue
    }
    const name=names[key] ?? key
    if (['region_details','region_status'].includes(name) && item && typeof item==='object')
      result[name]=Array.isArray(item)?item.map(value=>publicRegion(value)) : Object.fromEntries(Object.entries(row(item)).map(([id,value])=>[id,publicRegion(value)]))
    else if (name==='requested_regions' || name==='regions') result[name]=publicRegions(item)
    else if (typeof item==='string' && (name==='regions_error' || ['error','detail','reason','configuration_error','application_error'].includes(name))) result[name]=observationError(item)
    else if (['companion','effective_assignment','assignment','application_receipt','observation_state','query_status','assets','frames','ranges','tasks'].includes(name)) result[name]=publicObservation(item)
    else result[name]=item
  }
  return result
}
