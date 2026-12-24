import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { renderBridgeScript } from "./bridge-script.js";
import { extractExternalOriginsFromApps, fetchHearthExternalOrigins } from "./connection.js";

export const PROXY_ROUTE_PREFIX = "/_openclaw_hearth";

const SESSION_PATH_RE = /^\/_openclaw_hearth\/s\/([a-f0-9]{32})(\/.*)?$/;
const EXT_PATH_RE = /^\/__ext\/(?:(dark|light|auto)\/)?([A-Za-z0-9_-]{4,256})(\/.*)?$/;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWLIST_REFRESH_COOLDOWN_MS = 3000;
const MAX_SESSIONS = 32;
const MAX_REWRITE_BYTES = 8 * 1024 * 1024;
const EXT_SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

interface ProxySession {
  sid: string;
  targetUrl: string;
  createdAt: number;
  lastUsedAt: number;
  allowedExternalOrigins: Set<string>;
  lastAllowlistRefreshAt: number;
}

export class ProxySessionStore {
  private readonly sessions = new Map<string, ProxySession>();
  private readonly activeStreams = new Set<() => void>();

  trackStream(close: () => void): () => void {
    this.activeStreams.add(close);
    return () => {
      this.activeStreams.delete(close);
    };
  }

  mint(targetUrl: string, initialExternalOrigins: string[] = []): { sid: string; proxyUrl: string } {
    this.prune();
    const sid = crypto.randomBytes(16).toString("hex");
    const now = Date.now();
    this.sessions.set(sid, {
      sid,
      targetUrl,
      createdAt: now,
      lastUsedAt: now,
      allowedExternalOrigins: new Set(initialExternalOrigins),
      lastAllowlistRefreshAt: initialExternalOrigins.length > 0 ? now : 0,
    });
    if (this.sessions.size > MAX_SESSIONS) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [key, sess] of this.sessions) {
        if (sess.lastUsedAt < oldestTime) {
          oldestTime = sess.lastUsedAt;
          oldestKey = key;
        }
      }
      if (oldestKey) {
        this.sessions.delete(oldestKey);
      }
    }
    return {
      sid,
      proxyUrl: `${PROXY_ROUTE_PREFIX}/s/${sid}/`,
    };
  }

  updateAllowedExternalOrigins(sid: string, origins: string[]): void {
    const sess = this.sessions.get(sid);
    if (!sess) return;
    sess.allowedExternalOrigins = new Set(origins);
    sess.lastAllowlistRefreshAt = Date.now();
  }

  isExternalOriginAllowed(sid: string, origin: string): boolean {
    const sess = this.sessions.get(sid);
    if (!sess) return false;
    return sess.allowedExternalOrigins.has(origin);
  }

  canRefreshAllowlist(sid: string): boolean {
    const sess = this.sessions.get(sid);
    if (!sess) return false;
    return Date.now() - sess.lastAllowlistRefreshAt >= ALLOWLIST_REFRESH_COOLDOWN_MS;
  }

  get(sid: string): ProxySession | null {
    const sess = this.sessions.get(sid);
    if (!sess) return null;
    const now = Date.now();
    if (now - sess.lastUsedAt > SESSION_TTL_MS) {
      this.sessions.delete(sid);
      return null;
    }
    sess.lastUsedAt = now;
    return sess;
  }

  clear(): void {
    this.sessions.clear();
    for (const close of [...this.activeStreams]) {
      try {
        close();
      } catch {
        // Ignore stream teardown errors
      }
    }
    this.activeStreams.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [key, sess] of this.sessions) {
      if (now - sess.lastUsedAt > SESSION_TTL_MS) {
        this.sessions.delete(key);
      }
    }
  }
}

export function rewriteMainHtml(html: string, sessionBase: string): string {
  const bridgeTag = `<script src="${sessionBase}/__bridge.js"></script>`;
  let out = html
    .replace(
      /(["'])(\/(?:assets\/|logo\.svg|icon-\d+[^"'?]*|manifest\.webmanifest|w\/|api\/|apps\/))/g,
      `$1${sessionBase}$2`,
    );
  if (/<head(?:\s[^>]*)?>/i.test(out)) {
    out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${bridgeTag}`);
  } else {
    out = `${bridgeTag}\n${out}`;
  }
  return out;
}

export function rewriteBuiltinAppHtml(html: string, sessionBase: string): string {
  const bridgeTag = `<script src="${sessionBase}/__bridge.js"></script>`;
  let out = rewriteWidgetText(html, sessionBase);
  if (/<head(?:\s[^>]*)?>/i.test(out)) {
    out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${bridgeTag}`);
  } else {
    out = `${bridgeTag}\n${out}`;
  }
  return out;
}

export function rewriteWidgetText(text: string, sessionBase: string): string {
  return text.replace(/(["'`(])(\/(?:w|api|apps)\/)/g, `$1${sessionBase}$2`);
}

export function decodeExternalOrigin(encoded: string): string | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const raw = Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf8");
    const parsed = new URL(raw);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    if (parsed.username || parsed.password || parsed.origin !== raw) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export type ExternalColorScheme = "dark" | "light" | "auto";

export function rewritePrefersColorSchemeCss(text: string, scheme: ExternalColorScheme): string {
  if (scheme !== "dark" && scheme !== "light") return text;
  const darkExpr = scheme === "dark" ? "(min-width:0px)" : "(max-width:-1px)";
  const lightExpr = scheme === "light" ? "(min-width:0px)" : "(max-width:-1px)";
  return text
    .replace(/\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, darkExpr)
    .replace(/\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi, lightExpr);
}

export function rewriteExternalHtml(
  html: string,
  extBase: string,
  scheme: ExternalColorScheme = "auto",
): string {
  const bridgeTag = `<script src="${extBase}/__ext_bridge.js"></script>`;
  // Rewrite root-relative src/href/action attributes (excluding protocol-relative //...)
  let out = html.replace(
    /(\b(?:src|href|action)\s*=\s*["'])\/(?!\/)/gi,
    `$1${extBase}/`,
  );
  // Rewrite inline <style> prefers-color-scheme media queries to match OpenClaw's active scheme
  if (scheme === "dark" || scheme === "light") {
    out = out.replace(
      /(<style(?:\s[^>]*)?>)([\s\S]*?)(<\/style>)/gi,
      (_m, open: string, css: string, close: string) =>
        `${open}${rewritePrefersColorSchemeCss(css, scheme)}${close}`,
    );
  }
  if (/<head(?:\s[^>]*)?>/i.test(out)) {
    out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${bridgeTag}`);
  } else {
    out = `${bridgeTag}\n${out}`;
  }
  return out;
}

export function rewriteExternalCss(
  css: string,
  extBase: string,
  scheme: ExternalColorScheme = "auto",
): string {
  const withUrls = css.replace(/url\(\s*(["']?)\/(?!\/)/gi, `url($1${extBase}/`);
  return rewritePrefersColorSchemeCss(withUrls, scheme);
}

function renderExternalBridgeScript(extBase: string, scheme: ExternalColorScheme = "auto"): string {
  const baseJson = JSON.stringify(extBase);
  const schemeJson = JSON.stringify(scheme === "dark" || scheme === "light" ? scheme : "");
  return `(function () {
  'use strict';
  if (window.__OPENCLAW_HEARTH_EXT_BRIDGE__) return;
  window.__OPENCLAW_HEARTH_EXT_BRIDGE__ = true;
  var EXT_BASE = ${baseJson};
  var HOST_SCHEME = ${schemeJson};
  function rewrite(raw) {
    if (typeof raw !== 'string') return raw;
    if (raw.charAt(0) === '/' && raw.charAt(1) !== '/' && raw.indexOf(EXT_BASE + '/') !== 0) {
      return EXT_BASE + raw;
    }
    return raw;
  }
  if (HOST_SCHEME && typeof window.matchMedia === 'function') {
    var origMatchMedia = window.matchMedia.bind(window);
    var SCHEME_RE = /^\\s*\\(\\s*prefers-color-scheme\\s*:\\s*(dark|light)\\s*\\)\\s*$/i;
    window.matchMedia = function (query) {
      var m = typeof query === 'string' ? SCHEME_RE.exec(query) : null;
      if (!m) return origMatchMedia(query);
      var matches = m[1].toLowerCase() === HOST_SCHEME;
      return {
        media: query,
        matches: matches,
        onchange: null,
        addEventListener: function () {},
        removeEventListener: function () {},
        addListener: function () {},
        removeListener: function () {},
        dispatchEvent: function () { return true; },
      };
    };
  }
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      if (typeof input === 'string') return origFetch(rewrite(input), init);
      if (typeof Request !== 'undefined' && input instanceof Request) {
        var next = rewrite(input.url);
        if (next !== input.url) return origFetch(new Request(next, input), init);
      }
      return origFetch(input, init);
    };
  }
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype && XMLHttpRequest.prototype.open) {
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string') args[1] = rewrite(url);
      return origOpen.apply(this, args);
    };
  }
})();
`;
}

function decodeBody(buf: Buffer, encodingHeader: string | string[] | undefined): Buffer {
  const encoding = String(encodingHeader ?? "").toLowerCase().trim();
  if (encoding === "gzip") return zlib.gunzipSync(buf);
  if (encoding === "br") return zlib.brotliDecompressSync(buf);
  if (encoding === "deflate") return zlib.inflateSync(buf);
  return buf;
}

async function handleExternalEmbedProxy(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: ProxySessionStore,
  sess: ProxySession,
  sessionBase: string,
  scheme: ExternalColorScheme,
  encodedOrigin: string,
  extRestPath: string,
  search: string,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end();
    return;
  }

  const extOrigin = decodeExternalOrigin(encodedOrigin);
  if (!extOrigin) {
    respondJson(res, 400, { error: { code: "invalid_origin", message: "Invalid external origin" } });
    return;
  }

  let allowed = sessions.isExternalOriginAllowed(sess.sid, extOrigin);
  if (!allowed && sessions.canRefreshAllowlist(sess.sid)) {
    const freshOrigins = await fetchHearthExternalOrigins(sess.targetUrl, 2000);
    sessions.updateAllowedExternalOrigins(sess.sid, freshOrigins);
    allowed = sessions.isExternalOriginAllowed(sess.sid, extOrigin);
  }
  if (!allowed) {
    respondJson(res, 403, {
      error: {
        code: "origin_not_allowlisted",
        message: "External origin is not in Hearth's registered app allowlist",
      },
    });
    return;
  }

  const extBase =
    scheme === "dark" || scheme === "light"
      ? `${sessionBase}/__ext/${scheme}/${encodedOrigin}`
      : `${sessionBase}/__ext/${encodedOrigin}`;
  if (extRestPath === "/__ext_bridge.js") {
    const script = Buffer.from(renderExternalBridgeScript(extBase, scheme), "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Length", String(script.byteLength));
    res.end(req.method === "HEAD" ? undefined : script);
    return;
  }

  const forward = async (targetUrlStr: string, redirectsLeft: number): Promise<void> => {
    let targetUrl: URL;
    try {
      targetUrl = new URL(targetUrlStr);
    } catch {
      respondJson(res, 502, { error: { code: "bad_upstream", message: "Invalid external URL" } });
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const transport = targetUrl.protocol === "https:" ? https : http;
      const outHeaders: Record<string, string> = {
        host: targetUrl.host,
        "user-agent":
          typeof req.headers["user-agent"] === "string"
            ? req.headers["user-agent"]
            : "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
        accept:
          typeof req.headers.accept === "string"
            ? req.headers.accept
            : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-encoding": "identity",
      };
      if (typeof req.headers["accept-language"] === "string") {
        outHeaders["accept-language"] = req.headers["accept-language"];
      }

      const proxyReq = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method ?? "GET",
          headers: outHeaders,
          timeout: 12_000,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          const loc = upstreamRes.headers.location;
          if (
            redirectsLeft > 0 &&
            typeof loc === "string" &&
            (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
          ) {
            upstreamRes.resume();
            try {
              const nextUrl = new URL(loc, targetUrl);
              const sameHost =
                nextUrl.origin === targetUrl.origin ||
                nextUrl.hostname === `www.${targetUrl.hostname}` ||
                targetUrl.hostname === `www.${nextUrl.hostname}`;
              if (sameHost || sessions.isExternalOriginAllowed(sess.sid, nextUrl.origin)) {
                void forward(nextUrl.href, redirectsLeft - 1).then(done);
                return;
              }
            } catch {
              // Fall through to 502
            }
            respondJson(res, 502, { error: { code: "redirect_blocked", message: "External redirect blocked" } });
            done();
            return;
          }

          const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
          const isHtml = contentType.includes("text/html");
          const isCss = contentType.includes("text/css");
          const shouldRewrite = req.method !== "HEAD" && (isHtml || isCss);

          const copyExtHeaders = (dropLengthAndEncoding: boolean) => {
            for (const [k, v] of Object.entries(upstreamRes.headers)) {
              if (v === undefined) continue;
              const lower = k.toLowerCase();
              if (
                HOP_BY_HOP_HEADERS.has(lower) ||
                lower === "set-cookie" ||
                lower === "x-frame-options" ||
                lower === "content-security-policy" ||
                lower === "content-security-policy-report-only" ||
                lower === "access-control-allow-origin"
              ) {
                continue;
              }
              if (dropLengthAndEncoding && (lower === "content-length" || lower === "content-encoding")) {
                continue;
              }
              res.setHeader(k, v);
            }
            res.setHeader("Access-Control-Allow-Origin", "*");
            if (isHtml) {
              res.setHeader("Content-Security-Policy", EXT_SANDBOX_CSP);
              res.setHeader("Referrer-Policy", "no-referrer");
            }
          };

          if (shouldRewrite) {
            collectResponseBody(upstreamRes, MAX_REWRITE_BYTES)
              .then((buf) => {
                const rawText = decodeBody(buf, upstreamRes.headers["content-encoding"]).toString("utf8");
                const rewritten = isHtml
                  ? rewriteExternalHtml(rawText, extBase, scheme)
                  : rewriteExternalCss(rawText, extBase, scheme);
                const outBuf = Buffer.from(rewritten, "utf8");
                res.statusCode = status;
                copyExtHeaders(true);
                res.setHeader("Content-Length", String(outBuf.byteLength));
                res.end(outBuf);
                done();
              })
              .catch((err) => {
                respondJson(res, 502, {
                  error: {
                    code: "ext_proxy_error",
                    message: err instanceof Error ? err.message : "Failed to proxy external page",
                  },
                });
                done();
              });
            return;
          }

          res.statusCode = status;
          copyExtHeaders(false);
          upstreamRes.on("error", () => {
            if (!res.writableEnded) res.end();
            done();
          });
          res.on("close", () => {
            upstreamRes.destroy();
            proxyReq.destroy();
            done();
          });
          upstreamRes.pipe(res);
          res.on("finish", done);
        },
      );

      proxyReq.on("timeout", () => {
        proxyReq.destroy(new Error("Upstream timeout"));
      });
      proxyReq.on("error", (err) => {
        respondJson(res, 502, {
          error: {
            code: "ext_unreachable",
            message: `无法访问外部站点（${err.message}）`,
          },
        });
        done();
      });
      req.on("aborted", () => {
        proxyReq.destroy();
        done();
      });
      proxyReq.end();
    });
  };

  const targetPath = extRestPath || "/";
  await forward(`${extOrigin}${targetPath}${search}`, 3);
}

function isWriteMethod(method: string | undefined): boolean {
  const m = (method ?? "GET").toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";
}

function isWriteOriginAllowed(req: IncomingMessage): boolean {
  const site = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
  if (site) {
    return site === "same-origin" || site === "none";
  }
  const origin = String(req.headers.origin ?? "");
  if (!origin) return true;
  const host = String(req.headers.host ?? "").trim();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function shouldRewritePath(restPath: string): "main" | "builtin" | "widget" | "none" {
  if (restPath.startsWith("/w/")) return "widget";
  if (/^\/apps\/[a-z0-9][a-z0-9-]*\/?$/.test(restPath)) return "builtin";
  if (
    restPath === "/" ||
    (!restPath.startsWith("/api/") &&
      !restPath.startsWith("/assets/") &&
      !restPath.startsWith("/apps/") &&
      !restPath.startsWith("/bark/") &&
      restPath !== "/healthz")
  ) {
    return "main";
  }
  return "none";
}

function respondJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", String(body.byteLength));
  res.end(body);
}

function collectResponseBody(upstreamRes: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    upstreamRes.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Upstream response too large to rewrite"));
        upstreamRes.destroy();
        return;
      }
      chunks.push(chunk);
    });
    upstreamRes.on("end", () => resolve(Buffer.concat(chunks)));
    upstreamRes.on("error", reject);
  });
}

export function createHearthProxyHandler(sessions: ProxySessionStore) {
  return async function handleHearthProxy(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, "http://localhost");
    } catch {
      respondJson(res, 400, { error: { code: "bad_request", message: "Invalid request URL" } });
      return true;
    }

    if (
      parsed.pathname !== PROXY_ROUTE_PREFIX &&
      !parsed.pathname.startsWith(`${PROXY_ROUTE_PREFIX}/`)
    ) {
      return false;
    }

    const match = SESSION_PATH_RE.exec(parsed.pathname);
    if (!match) {
      respondJson(res, 401, { error: { code: "unauthorized", message: "Missing or invalid Hearth proxy session" } });
      return true;
    }

    const sid = match[1];
    const sess = sessions.get(sid);
    if (!sess) {
      respondJson(res, 401, { error: { code: "unauthorized", message: "Hearth proxy session expired" } });
      return true;
    }

    const sessionBase = `${PROXY_ROUTE_PREFIX}/s/${sid}`;
    const restPath = match[2];
    if (!restPath) {
      res.statusCode = 302;
      res.setHeader("Location", `${sessionBase}/${parsed.search}`);
      res.setHeader("Cache-Control", "no-store");
      res.end();
      return true;
    }

    if (restPath === "/__bridge.js") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.setHeader("Allow", "GET, HEAD");
        res.end();
        return true;
      }
      const script = Buffer.from(renderBridgeScript(sessionBase, sess.targetUrl), "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Length", String(script.byteLength));
      res.end(req.method === "HEAD" ? undefined : script);
      return true;
    }

    const extMatch = EXT_PATH_RE.exec(restPath);
    if (extMatch) {
      const scheme = (extMatch[1] as ExternalColorScheme | undefined) ?? "auto";
      await handleExternalEmbedProxy(
        req,
        res,
        sessions,
        sess,
        sessionBase,
        scheme,
        extMatch[2],
        extMatch[3] || "/",
        parsed.search,
      );
      return true;
    }

    if (isWriteMethod(req.method) && !isWriteOriginAllowed(req)) {
      respondJson(res, 403, { error: { code: "forbidden_origin", message: "Cross-origin write rejected" } });
      return true;
    }

    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(`${restPath}${parsed.search}`, sess.targetUrl);
    } catch {
      respondJson(res, 502, { error: { code: "bad_upstream", message: "Invalid upstream Hearth URL" } });
      return true;
    }

    const rewriteKind = shouldRewritePath(restPath);
    const shouldSniffApps = req.method === "GET" && restPath === "/api/ui/apps";
    const outHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (lower === "host" || lower === "origin" || lower === "referer" || lower === "sec-fetch-site") {
        continue;
      }
      if (lower === "accept-encoding" && (rewriteKind !== "none" || shouldSniffApps)) {
        continue;
      }
      outHeaders[lower] = value;
    }
    outHeaders["host"] = upstreamUrl.host;
    outHeaders["sec-fetch-site"] = "same-origin";
    const incomingOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (incomingOrigin === "null") {
      // Preserve opaque origin from sandboxed /w/ widget and preview iframes so Hearth's
      // integrationProxyCORS responds with Access-Control-Allow-Origin: null.
      outHeaders["origin"] = "null";
    } else if (incomingOrigin) {
      outHeaders["origin"] = upstreamUrl.origin;
    }
    if (rewriteKind !== "none" || shouldSniffApps) {
      outHeaders["accept-encoding"] = "identity";
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const transport = upstreamUrl.protocol === "https:" ? https : http;
      const proxyReq = transport.request(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
          path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
          method: req.method ?? "GET",
          headers: outHeaders,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
          const isSse = contentType.includes("text/event-stream");
          const needsHtmlRewrite =
            req.method !== "HEAD" &&
            ((rewriteKind === "main" && contentType.includes("text/html")) ||
              (rewriteKind === "builtin" && contentType.includes("text/html")) ||
              (rewriteKind === "widget" &&
                (contentType.includes("text/html") ||
                  contentType.includes("javascript") ||
                  contentType.includes("text/css"))));

          const copyHeaders = (dropLengthAndEncoding: boolean) => {
            for (const [k, v] of Object.entries(upstreamRes.headers)) {
              if (v === undefined) continue;
              const lower = k.toLowerCase();
              if (HOP_BY_HOP_HEADERS.has(lower)) continue;
              if (dropLengthAndEncoding && (lower === "content-length" || lower === "content-encoding")) {
                continue;
              }
              if (lower === "location" && typeof v === "string") {
                if (v.startsWith("/") && !v.startsWith("//") && !v.startsWith(`${sessionBase}/`)) {
                  res.setHeader("Location", `${sessionBase}${v}`);
                  continue;
                }
              }
              if (lower === "access-control-allow-origin" && typeof v === "string") {
                if (incomingOrigin && incomingOrigin !== "null" && v === upstreamUrl.origin) {
                  res.setHeader("Access-Control-Allow-Origin", incomingOrigin);
                  continue;
                }
              }
              res.setHeader(k, v);
            }
            if (contentType.includes("text/html")) {
              res.setHeader("Referrer-Policy", "no-referrer");
            }
          };

          if (shouldSniffApps && status === 200 && contentType.includes("application/json")) {
            collectResponseBody(upstreamRes, MAX_REWRITE_BYTES)
              .then((buf) => {
                try {
                  const decoded = decodeBody(buf, upstreamRes.headers["content-encoding"]);
                  const parsedJson: unknown = JSON.parse(decoded.toString("utf8"));
                  sessions.updateAllowedExternalOrigins(
                    sid,
                    extractExternalOriginsFromApps(parsedJson),
                  );
                } catch {
                  // Never break /api/ui/apps delivery if allowlist extraction fails
                }
                res.statusCode = status;
                copyHeaders(false);
                res.setHeader("Content-Length", String(buf.byteLength));
                res.end(buf);
                done();
              })
              .catch(() => {
                respondJson(res, 502, {
                  error: { code: "hearth_proxy_error", message: "Failed to read /api/ui/apps" },
                });
                done();
              });
            return;
          }

          if (needsHtmlRewrite) {
            collectResponseBody(upstreamRes, MAX_REWRITE_BYTES)
              .then((buf) => {
                const rawText = decodeBody(buf, upstreamRes.headers["content-encoding"]).toString("utf8");
                let rewritten = rawText;
                if (rewriteKind === "main") {
                  rewritten = rewriteMainHtml(rawText, sessionBase);
                } else if (rewriteKind === "builtin") {
                  rewritten = rewriteBuiltinAppHtml(rawText, sessionBase);
                } else if (rewriteKind === "widget") {
                  rewritten = rewriteWidgetText(rawText, sessionBase);
                }
                const outBuf = Buffer.from(rewritten, "utf8");
                res.statusCode = status;
                copyHeaders(true);
                res.setHeader("Content-Length", String(outBuf.byteLength));
                res.end(outBuf);
                done();
              })
              .catch((err) => {
                respondJson(res, 502, {
                  error: {
                    code: "hearth_proxy_error",
                    message: err instanceof Error ? err.message : "Failed to rewrite Hearth response",
                  },
                });
                done();
              });
            return;
          }

          res.statusCode = status;
          copyHeaders(false);
          let untrackStream: (() => void) | null = null;
          if (isSse) {
            res.setHeader("Cache-Control", "no-cache");
            res.setHeader("X-Accel-Buffering", "no");
            res.flushHeaders?.();
            untrackStream = sessions.trackStream(() => {
              upstreamRes.destroy();
              proxyReq.destroy();
              if (!res.writableEnded) {
                res.end();
              }
            });
          }
          const finishStream = () => {
            untrackStream?.();
            untrackStream = null;
            done();
          };
          upstreamRes.on("error", () => {
            if (!res.writableEnded) {
              res.end();
            }
            finishStream();
          });
          res.on("close", () => {
            upstreamRes.destroy();
            proxyReq.destroy();
            finishStream();
          });
          upstreamRes.pipe(res);
          res.on("finish", finishStream);
        },
      );

      proxyReq.on("error", (err) => {
        respondJson(res, 502, {
          error: {
            code: "hearth_unreachable",
            message: `无法连接到 Hearth（${err.message}）`,
          },
        });
        done();
      });

      req.on("aborted", () => {
        proxyReq.destroy();
        done();
      });

      if (req.method === "GET" || req.method === "HEAD") {
        proxyReq.end();
      } else {
        req.pipe(proxyReq);
      }
    });

    return true;
  };
}
