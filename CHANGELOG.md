# 更新日志

## 1.7.1 — 2026-12-15

### 修复

- **DSH 0.3.0 下插件接口全部 401（壁纸不生效 / 「背景」设置页不可用）**
  - 原因：`dsh-host-webserver` 自 0.3.0 起将路由 `auth` 默认值改为 `"required"`，
    而 `index.mjs` 注册的 22 个 `/__beauticode/*` 路由均未声明 `auth`，注入脚本与接口全部被拦
  - `index.mjs`：全部 22 个 `ctx.webServer.register` 补 `auth: "anonymous"`；
    安全模型不变（敏感 `/__beauticode/ui/*` 仍由插件自身的同源校验、桌面密钥与 token 守卫）

## 1.7.0 — 2026-12-08

### 移除

- **内置「画窗」主题下线**：`bundledThemes` 不再注入 `builtin-gallery`，主题列表里不再出现
- **水波氛围层下线**：`browser-injection` 不再注入 `atmosphere.js`，`syncGallery()` 退化为空实现，
  水波 canvas、指针跟随、rAF 循环全部停止
- 壁纸统一由壁纸舞台（`.beauticode-media-slot`）一套渲染，布局 / 水平位置 / 旋转 / 关闭壁纸
  的行为不再有第二套路径

### 说明

- `atmosphere.js` 文件保留但不再加载，仅用于 `/__beauticode/atmosphere.js` 路由兼容
- `presets.mjs` 的 internal / infernal 预设与 `applyPreset` 接口保持不变

## 1.6.0 — 2026-12-08

### 变更

- **画窗壁纸并入壁纸舞台**：不再单独创建 `#beauticode-gallery-bg` 图层，改为把水波
  canvas（`.beauticode-water`）叠在舞台内部
  - 画窗壁纸现在同样支持「壁纸布局」「水平位置」「旋转」，「关闭壁纸」一并生效
  - 此前同一张 4K 图要在舞台和画窗层各加载、各解码一次，现在只留一份
  - 升级时自动清理残留的旧画窗节点；水波随舞台被移除而自行卸载，不再空转 rAF
  - 画窗的半透明配色仍由 `data-bc-gallery` 驱动，视觉风格不变

### 修复

- 画窗壁纸下「关闭壁纸」按钮无效：旧实现只隐藏舞台，而画窗画在独立层里
- 旋转 90/270° 后「水平位置」方向错轴：`object-position` 作用在元素局部坐标系，
  旋转后左右变成上下；现在按旋转角映射到正确的轴
- 「水平位置」按钮在「旋转 + 铺满裁切」组合下补充提示，说明当前无可调余量

## 1.5.1 — 2026-12-07

### 变更

- 壁纸工具栏移到会话头部角槽的**最左侧**：系统按钮仍然靠右，壁纸工具栏排在它们左边
  - 由 `corner.append()` 改为 `corner.prepend()`，并加 `order:-1` 兜底
  - 每秒巡检时若发现被 DSH 重渲染挤到别处，自动纠正回最前，避免位置漂移

## 1.5.0 — 2026-12-07

### 新增

- **会话区顶部壁纸工具栏新增两个按钮**（在暂停、进度之后）：
  - **对齐**：点一次循环 靠左 → 居中 → 靠右，图标随落位变化
  - **旋转**：点一次顺时针 +90°，0 / 90 / 180 / 270 循环，提示里显示当前角度
  - 点击即时生效（本地先行，失败回滚并提示）；两侧都与宿主 modes 同步并持久化
- 旋转 90°/270° 时把媒体按视口宽高互换并居中，避免四角露空；180° 直接翻面
- 旋转与「壁纸布局」「水平位置」叠加生效

### 变更

- 「水平位置」不再出现在设置页（按需求改到工具栏）；`align` / `rotate` 仍由
  `display-modes.json` 持久化，重启后保持

## 1.4.3 — 2026-12-07

### 修复

- **标题栏「选择背景视频」点击后报「请求失败（403）」**
  - 原因：桌面版页面协议是 `dsh-app://app`，其 POST 携带 `Origin: dsh-app://app`，
    而 `isSameOrigin()` 先看 Origin 并直接与 `http://<host>` 比较，必然不相等，
    于是注入页自己发起的 `/__beauticode/ui/*` 请求被拒（空响应 → 前端只看到
    「请求失败（403）」）
  - `browser-injection.mjs`：桌面密钥校验提前到 Origin 判定之前；密钥长度不符时
    不再抛错，按不通过处理
  - `client.js`：`uiPost` 带上 `X-Beauticode-Desktop-Key` 并改用 `mode:"same-origin"`，
    与既有 ack / 事件流的请求方式保持一致
  - 顺带修好渲染回执（`/__beauticode/ack`）在桌面页面同样被 403 的问题

## 1.4.2 — 2026-12-07

### 移除

- **设置页的「本地视频目录」整体下线**（1.3.0 引入）：两行 UI、目录选择、扫描、
  下拉应用，以及后端 `FolderBrowserDialog` 选择器与 `/ui/video-dir/*` 三个接口一并删除
- 换视频只剩标题栏 🎞 按钮一条路：点一下弹系统文件选择器，选中即播放
  （仍为零拷贝、不写主题库）

## 1.4.1 — 2026-12-07

### 变更

- **标题栏「选择背景视频」简化为一步**：点按钮直接弹系统文件选择器，选中视频即开始播放
  - 去掉目录列表浮层（设置页的「本地视频目录」保留，仍在设置里用）
  - 仍走 `source:"local"` + `persistTheme:false`：零拷贝、不复制、不写主题库
  - 选择器打开期间按钮置灰防重复点击；失败在右下角提示

## 1.4.0 — 2026-12-07

### 新增

- **标题栏快捷换视频**：会话头部那块「暂停 / 进度 / 开关」工具栏里加了一个视频图标按钮，
  点开即弹出「背景视频」浮层
  - 列出已记住目录里的 `.mp4` / `.mov`，点一项立刻切换（当前播放项高亮）
  - 「选择文件…」调系统文件选择器，选完直接应用
  - 「选目录…」随时换目录，换完立即刷新列表；没有目录时给出引导文案
  - 浮层 fixed 定位贴按钮下方，点击外部 / Esc 关闭
- 新增接口 `/ui/apply-picked`：把原生选择器刚选中的视频直接应用
  （`source:"local"` + `persistTheme:false`，零拷贝、不写主题库；失败不消耗选择令牌，可原地重试）
- 图片壁纸状态下该按钮同样可用，可以直接从静态图切到视频

## 1.3.0 — 2026-12-07

### 新增

- **本地视频目录**：设置页「界面」新增入口，选一个本地目录后直接列出其中的
  `.mp4` / `.mov`，点「播放」即可设为视频壁纸
  - 原生 `FolderBrowserDialog` 选目录（Windows），目录记住在面板里，下次打开自动重扫
  - 应用走 `source: "local"` + `persistTheme: false`：**零拷贝直读原文件**，
    不复制进插件目录，也不往主题库里塞一份
  - 目录里没有可播文件、路径失效、单文件超 2GB 都有对应提示
- 新增三个同源接口：`/ui/video-dir`（选目录 + 扫描）、`/ui/video-dir/list`
  （仅重扫已记住的目录）、`/ui/video-dir/apply`（设为背景）

## 1.2.0 — 2026-12-07

### 新增

- **壁纸水平位置**：设置页「界面」新增「水平位置」三选一（靠左 / 居中 / 靠右）
  - 竖屏视频、竖图在 `contain`（完整显示）、`center`（居中原始）下会左右留边，
    现在可以把画面贴左或贴右摆放（`object-position`）
  - `cover`（铺满裁切）下同样生效，用于调整取景重心（例如人物偏左的素材）
  - 默认居中；与「壁纸布局」一样持久化到 `display-modes.json`
- 全链路贯通：console → `/ui/mode` → `agent.setAlign` → `bridge.setAlign` →
  `session.setAlign` → `/__beauticode/mode` → modes 持久化 → SSE 广播 →
  `client.applyModes` → `html[data-bc-fit-align]`

## 1.1.1 — 2026-12-07

### 修复

- **视频壁纸在「平铺重复」下整块空白**：平铺依赖舞台的 `background-repeat`，
  只能用静态位图；视频 slot 里只有 `<video>`，此前仍会打上 `data-bc-fit-tile`
  把 video 隐藏，导致画面消失（且视频仍在后台播放空耗资源）。现在平铺只对
  图片壁纸生效，视频自动退回铺满显示
- 布局下拉的说明补上这条约束

## 1.1.0 — 2026-12-07

### 新增

- **壁纸布局可切换**：设置页「界面」新增「壁纸布局」下拉，支持 5 种模式
  - 铺满裁切（`cover`，默认，不变形但可能裁边）
  - 完整显示（`contain`，不裁切，留出底色）
  - 拉伸铺满（`fill`，不裁切但可能变形）
  - 平铺重复（`tile`，原尺寸重复，适合图案）
  - 居中原始（`center`，原尺寸居中）
- `fit` 并入显示模式的持久化链路（`display-modes.json`），重启后保持；设置面板、`/__beauticode/ui/mode`、宿主 modes 广播、页面 `html[data-bc-fit]` 全链路贯通
- 平铺模式由背景舞台的 `background-repeat` 承担（`<img>` 本身无法重复），切换壁纸时自动重新同步

## 1.0.2 — 2026-12-02

### 修复（Windows 界面适配）

- **右上角最小化/最大化/关闭的底色算错**：Electron 的 preload 用一个隐藏元素读 `--dsw-specific-sidebar-fill`，再用 **canvas** 把它转成颜色传给 `setTitleBarOverlay`；canvas 不认 `color-mix()`，于是底色落成实色块。该变量改用 `rgb(R G B / alpha)` 语法后恢复正常。
- **切壁纸后标题栏颜色不刷新**：preload 的观察器只盯 `body` 的 `style`/`data-ds-dark-theme`、`html` 的 `lang`、`head`，看不到插件写的 `data-bc-*`。现在在 `syncDshTheme()`、`updateCommittedDom()` 里主动触发一次，并新增 MutationObserver 兜底（覆盖画窗等特殊壁纸）。
- **左侧「新会话」按钮是白色贴片**：该按钮取 `--dsw-alias-button-elevated-fill`（主题纯白）。改为直接引用 `--bc-composer-fill`，与底部输入框同源同值，跟随「输入框不透明度」滑块。

### 变更

- 内置预设背景（画窗 / Internal / Infernal）替换为指定壁纸，移除上游 Internal Beyond 素材（CC BY-NC-SA 4.0），`presets.mjs` 与 `NOTICE.md` 同步。
- 壁纸包精简为单张（`wallpapers/screenshot-20261201-174947.png`）。
- 根 `package.json` 的 `files` 加入 `wallpapers`，市场安装时也会带上内置壁纸（与预设图同一 blob，不额外占体积）。
- 版本号统一到 1.0.2（根清单 + 插件子目录）。

## 1.0.1 — 2026-12-02

### 修复

- **启动崩溃**：移除浏览器注入列表里已删除的 `/__beauticode/gallery.js`。1.0.0 删掉了图库（skin-center）功能，但注入列表仍请求该脚本，DSH 启动时因 `failed to load /__beauticode/gallery.js` 直接判定启动失败、弹「应用无法启动或已意外停止」。
- 补上此前缺失的 `wallpapers.mjs`，修复 `index.mjs` 引用不到壁纸导入模块的问题。

### 新增

- **自带壁纸自动预置**：插件启动时扫描 `wallpapers/`，把每张图片按官方 `saved/<id>/{theme.json,background.json}` 结构写成「已保存主题」，装完重启即可在「设置 → 背景 → 主题」里直接选择，无需手动导入。
  - 优先沿用 `wallpapers/index.json` 里的 `themeId` 与 `name`，与已有主题对应，不会重复创建；
  - 幂等：目标主题已存在则跳过；
  - 先写临时目录再改名，中途失败不会留下半个主题污染列表；
  - 写入失败只告警，不影响宿主启动。
- 支持 `BEAUTICODE_WALLPAPERS` 环境变量指定自定义壁纸目录（优先于插件内 `wallpapers/`）。

### 其他

- **仓库根新增 `package.json`**：`main` / `exports` / `dsh.bundle.patch` 指向 `beauticode-glam/` 子目录。此前只有子目录里那份，pnpm 从 git 源安装时读不到包根清单，报 `ERR_PNPM_INVALID_DEPENDENCY_NAME`，市场安装不可用；现在可直接从市场装。
- `install-beauticode.sh`：安装时自动复制仓库根 `wallpapers/` 到插件目录并报告张数；pnpm 查找补上 Windows 路径。
- `package.json`（子目录）：版本 1.0.0 → 1.0.1，`files` 增加 `wallpapers.mjs`，描述补充壁纸能力。
- 新增 `.gitignore`、`CHANGELOG.md`。
- 壁纸包精简为单张内置壁纸 `screenshot-20261201-174947`，移除其余 30 张；`index.json` 同步收为 1 条，README 与 `package.json` 的数量描述一并更新。

## 1.0.0 — 2026-11

- 首个版本：基于 `beauticode-dsh 1.0.30` 的个人补丁分支，包含后台静音修复、透明度统一、会话字体颜色、隐藏会话滚动条、删除视频轮播。
- 移除上游的皮肤中心图库（skin-center / gallery），改为仓库自带壁纸。
