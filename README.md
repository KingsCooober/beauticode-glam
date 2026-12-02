# beauticode-glam

DeepSeek Harness 壁纸插件增强版 —— 基于 [beautiCode](https://github.com/starsstreaming/beautiCode)（MIT）的个人补丁分支，**可作为独立插件通过插件市场（自定义目录源）安装**，且不会被市场更新覆盖。

## 功能

| 功能 | 说明 |
|---|---|
| 后台静音修复 | 前台播放模式下后台强制静音（含预热视频），回前台恢复音量，400ms 巡检兜底 |
| 透明度统一 | 插件页/详情页/会话流卡片/代码面板/弹窗/毛玻璃，全部挂统一浓度旋钮 |
| 会话字体颜色 | 只作用于消息正文，6 预设色 + 取色器 |
| 隐藏会话滚动条 | 滚动不受影响 |
| 删除视频轮播 | 恢复 `video.loop` 单视频循环 |
| 自带内置壁纸 | 安装后自动预置为「已保存主题」，重启即可在「背景 → 主题」选用，无需手动导入 |

## 安装方式

### 方式一：插件市场 + 自定义目录源（推荐）

1. 克隆本仓库（或 fork 后部署到你自己的 GitHub），**catalog.json 必须能通过 HTTPS 访问到**（公开仓库即可；也可以放到任何静态托管）；
2. DeepSeek Harness → 插件 → 插件市场 → 设置（源列表）→ 添加自定义源，填入 catalog.json 的 raw 地址：
   ```
   https://raw.githubusercontent.com/KingsCooober/beauticode-glam/main/catalog.json
   ```
3. 市场列表出现 **beauticode-glam** → 安装 → 重启 DeepSeek Harness。

> 1.0.1 起仓库根有 `package.json`（`main`/`dsh.bundle.patch` 指向 `beauticode-glam/` 子目录），pnpm 才能从 git 源识别包名；1.0.0 及更早只有子目录里那份，市场安装会报 `ERR_PNPM_INVALID_DEPENDENCY_NAME`。
>
> 注意：git 源安装会把**整个仓库**（历史里含大图）拉进 `node_modules`，首次安装偏慢；只想装插件本体可以用方式二。

### 方式二：本地 file: 安装（不进市场，冻结最强）

```bash
git clone https://github.com/KingsCooober/beauticode-glam.git
cd beauticode-glam
bash install-beauticode.sh
```

（脚本见 `install-beauticode.sh`，逻辑：解包到 profile `local/` + `file:` 依赖 + pnpm 安装。）

## 与上游关系

- 上游：[starsstreaming/beautiCode](https://github.com/starsstreaming/beautiCode)（MIT License）
- 本项目是独立的重命名分支（`beauticode-glam`），与官方 `beauticode-dsh` 可共存、互不覆盖；市场对 git/file 源插件没有更新能力，升级 = 拉取新版重跑安装。


## 内置壁纸包（wallpapers/）

`wallpapers/` 收录一张内置壁纸（约 5.9MB），并带 `index.json` 清单（`name` / `file` / `themeId`）。

**1.0.1 起自动预置**：插件启动时扫描壁纸目录，按官方主题结构写入 beautiCode 数据目录的 `saved/`，重启 DeepSeek Harness 后即可在「设置 → 背景 → 主题」里直接选择。

- 清单里的 `themeId` 会被沿用，所以同一台机器重复安装/重启不会造出重复主题；
- 已存在的主题一律跳过，不会覆盖你自己保存或改名的版本；
- 想用自己的图：把图片放进插件目录的 `wallpapers/`，或设置环境变量 `BEAUTICODE_WALLPAPERS` 指向任意目录。

数据目录位置：

| 平台 | 路径 |
|---|---|
| Windows | `%LOCALAPPDATA%\beautiCode\saved` |
| macOS | `~/Library/Application Support/beautiCode/saved` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/beautiCode/saved` |

5 个视频壁纸因体积（共 5.7GB）不在仓库内。

## 故障排查

**启动时提示「应用无法启动或已意外停止」，日志里是 `desktop web: failed to load /__beauticode/xxx.js`**

说明 `browser-injection.mjs` 的 `SCRIPT_PATHS` 里列了一个没注册路由的脚本。注入列表和 `index.mjs` 注册的路由必须一一对应 —— 删功能时要同时删注入项。1.0.1 已修掉 `gallery.js` 这一例。


## License

MIT（继承上游）
