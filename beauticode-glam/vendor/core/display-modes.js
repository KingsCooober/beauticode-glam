import fs from "node:fs/promises";
import path from "node:path";

/**
 * Display modes (muted / tone / volume / foregroundOnly) are the one piece of
 * beautiCode state that used to live purely in process memory, so a DSH restart
 * silently threw the user's choices away while the wallpaper itself was
 * restored from the active manifest. Keep them next to the bridge token so a
 * restart lands on the settings the user last picked.
 */
export const DISPLAY_MODES_SCHEMA = "beauticode.display-modes/v1";
export const DISPLAY_MODES_FILE = "display-modes.json";

export const DEFAULT_DISPLAY_MODES = Object.freeze({
    fish: false,
    muted: true,
    tone: "auto",
    volume: 100,
    foregroundOnly: false,
    fit: "cover",
    align: "center",
    rotate: 0,
});

/**
 * 壁纸布局（object-fit 语义）：
 *   cover   铺满裁切（默认，不变形、可能裁边）
 *   contain 完整显示（不裁切，两侧/上下留底色）
 *   fill    拉伸铺满（不裁切但可能变形）
 *   tile    平铺重复（原尺寸重复，图案类壁纸）
 *   center  居中原始尺寸
 */
export const DISPLAY_FIT_MODES = Object.freeze(["cover", "contain", "fill", "tile", "center"]);

/**
 * 壁纸水平对齐（object-position 语义），对所有 fit 模式都生效，主要用途是
 * 让竖屏视频/竖图在 contain、center 这类会留边的模式下靠左或靠右摆放：
 *   left   靠左
 *   center 居中（默认）
 *   right  靠右
 */
export const DISPLAY_ALIGN_MODES = Object.freeze(["left", "center", "right"]);

/**
 * 壁纸顺时针旋转角度（度）。只有四个正交档位，避免任意角度导致边缘留白：
 *   0 / 90 / 180 / 270，每点一次 +90 循环。
 */
export const DISPLAY_ROTATE_STEPS = Object.freeze([0, 90, 180, 270]);

/**
 * The keys that survive a restart. `fish` is deliberately excluded: 摸鱼 mode
 * hides the whole DSH UI (html[data-bc-fish] hides #root) and the only way back
 * is the beauticode_set_fish tool, so restoring it across a restart would open
 * DSH on a bare wallpaper with no visible way out. It stays a per-session
 * state on purpose.
 */
export const PERSISTED_DISPLAY_MODES = Object.freeze([
    "muted",
    "tone",
    "volume",
    "foregroundOnly",
    "fit",
    "align",
    "rotate",
]);

function clampVolume(value) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : DEFAULT_DISPLAY_MODES.volume;
}

/** Coerce anything (missing, stale, hand-edited) into a complete valid set. */
export function normalizeDisplayModes(value) {
    const input = value && typeof value === "object" ? value : {};
    return {
        fish: input.fish === true,
        muted: typeof input.muted === "boolean" ? input.muted : DEFAULT_DISPLAY_MODES.muted,
        tone: ["dark", "light", "auto"].includes(input.tone)
            ? input.tone
            : DEFAULT_DISPLAY_MODES.tone,
        volume: clampVolume(input.volume),
        foregroundOnly: input.foregroundOnly === true,
        fit: DISPLAY_FIT_MODES.includes(input.fit) ? input.fit : DEFAULT_DISPLAY_MODES.fit,
        align: DISPLAY_ALIGN_MODES.includes(input.align)
            ? input.align
            : DEFAULT_DISPLAY_MODES.align,
        rotate: DISPLAY_ROTATE_STEPS.includes(Number(input.rotate))
            ? Number(input.rotate)
            : DEFAULT_DISPLAY_MODES.rotate,
    };
}

export function displayModesFilePath(dataRoot) {
    return path.join(path.resolve(dataRoot), DISPLAY_MODES_FILE);
}

/**
 * Always resolves to a complete mode set: a missing, unreadable or foreign
 * file must fall back to the defaults rather than break startup. `fish` always
 * comes back at its default — see PERSISTED_DISPLAY_MODES.
 */
export async function readDisplayModes(dataRoot) {
    const defaults = { ...DEFAULT_DISPLAY_MODES };
    try {
        const raw = await fs.readFile(displayModesFilePath(dataRoot), "utf8");
        const parsed = JSON.parse(raw);
        if (parsed?.schema !== DISPLAY_MODES_SCHEMA)
            return defaults;
        const normalized = normalizeDisplayModes(parsed.modes);
        return { ...defaults, ...normalized, fish: DEFAULT_DISPLAY_MODES.fish };
    }
    catch {
        return defaults;
    }
}

export async function writeDisplayModes(dataRoot, modes) {
    const normalized = normalizeDisplayModes(modes);
    const settings = {};
    for (const key of PERSISTED_DISPLAY_MODES)
        settings[key] = normalized[key];
    const file = displayModesFilePath(dataRoot);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Same-rename commit as the other stores: a reader never sees a half file.
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({
        schema: DISPLAY_MODES_SCHEMA,
        modes: settings,
        updatedAt: new Date().toISOString(),
    }, null, 2)}\n`, "utf8");
    await fs.rename(tmp, file);
    return normalized;
}
