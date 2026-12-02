/**
 * 把仓库自带的壁纸（wallpapers/）预置成「已保存主题」。
 *
 * 为什么要这么做：beautiCode 的界面上「已保存主题」是唯一能直接点到、且不需要
 * 用户手动导入的入口。把打包的壁纸写成 saved/<id>/ 结构，安装完重启就能在
 * 「背景 → 主题」里看到，不必改前端 bundle。
 *
 * 目录格式（vendor/core/background-store.js）：
 *   saved/<id>/theme.json      { name, savedAt, id }
 *   saved/<id>/background.json { schema, generation, updatedAt, background:{type:"image", image} }
 *   saved/<id>/<图片本体>
 *
 * 幂等：目标目录已存在就跳过，不会覆盖用户自己保存的同名主题。
 */
import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".avif"]);
const SCHEMA_ID = "beauticode.background/v1";
const MANIFEST_NAME = "background.json";
const SAVED_META_NAME = "theme.json";
const ID_PREFIX = "glam-";

/** 壁纸目录的候选位置，按优先级。环境变量优先，方便用户换成自己的目录。 */
export function resolveWallpaperDirs() {
  const dirs = [];
  const fromEnv = process.env.BEAUTICODE_WALLPAPERS;
  if (typeof fromEnv === "string" && fromEnv.trim()) dirs.push(path.resolve(fromEnv.trim()));
  // 安装后：插件目录内
  dirs.push(path.join(here, "wallpapers"));
  // 仓库开发时：仓库根目录（<repo>/wallpapers，插件在 <repo>/beauticode-glam）
  dirs.push(path.join(here, "..", "wallpapers"));
  dirs.push(path.join(here, "..", "..", "wallpapers"));
  return dirs;
}

function slugify(fileName) {
  const base = fileName.replace(/\.[^.]+$/, "");
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // 纯数字或空 slug 会退化，补一个稳定后缀避免撞车（如 (169).png → 169）
  return slug || "image";
}

export function themeIdFor(fileName) {
  return `${ID_PREFIX}${slugify(fileName)}`;
}

async function firstWallpaperDir() {
  for (const dir of resolveWallpaperDirs()) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const files = entries
        .filter((e) => e.isFile() && IMAGE_EXTENSIONS.has(path.extname(e.name).toLowerCase()))
        .map((e) => e.name)
        .sort();
      if (files.length) return { dir, files };
    } catch {
      // 目录不存在或不可读，试下一个
    }
  }
  return null;
}

/**
 * 读取 wallpapers/index.json 清单（可选）。
 * 清单里带 name 和 themeId：沿用原 themeId 能让「已经导入过同一张图」的机器不重复建主题。
 * 清单缺失或格式不对时退回文件名推导，不影响导入。
 */
async function readIndex(dir) {
  const map = new Map();
  try {
    const raw = await fs.readFile(path.join(dir, "index.json"), "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.wallpapers) ? parsed.wallpapers : [];
    for (const item of list) {
      if (!item || typeof item.file !== "string") continue;
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : displayName(item.file);
      const themeId = typeof item.themeId === "string" && /^[A-Za-z0-9._-]+$/.test(item.themeId) ? item.themeId : "";
      map.set(item.file, { name, themeId });
    }
  } catch {
    // 没有清单就走文件名推导
  }
  return map;
}

function displayName(fileName) {
  return fileName.replace(/\.[^.]+$/, "");
}

/**
 * 扫描壁纸目录并把每个图片写成 saved 主题。
 * @param {string} dataRoot beautiCode 数据根（Windows: %LOCALAPPDATA%\beautiCode）
 * @returns {Promise<{dir: string|null, seeded: number, skipped: number, total: number}>}
 */
export async function seedWallpapers(dataRoot, options = {}) {
  const warn = typeof options.warn === "function" ? options.warn : () => {};
  const found = await firstWallpaperDir();
  if (!found) return { dir: null, seeded: 0, skipped: 0, total: 0 };
  const { dir, files } = found;
  const savedDir = path.join(dataRoot, "saved");
  await fs.mkdir(savedDir, { recursive: true });
  const now = new Date().toISOString();
  const index = await readIndex(dir);
  let seeded = 0;
  let skipped = 0;
  for (const fileName of files) {
    try {
      const listed = index.get(fileName);
      const id = listed?.themeId || themeIdFor(fileName);
      const name = listed?.name || displayName(fileName);
      const target = path.join(savedDir, id);
      if (fssync.existsSync(target)) {
        skipped += 1;
        continue;
      }
      // 先写临时目录再改名，避免中途失败留下半个主题让列表读到脏数据。
      const staging = path.join(savedDir, `.${id}.staging-${process.pid}`);
      await fs.rm(staging, { recursive: true, force: true });
      await fs.mkdir(staging, { recursive: true });
      const imageName = path.basename(fileName);
      await fs.copyFile(path.join(dir, fileName), path.join(staging, imageName));
      await fs.writeFile(
        path.join(staging, SAVED_META_NAME),
        `${JSON.stringify({ id, name, savedAt: now }, null, 2)}\n`,
        "utf8",
      );
      await fs.writeFile(
        path.join(staging, MANIFEST_NAME),
        `${JSON.stringify(
          {
            schema: SCHEMA_ID,
            generation: 1,
            updatedAt: now,
            background: { type: "image", image: imageName },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await fs.rename(staging, target);
      seeded += 1;
    } catch (error) {
      warn(`壁纸预置失败：${fileName} — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { dir, seeded, skipped, total: files.length };
}
