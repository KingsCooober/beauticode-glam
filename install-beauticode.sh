#!/bin/bash
# beauticode-glam 本地安装脚本（macOS / Linux）
# 用法：git clone 本仓库后，在仓库根目录运行 bash install-beauticode.sh
set -euo pipefail
PROFILE="${DSH_PROFILE:-$HOME/.dsh/profiles/desktop}"
SRC="$(cd "$(dirname "$0")" && pwd)/beauticode-glam"

[ -d "$PROFILE" ] || { echo "未找到 DSH profile：$PROFILE"; exit 1; }
[ -d "$SRC" ] || { echo "未找到插件目录：$SRC"; exit 1; }

mkdir -p "$PROFILE/local"
rm -rf "$PROFILE/local/beauticode-glam"
cp -R "$SRC" "$PROFILE/local/beauticode-glam"
echo "已复制到 $PROFILE/local/beauticode-glam"

# 仓库根目录的 wallpapers/ 要一起装进去：插件启动时会扫描 <插件目录>/wallpapers，
# 把里面的图片预置成「已保存主题」，装完重启就能在「背景 → 主题」里直接选。
REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
if [ -d "$REPO_ROOT/wallpapers" ]; then
  mkdir -p "$PROFILE/local/beauticode-glam/wallpapers"
  cp -R "$REPO_ROOT/wallpapers/." "$PROFILE/local/beauticode-glam/wallpapers/"
  COUNT=$(find "$PROFILE/local/beauticode-glam/wallpapers" -maxdepth 1 -type f \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.webp' -o -iname '*.avif' \) | wc -l | tr -d ' ')
  echo "已复制预置壁纸 $COUNT 张"
else
  echo "提示：未找到 wallpapers/，跳过预置壁纸（插件仍可正常使用）"
fi

export DSH_PROFILE="$PROFILE"
node - <<'NODEEOF'
const fs = require('fs');
const p = process.env.DSH_PROFILE + '/package.json';
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
j.dependencies['beauticode-glam'] = 'file:./local/beauticode-glam';
if (!j.dsh?.profile?.bundles?.includes('beauticode-glam')) {
  j.dsh.profile.bundles.push('beauticode-glam');
}
fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
console.log('package.json 已更新（file: 依赖 + bundle）');
NODEEOF

PNPM_CANDIDATES=(
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs"
  "${LOCALAPPDATA:-}/Programs/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs"
  "$(command -v pnpm || true)"
)
PNPM_RUN=()
for c in "${PNPM_CANDIDATES[@]}"; do
  [ -n "$c" ] || continue
  if [ -f "$c" ]; then PNPM_RUN=(node "$c"); break; fi
  if [ -x "$c" ]; then PNPM_RUN=("$c"); break; fi
done
[ ${#PNPM_RUN[@]} -gt 0 ] || { echo "未找到 pnpm，请手动在 $PROFILE 运行 pnpm install"; exit 1; }
# 同版本号覆盖安装时 pnpm 会跳过复制，这里先删掉已装副本再装，保证改动一定生效。
rm -rf "$PROFILE/node_modules/beauticode-glam"
(cd "$PROFILE" && "${PNPM_RUN[@]}" install) | tail -3

grep -q "effectiveMuted" "$PROFILE/node_modules/beauticode-glam/client.js" \
  && echo "✔ 安装完成，重启 DeepSeek Harness 生效。" \
  || { echo "✗ 未检测到补丁标志"; exit 1; }
