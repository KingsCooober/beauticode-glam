//hello,starstreaming
// 已停用：内置「画窗」主题与水波氛围层下线，壁纸统一由 client.js 的媒体舞台渲染。
// 本文件不再被 browser-injection 注入（SCRIPT_PATHS 里已移除），保留仅为路由兼容。
(() => {
  "use strict";

  const STYLE_ID = "beauticode-atmosphere-style";
  const ROOT_ID = "beauticode-gallery-bg";
  const CANVAS_URL =
    (typeof globalThis !== "undefined" && globalThis.__BEAUTICODE_CANVAS_URL) ||
    "/__beauticode/themes/bg-canvas.png?v=uhd";

  function createWaterSim(simWidth, simHeight) {
    const width = Math.max(24, simWidth | 0);
    const height = Math.max(16, simHeight | 0);
    let current = new Float32Array(width * height);
    let next = new Float32Array(width * height);
    let clock = 0;

    function poke(cx, cy, strength, radius) {
      const x0 = cx | 0;
      const y0 = cy | 0;
      const rad = Math.max(1, radius);
      const r2 = rad * rad;
      const reach = Math.ceil(rad);
      for (let y = -reach; y <= reach; y += 1) {
        for (let x = -reach; x <= reach; x += 1) {
          const px = x0 + x;
          const py = y0 + y;
          if (px < 1 || py < 1 || px >= width - 1 || py >= height - 1) continue;
          const falloff = (x * x + y * y) / r2;
          if (falloff > 1) continue;
          current[py * width + px] += strength * (0.5 + 0.5 * Math.cos(Math.PI * Math.sqrt(falloff)));
        }
      }
    }

    function step(dt) {
      clock += dt;
      for (let y = 1; y < height - 1; y += 1) {
        let i = y * width + 1;
        for (let x = 1; x < width - 1; x += 1, i += 1) {
          next[i] =
            ((current[i - 1] + current[i + 1] + current[i - width] + current[i + width]) * 0.5 -
              next[i]) *
              0.9855 +
            0.0024 * Math.sin(clock * 0.7 + x * 0.05 + y * 0.021) +
            0.0019 * Math.sin(clock * 0.43 - x * 0.023 + y * 0.041);
        }
      }
      const swap = current;
      current = next;
      next = swap;
    }

    return {
      width,
      height,
      poke,
      step,
      heights() {
        return current;
      },
    };
  }

  function ensureStyle() {
    if (typeof document === "undefined") return null;
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
      document.head.append(style);
    }
    style.textContent = `
/* 画窗壁纸已并入壁纸舞台：图片仍由 stage 的 media slot 正常渲染，这里只负责
   叠一层水波 canvas，并把画窗专属的半透明配色挂到 body 上。
   这样布局 / 水平位置 / 旋转 / 关闭壁纸对画窗同样生效，也省掉一份 4K 解码。 */
.beauticode-water{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;mix-blend-mode:soft-light;opacity:.32}
html[data-bc-gallery="true"],html[data-bc-gallery="true"] body{background:transparent!important}
html[data-bc-gallery="true"] body{
  --dsw-alias-bg-base:rgba(17,20,27,.10);
  --dsw-alias-bg-layer-1:rgba(26,30,39,.28);
  --dsw-alias-bg-layer-2:rgba(35,40,51,.32);
  --dsw-alias-bg-overlay:rgba(17,20,27,.12);
  --dsw-specific-sidebar-fill:rgba(23,27,35,.36);
}
html[data-bc-resolved-tone="light"][data-bc-gallery="true"] body{
  --dsw-alias-bg-base:rgba(248,250,252,.12);
  --dsw-alias-bg-layer-1:rgba(255,255,255,.28);
  --dsw-alias-bg-layer-2:rgba(248,250,252,.32);
  --dsw-alias-bg-overlay:rgba(255,255,255,.14);
  --dsw-specific-sidebar-fill:rgba(255,255,255,.36);
}
html[data-bc-gallery="true"] #root{position:relative;z-index:1;background:transparent!important}
html[data-bc-fish="true"] #root{opacity:0!important;visibility:hidden!important;pointer-events:none!important}
`;
    return style;
  }

  const runtime = {
    windowMode: "closed",
    // 当前挂载的水波层：{ canvas, water, raf, lastTick }
    water: null,
  };

  function attachWater(canvas) {
    const dpr = () => Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    let sim = null;
    let output = null;
    let work = null;
    let last = null;

    function sizeSim() {
      const width = Math.max(32, canvas.clientWidth || window.innerWidth || 1);
      const height = Math.max(32, canvas.clientHeight || window.innerHeight || 1);
      const pixel = dpr();
      canvas.width = Math.round(width * pixel);
      canvas.height = Math.round(height * pixel);
      const simWidth = Math.max(80, Math.min(420, Math.round(width / 4)));
      const simHeight = Math.max(45, Math.round(simWidth * (height / width)));
      sim = createWaterSim(simWidth, simHeight);
      output = null;
      work = null;
    }

    function localPoint(event) {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height || !sim) return null;
      return {
        x: ((event.clientX - rect.left) / rect.width) * sim.width,
        y: ((event.clientY - rect.top) / rect.height) * sim.height,
      };
    }

    function follow(event) {
      if (!sim) return;
      const point = localPoint(event);
      if (!point) return;
      if (last) {
        const dx = point.x - last.x;
        const dy = point.y - last.y;
        const dist = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.min(8, Math.ceil(dist / 6)));
        const strength = 0.55 + Math.min(1.8, dist / 18);
        for (let i = 1; i <= steps; i += 1) {
          const t = i / steps;
          sim.poke(last.x + dx * t, last.y + dy * t, strength / steps, 2.4);
        }
      } else {
        sim.poke(point.x, point.y, 0.7, 2.2);
      }
      last = point;
    }

    function render() {
      if (!sim) return;
      sim.step(0.033);
      const ctx = canvas.getContext("2d");
      if (!output) output = ctx.createImageData(sim.width, sim.height);
      const dest = output.data;
      const heights = sim.heights();
      for (let y = 0; y < sim.height; y += 1) {
        const up = y > 0 ? y - 1 : y;
        const down = y < sim.height - 1 ? y + 1 : y;
        for (let x = 0; x < sim.width; x += 1) {
          const i = y * sim.width + x;
          const gx = heights[x > 0 ? i - 1 : i] - heights[x < sim.width - 1 ? i + 1 : i];
          const gy = heights[up * sim.width + x] - heights[down * sim.width + x];
          const di = i * 4;
          let alpha = gy * 160;
          if (alpha >= 0) {
            dest[di] = 224;
            dest[di + 1] = 238;
            dest[di + 2] = 255;
            dest[di + 3] = alpha > 110 ? 110 : alpha;
          } else {
            alpha = -alpha;
            dest[di] = 8;
            dest[di + 1] = 16;
            dest[di + 2] = 32;
            dest[di + 3] = alpha > 90 ? 90 : alpha;
          }
        }
      }
      if (!work) {
        work = document.createElement("canvas");
        work.width = sim.width;
        work.height = sim.height;
      }
      work.getContext("2d").putImageData(output, 0, 0);
      const pixel = dpr();
      ctx.setTransform(pixel, 0, 0, pixel, 0, 0);
      ctx.imageSmoothingEnabled = true;
      if (ctx.imageSmoothingQuality) ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      ctx.drawImage(work, 0, 0, canvas.clientWidth, canvas.clientHeight);
    }

    sizeSim();
    window.addEventListener("pointermove", follow, { passive: true });
    window.addEventListener("resize", sizeSim);

    return {
      render,
      destroy() {
        window.removeEventListener("pointermove", follow);
        window.removeEventListener("resize", sizeSim);
      },
    };
  }

  function markPage(on) {
    const root = document.documentElement;
    if (on) {
      root.dataset.bcGallery = "true";
      root.dataset.bcActive = "true";
    } else {
      delete root.dataset.bcGallery;
      if (!document.querySelector("#beauticode-bg-stage img, #beauticode-bg-stage video")) {
        root.removeAttribute("data-bc-active");
      }
    }
  }

  // 水波不再自带图片层：画窗图由壁纸舞台的 media slot 正常渲染（可被布局、
  // 旋转、对齐、关闭壁纸统一管理），这里只往舞台里叠一层 canvas。
  function unmountWater() {
    const state = runtime.water;
    if (!state) return;
    runtime.water = null;
    cancelAnimationFrame(state.raf);
    try {
      state.water.destroy();
    } catch {
      /* 卸载阶段不要因为单个监听器异常打断清理。 */
    }
    state.canvas.remove();
  }

  function mountWater(attempt = 0) {
    ensureStyle();
    if (attempt === 0) {
      unmountWater();
      // 旧版本把画窗画在独立层 #beauticode-gallery-bg 里，升级后可能残留，
      // 顺手清掉，避免壁纸被一张旧图盖住。
      document.getElementById(ROOT_ID)?.remove();
    }
    // 舞台由 apply 流程创建，可能比这里晚一拍；短暂重试，超时后放弃。
    if (runtime.windowMode !== "on") return;
    const stage = document.getElementById("beauticode-bg-stage");
    if (!stage) {
      if (attempt < 10) setTimeout(() => mountWater(attempt + 1), 100);
      return;
    }
    if (stage.querySelector(".beauticode-water")) return;
    const canvas = document.createElement("canvas");
    canvas.className = "beauticode-water";
    canvas.setAttribute("aria-hidden", "true");
    stage.append(canvas);
    const water = attachWater(canvas);
    const state = { canvas, water, raf: 0, lastTick: 0 };
    const tick = (ts) => {
      if (runtime.water !== state) return;
      // 舞台被移除（清空背景）时 canvas 会一起离开 DOM，别再空转 rAF。
      if (!state.canvas.isConnected) {
        unmountWater();
        return;
      }
      if (ts - state.lastTick > 32) {
        state.lastTick = ts;
        water.render();
      }
      state.raf = requestAnimationFrame(tick);
    };
    runtime.water = state;
    state.raf = requestAnimationFrame(tick);
  }

  function setWindowMode(mode) {
    const next = mode === "on" || mode === "window" || mode === "full" ? "on" : "closed";
    runtime.windowMode = next;
    if (next === "closed") {
      unmountWater();
      markPage(false);
    } else {
      markPage(true);
      mountWater();
    }
    return next;
  }

  function getState() {
    return { windowMode: runtime.windowMode };
  }

  const api = {
    createWaterSim,
    setWindowMode,
    getState,
  };

  globalThis.BeauticodeAtmosphere = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
