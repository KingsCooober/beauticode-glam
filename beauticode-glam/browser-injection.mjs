import crypto from "node:crypto";

const SCRIPT_PATHS = [
  "/__beauticode/transport.js",
  "/__beauticode/atmosphere.js",
  "/__beauticode/client.js",
  "/__beauticode/console.js",
];

/** The desktop shell forwards requests after removing browser Origin headers. */
export function createBrowserInjection() {
  const desktopKey = crypto.randomBytes(32).toString("hex");

  return {
    contribute(table) {
      table.push({ kind: "global", name: "__BEAUTICODE_DESKTOP_KEY__", value: desktopKey });
      for (const src of SCRIPT_PATHS) {
        table.push({ kind: "script-src", placement: "body", src });
      }
    },
    isSameOrigin(req) {
      // 桌面版页面协议是 dsh-app://app，它的 POST 会带 Origin: dsh-app://app，
      // 永远不可能等于 http://<host>。旧实现先看 Origin 就直接 return false，
      // 于是注入页自己的 /__beauticode/ui/* 请求被 403 掉（前端只能看到"请求
      // 失败（403）"）。所以桌面密钥优先：它由主进程随机生成、只注入本机渲染
      // 页的全局变量，外部网页拿不到。
      const supplied = req.headers["x-beauticode-desktop-key"];
      if (typeof supplied === "string" && /^[a-f0-9]{64}$/.test(supplied)) {
        try {
          if (crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(desktopKey))) {
            return true;
          }
        } catch {
          /* timingSafeEqual 长度不等会抛错，按不通过处理 */
        }
      }
      const origin = req.headers.origin;
      if (typeof origin === "string") return origin === `http://${req.headers.host}`;
      return req.headers["sec-fetch-site"] === "same-origin";
    },
  };
}
