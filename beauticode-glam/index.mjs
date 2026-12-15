import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerAgentSurfaces, createBeauticodeActions } from "./agent.mjs";
import { resolvePluginBaseUrl } from "./host-apply.mjs";
import { createBeauticodeUi } from "./ui-host.mjs";
import { canvasImagePath, iceFrostImagePath, normalizeAtmosphere } from "./presets.mjs";
import { createBrowserInjection } from "./browser-injection.mjs";
import { seedWallpapers } from "./wallpapers.mjs";
import {
  DEFAULT_DISPLAY_MODES,
  DISPLAY_ALIGN_MODES,
  DISPLAY_FIT_MODES,
  DISPLAY_ROTATE_STEPS,
  readDisplayModes,
  writeDisplayModes,
} from "./vendor/core/display-modes.js";

export const name = "beauticode-bridge";
export const inject = ["webServer"];
export const bridgeProtocol = 4;

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const MAX_BODY_BYTES = 64 * 1024;

async function readBridgeIdentity() {
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(here, "bridge-manifest.json"), "utf8"),
    );
    if (
      manifest.schema === "beauticode.dsh-bridge/v1" &&
      manifest.protocol === bridgeProtocol &&
      REVISION_PATTERN.test(manifest.revision)
    ) {
      return { protocol: bridgeProtocol, revision: manifest.revision };
    }
  } catch {}
  return { protocol: bridgeProtocol, revision: "source" };
}

function defaultTokenFile() {
  const base =
    process.env.BEAUTICODE_DATA_ROOT ||
    (process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "beautiCode")
      : path.join(os.homedir(), ".beauticode"));
  return path.join(base, "dsh-bridge.token");
}

function sendJson(res, status, body) {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error("请求内容过大。");
        error.statusCode = 413;
        reject(error);
        req.removeAllListeners("data");
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const error = new Error("请求内容必须是 JSON 对象。");
          error.statusCode = 400;
          reject(error);
          return;
        }
        resolve(parsed);
      } catch (error) {
        error.statusCode = 400;
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

async function authorized(req, tokenFile) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
  if (!match) return false;
  let expected;
  try {
    expected = (await fs.readFile(tokenFile, "utf8")).trim();
  } catch {
    return false;
  }
  if (!TOKEN_PATTERN.test(expected)) return false;
  const actualBuffer = Buffer.from(match[1], "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return (
    actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function validLoopbackMediaUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase()) &&
      url.searchParams.has("t")
    );
  } catch {
    return false;
  }
}

function validApplyPayload(body) {
  if (!Number.isSafeInteger(body.generation) || body.generation < 0) return false;
  if (!["image", "video", "clear"].includes(body.media)) return false;
  if (body.atmosphere != null && !normalizeAtmosphere(body.atmosphere)) return false;
  if (body.media === "clear") {
    return body.imageUrl == null && body.videoUrl == null && body.startAt == null && body.atmosphere == null;
  }
  if (!validLoopbackMediaUrl(body.imageUrl)) return false;
  if (body.media === "image") return body.videoUrl == null && body.startAt == null;
  return (
    validLoopbackMediaUrl(body.videoUrl) &&
    body.atmosphere == null &&
    (body.startAt == null || (Number.isFinite(body.startAt) && body.startAt >= 0))
  );
}

function validTone(value) {
  return value === "dark" || value === "light" || value === "auto";
}

// Volume is a 0-100 percentage shared by every host (see modes.volume).
function validVolume(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function normalizeVolume(value) {
  return Math.min(100, Math.max(0, Math.round(Number(value))));
}

const MODE_KEYS = [
  "fish",
  "muted",
  "tone",
  "volume",
  "foregroundOnly",
  "fit",
  "align",
  "rotate",
];

function publicStatus(current, modes, clients, clientStates) {
  const states = [...clientStates.values()];
  const activeAcks = states
    .map((state) => state.render)
    .filter(
      (ack) =>
        ack &&
        current &&
        ack.generation === current.generation &&
        ack.media === current.media,
    );
  const modeAcks = states.map((state) => state.mode).filter(Boolean);
  const modeReady = modeAcks.filter(
    (ack) =>
      ack.fish === modes.fish &&
      ack.tone === modes.tone &&
      ack.themeSynced === true &&
      (modes.tone === "auto" || ack.resolvedTone === modes.tone) &&
      (ack.muted === modes.muted || (modes.muted === false && ack.blocked === true)) &&
      // A legacy client that never reports volume is only ever "ready" for the
      // default level; newer clients compare the level they actually applied.
      (ack.volume ?? modes.volume) === modes.volume &&
      (ack.foregroundOnly ?? modes.foregroundOnly) === modes.foregroundOnly,
  );
  const playback =
    activeAcks.find((ack) => ack.ok === true && ack.playback?.hasVideo === true)
      ?.playback ?? null;
  // Only an explicit renderer error is terminal. Older clients may send a
  // transient ok:false heartbeat while a large video is still warming up.
  const failedAcks = activeAcks.filter(
    (ack) => ack.ok === false && typeof ack.error === "string" && ack.error,
  );
  const readyAcks = activeAcks.filter((ack) => ack.ok === true);
  // Poster-first video commits ack ok while the first frame still settles.
  const videoPendingAcks = readyAcks.filter(
    (ack) => ack.media === "video" && ack.videoReady === false,
  );
  return {
    ok: true,
    connectedClients: clients.size,
    current,
    readyClients: readyAcks.length,
    failedClients: failedAcks.length,
    videoReadyClients: readyAcks.length - videoPendingAcks.length,
    videoPendingClients: videoPendingAcks.length,
    lastVideoError:
      videoPendingAcks.find((ack) => typeof ack.error === "string" && ack.error)?.error ??
      null,
    lastRenderError:
      failedAcks.find((ack) => typeof ack.error === "string" && ack.error)?.error ??
      null,
    visibleClients: activeAcks.filter((ack) => ack.ok === true && ack.visible === true).length,
    modeReadyClients: modeReady.length,
    blockedClients: modeReady.filter((ack) => ack.blocked === true).length,
    resolvedTone: modeReady[0]?.resolvedTone ?? null,
    modes: { ...modes },
    playback,
  };
}

export function apply(ctx, config = {}) {
  const browserInjection = createBrowserInjection();
  const isSameOrigin = (req) => browserInjection.isSameOrigin(req);
  const tokenFile = path.resolve(config.tokenFile || defaultTokenFile());
  const clients = new Map();
  const clientStates = new Map();
  let current = null;
  const dataRoot = path.dirname(tokenFile);
  // volume is a 0-100 percentage applied whenever muted is false.
  // foregroundOnly pauses the background video while the window is not in use.
  //
  // These used to be a bare in-memory object, so every DSH restart threw the
  // user's choices away while the wallpaper itself came back from the active
  // manifest. They are now hydrated from disk and written back on every change.
  const modes = { ...DEFAULT_DISPLAY_MODES };
  const modesReady = readDisplayModes(dataRoot)
    .then((stored) => {
      Object.assign(modes, stored);
      return null;
    })
    .catch(() => null);
  // Losing a write degrades to the old behaviour; it must never fail the
  // request that triggered it.
  const persistModes = () => writeDisplayModes(dataRoot, modes).catch(() => null);
  const baseUrl = resolvePluginBaseUrl(ctx);
  registerAgentSurfaces(ctx, { dataRoot, baseUrl });
  // 仓库自带的 wallpapers/ 预置成「已保存主题」，装完重启即可在「背景 → 主题」里看到。
  // 必须 best-effort：壁纸缺失或写盘失败都不能影响宿主启动。
  void seedWallpapers(dataRoot, {
    warn: (message) => console.warn(`[beauticode-glam] ${message}`),
  }).catch(() => {});
  // The browser asks the bridge to advance the playlist when the wallpaper
  // video ends. The actions factory is stateless (the session registry inside
  // host-apply.mjs is keyed by dataRoot), so a local instance here shares the
  // same in-process session the tools use.
  const actions = createBeauticodeActions({ dataRoot, baseUrl });
  const ui = createBeauticodeUi({
    dataRoot,
    getBaseUrl: () => resolvePluginBaseUrl(ctx),
    sendJson,
    isSameOrigin,
    readJson,
    pickMedia: config.pickMedia,
    allowManagedUpload: config.allowManagedUpload,
    now: config.now,
    selectionTtlMs: config.selectionTtlMs,
  });

  const broadcast = (payload) => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const response of clients.values()) response.write(frame);
  };

  ctx.effect(() => {
    const disposeInjection = ctx.on("webserver/index-inject", (table) => {
      browserInjection.contribute(table);
    });

    const disposers = [
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/transport.js",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          const source = await fs.readFile(path.join(here, "transport.js"));
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "content-length": source.length,
          });
          res.end(req.method === "HEAD" ? undefined : source);
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/version",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          const identity = await readBridgeIdentity();
          if (req.method === "HEAD") {
            res.writeHead(200, { "cache-control": "no-store" }).end();
            return;
          }
          sendJson(res, 200, { ok: true, ...identity });
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/atmosphere.js",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          const source = await fs.readFile(path.join(here, "atmosphere.js"));
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "content-length": source.length,
          });
          res.end(req.method === "HEAD" ? undefined : source);
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/themes/bg-canvas.png",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          const filePath = canvasImagePath();
          if (!filePath) {
            res.writeHead(404).end();
            return;
          }
          const source = await fs.readFile(filePath);
          res.writeHead(200, {
            "content-type": filePath.endsWith(".webp") ? "image/webp" : "image/png",
            "cache-control": "public, max-age=86400",
            "content-length": source.length,
          });
          res.end(req.method === "HEAD" ? undefined : source);
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/themes/ice-frost.png",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          const filePath = iceFrostImagePath();
          if (!filePath) {
            res.writeHead(404).end();
            return;
          }
          const source = await fs.readFile(filePath);
          res.writeHead(200, {
            "content-type": "image/png",
            "cache-control": "public, max-age=86400",
            "content-length": source.length,
          });
          res.end(req.method === "HEAD" ? undefined : source);
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/client.js",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          // Keep one ordered client entry point: readability owns surface
          // preferences; client.js owns the media/transport lifecycle.
          const scripts = await Promise.all(["readability.js", "client.js"].map(
            (file) => fs.readFile(path.join(here, file)),
          ));
          const source = Buffer.concat([scripts[0], Buffer.from("\n"), scripts[1]]);
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "content-length": source.length,
          });
          res.end(req.method === "HEAD" ? undefined : source);
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/console.js",
        handler: async (req, res) => {
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
          }
          const source = await fs.readFile(path.join(here, "console.js"));
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "content-length": source.length,
          });
          res.end(req.method === "HEAD" ? undefined : source);
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/status",
        handler: (req, res) => ui.status(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/import",
        handler: (req, res) => ui.importFile(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/pick",
        handler: (req, res) => ui.pickMedia(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/apply-picked",
        handler: (req, res) => ui.applyPickedVideo(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/import-selected",
        handler: (req, res) => ui.importSelected(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/clear",
        handler: (req, res) => ui.clear(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/mode",
        handler: (req, res) => ui.mode(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/theme/use",
        handler: (req, res) => ui.useTheme(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/theme/delete",
        handler: (req, res) => ui.deleteTheme(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ui/preset",
        handler: (req, res) => ui.applyPreset(req, res),
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/events",
        handler: async (req, res) => {
          if (req.method !== "GET" || !isSameOrigin(req)) {
            res.writeHead(req.method === "GET" ? 403 : 405).end();
            return;
          }
          const url = new URL(req.url || "/", `http://${req.headers.host}`);
          const clientId = url.searchParams.get("clientId");
          if (!clientId || !/^[A-Za-z0-9._-]{8,80}$/.test(clientId)) {
            res.writeHead(400).end();
            return;
          }
          await modesReady;
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(": connected\n\n");
          clients.get(clientId)?.destroy();
          clients.set(clientId, res);
          clientStates.set(clientId, { render: null, mode: null });
          if (current) {
            res.write(`data: ${JSON.stringify({ type: "apply", ...current })}\n\n`);
          }
          res.write(`data: ${JSON.stringify({ type: "mode", ...modes })}\n\n`);
          ui.scheduleRestore();
          res.on("close", () => {
            if (clients.get(clientId) === res) {
              clients.delete(clientId);
              clientStates.delete(clientId);
            }
          });
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/apply",
        handler: async (req, res) => {
          if (req.method !== "POST") {
            res.writeHead(405).end();
            return;
          }
          if (!(await authorized(req, tokenFile))) {
            sendJson(res, 401, { ok: false, error: "未授权的请求。" });
            return;
          }
          await modesReady;
          const body = await readJson(req);
          if (!validApplyPayload(body)) {
            sendJson(res, 400, { ok: false, error: "背景载荷无效。" });
            return;
          }
          current = {
            generation: body.generation,
            media: body.media,
            imageUrl: body.media === "clear" ? null : body.imageUrl,
            videoUrl: body.media === "video" ? body.videoUrl : null,
            startAt: body.media === "video" ? body.startAt ?? null : null,
          };
          const atmosphere = normalizeAtmosphere(body.atmosphere);
          if (atmosphere) current.atmosphere = atmosphere;
          if (body.media === "clear") {
            modes.fish = false;
            await persistModes();
          }
          for (const state of clientStates.values()) state.render = null;
          broadcast({ type: "apply", ...current });
          if (body.media === "clear") broadcast({ type: "mode", ...modes });
          sendJson(res, 200, { ok: true });
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/mode",
        handler: async (req, res) => {
          if (req.method !== "POST") {
            res.writeHead(405).end();
            return;
          }
          if (!(await authorized(req, tokenFile))) {
            sendJson(res, 401, { ok: false, error: "未授权的请求。" });
            return;
          }
          await modesReady;
          const body = await readJson(req);
          const keys = Object.keys(body);
          if (
            keys.length === 0 ||
            keys.some((key) => !MODE_KEYS.includes(key)) ||
            ("fish" in body && typeof body.fish !== "boolean") ||
            ("muted" in body && typeof body.muted !== "boolean") ||
            ("tone" in body && !validTone(body.tone)) ||
            ("volume" in body && !validVolume(body.volume)) ||
            ("foregroundOnly" in body && typeof body.foregroundOnly !== "boolean") ||
            ("fit" in body && !DISPLAY_FIT_MODES.includes(body.fit)) ||
            ("align" in body && !DISPLAY_ALIGN_MODES.includes(body.align)) ||
            ("rotate" in body && !DISPLAY_ROTATE_STEPS.includes(Number(body.rotate)))
          ) {
            sendJson(res, 400, { ok: false, error: "显示模式载荷无效。" });
            return;
          }
          if (typeof body.fish === "boolean") modes.fish = body.fish;
          if (validTone(body.tone)) modes.tone = body.tone;
          if ("volume" in body) modes.volume = normalizeVolume(body.volume);
          if ("muted" in body) modes.muted = body.muted;
          if (typeof body.foregroundOnly === "boolean") {
            modes.foregroundOnly = body.foregroundOnly;
          }
          if (DISPLAY_FIT_MODES.includes(body.fit)) modes.fit = body.fit;
          if (DISPLAY_ALIGN_MODES.includes(body.align)) modes.align = body.align;
          if (DISPLAY_ROTATE_STEPS.includes(Number(body.rotate))) modes.rotate = Number(body.rotate);
          // Single-knob edits have to stay coherent, so the two audio controls
          // can never describe different things: 0% is silence (mute), an
          // audible level implies sound (unmute), and un-muting a 0% level would
          // be a no-op so it restores the default level instead. A payload that
          // sets both keys at once is the explicit "restore exact state" form
          // used when a new background re-applies the stored audio settings.
          // Only audio payloads run this: foregroundOnly (and the rest) are
          // orthogonal knobs and must never move the audio state as a side
          // effect.
          const touchesAudio = "volume" in body || "muted" in body;
          if (touchesAudio && !("volume" in body && "muted" in body)) {
            if ("volume" in body) modes.muted = modes.volume === 0;
            else if (modes.muted === false && modes.volume === 0) modes.volume = 100;
          }
          await persistModes();
          for (const state of clientStates.values()) state.mode = null;
          broadcast({ type: "mode", ...modes });
          sendJson(res, 200, { ok: true, modes: { ...modes } });
        },
      }),
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/status",
        handler: async (req, res) => {
          if (req.method !== "GET") {
            res.writeHead(405).end();
            return;
          }
          if (!(await authorized(req, tokenFile))) {
            sendJson(res, 401, { ok: false, error: "未授权的请求。" });
            return;
          }
          await modesReady;
          sendJson(res, 200, publicStatus(current, modes, clients, clientStates));
        },
      }),
      // Same-origin render/mode receipt from the injected browser client —
      // deliberately NOT gated by authorized()/tokenFile like /apply, /mode,
      // /status. Guarded by isSameOrigin() plus binding to a live SSE
      // session for the given clientId; clientId is a public correlation
      // id, not a secret.
      ctx.webServer.register({
        auth: "anonymous",
        kind: "exact",
        path: "/__beauticode/ack",
        handler: async (req, res) => {
          if (req.method !== "POST" || !isSameOrigin(req)) {
            res.writeHead(req.method === "POST" ? 403 : 405).end();
            return;
          }
          const body = await readJson(req);
          const state = clientStates.get(body.clientId);
          if (!clients.has(body.clientId) || !state) {
            sendJson(res, 400, { ok: false, error: "渲染回执无效。" });
            return;
          }
          if (body.kind === "render") {
            if (
              !current ||
              body.generation !== current.generation ||
              body.media !== current.media ||
              typeof body.ok !== "boolean" ||
              typeof body.visible !== "boolean" ||
              (body.videoReady != null && typeof body.videoReady !== "boolean")
            ) {
              sendJson(res, 400, { ok: false, error: "渲染回执无效。" });
              return;
            }
            let playback = null;
            if (body.playback?.hasVideo === true) {
              // volume is optional so a legacy client's receipt still validates.
              const reportedVolume = body.playback.volume;
              if (
                !Number.isFinite(body.playback.currentTime) ||
                !Number.isFinite(body.playback.duration) ||
                typeof body.playback.muted !== "boolean" ||
                typeof body.playback.paused !== "boolean" ||
                typeof body.playback.blocked !== "boolean" ||
                (reportedVolume != null && !validVolume(reportedVolume))
              ) {
                sendJson(res, 400, { ok: false, error: "播放状态回执无效。" });
                return;
              }
              playback = {
                currentTime: Math.max(0, body.playback.currentTime),
                duration: Math.max(0, body.playback.duration),
                hasVideo: true,
                muted: body.playback.muted,
                volume: reportedVolume == null ? null : normalizeVolume(reportedVolume),
                paused: body.playback.paused,
                blocked: body.playback.blocked,
              };
            }
            state.render = {
              generation: body.generation,
              media: body.media,
              ok: body.ok,
              visible: body.visible,
              error: typeof body.error === "string" ? body.error.slice(0, 300) : null,
              // Poster-first commits ack ok with videoReady=false while the
              // first frame still settles; absent means a legacy ready client.
              videoReady: body.media !== "video" || body.videoReady !== false,
              playback,
            };
          } else if (body.kind === "mode") {
            if (
              typeof body.fish !== "boolean" ||
              typeof body.muted !== "boolean" ||
              (body.volume != null && !validVolume(body.volume)) ||
              (body.foregroundOnly != null && typeof body.foregroundOnly !== "boolean") ||
              !validTone(body.tone) ||
              !["dark", "light"].includes(body.resolvedTone) ||
              typeof body.themeSynced !== "boolean" ||
              typeof body.blocked !== "boolean"
            ) {
              sendJson(res, 400, { ok: false, error: "显示模式回执无效。" });
              return;
            }
            state.mode = {
              fish: body.fish,
              muted: body.muted,
              volume: body.volume == null ? null : normalizeVolume(body.volume),
              foregroundOnly: body.foregroundOnly == null ? null : body.foregroundOnly === true,
              tone: body.tone,
              resolvedTone: body.resolvedTone,
              themeSynced: body.themeSynced,
              blocked: body.blocked,
            };
          } else {
            sendJson(res, 400, { ok: false, error: "回执类型无效。" });
            return;
          }
          sendJson(res, 200, { ok: true });
        },
      }),
    ];

    return () => {
      if (typeof disposeInjection === "function") disposeInjection();
      for (const dispose of disposers) dispose();
      for (const response of clients.values()) response.destroy();
      clients.clear();
      clientStates.clear();
      void ui.dispose();
    };
  }, "beauticode-bridge: routes and browser injection");
}
