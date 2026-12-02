# 更新日志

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
