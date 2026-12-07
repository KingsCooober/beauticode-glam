import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { createBeauticodeActions } from "./agent.mjs";
import { callDshControl } from "./control-client.mjs";
import { hasLiveTray, resolveApplyBackend, stopInProcessSession } from "./host-apply.mjs";

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov"]);
const MAX_IMAGE_BYTES = 18 * 1024 * 1024;
// 与 vendor/core/constants.js 的 MAX_VIDEO_BYTES 保持一致（本地导入/托盘上传上限）。
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const SELECTION_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_SELECTIONS = 16;
const PICKER_TIMEOUT_MS = 5 * 60 * 1000;
const NATIVE_PICKER_UNAVAILABLE = "native_picker_unavailable";
const NATIVE_PICKER_REQUIRED = "native_picker_required";
const PICKER_REQUEST_ABORTED = "picker_request_aborted";
const IMPORT_TIMING_LOG = "import-timing.jsonl";
// /reapply runs a full apply transaction (import + stage + verify + commit),
// which has no total deadline of its own; give it headroom beyond the 30s that
// the two-verify video path can already approach (~26s).
const REAPPLY_TIMEOUT_MS = 60_000;

function elapsedMs(startedAt) {
  return Math.round((performance.now() - startedAt) * 10) / 10;
}

async function appendImportTiming(dataRoot, entry) {
  try {
    const logsDir = path.join(dataRoot, "logs");
    await fsp.mkdir(logsDir, { recursive: true });
    await fsp.appendFile(
      path.join(logsDir, IMPORT_TIMING_LOG),
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      "utf8",
    );
  } catch {
    /* Diagnostics must never alter import success/failure semantics. */
  }
}

export function parseImportFilename(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "缺少文件名。" };
  }
  let decoded = raw.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    /* keep raw */
  }
  const name = path.basename(decoded.replaceAll("\\", "/"));
  if (!name || name === "." || name === "..") {
    return { ok: false, error: "文件名无效。" };
  }
  const ext = path.extname(name).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) {
    return { ok: true, name, ext, kind: "video", maxBytes: MAX_VIDEO_BYTES };
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { ok: true, name, ext, kind: "image", maxBytes: MAX_IMAGE_BYTES };
  }
  return { ok: false, error: "只支持图片（jpg / jpeg / png / webp / avif）或 MP4 / MOV 视频。" };
}

export function parseImportThemeName(raw) {
  if (Array.isArray(raw)) raw = raw[0];
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "请先给该主题取名。" };
  }
  let decoded = raw.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return { ok: false, error: "主题名编码无效。" };
  }
  const name = decoded.trim();
  if (!name) return { ok: false, error: "主题名不能为空。" };
  if (name.length > 80) {
    return { ok: false, error: "主题名不能超过 80 个字符。" };
  }
  if (/[<>:"/\\|?*]/.test(name) || /[\u0000-\u001f]/.test(name)) {
    return { ok: false, error: "主题名包含非法字符。" };
  }
  return { ok: true, name };
}

function pickerUnavailable(message) {
  const error = new Error(message);
  error.code = NATIVE_PICKER_UNAVAILABLE;
  return error;
}

function isPickerDependencyError(message) {
  return /powershell|system\.windows\.forms|assembly|无法加载|找不到|not recognized/i.test(
    String(message || ""),
  );
}

function suggestedThemeName(fileName, fallback) {
  const ext = path.extname(fileName);
  const stem = (ext ? fileName.slice(0, -ext.length) : fileName)
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return stem || fallback;
}

const IMAGE_FILTER =
  "Image Files (*.jpg;*.jpeg;*.png;*.webp;*.avif)|*.jpg;*.jpeg;*.png;*.webp;*.avif";
const VIDEO_FILTER = "Video (*.mp4;*.mov)|*.mp4;*.mov";
// One dialog for the merged 导入背景 row: the combined entry first, then the two
// narrower ones, so a Windows user can still filter to just pictures or video.
const MEDIA_FILTER =
  `Images and videos (*.jpg;*.jpeg;*.png;*.webp;*.avif;*.mp4;*.mov)|*.jpg;*.jpeg;*.png;*.webp;*.avif;*.mp4;*.mov|` +
  `${IMAGE_FILTER}|${VIDEO_FILTER}`;

/** Pick requests the host accepts: one media kind, or both at once. */
export const PICK_KINDS = Object.freeze(["image", "video", "media"]);

export function buildWindowsPickerScript(
  kind,
  { parentPid = process.pid, timeoutMs = PICKER_TIMEOUT_MS } = {},
) {
  const filter =
    kind === "video" ? VIDEO_FILTER : kind === "media" ? MEDIA_FILTER : IMAGE_FILTER;
  const safeParentPid = Number.isSafeInteger(parentPid) && parentPid > 0
    ? parentPid
    : process.pid;
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.ceil(timeoutMs)
    : PICKER_TIMEOUT_MS;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "[Console]::OutputEncoding = $OutputEncoding",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.Text = 'beautiCode 文件选择器'",
    "$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow",
    "$owner.ShowInTaskbar = $false",
    "$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen",
    "$owner.Size = [System.Drawing.Size]::new(1, 1)",
    "$owner.Opacity = 0.01",
    "$owner.TopMost = $true",
    "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
    `$dialog.Filter = '${filter}'`,
    "$dialog.Multiselect = $false",
    "$dialog.CheckFileExists = $true",
    "$dialog.RestoreDirectory = $true",
    "$dialog.Title = '选择 beautiCode 背景文件'",
    `$dshPid = ${safeParentPid}`,
    `$deadlineUtc = [DateTime]::UtcNow.AddMilliseconds(${safeTimeoutMs})`,
    "$watchdog = New-Object System.Windows.Forms.Timer",
    "$watchdog.Interval = 500",
    "$watchdog.Add_Tick({ if ([DateTime]::UtcNow -ge $deadlineUtc -or -not (Get-Process -Id $dshPid -ErrorAction SilentlyContinue)) { $watchdog.Stop(); [Environment]::Exit(0) } })",
    "try { [void]$owner.Show(); [void]$owner.Hide(); [void]$owner.Show(); [void]$owner.Activate(); [void]$owner.BringToFront(); [System.Windows.Forms.Application]::DoEvents(); if (-not $owner.IsHandleCreated) { throw 'Picker owner window was not created.' }; $watchdog.Start(); $result = $dialog.ShowDialog($owner); if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dialog.FileName) } } finally { $watchdog.Stop(); $watchdog.Dispose(); $dialog.Dispose(); $owner.Close(); $owner.Dispose() }",
  ].join("; ");
}

export function createWindowsMediaPicker({
  platform = process.platform,
  spawnProcess = spawn,
  parentProcess = process,
  parentPid = process.pid,
  timeoutMs = PICKER_TIMEOUT_MS,
} = {}) {
  return function pickWindowsMedia(kind, { signal } = {}) {
    if (platform !== "win32") {
      throw pickerUnavailable("当前系统不支持 Windows 原生文件选择器。");
    }
    const script = buildWindowsPickerScript(kind, { parentPid, timeoutMs });
    const encodedScript = Buffer.from(script, "utf16le").toString("base64");
    return new Promise((resolve, reject) => {
      const child = spawnProcess(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-STA",
          "-EncodedCommand",
          encodedScript,
        ],
        {
          // Hide PowerShell's console while leaving the owned WinForms dialog visible.
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        parentProcess.removeListener("exit", onParentExit);
      };
      const settle = (callback, value, { terminate = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (terminate && !child.killed) child.kill("SIGKILL");
        callback(value);
      };
      const onAbort = () => {
        const error = new Error("文件选择请求已取消。");
        error.code = PICKER_REQUEST_ABORTED;
        settle(reject, error, { terminate: true });
      };
      const timer = setTimeout(() => {
        settle(reject, new Error("文件选择器超时。"), { terminate: true });
      }, timeoutMs);
      const onParentExit = () => {
        if (!child.killed) child.kill("SIGKILL");
      };
      parentProcess.once("exit", onParentExit);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("error", (error) => {
        settle(
          reject,
          error?.code === "ENOENT"
            ? pickerUnavailable("找不到 Windows PowerShell，无法打开原生文件选择器。")
            : error,
        );
      });
      child.once("close", (code) => {
        if (settled) return;
        if (code !== 0) {
          const message = stderr.trim() || `文件选择器退出异常（${code}）。`;
          settle(
            reject,
            isPickerDependencyError(message) ? pickerUnavailable(message) : new Error(message),
          );
          return;
        }
        const selected = stdout.trim();
        if (!selected) {
          settle(resolve, { ok: true, cancelled: true });
          return;
        }
        const name = path.basename(selected.replaceAll("\\", "/"));
        const parsed = parseImportFilename(name);
        // "media" accepts either kind; the dialog's filter is a convenience, so
        // the extension still decides what the file actually is.
        if (!parsed.ok || (kind !== "media" && parsed.kind !== kind)) {
          settle(reject, new Error(parsed.ok ? "选择的文件类型不匹配。" : parsed.error));
          return;
        }
        settle(resolve, { ok: true, kind: parsed.kind, path: path.resolve(selected), name });
      });
    });
  };
}


/**
 * macOS 原生文件选择器。
 *
 * 用 osascript 的 JXA（`-l JavaScript`）跑 NSOpenPanel：Bash 的 `choose file`
 * 也够用，但它在辅助进程里没有菜单，面板里的「前往文件夹/搜索/标签」输入框
 * 无法粘贴（与 DSH 自己的目录选择器同一坑），所以这里和 DSH 保持一致用
 * NSOpenPanel，并按需安装编辑菜单。
 *
 * 结果约定与 Windows 实现一致：OK 打印绝对路径（一行），取消打印空行。
 */
const MAC_PANEL_SCRIPT = String.raw`
ObjC.import('AppKit');
ObjC.import('Foundation');

function run(argv) {
  var title = argv[0] || '选择 beautiCode 背景文件';
  var kind = argv[1] || 'media';

  var extensions;
  if (kind === 'video') extensions = ['mp4', 'mov'];
  else if (kind === 'image') extensions = ['jpg', 'jpeg', 'png', 'webp', 'avif'];
  else extensions = ['jpg', 'jpeg', 'png', 'webp', 'avif', 'mp4', 'mov'];

  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

  // 让面板里的文本输入框支持 ⌘C/⌘V/⌘A/⌘X：辅助进程默认没有主菜单。
  try {
    var mainMenu = $.NSMenu.alloc.init;
    var editItem = $.NSMenuItem.alloc.init;
    editItem.setSubmenu($.NSMenu.alloc.init);
    mainMenu.addItem(editItem);
    app.setMainMenu(mainMenu);
    var edit = editItem.submenu;
    var items = [
      ['Undo', 'undo:', 'z'],
      ['Redo', 'redo:', 'Z'],
      ['Cut', 'cut:', 'x'],
      ['Copy', 'copy:', 'c'],
      ['Paste', 'paste:', 'v'],
      ['Select All', 'selectAll:', 'a'],
    ];
    for (var i = 0; i < items.length; i += 1) {
      var it = $.NSMenuItem.alloc.init;
      it.initWithTitleActionKeyEquivalent(items[i][0], items[i][1], items[i][2]);
      edit.addItem(it);
    }
  } catch (e) {
    // 菜单装不上不影响选择文件本身。
  }

  var panel = $.NSOpenPanel.openPanel;
  panel.setTitle(title);
  panel.setCanChooseFiles(true);
  panel.setCanChooseDirectories(false);
  panel.setAllowsMultipleSelection(false);
  panel.setResolvesAliases(true);
  panel.setAllowedFileTypes($(extensions));

  var result = panel.runModal;
  if (result !== $.NSModalResponseOK) {
    return '';
  }
  var url = panel.URLs.objectAtIndex(0);
  return ObjC.unwrap(url.path) || '';
}
`;

export function createMacMediaPicker({
  platform = process.platform,
  spawnProcess = spawn,
  parentProcess = process,
  timeoutMs = PICKER_TIMEOUT_MS,
} = {}) {
  return function pickMacMedia(kind, { signal } = {}) {
    if (platform !== "darwin") {
      throw pickerUnavailable("当前系统不支持 macOS 原生文件选择器。");
    }
    return new Promise((resolve, reject) => {
      const child = spawnProcess(
        "osascript",
        ["-l", "JavaScript", "-e", MAC_PANEL_SCRIPT, "选择 beautiCode 背景文件", kind],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        parentProcess.removeListener("exit", onParentExit);
      };
      const settle = (callback, value, { terminate = false } = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (terminate && !child.killed) child.kill("SIGKILL");
        callback(value);
      };
      const onAbort = () => {
        const error = new Error("文件选择请求已取消。");
        error.code = PICKER_REQUEST_ABORTED;
        settle(reject, error, { terminate: true });
      };
      const timer = setTimeout(() => {
        settle(reject, new Error("文件选择器超时。"), { terminate: true });
      }, timeoutMs);
      const onParentExit = () => {
        if (!child.killed) child.kill("SIGKILL");
      };
      parentProcess.once("exit", onParentExit);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("error", (error) => {
        settle(
          reject,
          error?.code === "ENOENT"
            ? pickerUnavailable("找不到 osascript，无法打开原生文件选择器。")
            : error,
        );
      });
      child.once("close", (code) => {
        if (settled) return;
        if (code !== 0) {
          const message = stderr.trim() || `文件选择器退出异常（${code}）。`;
          settle(reject, new Error(message));
          return;
        }
        const selected = stdout.trim();
        if (!selected) {
          settle(resolve, { ok: true, cancelled: true });
          return;
        }
        const name = path.basename(selected);
        const parsed = parseImportFilename(name);
        if (!parsed.ok || (kind !== "media" && parsed.kind !== kind)) {
          settle(reject, new Error(parsed.ok ? "选择的文件类型不匹配。" : parsed.error));
          return;
        }
        settle(resolve, { ok: true, kind: parsed.kind, path: path.resolve(selected), name });
      });
    });
  };
}

const pickMacMedia = createMacMediaPicker();

/** 按平台分派：Windows 走 PowerShell，macOS 走 osascript，其余给出明确提示。 */
export function createNativeMediaPicker(options = {}) {
  const win = createWindowsMediaPicker(options);
  const mac = createMacMediaPicker(options);
  const platform = options.platform ?? process.platform;
  return function pickNativeMedia(kind, ctx = {}) {
    if (platform === "darwin") return mac(kind, ctx);
    if (platform === "win32") return win(kind, ctx);
    throw pickerUnavailable(`当前系统（${platform}）暂不支持原生文件选择器。`);
  };
}

const pickNativeMedia = createNativeMediaPicker();

function limitBytes(maxBytes) {
  let size = 0;
  return new Transform({
    transform(chunk, _enc, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        const error = new Error("文件过大。");
        error.statusCode = 413;
        callback(error);
        return;
      }
      callback(null, chunk);
    },
  });
}

function publicThemes(list) {
  return (Array.isArray(list) ? list : []).map((theme) => ({
    id: theme.id,
    name: theme.name,
    type: theme.type ?? null,
    ...(theme.bundled ? { bundled: true } : {}),
    sourceMode: theme.sourceMode === "local" ? "local" : "managed",
  }));
}

async function canReachBridge(baseUrl) {
  const origin = typeof baseUrl === "string" && baseUrl ? baseUrl : "http://127.0.0.1:3080";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    const response = await fetch(new URL("__beauticode/version", origin.endsWith("/") ? origin : `${origin}/`), {
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createBeauticodeUi({
  dataRoot,
  baseUrl,
  getBaseUrl,
  sendJson,
  isSameOrigin,
  readJson,
  pickMedia: injectedPicker,
  allowManagedUpload: injectedAllowManagedUpload,
  now: injectedNow,
  selectionTtlMs = SELECTION_TTL_MS,
}) {
  const options = {
    dataRoot,
    get baseUrl() {
      if (typeof getBaseUrl === "function") return getBaseUrl();
      return baseUrl;
    },
  };
  const actions = createBeauticodeActions(options);
  const nativePicker = injectedPicker ?? pickNativeMedia;
  const allowManagedUpload =
    typeof injectedAllowManagedUpload === "boolean"
      ? injectedAllowManagedUpload
      : process.platform !== "win32";
  const now = typeof injectedNow === "function" ? injectedNow : Date.now;
  const pendingSelections = new Map();
  let restoreStarted = false;
  let pickerBusy = false;
  let activePickerAbort = null;
  let activePickerResponse = null;
  let disposed = false;

  function pruneSelections() {
    const timestamp = now();
    for (const [id, selection] of pendingSelections) {
      if (selection.expiresAt <= timestamp) pendingSelections.delete(id);
    }
    while (pendingSelections.size >= MAX_PENDING_SELECTIONS) {
      const oldest = pendingSelections.keys().next().value;
      if (!oldest) break;
      pendingSelections.delete(oldest);
    }
  }

  function rememberSelection(picked, pickerMs) {
    pruneSelections();
    const selectionId = crypto.randomUUID();
    pendingSelections.set(selectionId, {
      kind: picked.kind,
      path: picked.path,
      name: picked.name,
      pickerMs,
      expiresAt: now() + selectionTtlMs,
    });
    return {
      ok: true,
      cancelled: false,
      selectionId,
      name: picked.name,
      suggestedThemeName: suggestedThemeName(
        picked.name,
        picked.kind === "video" ? "视频" : "图片",
      ),
    };
  }

  async function restoreOnce() {
    if (await hasLiveTray(dataRoot)) {
      return callDshControl(dataRoot, {
        method: "POST",
        path: "/reapply",
        body: {},
        timeoutMs: REAPPLY_TIMEOUT_MS,
      });
    }
    if (!(await canReachBridge(options.baseUrl))) return;
    const resolved = await resolveApplyBackend(options);
    if (resolved.kind === "tray") {
      return callDshControl(dataRoot, {
        method: "POST",
        path: "/reapply",
        body: {},
        timeoutMs: REAPPLY_TIMEOUT_MS,
      });
    }
    return resolved.session.reapply();
  }

  return {
    dispose() {
      disposed = true;
      activePickerAbort?.abort();
      activePickerResponse?.destroy();
      activePickerAbort = null;
      activePickerResponse = null;
      pickerBusy = false;
      pendingSelections.clear();
      return stopInProcessSession(dataRoot);
    },
    scheduleRestore() {
      if (restoreStarted) return;
      restoreStarted = true;
      queueMicrotask(() => {
        void restoreOnce().catch(() => {
          restoreStarted = false;
        });
      });
    },

    async status(req, res) {
      if (req.method !== "GET") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      try {
        const status = await actions.status();
        const listed = await actions.listThemes();
        const background = status.background ?? null;
        sendJson(res, 200, {
          ok: true,
          media: background?.type ?? null,
          muted: status.muted !== false,
          volume: Number.isFinite(status.volume) ? status.volume : 100,
          foregroundOnly: status.foregroundOnly === true,
          atmosphere: background?.effects?.preset ?? null,
          themeId: status.themeId || null,
          sourceMode: status.sourceMode ?? "clear",
          themes: publicThemes(listed.themes),
          message: status.message,
          importPolicy: {
            nativeLocalRequired: !allowManagedUpload,
            managedUploadAllowed: allowManagedUpload,
          },
        });
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async importFile(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      if (!allowManagedUpload) {
        req.resume();
        sendJson(res, 409, {
          ok: false,
          code: "local_import_required",
          error: "Windows 本地导入必须使用原生文件选择器；不会自动上传或复制媒体文件。",
        });
        return;
      }
      const importStartedAt = performance.now();
      const parsed = parseImportFilename(req.headers["x-beauticode-filename"]);
      if (!parsed.ok) {
        req.resume();
        sendJson(res, 400, { ok: false, error: parsed.error });
        return;
      }
      const parsedTheme = parseImportThemeName(
        req.headers["x-beauticode-theme-name"],
      );
      if (!parsedTheme.ok) {
        req.resume();
        sendJson(res, 400, { ok: false, error: parsedTheme.error });
        return;
      }
      const length = Number(req.headers["content-length"]);
      if (Number.isFinite(length) && length > parsed.maxBytes) {
        req.resume();
        sendJson(res, 413, { ok: false, error: "文件过大。" });
        return;
      }
      const tmpDir = path.join(dataRoot, "tmp");
      await fsp.mkdir(tmpDir, { recursive: true });
      const tmpPath = path.join(
        tmpDir,
        `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${parsed.ext}`,
      );
      try {
        await pipeline(req, limitBytes(parsed.maxBytes), fs.createWriteStream(tmpPath));
        const themeName = parsedTheme.name;
        const result =
          parsed.kind === "video"
            ? await actions.applyVideo({ path: tmpPath, themeName, source: "managed" })
            : await actions.applyImage(tmpPath, undefined, { themeName, source: "managed" });
        await appendImportTiming(dataRoot, {
          route: "managed-upload",
          kind: parsed.kind,
          ok: true,
          sourceMode: result.sourceMode ?? "managed",
          uploadAndApplyMs: elapsedMs(importStartedAt),
          core: result.timings ?? null,
        });
        sendJson(res, 200, result);
      } catch (error) {
        await appendImportTiming(dataRoot, {
          route: "managed-upload",
          kind: parsed.kind,
          ok: false,
          sourceMode: error?.sourceMode ?? "managed",
          uploadAndApplyMs: elapsedMs(importStartedAt),
          core: error?.timings ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        const status = error?.statusCode === 413 ? 413 : 422;
        sendJson(res, status, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await fsp.rm(tmpPath, { force: true }).catch(() => {});
      }
    },

    async pickMedia(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      if (!PICK_KINDS.includes(body.kind)) {
        sendJson(res, 400, { ok: false, error: "kind 必须是 image、video 或 media。" });
        return;
      }
      if (pickerBusy) {
        sendJson(res, 409, { ok: false, error: "文件选择器已经打开。" });
        return;
      }
      if (disposed) {
        sendJson(res, 503, { ok: false, error: "beautiCode UI 已停止。" });
        return;
      }
      pickerBusy = true;
      const pickerStartedAt = performance.now();
      const pickerAbort = new AbortController();
      activePickerAbort = pickerAbort;
      activePickerResponse = res;
      const onResponseClose = () => {
        if (!res.writableEnded) pickerAbort.abort();
      };
      res.once("close", onResponseClose);
      try {
        const picked = await nativePicker(body.kind, { signal: pickerAbort.signal });
        if (pickerAbort.signal.aborted) return;
        sendJson(
          res,
          200,
          picked?.cancelled
            ? { ok: true, cancelled: true, pickerMs: elapsedMs(pickerStartedAt) }
            : rememberSelection(picked, elapsedMs(pickerStartedAt)),
        );
      } catch (error) {
        if (pickerAbort.signal.aborted || error?.code === PICKER_REQUEST_ABORTED) return;
        const unavailable = error?.code === NATIVE_PICKER_UNAVAILABLE;
        const code = unavailable
          ? allowManagedUpload
            ? NATIVE_PICKER_UNAVAILABLE
            : NATIVE_PICKER_REQUIRED
          : undefined;
        sendJson(res, unavailable ? 501 : 422, {
          ok: false,
          ...(code ? { code } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        res.off("close", onResponseClose);
        if (activePickerAbort === pickerAbort) activePickerAbort = null;
        if (activePickerResponse === res) activePickerResponse = null;
        pickerBusy = false;
      }
    },

    /** 应用原生选择器刚选中的视频（零拷贝、不存主题）。 */
    async applyPickedVideo(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      const selectionId =
        typeof body?.selectionId === "string" ? body.selectionId.trim() : "";
      if (!selectionId) {
        sendJson(res, 400, { ok: false, error: "缺少选择令牌。" });
        return;
      }
      pruneSelections();
      const selected = pendingSelections.get(selectionId);
      if (!selected) {
        sendJson(res, 410, { ok: false, error: "文件选择已失效，请重新选择。" });
        return;
      }
      if (selected.kind !== "video") {
        sendJson(res, 400, { ok: false, error: "请选择一个视频文件。" });
        return;
      }
      try {
        const result = await actions.applyVideo({
          path: selected.path,
          persistTheme: false,
          source: "local",
        });
        // 成功后才作废令牌：失败时用户可以直接重试同一次选择。
        pendingSelections.delete(selectionId);
        sendJson(res, 200, { ok: true, ...result, appliedPath: selected.path });
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async importSelected(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      const parsedTheme = parseImportThemeName(body.themeName);
      const selectionId =
        typeof body.selectionId === "string" ? body.selectionId.trim() : "";
      if (!selectionId || !parsedTheme.ok) {
        sendJson(res, 400, {
          ok: false,
          error: !parsedTheme.ok ? parsedTheme.error : "选择令牌无效。",
        });
        return;
      }
      pruneSelections();
      const selected = pendingSelections.get(selectionId);
      if (!selected) {
        sendJson(res, 410, { ok: false, error: "文件选择已失效，请重新选择。" });
        return;
      }
      pendingSelections.delete(selectionId);
      const importStartedAt = performance.now();
      try {
        const result =
          selected.kind === "video"
            ? await actions.applyVideo({
                path: selected.path,
                themeName: parsedTheme.name,
                source: "local",
              })
              : await actions.applyImage(selected.path, undefined, {
                  themeName: parsedTheme.name,
                  source: "local",
                });
        if (result.sourceMode !== "local") {
          throw new Error("本地导入合同失败：后端没有保留 local 来源，操作已拒绝。");
        }
        const importTimings = {
          pickerMs: selected.pickerMs ?? null,
          applyAndSaveMs: elapsedMs(importStartedAt),
          core: result.timings ?? null,
        };
        await appendImportTiming(dataRoot, {
          route: "native-local",
          kind: selected.kind,
          ok: true,
          sourceMode: "local",
          ...importTimings,
        });
        result.importTimings = importTimings;
        sendJson(res, 200, result);
      } catch (error) {
        await appendImportTiming(dataRoot, {
          route: "native-local",
          kind: selected.kind,
          ok: false,
          sourceMode: error?.sourceMode ?? "local",
          pickerMs: selected.pickerMs ?? null,
          applyAndSaveMs: elapsedMs(importStartedAt),
          core: error?.timings ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        sendJson(res, 422, {
          ok: false,
          sourceMode: error?.sourceMode ?? "local",
          timings: error?.timings ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async clear(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      try {
        sendJson(res, 200, await actions.clear());
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async mode(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      const keys = Object.keys(body);
      // Exactly one knob per request: the console's sound pill posts {muted},
      // its volume slider posts {volume}, the foreground-play pill posts
      // {foregroundOnly}. Each maps onto the action that owns that knob's
      // coherence rule, so the panel needs no policy of its own.
      const KNOBS = ["muted", "volume", "foregroundOnly", "fit", "align", "rotate"];
      if (keys.length !== 1 || !KNOBS.includes(keys[0])) {
        sendJson(res, 400, { ok: false, error: "只接受 muted、volume、foregroundOnly、fit 或 align 其中之一。" });
        return;
      }
      const knob = keys[0];
      if (knob === "muted" && typeof body.muted !== "boolean") {
        sendJson(res, 400, { ok: false, error: "muted 必须是布尔值。" });
        return;
      }
      if (
        knob === "volume" &&
        (typeof body.volume !== "number" ||
          !Number.isFinite(body.volume) ||
          body.volume < 0 ||
          body.volume > 100)
      ) {
        sendJson(res, 400, { ok: false, error: "volume 必须是 0 到 100 之间的数字。" });
        return;
      }
      if (knob === "foregroundOnly" && typeof body.foregroundOnly !== "boolean") {
        sendJson(res, 400, { ok: false, error: "foregroundOnly 必须是布尔值。" });
        return;
      }
      if (
        knob === "fit" &&
        !["cover", "contain", "fill", "tile", "center"].includes(body.fit)
      ) {
        sendJson(res, 400, { ok: false, error: "fit 必须是 cover/contain/fill/tile/center 之一。" });
        return;
      }
      if (knob === "align" && !["left", "center", "right"].includes(body.align)) {
        sendJson(res, 400, { ok: false, error: "align 必须是 left/center/right 之一。" });
        return;
      }
      if (knob === "rotate" && ![0, 90, 180, 270].includes(Number(body.rotate))) {
        sendJson(res, 400, { ok: false, error: "rotate 必须是 0/90/180/270 之一。" });
        return;
      }
      try {
        const result =
          knob === "volume"
            ? await actions.setVolume(Number(body.volume))
            : knob === "foregroundOnly"
              ? await actions.setForegroundOnly(body.foregroundOnly)
              : knob === "fit"
                ? await actions.setFit(body.fit)
                : knob === "align"
                  ? await actions.setAlign(body.align)
                  : knob === "rotate"
                    ? await actions.setRotate(Number(body.rotate))
                    : await actions.setMuted(body.muted);
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async useTheme(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      if (typeof body.id !== "string" || !body.id.trim()) {
        sendJson(res, 400, { ok: false, error: "必须提供主题。" });
        return;
      }
      try {
        sendJson(res, 200, await actions.useTheme(body.id.trim()));
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    async deleteTheme(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      if (typeof body.id !== "string" || !body.id.trim()) {
        sendJson(res, 400, { ok: false, error: "必须提供主题。" });
        return;
      }
      try {
        sendJson(res, 200, await actions.deleteTheme(body.id.trim()));
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },


    async applyPreset(req, res) {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      if (!isSameOrigin(req)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readJson(req);
      if (body.id !== "internal" && body.id !== "infernal") {
        sendJson(res, 400, { ok: false, error: "未知的内置主题。" });
        return;
      }
      try {
        sendJson(res, 200, await actions.applyPreset(body.id));
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
