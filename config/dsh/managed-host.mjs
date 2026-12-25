// 仅由受管宿主入口预加载，不把加载钩子注入包管理器或安装检查。
import { installCompatibility } from './compatibility-loader.mjs'
installCompatibility()
