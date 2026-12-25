/**
 * Mounts the real Control UI bundle in a minimal DOM (linkedom) against a fake OpenClaw
 * host, to verify the i18n behaviour that has no unit-level seam:
 *   - the page follows the host language and switches instantly on a live language change,
 *   - gateway error codes are rendered (and re-rendered) in the user's language,
 *   - the proxy session is bound to the host language and re-minted when it changes.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { parseHTML } from "linkedom";

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hearth-control-ui-"));
await build({
  entryPoints: [fileURLToPath(new URL("../src/control-ui.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  loader: { ".css": "empty" },
  outfile: path.join(bundleDir, "control-ui.js"),
  logLevel: "silent",
});

after(() => {
  fs.rmSync(bundleDir, { recursive: true, force: true });
});

// A DOM just complete enough for the plugin: linkedom plus the bits it leaves out.
const { window, document } = parseHTML(
  "<!doctype html><html><head></head><body><main id='host'></main></body></html>",
);
window.location = {
  origin: "http://127.0.0.1:18789",
  protocol: "http:",
  hostname: "127.0.0.1",
  port: "18789",
  pathname: "/",
  search: "",
  href: "http://127.0.0.1:18789/",
};
window.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 16);
window.cancelAnimationFrame = (id) => clearTimeout(id);
// linkedom exposes its DOM classes through the window's prototype chain, not as own
// properties, and browser code references them as bare globals.
for (const name of Object.getOwnPropertyNames(window)) {
  if (!(name in globalThis)) {
    globalThis[name] = window[name];
  }
}
for (const name of [
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLIFrameElement",
  "HTMLImageElement",
  "HTMLScriptElement",
  "HTMLLinkElement",
  "HTMLAnchorElement",
  "Node",
  "DocumentFragment",
  "Event",
  "CustomEvent",
]) {
  if (!(name in globalThis) && window[name] !== undefined) {
    globalThis[name] = window[name];
  }
}
globalThis.window = window;
globalThis.document = document;

const { default: plugin } = await import(pathToFileURL(path.join(bundleDir, "control-ui.js")).href);

/** Lets pending promises, timers and animation frames settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

function text(selector, scope = document) {
  const el = scope.querySelector(selector);
  return el ? el.textContent : null;
}

function createFakeHost({ locale = "en" } = {}) {
  const listeners = new Set();
  const contributions = { pages: [], navigation: [], actions: [] };
  const calls = [];
  let responder = () => ({ ok: false, error: "no responder" });
  const host = {
    apiVersion: 1,
    pluginId: "hearth",
    signal: new AbortController().signal,
    basePath: "",
    locale,
    redact: (value) => value,
    invalidations: 0,
    connection: { connected: true, canRead: true, canWrite: true, canGrant: false, canAdmin: false },
    components: {},
    async request(method, params = {}) {
      if (method === "plugins.sessionAction") {
        calls.push({ actionId: params.actionId, payload: params.payload });
        return responder(params.actionId, params.payload);
      }
      if (method === "sessions.create") return { key: "agent:main" };
      throw new Error(`unexpected request: ${method}`);
    },
    onEvent: () => () => {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sessions: {
      rows: [],
      selectedKey: "",
      normalizeKey: (key) => key,
      refresh: async () => {},
      observe: () => ({ refresh: async () => {}, dispose() {} }),
      open() {},
      create: async () => "agent:main",
      patch: async () => {},
    },
    agents: { rows: [], selectedId: null, defaultId: null, scopeId: null, select() {}, setScope() {}, refresh: async () => {} },
    navigation: { openPage() {}, pageHref: () => "" },
    ui: {
      showToast() {},
      invalidate: () => {
        host.invalidations += 1;
      },
      registerPage: (page) => (contributions.pages.push(page), () => {}),
      registerNavigation: (item) => (contributions.navigation.push(item), () => {}),
      pinNavigation() {},
      unpinNavigation() {},
      isNavigationPinned: () => false,
      registerPanel: () => () => {},
      openPanel() {},
      registerAction: (action) => (contributions.actions.push(action), () => {}),
      registerAccessory: () => () => {},
      registerWidget: () => () => {},
      registerInlineView: () => () => {},
      registerNoticeView: () => () => {},
      registerReplacement: () => () => {},
      selectReplacement() {},
    },
  };
  return {
    host,
    contributions,
    calls,
    respond: (fn) => {
      responder = fn;
    },
    notify: () => {
      for (const listener of [...listeners]) listener();
    },
  };
}

function notConfigured(locale) {
  return {
    ok: false,
    state: "not_configured",
    proxyUrl: "",
    targetUrl: "",
    source: "none",
    configuredUrl: "",
    version: "",
    displayName: "",
    hostname: "",
    error: "",
    locale,
    probedLocal: true,
  };
}

function connected(locale) {
  return {
    ok: true,
    state: "connected",
    proxyUrl: `/_openclaw_hearth/s/sid-${locale || "none"}/`,
    targetUrl: "http://127.0.0.1:7700",
    source: "auto-local",
    configuredUrl: "",
    version: "v0.1.0",
    displayName: "Home screen",
    hostname: "nas",
    error: "",
    locale,
    probedLocal: true,
  };
}

function unreachable(url, locale) {
  return {
    ok: false,
    state: "unreachable",
    proxyUrl: "",
    targetUrl: url,
    source: "none",
    configuredUrl: url,
    version: "",
    displayName: "",
    hostname: "",
    error: `Could not reach ${url} (Connection refused)`,
    errorInfo: { code: "probe.unreachable", params: { url }, cause: { code: "net.refused" } },
    locale,
    probedLocal: false,
  };
}

async function mountPage(fake) {
  const dispose = plugin.activate(fake.host);
  const page = fake.contributions.pages.find((candidate) => candidate.id === "hearth");
  assert.ok(page, "plugin registers the hearth page");
  const container = document.getElementById("host");
  const view = page.mount(container, {
    host: fake.host,
    signal: fake.host.signal,
    presented: true,
    props: {},
  });
  await settle();
  const root = container.querySelector(".openclaw-hearth-page");
  return { dispose, view, root };
}

async function typeInto(input, value) {
  input.value = value;
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

async function submit(form) {
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();
}

describe("Control UI follows the host language", () => {
  it("renders onboarding in the host language and switches instantly on a live language change", async () => {
    const fake = createFakeHost({ locale: "zh-CN" });
    fake.respond((actionId, payload) =>
      actionId === "mint_session"
        ? { ok: true, result: notConfigured(payload.locale) }
        : { ok: false, error: `unexpected ${actionId}` },
    );
    const { dispose, root } = await mountPage(fake);

    assert.equal(root.lang, "zh-CN");
    assert.equal(text("h1", root), "连接或安装 Hearth");
    const [nav] = fake.contributions.navigation;
    assert.deepEqual(
      nav.actions.map((action) => action.label),
      ["刷新 Hearth", "连接设置…"],
    );
    // The gateway is told where this Control UI is served from and how it looks, for the
    // embedded (sandboxed) Hearth; the details are checked in the sandbox test below.
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].actionId, "mint_session");
    assert.equal(fake.calls[0].payload.locale, "zh-CN");
    assert.ok(fake.calls[0].payload.client, "the mint request carries the client context");

    // An empty address is rejected locally, in the current language, without a gateway call.
    await typeInto(root.querySelector(".openclaw-hearth-input"), "   ");
    await submit(root.querySelector("form"));
    assert.match(text(".openclaw-hearth-error", root), /请输入 Hearth 地址/);
    assert.equal(fake.calls.length, 1);

    // A failed connect shows the gateway's error code in the current language.
    fake.respond((actionId, payload) =>
      actionId === "mint_session"
        ? { ok: true, result: notConfigured(payload.locale) }
        : { ok: true, result: unreachable(payload.url, payload.locale) },
    );
    await typeInto(root.querySelector(".openclaw-hearth-input"), "http://nas:7700");
    await submit(root.querySelector("form"));
    assert.equal(fake.calls.at(-1).actionId, "connect");
    const { client, ...connectRest } = fake.calls.at(-1).payload;
    assert.deepEqual(connectRest, { url: "http://nas:7700", locale: "zh-CN" });
    assert.ok(client, "a connect request carries the client context too");
    assert.equal(text(".openclaw-hearth-error", root), "无法连接 http://nas:7700（连接被拒绝）");

    // Live switch to Traditional Chinese: page, form contents, failure reason and sidebar.
    fake.host.locale = "zh-TW";
    const invalidationsBefore = fake.host.invalidations;
    fake.notify();
    await settle();
    assert.ok(fake.host.invalidations > invalidationsBefore, "host contributions are invalidated");
    assert.equal(root.lang, "zh-TW");
    assert.equal(text("h1", root), "連線或安裝 Hearth");
    assert.equal(root.querySelector(".openclaw-hearth-input").value, "http://nas:7700");
    assert.equal(text(".openclaw-hearth-error", root), "無法連線到 http://nas:7700（連線遭拒）");
    assert.equal(nav.actions[0].label, "重新整理 Hearth");
    assert.equal(nav.actions[1].label, "連線設定…");

    // And to English, which also carries any OpenClaw locale the plugin has no catalog for.
    fake.host.locale = "en";
    fake.notify();
    await settle();
    assert.equal(root.lang, "en");
    assert.equal(text("h1", root), "Connect or Install Hearth");
    assert.equal(text(".openclaw-hearth-error", root), "Could not reach http://nas:7700 (Connection refused)");
    assert.equal(nav.actions[0].label, "Reload Hearth");
    fake.host.locale = "ja-JP";
    fake.notify();
    await settle();
    assert.equal(root.lang, "en");

    dispose();
  });

  it("binds the proxy session to the host language and re-mints it when the language changes", async () => {
    const fake = createFakeHost({ locale: "en" });
    fake.respond((actionId, payload) =>
      actionId === "mint_session"
        ? { ok: true, result: connected(payload.locale) }
        : { ok: false, error: `unexpected ${actionId}` },
    );
    const { dispose, view } = await mountPage(fake);
    const [nav] = fake.contributions.navigation;

    const firstFrame = document.querySelector("iframe.openclaw-hearth-frame");
    assert.ok(firstFrame, "embedded Hearth frame is mounted");
    assert.ok(firstFrame.getAttribute("src").endsWith("/s/sid-en/"));
    assert.equal(fake.calls.at(-1).actionId, "mint_session");
    assert.equal(fake.calls.at(-1).payload.locale, "en");

    // Connection settings dialog follows the language too.
    nav.actions.find((action) => action.id === "connection").run();
    assert.equal(text(".openclaw-hearth-modal h2"), "Hearth Connection Settings");

    fake.host.locale = "zh-TW";
    fake.notify();
    await settle();
    const mints = fake.calls.filter((call) => call.actionId === "mint_session");
    assert.equal(mints.length, 2, "a language change re-mints the session");
    assert.equal(mints[1].payload.locale, "zh-TW");
    const secondFrame = document.querySelector("iframe.openclaw-hearth-frame");
    assert.ok(secondFrame && secondFrame !== firstFrame, "the frame is replaced");
    assert.ok(secondFrame.getAttribute("src").endsWith("/s/sid-zh-TW/"));
    assert.equal(text(".openclaw-hearth-modal h2"), "Hearth 連線設定");

    // Unrelated host notifications do not re-mint.
    fake.notify();
    await settle();
    assert.equal(fake.calls.filter((call) => call.actionId === "mint_session").length, 2);

    view?.dispose?.();
    dispose();
  });

  it("embeds Hearth in an opaque-origin sandbox and trusts only messages from that frame", async () => {
    const fake = createFakeHost({ locale: "en" });
    fake.respond((actionId, payload) =>
      actionId === "mint_session"
        ? { ok: true, result: connected(payload.locale) }
        : { ok: false, error: `unexpected ${actionId}` },
    );
    const opened = [];
    fake.host.sessions.open = (args) => opened.push(args);
    const { dispose } = await mountPage(fake);

    const frame = document.querySelector("iframe.openclaw-hearth-frame");
    assert.ok(frame, "embedded Hearth frame is mounted");

    // Sandboxed, and without allow-same-origin: the frame's origin is opaque, so upstream
    // content never runs with the Control UI's origin.
    const sandboxTokens = (frame.getAttribute("sandbox") ?? "").split(/\s+/).filter(Boolean);
    assert.ok(sandboxTokens.includes("allow-scripts"));
    assert.ok(sandboxTokens.includes("allow-forms"));
    assert.ok(sandboxTokens.includes("allow-popups"));
    assert.ok(!sandboxTokens.includes("allow-same-origin"));
    assert.equal(frame.getAttribute("allow"), "clipboard-write");
    assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");

    // What the gateway was told about this Control UI.
    const mint = fake.calls.find((call) => call.actionId === "mint_session");
    assert.equal(mint.payload.client.origin, "http://127.0.0.1:18789");
    assert.ok(["dark", "light"].includes(mint.payload.client.scheme));
    assert.equal(typeof mint.payload.client.tokens, "object");

    // Theme messages go to the frame with target "*": its origin is opaque ("null"), so a
    // concrete origin would never match and the message would be dropped.
    const posted = [];
    const frameWindow = { postMessage(message, targetOrigin) { posted.push({ message, targetOrigin }); } };
    Object.defineProperty(frame, "contentWindow", { value: frameWindow, configurable: true });
    frame.dispatchEvent(new window.Event("load"));
    await settle();
    assert.ok(posted.length >= 1);
    for (const { message, targetOrigin } of posted) {
      assert.equal(targetOrigin, "*");
      assert.equal(message.type, "openclaw-hearth:host-theme");
      assert.deepEqual(Object.keys(message).sort(), ["scheme", "tokens", "type"]);
    }

    // Messages coming back: only the opaque origin "null", only from the embedded frame,
    // only well-formed prompts.
    const deliver = (fields) => {
      const event = new window.Event("message");
      Object.assign(event, fields);
      window.dispatchEvent(event);
      return settle();
    };
    const prompt = { type: "openclaw-hearth:open-prompt", prompt: "【Hearth 任务】make a widget" };

    // A real origin is not the sandboxed frame, whatever it claims to be.
    await deliver({ origin: "http://127.0.0.1:18789", source: frameWindow, data: prompt });
    // The right origin, but another window.
    await deliver({ origin: "null", source: {}, data: prompt });
    // The right sender, but malformed.
    await deliver({ origin: "null", source: frameWindow, data: { ...prompt, prompt: 42 } });
    await deliver({ origin: "null", source: frameWindow, data: { ...prompt, prompt: "   " } });
    await deliver({ origin: "null", source: frameWindow, data: { ...prompt, prompt: "x".repeat(200_001) } });
    await deliver({ origin: "null", source: frameWindow, data: "openclaw-hearth:open-prompt" });
    await deliver({ origin: "null", source: frameWindow, data: null });
    assert.deepEqual(opened, [], "nothing above reaches OpenClaw");

    // The embedded Hearth, handing over a prompt: a new conversation is opened for it.
    await deliver({ origin: "null", source: frameWindow, data: prompt });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].sessionKey, "agent:main");

    dispose();
  });
});
