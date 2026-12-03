(() => {
  "use strict";
  if (globalThis.BeauticodeSurfaceAlpha) return;

  const STORAGE_KEY = "beauticode-surface-alpha";
  // The switch this replaces kept a single all-or-nothing preference key.
  const LEGACY_KEY = "beauticode-readable-surfaces";
  const root = document.documentElement;

  // Four independent opacity knobs for the surfaces that paint over the
  // wallpaper, all on a 0 = fully see-through to 1 = fully opaque scale.
  //
  // `rail` (左侧栏) and `chat` (会话区) are the base pair. The left rail —
  // the menu column plus the 工作区会话目录 — and the conversation area each
  // read their own --bc-rail-mix / --bc-chat-mix. They used to share one 界面
  // knob; the user then asked to dial the two regions separately, so a value
  // can no longer disagree with itself — each region simply has its own.
  //
  // `panel` is the 功能面板: settings dialog, menus, popovers, the plugin page
  // and the pending-interaction cards. `composer` is the chat input box — plus
  // the 任务列表 (todo) card docked right above it: that card is a SIBLING of
  // the composer, not a child, so it needs naming here or it would stay at the
  // region alpha while the box it sits on moved. Both are
  // overrides that sit on top of the base pair: they start opaque so the shipped
  // look is an opaque plate over whatever the region alphas are.
  //
  // rail/chat default to 0.2 rather than following anything else: that is the
  // see-through look picked for them, and an untouched profile renders both
  // regions at 20%.
  //
  // `textColor` (会话字体颜色) is not a unit: it is a #rrggbb string repainting
  // the conversation transcript text only, or "" for "follow the theme". It shares the
  // store with the alphas so one profile carries the whole surface look.
  const DEFAULTS = { panel: 1, composer: 1, rail: 0.2, chat: 0.2, textColor: "" };
  const state = { ...DEFAULTS };

  function clampUnit(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(1, Math.max(0, n));
  }

  // A font color is a #rrggbb string or "" ("follow the theme"); anything
  // else from storage or a caller is ignored rather than applied blindly.
  function normalizeTextColor(value) {
    if (value == null || value === "") return "";
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : null;
  }

  function readStored() {
    try {
      const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        // The interface alpha used to be one shared `ui` value for the rail
        // and the conversation area. A profile carrying only `ui` (written by
        // the previous build) must keep that look on both new knobs rather
        // than snapping to defaults — so `ui` seeds whichever of rail/chat it
        // still controls, and is then dropped.
        const seed = clampUnit(parsed?.ui) ?? clampUnit(parsed?.rail) ?? DEFAULTS.rail;
        return {
          panel: clampUnit(parsed?.panel) ?? DEFAULTS.panel,
          composer: clampUnit(parsed?.composer) ?? DEFAULTS.composer,
          // A profile written before the sliders existed carries neither key,
          // so fall back to the shipped default instead of leaving it undefined.
          rail: clampUnit(parsed?.rail) ?? seed,
          chat: clampUnit(parsed?.chat) ?? seed,
          // A profile written before the knob existed carries no color; a
          // corrupt one falls back to "follow the theme" the same way.
          textColor: normalizeTextColor(parsed?.textColor) ?? DEFAULTS.textColor,
        };
      }
      // Migrate the old switch: "off" meant both surfaces were see-through.
      // It said nothing about the region alphas, so those keep their default.
      if (globalThis.localStorage?.getItem(LEGACY_KEY) === "false") {
        return { panel: 0, composer: 0, rail: DEFAULTS.rail, chat: DEFAULTS.chat, textColor: DEFAULTS.textColor };
      }
    } catch {
      // Private mode or a corrupt value must not change the shipped look.
    }
    return { ...DEFAULTS };
  }

  function writeStored() {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage can be denied; the current page still honors the selection.
    }
  }

  // Percentages feed color-mix() the same way --bc-surface-mix does. One
  // decimal keeps a drag feeling continuous without noisy style values.
  function mixPercent(value) {
    return `${Math.round(value * 1000) / 10}%`;
  }

  function apply() {
    // --bc-rail-mix and --bc-chat-mix are the two region alphas client.js
    // feeds to its tiers: the rail pair paints the left column, the chat pair
    // paints the conversation area.
    root.style.setProperty("--bc-rail-mix", mixPercent(state.rail));
    root.style.setProperty("--bc-chat-mix", mixPercent(state.chat));
    root.style.setProperty("--bc-panel-mix", mixPercent(state.panel));
    root.style.setProperty("--bc-composer-mix", mixPercent(state.composer));
    // The plugin page's dim-label rescue only means anything while the plate
    // is actually painting something.
    root.dataset.bcReadableSurfaces = String(state.panel > 0);
    // 字体颜色："" = 跟随主题文字色。设色时挂上 --bc-text-color 并打标记，
    // CSS 只在标记存在时把 label token 换成这一个颜色。
    if (state.textColor) {
      root.style.setProperty("--bc-text-color", state.textColor);
      root.dataset.bcTextColor = "true";
    } else {
      root.style.removeProperty("--bc-text-color");
      delete root.dataset.bcTextColor;
    }
    globalThis.dispatchEvent?.(new CustomEvent("beauticode-surface-alpha-change"));
  }

  const style = document.createElement("style");
  style.dataset.beauticodeReadability = "true";
  style.textContent = `
:root{
  /* Matches DEFAULTS so the first paint is already the shipped 20% before
     the inline values land; client.js reads these through var(--bc-rail-mix,20%)
     / var(--bc-chat-mix,20%) on body, and the shipped CSS must agree or the
     regions would flash at different alphas. */
  --bc-rail-mix:20%;
  --bc-chat-mix:20%;
  --bc-panel-mix:100%;
  --bc-composer-mix:100%;
}
html[data-bc-active="true"] body{
  --bc-readable-base:var(--dsw-static-neutral-bluish-800,#232833);
}
html[data-bc-active="true"][data-bc-resolved-tone="light"] body{
  --bc-readable-base:var(--dsw-static-neutral-bluish-00,#fff);
}
html[data-bc-active="true"] body{
  --bc-panel-fill:color-mix(in srgb,var(--bc-readable-base) var(--bc-panel-mix),transparent);
  --bc-composer-fill:color-mix(in srgb,var(--bc-readable-base) var(--bc-composer-mix),transparent);
  /* 卡片级底色默认跟会话区（chat 旋钮）。右侧的变更/预览分栏（diff、代码对比、
     文件预览）不在 [data-changed-files] 卡片作用域内，拿不到下面那条 composer
     覆盖，会退回 DSH 主题里不透明的 card-fill，压在壁纸上是死白一块。 */
  --dsw-alias-card-fill:color-mix(in srgb,var(--bc-readable-base) var(--bc-chat-mix,20%),transparent);
  --dsw-alias-card-fill-hover:color-mix(in srgb,var(--bc-readable-base) var(--bc-chat-mix,20%),transparent);
}
/* 会话字体颜色：默认跟随主题 label token，各自明暗有别。用户设色时只作用于
   消息正文——data-conversation-scroll 下 composer 座位的兄弟节点（对话流）。
   composer 座位（data-conversation-region="composer"：输入框、任务面板、hero
   都在其内）保持主题文字色；侧栏、面板、标题栏同样不动。
   按钮上的反白字、状态色等显式颜色不动，避免出现看不清的组合。 */
html[data-bc-active="true"][data-bc-text-color="true"] [data-conversation-region="chat"] [data-conversation-scroll] > :not([data-conversation-region="composer"]){
  color:var(--bc-text-color);
  --dsw-alias-label-primary:var(--bc-text-color);
  --dsw-alias-label-secondary:var(--bc-text-color);
  --dsw-alias-label-tertiary:var(--bc-text-color);
  --dsw-alias-label-caption:var(--bc-text-color);
}
/* 会话滚动条：隐藏（滚动本身不受影响，滚轮/触控板照常用）。
   DSH 用 ::-webkit-scrollbar 自绘滚动条，display:none 整条拿掉；
   scrollbar-width:none 兜住非 WebKit 的标准路径。 */
html[data-bc-active="true"] [data-conversation-scroll]{
  scrollbar-width:none;
}
html[data-bc-active="true"] [data-conversation-scroll]::-webkit-scrollbar{
  display:none;
  width:0;
  height:0;
}
/* 工具卡展开的代码/diff 面板（ToolRow details body 与 markdown/web 代码块）：
   shiki 的 pre 背景读 --dsl-code-block-background（=markdown-code-block），
   外层卡读 markdown-code-block / turn-trigger-bg。全部压成透明，透出中栏的
   半透明白层——代码块不再自带白底蒙版；语法高亮文字色不受影响。 */
html[data-bc-active="true"] [data-tool] :is(
  pre,
  code
){
  background:transparent !important;
  --dsl-code-block-background:transparent !important;
}
html[data-bc-active="true"] [data-tool],
html[data-bc-active="true"] [data-tool] [class*="_block_"],
html[data-bc-active="true"] [data-tool] [class*="_details"]{
  --dsw-alias-markdown-code-block:transparent !important;
  --dsw-alias-markdown-code-block-banner:transparent !important;
  background-color:transparent !important;
}
/* 会话流里的实心卡片：「已编辑 N 个文件」改动卡（[data-changed-files]，
   头部 --changes-fill 读 card-fill）与工具行（[data-tool]，读 bg-base /
   markdown-code-block）。body 级 token 重定义够不到卡片内部（静态色在
   卡片根才解析），所以在卡片根上把相关 fill 重定义为会话区浓度
   （--bc-chat-mix）的半透明色——不透明度旋钮从此管得住它们。 */
html[data-bc-active="true"] :is(
  [data-changed-files],
  [data-tool],
  [data-presented-file]
){
  /* 浓度跟会话区（chat 旋钮）一致：卡片与消息流同层，调会话区透明度时一起变。
     之前挂的是输入框旋钮，默认 100% 会整块糊死壁纸。 */
  --dsw-alias-card-fill:color-mix(in srgb,var(--bc-readable-base) var(--bc-chat-mix,20%),transparent);
  --dsw-alias-card-fill-hover:color-mix(in srgb,var(--bc-readable-base) var(--bc-chat-mix,20%),transparent);
  /* 会话流内的中性 Tag（退出码徽章 tone=neutral 读 bg-module-platform）：
     body 级该 token 跟随 rail 浓度，会话区调透明时徽章纹丝不动；在这里
     改挂 composer 浓度。菜单/浮层等真正的 chrome 不在卡片内，不受影响。 */
  --dsw-alias-bg-module-platform:var(--bc-composer-fill);
}

/* 排队消息面板（[data-queue-dock]）：底色来自 .panel:before 的
   --dsw-specific-menu（body 级没覆盖这个 token，整块实心）。在 dock 上
   重定义 menu token 为会话区浓度半透明色，伪元素随之透明；面板内的
   文件行读 bg-base，同样跟着变。 */
html[data-bc-active="true"] [data-queue-dock]{
  /* 排队面板紧贴输入框，视觉上是 composer 的一部分：浓度跟输入框一致。
     ×1.4 会让它比输入框实 40%，用户要求完全一致 → 直接挂 composer-fill
     本体（与输入框同一个颜色变量）。另外 .panel::before 自带
     backdrop-filter: var(--dsw-menu-backdrop-filter)（blur 毛玻璃），输入
     卡没有——毛玻璃会把壁纸糊亮一层，看起来永远比输入框"实"，所以这里
     一并关掉，让两层真正同源。 */
  --dsw-specific-menu:var(--bc-composer-fill);
  --dsw-menu-backdrop-filter:none;
}
/* DSH settings are body portals; its sticky composer sits over the transcript.
   Protect the actual surface, rather than keying it to a conversation phase or
   a dim preference. Local aliases also beat gallery's body overrides.
   Semantic roles and data-composer-card are shipped DSH contracts, not hashes.
   The groups below no longer share one switch: each reads its own mix, so the
   panel and the input box can be dialled independently. */
html[data-bc-active="true"] :is(
  [role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],
  [role="tooltip"],
  /* DSH pending-interaction panels — user questions, plan review and approval —
     are NOT dialogs. Each is a transparent flex frame wrapping an inner card
     that paints var(--dsw-specific-input-major), the very token this bridge
     re-expresses as translucent, so the transcript bled through the question
     card. Target the inner card by the stable data-* key on its frame (the
     class names are CSS-module hashes and must not be relied on): painting the
     frame instead would produce a solid bar across its side padding. */
  [data-question-key] > section,
  [data-plan-review-key] > section,
  [data-approval-key] > div,
  /* The standalone plugin page has separate reading regions. Keep its frame
     transparent so wallpaper remains visible between groups. Empty/offline
     states are direct paragraphs; failures wrap an alert and retry control. */
  [data-plugin-panel] > header,
  [data-plugin-panel] [data-plugin-group],
  [data-plugin-panel] [data-plugin-detail],
  [data-plugin-panel] [data-plugin-item-detail],
  [data-plugin-panel] [data-plugin-row-detail],
  [data-plugin-panel] [data-plugin-config],
  [data-plugin-panel] [data-plugin-loading],
  [data-plugin-panel] > p,
  [data-plugin-panel] > div:has(> [role="alert"]),
  [data-plugin-panel] [data-plugin-package],
  [data-plugin-panel] [data-plugin-item]
){
  --dsw-alias-bg-base:var(--bc-panel-fill);
  --dsw-alias-bg-layer-1:var(--bc-panel-fill);
  --dsw-alias-bg-layer-2:var(--bc-panel-fill);
  --dsw-alias-bg-layer-3:var(--bc-panel-fill);
  --dsw-alias-bg-overlay:var(--bc-panel-fill);
  --dsw-specific-input-major:var(--bc-panel-fill);
  --dsw-specific-menu:var(--bc-panel-fill);
  --dsw-alias-tooltip-bg:var(--bc-panel-fill);
  background-color:var(--bc-panel-fill);
}
/* The chat composer gets its own knob: it is the surface stared at longest, so
   it is allowed to be more opaque — or more see-through — than the panels
   around it. */
html[data-bc-active="true"] [data-composer-card]{
  --dsw-alias-bg-base:var(--bc-composer-fill);
  --dsw-alias-bg-layer-1:var(--bc-composer-fill);
  --dsw-alias-bg-layer-2:var(--bc-composer-fill);
  --dsw-alias-bg-layer-3:var(--bc-composer-fill);
  --dsw-alias-bg-overlay:var(--bc-composer-fill);
  --dsw-specific-input-major:var(--bc-composer-fill);
  --dsw-specific-menu:var(--bc-composer-fill);
  --dsw-alias-tooltip-bg:var(--bc-composer-fill);
  background-color:var(--bc-composer-fill);
}
/* The 任务列表 (todo) card docks above the input box as its SIBLING — the
   composer rule above does not contain it. Its root plate paints
   var(--dsw-specific-menu), so re-point that token here with the same fill as
   the composer: one knob drives the box and the list docked on it.
   data-testid="todo-panel" is a stable DSH contract (the local class is the
   CSS-module hash w9rwOa_*). Shares the composer's fill so a 0% input box is
   not left floating over an opaque card behind it. */
html[data-bc-active="true"] [data-testid="todo-panel"]{
  --dsw-specific-menu:var(--bc-composer-fill);
  background-color:var(--bc-composer-fill);
  /* backdrop-filter over a translucent fill smears the wallpaper double; the
     plate itself already carries the blur-free translucency the knob sets. */
  backdrop-filter:none;
}

/* The remaining frosted surfaces read the same pair
   (--dsw-specific-menu fill + --dsw-menu-backdrop-filter blur). They are all
   composer-adjacent chrome, so they take the composer fill and lose the blur
   the same way the queue dock does — one knob drives every floating plate.
   Contracts: [data-goal-bar] (GoalBar.tsx:91/135), [data-cordis-panel]
   (CordisPanel.tsx:460), [data-composer-stat] popovers (StatsPills /
   TurnUsagePanel portals), ContextMeter dialog (role="dialog" anchored from
   the meter), schedule menus ([data-schedule-reminder-entry] trigger, its
   TaskMenu .list and catalog .menu) and date/time PickerPopover (no stable
   data attr — scoped to the schedule module's portal class). */
html[data-bc-active="true"] :is(
  [data-goal-bar],
  [data-cordis-panel],
  [data-composer-stat],
  [data-schedule-reminder-entry]
){
  --dsw-specific-menu:var(--bc-composer-fill);
  --dsw-menu-backdrop-filter:none;
}
/* Portal-only popovers without stable data attrs: ContextMeter / stat-dialog
   / PickerPopover / catalog menu render through createPortal with local
   CSS-module classes; catch them by their fill+blur signature is fragile, so
   key off role="dialog" portals that read --dsw-specific-menu. */
html[data-bc-active="true"] [role="dialog"]{
  --dsw-specific-menu:var(--bc-composer-fill);
  /* The earlier panel-scope rule paints dialogs with --bc-panel-fill; these
     frosted plates sit directly over the wallpaper like the composer, so the
     composer fill wins (later rule, same specificity) and the blur dies —
     no double smear, one knob for every floating plate. */
  --dsw-menu-backdrop-filter:none;
}

/* 插件页（[data-plugin-panel]）的整页卡片 — 内置插件配置/实验性插件/已安装
   插件的 group 板与行卡 — 上面那条 panel-scope 规则把它们挂到了「功能面板」
   旋钮（--bc-panel-fill，默认 100% 全实），插件页因此整页白板。用户选择让
   插件页永远跟会话区一样透：这里（更后的规则、同优先级）改挂会话区浓度
   挂 var(--bc-composer-fill) 跟输入框一致，面板旋钮不再管插件页。 */
html[data-bc-active="true"] [data-plugin-panel] :is(
  [data-plugin-group],
  [data-plugin-item],
  [data-plugin-package],
  [data-plugin-detail]
){
  --dsw-alias-bg-base:var(--bc-composer-fill) !important;
  --dsw-alias-bg-layer-1:var(--bc-composer-fill) !important;
  --dsw-alias-bg-layer-2:var(--bc-composer-fill) !important;
  --dsw-alias-bg-layer-3:var(--bc-composer-fill) !important;
  --dsw-alias-settings-card-fill:var(--bc-composer-fill) !important;
  background-color:var(--bc-composer-fill) !important;
}
/* 卡片内部任何子面板（icon 底、注册表块、guide 块、详情页字段区）也统一压到
   会话浓度，防止内层残留实心；hover/active 反馈交给透明度叠加，不受影响。
   详情页的字段（运行限制/模型选择等 settings 表单，settings-card-fill 读
   bg-layer-2）挂在 [data-plugin-detail] 分支下——不在任何 group 里，所以
   这里同时从 group 和 detail 两个分支向下覆盖。 */
html[data-bc-active="true"] [data-plugin-panel] :is(
  [data-plugin-detail],
  [data-plugin-item-detail],
  [data-plugin-row-detail]
),
html[data-bc-active="true"] [data-plugin-panel] :is(
  [data-plugin-detail],
  [data-plugin-item-detail],
  [data-plugin-row-detail]
) :is(
  [data-plugin-config],
  [data-plugin-rows]
){
  --dsw-alias-bg-layer-1:var(--bc-composer-fill) !important;
  --dsw-alias-bg-layer-2:var(--bc-composer-fill) !important;
  --dsw-alias-bg-layer-3:var(--bc-composer-fill) !important;
  --dsw-alias-settings-card-fill:var(--bc-composer-fill) !important;
  background-color:var(--bc-composer-fill) !important;
  /* backdrop-filter 同理关闭：详情页任何残余毛玻璃都会重新垫白。 */
  backdrop-filter:none !important;
}
/* Keep host geometry and radii: groups have no padding, so adding a radius
   would expose wallpaper behind the first letter of their heading. */
html[data-bc-active="true"][data-bc-readable-surfaces="true"] [data-plugin-panel]{
  --dsw-alias-label-tertiary:var(--dsw-alias-label-secondary);
  --dsw-alias-label-caption:var(--dsw-alias-label-secondary);
}
/* Preserve the host's translucent hover feedback over the plate. Using an
   image layer keeps the plate at its configured alpha even in gallery/video
   mode. */
html[data-bc-active="true"][data-bc-readable-surfaces="true"] [data-plugin-panel] :is([data-plugin-package],[data-plugin-item]):hover{
  background-image:linear-gradient(var(--dsw-alias-interactive-bg-hover),var(--dsw-alias-interactive-bg-hover));
}
`;
  document.head.append(style);



  Object.assign(state, readStored());
  apply();

  globalThis.BeauticodeSurfaceAlpha = {
    get: () => ({ ...state }),
    set(patch) {
      if (!patch || typeof patch !== "object") return { ...state };
      // Driven by the knob list rather than one `if` per key: a new knob
      // only has to land in DEFAULTS to be wired end to end.
      // Each knob normalizes through its own parser — units clamp to 0-1,
      // textColor is a #rrggbb string ("" clears back to "follow the theme").
      for (const knob of Object.keys(DEFAULTS)) {
        if (!(knob in patch)) continue;
        const next = knob === "textColor" ? normalizeTextColor(patch[knob]) : clampUnit(patch[knob]);
        if (next != null) state[knob] = next;
      }
      writeStored();
      apply();
      return { ...state };
    },
    clear() {
      Object.assign(state, DEFAULTS);
      writeStored();
      apply();
      return { ...state };
    },
  };
  // Another tab of this profile may have moved a slider.
  globalThis.addEventListener?.("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    Object.assign(state, readStored());
    apply();
  });
})();
