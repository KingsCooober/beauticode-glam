# beauticode-glam（插件包）

DeepSeek Harness 背景/壁纸插件 —— `beauticode-dsh`（上游 beautiCode，MIT）的个人增强分支。仓库根目录的 [README](../README.md) 有安装方式与完整说明，这里只记录**这个包本身**的结构与改动。

## 与上游 1.0.30 的差异

| 改动 | 说明 |
|---|---|
| 后台静音修复 | 前台播放模式下后台强制静音（含预热视频），回前台恢复音量，400ms 巡检兜底 |
| 透明度统一 | 插件页/详情页/会话流卡片/代码面板/弹窗/毛玻璃统一浓度 |
| 会话字体颜色 | 只作用于消息正文，6 预设 + 取色器 |
| 隐藏会话滚动条 | 滚动行为不变 |
| 删除视频轮播 | 恢复 `video.loop` 单视频循环 |
| 移除皮肤中心图库 | 删除 `gallery.js` / `gallery-host.mjs` / `skin-center.json` 与相关路由 |
| 自带壁纸预置 | 新增 `wallpapers.mjs`，启动时把 `wallpapers/` 写成「已保存主题」 |
| 0.3.0 路由鉴权适配 | `index.mjs` 中全部 22 个 `ctx.webServer.register` 补 `auth: "anonymous"`（0.3.0 起默认 `required`，否则 `/__beauticode/*` 全部 401；安全仍由插件自身的同源/桌面密钥/token 校验负责） |

## 关键文件

| 文件 | 作用 |
|---|---|
| `index.mjs` | 插件入口，注册 `/__beauticode/*` 路由与 web 注入 |
| `browser-injection.mjs` | 注入到页面的脚本列表，**每项必须与 index.mjs 注册的路由一致** |
| `ui-host.mjs` | 「背景」设置页的后端接口 |
| `agent.mjs` | 对话工具（`beauticode_*`）与主题存储适配 |
| `wallpapers.mjs` | 把 `wallpapers/` 预置成已保存主题（幂等） |
| `vendor/core/` | 上游背景存储、媒体服务、路径解析等核心实现 |
| `themes/internal-beyond/` | 内置预设背景（画窗 / internal / infernal） |

## 约束

- 品牌名保持 `beauticode-glam`，可与官方 `beauticode-dsh` 共存；`cordis.patch.yml` 的挂载 id 固定为 `beauticode-bridge`。
- 壁纸走 `%LOCALAPPDATA%\beautiCode\saved`（Windows）等平台的 beautiCode 数据目录，格式见上游 `vendor/core/background-store.js`：`saved/<id>/theme.json` + `background.json` + 图片。
- 修改注入列表时必须同步检查 `index.mjs` 是否注册了对应路由，否则宿主会因 404 拒绝启动。
