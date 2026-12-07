(() => {
  "use strict";
  if (window.__beauticodeBridgeLoaded) return;
  if (globalThis.location?.protocol === "dsh-app:" && !globalThis.__beauticodeTransport) {
    throw new Error("beautiCode Desktop transport did not load.");
  }
  window.__beauticodeBridgeLoaded = true;
  window.__beauticodeBridgeVersion = 4;

  const clientId =
    globalThis.crypto?.randomUUID?.() ||
    `bc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const desiredModes = {
    fish: false,
    muted: true,
    tone: "auto",
    volume: 100,
    // 前台播放：打开后背景视频只在窗口可见且获得焦点时播放。
    foregroundOnly: false,
    // 壁纸布局：cover 铺满裁切 / contain 完整显示 / fill 拉伸 / tile 平铺 / center 居中
    fit: "cover",
    // 水平位置：left 靠左 / center 居中 / right 靠右（竖屏视频在 contain 下最明显）
    align: "center",
  };
  // 标题栏按钮的两个本地开关（只影响当前页面，不写宿主配置）：
  //   userPaused  —— 「暂停」：视频停在当前帧，壁纸仍在（图片/封面可见）。
  //   userHidden  —— 「关闭壁纸」：整个背景舞台隐藏，露出 DSH 原底色。
  // 二者合并进同一个"该不该播"的判定，所以任何播放路径都不会把它们绕过。
  const localState = { userPaused: false, userHidden: false };
  // `muted` stays the master switch (HTMLMediaElement.muted). `volume` is the
  // loudness used whenever sound is on, so unmuting restores the chosen level
  // instead of jumping back to full blast. Both travel together through
  // normalizeVolume()/applyVideoAudio() so a <video>'s audio state can never
  // drift between the mode path and the render path.
  function normalizeVolume(value) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 100;
  }
  function volumeRatio() {
    return normalizeVolume(desiredModes.volume) / 100;
  }
  // 前台播放保持期间后台一律不出声：任何播放（预热、应用新背景、续播）
  // 只要窗口不在前台就强制静音，回到前台由 syncPlaybackPolicy 恢复声音。
  function effectiveMuted() {
    return desiredModes.muted === true || playbackDeferredByPolicy();
  }
  function applyVideoAudio(video, muted = effectiveMuted()) {
    if (!(video instanceof HTMLVideoElement)) return;
    video.volume = volumeRatio();
    video.muted = Boolean(muted);
  }
  // 前台播放只看「窗口还在被使用」：可见 + 有焦点。visibilityState 必须一起
  // 看，因为最小化在 Chromium 里是 hidden 而不是 blur。
  function isWindowActive() {
    return document.visibilityState === "visible" && document.hasFocus() === true;
  }

  function playbackDeferredByPolicy() {
    // 用户手动关闭壁纸时同样视为"不该播"：舞台已隐藏，继续解码是纯耗电。
    if (localState.userHidden === true) return true;
    return desiredModes.foregroundOnly === true && !isWindowActive();
  }

  // 用户按了暂停/关了壁纸：任何路径（含 apply 预热、回前台续播）都不该开播。
  function playbackHeldByUser() {
    return localState.userPaused === true || localState.userHidden === true;
  }

  // A slot that has not presented its first frame is exempt from the hold: the
  // apply pipeline has to play the decoder warm-up once or the settle phase
  // would drop a video that never got the chance to start.
  function foregroundHoldActive() {
    return playbackDeferredByPolicy() && mountedCurrentSlot()?.dataset.bcVideoReady === "true";
  }

  // Single owner of the play/pause decision, driven by focus/visibility and by
  // the mode path. Everything else keeps calling playWithPreference() so an
  // apply transaction still runs untouched.
  // 后台硬静音：把所有已挂载的视频（含预热中的 candidate）一起静音/暂停。
  // syncPlaybackPolicy 只认「当前槽」的视频，而 apply 过程中 candidate 也在
  // 放，那是后台漏音的第二个来源。这里兜底扫一遍整个 stage。
  function silenceAllBackgroundVideos() {
    if (!playbackDeferredByPolicy() && !playbackHeldByUser()) return;
    const stage = document.getElementById("beauticode-bg-stage");
    for (const video of stage?.querySelectorAll?.("video") ?? []) {
      if (!(video instanceof HTMLVideoElement)) continue;
      // 静音是无条件的：后台任何声音都不许漏。
      video.muted = true;
      // 但暂停只针对已就绪的视频。预热中的视频必须（静音）继续跑完首帧：
      // settle 阶段靠 presented frame 判定成功，把它暂停会让 60s 超时把
      // 视频销毁，壁纸从此只剩封面、永不播放。静音的预热本身不出声，
      // 不构成漏音。
      const slot = video.closest?.(".beauticode-media-slot");
      const ready = slot?.dataset?.bcVideoReady === "true";
      if (ready && !video.paused) {
        try {
          video.pause();
        } catch {
          /* 已分离的元素 */
        }
      }
    }
  }

  function syncPlaybackPolicy() {
    silenceAllBackgroundVideos();
    const video = activeVideo();
    if (!(video instanceof HTMLVideoElement)) return;
    if (playbackHeldByUser()) {
      if (!video.paused) {
        try {
          video.pause();
        } catch {
          /* 已分离 */
        }
      }
      return;
    }
    if (foregroundHoldActive()) {
      if (!video.paused) video.pause();
      return;
    }
    // 回到前台先恢复用户选择的声音（后台播放会被策略静音），再按需续播。
    applyVideoAudio(video);
    if (video.paused) {
      void (async () => {
        try {
          playbackBlocked = await playWithPreference(video);
        } catch {
          playbackBlocked = desiredModes.muted === false;
        }
      })();
    }
  }
  // The DSH host owns a hard 10-second verification boundary. Keep the browser
  // transaction inside it so failures remain phase-specific instead of turning
  // into a generic host timeout.
  const CLIENT_APPLY_DEADLINE_MS = 8_000;
  const IMAGE_LOAD_TIMEOUT_MS = CLIENT_APPLY_DEADLINE_MS;
  const IMAGE_ATTEMPT_TIMEOUT_MS = 3_000;
  const IMAGE_MAX_ATTEMPTS = 2;
  const VIDEO_STARTUP_TIMEOUT_MS = CLIENT_APPLY_DEADLINE_MS;
  const VIDEO_PROBE_TIMEOUT_MS = 2_000;
  // Phase-one playback acceptance window. A muted play() that is still pending
  // after this only means the decoder is warming; the settle phase owns it.
  const PLAY_ACCEPT_TIMEOUT_MS = 1_500;
  // Phase-two budget for the committed video to present its first frame. It is
  // deliberately far beyond any host deadline: a poster already committed, so
  // slow first frames upgrade in place instead of failing the transaction.
  const VIDEO_SETTLE_TIMEOUT_MS = 60_000;
  const DSH_STRUCTURE_TIMEOUT_MS = CLIENT_APPLY_DEADLINE_MS;
  const FRAME_FALLBACK_MS = 120;
  const VIDEO_FIRST_FRAME_PROGRESS_SEC = 0.03;
  const VIDEO_STABLE_FRAMES = 3;
  const VIDEO_STABLE_PROGRESS_SEC = 0.18;
  const CROSSFADE_MS = 180;
  // A 1486-byte H.264 black frame (faststart). Playing it once on init makes
  // Chromium build its media pipeline before the user's first real import.
  const WARMUP_VIDEO_DATA_URI = `data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMQbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAH0AAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjp0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAH0AAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAB9AAAAAAABAAAAAAGybWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABXW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAR1zdGJsAAAAuXN0c2QAAAAAAAAAAQAAAKlhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAL2F2Y0MBQsAN/+EAF2dCwA3ZBCbARAAAAwAEAAADAEA8UKkgAQAFaMuDyyAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAACjgAAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAQAACAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAACjgAAAAEAAAAUc3RjbwAAAAAAAAABAAADQAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAyAAAACGZyZWUAAAKWbWRhdAAAAnAGBf//bNxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjMgMDQ4MGNiMCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHl6ZT0weDE6MHgxMTEgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0yIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49OCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDBAIAAAAAWZYiEDvJigAC+/JycnXXXXXXXXXXXXg==`;
  let activePayload = null;
  let committedPayload = null;
  let renderPhase = "idle";
  let playbackBlocked = false;
  let currentSlot = null;
  let applyController = null;
  let videoSettleController = null;
  const systemDarkMedia = globalThis.matchMedia?.("(prefers-color-scheme: dark)") ?? null;
  const reducedMotionMedia =
    globalThis.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
  let themeSyncQueued = false;

  const style = document.createElement("style");
  style.dataset.beauticodeBridge = "true";
  style.textContent = `
html[data-bc-active="true"],html[data-bc-active="true"] body{background:transparent!important}
/* Every surface DSH ships opaque is re-expressed as its own static palette
   color at an alpha tier, so the whole UI is one translucent material instead
   of a few translucent panels around solid blocks.

   TWO region knobs drive the interface: --bc-rail-mix paints the left rail
   (menu column plus the 工作区会话目录), --bc-chat-mix paints the conversation
   area. readability.js writes both from their sliders. The two names below
   survive so the token list still reads as "chrome" vs "transcript content";
   each resolves to its region's value.

   History: the rail used to be pinned at 36% while --dsw-alias-bg-base was a
   hardcoded 10%, so the sides drifted apart. They were then unified under one
   --bc-ui-mix, and now — the user asking to dial the two regions separately —
   that knob is split in two. Tier colours stay as the depth cue; only the
   alpha moved under the knobs.

   Ownership: --dsw-specific-sidebar-fill (and the _sidebarCol override further
   down) read the RAIL pair — that token paints only the sidebar column and
   frame chrome. --dsw-alias-bg-base and --dsw-specific-input-major read the
   CHAT pair: bg-base is the conversation background and input-major feeds the
   composer, question, approval and settings cards across many DSH packages.
   --bc-surface-mix tiers follow the rail (they are chrome: menus, tooltips,
   toasts, floating buttons), --bc-content-mix tiers follow chat (bubble and
   markdown surfaces). On Windows-style titlebars the frame sits on
   --dsw-specific-sidebar-fill while centerCol paints bg-base, so rail ≠ chat
   still renders coherently there. */
html[data-bc-active="true"] body{
  --bc-surface-mix:var(--bc-rail-mix,20%);
  --bc-content-mix:var(--bc-chat-mix,20%);
  --dsw-alias-bg-base:color-mix(in srgb,#11141b var(--bc-chat-mix,20%),transparent);
  --dsw-specific-sidebar-fill:rgb(17 20 27 / var(--bc-rail-mix,20%));
  --dsw-alias-bg-layer-1:color-mix(in srgb,#1a1e27 var(--bc-chat-mix,20%),transparent);
  --dsw-alias-bg-layer-2:color-mix(in srgb,#232833 var(--bc-chat-mix,20%),transparent);
  --dsw-alias-bg-overlay:color-mix(in srgb,#11141b var(--bc-chat-mix,20%),transparent);
  --dsw-specific-input-major:var(--dsw-alias-bg-base);
  --dsw-alias-bg-layer-3:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-surface-mix),transparent);
  --dsw-specific-tip:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-surface-mix),transparent);
  --dsw-alias-bg-module-platform:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-surface-mix),transparent);
  --dsw-specific-selector:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-surface-mix),transparent);
  --dsw-alias-interactive-bg-hover-solid:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-surface-mix),transparent);
  --dsw-alias-tooltip-bg:color-mix(in srgb,var(--dsw-static-neutral-bluish-750) var(--bc-surface-mix),transparent);
  --dsw-alias-toast-bg:color-mix(in srgb,var(--dsw-static-neutral-bluish-750) var(--bc-surface-mix),transparent);
  --dsw-alias-button-floating-fill:color-mix(in srgb,var(--dsw-static-neutral-bluish-850) var(--bc-surface-mix),transparent);
  /* 凸起按钮直接复用输入框的填充色：输入框（[data-composer-card]）在
     readability.js 里被映射为 --bc-composer-fill（独立旋钮，默认 100%），
     侧栏不在那个作用域内，所以这里直接引用该变量而不是 input-major。
     悬停叠一点文字色，随明暗自动变亮/变深。 */
  --dsw-alias-button-elevated-fill:var(--bc-composer-fill);
  --dsw-alias-button-floating-hover:color-mix(in srgb,var(--bc-composer-fill) 92%,var(--dsw-alias-label-primary));
  --dsw-specific-bubble:color-mix(in srgb,var(--dsw-static-neutral-bluish-850) var(--bc-content-mix),transparent);
  --dsw-specific-bubble-highlight:color-mix(in srgb,var(--dsw-static-neutral-bluish-750) var(--bc-content-mix),transparent);
  --dsw-alias-state-warn-tertiary:color-mix(in srgb,var(--dsw-static-amber-900) var(--bc-content-mix),transparent);
  --dsw-alias-state-success-tertiary:color-mix(in srgb,var(--dsw-static-green-900) var(--bc-content-mix),transparent);
  --dsw-alias-state-business-tertiary:color-mix(in srgb,var(--dsw-static-deepseek-800) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-block:color-mix(in srgb,var(--dsw-static-neutral-bluish-900) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-block-banner:color-mix(in srgb,var(--dsw-static-neutral-bluish-850) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-inline-code:color-mix(in srgb,var(--dsw-static-neutral-800) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-tag:color-mix(in srgb,var(--dsw-static-neutral-bluish-850) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-citation:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-placeholder:color-mix(in srgb,var(--dsw-static-neutral-bluish-850) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-segment-selected:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-segment-unselected:color-mix(in srgb,var(--dsw-static-neutral-bluish-900) var(--bc-content-mix),transparent);
  /* diff 行底色：跟随会话区（chat 旋钮）抬一档，保底 20% 让增删配色仍可辨认 */
  --dsw-alias-file-diff-added-bg:color-mix(in srgb,rgb(31 49 36) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
  --dsw-alias-file-diff-added-gutter:color-mix(in srgb,rgb(19 32 22) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
  --dsw-alias-file-diff-deleted-bg:color-mix(in srgb,rgb(60 31 27) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
  --dsw-alias-file-diff-deleted-gutter:color-mix(in srgb,rgb(40 19 14) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
}
html[data-bc-resolved-tone="light"][data-bc-active="true"] body{
  --dsw-alias-bg-base:color-mix(in srgb,#f8fafc var(--bc-chat-mix,20%),transparent);
  --dsw-specific-sidebar-fill:rgb(248 250 252 / var(--bc-rail-mix,20%));
  --dsw-alias-bg-layer-1:color-mix(in srgb,#fff var(--bc-chat-mix,20%),transparent);
  --dsw-alias-bg-layer-2:color-mix(in srgb,#f8fafc var(--bc-chat-mix,20%),transparent);
  --dsw-alias-bg-overlay:color-mix(in srgb,#fff var(--bc-chat-mix,20%),transparent);
  --dsw-alias-bg-layer-3:color-mix(in srgb,var(--dsw-static-neutral-bluish-00) var(--bc-surface-mix),transparent);
  --dsw-specific-tip:color-mix(in srgb,var(--dsw-static-neutral-bluish-60) var(--bc-surface-mix),transparent);
  --dsw-alias-bg-module-platform:color-mix(in srgb,var(--dsw-static-neutral-bluish-60) var(--bc-surface-mix),transparent);
  --dsw-specific-selector:color-mix(in srgb,var(--dsw-static-neutral-bluish-60) var(--bc-surface-mix),transparent);
  --dsw-alias-interactive-bg-hover-solid:color-mix(in srgb,var(--dsw-static-neutral-bluish-75) var(--bc-surface-mix),transparent);
  --dsw-alias-tooltip-bg:color-mix(in srgb,var(--dsw-static-neutral-bluish-850) var(--bc-surface-mix),transparent);
  --dsw-alias-toast-bg:color-mix(in srgb,var(--dsw-static-neutral-bluish-800) var(--bc-surface-mix),transparent);
  --dsw-alias-button-floating-fill:color-mix(in srgb,var(--dsw-static-neutral-bluish-00) var(--bc-surface-mix),transparent);
  --dsw-alias-button-elevated-fill:var(--bc-composer-fill);
  --dsw-alias-button-floating-hover:color-mix(in srgb,var(--bc-composer-fill) 92%,var(--dsw-alias-label-primary));
  --dsw-specific-bubble:color-mix(in srgb,var(--dsw-static-deepseek-50) var(--bc-content-mix),transparent);
  --dsw-specific-bubble-highlight:color-mix(in srgb,var(--dsw-static-deepseek-200) var(--bc-content-mix),transparent);
  --dsw-alias-state-warn-tertiary:color-mix(in srgb,var(--dsw-static-amber-100) var(--bc-content-mix),transparent);
  --dsw-alias-state-success-tertiary:color-mix(in srgb,var(--dsw-static-green-100) var(--bc-content-mix),transparent);
  --dsw-alias-state-business-tertiary:color-mix(in srgb,var(--dsw-static-deepseek-100) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-block:color-mix(in srgb,var(--dsw-static-neutral-bluish-50) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-block-banner:color-mix(in srgb,var(--dsw-static-neutral-bluish-50) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-inline-code:color-mix(in srgb,var(--dsw-static-neutral-50) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-tag:color-mix(in srgb,var(--dsw-static-neutral-bluish-75) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-citation:color-mix(in srgb,var(--dsw-static-neutral-bluish-100) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-placeholder:color-mix(in srgb,var(--dsw-static-neutral-bluish-60) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-segment-selected:color-mix(in srgb,var(--dsw-static-neutral-bluish-00) var(--bc-content-mix),transparent);
  --dsw-alias-markdown-code-segment-unselected:color-mix(in srgb,var(--dsw-static-neutral-bluish-75) var(--bc-content-mix),transparent);
  --dsw-alias-file-diff-added-bg:color-mix(in srgb,rgb(230 244 231) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
  --dsw-alias-file-diff-added-gutter:color-mix(in srgb,rgb(237 247 237) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
  --dsw-alias-file-diff-deleted-bg:color-mix(in srgb,rgb(252 230 226) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
  --dsw-alias-file-diff-deleted-gutter:color-mix(in srgb,rgb(253 236 233) min(100%,calc(var(--bc-chat-mix,20%) + 20%)),transparent);
}
/* The cards listed under 本轮文件改动 (the deliverables grid) do not read an
   alias token: the module root derives its own --deliverable-fill /
   --deliverable-hover pair from the static palette, so no body-level override
   reaches them. Declaring the pair on the card element itself wins over the
   value it would otherwise inherit from that root. */
html[data-bc-active="true"] [data-presented-file]{
  --deliverable-fill:color-mix(in srgb,var(--dsw-static-neutral-850) var(--bc-content-mix),transparent);
  --deliverable-hover:color-mix(in srgb,var(--dsw-static-neutral-800) var(--bc-content-mix),transparent);
}
html[data-bc-resolved-tone="light"][data-bc-active="true"] [data-presented-file]{
  --deliverable-fill:color-mix(in srgb,var(--dsw-static-neutral-50) var(--bc-content-mix),transparent);
  --deliverable-hover:color-mix(in srgb,var(--dsw-static-neutral-100) var(--bc-content-mix),transparent);
}
/* The macOS sidebar COLUMN — the panel behind the 工作区会话目录 — does not
   read a token on darwin at all. DSH hard-wires it as
     linear-gradient(to bottom,#7a9bf01a,#7a9bf000 35%,#8f89b800 68%,#8f89b817),
     color-mix(in srgb, color-mix(in srgb,var(--dsw-specific-sidebar-fill) 97%,#7a9bf0) 40%, transparent)
   and, under the dark theme, the same gradient at .14/.12 over
     color-mix(in srgb,var(--dsw-specific-sidebar-fill) 50%, transparent).
   The sidebar root itself is background:0 0 on darwin, so this column IS the
   surface the session list sits on. Two hidden multipliers (0.97x0.40 ~ 0.39
   in light, 0.50 in dark) plus a fixed 7-10% blue/purple tint sat between the
   slider and the pixels, so the 工作区会话目录 never followed the opacity
   sliders and never matched the conversation area. All of it goes through
   --bc-rail-mix now.

   The selector matches the module's LOCAL class name (_sidebarCol), not its
   build hash: DSH renames the hash (_6Qf49G_ today) per build while the local
   name comes from AppFrame.module.css and is stable. !important is required
   because the rules being beaten are the [data-platform=darwin], the
   [data-ds-dark-theme] and the @media (prefers-reduced-transparency:reduce)
   variants, and none of those can be out-specified by a portable selector.
   The column reads --dsw-specific-sidebar-fill — the RAIL token — not
   --dsw-alias-bg-base, so the 左侧栏 slider owns it, not 会话区. */
html[data-bc-active="true"] [class*="_sidebarCol"]{background:var(--dsw-specific-sidebar-fill)!important}
/* DSH renders the dropdown menus through --dsw-specific-menu, which it defines
   as var(--dsw-alias-bg-layer-3), so the layer override above already carries
   them onto the same tier. */
/* The phase boost that used to live here (chrome to 86%, transcript content to
   72%, and the base tiers to .42/.72/.80/.86 while a conversation was active)
   is gone on purpose. It hard-coded a second, higher pair of alphas, which is
   exactly the "the two sides disagree" complaint the 界面不透明度 slider
   answers — and a slider that is not the value you see is worse than no slider.
   The knob is now authoritative in every phase. Raise it, or use 背景阴影 to
   dim the wallpaper, when a busy backdrop starts eating the text. */
#beauticode-bg-stage{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none;background:#11141b}
#beauticode-bg-stage::after{content:"";position:absolute;inset:0;z-index:3;background:transparent;pointer-events:none}
html[data-bc-resolved-tone="light"] #beauticode-bg-stage{background:#f8fafc}
/* The background shadow defaults to zero, so the wallpaper keeps its own
   brightness until someone moves the 背景阴影 slider — that writes --bc-dim and
   takes over through the data-bc-dim-user rules below. */
html[data-bc-active="true"]:has(#root [data-phase="active"]) #beauticode-bg-stage::after,
html[data-bc-active="true"]:has(#root [data-phase="settling"]) #beauticode-bg-stage::after{background:rgba(0,0,0,0)}
html[data-bc-resolved-tone="light"][data-bc-active="true"]:has(#root [data-phase="active"]) #beauticode-bg-stage::after,
html[data-bc-resolved-tone="light"][data-bc-active="true"]:has(#root [data-phase="settling"]) #beauticode-bg-stage::after{background:rgba(255,255,255,0)}
/* data-bc-dim-user still owns the wallpaper shadow below (#beauticode-bg-stage
   ::after). It used to re-hard-code the surface tiers too; those blocks are
   gone, because the knob already states the one true alpha and re-stating 36% /
   .10 here would silently override a dragged slider. */
html[data-bc-dim-user="true"][data-bc-active="true"] #beauticode-bg-stage::after{background:rgba(0,0,0,var(--bc-dim))!important}
html[data-bc-resolved-tone="light"][data-bc-dim-user="true"][data-bc-active="true"] #beauticode-bg-stage::after{background:rgba(255,255,255,var(--bc-dim))!important}
html[data-bc-fish="true"] #beauticode-bg-stage::after{background:transparent!important}
#beauticode-bg-stage .beauticode-media-slot{position:absolute;inset:0;z-index:0;opacity:1;overflow:hidden;pointer-events:none;transition:opacity ${CROSSFADE_MS}ms ease;will-change:opacity}
#beauticode-bg-stage .beauticode-media-slot[data-bc-role="current"]{z-index:1;opacity:1}
#beauticode-bg-stage .beauticode-media-slot[data-bc-role="candidate"]{z-index:2;opacity:1}
#beauticode-bg-stage[data-bc-empty="true"] .beauticode-media-slot[data-bc-role="candidate"]{z-index:1}
#beauticode-bg-stage[data-bc-transitioning="true"] .beauticode-media-slot[data-bc-role="current"]{opacity:0}
#beauticode-bg-stage[data-bc-transitioning="true"] .beauticode-media-slot[data-bc-role="candidate"]{opacity:1}
#beauticode-bg-stage .beauticode-media-slot img,#beauticode-bg-stage .beauticode-media-slot video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;transition:opacity 120ms ease}
/* 壁纸布局：fit 由设置面板写入 html[data-bc-fit]，默认 cover 保持原行为 */
html[data-bc-fit="contain"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-fit="contain"] #beauticode-bg-stage .beauticode-media-slot video{object-fit:contain}
html[data-bc-fit="fill"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-fit="fill"] #beauticode-bg-stage .beauticode-media-slot video{object-fit:fill}
html[data-bc-fit="center"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-fit="center"] #beauticode-bg-stage .beauticode-media-slot video{object-fit:none;object-position:center}
/* 水平位置：用 object-position 控制留边时画面的落位，竖屏视频/竖图在 contain、
   center 下最明显。规则必须排在上面 center 之后——两者特异性相同，靠顺序取胜。 */
html[data-bc-fit-align="left"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-fit-align="left"] #beauticode-bg-stage .beauticode-media-slot video{object-position:left center}
html[data-bc-fit-align="right"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-fit-align="right"] #beauticode-bg-stage .beauticode-media-slot video{object-position:right center}
/* tile：<img> 不能重复，隐藏它，由舞台的 background-repeat 负责平铺 */
html[data-bc-fit-tile="true"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-fit-tile="true"] #beauticode-bg-stage .beauticode-media-slot video{visibility:hidden}
#beauticode-bg-stage .beauticode-media-slot img{z-index:2;opacity:1}
/* Keep cold candidate video paintable. Chromium may defer decoding media that
   is nearly transparent, which deadlocks the first-frame gate. The poster
   covers it until data-bc-video-ready is committed. */
#beauticode-bg-stage .beauticode-media-slot video{z-index:1;opacity:1}
#beauticode-bg-stage .beauticode-media-slot[data-bc-video-ready="true"] img{opacity:0}
#beauticode-bg-stage .beauticode-media-slot[data-bc-video-ready="true"] video{opacity:1}
/* Background blur (磨砂). Applied to the background media element itself with a
   plain CSS filter, never to the stage or the app:

     - no backdrop-filter  -> no containing block, so settings dialog and every
                              fixed/absolute control keeps its position
     - no extra DOM node   -> nothing to stack, nothing to isolate

   The media is NOT scaled: an earlier revision grew it slightly to hide the soft
   border a blur leaves at the viewport edge, but a growing picture is a worse
   artefact than the soft edge, so the picture keeps its framing. */
html[data-bc-bg-blur="true"] #beauticode-bg-stage .beauticode-media-slot img,
html[data-bc-bg-blur="true"] #beauticode-bg-stage .beauticode-media-slot video{
  filter:blur(var(--bc-bg-blur,0px));
}
@media (prefers-reduced-motion:reduce){#beauticode-bg-stage .beauticode-media-slot,#beauticode-bg-stage .beauticode-media-slot img,#beauticode-bg-stage .beauticode-media-slot video{transition:none!important}}
html[data-bc-active="true"] #root{position:relative;z-index:1;background:transparent!important}
/* Preserve DSH's native fading scroll bodies; hiding them causes the
   ResizeObserver to alternate content between visible and zero height (#87). */
html[data-bc-fish="true"] #root{opacity:0!important;visibility:hidden!important;pointer-events:none!important}
/* 标题栏视频进度条：挂在会话头部右侧角槽（稳定属性
   [data-conversation-header-corner]），仅有壁纸视频时出现。 */
.beauticode-progress{align-items:center;gap:8px;display:flex;margin-right:16px}
.beauticode-progress-label{color:var(--dsw-alias-label-secondary,var(--dsw-static-neutral-bluish-500,#8b93a3));font-size:12px;font-variant-numeric:tabular-nums;line-height:16px;white-space:nowrap}
.beauticode-progress input[type=range]{accent-color:var(--dsw-alias-state-business-primary,#4c6ef5);cursor:pointer;height:14px;margin:0;width:150px}
/* 标题栏的两个壁纸按钮（进度条左侧暂停、右侧开关）：
   复用 DSH 的语义色，24px 热区保证触控板也点得住，不改头部布局。 */
.beauticode-progress button{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:0 0;color:var(--dsw-alias-label-secondary,var(--dsw-static-neutral-bluish-500,#8b93a3))}
.beauticode-progress button:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.beauticode-progress button:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.beauticode-progress button svg{width:14px;height:14px;display:block;pointer-events:none}
/* 标题栏「选择背景视频」浮层：fixed 定位，避开头部容器的 overflow 裁剪。
   列表来自已记住的本地目录；点一项立即切换，不复制、不存主题。 */
.beauticode-picker{position:fixed;z-index:2147483000;width:300px;max-height:360px;display:flex;flex-direction:column;padding:8px;box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 12px 32px rgba(0,0,0,.18);font-size:12px;color:var(--dsw-alias-label-primary,#111)}
.beauticode-picker[hidden]{display:none}
.beauticode-picker-head{display:flex;align-items:center;gap:6px;padding:2px 2px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
.beauticode-picker-title{flex:1;font-weight:600;font-size:12px;color:var(--dsw-alias-label-primary,#111)}
.beauticode-picker-head button{cursor:pointer;border:0;border-radius:6px;background:0 0;padding:4px 6px;font-size:12px;color:var(--dsw-alias-label-secondary,#5b6472);white-space:nowrap}
.beauticode-picker-head button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#111)}
.beauticode-picker-list{overflow:auto;padding:4px 0;display:flex;flex-direction:column;gap:1px}
.beauticode-picker-item{display:flex;align-items:center;gap:6px;width:100%;padding:6px 8px;border:0;border-radius:6px;background:0 0;cursor:pointer;text-align:left;font-size:12px;color:var(--dsw-alias-label-primary,#111)}
.beauticode-picker-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.beauticode-picker-item[aria-selected="true"]{background:var(--dsw-alias-interactive-bg-selected,rgba(76,110,245,.12));font-weight:600}
.beauticode-picker-item:disabled{opacity:.5;cursor:default}
.beauticode-picker-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beauticode-picker-meta{margin-left:auto;flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary,#8b93a3);font-variant-numeric:tabular-nums}
.beauticode-picker-empty{padding:16px 8px;text-align:center;color:var(--dsw-alias-label-secondary,#5b6472);line-height:1.6}
.beauticode-picker-empty[hidden]{display:none}
.beauticode-toast{position:fixed;z-index:2147483001;right:24px;bottom:24px;max-width:320px;padding:8px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,#111)}
/* 用户手动关闭壁纸：整块背景舞台隐藏，露出 DSH 原底色。
   用 visibility+opacity 而不是 display:none —— 舞台留着，视频还能原地恢复，
   不必重新 apply 一遍。 */
html[data-bc-user-hidden="true"] #beauticode-bg-stage{opacity:0!important;visibility:hidden!important}
`;
  document.head.append(style);

  const DIM_STORAGE_KEY = "beauticode-dim";
  let userDim = null;

  function clampDim(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) return null;
    return n;
  }

  function readStoredDim() {
    try {
      const raw = globalThis.localStorage?.getItem(DIM_STORAGE_KEY);
      if (raw == null || raw === "") return null;
      return clampDim(raw);
    } catch {
      return null;
    }
  }

  function writeStoredDim(value) {
    try {
      if (value == null) globalThis.localStorage?.removeItem(DIM_STORAGE_KEY);
      else globalThis.localStorage?.setItem(DIM_STORAGE_KEY, String(value));
    } catch {
      /* private mode / quota */
    }
  }

  function applyUserDim(value) {
    const root = document.documentElement;
    if (value == null) {
      delete root.dataset.bcDimUser;
      root.removeAttribute("data-bc-dim-user");
      root.style.removeProperty?.("--bc-dim");
      return null;
    }
    root.dataset.bcDimUser = "true";
    root.style.setProperty?.("--bc-dim", String(value));
    return value;
  }

  function getUserDim() {
    return userDim;
  }

  function setUserDim(value) {
    const next = clampDim(value);
    if (next == null) return userDim;
    userDim = next;
    writeStoredDim(next);
    applyUserDim(next);
    return next;
  }

  function clearUserDim() {
    userDim = null;
    writeStoredDim(null);
    applyUserDim(null);
    return null;
  }

  userDim = readStoredDim();
  if (userDim != null) applyUserDim(userDim);
  globalThis.BeauticodeBackgroundDim = {
    get: getUserDim,
    set: setUserDim,
    clear: clearUserDim,
  };


  // ---------------------------------------------------------------------------
  // Background blur (磨砂程度, 0-100%).
  //
  // Publishes a percentage and writes two things on <html>: the --bc-bg-blur
  // length the stylesheet applies to the media, and a data attribute so the rule
  // only matches while the value is above zero. 0% therefore means "no rule
  // matches at all", which is exactly the previous appearance.
  // ---------------------------------------------------------------------------
  const BG_BLUR_KEY = "beauticode-bg-blur";
  // 100% on the slider maps to this radius. Chosen from the rendered result:
  // the previous 30px cap was already heavy at 30%, so 9px is the new ceiling.
  const BG_BLUR_MAX_PX = 9;
  let bgBlurPercent = 0;

  function clampBlurPercent(value) {
    if (value == null || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(100, Math.max(0, Math.round(n)));
  }

  function applyBgBlur() {
    const root = document.documentElement;
    if (!root?.dataset || !root.style) return;
    const setVar = typeof root.style.setProperty === "function"
      ? root.style.setProperty.bind(root.style)
      : null;
    const px = (bgBlurPercent / 100) * BG_BLUR_MAX_PX;
    setVar?.("--bc-bg-blur", `${px.toFixed(2)}px`);
    if (bgBlurPercent > 0) root.dataset.bcBgBlur = "true";
    else if (root.dataset) delete root.dataset.bcBgBlur;
  }

  function getBgBlur() {
    return bgBlurPercent;
  }

  function setBgBlur(value) {
    const percent = clampBlurPercent(value);
    if (percent == null) return bgBlurPercent;
    bgBlurPercent = percent;
    try {
      globalThis.localStorage?.setItem(BG_BLUR_KEY, String(percent));
    } catch {
      /* private mode / quota */
    }
    applyBgBlur();
    return percent;
  }

  try {
    const stored = clampBlurPercent(globalThis.localStorage?.getItem(BG_BLUR_KEY));
    if (stored != null) bgBlurPercent = stored;
  } catch {
    /* private mode */
  }
  globalThis.BeauticodeBackgroundBlur = { get: getBgBlur, set: setBgBlur };
  try {
    applyBgBlur();
  } catch {
    /* a cosmetic extra must never take the background down with it */
  }

  // Chromium builds its media stack lazily; the first <video> of a fresh
  // profile pays decoder/GPU/audio init inside the first import's verify
  // deadline. One muted playback of the bundled frame pays that cost early.
  // Everything is best-effort: a warmup failure must never affect the page.
  function warmUpMediaStack() {
    try {
      const mount = document.documentElement;
      if (typeof mount?.append !== "function") return;
      if (mount.dataset.bcMediaWarmup === "done") return;
      mount.dataset.bcMediaWarmup = "running";
      const video = document.createElement("video");
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        try {
          video.removeAttribute("src");
          video.load();
        } catch {}
        video.remove?.();
        mount.dataset.bcMediaWarmup = "done";
      };
      const timer = setTimeout(cleanup, 15_000);
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.setAttribute?.("muted", "");
      video.setAttribute?.("disablepictureinpicture", "");
      video.setAttribute?.("aria-hidden", "true");
      video.tabIndex = -1;
      // Nearly transparent or hidden media can be decode-deferred (see the
      // first-frame fix); a 4x4 fully painted square under every layer is
      // imperceptible while remaining decodable.
      video.style.cssText =
        "position:fixed;left:0;top:0;width:4px;height:4px;opacity:1;pointer-events:none;z-index:-2147483647;border:0;margin:0;padding:0";
      video.addEventListener?.("ended", cleanup, { once: true });
      video.addEventListener?.("error", cleanup, { once: true });
      video.src = WARMUP_VIDEO_DATA_URI;
      mount.append(video);
      const playback = video.play?.();
      playback?.catch?.(() => {});
    } catch {
      try {
        document.documentElement.dataset.bcMediaWarmup = "done";
      } catch {}
    }
  }
  warmUpMediaStack();

  function dshAppearance() {
    const body = document.body;
    if (body?.hasAttribute("data-ds-dark-theme")) return "dark";
    const scheme = document.documentElement.style.colorScheme;
    if (scheme === "dark" || scheme === "light") return scheme;
    return systemDarkMedia?.matches ? "dark" : "light";
  }

  function resolvedTone() {
    return dshAppearance();
  }

  function isDshThemeSynced(tone = resolvedTone()) {
    return document.documentElement.dataset.bcResolvedTone === tone;
  }

  function syncDshTheme() {
    const tone = resolvedTone();
    document.documentElement.dataset.bcResolvedTone = tone;
    // Windows 标题栏（最小化/最大化/关闭）的底色由 preload 用 canvas 读取
    // --dsw-specific-sidebar-fill，再经 IPC 交给 setTitleBarOverlay。preload 只观察
    // body 的 style / data-ds-dark-theme、html 的 lang、head 的变化；本插件改的是
    // html 上的 data-bc-*，不在监听范围内，所以切壁纸/换色调后标题栏会停在旧颜色。
    // 这里点一下 body.style 让 preload 重新采样一次；本插件的 themeObserver 不监听
    // body.style（只监听 data-ds-dark-theme），因此不会形成回环。
    if (document.body) {
      document.body.style.setProperty("--bc-overlay-sync", String(Date.now()));
    }
    return isDshThemeSynced(tone);
  }

  // 兜底：切壁纸、换色调、进出画窗模式都会改 html 上的 data-bc-*，而 preload 的
  // 观察器只认 body 的 style / data-ds-dark-theme、html 的 lang、head，看不到这些。
  // 这里统一补一次采样，避免标题栏停在上一张图的颜色（画窗模式尤其容易漏）。
  const overlaySyncObserver = new MutationObserver(() => {
    if (document.body) {
      document.body.style.setProperty("--bc-overlay-sync", String(Date.now()));
    }
  });
  overlaySyncObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      "data-bc-active",
      "data-bc-resolved-tone",
      "data-bc-gallery",
      "data-bc-dim-user",
    ],
  });

  function scheduleDshThemeSync() {
    if (themeSyncQueued) return;
    themeSyncQueued = true;
    queueMicrotask(() => {
      themeSyncQueued = false;
      syncDshTheme();
    });
  }

  const themeObserver = new MutationObserver(scheduleDshThemeSync);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });
  if (document.body) {
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["data-ds-dark-theme"],
    });
  }
  systemDarkMedia?.addEventListener("change", () => {
    if (desiredModes.tone === "auto") {
      syncDshTheme();
      void acknowledgeMode().catch(() => {});
    }
  });
  syncDshTheme();

  function stage() {
    let node = document.getElementById("beauticode-bg-stage");
    if (!node) {
      node = document.createElement("div");
      node.id = "beauticode-bg-stage";
      document.body.prepend(node);
    }
    return node;
  }

  /**
   * Fail closed on DSH DOM drift: the injected CSS depends on `#root`.
   * If the shell no longer exposes it, report a clear error through the
   * render ack instead of silently painting a broken page.
   */
  function dshStructureIssue() {
    if (!document.getElementById("root")) {
      return "DSH 页面结构不兼容：未找到 #root。";
    }
    return null;
  }

  function waitForDshStructure(signal, timeoutMs = DSH_STRUCTURE_TIMEOUT_MS) {
    if (!dshStructureIssue()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const startedAt = performance.now();
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        signal?.removeEventListener?.("abort", aborted);
        if (error) reject(error);
        else resolve();
      };
      const aborted = () => finish(abortError());
      const timer = setInterval(() => {
        const issue = dshStructureIssue();
        if (!issue) {
          finish();
        } else if (performance.now() - startedAt >= timeoutMs) {
          finish(new Error(issue));
        }
      }, 50);
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  function mountedCurrentSlot() {
    const node = document.getElementById("beauticode-bg-stage");
    if (
      !currentSlot ||
      currentSlot.isConnected !== true ||
      currentSlot.parentElement !== node ||
      currentSlot.dataset.bcRole !== "current"
    ) {
      currentSlot = null;
      committedPayload = null;
      return null;
    }
    return currentSlot;
  }

  function activeVideo() {
    const video = mountedCurrentSlot()?.querySelector?.("video") ?? null;
    return video instanceof HTMLVideoElement ? video : null;
  }

  function pendingVideo() {
    const node = document.getElementById("beauticode-bg-stage");
    const video = node?.querySelector?.(
      '.beauticode-media-slot[data-bc-role="candidate"] video',
    );
    return video instanceof HTMLVideoElement ? video : null;
  }

  // Same-origin receipt only — NOT an authenticated control API. clientId is
  // a client-generated correlation id (see top of file), not a credential.
  // The server enforces same-origin and binds this to a live SSE session for
  // the clientId; it intentionally does not use authorized()/tokenFile,
  // which is reserved for /apply, /mode, /status.
  async function postAck(body) {
    await fetch("/__beauticode/ack", {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        ...(globalThis.__beauticodeTransport?.headers() ?? {}),
      },
      body: JSON.stringify({ clientId, ...body }),
    }).catch(() => {});
  }

  function playbackSnapshot(video) {
    if (!(video instanceof HTMLVideoElement)) return null;
    return {
      currentTime: Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0,
      duration: Number.isFinite(video.duration) ? Math.max(0, video.duration) : 0,
      hasVideo: true,
      muted: video.muted,
      volume: normalizeVolume(video.volume * 100),
      paused: video.paused,
      blocked: playbackBlocked,
    };
  }

  async function acknowledgeRender(payload, ok, visible, error = null, extra = {}) {
    if (activePayload === payload) {
      renderPhase = ok ? "ready" : "failed";
    }
    // A committed video apply may still be settling: ok=true with
    // videoReady=false means the poster is live and the first frame upgrades
    // in place. Only ok=false is a renderer verdict the host will act on.
    const videoReady = extra.videoReady !== false;
    await postAck({
      kind: "render",
      generation: payload.generation,
      media: payload.media,
      ok,
      visible,
      error,
      ...(payload.media === "video" ? { videoReady } : {}),
      playback:
        ok && committedPayload === payload && payload.media === "video" && videoReady
          ? playbackSnapshot(activeVideo())
          : null,
    });
  }

  async function acknowledgeMode() {
    const video = activeVideo();
    const effectiveTone = resolvedTone();
    await postAck({
      kind: "mode",
      fish: document.documentElement.dataset.bcFish === "true",
      muted: video instanceof HTMLVideoElement ? video.muted : desiredModes.muted,
      volume: normalizeVolume(
        video instanceof HTMLVideoElement ? video.volume * 100 : desiredModes.volume,
      ),
      foregroundOnly: desiredModes.foregroundOnly === true,
      fit: desiredModes.fit,
      align: desiredModes.align,
      tone: document.documentElement.dataset.bcTone || "dark",
      resolvedTone: effectiveTone,
      themeSynced: isDshThemeSynced(effectiveTone),
      blocked: playbackBlocked,
    });
  }

  function abortError() {
    try {
      return new DOMException("Background apply superseded", "AbortError");
    } catch {
      const error = new Error("Background apply superseded");
      error.name = "AbortError";
      return error;
    }
  }

  function isAbortError(error) {
    return error?.name === "AbortError";
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) throw abortError();
  }

  function releaseImage(image, { remove = false } = {}) {
    if (!image) return;
    image.onload = null;
    image.onerror = null;
    try {
      image.removeAttribute?.("src");
    } catch {
      image.src = "";
    }
    if (remove) image.remove?.();
  }

  function imageAttemptUrl(url, attempt) {
    if (attempt === 0) return url;
    try {
      const retryUrl = new URL(url, globalThis.location?.href);
      retryUrl.searchParams.set(
        "bcImageRetry",
        `${clientId}-${attempt}-${Date.now().toString(36)}`,
      );
      return retryUrl.href;
    } catch {
      return url;
    }
  }

  function waitForImageAttempt(image, url, signal, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let decodeStarted = false;
      let decodeFallback = null;
      const cleanup = () => {
        clearTimeout(timer);
        if (decodeFallback) clearTimeout(decodeFallback);
        signal?.removeEventListener?.("abort", aborted);
        image.onload = null;
        image.onerror = null;
      };
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const acceptLoaded = () => {
        if (!(image.complete && image.naturalWidth > 0 && image.naturalHeight > 0)) {
          if (image.complete) finish(new Error("图片尺寸无效"));
          return;
        }
        if (!decodeStarted && typeof image.decode === "function") {
          decodeStarted = true;
          // decode() is a second readiness signal, but the per-attempt timer
          // remains authoritative. A loaded image is still accepted after a
          // short decode grace period if Chromium leaves decode() pending.
          decodeFallback = setTimeout(() => {
            if (
              image.isConnected === true &&
              image.complete &&
              image.naturalWidth > 0 &&
              image.naturalHeight > 0
            ) {
              finish();
            } else {
              finish(new Error("图片解码未完成"));
            }
          }, 750);
          let decodePromise;
          try {
            decodePromise = image.decode();
          } catch {
            finish(new Error("图片解码失败"));
            return;
          }
          Promise.resolve(decodePromise).then(
            () => finish(),
            () => finish(new Error("图片解码失败")),
          );
          return;
        }
        finish();
      };
      const failed = () => finish(new Error("图片请求失败"));
      const aborted = () => finish(abortError());
      const timer = setTimeout(
        () => finish(new Error("等待图片请求或解码超时")),
        timeoutMs,
      );
      image.onload = acceptLoaded;
      image.onerror = failed;
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) {
        aborted();
        return;
      }
      image.src = url;
      if (image.complete) queueMicrotask(acceptLoaded);
    });
  }

  function waitForRetryWindow(signal, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", aborted);
        if (error) reject(error);
        else resolve();
      };
      const aborted = () => finish(abortError());
      const timer = setTimeout(() => finish(), timeoutMs);
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  async function loadImage(slot, url, signal, timeoutMs = IMAGE_LOAD_TIMEOUT_MS) {
    const deadline = performance.now() + timeoutMs;
    const attempts = [];
    let lastError = null;

    const startAttempt = (attempt) => {
      throwIfAborted(signal);
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) throw new Error("等待图片请求或解码超时");
      const controller = new AbortController();
      const parentAborted = () => controller.abort();
      signal?.addEventListener?.("abort", parentAborted, { once: true });
      const image = new Image();
      image.alt = "";
      image.decoding = "async";
      image.className = "beauticode-media-poster";
      slot.prepend(image);
      const promise = waitForImageAttempt(
        image,
        imageAttemptUrl(url, attempt),
        controller.signal,
        Math.max(1, remainingMs),
      )
        .then(() => image)
        .finally(() => signal?.removeEventListener?.("abort", parentAborted));
      const record = { controller, image, promise };
      attempts.push(record);
      return record;
    };

    const cleanupAttempts = (winner = null) => {
      for (const attempt of attempts) {
        if (attempt.image === winner) continue;
        attempt.controller.abort();
        releaseImage(attempt.image, { remove: true });
      }
    };

    try {
      const first = startAttempt(0);
      const firstWindow = await Promise.race([
        first.promise.then(
          (image) => ({ image }),
          (error) => ({ error }),
        ),
        waitForRetryWindow(
          signal,
          Math.max(1, Math.min(IMAGE_ATTEMPT_TIMEOUT_MS, deadline - performance.now())),
        ).then(() => ({ retry: true })),
      ]);
      if (firstWindow.image) {
        cleanupAttempts(firstWindow.image);
        return firstWindow.image;
      }
      if (isAbortError(firstWindow.error) || signal?.aborted) throw abortError();
      lastError = firstWindow.error ?? lastError;

      // Keep the original request alive. The cache-busted retry runs beside it
      // so a merely slow cold decode is never destroyed to recover a hung one.
      if (IMAGE_MAX_ATTEMPTS > 1) startAttempt(1);
      let winner;
      try {
        winner = await Promise.any(attempts.map((attempt) => attempt.promise));
      } catch (error) {
        const errors = Array.isArray(error?.errors) ? error.errors : [];
        lastError = errors.at(-1) ?? lastError ?? error;
        throw lastError;
      }
      cleanupAttempts(winner);
      return winner;
    } catch (error) {
      cleanupAttempts();
      if (isAbortError(error) || signal?.aborted) throw abortError();
      lastError = error ?? lastError;
      const visibility = document.visibilityState || "unknown";
      const online = globalThis.navigator?.onLine === false ? "offline" : "online";
      const phase = lastError?.message || "unknown";
      const summary =
        phase === "图片请求失败"
          ? "图片加载失败"
          : phase.includes("超时")
            ? "等待图片加载超时"
            : "图片校验失败";
      throw new Error(
        `${summary}（已尝试 ${attempts.length} 次；页面=${visibility}；网络=${online}；最后阶段=${phase}）`,
      );
    }
  }

  function safeOrigin(value) {
    try {
      return new URL(value, globalThis.location?.href).origin;
    } catch {
      return "unknown";
    }
  }

  function videoRequestContext(url) {
    return `页面Origin=${safeOrigin(globalThis.location?.href)}；媒体Origin=${safeOrigin(url)}；页面=${document.visibilityState || "unknown"}`;
  }

  async function probeVideoSource(url, signal, timeoutMs = VIDEO_PROBE_TIMEOUT_MS) {
    throwIfAborted(signal);
    const controller = new AbortController();
    const parentAborted = () => controller.abort();
    signal?.addEventListener?.("abort", parentAborted, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, timeoutMs));
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-1" },
        cache: "no-store",
        credentials: "omit",
        mode: "cors",
        signal: controller.signal,
      });
      if (response.status !== 206) {
        if (response.body) {
          await response.body.cancel().catch(() => {});
        }
        throw new Error(`视频媒体 Range 探针返回 HTTP ${response.status}`);
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== 2) {
        throw new Error(`视频媒体 Range 探针返回 ${bytes.byteLength} 字节`);
      }
    } catch (error) {
      if (signal?.aborted) throw abortError();
      const context = videoRequestContext(url);
      if (timedOut || isAbortError(error)) {
        throw new Error(`视频媒体 Range 探针超时；${context}`);
      }
      const detail = error instanceof Error ? error.message : String(error);
      if (error instanceof TypeError) {
        throw new Error(`视频媒体不可达或被 CORS 拒绝；${context}；${detail}`);
      }
      throw new Error(`${detail}；${context}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", parentAborted);
    }
  }

  const videoEventLog = new WeakMap();
  const VIDEO_DIAGNOSTIC_EVENTS = [
    "loadstart",
    "durationchange",
    "loadedmetadata",
    "loadeddata",
    "progress",
    "canplay",
    "canplaythrough",
    "playing",
    "waiting",
    "stalled",
    "suspend",
    "emptied",
    "error",
    "abort",
  ];

  // Field reports only used to show the final readyState. Recording when
  // each media event fired turns a bare timeout into a stage timeline: no
  // events at all means the request never started, loadstart-then-nothing
  // means the first range reads stalled (antivirus / cold cache).
  function trackVideoDiagnostics(video) {
    if (!video || typeof video.addEventListener !== "function") return;
    if (videoEventLog.has(video)) return;
    const log = [];
    videoEventLog.set(video, log);
    for (const name of VIDEO_DIAGNOSTIC_EVENTS) {
      video.addEventListener(name, () => {
        log.push(`${name}@${Math.round(performance.now())}ms`);
        if (log.length > 14) log.splice(0, log.length - 14);
      });
    }
  }

  function describeVideoDiagnostics(video) {
    const log = videoEventLog.get(video);
    if (!Array.isArray(log) || log.length === 0) {
      return "媒体事件=无（媒体请求未开始）";
    }
    return `媒体事件=${log.join("，")}`;
  }

  function describeVideoState(video, phase) {
    const mediaErrorNames = {
      1: "MEDIA_ERR_ABORTED",
      2: "MEDIA_ERR_NETWORK",
      3: "MEDIA_ERR_DECODE",
      4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
    };
    const code = Number(video?.error?.code) || 0;
    const mediaError = code ? mediaErrorNames[code] || `MEDIA_ERR_${code}` : "none";
    const src = video?.currentSrc || video?.src || "";
    return `${phase}；mediaError=${mediaError}；readyState=${video?.readyState ?? -1}；networkState=${video?.networkState ?? -1}；paused=${Boolean(video?.paused)}；${videoRequestContext(src)}；${describeVideoDiagnostics(video)}`;
  }

  function waitForVideo(video, signal, timeoutMs = VIDEO_STARTUP_TIMEOUT_MS) {
    const frameReadyState = HTMLMediaElement.HAVE_CURRENT_DATA ?? 2;
    if (video.readyState >= frameReadyState) return Promise.resolve();
    // A decoder error may fire before this waiter attaches — most notably
    // between the poster commit's crossfade and the settle start. Honoring an
    // already-set error keeps the settle phase from waiting out its full
    // budget on media that has already failed.
    if (video.error) {
      return Promise.reject(new Error(describeVideoState(video, "视频加载或解码失败")));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = () => finish();
      const check = () => {
        if (video.readyState >= frameReadyState) done();
      };
      const failed = () => {
        finish(new Error(describeVideoState(video, "视频加载或解码失败")));
      };
      const aborted = () => {
        finish(signal?.aborted ? abortError() : new Error(describeVideoState(video, "视频加载已中止")));
      };
      const timer = setTimeout(() => {
        finish(new Error(describeVideoState(video, "等待视频首帧超时")));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener("loadeddata", check);
        video.removeEventListener("canplay", done);
        video.removeEventListener("error", failed);
        video.removeEventListener("abort", aborted);
        signal?.removeEventListener?.("abort", aborted);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      video.addEventListener("loadeddata", check);
      video.addEventListener("canplay", done, { once: true });
      video.addEventListener("error", failed, { once: true });
      video.addEventListener("abort", aborted, { once: true });
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  function waitForSeek(video, signal, timeoutMs) {
    if (!video.seeking) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener("seeked", done);
        video.removeEventListener("error", failed);
        signal?.removeEventListener?.("abort", aborted);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const done = () => finish();
      const failed = () => finish(new Error(describeVideoState(video, "视频跳转失败")));
      const aborted = () => finish(abortError());
      const timer = setTimeout(
        () => finish(new Error(describeVideoState(video, "等待视频跳转超时"))),
        timeoutMs,
      );
      video.addEventListener("seeked", done, { once: true });
      video.addEventListener("error", failed, { once: true });
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  function waitForPresentedFrame(video, signal, timeoutMs) {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const initialTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      let frameSeen = false;
      let playingSeen =
        !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
      let settled = false;
      let frameRequest = null;
      const hasFrameCallback = typeof video.requestVideoFrameCallback === "function";

      const cleanup = () => {
        clearInterval(timer);
        video.removeEventListener("playing", onPlaying);
        video.removeEventListener("timeupdate", check);
        video.removeEventListener("loadeddata", check);
        video.removeEventListener("canplay", check);
        video.removeEventListener("error", failed);
        video.removeEventListener("abort", aborted);
        signal?.removeEventListener?.("abort", aborted);
        if (frameRequest != null && typeof video.cancelVideoFrameCallback === "function") {
          video.cancelVideoFrameCallback(frameRequest);
        }
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const failed = () => {
        finish(new Error(describeVideoState(video, "视频解码器报告失败")));
      };
      const aborted = () => {
        finish(signal?.aborted ? abortError() : new Error(describeVideoState(video, "视频播放已中止")));
      };
      const check = () => {
        if (settled) return;
        if (video.error) {
          failed();
          return;
        }
        if (!video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          playingSeen = true;
        }
        const current = Number.isFinite(video.currentTime) ? video.currentTime : initialTime;
        const progressed = current >= initialTime + VIDEO_FIRST_FRAME_PROGRESS_SEC;
        if (
          video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          !video.paused &&
          playingSeen &&
          (frameSeen || progressed)
        ) {
          finish();
          return;
        }
        if (performance.now() - startedAt >= timeoutMs) {
          finish(new Error(describeVideoState(video, "视频未在首帧窗口内完成呈现")));
        }
      };
      const onPlaying = () => {
        playingSeen = true;
        check();
      };
      const onFrame = () => {
        frameSeen = true;
        check();
      };
      const timer = setInterval(check, 80);
      video.addEventListener("playing", onPlaying);
      video.addEventListener("timeupdate", check);
      video.addEventListener("loadeddata", check);
      video.addEventListener("canplay", check);
      video.addEventListener("error", failed, { once: true });
      video.addEventListener("abort", aborted, { once: true });
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (hasFrameCallback) frameRequest = video.requestVideoFrameCallback(onFrame);
      if (signal?.aborted) aborted();
      check();
    });
  }

  function waitForStablePlayback(video, signal, timeoutMs) {
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      let lastTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      let accumulatedProgress = 0;
      let advancingSamples = 0;
      let stableFrames = 0;
      let lastFrameTime = null;
      let playingSeen =
        !video.paused &&
        video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
      let settled = false;
      let frameRequest = null;
      const hasFrameCallback = typeof video.requestVideoFrameCallback === "function";

      const cleanup = () => {
        clearInterval(timer);
        video.removeEventListener("playing", onPlaying);
        video.removeEventListener("timeupdate", check);
        video.removeEventListener("waiting", resetStableWindow);
        video.removeEventListener("stalled", resetStableWindow);
        video.removeEventListener("pause", resetStableWindow);
        video.removeEventListener("seeking", resetStableWindow);
        video.removeEventListener("error", failed);
        video.removeEventListener("abort", aborted);
        signal?.removeEventListener?.("abort", aborted);
        if (frameRequest != null && typeof video.cancelVideoFrameCallback === "function") {
          video.cancelVideoFrameCallback(frameRequest);
        }
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const failed = () => {
        finish(new Error(describeVideoState(video, "视频解码器报告失败")));
      };
      const aborted = () => {
        finish(signal?.aborted ? abortError() : new Error(describeVideoState(video, "视频播放已中止")));
      };
      const observeProgress = () => {
        const current = Number.isFinite(video.currentTime) ? video.currentTime : lastTime;
        let delta = current - lastTime;
        if (
          delta < 0 &&
          Number.isFinite(video.duration) &&
          video.duration > 0 &&
          lastTime > video.duration - 1 &&
          current < 1
        ) {
          delta = video.duration - lastTime + current;
        }
        if (delta > 0.003 && delta < 2) {
          accumulatedProgress += delta;
          advancingSamples += 1;
        }
        lastTime = current;
      };
      const resetStableWindow = () => {
        playingSeen = false;
        stableFrames = 0;
        advancingSamples = 0;
        accumulatedProgress = 0;
        lastTime = Number.isFinite(video.currentTime) ? video.currentTime : lastTime;
      };
      const check = () => {
        if (settled) return;
        if (video.error) {
          failed();
          return;
        }
        observeProgress();
        if (!video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          playingSeen = true;
        }
        const framesReady = hasFrameCallback
          ? stableFrames >= VIDEO_STABLE_FRAMES
          : advancingSamples >= VIDEO_STABLE_FRAMES;
        if (
          video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          !video.paused &&
          playingSeen &&
          framesReady &&
          accumulatedProgress >= VIDEO_STABLE_PROGRESS_SEC
        ) {
          finish();
          return;
        }
        if (performance.now() - startedAt >= timeoutMs) {
          finish(new Error(describeVideoState(video, "视频未在稳定窗口内输出首帧")));
        }
      };
      const onPlaying = () => {
        playingSeen = true;
        check();
      };
      const onFrame = (_now, metadata) => {
        if (settled) return;
        const mediaTime = Number.isFinite(metadata?.mediaTime)
          ? metadata.mediaTime
          : video.currentTime;
        if (lastFrameTime == null || mediaTime > lastFrameTime + 0.001) {
          stableFrames += 1;
        } else {
          stableFrames = 0;
        }
        lastFrameTime = mediaTime;
        check();
        if (!settled) frameRequest = video.requestVideoFrameCallback(onFrame);
      };
      const timer = setInterval(check, 80);
      video.addEventListener("playing", onPlaying);
      video.addEventListener("timeupdate", check);
      video.addEventListener("waiting", resetStableWindow);
      video.addEventListener("stalled", resetStableWindow);
      video.addEventListener("pause", resetStableWindow);
      video.addEventListener("seeking", resetStableWindow);
      video.addEventListener("error", failed, { once: true });
      video.addEventListener("abort", aborted, { once: true });
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (hasFrameCallback) frameRequest = video.requestVideoFrameCallback(onFrame);
      if (signal?.aborted) aborted();
      check();
    });
  }

  function seekVideo(video, value) {
    const requested = Number(value);
    const duration = Number(video.duration);
    const safe =
      Number.isFinite(requested) &&
      requested >= 0 &&
      (!Number.isFinite(duration) || duration <= 0 || requested < duration)
        ? requested
        : 0;
    try {
      video.currentTime = safe;
    } catch {
      video.currentTime = 0;
    }
    return safe;
  }

  async function playWithPreference(video, signal = null) {
    throwIfAborted(signal);
    // 用户按了暂停 / 关了壁纸：不起播，直接停在当前帧。
    if (playbackHeldByUser()) {
      applyVideoAudio(video, true);
      if (!video.paused) {
        try {
          video.pause();
        } catch {
          /* 已分离 */
        }
      }
      video.dataset.bcPlaybackBlocked = "false";
      return false;
    }
    const requestedMuted = effectiveMuted();
    let blocked = false;
    applyVideoAudio(video, requestedMuted);
    try {
      await video.play();
    } catch (error) {
      throwIfAborted(signal);
      if (requestedMuted) throw error;
      blocked = true;
      // Autoplay refused an audible start: fall back to silent playback but
      // keep the chosen level, so unmuting later lands where the user left it.
      applyVideoAudio(video, true);
      await video.play();
    }
    throwIfAborted(signal);
    video.dataset.bcPlaybackBlocked = blocked ? "true" : "false";
    return blocked;
  }

  // Phase one only needs playback initiated. On a cold machine the muted
  // play() promise can stay pending well past the apply deadline while the
  // decoder warms; that is not a failure — the poster-first commit tolerates
  // it and the settle phase owns the eventual outcome. Only an outright
  // rejection (autoplay policy, detached element) fails the apply.
  async function startCandidatePlayback(video, signal, timeoutMs) {
    const playbackController = new AbortController();
    const parentAborted = () => playbackController.abort();
    signal?.addEventListener?.("abort", parentAborted, { once: true });
    let acceptTimer = null;
    let abortListener = null;
    const accepted = new Promise((resolve) => {
      acceptTimer = setTimeout(() => resolve("accepted"), Math.max(1, timeoutMs));
      abortListener = () => resolve("aborted");
      playbackController.signal.addEventListener("abort", abortListener, { once: true });
    });
    if (signal?.aborted) parentAborted();
    const playback = playWithPreference(video, playbackController.signal);
    // The settle phase owns late outcomes of an accepted-but-unresolved play().
    void playback.catch?.(() => {});
    try {
      const outcome = await Promise.race([playback.then(() => "started"), accepted]);
      if (outcome === "aborted") throw abortError();
      return outcome;
    } finally {
      clearTimeout(acceptTimer);
      signal?.removeEventListener?.("abort", parentAborted);
      if (abortListener) {
        playbackController.signal.removeEventListener("abort", abortListener);
      }
    }
  }

  function disposeVideo(video) {
    if (!(video instanceof HTMLVideoElement)) return;
    try {
      video.pause();
    } catch {
      /* best effort */
    }
    const objectUrl = video.dataset?.bcObjectUrl;
    if (
      objectUrl &&
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      URL.revokeObjectURL(objectUrl);
    }
    try {
      video.removeAttribute("src");
      video.srcObject = null;
      video.load();
    } catch {
      /* detached or already released */
    }
  }

  function disposeSlot(slot) {
    if (!slot) return;
    for (const video of slot.querySelectorAll?.("video") ?? []) disposeVideo(video);
    for (const image of slot.querySelectorAll?.("img") ?? []) {
      releaseImage(image);
    }
    slot.remove?.();
  }

  function createSlot(payload, video = null) {
    const slot = document.createElement("div");
    slot.className = "beauticode-media-slot";
    slot.dataset.bcRole = "candidate";
    slot.dataset.bcMedia = payload.media;
    slot.dataset.bcGeneration = String(payload.generation);
    slot.dataset.bcImageUrl = payload.imageUrl;
    if (payload.videoUrl) slot.dataset.bcVideoUrl = payload.videoUrl;
    if (payload.media === "video") {
      const startAt = Number(payload.startAt);
      slot.dataset.bcStartAt = String(Number.isFinite(startAt) && startAt >= 0 ? startAt : 0);
    }
    if (video) {
      video.className = "beauticode-media-video";
      slot.append(video);
    }
    return slot;
  }

  function slotMatchesPayload(slot, payload) {
    if (!slot || slot !== mountedCurrentSlot() || slot.dataset.bcMedia !== payload.media) {
      return false;
    }
    if (payload.media !== "video") {
      if (slot.dataset.bcImageUrl !== payload.imageUrl) return false;
      const image = slot.querySelector?.("img");
      return Boolean(
        image?.isConnected === true &&
          image.complete &&
          image.naturalWidth > 0 &&
          image.naturalHeight > 0,
      );
    }
    if (slot.dataset.bcVideoUrl !== payload.videoUrl) return false;
    const video = slot.querySelector?.("video");
    if (
      !(video instanceof HTMLVideoElement) ||
      video.error ||
      video.ended ||
      video.paused ||
      video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return false;
    }
    // A local re-import can keep the exact same video handle while producing a
    // new poster token and resetting startAt. Reuse the live decoder; the
    // caller updates the poster metadata and seeks in place when needed.
    return true;
  }

  function updateCommittedDom(payload, videoReady = true) {
    // 背景提交后让 Windows 标题栏底色重新采样：preload 只观察 body 的 style /
    // data-ds-dark-theme、html 的 lang、head 变动，插件改的是 html 的 data-bc-*。
    // 不清空这条，切壁纸后最小化/最大化/关闭的底色会停在上一张图的取值。
    if (document.body) {
      document.body.style.setProperty("--bc-overlay-sync", String(Date.now()));
    }
    document.documentElement.dataset.bcGeneration = String(payload.generation);
    applyWallpaperFit(payload.media);
    document.documentElement.removeAttribute("data-bc-pending-generation");
    if (payload.media === "clear") {
      document.documentElement.removeAttribute("data-bc-active");
      document.documentElement.removeAttribute("data-bc-media");
      document.documentElement.removeAttribute("data-bc-video-ready");
      return;
    }
    document.documentElement.dataset.bcActive = "true";
    document.documentElement.dataset.bcMedia = payload.media;
    if (payload.media === "video") {
      // "false" keeps the poster as the committed visual until the settle
      // phase flips it after the first presented frame.
      document.documentElement.dataset.bcVideoReady = videoReady ? "true" : "false";
    } else {
      document.documentElement.removeAttribute("data-bc-video-ready");
    }
  }

  function discardCandidates() {
    const node = document.getElementById("beauticode-bg-stage");
    if (!node) return;
    node.removeAttribute("data-bc-transitioning");
    node.removeAttribute("data-bc-empty");
    for (const slot of
      node.querySelectorAll?.('.beauticode-media-slot[data-bc-role="candidate"]') ?? []) {
      disposeSlot(slot);
    }
  }

  function attachCandidate(slot, payload) {
    const node = stage();
    discardCandidates();
    const previous = mountedCurrentSlot();
    slot.dataset.bcRole = "candidate";
    node.append(slot);
    if (!previous) {
      node.dataset.bcEmpty = "true";
      document.documentElement.dataset.bcActive = "true";
      document.documentElement.dataset.bcMedia =
        payload.media === "video" ? "video-pending" : payload.media;
      document.documentElement.removeAttribute("data-bc-video-ready");
    }
  }

  function nextFrame(signal) {
    if (typeof requestAnimationFrame !== "function") return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      let request = null;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (request != null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(request);
        }
        signal?.removeEventListener?.("abort", aborted);
      };
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const aborted = () => {
        finish(abortError());
      };
      request = requestAnimationFrame(() => {
        request = null;
        if (signal?.aborted) finish(abortError());
        else finish();
      });
      // Background or power-saved Chromium pages may suspend rAF entirely.
      // A short timer keeps the transaction bounded without skipping aborts.
      timer = setTimeout(() => finish(), FRAME_FALLBACK_MS);
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  function waitForCrossfade(slot, signal) {
    if (reducedMotionMedia?.matches) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        slot.removeEventListener("transitionend", ended);
        signal?.removeEventListener?.("abort", aborted);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const ended = (event) => {
        if (event.target === slot && (!event.propertyName || event.propertyName === "opacity")) finish();
      };
      const aborted = () => finish(abortError());
      const timer = setTimeout(() => finish(), CROSSFADE_MS + 80);
      slot.addEventListener("transitionend", ended);
      signal?.addEventListener?.("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  async function commitCandidate(payload, slot, signal, remainingMs = () => Infinity) {
    throwIfAborted(signal);
    const node = stage();
    const previous = mountedCurrentSlot();
    const canAnimate =
      previous &&
      reducedMotionMedia?.matches !== true &&
      document.visibilityState === "visible" &&
      remainingMs() > CROSSFADE_MS + FRAME_FALLBACK_MS * 2 + 250;
    if (canAnimate) {
      await nextFrame(signal);
      await nextFrame(signal);
      throwIfAborted(signal);
      node.dataset.bcTransitioning = "true";
      await waitForCrossfade(previous, signal);
    }
    throwIfAborted(signal);
    if (previous && previous !== slot) disposeSlot(previous);
    slot.dataset.bcRole = "current";
    node.removeAttribute("data-bc-transitioning");
    node.removeAttribute("data-bc-empty");
    currentSlot = slot;
    committedPayload = payload;
    const video = activeVideo();
    playbackBlocked = video?.dataset?.bcPlaybackBlocked === "true";
    updateCommittedDom(payload, slot.dataset.bcVideoReady === "true");
    syncGallery(payload);
  }

  function restoreCommittedDom() {
    const node = document.getElementById("beauticode-bg-stage");
    node?.removeAttribute("data-bc-transitioning");
    node?.removeAttribute("data-bc-empty");
    if (committedPayload && mountedCurrentSlot()) {
      updateCommittedDom(committedPayload, currentSlot.dataset.bcVideoReady === "true");
      playbackBlocked = activeVideo()?.dataset?.bcPlaybackBlocked === "true";
      return;
    }
    node?.remove();
    document.documentElement.removeAttribute("data-bc-active");
    document.documentElement.removeAttribute("data-bc-media");
    document.documentElement.removeAttribute("data-bc-video-ready");
  }

  function syncGallery(payload) {
    const on = payload?.atmosphere?.preset === "gallery";
    try {
      const sync = globalThis.BeauticodeAtmosphere?.setWindowMode?.(on ? "on" : "closed");
      if (sync && typeof sync.then === "function") void sync.catch(() => {});
    } catch {
      /* Atmosphere is optional and must never invalidate a rendered background. */
    }
  }

  async function applyBackground(payload, signal) {
    throwIfAborted(signal);
    const applyDeadline = performance.now() + CLIENT_APPLY_DEADLINE_MS;
    const remaining = () => Math.max(1, applyDeadline - performance.now());
    if (payload.media === "clear") {
      desiredModes.fish = false;
      playbackBlocked = false;
      document.documentElement.removeAttribute("data-bc-fish");
      discardCandidates();
      disposeSlot(currentSlot);
      currentSlot = null;
      committedPayload = payload;
      document.getElementById("beauticode-bg-stage")?.remove();
      updateCommittedDom(payload);
      syncGallery(payload);
      if (document.documentElement.dataset.bcGallery === "true") {
        document.documentElement.dataset.bcActive = "true";
      }
      await acknowledgeRender(payload, true, false);
      await acknowledgeMode();
      return;
    }
    if (typeof payload.imageUrl !== "string" || payload.imageUrl.length === 0) {
      await acknowledgeRender(payload, false, Boolean(mountedCurrentSlot()), "图片载荷无效");
      return;
    }
    let reusable = slotMatchesPayload(currentSlot, payload);
    if (reusable && payload.media === "video") {
      try {
        const reusableVideo = activeVideo();
        trackVideoDiagnostics(reusableVideo);
        const requestedStartAt = Number(payload.startAt);
        const normalizedStartAt =
          Number.isFinite(requestedStartAt) && requestedStartAt >= 0 ? requestedStartAt : 0;
        const appliedStartAt = Number(currentSlot.dataset.bcStartAt);
        if (
          !Number.isFinite(appliedStartAt) ||
          Math.abs(appliedStartAt - normalizedStartAt) >= 0.25
        ) {
          const nextStartAt = seekVideo(reusableVideo, normalizedStartAt);
          currentSlot.dataset.bcStartAt = String(nextStartAt);
          await waitForSeek(reusableVideo, signal, remaining());
          await waitForVideo(reusableVideo, signal, remaining());
          await waitForPresentedFrame(reusableVideo, signal, remaining());
        } else {
          await waitForStablePlayback(reusableVideo, signal, Math.min(750, remaining()));
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        reusable = false;
      }
    }
    if (reusable) {
      committedPayload = payload;
      currentSlot.dataset.bcGeneration = String(payload.generation);
      currentSlot.dataset.bcImageUrl = payload.imageUrl;
      if (payload.videoUrl) currentSlot.dataset.bcVideoUrl = payload.videoUrl;
      updateCommittedDom(payload);
      syncGallery(payload);
      syncPlaybackPolicy();
      await acknowledgeRender(payload, true, true);
      await acknowledgeMode();
      return;
    }
    let candidate = null;
    let candidateVideo = null;
    let committed = false;
    try {
      await waitForDshStructure(signal, remaining());
      if (payload.media === "image") {
        candidate = createSlot(payload);
        attachCandidate(candidate, payload);
        const image = await loadImage(candidate, payload.imageUrl, signal, remaining());
        throwIfAborted(signal);
        if (!(image.naturalWidth > 0 && image.naturalHeight > 0)) throw new Error("图片尺寸无效");
        await commitCandidate(payload, candidate, signal, remaining);
        committed = true;
        await acknowledgeRender(payload, true, true);
        await acknowledgeMode();
        return;
      }
      if (payload.media !== "video" || typeof payload.videoUrl !== "string") {
        throw new Error("视频载荷无效");
      }
      const video = document.createElement("video");
      trackVideoDiagnostics(video);
      video.autoplay = true;
      // 轮播已删除：单个视频播完自动从头再播，就是最初 video.loop 的行为。
      video.loop = true;
      video.playsInline = true;
      video.preload = "auto";
      video.crossOrigin = "anonymous";
      // Set mute before src so Chromium may start the request immediately
      // without waiting for an audible autoplay decision.
      video.defaultMuted = true;
      applyVideoAudio(video);
      video.setAttribute("muted", "");
      candidate = createSlot(payload, video);
      attachCandidate(candidate, payload);
      candidateVideo = video;
      video.src = payload.videoUrl;
      video.load();
      // Phase one gates only what the poster commit needs: the media source
      // answers Range requests, the poster decodes, and playback was
      // initiated. A cold decoder no longer fails the transaction here — the
      // video upgrades from the committed poster in the settle phase, so a
      // fresh machine that merely loads slowly can never time out.
      const sourceProbe = probeVideoSource(
        payload.videoUrl,
        signal,
        Math.min(VIDEO_PROBE_TIMEOUT_MS, remaining()),
      );
      const imageReady = loadImage(candidate, payload.imageUrl, signal, remaining());
      await Promise.all([
        sourceProbe,
        imageReady,
        startCandidatePlayback(video, signal, Math.min(PLAY_ACCEPT_TIMEOUT_MS, remaining())),
      ]);
      throwIfAborted(signal);
      await commitCandidate(payload, candidate, signal, remaining);
      committed = true;
      await acknowledgeRender(payload, true, true, null, { videoReady: false });
      await acknowledgeMode();
      settleCommittedVideo(video, candidate, payload);
      return;
    } catch (error) {
      if (candidateVideo && candidateVideo.parentElement !== candidate) {
        disposeVideo(candidateVideo);
        candidateVideo.remove?.();
      }
      if (candidate && !committed) disposeSlot(candidate);
      if (isAbortError(error) || signal?.aborted || activePayload !== payload) return;
      restoreCommittedDom();
      await acknowledgeRender(
        payload,
        false,
        Boolean(currentSlot),
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // Phase two of a video apply. The poster is already committed and acked, so
  // nothing here can roll the transaction back: a decoder that needs longer
  // than any host deadline simply keeps the poster until the first frame
  // presents, then upgrades the committed slot in place without a flash.
  function settleCommittedVideo(video, slot, payload) {
    videoSettleController?.abort();
    const controller = new AbortController();
    videoSettleController = controller;
    const stillSettling = () => !controller.signal.aborted && mountedCurrentSlot() === slot;
    void (async () => {
      try {
        await waitForVideo(video, controller.signal, VIDEO_SETTLE_TIMEOUT_MS);
        throwIfAborted(controller.signal);
        if (!stillSettling()) return;
        const appliedStartAt = seekVideo(video, payload.startAt);
        slot.dataset.bcStartAt = String(appliedStartAt);
        await waitForSeek(video, controller.signal, VIDEO_SETTLE_TIMEOUT_MS);
        await waitForVideo(video, controller.signal, VIDEO_SETTLE_TIMEOUT_MS);
        await waitForPresentedFrame(video, controller.signal, VIDEO_SETTLE_TIMEOUT_MS);
        if (!stillSettling()) return;
        slot.dataset.bcVideoReady = "true";
        updateCommittedDom(payload, true);
        playbackBlocked = video.dataset?.bcPlaybackBlocked === "true";
        // The first frame is in, so the foreground-only hold may now apply.
        syncPlaybackPolicy();
        await acknowledgeRender(payload, true, true, null, { videoReady: true });
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted || !stillSettling()) return;
        // Keep the committed poster; drop the stalled decoder so a later apply
        // or re-import starts from a clean media element.
        disposeVideo(video);
        video.remove?.();
        slot.removeAttribute("data-bc-video-ready");
        await acknowledgeRender(
          payload,
          true,
          true,
          `视频预热未完成（已保留封面）：${error instanceof Error ? error.message : String(error)}`,
          { videoReady: false },
        );
      }
    })();
  }

  function scheduleBackground(payload) {
    if (!Number.isSafeInteger(payload?.generation)) return;
    // EventSource reconnects can replay the current frame while its first
    // render is still in flight. Restarting the same generation would discard
    // a healthy cold media request and move its deadline indefinitely.
    if (
      applyController &&
      activePayload?.generation === payload.generation &&
      activePayload?.media === payload.media
    ) {
      return;
    }
    if (
      Number.isSafeInteger(activePayload?.generation) &&
      payload.generation < activePayload.generation
    ) {
      return;
    }
    applyController?.abort();
    videoSettleController?.abort();
    videoSettleController = null;
    discardCandidates();
    const controller = new AbortController();
    applyController = controller;
    activePayload = payload;
    renderPhase = "pending";
    document.documentElement.dataset.bcPendingGeneration = String(payload.generation);
    void applyBackground(payload, controller.signal)
      .catch(async (error) => {
        if (isAbortError(error) || controller.signal.aborted || activePayload !== payload) return;
        restoreCommittedDom();
        await acknowledgeRender(
          payload,
          false,
          Boolean(mountedCurrentSlot()),
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        if (applyController !== controller) return;
        applyController = null;
        document.documentElement.removeAttribute("data-bc-pending-generation");
      })
      .catch(() => {});
  }

  // 壁纸布局：fit 写到 html 上供 CSS 选择；tile 因为 <img> 自身不能重复，
  // 需要把当前图同时铺到舞台的 background 上，所以这里顺手同步一次。
  function applyWallpaperFit(mediaHint) {
    const root = document.documentElement;
    const fit = desiredModes.fit;
    root.dataset.bcFit = fit;
    root.dataset.bcFitAlign = desiredModes.align;
    const stage = document.getElementById("beauticode-bg-stage");
    if (!stage) return;
    // 平铺靠舞台的 background-repeat 实现，只能用静态位图。视频壁纸的 slot 里
    // 只有 <video>、没有可平铺的图，若照旧打 data-bc-fit-tile 会把 video 隐藏
    // （CSS: visibility:hidden），结果整块空白。所以对视频退回 cover 显示。
    const media = String(mediaHint || root.dataset.bcMedia || "image");
    const isVideo = media.startsWith("video");
    const poster = stage.querySelector(
      '.beauticode-media-slot[data-bc-role="current"] img',
    );
    if (fit === "tile" && !isVideo && poster?.src) {
      stage.style.backgroundImage = `url("${poster.src}")`;
      stage.style.backgroundRepeat = "repeat";
      stage.style.backgroundSize = "auto";
      stage.style.backgroundPosition = "0 0";
      root.dataset.bcFitTile = "true";
    } else {
      stage.style.backgroundImage = "";
      stage.style.backgroundRepeat = "";
      stage.style.backgroundSize = "";
      stage.style.backgroundPosition = "";
      root.removeAttribute("data-bc-fit-tile");
    }
  }

  async function applyModes(payload) {
    if (typeof payload.fish === "boolean") desiredModes.fish = payload.fish;
    if (typeof payload.muted === "boolean") desiredModes.muted = payload.muted;
    if (payload.volume != null && Number.isFinite(Number(payload.volume))) {
      desiredModes.volume = normalizeVolume(payload.volume);
    }
    if (typeof payload.foregroundOnly === "boolean") {
      desiredModes.foregroundOnly = payload.foregroundOnly;
    }
    if (["dark", "light", "auto"].includes(payload.tone)) desiredModes.tone = payload.tone;
    if (["cover", "contain", "fill", "tile", "center"].includes(payload.fit)) {
      desiredModes.fit = payload.fit;
    }
    if (["left", "center", "right"].includes(payload.align)) {
      desiredModes.align = payload.align;
    }
    applyWallpaperFit();
    document.documentElement.dataset.bcTone = desiredModes.tone;
    syncDshTheme();
    if (desiredModes.fish && document.documentElement.dataset.bcActive === "true") {
      document.documentElement.dataset.bcFish = "true";
    } else {
      document.documentElement.removeAttribute("data-bc-fish");
    }
    const video = activeVideo();
    const candidate = pendingVideo();
    if (candidate instanceof HTMLVideoElement) applyVideoAudio(candidate);
    if (video instanceof HTMLVideoElement) {
      if (foregroundHoldActive()) {
        // Held paused on purpose by the foreground-only option: that is not the
        // browser refusing audible autoplay, so blocked stays false.
        video.pause();
        playbackBlocked = false;
      } else {
        try {
          playbackBlocked = await playWithPreference(video);
        } catch {
          playbackBlocked = desiredModes.muted === false;
        }
      }
      if (
        committedPayload?.media === "video" &&
        activePayload === committedPayload &&
        renderPhase === "ready"
      ) {
        await acknowledgeRender(committedPayload, true, true, null, {
          videoReady: mountedCurrentSlot()?.dataset.bcVideoReady === "true",
        });
      }
    } else {
      playbackBlocked = false;
    }
    await acknowledgeMode();
  }

  // 前台播放：窗口焦点或可见性一变就重新决定播/停。focus/blur 和
  // visibilitychange 都要听，最小化只发后者。
  globalThis.addEventListener?.("focus", syncPlaybackPolicy);
  globalThis.addEventListener?.("blur", syncPlaybackPolicy);
  document.addEventListener?.("visibilitychange", syncPlaybackPolicy);

  // 事件兜底：blur/visibilitychange 在某些场景会漏（窗口被其它 App 全屏覆盖、
  // 系统休眠唤醒、Focus 模式切换）。低频巡检一遍，只要策略要求"不该出声"
  // 而还有视频在放，就立刻压下去。代价是每 400ms 一次本地状态判断，无网络。
  setInterval(() => {
    if (!playbackDeferredByPolicy()) return;
    const stage = document.getElementById("beauticode-bg-stage");
    for (const video of stage?.querySelectorAll?.("video") ?? []) {
      if (!(video instanceof HTMLVideoElement)) continue;
      if (video.muted !== true) video.muted = true;
      // 同 silenceAllBackgroundVideos：预热视频只静音，不暂停。
      const slot = video.closest?.(".beauticode-media-slot");
      if (slot?.dataset?.bcVideoReady === "true" && !video.paused) {
        try {
          video.pause();
        } catch {
          /* 已分离 */
        }
      }
    }
  }, 400);

  // 标题栏视频进度条：把当前壁纸视频的播放进度投到会话头部右侧的稳定角槽
  // [data-conversation-header-corner] 里，可拖动跳转。没有可显示的视频（图片
  // 壁纸、已清空、视频仍在首帧 settle）时整块移除，角槽恢复 :empty 自动隐藏。
  (() => {
    let host = null;
    let range = null;
    let label = null;
    let pauseBtn = null;
    let toggleBtn = null;
    // 「选择背景视频」浮层（挂 body，懒创建；切路由重建头部时复用）
    let pickBtn = null;
    let picker = null;
    let pickerList = null;
    let pickerEmpty = null;
    let pickerWired = false;
    let boundVideo = null;
    let scrubbing = false;

    const formatTime = (seconds) => {
      if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
      const total = Math.floor(seconds);
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const secs = total % 60;
      const mm = String(minutes).padStart(2, "0");
      const ss = String(secs).padStart(2, "0");
      return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
    };

    const onTimeUpdate = () => {
      if (scrubbing) return; // 拖动中不让 timeupdate 抢位置
      update();
    };

    function bindVideo(video) {
      if (video === boundVideo) return;
      boundVideo?.removeEventListener?.("timeupdate", onTimeUpdate);
      boundVideo = video instanceof HTMLVideoElement ? video : null;
      boundVideo?.addEventListener?.("timeupdate", onTimeUpdate);
    }

    function ensureDom() {
      if (host?.isConnected) return true;
      // 角槽由 DSH 惰性渲染（进会话页才出现，路由切换可能整个重建），
      // 所以每次都重新查询，不做一次性缓存。
      const corner = document.querySelector("[data-conversation-header-corner]");
      if (!corner) return false;
      host = document.createElement("div");
      host.className = "beauticode-progress";
      range = document.createElement("input");
      range.type = "range";
      range.min = "0";
      range.max = "1000";
      range.step = "1";
      range.setAttribute("aria-label", "背景视频播放进度");
      label = document.createElement("span");
      label.className = "beauticode-progress-label";
      label.textContent = "0:00 / 0:00";
      pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.setAttribute("aria-label", "暂停背景视频");
      pauseBtn.title = "暂停 / 继续背景视频";
      pauseBtn.innerHTML = ICON_PAUSE;

      toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.setAttribute("aria-label", "关闭背景壁纸");
      toggleBtn.title = "关闭 / 开启背景壁纸";
      toggleBtn.innerHTML = ICON_ON;

      // 「选择背景视频」：放在开关左侧，点开是目录视频列表 + 原生选择入口。
      pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.className = "beauticode-pick-video";
      pickBtn.setAttribute("aria-label", "选择背景视频");
      pickBtn.setAttribute("aria-haspopup", "dialog");
      pickBtn.title = "选择背景视频（本地目录 / 本地文件）";
      pickBtn.innerHTML = ICON_VIDEO;
      pickBtn.addEventListener("click", togglePicker);

      pauseBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        // 有视频就翻转暂停态；纯图片壁纸时该按钮无意义，直接忽略。
        if (!(activeVideo() instanceof HTMLVideoElement)) return;
        localState.userPaused = !localState.userPaused;
        syncPlaybackPolicy();
        renderButtons();
        update();
      });
      toggleBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        localState.userHidden = !localState.userHidden;
        if (localState.userHidden) {
          document.documentElement.dataset.bcUserHidden = "true";
        } else {
          document.documentElement.removeAttribute("data-bc-user-hidden");
        }
        syncPlaybackPolicy();
        renderButtons();
        update();
      });

      // 进度条在左、按钮分两侧：暂停在进度条左侧，选视频与开关在最右。
      host.append(pauseBtn, range, label, pickBtn, toggleBtn);
      corner.append(host);
      renderButtons();
      // input=按住拖动，change=松手提交：拖动期间暂停同步，松手才 seek，
      // 否则 timeupdate 会和拇指打架。
      range.addEventListener("input", () => {
        scrubbing = true;
      });
      range.addEventListener("change", () => {
        scrubbing = false;
        const video = activeVideo();
        if (!(video instanceof HTMLVideoElement)) return;
        const duration = video.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;
        const ratio = Number(range.value) / Number(range.max);
        try {
          video.currentTime = Math.min(Math.max(ratio * duration, 0), duration);
        } catch {
          /* 元数据未就绪时 seek 抛错无害 */
        }
        update();
      });
      return true;
    }

    function remove() {
      host?.remove();
      host = null;
      range = null;
      label = null;
      pauseBtn = null;
      toggleBtn = null;
      pickBtn = null;
      closePicker();
      scrubbing = false;
      bindVideo(null);
    }

    // 两个按钮的图标/语义跟着真实状态走：暂停态显示播放图标，
    // 隐藏态显示"眼睛被划掉"，并按状态改写 aria-label 与 title。
    const ICON_PAUSE =
      '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/></svg>';
    const ICON_PLAY =
      '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 3.2c0-.6.7-1 1.2-.7l6.3 4.1c.5.3.5 1 0 1.3l-6.3 4.1c-.5.3-1.2-.1-1.2-.7V3.2z"/></svg>';
    const ICON_ON =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4S1.5 8 1.5 8z" stroke-linecap="round"/><circle cx="8" cy="8" r="1.8" fill="currentColor" stroke="none"/></svg>';
    const ICON_OFF =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4S1.5 8 1.5 8z" stroke-linecap="round"/><path d="M3 13 13 3" stroke-linecap="round"/></svg>';
    const ICON_VIDEO =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="1.8" y="3.8" width="8.6" height="8.4" rx="1.6"/><path d="M10.4 7.3 14 5.4v5.2l-3.6-1.9" stroke-linejoin="round"/></svg>';

    // ---- 标题栏「选择背景视频」浮层 ----
    // 数据面：目录来自 localStorage（与美化控制台同一个键），点一项交给
    // /ui/video-dir/apply；「选择文件…」走原生选择器 + /ui/apply-picked。
    // 两条路都是 source:"local" + persistTheme:false，不复制、不存主题。
    const VIDEO_DIR_KEY = "beauticode-video-dir";
    const VIDEO_CURRENT_KEY = "beauticode-video-current";
    let toastTimer = null;

    function readStore(key) {
      try {
        return localStorage.getItem(key) || "";
      } catch {
        return "";
      }
    }

    function writeStore(key, value) {
      try {
        if (value) localStorage.setItem(key, value);
        else localStorage.removeItem(key);
      } catch {
        /* 隐私模式不可写，忽略 */
      }
    }

    function formatSize(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return "";
      const mb = bytes / (1024 * 1024);
      return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
    }

    function toast(message) {
      if (!message) return;
      let node = document.querySelector(".beauticode-toast");
      if (!node) {
        node = document.createElement("div");
        node.className = "beauticode-toast";
        document.body.append(node);
      }
      node.textContent = message;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        node?.remove();
      }, 2600);
    }

    async function uiPost(url, body) {
      const response = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const data = await response.json().catch(() => null);
      if (!data) throw new Error(`请求失败（${response.status}）`);
      if (data.ok === false) throw new Error(data.error || "操作失败。");
      return data;
    }

    function closePicker() {
      if (picker) picker.hidden = true;
    }

    function placePicker() {
      if (!picker || !pickBtn) return;
      const rect = pickBtn.getBoundingClientRect();
      const width = 300;
      const viewport = globalThis.innerWidth || 1280;
      const right = Math.max(8, Math.min(viewport - width - 8, viewport - rect.right));
      picker.style.right = `${Math.round(right)}px`;
      picker.style.top = `${Math.round(rect.bottom + 8)}px`;
    }

    function ensurePicker() {
      if (picker?.isConnected) return picker;
      picker = document.createElement("div");
      picker.className = "beauticode-picker";
      picker.hidden = true;
      picker.setAttribute("role", "dialog");
      picker.setAttribute("aria-label", "选择背景视频");

      const head = document.createElement("div");
      head.className = "beauticode-picker-head";
      const title = document.createElement("span");
      title.className = "beauticode-picker-title";
      title.textContent = "背景视频";
      const fileBtn = document.createElement("button");
      fileBtn.type = "button";
      fileBtn.textContent = "选择文件…";
      fileBtn.title = "用系统文件选择器挑一个视频，直接应用（不复制）";
      const dirBtn = document.createElement("button");
      dirBtn.type = "button";
      dirBtn.textContent = "选目录…";
      dirBtn.title = "指定本地视频目录，之后可在这里快速切换";
      head.append(title, fileBtn, dirBtn);

      pickerList = document.createElement("div");
      pickerList.className = "beauticode-picker-list";
      pickerList.setAttribute("role", "listbox");

      pickerEmpty = document.createElement("div");
      pickerEmpty.className = "beauticode-picker-empty";
      pickerEmpty.hidden = true;

      picker.append(head, pickerList, pickerEmpty);
      document.body.append(picker);

      fileBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void pickVideoFile();
      });
      dirBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void pickVideoDir();
      });
      picker.addEventListener("mousedown", (event) => event.stopPropagation());

      if (!pickerWired) {
        pickerWired = true;
        document.addEventListener(
          "mousedown",
          (event) => {
            if (!picker || picker.hidden) return;
            if (picker.contains(event.target) || pickBtn?.contains(event.target)) return;
            closePicker();
          },
          true,
        );
        document.addEventListener("keydown", (event) => {
          if (event.key === "Escape") closePicker();
        });
        globalThis.addEventListener("resize", () => {
          if (picker && !picker.hidden) placePicker();
        });
      }
      return picker;
    }

    async function loadPickerList() {
      ensurePicker();
      pickerList.replaceChildren();
      pickerEmpty.hidden = true;
      const dir = readStore(VIDEO_DIR_KEY);
      if (!dir) {
        pickerEmpty.hidden = false;
        pickerEmpty.textContent =
          "还没有设置视频目录。可以点「选目录…」挑一个文件夹，或用「选择文件…」直接选单个视频。";
        return;
      }
      pickerEmpty.hidden = false;
      pickerEmpty.textContent = "正在读取目录…";
      try {
        const data = await uiPost("/__beauticode/ui/video-dir/list", { dir });
        const videos = Array.isArray(data.videos) ? data.videos : [];
        if (!videos.length) {
          pickerEmpty.textContent = "这个目录里没有 .mp4 / .mov 视频。";
          return;
        }
        pickerEmpty.hidden = true;
        const current = readStore(VIDEO_CURRENT_KEY);
        for (const video of videos) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "beauticode-picker-item";
          item.dataset.path = video.path;
          item.setAttribute("role", "option");
          item.setAttribute("aria-selected", String(video.path === current));
          item.title = video.path;
          const nameEl = document.createElement("span");
          nameEl.textContent = video.name;
          const meta = document.createElement("span");
          meta.className = "beauticode-picker-meta";
          meta.textContent = video.playable ? formatSize(video.size) : "过大";
          item.append(nameEl, meta);
          if (!video.playable) item.disabled = true;
          else item.addEventListener("click", () => void applyDirVideo(video.path));
          pickerList.append(item);
        }
      } catch (error) {
        pickerEmpty.hidden = false;
        pickerEmpty.textContent = error instanceof Error ? error.message : String(error);
      }
    }

    async function applyDirVideo(filePath) {
      try {
        closePicker();
        await uiPost("/__beauticode/ui/video-dir/apply", { path: filePath });
        writeStore(VIDEO_CURRENT_KEY, filePath);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      }
    }

    async function pickVideoFile() {
      try {
        const picked = await uiPost("/__beauticode/ui/pick", { kind: "video" });
        if (picked.cancelled) return;
        if (!picked.selectionId) throw new Error("没有拿到选择结果。");
        closePicker();
        const applied = await uiPost("/__beauticode/ui/apply-picked", {
          selectionId: picked.selectionId,
        });
        if (applied.appliedPath) writeStore(VIDEO_CURRENT_KEY, applied.appliedPath);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      }
    }

    async function pickVideoDir() {
      try {
        const data = await uiPost("/__beauticode/ui/video-dir", {
          dir: readStore(VIDEO_DIR_KEY),
        });
        if (data.cancelled) return;
        writeStore(VIDEO_DIR_KEY, data.dir || "");
        await loadPickerList();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      }
    }

    function togglePicker(event) {
      event?.stopPropagation?.();
      ensurePicker();
      if (!picker.hidden) {
        closePicker();
        return;
      }
      placePicker();
      picker.hidden = false;
      void loadPickerList();
    }

    function renderButtons() {
      if (!pauseBtn || !toggleBtn) return;
      const video = activeVideo();
      const isVideo = video instanceof HTMLVideoElement;
      // 纯图片壁纸：暂停无意义，按钮禁用但仍占位，避免头部跳动。
      pauseBtn.disabled = !isVideo;
      pauseBtn.style.opacity = isVideo ? "" : "0.4";
      const paused = isVideo && (localState.userPaused || video.paused);
      pauseBtn.innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
      pauseBtn.setAttribute("aria-label", paused ? "继续背景视频" : "暂停背景视频");
      pauseBtn.setAttribute("aria-pressed", String(paused));

      const hidden = localState.userHidden === true;
      toggleBtn.innerHTML = hidden ? ICON_OFF : ICON_ON;
      toggleBtn.setAttribute("aria-label", hidden ? "开启背景壁纸" : "关闭背景壁纸");
      toggleBtn.setAttribute("aria-pressed", String(hidden));
    }

    function update() {
      const slot = mountedCurrentSlot();
      // 没有任何已提交的背景（清空 / 应用失败）：整块移除，角槽 :empty 自动隐藏。
      const hasBackground =
        slot != null &&
        committedPayload != null &&
        committedPayload.media !== "clear";
      if (!hasBackground) {
        remove();
        return;
      }
      if (!ensureDom()) return;
      const video = activeVideo();
      const ready = slot.dataset.bcVideoReady === "true";
      const isVideo = video instanceof HTMLVideoElement && ready === true;
      // 图片壁纸没有播放进度，进度条与时间隐藏，但两个按钮保留——
      // 「关闭壁纸」对图片同样有用。
      range.hidden = !isVideo;
      label.hidden = !isVideo;
      if (!isVideo) {
        bindVideo(null);
        renderButtons();
        return;
      }
      bindVideo(video);
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const position = Number.isFinite(video.currentTime)
        ? Math.max(0, video.currentTime)
        : 0;
      if (!scrubbing && duration > 0) {
        range.value = String(Math.round((position / duration) * Number(range.max)));
      }
      label.textContent = `${formatTime(position)} / ${formatTime(duration)}`;
      renderButtons();
    }

    // 角槽惰性渲染、视频元素随每次 apply 重建：一秒一拍的轮询兜住挂载/卸载
    // 和 DSH 重建头部的场景；平时的平滑跟进由 timeupdate（约 4Hz）负责。
    setInterval(update, 1_000);
    update();
  })();

  const onEvent = (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (payload?.type === "mode") void applyModes(payload).catch(() => {});
        else if (payload?.type === "apply") scheduleBackground(payload);
      } catch {
        /* The stream continues with the next valid frame. */
      }
  };
  const eventsUrl = `/__beauticode/events?clientId=${encodeURIComponent(clientId)}`;
  if (globalThis.__beauticodeTransport) {
    globalThis.__beauticodeTransport.events(eventsUrl, onEvent);
  } else {
    const events = new EventSource(eventsUrl);
    events.onmessage = onEvent;
  }

  setInterval(() => {
    if (
      !committedPayload ||
      activePayload !== committedPayload ||
      renderPhase !== "ready"
    ) {
      return;
    }
    if (committedPayload.media === "clear") {
      void acknowledgeRender(committedPayload, true, false).catch(() => {});
      return;
    }
    const slot = mountedCurrentSlot();
    if (!slot) return;
    if (committedPayload.media === "image") {
      const image = slot.querySelector?.("img");
      if (
        image?.isConnected === true &&
        image.complete &&
        image.naturalWidth > 0 &&
        image.naturalHeight > 0
      ) {
        void acknowledgeRender(committedPayload, true, true).catch(() => {});
      }
      return;
    }
    const video = activeVideo();
    if (
      committedPayload.media === "video" &&
      video instanceof HTMLVideoElement
    ) {
      // A heartbeat is observational, not a second render verdict. Playback can
      // briefly pause while Chromium changes modes or refills an 8K buffer; do
      // not downgrade an already-rendered generation or fail a pending one.
      // Report the real first-frame state: a committed video that still only
      // shows its poster must not be acked as video-ready (see settleCommittedVideo).
      void acknowledgeRender(committedPayload, true, true, null, {
        videoReady: slot.dataset.bcVideoReady === "true",
      }).catch(() => {});
    }
  }, 1_000);
})();
