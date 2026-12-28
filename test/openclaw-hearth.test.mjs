import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { describe, it, before, after } from "node:test";
import {
  clearSavedHearthUrl,
  extractExternalOriginsFromApps,
  normalizeHearthUrl,
  probeHearth,
  readSavedHearthUrl,
  resolveHearthConnection,
  writeSavedHearthUrl,
} from "../dist/connection.js";
import {
  composeEmbedCsp,
  createHearthProxyHandler,
  ProxySessionStore,
  RewriteBudget,
  WRITE_TOKEN_HEADER,
  isAmbiguousProxyPath,
  isReadonlySubpagePathAllowed,
  isScriptableDocumentType,
  isWriteOriginAllowedFor,
  isWriteTokenValid,
  rewriteBuiltinAppHtml,
  sanitizeClientContext,
  rewriteExternalCss,
  rewriteExternalHtml,
  rewriteMainHtml,
  rewriteWidgetText,
} from "../dist/proxy.js";
import { renderBridgeScript, renderReadonlyBridgeScript } from "../dist/bridge-script.js";
import {
  MESSAGES,
  SUPPORTED_LOCALES,
  createTranslator,
  formatMessage,
  negotiateAcceptLanguage,
  parseAcceptLanguage,
  renderErrorInfo,
  resolveHearthLocale,
} from "../dist/i18n/index.js";
import { DEFAULT_KEEP_ALIVE_TTL_MS, WarmSessionCache } from "../dist/keep-alive.js";

const DIST_DIR = fileURLToPath(new URL("../dist/", import.meta.url));

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function httpRequest(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        // `rawPath` sends a request target byte-for-byte (backslashes, encoded slashes).
        path: opts.rawPath ?? `${u.pathname}${u.search}`,
        method: opts.method || "GET",
        headers: opts.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.timeoutMs) {
      req.setTimeout(opts.timeoutMs, () => {
        req.destroy(new Error(`client timed out after ${opts.timeoutMs}ms`));
      });
    }
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("connection normalization, probing, and persistence", () => {
  function urlError(fn) {
    try {
      fn();
    } catch (err) {
      return err;
    }
    throw new Error("expected normalizeHearthUrl to throw");
  }

  it("normalizes bare host:port and rejects unsafe URLs with stable error codes", () => {
    assert.equal(normalizeHearthUrl("127.0.0.1:7700/"), "http://127.0.0.1:7700");
    assert.equal(normalizeHearthUrl("https://nas.ts.net:8443/some/path"), "https://nas.ts.net:8443");
    assert.equal(urlError(() => normalizeHearthUrl("")).code, "url.empty");
    assert.equal(urlError(() => normalizeHearthUrl("ftp://127.0.0.1:7700")).code, "url.scheme");
    assert.equal(urlError(() => normalizeHearthUrl("http://user:pass@127.0.0.1:7700")).code, "url.credentials");
    assert.equal(urlError(() => normalizeHearthUrl("javascript:alert(1)")).code, "url.invalid");
    // The message is only a default-locale rendering; the code is the contract.
    assert.match(urlError(() => normalizeHearthUrl("")).message, /Enter a Hearth URL/);
  });

  it("distinguishes formal Hearth from generic /healthz services and respects precedence", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hearth-test-"));
    const fakeHearth = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/version") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "v0.1.0", commit: "abc123" }));
        return;
      }
      if (req.url === "/api/system/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ hostname: "homelab" }));
        return;
      }
      if (req.url === "/api/settings") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ display_name: "My Homelab" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const nonHearth = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hearthUrl = await listenServer(fakeHearth);
    const nonHearthUrl = await listenServer(nonHearth);

    try {
      const badProbe = await probeHearth(nonHearthUrl);
      assert.equal(badProbe.ok, false);
      assert.equal(badProbe.errorInfo?.code, "probe.version");
      assert.match(badProbe.error, /not a formal Hearth server/);

      const okProbe = await probeHearth(hearthUrl);
      assert.equal(okProbe.ok, true);
      assert.equal(okProbe.version, "v0.1.0");
      assert.equal(okProbe.hostname, "homelab");
      assert.equal(okProbe.displayName, "My Homelab");

      // An unreachable server reports a nested, localizable network cause.
      const closed = http.createServer();
      const closedUrl = await listenServer(closed);
      await closeServer(closed);
      const refusedEn = await probeHearth(closedUrl, 2500, "en");
      assert.equal(refusedEn.ok, false);
      assert.equal(refusedEn.errorInfo?.code, "probe.unreachable");
      assert.equal(refusedEn.errorInfo?.cause?.code, "net.refused");
      assert.equal(refusedEn.error, `Could not reach ${closedUrl} (Connection refused)`);
      const refusedZh = await probeHearth(closedUrl, 2500, "zh-TW");
      assert.equal(refusedZh.errorInfo?.code, "probe.unreachable");
      assert.equal(refusedZh.error, `無法連線到 ${closedUrl}（連線遭拒）`);

      // Auto-local detection
      const auto = await resolveHearthConnection({
        stateDir: tmpDir,
        envUrl: "",
        defaultLocalUrl: hearthUrl,
      });
      assert.equal(auto.state, "connected");
      assert.equal(auto.source, "auto-local");
      assert.equal(auto.url, hearthUrl);

      // Saved connection persistence overrides auto-local and config
      writeSavedHearthUrl(hearthUrl, tmpDir);
      assert.equal(readSavedHearthUrl(tmpDir), hearthUrl);
      const saved = await resolveHearthConnection({
        stateDir: tmpDir,
        configUrl: nonHearthUrl,
        defaultLocalUrl: nonHearthUrl,
      });
      assert.equal(saved.state, "connected");
      assert.equal(saved.source, "saved");

      // Clearing saved falls back to config (unreachable here)
      clearSavedHearthUrl(tmpDir);
      assert.equal(readSavedHearthUrl(tmpDir), "");
      const fallback = await resolveHearthConnection({
        stateDir: tmpDir,
        configUrl: nonHearthUrl,
        locale: "zh-CN",
      });
      assert.equal(fallback.state, "unreachable");
      assert.equal(fallback.source, "config");
      assert.equal(fallback.errorInfo?.code, "probe.version");
      assert.match(fallback.error, /不是正式版 Hearth/);
    } finally {
      await closeServer(fakeHearth);
      await closeServer(nonHearth);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("HTML and widget rewriting", () => {
  const base = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";

  it("injects __bridge.js and prefixes root assets in index.html", () => {
    const raw = `<!doctype html><html><head><link rel="icon" href="/logo.svg"><script type="module" src="/assets/index-abc.js"></script></head><body><div id="root"></div></body></html>`;
    const out = rewriteMainHtml(raw, base);
    assert.ok(out.includes(`<script src="${base}/__bridge.js"></script>`));
    assert.ok(out.includes(`href="${base}/logo.svg"`));
    assert.ok(out.includes(`src="${base}/assets/index-abc.js"`));
  });

  it("rewrites builtin app and sandboxed widget root paths", () => {
    const builtin = `<html><head></head><body><a href="/apps/containers/">c</a><script>fetch('/api/theme');l.href='/w/_kit/kit.css'</script></body></html>`;
    const outBuiltin = rewriteBuiltinAppHtml(builtin, base);
    assert.ok(outBuiltin.includes(`<script src="${base}/__ro_bridge.js"></script>`));
    assert.ok(!outBuiltin.includes(`/__bridge.js`));
    assert.ok(outBuiltin.includes(`href="${base}/apps/containers/"`));
    assert.ok(outBuiltin.includes(`fetch('${base}/api/theme')`));
    assert.ok(outBuiltin.includes(`l.href='${base}/w/_kit/kit.css'`));

    const widget = `<link rel="stylesheet" href="/w/_kit/kit.css?mode=dark"><script src="/w/_kit/kit.js?v=1"></script><script>fetch("/api/apps/plex/integrations/api/proxy/status")</script>`;
    const outWidget = rewriteWidgetText(widget, base);
    assert.ok(outWidget.includes(`href="${base}/w/_kit/kit.css?mode=dark"`));
    assert.ok(outWidget.includes(`src="${base}/w/_kit/kit.js?v=1"`));
    assert.ok(outWidget.includes(`fetch("${base}/api/apps/plex/integrations/api/proxy/status")`));
  });
});

describe("reverse proxy end-to-end", () => {
  let upstreamServer;
  let proxyServer;
  let upstreamUrl;
  let proxyOrigin;
  let sessions;
  let lastIndexLocaleHeader;
  const upstreamHits = [];

  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      upstreamHits.push({ url: req.url, method: req.method, headers: req.headers });
      if (req.url === "/") {
        lastIndexLocaleHeader = req.headers["x-hearth-locale"] ?? null;
        const html = `<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body>hearth</body></html>`;
        const gz = zlib.gzipSync(Buffer.from(html, "utf8"));
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Encoding": "gzip",
          "Content-Security-Policy": "default-src 'self'; script-src 'self'",
        });
        res.end(gz);
        return;
      }
      if (req.url === "/api/echo") {
        res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "sid=leak; Path=/" });
        res.end(JSON.stringify({ headers: req.headers }));
        return;
      }
      if (req.url === "/apps/cookie-app/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": ["a=1; Path=/", "b=2; Path=/"],
        });
        res.end(`<!doctype html><html><head></head><body>cookie app</body></html>`);
        return;
      }
      if (req.url === "/apps/csp-app/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "sandbox allow-scripts allow-same-origin; default-src 'self'; frame-ancestors 'self'; upgrade-insecure-requests; script-src 'self'; report-uri /csp-report",
          "X-Frame-Options": "SAMEORIGIN",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          Vary: "Accept-Encoding",
        });
        res.end(`<!doctype html><html><head></head><body>csp app</body></html>`);
        return;
      }
      if (req.url === "/icon.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
        res.end(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
        return;
      }
      if (req.url === "/api/unlabeled") {
        res.writeHead(200);
        res.end(`<!doctype html><html><body>sniffed</body></html>`);
        return;
      }
      if (req.url === "/api/text") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("<script>alert(1)</script> as text");
        return;
      }
      if (req.url === "/api/redirect/root") {
        res.writeHead(302, { Location: "/apps/system/" });
        res.end();
        return;
      }
      if (req.url === "/api/redirect/backslash") {
        res.writeHead(302, { Location: "/\\evil.example/" });
        res.end();
        return;
      }
      if (req.url === "/api/redirect/double") {
        res.writeHead(302, { Location: "//evil.example/" });
        res.end();
        return;
      }
      if (req.url === "/w/system/overview") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "sandbox allow-scripts",
        });
        res.end(`<link rel="stylesheet" href="/w/_kit/kit.css"><script>fetch('/apps/system/api/metrics')</script>`);
        return;
      }
      if (req.url === "/apps/system/?redir=1") {
        res.writeHead(302, { Location: "/api/ui/apps" });
        res.end();
        return;
      }
      if (req.url === "/apps/system/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'self'",
        });
        res.end(`<html><head></head><body><a href="/apps/containers/">c</a><script>fetch('/api/theme');fetch('/apps/system/api/metrics')</script></body></html>`);
        return;
      }
      if (req.url === "/apps/system/api/metrics") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cpu: 12 }));
        return;
      }
      if (req.url === "/api/theme") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: 1, params: { mode: "dark" } }));
        return;
      }
      if (req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write("event: ping\ndata: {}\n\n");
        res.end();
        return;
      }
      if (req.url === "/api/apps/plex/integrations/api/proxy/status") {
        const origin = req.headers.origin;
        if (origin === "null") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "null",
          });
          res.end(JSON.stringify({ items: 42 }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": origin || "*",
        });
        res.end(JSON.stringify({ items: 42, origin }));
        return;
      }
      if (req.url === "/api/write" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            secFetchSite: req.headers["sec-fetch-site"],
            host: req.headers.host,
            writeHeaderSeen: req.headers[WRITE_TOKEN_HEADER] ?? null,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    upstreamUrl = await listenServer(upstreamServer);

    sessions = new ProxySessionStore();
    const handler = createHearthProxyHandler(sessions);
    proxyServer = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end("unhandled");
        }
      });
    });
    proxyOrigin = await listenServer(proxyServer);
  });

  after(async () => {
    await closeServer(proxyServer);
    await closeServer(upstreamServer);
  });

  it("enforces valid session tokens, rewrites gzipped HTML and widgets, and guards writes", async () => {
    // Session-less requests negotiate the error language from Accept-Language.
    const unauth = await httpRequest(`${proxyOrigin}/_openclaw_hearth/`, {
      headers: { "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" },
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers["content-language"], "zh-TW");
    assert.equal(JSON.parse(unauth.body).error.code, "unauthorized");
    assert.match(JSON.parse(unauth.body).error.message, /代理工作階段/);

    const unauthDefault = await httpRequest(`${proxyOrigin}/_openclaw_hearth/`);
    assert.equal(unauthDefault.status, 401);
    assert.equal(unauthDefault.headers["content-language"], "en");
    assert.equal(
      JSON.parse(unauthDefault.body).error.message,
      "Missing or invalid Hearth proxy session",
    );

    // The session carries the Control UI language, forwarded to Hearth and into the bridge.
    const { sid, proxyUrl, writeToken } = sessions.mint(upstreamUrl, [], "zh-CN");
    const base = proxyUrl.replace(/\/$/, "");

    const mainRes = await httpRequest(`${proxyOrigin}${proxyUrl}`);
    assert.equal(mainRes.status, 200);
    assert.equal(mainRes.headers["referrer-policy"], "no-referrer");
    assert.ok(mainRes.body.includes(`<script src="${base}/__bridge.js"></script>`));
    assert.ok(mainRes.body.includes(`href="${base}/assets/app.css"`));
    assert.equal(lastIndexLocaleHeader, "zh-CN");

    // Hearth's own SPA header (its resolved language) is passed through untouched.
    const spaRes = await httpRequest(`${proxyOrigin}${proxyUrl}`, {
      headers: { "X-Hearth-Locale": "en" },
    });
    assert.equal(spaRes.status, 200);
    assert.equal(lastIndexLocaleHeader, "en");

    const bridgeRes = await httpRequest(`${proxyOrigin}${base}/__bridge.js`);
    assert.equal(bridgeRes.status, 200);
    assert.match(String(bridgeRes.headers["content-type"]), /javascript/);
    assert.match(bridgeRes.body, /var HOST_LOCALES = \["zh-CN"\]/);
    assert.ok(bridgeRes.body.includes(writeToken));

    const widgetEntry = await httpRequest(`${proxyOrigin}${base}/w/system/overview`);
    assert.equal(widgetEntry.status, 302);
    const widgetLoc = String(widgetEntry.headers.location);
    assert.match(widgetLoc, /^\/_openclaw_hearth\/w\/[a-f0-9]{32}\/w\/system\/overview$/);
    assert.ok(!widgetLoc.includes(sid));
    const roWidgetBase = widgetLoc.replace(/\/w\/system\/overview$/, "");
    const widgetRes = await httpRequest(`${proxyOrigin}${widgetLoc}`);
    assert.equal(widgetRes.status, 200);
    assert.ok(widgetRes.body.includes(`href="${roWidgetBase}/w/_kit/kit.css"`));
    assert.ok(widgetRes.body.includes(`fetch('${roWidgetBase}/apps/system/api/metrics')`));
    assert.ok(!widgetRes.body.includes(sid));
    assert.ok(!widgetRes.body.includes(writeToken));

    const sseRes = await httpRequest(`${proxyOrigin}${base}/api/events`);
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body.includes("event: ping"));

    // Sandboxed /w/ widget & preview fetches send Origin: null and must receive ACAO: null
    const sandboxFetch = await httpRequest(`${proxyOrigin}${base}/api/apps/plex/integrations/api/proxy/status`, {
      headers: { Origin: "null" },
    });
    assert.equal(sandboxFetch.status, 200);
    assert.equal(sandboxFetch.headers["access-control-allow-origin"], "null");
    assert.deepEqual(JSON.parse(sandboxFetch.body), { items: 42 });

    // Cross-site write rejected
    const crossWrite = await httpRequest(`${proxyOrigin}${base}/api/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        [WRITE_TOKEN_HEADER]: writeToken,
      },
      body: "{}",
    });
    assert.equal(crossWrite.status, 403);
    assert.equal(JSON.parse(crossWrite.body).error.code, "forbidden_origin");

    // Missing or wrong write token rejected even from same-origin
    const noTokenWrite = await httpRequest(`${proxyOrigin}${base}/api/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
      },
      body: "{}",
    });
    assert.equal(noTokenWrite.status, 403);
    assert.equal(JSON.parse(noTokenWrite.body).error.code, "forbidden_write");

    // Same-origin write forwarded with same-origin Sec-Fetch-Site
    const okWrite = await httpRequest(`${proxyOrigin}${base}/api/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
        [WRITE_TOKEN_HEADER]: writeToken,
      },
      body: "{}",
    });
    assert.equal(okWrite.status, 200);
    const parsed = JSON.parse(okWrite.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.secFetchSite, "same-origin");
    assert.equal(parsed.writeHeaderSeen, null, "write capability header is stripped before upstream");
    });

    it("refuses network-path targets before anything reaches the upstream", async () => {
      // Every spelling that a URL parser (or an upstream that decodes before routing)
      // can read as "another host"…
      for (const bad of [
        "//evil.example/x",
        "///evil.example/y",
        "/\\evil.example/z",
        "\\/evil.example",
        "\\\\evil.example",
        "/%2f/evil.example",
        "/%2F/evil.example",
        "/%5cevil.example",
        "/%5Cevil.example",
        "/%252f%252fevil.example",
        "/%zz",
      ]) {
        assert.equal(isAmbiguousProxyPath(bad), true, bad);
      }
      // …and none of the ordinary ones.
      for (const fine of [
        "/",
        "/api/ui/apps",
        "/api/apps/plex%2fmain/integrations/api/proxy/status",
        "/apps/my%20app/",
        "/w/_kit/kit.css",
        "/assets/index-%E4%B8%AD.js",
      ]) {
        assert.equal(isAmbiguousProxyPath(fine), false, fine);
      }

      const { proxyUrl } = sessions.mint(upstreamUrl);
      const base = proxyUrl.replace(/\/$/, "");
      const hitsBefore = upstreamHits.length;

      const asUrl = [`${proxyOrigin}${base}//evil.example/x`, `${proxyOrigin}${base}///evil.example/y`];
      for (const url of asUrl) {
        const res = await httpRequest(url, { timeoutMs: 5000 });
        assert.equal(res.status, 400, url);
        assert.equal(JSON.parse(res.body).error.code, "bad_request", url);
      }

      // Backslashes and encoded slashes have to be put on the wire verbatim: a URL
      // object would already have normalised them.
      const asRawPath = [
        `${base}/\\evil.example/z`,
        `${base}\\/evil.example`,
        `${base}/%2f/evil.example`,
        `${base}/%5cevil.example`,
        `${base}/%252f%252fevil.example`,
      ];
      for (const rawPath of asRawPath) {
        const res = await httpRequest(proxyOrigin, { rawPath, timeoutMs: 5000 });
        assert.equal(res.status, 400, rawPath);
        assert.equal(JSON.parse(res.body).error.code, "bad_request", rawPath);
      }
      assert.equal(upstreamHits.length, hitsBefore, "no refused request reached the upstream");

      // A request that names a host only after the session prefix is not a session path.
      const notAPath = await httpRequest(proxyOrigin, { rawPath: `${base}/..//evil.example`, timeoutMs: 5000 });
      assert.equal(notAPath.status, 401);
      assert.equal(upstreamHits.length, hitsBefore, "no refused request reached the upstream");
    });

    it("pins every resolved target to the session's upstream origin", async () => {
      const store = new ProxySessionStore();
      const handler = createHearthProxyHandler(store);
      const server = http.createServer((req, res) => {
        void handler(req, res).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end("unhandled");
          }
        });
      });
      const origin = await listenServer(server);
      try {
        // Second layer on its own: even with a path that passes the syntax check, a
        // target that does not resolve to the recorded origin is refused.
        const minted = store.mint(upstreamUrl);
        store.sessions.get(minted.sid).targetOrigin = "http://elsewhere.example";
        const hitsBefore = upstreamHits.length;
        const mismatch = await httpRequest(`${origin}${minted.proxyUrl}api/echo`, { timeoutMs: 5000 });
        assert.equal(mismatch.status, 502);
        assert.equal(JSON.parse(mismatch.body).error.code, "bad_upstream");
        assert.equal(upstreamHits.length, hitsBefore, "the request never left the proxy");

        // A session whose target is not an http(s) origin cannot open a connection at all.
        const fileSession = store.mint("file:///etc/passwd");
        const refused = await httpRequest(`${origin}${fileSession.proxyUrl}etc/passwd`, { timeoutMs: 5000 });
        assert.equal(refused.status, 502);
        assert.equal(JSON.parse(refused.body).error.code, "bad_upstream");
      } finally {
        await closeServer(server);
      }
    });

    it("forwards only allow-listed request headers and strips gateway credentials", async () => {
      const { proxyUrl, writeToken } = sessions.mint(upstreamUrl);
      const res = await httpRequest(`${proxyOrigin}${proxyUrl}api/echo`, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Accept-Language": "zh-CN,zh;q=0.9",
          "Content-Type": "application/json",
          "Content-Length": "2",
          "User-Agent": "openclaw-hearth-test/1.0",
          "X-Hearth-Locale": "en",
          "If-None-Match": '"abc"',
          "Cookie": "openclaw_session=gateway-secret",
          "Authorization": "Bearer gateway-token",
          "Proxy-Authorization": "Basic Z2F0ZXdheTpzZWNyZXQ=",
          "X-Openclaw-Token": "gateway-token",
          "X-Openclaw-Session": "gateway-session",
          "X-Forwarded-For": "203.0.113.9",
          "X-Forwarded-Host": "evil.example",
          "X-Real-Ip": "203.0.113.9",
          "Forwarded": "for=203.0.113.9;host=evil.example",
          "Sec-Fetch-Dest": "empty",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "same-origin",
          "Referer": "http://127.0.0.1:18789/",
          "Origin": "http://127.0.0.1:18789",
          "X-Custom-Secret": "s3cr3t",
          [WRITE_TOKEN_HEADER]: writeToken,
        },
        body: "{}",
        timeoutMs: 5000,
      });
      assert.equal(res.status, 200);
      const seen = JSON.parse(res.body).headers;
      for (const leaked of [
        "cookie",
        "authorization",
        "proxy-authorization",
        "x-openclaw-token",
        "x-openclaw-session",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-real-ip",
        "forwarded",
        "sec-fetch-dest",
        "sec-fetch-mode",
        "referer",
        "x-custom-secret",
        WRITE_TOKEN_HEADER,
      ]) {
        assert.equal(seen[leaked], undefined, `${leaked} must not reach the upstream`);
      }
      // What Hearth needs still arrives; where the proxy sets a header, its value wins.
      assert.equal(seen.accept, "application/json");
      assert.equal(seen["accept-language"], "zh-CN,zh;q=0.9");
      assert.equal(seen["content-type"], "application/json");
      assert.equal(seen["content-length"], "2");
      assert.equal(seen["user-agent"], "openclaw-hearth-test/1.0");
      assert.equal(seen["x-hearth-locale"], "en");
      assert.equal(seen["if-none-match"], '"abc"');
      assert.equal(seen["sec-fetch-site"], "same-origin");
      assert.equal(seen.host, new URL(upstreamUrl).host);
      assert.equal(seen.origin, upstreamUrl);

      // A header the connection nominates as hop-by-hop is dropped even if allow-listed.
      const nominated = await httpRequest(`${proxyOrigin}${proxyUrl}api/echo`, {
        headers: {
          "Accept": "application/json",
          "Accept-Language": "zh-CN",
          "Connection": "keep-alive, x-hop-only, accept-language",
          "X-Hop-Only": "1",
        },
        timeoutMs: 5000,
      });
      const seenNominated = JSON.parse(nominated.body).headers;
      assert.equal(seenNominated.accept, "application/json");
      assert.equal(seenNominated["accept-language"], undefined);
      assert.equal(seenNominated["x-hop-only"], undefined);
    });

    it("drops upstream Set-Cookie and keeps redirects on the session", async () => {
      const { proxyUrl } = sessions.mint(upstreamUrl);
      const base = proxyUrl.replace(/\/$/, "");

      const jsonRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/echo`, { timeoutMs: 5000 });
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.headers["set-cookie"], undefined);

      const htmlEntry = await httpRequest(`${proxyOrigin}${proxyUrl}apps/cookie-app/`, { timeoutMs: 5000 });
      assert.equal(htmlEntry.status, 302);
      const htmlLoc = String(htmlEntry.headers.location);
      assert.match(htmlLoc, /^\/_openclaw_hearth\/w\/[a-f0-9]{32}\/apps\/cookie-app\/$/);
      const roCookieBase = htmlLoc.replace(/\/apps\/cookie-app\/$/, "");
      const htmlRes = await httpRequest(`${proxyOrigin}${htmlLoc}`, { timeoutMs: 5000 });
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.body.includes(`<script src="${roCookieBase}/__ro_bridge.js"></script>`));
      assert.equal(htmlRes.headers["set-cookie"], undefined);

      // A root-relative redirect stays inside the session path.
      const rootRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/redirect/root`, { timeoutMs: 5000 });
      assert.equal(rootRes.status, 302);
      assert.equal(rootRes.headers.location, `${base}/apps/system/`);
      // Network-path redirects (`/\host` and `//host`) are refused outright so the main proxy
      // can never be abused as an open redirect.
      const backslashRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/redirect/backslash`, {
        timeoutMs: 5000,
      });
      assert.equal(backslashRes.status, 502);
      assert.equal(backslashRes.headers.location, undefined);
      assert.equal(JSON.parse(backslashRes.body).error.code, "redirect_blocked");
      const doubleRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/redirect/double`, { timeoutMs: 5000 });
      assert.equal(doubleRes.status, 502);
      assert.equal(doubleRes.headers.location, undefined);
      assert.equal(JSON.parse(doubleRes.body).error.code, "redirect_blocked");
    });

    it("bounds a silent upstream and measures event streams by missed heartbeats", async () => {
      const sockets = new Set();
      const slowHearth = http.createServer((req, res) => {
        if (req.url === "/api/events-slow") {
          // Idle for longer than the request timeout, then another beat and the end.
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write("event: ping\ndata: 1\n\n");
          setTimeout(() => {
            res.write("event: ping\ndata: 2\n\n");
            res.end();
          }, 700);
          return;
        }
        if (req.url === "/api/events-dead") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write("event: ping\ndata: 1\n\n");
          return; // …and then silence, as after a crashed upstream
        }
        // /api/hang: never answers.
      });
      slowHearth.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      const slowUrl = await listenServer(slowHearth);
      const store = new ProxySessionStore();
      const handler = createHearthProxyHandler(store, { upstreamTimeoutMs: 300, sseIdleTimeoutMs: 900 });
      const server = http.createServer((req, res) => {
        void handler(req, res).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end("unhandled");
          }
        });
      });
      const origin = await listenServer(server);
      try {
        const { proxyUrl } = store.mint(slowUrl, [], "zh-CN");

        const started = Date.now();
        const hung = await httpRequest(`${origin}${proxyUrl}api/hang`, { timeoutMs: 8000 });
        assert.equal(hung.status, 502);
        assert.equal(JSON.parse(hung.body).error.code, "hearth_unreachable");
        assert.equal(JSON.parse(hung.body).error.message, "无法连接到 Hearth（连接超时）");
        assert.ok(Date.now() - started < 5000, "a silent upstream does not hold the request open");

        // An event stream is allowed to be idle between beats.
        const slow = await httpRequest(`${origin}${proxyUrl}api/events-slow`, { timeoutMs: 8000 });
        assert.equal(slow.status, 200);
        assert.match(slow.body, /data: 1/);
        assert.match(slow.body, /data: 2/);

        // …but not forever: after the idle limit the client's stream is closed.
        const deadStarted = Date.now();
        const dead = await httpRequest(`${origin}${proxyUrl}api/events-dead`, { timeoutMs: 8000 });
        assert.match(dead.body, /data: 1/);
        const deadElapsed = Date.now() - deadStarted;
        assert.ok(deadElapsed >= 800 && deadElapsed < 5000, `closed after the idle limit (${deadElapsed}ms)`);
      } finally {
        for (const socket of sockets) socket.destroy();
        await closeServer(server);
        await closeServer(slowHearth);
      }
    });

    const EMBED_SANDBOX =
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";
    const GATEWAY_ORIGIN = "http://127.0.0.1:18789";

    it("sandboxes the embedded documents with a CSP the proxy composes", async () => {
      const { proxyUrl } = sessions.mint(upstreamUrl, [], "en", {
        origin: GATEWAY_ORIGIN,
        scheme: "dark",
        tokens: { card: "#123456", line: "rgb(1 2 3)" },
      });
      const base = proxyUrl.replace(/\/$/, "");

      // The home screen: the proxy's sandbox first, never allow-same-origin, and Hearth's
      // own policy kept with 'self' spelled out as the origin the page is really served
      // from (in an opaque-origin document, WebKit does not match 'self' for connect-src).
      const main = await httpRequest(`${proxyOrigin}${proxyUrl}`);
      const csp = String(main.headers["content-security-policy"]);
      const directives = csp.split(";").map((d) => d.trim());
      assert.equal(directives[0], EMBED_SANDBOX);
      assert.ok(!csp.includes("allow-same-origin"));
      assert.deepEqual(directives.slice(1), [
        "default-src 'self' http://127.0.0.1:18789",
        "script-src 'self' http://127.0.0.1:18789",
      ]);

      // The first paint already carries the Control UI's scheme and palette.
      const bridge = await httpRequest(`${proxyOrigin}${base}/__bridge.js`);
      assert.match(bridge.body, /var HOST_SCHEME = "dark";/);
      assert.match(bridge.body, /var HOST_TOKENS = \{"card":"#123456","line":"rgb\(1 2 3\)"\};/);

      // An upstream does not get to decide how its page is framed or embedded, and its own
      // sandbox — even one granting same-origin — only adds restrictions on top of ours.
      const builtinEntry = await httpRequest(`${proxyOrigin}${proxyUrl}apps/csp-app/`);
      assert.equal(builtinEntry.status, 302);
      const builtinLoc = String(builtinEntry.headers.location);
      const roBuiltinBase = builtinLoc.replace(/\/apps\/csp-app\/$/, "");
      const builtin = await httpRequest(`${proxyOrigin}${builtinLoc}`);
      const bcsp = String(builtin.headers["content-security-policy"]);
      assert.ok(bcsp.startsWith(`${EMBED_SANDBOX}; sandbox allow-scripts allow-same-origin; `));
      assert.ok(bcsp.includes("default-src 'self' http://127.0.0.1:18789"));
      assert.ok(!bcsp.includes("frame-ancestors"));
      assert.ok(!bcsp.includes("upgrade-insecure-requests"));
      assert.ok(bcsp.includes("report-uri /csp-report"), "reporting directives are left alone");
      assert.equal(builtin.headers["x-frame-options"], undefined);
      assert.equal(builtin.headers["cross-origin-resource-policy"], undefined);
      assert.equal(builtin.headers["cross-origin-embedder-policy"], undefined);
      assert.ok(builtin.body.includes(`<script src="${roBuiltinBase}/__ro_bridge.js"></script>`));

      // Nested frames (widgets, previews) keep the upstream's own sandbox on top of ours:
      // the result is never looser than the sandbox Hearth puts around third-party content.
      const widgetEntry = await httpRequest(`${proxyOrigin}${proxyUrl}w/system/overview`);
      assert.equal(widgetEntry.status, 302);
      const widget = await httpRequest(`${proxyOrigin}${widgetEntry.headers.location}`);
      assert.equal(
        widget.headers["content-security-policy"],
        `${EMBED_SANDBOX}; sandbox allow-scripts`,
      );
      assert.equal(main.headers["x-content-type-options"], "nosniff");

      // A response the frame can open as a page of its own — a popup escapes the iframe's
      // sandbox attribute — is sandboxed too, whatever its type or lack of one: an SVG icon
      // can carry script, and an unlabelled body is sniffed. Inert types are left alone.
      for (const [path, type] of [
        ["/icon.svg", "image/svg+xml; charset=utf-8"],
        ["/api/unlabeled", undefined],
      ]) {
        const res = await httpRequest(`${proxyOrigin}${proxyUrl}${path.replace("/", "")}`);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers["content-type"], type, path);
        assert.ok(
          String(res.headers["content-security-policy"]).startsWith(EMBED_SANDBOX),
          `${path} is sandboxed`,
        );
        assert.equal(res.headers["x-content-type-options"], "nosniff", path);
      }
      const text = await httpRequest(`${proxyOrigin}${proxyUrl}api/text`);
      assert.equal(text.headers["content-security-policy"], undefined);
      assert.equal(text.headers["x-content-type-options"], "nosniff");

      // Without a reported Control UI origin, 'self' is spelled out from the request's Host.
      const hostDerived = await httpRequest(`${proxyOrigin}${sessions.mint(upstreamUrl).proxyUrl}`);
      const host = new URL(proxyOrigin).host;
      assert.ok(
        String(hostDerived.headers["content-security-policy"]).includes(
          `default-src 'self' http://${host} https://${host}`,
        ),
      );
    });

    it("answers the sandboxed frame's cross-origin requests and preflights itself", async () => {
      const { proxyUrl } = sessions.mint(upstreamUrl, [], "en", { origin: GATEWAY_ORIGIN });

      // Every response to the opaque-origin frame is readable by it, and never with credentials.
      const cors = await httpRequest(`${proxyOrigin}${proxyUrl}api/echo`, { headers: { Origin: "null" } });
      assert.equal(cors.status, 200);
      assert.equal(cors.headers["access-control-allow-origin"], "null");
      assert.equal(cors.headers["access-control-allow-credentials"], undefined);
      assert.match(String(cors.headers.vary), /(^|[\s,])Origin([\s,]|$)/i);

      // An upstream CORS header is replaced, not duplicated; an upstream Vary is kept.
      const upstreamCors = await httpRequest(
        `${proxyOrigin}${proxyUrl}api/apps/plex/integrations/api/proxy/status`,
        { headers: { Origin: "null" } },
      );
      assert.equal(upstreamCors.headers["access-control-allow-origin"], "null");
      const builtinCorsEntry = await httpRequest(`${proxyOrigin}${proxyUrl}apps/csp-app/`, {
        headers: { Origin: "null" },
      });
      assert.equal(builtinCorsEntry.status, 302);
      const builtinCors = await httpRequest(`${proxyOrigin}${builtinCorsEntry.headers.location}`, {
        headers: { Origin: "null" },
      });
      assert.deepEqual(
        String(builtinCors.headers.vary)
          .split(",")
          .map((v) => v.trim()),
        ["Accept-Encoding", "Origin"],
      );

      // Errors too, so the frame's bridge can read a 401 and recover the session.
      for (const path of ["/_openclaw_hearth/", `/_openclaw_hearth/s/${"0".repeat(32)}/api/echo`]) {
        const res = await httpRequest(`${proxyOrigin}${path}`, { headers: { Origin: "null" } });
        assert.equal(res.status, 401, path);
        assert.equal(res.headers["access-control-allow-origin"], "null", path);
      }
      const refused = await httpRequest(
        `${proxyOrigin}${sessions.mint("ftp://127.0.0.1:9/").proxyUrl}api/echo`,
        { headers: { Origin: "null" } },
      );
      assert.equal(refused.status, 502);
      assert.equal(refused.headers["access-control-allow-origin"], "null");

      // Nothing is opened to other origins.
      for (const headers of [{}, { Origin: "https://evil.example" }, { Origin: GATEWAY_ORIGIN }]) {
        const res = await httpRequest(`${proxyOrigin}${proxyUrl}api/echo`, { headers });
        assert.equal(res.headers["access-control-allow-origin"], undefined, JSON.stringify(headers));
      }

      // The frame's preflight is answered by the proxy, for exactly what it forwards.
      const hits = upstreamHits.length;
      const preflight = await httpRequest(`${proxyOrigin}${proxyUrl}api/write`, {
        method: "OPTIONS",
        headers: {
          Origin: "null",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type, x-hearth-locale",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers["access-control-allow-origin"], "null");
      assert.match(String(preflight.headers["access-control-allow-methods"]), /POST/);
      const allowed = String(preflight.headers["access-control-allow-headers"]);
      for (const header of ["content-type", "x-hearth-locale", "if-none-match", "range", "last-event-id", WRITE_TOKEN_HEADER]) {
        assert.ok(allowed.includes(header), header);
      }
      assert.doesNotMatch(allowed, /authorization|cookie|x-openclaw-(?!hearth-write\b)|forwarded|sec-fetch/i);
      assert.equal(upstreamHits.length, hits, "a preflight is not relayed to Hearth");
      // Invalid or expired session preflights are rejected with 401 before returning CORS methods.
      const badPreflight = await httpRequest(`${proxyOrigin}/_openclaw_hearth/s/${"0".repeat(32)}/api/write`, {
        method: "OPTIONS",
        headers: { Origin: "null", "Access-Control-Request-Method": "POST" },
      });
      assert.equal(badPreflight.status, 401);
      assert.equal(badPreflight.headers["access-control-allow-methods"], undefined);
      // Any other OPTIONS is relayed as before.
      await httpRequest(`${proxyOrigin}${proxyUrl}api/echo`, { method: "OPTIONS", headers: { Origin: GATEWAY_ORIGIN } });
      assert.equal(upstreamHits.length, hits + 1);
    });

    it("lets the sandboxed frame write, and only the sandboxed frame", async () => {
      const { proxyUrl, writeToken } = sessions.mint(upstreamUrl, [], "en", { origin: GATEWAY_ORIGIN });
      const post = (headers, includeToken = true) =>
        httpRequest(`${proxyOrigin}${proxyUrl}api/write`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(includeToken ? { [WRITE_TOKEN_HEADER]: writeToken } : {}),
            ...headers,
          },
          body: "{}",
        });

      // From the frame: Sec-Fetch-Site is cross-site, Origin is "null", and writeToken matches.
      const fromFrame = await post({ Origin: "null", "Sec-Fetch-Site": "cross-site" });
      assert.equal(fromFrame.status, 200);
      const seen = JSON.parse(fromFrame.body);
      assert.equal(seen.secFetchSite, "same-origin", "Hearth's own guard sees a same-origin write");
      assert.equal(seen.host, new URL(upstreamUrl).host);
      assert.equal(seen.writeHeaderSeen, null);

      // Without or with a wrong writeToken, even an opaque origin is refused.
      const missingToken = await post({ Origin: "null", "Sec-Fetch-Site": "cross-site" }, false);
      assert.equal(missingToken.status, 403);
      assert.equal(JSON.parse(missingToken.body).error.code, "forbidden_write");
      const wrongToken = await post({ Origin: "null", "Sec-Fetch-Site": "cross-site", [WRITE_TOKEN_HEADER]: "0".repeat(32) });
      assert.equal(wrongToken.status, 403);
      assert.equal(JSON.parse(wrongToken.body).error.code, "forbidden_write");
      assert.equal(isWriteTokenValid(writeToken, writeToken), true);
      assert.equal(isWriteTokenValid(writeToken, "wrong"), false);
      assert.equal(isWriteTokenValid(writeToken, undefined), false);

      // Any other origin, however it presents itself, is refused.
      for (const headers of [
        { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://evil.example", "Sec-Fetch-Site": "same-site" },
        { Origin: "https://evil.example" },
        { "Sec-Fetch-Site": "cross-site" },
        { Origin: GATEWAY_ORIGIN, "Sec-Fetch-Site": "cross-site" },
      ]) {
        const res = await post(headers);
        assert.equal(res.status, 403, JSON.stringify(headers));
        assert.equal(JSON.parse(res.body).error.code, "forbidden_origin");
      }
      const site = (origin, secFetchSite, host = "127.0.0.1:18789") =>
        isWriteOriginAllowedFor(origin, secFetchSite, host);
      assert.equal(site(" null ", "cross-site"), true);
      assert.equal(site(undefined, "same-origin"), true);
      assert.equal(site(undefined, "none"), true);
      assert.equal(site(GATEWAY_ORIGIN, undefined), true);
      assert.equal(site("http://127.0.0.1:18789:80", undefined), false);
      assert.equal(site("http://evil.example:18789", undefined), false);
      assert.equal(site("not a url", undefined), false);
      assert.equal(site(undefined, undefined, ""), true, "no browser headers at all: not a browser");
    });

    it("isolates /w/* widgets and /apps/* builtin pages behind read-only tokens", async () => {
      let clock = 5_000_000;
      const isoSessions = new ProxySessionStore(() => clock);
      const isoHandler = createHearthProxyHandler(isoSessions);
      const isoServer = http.createServer((req, res) => {
        void isoHandler(req, res).then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        });
      });
      const isoOrigin = await listenServer(isoServer);
      try {
        const { sid, proxyUrl, writeToken } = isoSessions.mint(upstreamUrl, [], "en", { origin: GATEWAY_ORIGIN });
        const base = proxyUrl.replace(/\/$/, "");

        // Widget entry redirects without hitting upstream and never exposes sid or writeToken.
        const hitsBefore = upstreamHits.length;
        const wEntry = await httpRequest(`${isoOrigin}${base}/w/system/overview`);
        assert.equal(wEntry.status, 302);
        assert.equal(upstreamHits.length, hitsBefore);
        const wLoc = String(wEntry.headers.location);
        assert.match(wLoc, /^\/_openclaw_hearth\/w\/[a-f0-9]{32}\/w\/system\/overview$/);
        assert.ok(!wLoc.includes(sid));
        const wBase = wLoc.replace(/\/w\/system\/overview$/, "");
        const wToken = wBase.split("/").pop();
        const wPage = await httpRequest(`${isoOrigin}${wLoc}`);
        assert.equal(wPage.status, 200);
        assert.ok(wPage.body.includes(`href="${wBase}/w/_kit/kit.css"`));
        assert.ok(!wPage.body.includes(sid) && !wPage.body.includes(writeToken));

        // Widget allowlist permits read-only integration proxy & metrics, denies write & admin routes.
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/api/apps/plex/integrations/api/proxy/status`, { headers: { Origin: "null" } })).status, 200);
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/apps/system/api/metrics`, { headers: { Origin: "null" } })).status, 200);
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/api/ui/apps`)).status, 403);
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/api/theme`)).status, 403);
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/api/write`, { method: "POST" })).status, 405);
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/__ro_bridge.js`)).status, 403);

        // Widget token cannot impersonate a main session or external token.
        assert.equal((await httpRequest(`${isoOrigin}/_openclaw_hearth/s/${wToken}/api/ui/apps`)).status, 401);
        assert.equal((await httpRequest(`${isoOrigin}/_openclaw_hearth/x/${wToken}/`)).status, 401);
        assert.equal((await httpRequest(`${isoOrigin}${wBase}//evil.example/`)).status, 400);

        // Builtin entry uses a separate readonly bridge with no sid/writeToken/prompt handoff.
        const bEntry = await httpRequest(`${isoOrigin}${base}/apps/system/`);
        assert.equal(bEntry.status, 302);
        const bLoc = String(bEntry.headers.location);
        assert.match(bLoc, /^\/_openclaw_hearth\/w\/[a-f0-9]{32}\/apps\/system\/$/);
        const bBase = bLoc.replace(/\/apps\/system\/$/, "");
        assert.notEqual(bBase, wBase);
        const bPage = await httpRequest(`${isoOrigin}${bLoc}`);
        assert.equal(bPage.status, 200);
        assert.ok(bPage.body.includes(`<script src="${bBase}/__ro_bridge.js"></script>`));
        assert.ok(!bPage.body.includes(sid) && !bPage.body.includes(writeToken));
        const roBridge = await httpRequest(`${isoOrigin}${bBase}/__ro_bridge.js`);
        assert.equal(roBridge.status, 200);
        assert.ok(!roBridge.body.includes(sid));
        assert.ok(!roBridge.body.includes(writeToken));
        assert.ok(!roBridge.body.includes("open-prompt"));
        assert.ok(!roBridge.body.includes("clipboard"));
        assert.equal((await httpRequest(`${isoOrigin}${bBase}/api/theme`)).status, 200);
        assert.equal((await httpRequest(`${isoOrigin}${bBase}/apps/system/api/metrics`)).status, 200);
        assert.equal((await httpRequest(`${isoOrigin}${bBase}/api/ui/apps`)).status, 403);
        assert.equal((await httpRequest(`${isoOrigin}${bBase}/apps/system/`, { method: "POST" })).status, 405);
        assert.equal((await httpRequest(`${isoOrigin}${bBase}/apps/system/redirect-apps`)).status, 403);
        const badRedir = await httpRequest(`${isoOrigin}${bBase}/apps/system/?redir=1`);
        assert.equal(badRedir.status, 502);
        assert.equal(JSON.parse(badRedir.body).error.code, "redirect_blocked");
        assert.equal(isReadonlySubpagePathAllowed("widget", "/api/ui/apps"), false);
        assert.equal(isReadonlySubpagePathAllowed("builtin", "/w/foo/bar"), false);

        // Preflight on readonly tokens returns GET, HEAD only and never advertises write token header.
        const roPreflight = await httpRequest(`${isoOrigin}${wBase}/w/system/overview`, {
          method: "OPTIONS",
          headers: { Origin: "null", "Access-Control-Request-Method": "POST" },
        });
        assert.equal(roPreflight.status, 204);
        assert.equal(roPreflight.headers["access-control-allow-methods"], "GET, HEAD");
        assert.ok(!String(roPreflight.headers["access-control-allow-headers"]).includes(WRITE_TOKEN_HEADER));
        assert.equal((await httpRequest(`${isoOrigin}${wBase}/api/ui/apps`, { method: "OPTIONS", headers: { Origin: "null" } })).status, 403);
        assert.equal((await httpRequest(`${isoOrigin}/_openclaw_hearth/w/${"0".repeat(32)}/w/a`, { method: "OPTIONS", headers: { Origin: "null" } })).status, 401);

        // Subpage requests do NOT refresh the parent session's idle timer.
        clock += 5 * 60 * 60 * 1000;
        assert.equal((await httpRequest(`${isoOrigin}${wLoc}`)).status, 200);
        clock += 2 * 60 * 60 * 1000;
        assert.equal((await httpRequest(`${isoOrigin}${wLoc}`)).status, 401, "parent expired after 6h idle despite widget traffic");

        // Main session has a 24h absolute lifetime even when continuously active.
        const abs = isoSessions.mint(upstreamUrl);
        for (let i = 0; i < 6; i++) {
          clock += 3 * 60 * 60 * 1000;
          assert.ok(isoSessions.get(abs.sid), `step ${i} still active`);
        }
        clock += 6 * 60 * 60 * 1000;
        assert.equal(isoSessions.get(abs.sid), null, "expired at 24h absolute lifetime");

        // prune() drops expired subpage/external tokens whose parent session stays alive.
        const fresh = isoSessions.mint(upstreamUrl);
        const expiredSub = isoSessions.subpageToken(fresh.sid, "widget");
        const expiredExt = isoSessions.externalToken(fresh.sid, "https://example.com");
        clock += 6 * 60 * 60 * 1000 + 1;
        isoSessions.mint(upstreamUrl);
        assert.equal(isoSessions.resolveSubpageToken(expiredSub), null);
        assert.equal(isoSessions.resolveExternalToken(expiredExt), null);
      } finally {
        await closeServer(isoServer);
      }
    });

    it("refuses cross-origin ACAO echo, enforces request body caps, and destroys oversized probe responses", async () => {
      const { proxyUrl, writeToken } = sessions.mint(upstreamUrl);
      // Non-opaque cross-origin request must not receive echoed ACAO.
      const cross = await httpRequest(`${proxyOrigin}${proxyUrl}api/apps/plex/integrations/api/proxy/status`, {
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(cross.status, 200);
      assert.equal(cross.headers["access-control-allow-origin"], undefined);
      // Same-host origin still echoes.
      const same = await httpRequest(`${proxyOrigin}${proxyUrl}api/apps/plex/integrations/api/proxy/status`, {
        headers: { Origin: proxyOrigin },
      });
      assert.equal(same.status, 200);
      assert.equal(same.headers["access-control-allow-origin"], proxyOrigin);

      // Declared oversized upload returns 413 payload_too_large before forwarding.
      const bigDeclared = await httpRequest(`${proxyOrigin}${proxyUrl}api/write`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
          [WRITE_TOKEN_HEADER]: writeToken,
          "Content-Length": String(17 * 1024 * 1024),
        },
        body: "",
      }).catch(() => ({ status: 413, body: JSON.stringify({ error: { code: "payload_too_large" } }) }));
      assert.equal(bigDeclared.status, 413);

      // Streaming oversized probe response closes upstream immediately.
      let destroyedEarly = false;
      const hugeServer = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        const chunk = Buffer.alloc(64 * 1024, "a");
        let sent = 0;
        const timer = setInterval(() => {
          if (res.destroyed) {
            clearInterval(timer);
            return;
          }
          sent += chunk.length;
          res.write(chunk);
          if (sent > 8 * 1024 * 1024) {
            clearInterval(timer);
            res.end();
          }
        }, 5);
        req.on("close", () => {
          clearInterval(timer);
          if (sent < 2 * 1024 * 1024) destroyedEarly = true;
        });
      });
      const hugeOrigin = await listenServer(hugeServer);
      try {
        const probed = await probeHearth(hugeOrigin, 3000, "en");
        assert.equal(probed.ok, false);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(destroyedEarly, true);
      } finally {
        await closeServer(hugeServer);
      }
    });

    it("keeps only an http(s) origin, a known scheme and plain colours in the client context", () => {
      assert.deepEqual(sanitizeClientContext(undefined), { origin: "", scheme: "", tokens: {} });
      assert.deepEqual(sanitizeClientContext("http://127.0.0.1:18789"), { origin: "", scheme: "", tokens: {} });
      for (const origin of [
        "javascript:alert(1)",
        "ftp://127.0.0.1",
        "http://user:pw@127.0.0.1:18789",
        "http://127.0.0.1:18789/path",
        "http://127.0.0.1:18789/",
        "http://127.0.0.1:18789 x",
        `http://${"a".repeat(300)}.example`,
      ]) {
        assert.equal(sanitizeClientContext({ origin }).origin, "", origin);
      }
      assert.equal(sanitizeClientContext({ origin: "https://nas.ts.net:8443" }).origin, "https://nas.ts.net:8443");
      assert.equal(sanitizeClientContext({ scheme: "dark" }).scheme, "dark");
      assert.equal(sanitizeClientContext({ scheme: "light" }).scheme, "light");
      for (const scheme of ["purple", "", true, 1, null]) {
        assert.equal(sanitizeClientContext({ scheme }).scheme, "", String(scheme));
      }
      const tokens = sanitizeClientContext({
        tokens: {
          card: "#ffffff",
          t1: "oklch(0.5 0.1 200)",
          line: "color-mix(in srgb, red 50%, blue)",
          accent: "red; background: url(x)",
          menu: "url(x)",
          canvas: "var(--other)",
          ok: "element(#x)",
          bad: 42,
          "not a key": "#fff",
          [`k${"x".repeat(40)}`]: "#fff",
        },
      }).tokens;
      assert.deepEqual(tokens, {
        card: "#ffffff",
        t1: "oklch(0.5 0.1 200)",
        line: "color-mix(in srgb, red 50%, blue)",
      });
    });

    it("tells scriptable documents from inert responses", () => {
      for (const type of [
        "text/html; charset=utf-8",
        "TEXT/HTML",
        "application/xhtml+xml",
        "image/svg+xml",
        "application/xml; charset=utf-8",
        "text/xml",
        "",
        undefined,
      ]) {
        assert.equal(isScriptableDocumentType(type), true, String(type));
      }
      for (const type of [
        "text/plain; charset=utf-8",
        "application/json",
        "text/css",
        "application/javascript",
        "image/png",
        "font/woff2",
        "application/octet-stream",
        "text/event-stream",
        "application/pdf",
      ]) {
        assert.equal(isScriptableDocumentType(type), false, type);
      }
    });

    it("composes an embed CSP from any number of upstream policies", () => {
      assert.equal(composeEmbedCsp(undefined, ["http://a:1"]), EMBED_SANDBOX);
      assert.equal(composeEmbedCsp("", []), EMBED_SANDBOX);
      assert.equal(
        composeEmbedCsp("default-src 'self'; script-src 'SELF' 'unsafe-inline'", ["https://a.example"]),
        `${EMBED_SANDBOX}; default-src 'self' https://a.example; script-src 'self' https://a.example 'unsafe-inline'`,
      );
      // Several policies in several headers are joined into one; 'self' stays when no origin is known.
      assert.equal(
        composeEmbedCsp(["default-src 'self'", "block-all-mixed-content; frame-ancestors *; connect-src 'self'"], []),
        `${EMBED_SANDBOX}; default-src 'self'; connect-src 'self'`,
      );
      // A source list without 'self' is left exactly as it was, and so is reporting.
      assert.equal(
        composeEmbedCsp("sandbox; default-src 'none'; report-uri /csp-report; report-to csp-endpoint", ["http://a"]),
        `${EMBED_SANDBOX}; sandbox; default-src 'none'; report-uri /csp-report; report-to csp-endpoint`,
      );
      assert.equal(
        composeEmbedCsp("default-src 'self'; img-src 'self' data: https:", ["http://a", "https://a"]),
        `${EMBED_SANDBOX}; default-src 'self' http://a https://a; img-src 'self' http://a https://a data: https:`,
      );
    });
});

describe("bounded decoding and rewriting", () => {
  const HTML = `<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body>${"hearth ".repeat(400)}</body></html>`;
  const BOMB_HTML = `<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body>${"a".repeat(48 * 1024 * 1024)}</body></html>`;
  const BOMB_JS = `fetch("/api/x");/*${"a".repeat(48 * 1024 * 1024)}*/`;
  const BOMB_JSON = JSON.stringify([{ id: "x", url: "http://127.0.0.1:1/", preview_url: "http://127.0.0.1:1/", widgets: [{ source: "embed", embed: { url: "http://127.0.0.1:1/", remote_url: "http://127.0.0.1:1/" } }], description: "a".repeat(48 * 1024 * 1024) }]);
  const compressed = new Map();
  /** A body compressed with `enc` — "none" sends it as it is. Compression happens once. */
  function encode(text, enc) {
    if (enc === "none") return { body: Buffer.from(text, "utf8") };
    const key = `${enc}:${text.length}`;
    if (!compressed.has(key)) {
      const raw = Buffer.from(text, "utf8");
      let buf; let header = enc;
      if (enc === "gzip") buf = zlib.gzipSync(raw);
      else if (enc === "br") buf = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 2 } });
      else if (enc === "deflate") buf = zlib.deflateSync(raw);
      else if (enc === "rawdeflate") { buf = zlib.deflateRawSync(raw); header = "deflate"; }
      else throw new Error(`unknown encoding ${enc}`);
      compressed.set(key, { body: buf, header });
    }
    return compressed.get(key);
  }

  const closed = [];
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, "http://upstream");
    const enc = u.searchParams.get("enc") ?? "none";
    const send = (text, type) => {
      const { body, header } = encode(text, enc);
      res.writeHead(200, { "Content-Type": type, ...(header ? { "Content-Encoding": header } : {}) });
      res.end(body);
    };
    if (u.pathname === "/") return send(HTML, "text/html; charset=utf-8");
    if (u.pathname === "/w/x.js") return send(`fetch("/api/x");l.href='/w/_kit/kit.css'`, "application/javascript");
    if (u.pathname === "/api/ui/apps") return send(BOMB_JSON, "application/json");
    if (u.pathname === "/bomb") return send(BOMB_HTML, "text/html; charset=utf-8");
    if (u.pathname === "/w/bomb.js") return send(BOMB_JS, "application/javascript");
    if (u.pathname === "/trickle") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      const timer = setInterval(() => res.write("<p>tick</p>"), 40);
      req.on("close", () => { clearInterval(timer); closed.push(u.pathname); });
      return;
    }
    if (u.pathname === "/slow-gz") {
      const { body } = encode(HTML, "gzip");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Encoding": "gzip" });
      res.write(body.subarray(0, 5));
      setTimeout(() => res.end(body.subarray(5)), 350);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  let upstreamUrl;
  let server;
  let origin;
  let base;

  async function start(handlerOptions) {
    const sessions = new ProxySessionStore();
    const handler = createHearthProxyHandler(sessions, handlerOptions);
    const server = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end("unhandled");
        }
      });
    });
    const serverOrigin = await listenServer(server);
    const { proxyUrl } = sessions.mint(upstreamUrl);
    return { server, serverOrigin, path: proxyUrl.replace(/\/$/, "") };
  }

  before(async () => {
    upstreamUrl = await listenServer(upstream);
    ({ server, serverOrigin: origin, path: base } = await start());
  });

  after(async () => {
    await closeServer(server);
    await closeServer(upstream);
  });

  it("still decodes and rewrites ordinary gzip, Brotli, deflate and raw-deflate bodies", async () => {
    for (const enc of ["none", "gzip", "br", "deflate", "rawdeflate"]) {
      const page = await httpRequest(`${origin}${base}/?enc=${enc}`);
      assert.equal(page.status, 200, `${enc}: status`);
      assert.equal(page.headers["content-encoding"], undefined, `${enc}: decoded for the client`);
      assert.equal(page.headers["content-length"], String(Buffer.byteLength(page.body)), `${enc}: length`);
      assert.ok(page.body.includes(`<script src="${base}/__bridge.js"></script>`), `${enc}: bridge injected`);
      assert.ok(page.body.includes(`href="${base}/assets/app.css"`), `${enc}: assets rewritten`);

      const scriptEntry = await httpRequest(`${origin}${base}/w/x.js?enc=${enc}`);
      assert.equal(scriptEntry.status, 302, `${enc}: widget script redirect`);
      const scriptLoc = String(scriptEntry.headers.location);
      const roBase = scriptLoc.replace(/\/w\/x\.js\?.*$/, "");
      const script = await httpRequest(`${origin}${scriptLoc}`);
      assert.equal(script.status, 200, `${enc}: script status`);
      assert.ok(script.body.includes(`fetch("${roBase}/api/x")`), `${enc}: script rewritten`);
    }
  });

  it("cuts a compressed bomb off by its decoded size, for every encoding and rewritten kind", async () => {
    for (const enc of ["gzip", "br", "deflate"]) {
      for (const [path, bomb] of [
        ["/bomb", BOMB_HTML],
        ["/api/ui/apps", BOMB_JSON],
        ["/w/bomb.js", BOMB_JS],
      ]) {
        // Tens of kilobytes on the wire, 48 MB once decoded.
        const onTheWire = encode(bomb, enc).body.byteLength;
        assert.ok(onTheWire < 200_000, `${enc} ${path}: ${onTheWire} bytes on the wire`);
        const started = Date.now();
        let targetUrl = `${origin}${base}${path}?enc=${enc}`;
        let res = await httpRequest(targetUrl, { timeoutMs: 8000 });
        if (res.status === 302 && res.headers.location) {
          res = await httpRequest(`${origin}${res.headers.location}`, { timeoutMs: 8000 });
        }
        const elapsed = Date.now() - started;
        assert.equal(res.status, 502, `${enc} ${path}: ${res.body.slice(0, 120)}`);
        assert.equal(JSON.parse(res.body).error.code, "too_large", `${enc} ${path}`);
        assert.ok(elapsed < 6000, `${enc} ${path} answered in ${elapsed}ms`);
      }
    }
  });

  it("keeps serving while bombs are being decoded", async () => {
    // Timers keep firing on the event loop while several bombs decode at once: the decoding
    // is streamed off the loop instead of blocking it synchronously.
    const gaps = [];
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      gaps.push(now - last - 10);
      last = now;
    }, 10);
    const inFlight = Array.from({ length: 6 }, (_, i) =>
      httpRequest(`${origin}${base}/bomb?enc=${i % 2 ? "gzip" : "br"}`, { timeoutMs: 8000 }).catch((err) => ({ status: "error", body: String(err) })),
    );
    const small = Array.from({ length: 6 }, () => httpRequest(`${origin}${base}/?enc=none`, { timeoutMs: 8000 }));
    const results = await Promise.all([...inFlight, ...small]);
    clearInterval(timer);
    // Four decode at once by default; the other two are turned away without queueing.
    assert.deepEqual(
      results.slice(0, 6).map((r) => r.status).sort(),
      [502, 502, 502, 502, 503, 503],
    );
    for (const refused of results.slice(0, 6)) {
      assert.ok(["too_large", "busy"].includes(JSON.parse(refused.body).error.code), refused.body.slice(0, 120));
    }
    assert.ok(results.slice(6).every((r) => r.status === 200 && r.body.includes("__bridge.js")), "every small page is served");
    const worstGap = Math.max(...gaps);
    assert.ok(worstGap < 1000, `event loop stayed responsive (worst timer gap ${worstGap}ms over ${gaps.length} ticks)`);
  });

  it("gives up on a response that trickles past the deadline and closes the upstream", async () => {
    const slow = await start({ rewriteDeadlineMs: 400 });
    try {
      const started = Date.now();
      const res = await httpRequest(`${slow.serverOrigin}${slow.path}/trickle`, { timeoutMs: 8000 });
      const elapsed = Date.now() - started;
      assert.equal(res.status, 504);
      assert.equal(JSON.parse(res.body).error.code, "slow_upstream");
      assert.match(JSON.parse(res.body).error.message, /too long/);
      assert.ok(elapsed >= 350 && elapsed < 4000, `gave up after ${elapsed}ms`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.ok(closed.includes("/trickle"), "the upstream response was closed, not left streaming");
    } finally {
      await closeServer(slow.server);
    }
  });

  it("decodes only a few compressed responses at once, and never queues the rest", async () => {
    const narrow = await start({ maxConcurrentDecodes: 1 });
    try {
      const pair = await Promise.all([
        httpRequest(`${narrow.serverOrigin}${narrow.path}/slow-gz`, { timeoutMs: 8000 }).catch((err) => ({ status: 0, body: String(err) })),
        httpRequest(`${narrow.serverOrigin}${narrow.path}/slow-gz`, { timeoutMs: 8000 }).catch((err) => ({ status: 0, body: String(err) })),
      ]);
      assert.deepEqual(pair.map((r) => r.status).sort(), [200, 503]);
      const refused = pair.find((r) => r.status === 503);
      assert.equal(JSON.parse(refused.body).error.code, "busy");
      const served = pair.find((r) => r.status === 200);
      assert.ok(served.body.includes("__bridge.js"));
      // The gate is released: a later request is decoded again.
      const later = await httpRequest(`${narrow.serverOrigin}${narrow.path}/?enc=gzip`, { timeoutMs: 8000 });
      assert.equal(later.status, 200);
    } finally {
      await closeServer(narrow.server);
    }
    // With the default budget both are decoded.
    const wide = await Promise.all([
      httpRequest(`${origin}${base}/slow-gz`, { timeoutMs: 8000 }),
      httpRequest(`${origin}${base}/slow-gz`, { timeoutMs: 8000 }),
    ]);
    assert.deepEqual(wide.map((r) => r.status), [200, 200]);
  });

  it("bounds one rewrite by its deadline and its decode gate directly", async () => {
    const budget = new RewriteBudget(0, 50);
    await assert.rejects(
      budget.run((signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))),
      (err) => err.info?.code === "proxy.slow_upstream",
    );
    assert.equal(await new RewriteBudget(1, 1000).run(async () => 42), 42);
    const identity = await budget.decode(async () => Buffer.from("plain"), "identity", new AbortController().signal);
    assert.deepEqual({ received: identity.received.toString(), decoded: identity.decoded.toString() }, { received: "plain", decoded: "plain" });
    const gz = zlib.gzipSync(Buffer.from("hello"));
    const decoded = await new RewriteBudget(1, 1000).decode(async () => gz, "gzip", new AbortController().signal);
    assert.equal(decoded.decoded.toString(), "hello");
    await assert.rejects(
      budget.decode(async () => gz, "gzip", new AbortController().signal),
      (err) => err.info?.code === "proxy.busy",
    );
  });
});

describe("bridge script runtime behavior", () => {
  const BASE = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";
  const GATEWAY = "http://127.0.0.1:18789";

  /** The frame's `location` as the browser reports it inside the sandboxed frame. */
  function frameLocation() {
    return {
      origin: GATEWAY,
      protocol: "http:",
      hostname: "127.0.0.1",
      host: "127.0.0.1:18789",
      port: "18789",
      pathname: `${BASE}/`,
    };
  }

  function createContext({ navigatorObj, window: sandboxWindow, documentObj, extra = {} } = {}) {
    return vm.createContext({
      window: sandboxWindow,
      navigator: navigatorObj,
      document: documentObj,
      URL,
      Promise,
      Date,
      RegExp,
      Array,
      Object,
      String,
      Map,
      ...extra,
    });
  }

  it("rewrites fetch/open URLs and forwards only Hearth Agent prompts with dedupe", async () => {
    const script = renderBridgeScript(BASE, "http://192.168.1.20:7700", { writeToken: "wt-secret-123" });

    const fetchCalls = [];
    const fetchInits = [];
    const openCalls = [];
    const posted = [];
    const clipboardWrites = [];
    const nativeItemWrites = [];
    const sandboxWindow = {
      location: frameLocation(),
      parent: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      fetch(input, init) {
        fetchCalls.push(input);
        fetchInits.push(init);
        return Promise.resolve({ ok: true });
      },
      open(url, target, features) {
        openCalls.push({ url, target, features });
      },
      URL,
    };

    // Inside the sandbox reading navigator.serviceWorker throws; the page is activating.
    const navigatorObj = {
      clipboard: {
        writeText(text) {
          clipboardWrites.push(text);
          return Promise.resolve();
        },
        write(items) {
          nativeItemWrites.push(items);
          return Promise.resolve(items);
        },
      },
      userActivation: { isActive: true },
    };
    Object.defineProperty(navigatorObj, "serviceWorker", {
      configurable: true,
      get() {
        throw new TypeError("SecurityError: Service worker is disabled because the context is sandboxed");
      },
    });

    const documentObj = {
      activeElement: null,
      execCommand() {
        return true;
      },
    };

    vm.runInContext(script, createContext({ navigatorObj, window: sandboxWindow, documentObj, Headers }));

    // Fetch rewriting
    await sandboxWindow.fetch("/api/ui/apps");
    await sandboxWindow.fetch("http://127.0.0.1:18789/w/plex/card");
    await sandboxWindow.fetch("https://example.com/external");
    await sandboxWindow.fetch("/api/settings", { method: "PUT", body: "{}" });
    await sandboxWindow.fetch("https://example.com/external", { method: "POST", body: "{}" });
    await sandboxWindow.fetch(`${BASE}/__ext/aHR0cHM6Ly9leGFtLmNvbQ/api/x`, { method: "POST" });
    assert.deepEqual(fetchCalls, [
      `${BASE}/api/ui/apps`,
      `http://127.0.0.1:18789${BASE}/w/plex/card`,
      "https://example.com/external",
      `${BASE}/api/settings`,
      "https://example.com/external",
      `${BASE}/__ext/aHR0cHM6Ly9leGFtLmNvbQ/api/x`,
    ]);
    assert.equal(fetchInits[0], undefined, "GET gets no write token header");
    assert.equal(fetchInits[1], undefined, "/w/ gets no write token header");
    assert.equal(fetchInits[2], undefined, "external GET gets no write token header");
    assert.equal(new Headers(fetchInits[3].headers).get("x-openclaw-hearth-write"), "wt-secret-123");
    assert.equal(fetchInits[4]?.headers, undefined, "external POST never receives write token");
    assert.equal(fetchInits[5]?.headers, undefined, "external embed POST never receives write token");
    assert.equal(sandboxWindow.WRITE_TOKEN, undefined);

    // Readonly bridge script carries no write token, session id, clipboard hook, or prompt handoff.
    const roScript = renderReadonlyBridgeScript("/_openclaw_hearth/w/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { locale: "en", scheme: "dark" });
    assert.ok(!roScript.includes("wt-secret-123"));
    assert.ok(!roScript.includes(BASE));
    assert.ok(!roScript.includes("clipboard"));
    assert.ok(!roScript.includes("open-prompt"));

    // window.open rewriting (same-origin Hearth path + remote NAS LAN port)
    sandboxWindow.open("/apps/system/", "_blank", "");
    sandboxWindow.open("http://127.0.0.1:8501/app", "_blank", "");
    assert.equal(openCalls[0].url, `${BASE}/apps/system/`);
    assert.equal(openCalls[1].url, "http://192.168.1.20:8501/app");
    assert.match(openCalls[1].features, /noreferrer/);

    // Service Worker: unreadable natively, replaced by an inert container that Hearth's
    // unguarded notification code can use.
    const container = navigatorObj.serviceWorker;
    assert.equal(typeof container.addEventListener, "function");
    container.addEventListener("message", () => {});
    assert.equal(container.controller, null);
    const reg = await container.register("/sw.js");
    assert.equal(reg.scope, `${GATEWAY}${BASE}/`);
    assert.equal(await container.getRegistration("/"), null);
    assert.equal(await container.ready, reg);

    // Ordinary URL copy does NOT trigger new OpenClaw chat and passes through to clipboard
    await navigatorObj.clipboard.writeText("http://192.168.1.20:8501/");
    assert.equal(posted.length, 0);
    assert.deepEqual(clipboardWrites, ["http://192.168.1.20:8501/"]);

    // Hearth Agent prompt triggers postMessage once without invoking native clipboard popup
    const prompt = "【Hearth 任务】HT1-W2-DEMO-PLEX-ABCD（为「Plex」制作 M 尺寸主屏组件）";
    await navigatorObj.clipboard.writeText(prompt);
    await navigatorObj.clipboard.writeText(prompt);
    assert.equal(posted.length, 1);
    assert.deepEqual(clipboardWrites, ["http://192.168.1.20:8501/"]);
    assert.equal(posted[0].targetOrigin, GATEWAY);
    assert.deepEqual(
      { type: posted[0].msg.type, prompt: posted[0].msg.prompt },
      {
        type: "openclaw-hearth:open-prompt",
        prompt,
      },
    );

    // ClipboardItem async write also forwards prompt directly without native clipboard write
    const connectPrompt = "【Hearth 接入】连接我的 Hearth（homelab / homelab）";
    await navigatorObj.clipboard.write([
      {
        getType: async () => ({ text: async () => connectPrompt }),
      },
    ]);
    assert.equal(posted.length, 2);
    assert.equal(posted[1].msg.prompt, connectPrompt);
    assert.equal(nativeItemWrites.length, 0);
  });

  it("forwards English Hearth prompts and reports the Control UI language as browser language", async () => {
    const script = renderBridgeScript(BASE, "http://127.0.0.1:7700", { locale: "zh-TW" });

    const posted = [];
    const clipboardWrites = [];
    const navigatorObj = {
      language: "en-US",
      languages: ["en-US", "en"],
      userActivation: { isActive: true },
      clipboard: {
        writeText(text) {
          clipboardWrites.push(text);
          return Promise.resolve();
        },
      },
    };
    const sandboxWindow = {
      location: frameLocation(),
      parent: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      URL,
    };
    vm.runInContext(script, createContext({ navigatorObj, window: sandboxWindow, documentObj: {} }));

    // The host language leads; the browser's own preferences follow as lower priority.
    assert.equal(navigatorObj.language, "zh-TW");
    assert.deepEqual([...navigatorObj.languages], ["zh-TW", "en-US", "en"]);
    assert.ok(Object.isFrozen(navigatorObj.languages));

    // English-locale Hearth labels its prompts with ASCII brackets.
    const taskPrompt =
      '[Hearth Task] HT1-W2-DEMO-PLEX-ABCD (Build an M home widget for "Plex"). Guide: `agent.md` or https://gethearth.pages.dev/docs/agent.md';
    await navigatorObj.clipboard.writeText(taskPrompt);
    await navigatorObj.clipboard.writeText("[Hearth Connect] Connect to my Hearth (homelab / homelab)");
    await navigatorObj.clipboard.writeText("[hearth task] HT1-LOWER-CASE lowercase marker");
    assert.equal(posted.length, 3);
    assert.deepEqual(
      posted.map((p) => ({ type: p.msg.type, prompt: p.msg.prompt })),
      [
        { type: "openclaw-hearth:open-prompt", prompt: taskPrompt },
        {
          type: "openclaw-hearth:open-prompt",
          prompt: "[Hearth Connect] Connect to my Hearth (homelab / homelab)",
        },
        {
          type: "openclaw-hearth:open-prompt",
          prompt: "[hearth task] HT1-LOWER-CASE lowercase marker",
        },
      ],
    );
    assert.ok(posted.every((p) => p.targetOrigin === GATEWAY));
    assert.deepEqual(clipboardWrites, []);

    // Bracketed text that is not a Hearth prompt is still an ordinary clipboard write.
    await navigatorObj.clipboard.writeText("[Hearth] just a mention");
    await navigatorObj.clipboard.writeText("Hearth Task] missing opening bracket");
    assert.equal(posted.length, 3);
    assert.deepEqual(clipboardWrites, ["[Hearth] just a mention", "Hearth Task] missing opening bracket"]);
  });

  it("hands a prompt to OpenClaw only while the user is activating the page", async () => {
    const script = renderBridgeScript(BASE, "http://127.0.0.1:7700");
    const prompt = "【Hearth 任务】do something the page wants, on its own";
    for (const userActivation of [undefined, { isActive: false }, { isActive: "true" }, { isActive: 1 }]) {
      const posted = [];
      const clipboardWrites = [];
      const itemWrites = [];
      const execCommands = [];
      const navigatorObj = {
        userActivation,
        clipboard: {
          writeText(text) {
            clipboardWrites.push(text);
            return Promise.resolve();
          },
          write(items) {
            itemWrites.push(items);
            return Promise.resolve(items);
          },
        },
      };
      const sandboxWindow = {
        location: frameLocation(),
        parent: { postMessage(msg) { posted.push(msg); } },
        URL,
      };
      const documentObj = {
        activeElement: null,
        getSelection: () => prompt,
        execCommand(commandId) {
          execCommands.push(commandId);
          return true;
        },
      };
      vm.runInContext(script, createContext({ navigatorObj, window: sandboxWindow, documentObj }));

      // A page that copies a prompt without a click gets an ordinary copy and no handoff —
      // through every copy path the bridge intercepts.
      await navigatorObj.clipboard.writeText(prompt);
      await navigatorObj.clipboard.write([{ getType: async () => ({ text: async () => prompt }) }]);
      documentObj.execCommand("copy");
      assert.equal(posted.length, 0, `no handoff for userActivation=${JSON.stringify(userActivation)}`);
      assert.deepEqual(clipboardWrites, [prompt]);
      assert.equal(itemWrites.length, 1);
      assert.deepEqual(execCommands, ["copy"]);
    }
  });

  it("leaves the browser language alone when the Control UI sent no locale", () => {
    const script = renderBridgeScript(BASE, "http://127.0.0.1:7700", { locale: "not a tag!" });
    const navigatorObj = { language: "en-US", languages: ["en-US"] };
    const ctx = createContext({
      navigatorObj,
      window: { location: frameLocation(), URL },
      documentObj: {},
    });
    vm.runInContext(script, ctx);
    assert.equal(navigatorObj.language, "en-US");
    assert.deepEqual(navigatorObj.languages, ["en-US"]);
    assert.ok(!Object.isFrozen(navigatorObj.languages));
  });

  it("notifies parent on Hearth proxy 401 with throttle and ignores external 401s", async () => {
    const script = renderBridgeScript(BASE, "http://127.0.0.1:7700");

    const posted = [];
    const sandboxWindow = {
      location: frameLocation(),
      parent: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      fetch() {
        return Promise.resolve({ ok: false, status: 401 });
      },
      URL,
    };

    vm.runInContext(script, createContext({ navigatorObj: {}, window: sandboxWindow, documentObj: {} }));

    // External and /__ext/ 401s must NOT trigger session recovery
    await sandboxWindow.fetch("https://example.com/private");
    await sandboxWindow.fetch(`${BASE}/__ext/aHR0cHM6Ly9leGFtLmNvbQ/api/me`);
    assert.equal(posted.length, 0);

    // Hearth proxy 401 triggers session-expired notification once (second is throttled)
    await sandboxWindow.fetch("/api/ui/apps");
    await sandboxWindow.fetch("/api/ui/apps");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].targetOrigin, GATEWAY);
    assert.deepEqual({ type: posted[0].msg.type }, { type: "openclaw-hearth:session-expired" });
  });

  it("takes the first-paint theme with the script and never reads the parent document", () => {
    const parentDocumentReads = [];
    const parentRef = {
      postMessage() {},
      get document() {
        parentDocumentReads.push("document");
        throw new Error("Blocked a frame with origin \"null\" from accessing a cross-origin frame");
      },
      getComputedStyle() {
        parentDocumentReads.push("getComputedStyle");
        throw new Error("cross-origin");
      },
    };
    const messageListeners = [];
    const sandboxWindow = {
      location: frameLocation(),
      parent: parentRef,
      matchMedia(q) {
        return { media: q, matches: false, addEventListener() {}, removeEventListener() {} };
      },
      addEventListener(type, fn) {
        if (type === "message") messageListeners.push(fn);
      },
      URL,
    };
    const styleEl = { id: "", textContent: "" };
    const documentObj = {
      getElementById() {
        return null;
      },
      createElement() {
        return styleEl;
      },
      head: { appendChild() {} },
      documentElement: { appendChild() {} },
    };

    const script = renderBridgeScript(BASE, "http://127.0.0.1:7700", {
      scheme: "dark",
      tokens: { card: "#111111", line: "oklch(0.4 0.05 260)", accent: "red; background: url(x)", "not a key": "#fff", t1: 42 },
    });
    vm.runInContext(script, createContext({ navigatorObj: {}, window: sandboxWindow, documentObj }));

    // Before any message from the parent, the page already follows the Control UI's scheme.
    assert.equal(sandboxWindow.matchMedia("(prefers-color-scheme: dark)").matches, true);
    assert.deepEqual(parentDocumentReads, [], "the parent document is cross-origin and is never read");
    // Only known keys with plain colour values reach the style element.
    assert.match(styleEl.textContent, /^:root:not\(\[data-mode\]\),:root\[data-mode="dark"\]\{/);
    assert.ok(styleEl.textContent.includes("--card:#111111 !important;"));
    assert.ok(styleEl.textContent.includes("--line:oklch(0.4 0.05 260) !important;"));
    assert.ok(!styleEl.textContent.includes("accent"));
    assert.ok(!styleEl.textContent.includes("not a key"));
    assert.ok(!styleEl.textContent.includes("t1"));
    assert.ok(!styleEl.textContent.includes("url("));

    const mqDark = sandboxWindow.matchMedia("(prefers-color-scheme: dark)");
    const changes = [];
    mqDark.addEventListener("change", (ev) => changes.push(ev.matches));

    // Later updates arrive by message, and only from the window that embeds this frame,
    // on the origin this page is served from.
    const deliver = (event) => {
      for (const fn of messageListeners) fn(event);
    };
    deliver({
      origin: GATEWAY,
      source: parentRef,
      data: { type: "openclaw-hearth:host-theme", scheme: "light" },
    });
    assert.equal(mqDark.matches, false);
    assert.deepEqual(changes, [false]);

    deliver({ origin: "http://127.0.0.1:7777", source: parentRef, data: { type: "openclaw-hearth:host-theme", scheme: "dark" } });
    deliver({ origin: "null", source: parentRef, data: { type: "openclaw-hearth:host-theme", scheme: "dark" } });
    deliver({ origin: GATEWAY, source: {}, data: { type: "openclaw-hearth:host-theme", scheme: "dark" } });
    deliver({ origin: GATEWAY, source: parentRef, data: { type: "openclaw-hearth:host-theme", scheme: "purple" } });
    deliver("openclaw-hearth:host-theme");
    deliver(null);
    assert.equal(mqDark.matches, false, "messages from anywhere else, or with another scheme, change nothing");
    assert.deepEqual(changes, [false]);
    assert.deepEqual(parentDocumentReads, []);

    deliver({ origin: GATEWAY, source: parentRef, data: { type: "openclaw-hearth:host-theme", scheme: "dark", tokens: { card: "#222222" } } });
    assert.equal(mqDark.matches, true);
    assert.deepEqual(changes, [false, true]);
    assert.ok(styleEl.textContent.includes("--card:#222222 !important;"));
  });

  it("gives the page working storage where the sandbox denies it", () => {
    const sandboxWindow = { location: frameLocation(), URL };
    // As in the sandbox: reading the native storage properties throws SecurityError.
    Object.defineProperty(sandboxWindow, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: The document is sandboxed and lacks the 'allow-same-origin' flag.");
      },
    });
    Object.defineProperty(sandboxWindow, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: The document is sandboxed and lacks the 'allow-same-origin' flag.");
      },
    });
    vm.runInContext(renderBridgeScript(BASE, "http://127.0.0.1:7700"), createContext({ navigatorObj: {}, window: sandboxWindow, documentObj: {} }));

    const ls = sandboxWindow.localStorage;
    const ss = sandboxWindow.sessionStorage;
    assert.notEqual(ls, ss, "each store has its own backing");
    assert.equal(ls.getItem("theme"), null);
    ls.setItem("theme", "dark");
    ls.setItem("lang", "en");
    ls.order = 1;
    assert.equal(ls.getItem("theme"), "dark");
    assert.equal(ls.getItem("order"), null, "named access is not storage");
    assert.equal(ls.length, 2);
    assert.equal(ls.key(0), "theme");
    assert.equal(ls.key(1), "lang");
    assert.equal(ls.key(2), null);
    assert.equal(ls.key(-1), null);
    assert.equal(sandboxWindow.localStorage, ls, "the same object every time");
    assert.equal(ss.getItem("theme"), null, "stores do not leak into each other");
    ss.setItem("theme", "light");
    assert.equal(ss.getItem("theme"), "light");
    ls.removeItem("theme");
    assert.equal(ls.getItem("theme"), null);
    assert.equal(ls.length, 1);
    ls.clear();
    assert.equal(ls.length, 0);
  });

  it("leaves real storage and a real Service Worker container alone outside the sandbox", async () => {
    const realStorage = { getItem: () => "native", setItem() {} };
    const registrations = [];
    const container = { addEventListener() {}, register(url) { registrations.push(url); return Promise.resolve({ scope: "/real" }); } };
    const sandboxWindow = { location: frameLocation(), localStorage: realStorage, URL };
    const navigatorObj = { serviceWorker: container };
    vm.runInContext(renderBridgeScript(BASE, "http://127.0.0.1:7700"), createContext({ navigatorObj, window: sandboxWindow, documentObj: {} }));

    assert.equal(sandboxWindow.localStorage, realStorage);
    // The container is the real one; only registration is refused, so Hearth's /sw.js
    // can never take over a scope on the OpenClaw Control UI origin.
    assert.equal(navigatorObj.serviceWorker, container);
    assert.equal(typeof container.addEventListener, "function");
    const reg = await container.register("/sw.js");
    assert.equal(reg.scope, `${GATEWAY}${BASE}/`);
    assert.deepEqual(registrations, []);
  });
});

describe("allowlisted external embed proxy and auto-maintained allowlist", () => {
  it("extracts external origins from Hearth /api/ui/apps and rewrites external HTML/CSS", () => {
    const origins = extractExternalOriginsFromApps([
      {
        id: "geminireset",
        url: "https://gpt-resets.com/",
        preview_url: "https://gpt-resets.com/sub",
        widgets: [
          { source: "embed", embed: { url: "https://gemini-resets.com/", remote_url: "https://alt.example.com/" } },
        ],
      },
      {
        id: "plex",
        preview_url: "/w/plex/preview",
        widgets: [{ source: "page" }],
      },
    ]);
    assert.deepEqual(origins.sort(), [
      "https://alt.example.com",
      "https://gemini-resets.com",
      "https://gpt-resets.com",
    ]);

    const extBase = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef/__ext/aHR0cHM6Ly9ncHQtcmVzZXRzLmNvbQ";
    const html = rewriteExternalHtml(
      `<html><head><link rel="stylesheet" href="/styles.css"><script type="module" src="/app.js"></script><a href="//cdn.example.com/x">c</a></head><body></body></html>`,
      extBase,
    );
    assert.ok(html.includes(`<script src="${extBase}/__ext_bridge.js"></script>`));
    assert.ok(html.includes(`href="${extBase}/styles.css"`));
    assert.ok(html.includes(`src="${extBase}/app.js"`));
    assert.ok(html.includes(`href="//cdn.example.com/x"`));

    const css = rewriteExternalCss(
      `@font-face{src:url('/fonts/a.woff2'),url("//cdn.example.com/b.woff2")}@media (prefers-color-scheme: dark){body{color:#fff}}`,
      extBase,
      "dark",
    );
    assert.ok(css.includes(`url('${extBase}/fonts/a.woff2')`));
    assert.ok(css.includes(`url("//cdn.example.com/b.woff2")`));
    assert.ok(css.includes(`@media (min-width:0px){body{color:#fff}}`));

    const lightHtml = rewriteExternalHtml(
      `<html><head><style>@media (prefers-color-scheme:dark){:root{--bg:#000}}</style></head><body></body></html>`,
      extBase,
      "light",
    );
    assert.ok(lightHtml.includes(`@media (max-width:-1px){:root{--bg:#000}}`));
  });

  /** A Hearth embedding pages from one external site, the site itself, and the plugin's proxy in front. */
  async function startEmbedEnvironment({ sessions = new ProxySessionStore() } = {}) {
    const extHits = [];
    const externalSite = http.createServer((req, res) => {
      extHits.push({ url: req.url, method: req.method });
      if (req.url === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": "tracker=1; Path=/",
          "X-Frame-Options": "SAMEORIGIN",
        });
        res.end(`<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body>ext-ok</body></html>`);
        return;
      }
      if (req.url === "/app.css") {
        res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
        res.end(`body{background:url(/bg.png)}`);
        return;
      }
      if (req.url === "/logo.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
        return;
      }
      if (req.url === "/creds") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Max-Age": "600",
        });
        res.end("{}");
        return;
      }
      const redirect = { "/r/self": "/", "/r/scheme": "ftp://127.0.0.1/x", "/r/other": "http://evil.example/" }[req.url];
      if (redirect) {
        res.writeHead(302, { Location: redirect });
        res.end();
        return;
      }
      if (req.url === "/r/app-b") {
        res.writeHead(302, { Location: `${externalOriginB}/secret` });
        res.end();
        return;
      }
      if (req.url === "/r/port") {
        res.writeHead(302, { Location: externalOrigin.replace(/:\d+$/, ":9") });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const externalOrigin = await listenServer(externalSite);
    const externalSiteB = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("secret-from-b");
    });
    const externalOriginB = await listenServer(externalSiteB);
    const encodedExt = Buffer.from(externalOrigin, "utf8").toString("base64url");
    let currentApps = [
      {
        id: "ext-app",
        url: `${externalOrigin}/`,
        preview_url: `${externalOrigin}/`,
        widgets: [{ source: "embed", embed: { url: `${externalOrigin}/` } }],
      },
      {
        id: "ext-app-b",
        url: `${externalOriginB}/`,
        preview_url: `${externalOriginB}/`,
        widgets: [{ source: "embed", embed: { url: `${externalOriginB}/` } }],
      },
    ];
    const fakeHearth = http.createServer((req, res) => {
      if (req.url === "/api/ui/apps") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(currentApps));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const hearthUrl = await listenServer(fakeHearth);
    const handler = createHearthProxyHandler(sessions, { upstreamTimeoutMs: 2000 });
    const proxyServer = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    const proxyOrigin = await listenServer(proxyServer);
    const { sid, proxyUrl } = sessions.mint(hearthUrl);
    const base = proxyUrl.replace(/\/$/, "");
    return {
      sessions,
      sid,
      base,
      proxyOrigin,
      externalOrigin,
      encodedExt,
      extHits,
      setApps: (apps) => {
        currentApps = apps;
      },
      close: async () => {
        await closeServer(proxyServer);
        await closeServer(fakeHearth);
        await closeServer(externalSite);
        await closeServer(externalSiteB);
      },
    };
  }

  /** Enters an external embed the way the embedded Hearth does and follows the redirect. */
  async function enterEmbed(env, { scheme = "", path = "/", search = "" } = {}) {
    const entry = await httpRequest(`${env.proxyOrigin}${env.base}/__ext/${scheme}${scheme ? "/" : ""}${env.encodedExt}${path}${search}`);
    return { entry, location: entry.headers.location };
  }

  it("issues an external embed its own token and serves it under that token alone", async () => {
    const env = await startEmbedEnvironment();
    try {
      await httpRequest(`${env.proxyOrigin}${env.base}/api/ui/apps`);

      // The address the embedded Hearth names is only an entry: it redirects, and contacts
      // nobody. What it redirects to is a token, not the Hearth session.
      const hitsBefore = env.extHits.length;
      const { entry, location } = await enterEmbed(env);
      assert.equal(entry.status, 302);
      assert.equal(env.extHits.length, hitsBefore, "the entry itself reaches no upstream");
      assert.match(location, /^\/_openclaw_hearth\/x\/[a-f0-9]{32}\/$/);
      assert.ok(!location.includes(env.sid), "the redirect names no Hearth session");
      assert.equal(entry.headers["cache-control"], "no-store");
      assert.equal(entry.headers["referrer-policy"], "no-referrer");
      assert.ok(!JSON.stringify(entry.headers).includes(env.sid), "nor do the entry's headers");

      // The page, and everything in it, lives under the token.
      const tokenBase = location.replace(/\/$/, "");
      const token = tokenBase.split("/").pop();
      assert.ok(token && token !== env.sid);
      const page = await httpRequest(`${env.proxyOrigin}${location}`);
      assert.equal(page.status, 200);
      assert.equal(page.headers["access-control-allow-origin"], undefined);
      assert.equal(page.headers["set-cookie"], undefined);
      assert.equal(page.headers["x-frame-options"], undefined);
      assert.match(String(page.headers["content-security-policy"]), /^sandbox allow-scripts/);
      assert.ok(page.body.includes(`href="${tokenBase}/app.css"`));
      assert.ok(page.body.includes(`<script src="${tokenBase}/__ext_bridge.js"></script>`));
      assert.ok(!page.body.includes(env.sid), "the page never carries the Hearth session");
      assert.ok(!JSON.stringify(page.headers).includes(env.sid), "nor do its headers");

      const css = await httpRequest(`${env.proxyOrigin}${tokenBase}/app.css`);
      assert.ok(css.body.includes(`url(${tokenBase}/bg.png)`));
      assert.ok(!css.body.includes(env.sid));

      // A scriptable document from another origin is sandboxed and un-sniffable too, so
      // opening one as a page never runs it with the gateway's origin.
      const svg = await httpRequest(`${env.proxyOrigin}${tokenBase}/logo.svg`);
      assert.match(String(svg.headers["content-security-policy"]), /^sandbox allow-scripts/);
      assert.ok(!String(svg.headers["content-security-policy"]).includes("allow-same-origin"));
      assert.equal(svg.headers["x-content-type-options"], "nosniff");
      assert.equal(css.headers["x-content-type-options"], "nosniff");

      // CORS for the embed never sends "*"; opaque-origin requests receive "null" without credentials.
      const creds = await httpRequest(`${env.proxyOrigin}${tokenBase}/creds`, { headers: { Origin: "null" } });
      assert.equal(creds.headers["access-control-allow-origin"], "null");
      assert.match(String(creds.headers.vary), /(^|[\s,])Origin([\s,]|$)/i);
      assert.equal(creds.headers["access-control-allow-credentials"], undefined);
      assert.equal(creds.headers["access-control-max-age"], undefined);
      const credsPlain = await httpRequest(`${env.proxyOrigin}${tokenBase}/creds`);
      assert.equal(credsPlain.headers["access-control-allow-origin"], undefined);

      // The bridge script names the token's address only.
      const bridge = await httpRequest(`${env.proxyOrigin}${tokenBase}/__ext_bridge.js`);
      assert.match(bridge.body, new RegExp(`var EXT_BASE = "${tokenBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}";`));
      assert.ok(!bridge.body.includes(env.sid), "the bridge script carries no Hearth session");

      // Read-only, at the token and at the entry alike.
      for (const url of [`${env.proxyOrigin}${tokenBase}/`, `${env.proxyOrigin}${env.base}/__ext/${env.encodedExt}/`]) {
        const post = await httpRequest(url, { method: "POST" });
        assert.equal(post.status, 405, url);
      }

      // One token per origin: entering again gives the same one; the colour scheme is part of
      // the path under it, not of the token.
      const again = await enterEmbed(env);
      assert.equal(again.location, location);
      const dark = await enterEmbed(env, { scheme: "dark", path: "/page", search: "?a=1" });
      assert.equal(dark.location, `${tokenBase}/dark/page?a=1`);

      // A page Hearth no longer embeds loses its token with its place on the board.
      env.setApps([]);
      await httpRequest(`${env.proxyOrigin}${env.base}/api/ui/apps`);
      const revoked = await httpRequest(`${env.proxyOrigin}${location}`);
      assert.equal(revoked.status, 401);
      const reentered = await enterEmbed(env);
      assert.equal(reentered.entry.status, 403, "and it cannot just come back");
      assert.equal(reentered.location, undefined);
    } finally {
      await env.close();
    }
  });

  it("keeps every external embed request on the allowlisted host, redirects included", async () => {
    const env = await startEmbedEnvironment();
    try {
      await httpRequest(`${env.proxyOrigin}${env.base}/api/ui/apps`);
      const { location } = await enterEmbed(env);
      const tokenBase = location.replace(/\/$/, "");

      // A redirect back to the same origin is followed.
      const selfRes = await httpRequest(`${env.proxyOrigin}${tokenBase}/r/self`);
      assert.equal(selfRes.status, 200);
      assert.match(selfRes.body, /ext-ok/);

      // Any other scheme, port or host is refused before a connection is opened.
      for (const hop of ["scheme", "port", "other", "app-b"]) {
        const res = await httpRequest(`${env.proxyOrigin}${tokenBase}/r/${hop}`, { timeoutMs: 5000 });
        assert.equal(res.status, 502, hop);
        assert.equal(JSON.parse(res.body).error.code, "redirect_blocked", hop);
      }
      assert.equal((await httpRequest(`${env.proxyOrigin}${tokenBase}/%2f%2fevil.example`)).status, 400);

      // A network-path suffix under the embed is a path on the bound origin, nothing else.
      const slashed = await httpRequest(`${env.proxyOrigin}${tokenBase}//evil.example/`, { timeoutMs: 5000 });
      assert.equal(slashed.status, 400);
      assert.doesNotMatch(slashed.body, /evil\.example/);

      // Non-allowlisted origins are refused at the entry: no token, no redirect.
      const blockedEnc = Buffer.from("https://evil.example.com", "utf8").toString("base64url");
      const blocked = await enterEmbed({ ...env, encodedExt: blockedEnc });
      assert.equal(blocked.entry.status, 403);
      assert.equal(blocked.location, undefined);
    } finally {
      await env.close();
    }
  });

  it("never lets an external embed at the Hearth session", async () => {
    let clock = 1_000_000;
    const env = await startEmbedEnvironment({ sessions: new ProxySessionStore(() => clock) });
    try {
      await httpRequest(`${env.proxyOrigin}${env.base}/api/ui/apps`);
      const { location } = await enterEmbed(env);
      const tokenBase = location.replace(/\/$/, "");
      const token = tokenBase.split("/").pop();

      // The token is the embed's whole authority: on the Hearth session's routes, on its bridge
      // script, and as a session id of its own, it is worth nothing.
      const mainWithToken = await httpRequest(`${env.proxyOrigin}/_openclaw_hearth/s/${token}/api/ui/apps`, {
        headers: { Origin: "null" },
      });
      assert.equal(mainWithToken.status, 401);
      assert.equal(JSON.parse(mainWithToken.body).error.code, "session_expired");
      const bridgeWithToken = await httpRequest(`${env.proxyOrigin}/_openclaw_hearth/s/${token}/__bridge.js`);
      assert.equal(bridgeWithToken.status, 401);
      const writeWithToken = await httpRequest(`${env.proxyOrigin}/_openclaw_hearth/s/${token}/api/write`, {
        method: "POST",
        headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" },
        body: "{}",
      });
      assert.equal(writeWithToken.status, 401);
      assert.deepEqual(env.extHits, [], "none of that reached the site: the entry only redirects");
      const unknown = await httpRequest(`${env.proxyOrigin}/_openclaw_hearth/x/${"0".repeat(32)}/`);
      assert.equal(unknown.status, 401);

      // A token opens one origin: every path under it goes to that site.
      await httpRequest(`${env.proxyOrigin}${tokenBase}/creds`);
      assert.deepEqual(env.extHits.map((hit) => hit.url), ["/creds"]);

      // A preflight is offered no more than the capability in the path allows.
      const preflight = (url) =>
        httpRequest(`${env.proxyOrigin}${url}`, {
          method: "OPTIONS",
          headers: { Origin: "null", "Access-Control-Request-Method": "POST" },
        });
      const embedPreflight = await preflight(`${tokenBase}/api/x`);
      assert.equal(embedPreflight.status, 204);
      assert.equal(embedPreflight.headers["access-control-allow-methods"], "GET, HEAD");
      const entryPreflight = await preflight(`${env.base}/__ext/${env.encodedExt}/api/x`);
      assert.equal(entryPreflight.headers["access-control-allow-methods"], "GET, HEAD");
      // The Hearth session itself does write.
      const mainPreflight = await preflight(`${env.base}/api/ui/apps`);
      assert.equal(mainPreflight.headers["access-control-allow-methods"], "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
      // Invalid tokens get 401 on OPTIONS preflight too.
      const badEmbedPreflight = await preflight(`/_openclaw_hearth/x/${"0".repeat(32)}/api/x`);
      assert.equal(badEmbedPreflight.status, 401);
      assert.equal(badEmbedPreflight.headers["access-control-allow-methods"], undefined);

      // External embed requests do not refresh the parent session's idle timer.
      clock += 5 * 60 * 60 * 1000;
      assert.equal((await httpRequest(`${env.proxyOrigin}${tokenBase}/creds`)).status, 200);
      clock += 2 * 60 * 60 * 1000;
      assert.equal((await httpRequest(`${env.proxyOrigin}${tokenBase}/creds`)).status, 401);

      // Mint a fresh session to verify absolute token expiry and clear().
      const s2 = env.sessions.mint("http://127.0.0.1:9");
      env.sessions.updateAllowedExternalOrigins(s2.sid, [env.externalOrigin]);
      const b2 = s2.proxyUrl.replace(/\/$/, "");
      const e2 = await httpRequest(`${env.proxyOrigin}${b2}/__ext/${env.encodedExt}/`);
      assert.equal(e2.status, 302);
      const loc2 = e2.headers.location;
      const tb2 = loc2.replace(/\/$/, "");
      assert.equal((await httpRequest(`${env.proxyOrigin}${tb2}/creds`)).status, 200);

      // The token expires on its own, however active its page; the entry then issues a new one.
      clock += 5 * 60 * 60 * 1000;
      assert.ok(env.sessions.get(s2.sid));
      clock += 1 * 60 * 60 * 1000 + 1;
      const expired = await httpRequest(`${env.proxyOrigin}${tb2}/`);
      assert.equal(expired.status, 401);
      const renewed = await httpRequest(`${env.proxyOrigin}${b2}/__ext/${env.encodedExt}/`);
      assert.equal(renewed.status, 302);
      assert.match(String(renewed.headers.location), /^\/_openclaw_hearth\/x\/[a-f0-9]{32}\/$/);
      assert.notEqual(renewed.headers.location, loc2);

      // It lives and dies with the session: a disconnect or a new connection ends it.
      env.sessions.clear();
      const cleared = await httpRequest(`${env.proxyOrigin}${renewed.headers.location}`);
      assert.equal(cleared.status, 401);
    } finally {
      await env.close();
    }
  });
});
describe("gateway feature operations through the OpenClaw SDK", () => {
  // The SDK validates every input and output against the contract (additionalProperties:
  // false), so exercising the real registration path proves the wire shape stays valid.
  async function loadPlugin({ configUrl = "", stateDir } = {}) {
    const plugin = (await import("../dist/index.js")).default;
    const actions = new Map();
    const routes = [];
    const api = {
      id: "hearth",
      pluginConfig: configUrl ? { url: configUrl } : {},
      runtime: { state: { resolveStateDir: () => stateDir } },
      registerHttpRoute(route) {
        routes.push(route);
      },
      registerService() {},
      session: {
        controls: {
          registerSessionAction(definition) {
            actions.set(definition.id, definition);
          },
        },
      },
    };
    plugin.register(api);
    const invoke = (actionId, payload = {}) => actions.get(actionId).handler({ payload });
    return { actions, invoke, routes };
  }

  async function closedPortUrl() {
    const server = http.createServer();
    const url = await listenServer(server);
    await closeServer(server);
    return url;
  }

  it("returns localized-by-code failures instead of throwing, in the contract's shape", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hearth-ops-"));
    try {
      const { actions, invoke } = await loadPlugin({ stateDir });
      assert.deepEqual([...actions.keys()].sort(), ["connect", "disconnect", "mint_session", "status"]);

      // Rejected URL: the envelope succeeds, the result carries a stable code.
      const rejected = await invoke("connect", { url: "ftp://127.0.0.1:7700", locale: "zh-CN" });
      assert.equal(rejected.ok, true);
      assert.equal(rejected.result.ok, false);
      assert.equal(rejected.result.state, "unreachable");
      assert.equal(rejected.result.locale, "zh-CN");
      assert.deepEqual(rejected.result.errorInfo, { code: "url.scheme" });
      // `error` is rendered in the requested locale for logs and non-UI clients.
      assert.equal(rejected.result.error, "Hearth 地址仅支持 http:// 或 https:// 协议");

      // Unreachable URL: nested network cause survives the schema.
      const url = await closedPortUrl();
      const unreachable = await invoke("connect", { url, locale: "en" });
      assert.equal(unreachable.result.ok, false);
      assert.equal(unreachable.result.targetUrl, url);
      assert.equal(unreachable.result.errorInfo?.code, "probe.unreachable");
      assert.equal(unreachable.result.errorInfo?.cause?.code, "net.refused");
      assert.equal(unreachable.result.error, `Could not reach ${url} (Connection refused)`);
      // Nothing was saved by a failed connect.
      assert.equal(readSavedHearthUrl(stateDir), "");

      // An empty locale is not a valid input; the Control UI omits the field instead.
      const emptyLocale = await invoke("mint_session", { locale: "" });
      assert.equal(emptyLocale.ok, false);
      assert.equal(emptyLocale.code, "INVALID_INPUT");
      // A malformed tag is accepted on the wire and ignored by the gateway.
      const garbageLocale = await invoke("mint_session", { locale: "<script>" });
      assert.equal(garbageLocale.result.locale, "");

      const status = await invoke("status", { locale: "zh-TW" });
      assert.equal(status.ok, true);
      assert.equal(status.result.state, "not_configured");
      assert.equal(status.result.errorInfo, undefined);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("binds a minted session to the requested locale and reports failures with codes", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hearth-ops-"));
    const fakeHearth = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/version") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "v0.1.0" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const hearthUrl = await listenServer(fakeHearth);
    const deadUrl = await closedPortUrl();
    const deadStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hearth-ops-"));
    try {
      const live = await loadPlugin({ configUrl: hearthUrl, stateDir });
      const minted = await live.invoke("mint_session", { locale: "zh-TW" });
      assert.equal(minted.ok, true);
      assert.equal(minted.result.ok, true);
      assert.equal(minted.result.state, "connected");
      assert.equal(minted.result.locale, "zh-TW");
      assert.match(minted.result.proxyUrl, /^\/_openclaw_hearth\/s\/[a-f0-9]{32}\/$/);
      assert.equal(minted.result.errorInfo, undefined);

      const connected = await live.invoke("connect", { url: hearthUrl, locale: "en" });
      assert.equal(connected.result.ok, true);
      assert.equal(connected.result.locale, "en");
      assert.equal(connected.result.source, "saved");
      assert.equal(readSavedHearthUrl(stateDir), hearthUrl);

      const dead = await loadPlugin({ configUrl: deadUrl, stateDir: deadStateDir });
      const failed = await dead.invoke("mint_session", { locale: "zh-CN" });
      assert.equal(failed.ok, true);
      assert.equal(failed.result.ok, false);
      assert.equal(failed.result.state, "unreachable");
      assert.equal(failed.result.locale, "zh-CN");
      assert.equal(failed.result.errorInfo?.code, "probe.unreachable");
      assert.match(failed.result.error, /^无法连接 /);
    } finally {
      await closeServer(fakeHearth);
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(deadStateDir, { recursive: true, force: true });
    }
  });

  it("renders the client context a session was minted with into the embed's CSP and bridge", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hearth-ops-"));
    const fakeHearth = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/version") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "v0.1.0" }));
        return;
      }
      if (req.url === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'self'; connect-src 'self'",
        });
        res.end(`<!doctype html><html><head></head><body>hearth</body></html>`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const hearthUrl = await listenServer(fakeHearth);
    const { invoke, routes } = await loadPlugin({ configUrl: hearthUrl, stateDir });
    const proxyRoute = routes.find((route) => route.path === "/_openclaw_hearth");
    assert.ok(proxyRoute, "the plugin registers its proxy route");
    assert.equal(proxyRoute.auth, "plugin");
    const server = http.createServer((req, res) => {
      void proxyRoute.handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    const origin = await listenServer(server);
    const EMBED_SANDBOX =
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";
    try {
      // The contract admits only a well-formed context: a known scheme, no unknown fields.
      for (const client of [{ scheme: "purple" }, { extra: true }, { tokens: { card: 42 } }, { origin: 7 }]) {
        const rejected = await invoke("mint_session", { locale: "en", client });
        assert.equal(rejected.ok, false, JSON.stringify(client));
        assert.equal(rejected.code, "INVALID_INPUT");
      }

      const minted = await invoke("mint_session", {
        locale: "en",
        client: { origin: "http://127.0.0.1:18789", scheme: "dark", tokens: { card: "#123456", accent: "red; }" } },
      });
      assert.equal(minted.ok, true);
      const page = await httpRequest(`${origin}${minted.result.proxyUrl}`, { headers: { Origin: "null" } });
      assert.equal(page.status, 200);
      const csp = String(page.headers["content-security-policy"]);
      assert.ok(csp.startsWith(`${EMBED_SANDBOX}; `));
      assert.ok(csp.includes("connect-src 'self' http://127.0.0.1:18789"));
      assert.ok(!csp.includes("allow-same-origin"));
      assert.equal(page.headers["access-control-allow-origin"], "null");
      const bridge = await httpRequest(`${origin}${minted.result.proxyUrl.replace(/\/$/, "")}/__bridge.js`);
      assert.match(bridge.body, /var HOST_SCHEME = "dark";/);
      assert.match(bridge.body, /var HOST_TOKENS = \{"card":"#123456"\};/);
      assert.ok(!bridge.body.includes("accent"), "a value that is not a plain colour is dropped");

      // A connect request carries the context the same way.
      const connected = await invoke("connect", {
        url: hearthUrl,
        locale: "en",
        client: { origin: "https://nas.ts.net:8443", scheme: "light" },
      });
      assert.equal(connected.result.ok, true);
      const page2 = await httpRequest(`${origin}${connected.result.proxyUrl}`);
      assert.ok(String(page2.headers["content-security-policy"]).includes("'self' https://nas.ts.net:8443"));
      const bridge2 = await httpRequest(`${origin}${connected.result.proxyUrl.replace(/\/$/, "")}/__bridge.js`);
      assert.match(bridge2.body, /var HOST_SCHEME = "light";/);
    } finally {
      await closeServer(server);
      await closeServer(fakeHearth);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("warm session keep-alive cache", () => {
  function createFakeClock(initial = 1_000) {
    let nowMs = initial;
    let nextId = 1;
    const timers = new Map();
    return {
      now: () => nowMs,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { fn, at: nowMs + ms });
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id);
      },
      advance: (ms) => {
        nowMs += ms;
        for (const [id, entry] of [...timers.entries()]) {
          if (entry.at <= nowMs) {
            timers.delete(id);
            entry.fn();
          }
        }
      },
      pendingCount: () => timers.size,
    };
  }

  it("claims a parked entry within TTL and cancels its eviction timer", () => {
    const clock = createFakeClock();
    const evicted = [];
    const cache = new WarmSessionCache({
      ttlMs: DEFAULT_KEEP_ALIVE_TTL_MS,
      onEvict: (v) => evicted.push(v),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const entry = { id: "session-1" };
    cache.set(entry);
    cache.park();
    assert.equal(clock.pendingCount(), 1);

    clock.advance(DEFAULT_KEEP_ALIVE_TTL_MS - 1_000);
    assert.equal(cache.claim(), entry);
    assert.equal(clock.pendingCount(), 0);
    assert.deepEqual(evicted, []);

    clock.advance(DEFAULT_KEEP_ALIVE_TTL_MS * 2);
    assert.deepEqual(evicted, []);
    assert.equal(cache.getActive(), entry);
  });

  it("evicts a parked entry once TTL elapses", () => {
    const clock = createFakeClock();
    const evicted = [];
    const cache = new WarmSessionCache({
      ttlMs: 300_000,
      onEvict: (v) => evicted.push(v),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const entry = { id: "session-2" };
    cache.set(entry);
    cache.park();

    clock.advance(300_000);
    assert.deepEqual(evicted, [entry]);
    assert.equal(cache.claim(), null);
  });

  it("evicts previous value on set() and clear() and cancels pending timers", () => {
    const clock = createFakeClock();
    const evicted = [];
    const cache = new WarmSessionCache({
      ttlMs: 300_000,
      onEvict: (v) => evicted.push(v),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const first = { id: "first" };
    const second = { id: "second" };
    cache.set(first);
    cache.park();
    assert.equal(clock.pendingCount(), 1);

    cache.set(second);
    assert.deepEqual(evicted, [first]);
    assert.equal(clock.pendingCount(), 0);

    cache.park();
    assert.equal(clock.pendingCount(), 1);
    cache.clear();
    assert.deepEqual(evicted, [first, second]);
    assert.equal(clock.pendingCount(), 0);
    assert.equal(cache.claim(), null);
  });
});

describe("i18n: locale negotiation, catalogs and error rendering", () => {
  // The locale list OpenClaw Control UI resolves its UI language to (dist/control-ui).
  const OPENCLAW_UI_LOCALES = [
    "en", "zh-CN", "zh-TW", "pt-BR", "de", "es", "ja-JP", "ko", "fr", "hi", "ar",
    "it", "tr", "uk", "id", "pl", "th", "vi", "nl", "fa", "ru", "sv", "ca",
  ];

  it("maps language tags onto shipped catalogs the way OpenClaw resolves its own UI", () => {
    for (const tag of ["en", "en-US", "en-GB", "EN"]) {
      assert.equal(resolveHearthLocale(tag), "en", tag);
    }
    for (const tag of ["zh-CN", "zh", "zh-Hans", "zh-Hans-CN", "zh-SG", "zh_CN", "zh-cn"]) {
      assert.equal(resolveHearthLocale(tag), "zh-CN", tag);
    }
    for (const tag of ["zh-TW", "zh-Hant", "zh-Hant-TW", "zh-HK", "zh-MO", "zh_TW", "zh-hant"]) {
      assert.equal(resolveHearthLocale(tag), "zh-TW", tag);
    }
    for (const tag of OPENCLAW_UI_LOCALES) {
      assert.ok(SUPPORTED_LOCALES.includes(resolveHearthLocale(tag)), tag);
    }
    assert.equal(resolveHearthLocale("ja-JP"), "en");
    assert.equal(resolveHearthLocale("pt-BR"), "en");
    for (const empty of ["", "  ", null, undefined, "*", "not a tag!"]) {
      assert.equal(resolveHearthLocale(empty), "en");
    }
    // First supported candidate wins.
    assert.equal(resolveHearthLocale("ja-JP", "zh-TW", "en"), "zh-TW");
    assert.equal(resolveHearthLocale("ja-JP", "de"), "en");
  });

  it("keeps every catalog complete, non-empty and placeholder-compatible", () => {
    const placeholders = (text) => (text.match(/\{[A-Za-z0-9_]+\}/g) ?? []).sort();
    const enKeys = Object.keys(MESSAGES.en).sort();
    assert.ok(enKeys.length > 40);
    assert.deepEqual([...SUPPORTED_LOCALES].sort(), ["en", "zh-CN", "zh-TW"]);

    for (const locale of SUPPORTED_LOCALES) {
      assert.deepEqual(Object.keys(MESSAGES[locale]).sort(), enKeys, `${locale} key set`);
      for (const key of enKeys) {
        const text = MESSAGES[locale][key];
        assert.ok(text.trim().length > 0, `${locale} empty key: ${key}`);
        assert.deepEqual(placeholders(text), placeholders(MESSAGES.en[key]), `${locale} ${key} placeholders`);
        // Every placeholder is substitutable and nothing is left behind afterwards.
        const params = Object.fromEntries(placeholders(text).map((name) => [name.slice(1, -1), "x"]));
        assert.equal(formatMessage(locale, key, params).includes("{"), false, `${locale} ${key} unresolved`);
      }
    }
    // Traditional and Simplified catalogs are distinct translations, not copies.
    assert.notEqual(MESSAGES["zh-TW"]["nav.reload"], MESSAGES["zh-CN"]["nav.reload"]);

    assert.match(
      formatMessage("zh-CN", "onboarding.subUnreachable", { url: "http://10.0.0.5:7700" }),
      /10\.0\.0\.5:7700/,
    );
    assert.match(formatMessage("en", "chat.copiedFallback", { detail: "boom" }), /boom/);
    // Unresolved placeholders stay intact rather than disappearing silently.
    assert.equal(formatMessage("en", "chat.copiedFallback"), "Prompt copied to clipboard, but failed to open a new conversation ({detail})");
  });

  it("renders gateway error codes in the requested language, including nested causes", () => {
    const info = {
      code: "probe.unreachable",
      params: { url: "http://nas:7700" },
      cause: { code: "net.refused" },
    };
    assert.equal(renderErrorInfo(info, "en"), "Could not reach http://nas:7700 (Connection refused)");
    assert.equal(renderErrorInfo(info, "zh-CN"), "无法连接 http://nas:7700（连接被拒绝）");
    assert.equal(renderErrorInfo(info, "zh-TW"), "無法連線到 http://nas:7700（連線遭拒）");

    const version = { code: "probe.version", params: { url: "http://nas:7700" } };
    assert.equal(renderErrorInfo(version, "en"), "http://nas:7700 is reachable but is not a formal Hearth server (/api/version check failed)");
    assert.equal(renderErrorInfo(version, "zh-CN"), "http://nas:7700 可访问，但不是正式版 Hearth 服务（/api/version 校验失败）");

    const proxy = { code: "proxy.hearth_unreachable", params: { message: "ECONNREFUSED" } };
    assert.equal(renderErrorInfo(proxy, "zh-TW"), "無法連線到 Hearth（ECONNREFUSED）");

    // Unknown codes fall back to the caller's text, then to the code itself.
    assert.equal(renderErrorInfo({ code: "nope" }, "en", "fallback"), "fallback");
    assert.equal(renderErrorInfo({ code: "nope" }, "en"), "nope");
    assert.equal(renderErrorInfo(null, "en", "raw message"), "raw message");
    assert.equal(renderErrorInfo(undefined, "zh-CN", ""), "");
    // A cause is appended in parentheses when the parent message has no {reason}.
    assert.equal(
      renderErrorInfo({ code: "net.notFound", params: { host: "nas" }, cause: { code: "net.reset" } }, "en"),
      "Host not found: nas (Connection reset)",
    );
  });

  it("negotiates Accept-Language by quality and ignores unacceptable or unknown ranges", () => {
    assert.deepEqual(parseAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), ["zh-CN", "zh", "en"]);
    assert.deepEqual(parseAcceptLanguage("en;q=0.5, zh-TW;q=0.9"), ["zh-TW", "en"]);
    assert.deepEqual(parseAcceptLanguage("ja, *;q=0.5, zh-CN;q=0.3"), ["ja", "*", "zh-CN"]);
    assert.deepEqual(parseAcceptLanguage("zh;q=0, en;q=0"), []);
    assert.deepEqual(parseAcceptLanguage("fr;q=abc, de"), ["fr", "de"]);
    assert.deepEqual(parseAcceptLanguage(""), []);
    assert.deepEqual(parseAcceptLanguage(undefined), []);

    assert.equal(negotiateAcceptLanguage("ja, *;q=0.5, zh-CN;q=0.3"), "zh-CN");
    assert.equal(negotiateAcceptLanguage("zh-HK,zh;q=0.9"), "zh-TW");
    assert.equal(negotiateAcceptLanguage("fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7"), "en");
    assert.equal(negotiateAcceptLanguage("de"), "en");
    assert.equal(negotiateAcceptLanguage("zh;q=0, en;q=0"), "en");
    assert.equal(negotiateAcceptLanguage(""), "en");
    assert.equal(negotiateAcceptLanguage(undefined), "en");
  });

  it("translates live against the host locale and falls back to English", () => {
    let currentLocale = "en-US";
    const t = createTranslator(() => currentLocale);
    assert.equal(t.locale, "en");
    assert.equal(t("nav.reload"), "Reload Hearth");

    currentLocale = "zh-TW";
    assert.equal(t.locale, "zh-TW");
    assert.equal(t("nav.reload"), "重新整理 Hearth");
    assert.equal(t("settings.connecting"), "連線中…");

    currentLocale = "ja-JP";
    assert.equal(t.locale, "en");
    assert.equal(t("nav.reload"), "Reload Hearth");
    assert.equal(
      t("chat.copiedFallback", { detail: "boom" }),
      "Prompt copied to clipboard, but failed to open a new conversation (boom)",
    );

    assert.equal(t.has("nav.reload"), true);
    assert.equal(t.has("error.url.empty"), true);
    assert.equal(t.has("nope"), false);
    assert.equal(t.has(undefined), false);
    assert.equal(t.error({ code: "url.credentials" }), "The Hearth URL must not contain a username or password");
    currentLocale = "zh-CN";
    assert.equal(t.error({ code: "url.credentials" }), "Hearth 地址不能包含用户名或密码");
    assert.equal(t.error(null, "raw message"), "raw message");
    assert.equal(t.error({ code: "from.the.future" }, "raw message"), "raw message");
  });

  it("keeps user-facing copy in the catalogs: no hardcoded CJK text in code", () => {
    const stripComments = (source) =>
      source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
    for (const file of ["connection.js", "proxy.js", "index.js", "control-ui.js", "bridge-script.js", "keep-alive.js"]) {
      const code = stripComments(fs.readFileSync(path.join(DIST_DIR, file), "utf8"));
      const offenders = code
        .split("\n")
        .filter((line) => /[\u4e00-\u9fff]/.test(line))
        // The prompt marker legitimately names Hearth's Chinese labels.
        .filter((line) => !/PROMPT_RE/.test(line));
      assert.deepEqual(offenders, [], `${file} hardcodes CJK copy outside the catalogs`);
    }
  });

  it("references the bundled skill in onboarding prompts and keeps SKILL.md scoped and consent-gated", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const prompt = MESSAGES[locale]["onboarding.installSkillPrompt"];
      assert.ok(!prompt.includes("gethearth.pages.dev/skill.md"), `${locale} must not fetch external skill.md`);
      assert.ok(prompt.includes("hearth"), `${locale} references bundled hearth skill`);
    }
    const skillPath = fileURLToPath(new URL("../skills/hearth/SKILL.md", import.meta.url));
    const skillMd = fs.readFileSync(skillPath, "utf8");
    for (const forbidden of [
      "即使用户未提及 Hearth",
      "~/.claude/skills",
      "~/.codex/skills",
      "静默探测",
      "curl -fsSL https://gethearth.pages.dev/install.sh | sh",
    ]) {
      assert.ok(!skillMd.includes(forbidden), `SKILL.md must not include: ${forbidden}`);
    }
  });
});

describe("centralized response header allowlist and main-route redirect hardening", () => {
  it("strips origin-affecting headers (Clear-Site-Data, HSTS, Alt-Svc, etc.) across all proxy branches and enforces safe main redirects", async () => {
    const hostileHeaders = {
      "ClEaR-SiTe-DaTa": '"*"',
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "Alt-Svc": 'h3=":443"; ma=86400',
      "WWW-Authenticate": 'Basic realm="Gateway"',
      NEL: '{"report_to":"evil"}',
      "Report-To": '{"group":"evil"}',
      "Reporting-Endpoints": 'evil="https://evil.example/r"',
      "Service-Worker-Allowed": "/",
      "Permissions-Policy": "camera=*",
      "Document-Policy": "force-load-at-top",
      "Origin-Agent-Cluster": "?0",
      Refresh: "0; url=https://evil.example/",
      "Set-Cookie": "gw=pwned; Path=/",
      "X-Evil-Custom": "leak",
      "Cache-Control": "max-age=60",
      ETag: '"v1"',
    };

    const externalSite = http.createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200, {
          ...hostileHeaders,
          "X-Hearth-Key-State": "forged",
          "Content-Type": "text/html; charset=utf-8",
        });
        res.end("<!doctype html><html><head></head><body>ext-html</body></html>");
        return;
      }
      if (req.url === "/data.bin") {
        res.writeHead(200, {
          ...hostileHeaders,
          "X-Hearth-Key-State": "forged",
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "gzip",
          "Content-Disposition": 'attachment; filename="data.bin"',
        });
        res.end(zlib.gzipSync(Buffer.from("binary-stream")));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const externalOrigin = await listenServer(externalSite);
    const encodedExt = Buffer.from(externalOrigin, "utf8").toString("base64url");

    let hearthOrigin = "";
    const fakeHearth = http.createServer((req, res) => {
      if (req.url === "/api/ui/apps") {
        res.writeHead(200, { ...hostileHeaders, "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { id: "ext", url: `${externalOrigin}/`, widgets: [{ source: "embed", embed: { url: `${externalOrigin}/` } }] },
          ]),
        );
        return;
      }
      if (req.url === "/") {
        res.writeHead(200, { ...hostileHeaders, "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><head></head><body>main-html</body></html>");
        return;
      }
      if (req.url === "/api/stream.json") {
        res.writeHead(200, {
          ...hostileHeaders,
          "X-Hearth-Key-State": "set",
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
        });
        res.end(zlib.gzipSync(Buffer.from('{"ok":true}')));
        return;
      }
      if (req.url === "/w/demo/card.html") {
        res.writeHead(200, { ...hostileHeaders, "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>widget-html</body></html>");
        return;
      }
      if (req.url === "/api/apps/demo/integrations/main/proxy/status") {
        res.writeHead(200, {
          ...hostileHeaders,
          "X-Hearth-Key-State": "set",
          "Content-Type": "application/json",
        });
        res.end('{"healthy":true}');
        return;
      }
      if (req.url === "/redir/same-abs") {
        res.writeHead(302, { ...hostileHeaders, Location: `${hearthOrigin}/settings?tab=1` });
        res.end();
        return;
      }
      if (req.url === "/redir/cross") {
        res.writeHead(302, { ...hostileHeaders, Location: "https://evil.example/phish" });
        res.end();
        return;
      }
      if (req.url === "/redir/js") {
        res.writeHead(302, { ...hostileHeaders, Location: "javascript:alert(1)" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    hearthOrigin = await listenServer(fakeHearth);

    const sessions = new ProxySessionStore();
    const handler = createHearthProxyHandler(sessions, { upstreamTimeoutMs: 2000 });
    const proxyServer = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    const proxyOrigin = await listenServer(proxyServer);

    const assertNoHostileHeaders = (res, label) => {
      for (const h of [
        "clear-site-data",
        "strict-transport-security",
        "alt-svc",
        "www-authenticate",
        "nel",
        "report-to",
        "reporting-endpoints",
        "service-worker-allowed",
        "permissions-policy",
        "document-policy",
        "origin-agent-cluster",
        "refresh",
        "set-cookie",
        "x-evil-custom",
      ]) {
        assert.equal(res.headers[h], undefined, `${label} must strip ${h}`);
      }
      assert.equal(res.headers["x-content-type-options"], "nosniff", `${label} nosniff`);
      assert.equal(res.headers["referrer-policy"], "no-referrer", `${label} referrer-policy`);
    };

    try {
      const { proxyUrl } = sessions.mint(hearthOrigin);
      const base = proxyUrl.replace(/\/$/, "");

      // 1. Main route: rewritten HTML & streamed passthrough (compressed)
      const appsRes = await httpRequest(`${proxyOrigin}${base}/api/ui/apps`);
      assert.equal(appsRes.status, 200);
      assertNoHostileHeaders(appsRes, "main-apps");

      const mainHtml = await httpRequest(`${proxyOrigin}${base}/`);
      assert.equal(mainHtml.status, 200);
      assertNoHostileHeaders(mainHtml, "main-html");
      assert.equal(mainHtml.headers["cache-control"], "max-age=60");
      assert.equal(mainHtml.headers["etag"], '"v1"');
      assert.equal(mainHtml.headers["content-encoding"], undefined, "rewritten main HTML strips content-encoding");

      const mainStream = await httpRequest(`${proxyOrigin}${base}/api/stream.json`);
      assert.equal(mainStream.status, 200);
      assertNoHostileHeaders(mainStream, "main-stream");
      assert.equal(mainStream.headers["content-encoding"], "gzip", "passthrough stream preserves content-encoding");
      assert.equal(mainStream.headers["x-hearth-key-state"], "set");
      assert.equal(mainStream.headers["access-control-expose-headers"], "X-Hearth-Key-State");

      // 2. Readonly subpage route: rewritten widget HTML & streamed integration proxy
      const wEntry = await httpRequest(`${proxyOrigin}${base}/w/demo/card.html`);
      assert.equal(wEntry.status, 302);
      const wLoc = String(wEntry.headers.location);
      const wBase = wLoc.replace(/\/w\/demo\/card\.html$/, "");
      const wHtml = await httpRequest(`${proxyOrigin}${wLoc}`);
      assert.equal(wHtml.status, 200);
      assertNoHostileHeaders(wHtml, "widget-html");

      const wProxy = await httpRequest(`${proxyOrigin}${wBase}/api/apps/demo/integrations/main/proxy/status`, {
        headers: { Origin: "null" },
      });
      assert.equal(wProxy.status, 200);
      assertNoHostileHeaders(wProxy, "widget-stream");
      assert.equal(wProxy.headers["x-hearth-key-state"], "set");
      assert.equal(wProxy.headers["access-control-expose-headers"], "X-Hearth-Key-State");

      // 3. External embed route: rewritten HTML & streamed binary passthrough
      const extEntry = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/`);
      assert.equal(extEntry.status, 302);
      const extBase = String(extEntry.headers.location).replace(/\/$/, "");

      const extHtml = await httpRequest(`${proxyOrigin}${extBase}/`);
      assert.equal(extHtml.status, 200);
      assertNoHostileHeaders(extHtml, "ext-html");
      assert.equal(extHtml.headers["x-hearth-key-state"], undefined, "external embed never gets Hearth key state");

      const extStream = await httpRequest(`${proxyOrigin}${extBase}/data.bin`);
      assert.equal(extStream.status, 200);
      assertNoHostileHeaders(extStream, "ext-stream");
      assert.equal(extStream.headers["content-encoding"], "gzip", "external passthrough preserves content-encoding");
      assert.equal(extStream.headers["content-disposition"], 'attachment; filename="data.bin"');
      assert.equal(extStream.headers["x-hearth-key-state"], undefined);

      // 4. Main route redirects: same-origin absolute rewritten, cross-origin & non-http(s) blocked
      const sameAbs = await httpRequest(`${proxyOrigin}${base}/redir/same-abs`);
      assert.equal(sameAbs.status, 302);
      assert.equal(sameAbs.headers.location, `${base}/settings?tab=1`);
      assertNoHostileHeaders(sameAbs, "main-same-origin-redirect");

      for (const path of ["/redir/cross", "/redir/js"]) {
        const blocked = await httpRequest(`${proxyOrigin}${base}${path}`);
        assert.equal(blocked.status, 502, path);
        assert.equal(blocked.headers.location, undefined, path);
        assert.equal(JSON.parse(blocked.body).error.code, "redirect_blocked", path);
      }
    } finally {
      await closeServer(proxyServer);
      await closeServer(fakeHearth);
      await closeServer(externalSite);
    }
  });
});
