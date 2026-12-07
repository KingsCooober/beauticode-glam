export function normalizeDshBaseUrl(value) {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== "http:" ||
        !["127.0.0.1", "localhost", "[::1]"].includes(hostname) ||
        url.username ||
        url.password ||
        (url.pathname !== "" && url.pathname !== "/") ||
        url.search ||
        url.hash) {
        throw new Error("DeepSeek Harness URL must be loopback HTTP.");
    }
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url;
}
export function dshTrustedOrigins(value) {
    const baseUrl = normalizeDshBaseUrl(String(value));
    const port = baseUrl.port ? `:${baseUrl.port}` : "";
    return [
        ...new Set([
            baseUrl.origin,
            new URL(`http://127.0.0.1${port}`).origin,
            new URL(`http://localhost${port}`).origin,
            new URL(`http://[::1]${port}`).origin,
            "dsh-app://app",
        ]),
    ];
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
export function normalizeVolume(value) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 100;
}
export class DshHostApplier {
    baseUrl;
    requestTimeoutMs;
    pollMs;
    token;
    lastStatus = null;
    constructor(opts) {
        this.baseUrl = normalizeDshBaseUrl(opts.baseUrl ?? "http://127.0.0.1:3080");
        this.token = opts.token;
        this.requestTimeoutMs = opts.requestTimeoutMs ?? 3_000;
        this.pollMs = opts.pollMs ?? 150;
    }
    get origin() {
        return this.baseUrl.origin;
    }
    get activeSessionCount() {
        return this.lastStatus?.connectedClients ?? 0;
    }
    async status() {
        try {
            const status = await this.#request("status", { method: "GET" });
            if (!status || status.ok !== true || !Number.isInteger(status.connectedClients)) {
                throw new Error("DeepSeek Harness bridge returned an invalid status.");
            }
            this.lastStatus = status;
            return status;
        }
        catch (error) {
            this.lastStatus = null;
            throw error;
        }
    }
    async apply(payload) {
        if (payload.media !== "clear" && !payload.imageUrl) {
            throw new Error("DeepSeek Harness background apply requires a loopback poster URL.");
        }
        if (payload.media === "video" && !payload.video?.srcUrl) {
            throw new Error("DeepSeek Harness video apply requires a loopback MP4 URL.");
        }
        const body = {
            generation: payload.generation,
            media: payload.media,
            imageUrl: payload.media === "clear" ? null : payload.imageUrl,
            videoUrl: payload.media === "video" ? payload.video?.srcUrl : null,
            startAt: payload.media === "video" && Number.isFinite(payload.video?.startAt)
                ? Math.max(0, Number(payload.video?.startAt))
                : null,
        };
        if (payload.atmosphere?.preset)
            body.atmosphere = payload.atmosphere;
        await this.#request("apply", {
            method: "POST",
            body: JSON.stringify(body),
        });
    }
    async setFishMode(enabled) {
        const result = await this.#setMode({ fish: Boolean(enabled) });
        return { ok: result.ok, fish: Boolean(enabled), sessions: result.sessions, ...(result.error ? { error: result.error } : {}) };
    }
    async setMuted(muted) {
        const result = await this.#setMode({ muted: Boolean(muted) });
        return {
            ok: result.ok,
            // The bridge owns the audio coherence rule (see /mode in index.mjs),
            // so report back the state it actually settled on rather than the
            // value that was requested.
            muted: result.modes ? result.modes.muted === true : Boolean(muted),
            volume: result.modes ? result.modes.volume : null,
            blocked: result.blocked,
            sessions: result.sessions,
            ...(result.error ? { error: result.error } : {}),
        };
    }
    /**
     * Set the video loudness as a 0-100 percentage. Passing `muted` as well is
     * the explicit restore form: both values are applied verbatim and the
     * bridge's 0%-means-silent rule is bypassed, which is what re-applying a
     * background needs. Omitting `muted` lets the bridge derive it.
     */
    async setVolume(volume, muted) {
        const level = normalizeVolume(volume);
        const change = { volume: level };
        if (typeof muted === "boolean")
            change.muted = Boolean(muted);
        const result = await this.#setMode(change);
        return {
            ok: result.ok,
            volume: result.modes ? result.modes.volume : level,
            muted: result.modes
                ? result.modes.muted === true
                : typeof muted === "boolean"
                    ? Boolean(muted)
                    : level === 0,
            blocked: result.blocked,
            sessions: result.sessions,
            ...(result.error ? { error: result.error } : {}),
        };
    }
    async setBackgroundTone(tone) {
        const normalized = tone === "light" || tone === "auto" ? tone : "dark";
        const result = await this.#setMode({ tone: normalized });
        return { ok: result.ok, tone: normalized, sessions: result.sessions, ...(result.error ? { error: result.error } : {}) };
    }
    /**
     * 前台播放：打开后背景视频只在窗口可见且有焦点时播放，否则暂停。
     * Independent of the audio knobs, so it never moves mute or volume.
     */
    async setForegroundOnly(enabled) {
        const want = Boolean(enabled);
        const result = await this.#setMode({ foregroundOnly: want });
        return {
            ok: result.ok,
            foregroundOnly: result.modes ? result.modes.foregroundOnly === true : want,
            sessions: result.sessions,
            ...(result.error ? { error: result.error } : {}),
        };
    }
    /** 壁纸布局：cover / contain / fill / tile / center，由宿主 modes 持久化。 */
    async setFit(fit) {
        const want = ["cover", "contain", "fill", "tile", "center"].includes(fit) ? fit : "cover";
        const result = await this.#setMode({ fit: want });
        return {
            ok: result.ok,
            fit: result.modes && result.modes.fit ? result.modes.fit : want,
            sessions: result.sessions,
            ...(result.error ? { error: result.error } : {}),
        };
    }
    async setAlign(align) {
        const want = ["left", "center", "right"].includes(align) ? align : "center";
        const result = await this.#setMode({ align: want });
        return {
            ok: result.ok,
            align: result.modes && result.modes.align ? result.modes.align : want,
            sessions: result.sessions,
            ...(result.error ? { error: result.error } : {}),
        };
    }
    async setRotate(rotate) {
        const deg = [0, 90, 180, 270].includes(Number(rotate)) ? Number(rotate) : 0;
        const result = await this.#setMode({ rotate: deg });
        return {
            ok: result.ok,
            rotate: result.modes && Number.isFinite(Number(result.modes.rotate))
                ? Number(result.modes.rotate)
                : deg,
            sessions: result.sessions,
            ...(result.error ? { error: result.error } : {}),
        };
    }
    async getPlaybackPosition() {
        const status = await this.status();
        const playback = status.playback;
        if (!playback?.hasVideo) {
            return { ok: false, currentTime: 0, duration: 0, hasVideo: false };
        }
        return {
            ok: true,
            currentTime: Number.isFinite(playback.currentTime) ? playback.currentTime : 0,
            duration: Number.isFinite(playback.duration) ? playback.duration : 0,
            hasVideo: true,
        };
    }
    async verify(expected, opts) {
        const deadline = Date.now() + Math.max(0, opts.deadlineMs);
        let last = null;
        let lastError = "DeepSeek Harness bridge is unavailable.";
        do {
            try {
                last = await this.status();
                const currentMatches = last.current?.generation === expected.generation &&
                    last.current.media === expected.media;
                if (currentMatches && last.readyClients > 0) {
                    return {
                        status: "pass",
                        reason: "DeepSeek Harness client acknowledged the background.",
                        details: { ...last },
                    };
                }
                if (currentMatches &&
                    last.connectedClients === 0) {
                    // Bridge already holds the payload; the next SSE client receives it
                    // on connect. Do not fail-closed as 422 just because the page is closed.
                    return {
                        status: "pass",
                        reason: "No DeepSeek Harness browser client is connected; background is queued for the next page.",
                        details: { ...last },
                    };
                }
                if (currentMatches &&
                    last.failedClients > 0 &&
                    last.readyClients === 0 &&
                    typeof last.lastRenderError === "string" &&
                    last.lastRenderError) {
                    return {
                        status: "fail",
                        reason: last.lastRenderError,
                        details: { ...last },
                    };
                }
                lastError = "DeepSeek Harness client has not acknowledged this generation.";
            }
            catch (error) {
                lastError = error instanceof Error ? error.message : String(error);
            }
            if (Date.now() >= deadline)
                break;
            await delay(Math.min(this.pollMs, Math.max(0, deadline - Date.now())));
        } while (true);
        return {
            status: "inconclusive",
            reason: lastError,
            ...(last ? { details: { ...last } } : {}),
        };
    }
    async #request(route, init) {
        const endpoint = new URL(`__beauticode/${route}`, this.baseUrl);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
        try {
            const response = await fetch(endpoint, {
                ...init,
                signal: controller.signal,
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    "Content-Type": "application/json",
                    ...(init.headers ?? {}),
                },
            });
            const body = (await response.json().catch(() => null));
            if (!response.ok) {
                const detail = typeof body?.error === "string" ? body.error : `HTTP ${response.status}`;
                throw new Error(`DeepSeek Harness bridge request failed: ${detail}`);
            }
            return body;
        }
        catch (error) {
            if (error?.name === "AbortError") {
                throw new Error("DeepSeek Harness bridge request timed out.");
            }
            throw error;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async #setMode(change) {
        const posted = await this.#request("mode", { method: "POST", body: JSON.stringify(change) });
        // /mode answers with the modes it settled on; prefer that over the
        // requested value because a single-knob edit may also move its partner.
        const postedModes = posted && typeof posted === "object" ? posted.modes ?? null : null;
        const deadline = Date.now() + this.requestTimeoutMs;
        let last = null;
        const done = (outcome) => ({ modes: last?.modes ?? postedModes, ...outcome });
        do {
            try {
                last = await this.status();
                if (last.connectedClients === 0) {
                    return done({ ok: true, sessions: 0, blocked: false });
                }
                if (last.modeReadyClients > 0) {
                    return done({
                        ok: true,
                        sessions: last.modeReadyClients,
                        blocked: last.blockedClients > 0,
                    });
                }
            }
            catch (error) {
                if (Date.now() >= deadline) {
                    return done({ ok: false, sessions: 0, blocked: false, error: error instanceof Error ? error.message : String(error) });
                }
            }
            if (Date.now() >= deadline)
                break;
            await delay(Math.min(this.pollMs, Math.max(0, deadline - Date.now())));
        } while (true);
        return done({
            ok: false,
            sessions: 0,
            blocked: false,
            error: last?.connectedClients
                ? "DeepSeek Harness client did not acknowledge the mode change."
                : "No DeepSeek Harness browser client is connected.",
        });
    }
}
//# sourceMappingURL=bridge.js.map