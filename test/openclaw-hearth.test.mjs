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
  createHearthProxyHandler,
  ProxySessionStore,
  isAmbiguousProxyPath,
  rewriteBuiltinAppHtml,
  rewriteExternalCss,
  rewriteExternalHtml,
  rewriteMainHtml,
  rewriteWidgetText,
} from "../dist/proxy.js";
import { renderBridgeScript } from "../dist/bridge-script.js";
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
    assert.ok(outBuiltin.includes(`<script src="${base}/__bridge.js"></script>`));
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
    const { proxyUrl } = sessions.mint(upstreamUrl, [], "zh-CN");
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

    const widgetRes = await httpRequest(`${proxyOrigin}${base}/w/system/overview`);
    assert.equal(widgetRes.status, 200);
    assert.ok(widgetRes.body.includes(`href="${base}/w/_kit/kit.css"`));
    assert.ok(widgetRes.body.includes(`fetch('${base}/apps/system/api/metrics')`));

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
      },
      body: "{}",
    });
    assert.equal(crossWrite.status, 403);

    // Same-origin write forwarded with same-origin Sec-Fetch-Site
    const okWrite = await httpRequest(`${proxyOrigin}${base}/api/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "same-origin",
      },
      body: "{}",
    });
    assert.equal(okWrite.status, 200);
      const parsed = JSON.parse(okWrite.body);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.secFetchSite, "same-origin");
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
      const { proxyUrl } = sessions.mint(upstreamUrl);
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

      const htmlRes = await httpRequest(`${proxyOrigin}${proxyUrl}apps/cookie-app/`, { timeoutMs: 5000 });
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.body.includes(`<script src="${base}/__bridge.js"></script>`));
      assert.equal(htmlRes.headers["set-cookie"], undefined);

      // A root-relative redirect stays inside the session path.
      const rootRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/redirect/root`, { timeoutMs: 5000 });
      assert.equal(rootRes.status, 302);
      assert.equal(rootRes.headers.location, `${base}/apps/system/`);
      // Network-path redirects (`/\host` reads as one to a browser) are never mistaken for
      // root paths, so they cannot be turned into a session path by the rewrite.
      const backslashRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/redirect/backslash`, {
        timeoutMs: 5000,
      });
      assert.equal(backslashRes.status, 302);
      assert.equal(backslashRes.headers.location, "/\\evil.example/");
      const doubleRes = await httpRequest(`${proxyOrigin}${proxyUrl}api/redirect/double`, { timeoutMs: 5000 });
      assert.equal(doubleRes.headers.location, "//evil.example/");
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
});

describe("bridge script runtime behavior", () => {
  it("rewrites fetch/open URLs and forwards only Hearth Agent prompts with dedupe", async () => {
    const base = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";
    const script = renderBridgeScript(base, "http://192.168.1.20:7700");

    const fetchCalls = [];
    const openCalls = [];
    const posted = [];
    const clipboardWrites = [];
    const nativeItemWrites = [];

    const sandboxWindow = {
      location: {
        origin: "http://127.0.0.1:18789",
        protocol: "http:",
        hostname: "127.0.0.1",
        port: "18789",
        pathname: `${base}/`,
      },
      parent: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      fetch(input) {
        fetchCalls.push(input);
        return Promise.resolve({ ok: true });
      },
      open(url, target, features) {
        openCalls.push({ url, target, features });
      },
      URL,
    };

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
      serviceWorker: {
        register() {
          throw new Error("should have been stubbed");
        },
      },
    };

    const documentObj = {
      activeElement: null,
      execCommand() {
        return true;
      },
    };

    const ctx = vm.createContext({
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
    });
    vm.runInContext(script, ctx);

    // Fetch rewriting
    await sandboxWindow.fetch("/api/ui/apps");
    await sandboxWindow.fetch("http://127.0.0.1:18789/w/plex/card");
    await sandboxWindow.fetch("https://example.com/external");
    assert.deepEqual(fetchCalls, [
      `${base}/api/ui/apps`,
      `http://127.0.0.1:18789${base}/w/plex/card`,
      "https://example.com/external",
    ]);

    // window.open rewriting (same-origin Hearth path + remote NAS LAN port)
    sandboxWindow.open("/apps/system/", "_blank", "");
    sandboxWindow.open("http://127.0.0.1:8501/app", "_blank", "");
    assert.equal(openCalls[0].url, `${base}/apps/system/`);
    assert.equal(openCalls[1].url, "http://192.168.1.20:8501/app");
    assert.match(openCalls[1].features, /noreferrer/);

    // Service Worker register is safely stubbed
    const reg = await navigatorObj.serviceWorker.register("/sw.js");
    assert.equal(reg.scope, `http://127.0.0.1:18789${base}/`);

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
    assert.equal(posted[0].targetOrigin, "http://127.0.0.1:18789");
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
    const base = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";
    const script = renderBridgeScript(base, "http://127.0.0.1:7700", { locale: "zh-TW" });

    const posted = [];
    const clipboardWrites = [];
    const navigatorObj = {
      language: "en-US",
      languages: ["en-US", "en"],
      clipboard: {
        writeText(text) {
          clipboardWrites.push(text);
          return Promise.resolve();
        },
      },
    };
    const sandboxWindow = {
      location: {
        origin: "http://127.0.0.1:18789",
        protocol: "http:",
        hostname: "127.0.0.1",
        port: "18789",
        pathname: `${base}/`,
      },
      parent: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin });
        },
      },
      URL,
    };
    const ctx = vm.createContext({
      window: sandboxWindow,
      navigator: navigatorObj,
      document: {},
      URL,
      Promise,
      Date,
      RegExp,
      Array,
      Object,
      String,
    });
    vm.runInContext(script, ctx);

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
    assert.ok(posted.every((p) => p.targetOrigin === "http://127.0.0.1:18789"));
    assert.deepEqual(clipboardWrites, []);

    // Bracketed text that is not a Hearth prompt is still an ordinary clipboard write.
    await navigatorObj.clipboard.writeText("[Hearth] just a mention");
    await navigatorObj.clipboard.writeText("Hearth Task] missing opening bracket");
    assert.equal(posted.length, 3);
    assert.deepEqual(clipboardWrites, ["[Hearth] just a mention", "Hearth Task] missing opening bracket"]);
  });

  it("leaves the browser language alone when the Control UI sent no locale", () => {
    const base = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";
    const script = renderBridgeScript(base, "http://127.0.0.1:7700", { locale: "not a tag!" });
    const navigatorObj = { language: "en-US", languages: ["en-US"] };
    const ctx = vm.createContext({
      window: { location: { origin: "http://127.0.0.1:18789" }, URL },
      navigator: navigatorObj,
      document: {},
      URL,
      Promise,
      Date,
      RegExp,
      Array,
      Object,
      String,
    });
    vm.runInContext(script, ctx);
    assert.equal(navigatorObj.language, "en-US");
    assert.deepEqual(navigatorObj.languages, ["en-US"]);
    assert.ok(!Object.isFrozen(navigatorObj.languages));
  });

  it("notifies parent on Hearth proxy 401 with throttle and ignores external 401s", async () => {
    const base = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";
    const script = renderBridgeScript(base, "http://127.0.0.1:7700");

    const posted = [];
    const sandboxWindow = {
      location: {
        origin: "http://127.0.0.1:18789",
        protocol: "http:",
        hostname: "127.0.0.1",
        port: "18789",
        pathname: `${base}/`,
      },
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

    const ctx = vm.createContext({
      window: sandboxWindow,
      navigator: {},
      document: {},
      URL,
      Promise,
      Date,
      RegExp,
      Array,
      Object,
      String,
    });
    vm.runInContext(script, ctx);

    // External and /__ext/ 401s must NOT trigger session recovery
    await sandboxWindow.fetch("https://example.com/private");
    await sandboxWindow.fetch(`${base}/__ext/aHR0cHM6Ly9leGFtLmNvbQ/api/me`);
    assert.equal(posted.length, 0);

    // Hearth proxy 401 triggers session-expired notification once (second is throttled)
    await sandboxWindow.fetch("/api/ui/apps");
    await sandboxWindow.fetch("/api/ui/apps");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].targetOrigin, "http://127.0.0.1:18789");
    assert.deepEqual({ type: posted[0].msg.type }, { type: "openclaw-hearth:session-expired" });
  });

  it("syncs prefers-color-scheme matchMedia with OpenClaw host theme messages", () => {
    const base = "/_openclaw_hearth/s/0123456789abcdef0123456789abcdef";
    const script = renderBridgeScript(base, "http://127.0.0.1:7700");

    const messageListeners = [];
    const parentRef = {
      document: {
        documentElement: {
          dataset: { themeMode: "dark" },
          style: { colorScheme: "dark" },
        },
      },
      postMessage() {},
    };

    const sandboxWindow = {
      location: {
        origin: "http://127.0.0.1:18789",
        protocol: "http:",
        hostname: "127.0.0.1",
        port: "18789",
        pathname: `${base}/`,
      },
      parent: parentRef,
      matchMedia(q) {
        return { media: q, matches: false, addEventListener() {}, removeEventListener() {} };
      },
      addEventListener(type, fn) {
        if (type === "message") messageListeners.push(fn);
      },
      URL,
    };

    const ctx = vm.createContext({
      window: sandboxWindow,
      navigator: {},
      document: {},
      URL,
      Promise,
      Date,
      RegExp,
      Array,
      Object,
      String,
    });
    vm.runInContext(script, ctx);

    const mqDark = sandboxWindow.matchMedia("(prefers-color-scheme: dark)");
    assert.equal(mqDark.matches, true);

    const changes = [];
    mqDark.addEventListener("change", (ev) => changes.push(ev.matches));

    // Host flips to light
    for (const fn of messageListeners) {
      fn({
        origin: "http://127.0.0.1:18789",
        source: parentRef,
        data: { type: "openclaw-hearth:host-theme", scheme: "light" },
      });
    }
    assert.equal(mqDark.matches, false);
    assert.deepEqual(changes, [false]);

    // Host flips back to dark
    for (const fn of messageListeners) {
      fn({
        origin: "http://127.0.0.1:18789",
        source: parentRef,
        data: { type: "openclaw-hearth:host-theme", scheme: "dark" },
      });
    }
    assert.equal(mqDark.matches, true);
    assert.deepEqual(changes, [false, true]);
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

  it("auto-syncs allowlist from /api/ui/apps, sandboxes external HTML, and blocks non-allowlisted origins", async () => {
    const externalSite = http.createServer((req, res) => {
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
      res.writeHead(404);
      res.end();
    });
    const externalOrigin = await listenServer(externalSite);
    const encodedExt = Buffer.from(externalOrigin, "utf8").toString("base64url");

    let currentApps = [
      {
        id: "ext-app",
        url: `${externalOrigin}/`,
        preview_url: `${externalOrigin}/`,
        widgets: [{ source: "embed", embed: { url: `${externalOrigin}/` } }],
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

    const sessions = new ProxySessionStore();
    const handler = createHearthProxyHandler(sessions);
    const proxyServer = http.createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    const proxyOrigin = await listenServer(proxyServer);

    try {
      const { proxyUrl } = sessions.mint(hearthUrl);
      const base = proxyUrl.replace(/\/$/, "");

      // Passive sync via GET /api/ui/apps populates allowlist automatically
      const appsRes = await httpRequest(`${proxyOrigin}${base}/api/ui/apps`);
      assert.equal(appsRes.status, 200);

      // Allowlisted external origin succeeds with strict sandbox CSP, ACAO: *, no Set-Cookie
      const extRes = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/`);
      assert.equal(extRes.status, 200);
      assert.equal(extRes.headers["access-control-allow-origin"], "*");
      assert.equal(extRes.headers["set-cookie"], undefined);
      assert.equal(extRes.headers["x-frame-options"], undefined);
      assert.match(String(extRes.headers["content-security-policy"]), /sandbox allow-scripts/);
      assert.ok(!String(extRes.headers["content-security-policy"]).includes("allow-same-origin"));
      assert.ok(extRes.body.includes(`href="${base}/__ext/${encodedExt}/app.css"`));
      assert.ok(extRes.body.includes(`<script src="${base}/__ext/${encodedExt}/__ext_bridge.js"></script>`));

      // CSS asset also rewritten
      const cssRes = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/app.css`);
      assert.equal(cssRes.status, 200);
      assert.ok(cssRes.body.includes(`url(${base}/__ext/${encodedExt}/bg.png)`));

      // POST on /__ext/ is rejected (read-only)
      const postRes = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/`, { method: "POST" });
      assert.equal(postRes.status, 405);

      // Non-allowlisted origin is rejected with 403
      const blockedEnc = Buffer.from("https://evil.example.com", "utf8").toString("base64url");
      const blockedRes = await httpRequest(`${proxyOrigin}${base}/__ext/${blockedEnc}/`);
      assert.equal(blockedRes.status, 403);

      // Removing app from /api/ui/apps automatically revokes it from allowlist
      currentApps = [];
      await httpRequest(`${proxyOrigin}${base}/api/ui/apps`);
      const revokedRes = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/`);
      assert.equal(revokedRes.status, 403);
    } finally {
      await closeServer(proxyServer);
      await closeServer(fakeHearth);
      await closeServer(externalSite);
    }
  });

  it("keeps every external embed request on the allowlisted host, redirects included", async () => {
    let externalOrigin = "";
    const externalSite = http.createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head></head><body>ext-ok</body></html>`);
        return;
      }
      if (req.url === "/r/self") {
        res.writeHead(302, { Location: "/" });
        res.end();
        return;
      }
      if (req.url === "/r/scheme") {
        // http.request would throw on this scheme; the proxy must refuse it first.
        res.writeHead(302, { Location: "ftp://127.0.0.1/x" });
        res.end();
        return;
      }
      if (req.url === "/r/port") {
        // Same host name on a port nobody allowlisted.
        res.writeHead(302, { Location: externalOrigin.replace(/:\d+$/, ":9") });
        res.end();
        return;
      }
      if (req.url === "/r/other") {
        res.writeHead(302, { Location: "http://evil.example/" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    externalOrigin = await listenServer(externalSite);
    const encodedExt = Buffer.from(externalOrigin, "utf8").toString("base64url");

    const fakeHearth = http.createServer((req, res) => {
      if (req.url === "/api/ui/apps") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            { id: "ext-app", url: `${externalOrigin}/`, widgets: [{ source: "embed", embed: { url: `${externalOrigin}/` } }] },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const hearthUrl = await listenServer(fakeHearth);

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

    try {
      const { proxyUrl } = sessions.mint(hearthUrl);
      const base = proxyUrl.replace(/\/$/, "");
      await httpRequest(`${proxyOrigin}${base}/api/ui/apps`);

      // A redirect back to the allowlisted origin is followed.
      const selfRes = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/r/self`, { timeoutMs: 5000 });
      assert.equal(selfRes.status, 200);
      assert.match(selfRes.body, /ext-ok/);

      // Any other scheme, port or host is refused before a connection is opened.
      for (const hop of ["scheme", "port", "other"]) {
        const res = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}/r/${hop}`, { timeoutMs: 5000 });
        assert.equal(res.status, 502, hop);
        assert.equal(JSON.parse(res.body).error.code, "redirect_blocked", hop);
      }

      // A network-path suffix under the embed is a path on the allowlisted host, nothing else.
      const slashed = await httpRequest(`${proxyOrigin}${base}/__ext/${encodedExt}//evil.example/`, {
        timeoutMs: 5000,
      });
      assert.equal(slashed.status, 404);
      assert.doesNotMatch(slashed.body, /evil\.example/);
    } finally {
      await closeServer(proxyServer);
      await closeServer(fakeHearth);
      await closeServer(externalSite);
    }
  });
});

describe("gateway feature operations through the OpenClaw SDK", () => {
  // The SDK validates every input and output against the contract (additionalProperties:
  // false), so exercising the real registration path proves the wire shape stays valid.
  async function loadPlugin({ configUrl = "", stateDir } = {}) {
    const plugin = (await import("../dist/index.js")).default;
    const actions = new Map();
    const api = {
      id: "hearth",
      pluginConfig: configUrl ? { url: configUrl } : {},
      runtime: { state: { resolveStateDir: () => stateDir } },
      registerHttpRoute() {},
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
    return { actions, invoke };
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
});
