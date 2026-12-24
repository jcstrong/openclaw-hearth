import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import vm from "node:vm";
import zlib from "node:zlib";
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
  rewriteBuiltinAppHtml,
  rewriteExternalCss,
  rewriteExternalHtml,
  rewriteMainHtml,
  rewriteWidgetText,
} from "../dist/proxy.js";
import { renderBridgeScript } from "../dist/bridge-script.js";
import { createTranslator, formatMessage, MESSAGES, resolveHearthLocale } from "../dist/i18n.js";
import { DEFAULT_KEEP_ALIVE_TTL_MS, WarmSessionCache } from "../dist/keep-alive.js";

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
        path: `${u.pathname}${u.search}`,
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
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("connection normalization, probing, and persistence", () => {
  it("normalizes bare host:port and rejects unsafe schemes or credentials", () => {
    assert.equal(normalizeHearthUrl("127.0.0.1:7700/"), "http://127.0.0.1:7700");
    assert.equal(normalizeHearthUrl("https://nas.ts.net:8443/some/path"), "https://nas.ts.net:8443");
    assert.throws(() => normalizeHearthUrl(""), /请输入/);
    assert.throws(() => normalizeHearthUrl("ftp://127.0.0.1:7700"), /仅支持/);
    assert.throws(() => normalizeHearthUrl("http://user:pass@127.0.0.1:7700"), /用户名或密码/);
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
      assert.match(badProbe.error, /不是正式版 Hearth/);

      const okProbe = await probeHearth(hearthUrl);
      assert.equal(okProbe.ok, true);
      assert.equal(okProbe.version, "v0.1.0");
      assert.equal(okProbe.hostname, "homelab");
      assert.equal(okProbe.displayName, "My Homelab");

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
      });
      assert.equal(fallback.state, "unreachable");
      assert.equal(fallback.source, "config");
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

  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      if (req.url === "/") {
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
    const unauth = await httpRequest(`${proxyOrigin}/_openclaw_hearth/`);
    assert.equal(unauth.status, 401);

    const { proxyUrl } = sessions.mint(upstreamUrl);
    const base = proxyUrl.replace(/\/$/, "");

    const mainRes = await httpRequest(`${proxyOrigin}${proxyUrl}`);
    assert.equal(mainRes.status, 200);
    assert.equal(mainRes.headers["referrer-policy"], "no-referrer");
    assert.ok(mainRes.body.includes(`<script src="${base}/__bridge.js"></script>`));
    assert.ok(mainRes.body.includes(`href="${base}/assets/app.css"`));

    const bridgeRes = await httpRequest(`${proxyOrigin}${base}/__bridge.js`);
    assert.equal(bridgeRes.status, 200);
    assert.match(String(bridgeRes.headers["content-type"]), /javascript/);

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

describe("Control UI i18n", () => {
  it("resolves zh and en locales from host locale", () => {
    assert.equal(resolveHearthLocale("zh-CN"), "zh");
    assert.equal(resolveHearthLocale("zh_TW"), "zh");
    assert.equal(resolveHearthLocale("zh"), "zh");
    assert.equal(resolveHearthLocale("en-US"), "en");
    assert.equal(resolveHearthLocale("ja"), "en");
  });

  it("keeps zh and en message catalogs complete and interpolates params", () => {
    const zhKeys = Object.keys(MESSAGES.zh).sort();
    const enKeys = Object.keys(MESSAGES.en).sort();
    assert.deepEqual(zhKeys, enKeys);
    for (const key of zhKeys) {
      assert.ok(MESSAGES.zh[key].trim().length > 0, `empty zh key: ${key}`);
      assert.ok(MESSAGES.en[key].trim().length > 0, `empty en key: ${key}`);
    }

    assert.match(
      formatMessage("zh", "onboarding.subUnreachable", { url: "http://10.0.0.5:7700" }),
      /10\.0\.0\.5:7700/,
    );
    assert.match(
      formatMessage("en", "chat.copiedFallback", { detail: "boom" }),
      /boom/,
    );

    let currentLocale = "en-US";
    const t = createTranslator(() => currentLocale);
    assert.equal(t("nav.reload"), "Reload Hearth");
    currentLocale = "zh-CN";
    assert.equal(t("nav.reload"), "刷新 Hearth");
  });
});
