import { normalizeLocaleTag } from "./i18n/index.js";

/** Palette keys the Control UI may hand to the embedded Hearth (Hearth's token names). */
export const HOST_TOKEN_KEYS = [
  "canvas",
  "card",
  "card-2",
  "menu",
  "line",
  "line-2",
  "track",
  "t1",
  "t2",
  "t3",
  "accent",
  "accent-soft",
  "on-accent",
  "ok",
  "warn",
  "bad",
] as const;

export type HostTokenKey = (typeof HOST_TOKEN_KEYS)[number];

export type HostColorScheme = "dark" | "light";

export interface BridgeScriptOptions {
  /**
   * Control UI language tag. When set, the embedded page reports it through
   * `navigator.language` / `navigator.languages` ahead of the browser's own list, so an
   * app that follows the browser language follows OpenClaw's UI language instead.
   */
  locale?: string;
  /**
   * Color scheme the Control UI is shown in. Delivered with the script — the frame is an
   * opaque-origin sandbox and cannot read its parent — so the first paint already matches.
   */
  scheme?: HostColorScheme;
  /** OpenClaw palette for the same purpose; later changes arrive by `postMessage`. */
  tokens?: Readonly<Record<string, string>>;
  /**
   * Non-URL write capability injected only into the main frame's closure (never placed in URLs,
   * subpage tokens, or external embeds). Attached as `X-OpenClaw-Hearth-Write` on writes.
   */
  writeToken?: string;
}

/** Keeps only palette keys and values that are safe to place in a CSS custom property. */
export function sanitizeHostTokens(
  input: unknown,
): Record<HostTokenKey, string> {
  const out: Partial<Record<HostTokenKey, string>> = {};
  if (!input || typeof input !== "object") return out as Record<HostTokenKey, string>;
  for (const key of HOST_TOKEN_KEYS) {
    const value = (input as Record<string, unknown>)[key];
    if (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 256 &&
      /^[A-Za-z0-9#(),.%\s/+*-]+$/.test(value) &&
      !/\b(?:url|var|attr|element|image|paint|src|import)\s*\(/i.test(value)
    ) {
      out[key] = value.trim();
    }
  }
  return out as Record<HostTokenKey, string>;
}

/**
 * Generates the bridge script injected into proxied Hearth HTML pages.
 *
 * The page runs in an opaque-origin sandbox (`sandbox` without `allow-same-origin`), which
 * is what keeps untrusted upstream content away from the Control UI's origin. The bridge
 * is the frame's only bridge to OpenClaw:
 *
 * 1. Prefix Hearth root-relative paths (/api/*, /w/*, /apps/*, /assets/*, etc.) with
 *    the active proxy session base (/_openclaw_hearth/s/<sid>) for fetch, EventSource,
 *    XMLHttpRequest, DOM src/href attributes, and window.open.
 * 2. Stand in for what a sandboxed frame cannot have: `navigator.serviceWorker` (reading
 *    it throws) and `localStorage` / `sessionStorage` (likewise), so Hearth's own code
 *    keeps working without touching OpenClaw Control UI's Service Worker or storage.
 * 3. Take the Control UI's color scheme and palette with the script and over
 *    `postMessage` — never by reading the parent document, which is cross-origin here.
 * 4. Rewrite LAN hosted app URLs when OpenClaw is proxying a remote Hearth instance.
 * 5. Report the Control UI language as the browser language so the page follows OpenClaw.
 * 6. Intercept Hearth Agent prompts (【Hearth 接入】 / 【Hearth 任务】 in Chinese,
 *    [Hearth Connect] / [Hearth Task] in English) copied via
 *    navigator.clipboard.write, navigator.clipboard.writeText, or execCommand("copy")
 *    while the user is activating the page, and post them to the parent OpenClaw Control
 *    UI so it opens a new chat with the prompt pre-filled.
 */
export function renderBridgeScript(
  sessionBase: string,
  targetOrigin: string,
  options: BridgeScriptOptions = {},
): string {
  const baseJson = JSON.stringify(sessionBase);
  const targetJson = JSON.stringify(targetOrigin);
  const hostLocale = normalizeLocaleTag(options.locale);
  const hostLocalesJson = JSON.stringify(hostLocale ? [hostLocale] : []);
  const schemeJson = JSON.stringify(options.scheme === "dark" || options.scheme === "light" ? options.scheme : "");
  const tokensJson = JSON.stringify(sanitizeHostTokens(options.tokens));
  const writeTokenJson = JSON.stringify(typeof options.writeToken === "string" ? options.writeToken : "");

  return `(function () {
  'use strict';
  if (window.__OPENCLAW_HEARTH_BRIDGE__) return;
  window.__OPENCLAW_HEARTH_BRIDGE__ = true;

  var BASE = ${baseJson};
  var TARGET_ORIGIN = ${targetJson};
  var HOST_LOCALES = ${hostLocalesJson};
  // The Control UI's scheme and palette travel with this script: the frame below is an
  // opaque-origin sandbox and must not (and cannot) read its parent's document.
  var HOST_SCHEME = ${schemeJson};
  var HOST_TOKENS = ${tokensJson};
  var WRITE_TOKEN = ${writeTokenJson};
  var WRITE_HEADER = 'X-OpenClaw-Hearth-Write';
  var TARGET_HOST = '';
  try {
    TARGET_HOST = new URL(TARGET_ORIGIN).hostname;
  } catch (_) {}
  // The origin of the page this script is served from, read from the URL rather than from
  // the document's origin: in the sandbox the document's origin is opaque, but every
  // proxied URL still lives on this one, and so does the parent that embeds it.
  var SELF_ORIGIN = '';
  try {
    SELF_ORIGIN = window.location.protocol + '//' + window.location.host;
  } catch (_) {}

  var HEARTH_PATH_RE = /^\\/(?:api(?:\\/|$|\\?)|w(?:\\/|$|\\?)|apps(?:\\/|$|\\?)|assets\\/|bark(?:\\/|$|\\?)|healthz(?:$|\\?)|logo\\.svg(?:$|\\?)|icon-\\d+[^/?]*|manifest\\.webmanifest(?:$|\\?)|sw\\.js(?:$|\\?))/;
  // Hearth labels its agent prompts by UI language: 【Hearth 接入】/【Hearth 任务】 in
  // Chinese, [Hearth Connect]/[Hearth Task] in English. Accept either bracket style.
  var PROMPT_RE = /^(?:【|\\[)\\s*Hearth\\s*(?:接入|任务|Connect|Task)\\s*(?:】|\\])/i;

  if (HOST_LOCALES.length) {
    try {
      var browserLocales = (navigator.languages && navigator.languages.length)
        ? navigator.languages
        : (navigator.language ? [navigator.language] : []);
      var reportedLocales = HOST_LOCALES.slice();
      for (var li = 0; li < browserLocales.length; li++) {
        if (reportedLocales.indexOf(browserLocales[li]) === -1) {
          reportedLocales.push(browserLocales[li]);
        }
      }
      Object.freeze(reportedLocales);
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        get: function () { return reportedLocales; },
      });
      Object.defineProperty(navigator, 'language', {
        configurable: true,
        get: function () { return reportedLocales[0]; },
      });
    } catch (_) {}
  }

  // 0a. localStorage / sessionStorage. A sandboxed frame has no storage at all: reading
  //     window.localStorage throws SecurityError. Where it does, install Storage-shaped
  //     objects backed by memory, so synchronous reads and writes keep working (for as
  //     long as the document lives). Real storage, where the browser provides it, is left alone.
  function createMemoryStorage() {
    var map = new Map();
    return {
      get length() { return map.size; },
      key: function (index) {
        var n = Number(index);
        if (!isFinite(n) || n < 0 || n >= map.size) return null;
        var keys = Array.from(map.keys());
        return keys[n];
      },
      getItem: function (key) {
        var k = String(key);
        return map.has(k) ? map.get(k) : null;
      },
      setItem: function (key, value) {
        map.set(String(key), String(value));
      },
      removeItem: function (key) {
        map.delete(String(key));
      },
      clear: function () {
        map.clear();
      },
    };
  }
  function installStorageShim(name) {
    var native;
    try {
      native = window[name];
    } catch (_) {
      native = undefined;
    }
    if (native !== undefined && native !== null) return false;
    var storage = createMemoryStorage();
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: function () { return storage; },
      });
      return true;
    } catch (_) {
      return false;
    }
  }
  try {
    installStorageShim('localStorage');
    installStorageShim('sessionStorage');
  } catch (_) {}

  function rewriteUrl(raw) {
    if (typeof raw !== 'string') {
      if (raw && typeof raw === 'object' && typeof raw.href === 'string') {
        var rewrittenObj = rewriteUrl(raw.href);
        return rewrittenObj === raw.href ? raw : rewrittenObj;
      }
      return raw;
    }
    if (!raw || raw.charAt(0) === '#') return raw;
    if (/^(?:data|blob|javascript|mailto|tel|about):/i.test(raw)) return raw;
    if (raw === BASE || raw.indexOf(BASE + '/') === 0) return raw;

    if (raw.charAt(0) === '/' && raw.charAt(1) !== '/') {
      if (HEARTH_PATH_RE.test(raw)) {
        return BASE + raw;
      }
      return raw;
    }

    if (/^https?:\\/\\//i.test(raw)) {
      try {
        var u = new URL(raw);
        if (u.origin === SELF_ORIGIN) {
          if (u.pathname === BASE || u.pathname.indexOf(BASE + '/') === 0) {
            return raw;
          }
          if (HEARTH_PATH_RE.test(u.pathname + u.search)) {
            return u.origin + BASE + u.pathname + u.search + u.hash;
          }
        }
      } catch (_) {}
    }
    return raw;
  }

  function encodeOrigin(origin) {
    try {
      return btoa(origin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    } catch (_) {
      return '';
    }
  }

  function rewriteIframeUrl(raw) {
    var rewritten = rewriteUrl(raw);
    if (rewritten !== raw) return rewritten;
    if (typeof raw !== 'string' || !/^https?:\\/\\//i.test(raw)) return raw;
    try {
      var u = new URL(raw);
      if (u.origin === SELF_ORIGIN) return raw;
      if (TARGET_HOST && u.protocol === 'http:') {
        var curHost = window.location.hostname;
        var curPort = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
        var targetPort = u.port || '80';
        if (u.hostname === curHost && TARGET_HOST !== curHost && targetPort !== curPort) {
          u.hostname = TARGET_HOST;
        }
      }
      var encoded = encodeOrigin(u.origin);
      if (!encoded) return raw;
      var schemeSeg = (hostScheme === 'dark' || hostScheme === 'light') ? hostScheme + '/' : '';
      return BASE + '/__ext/' + schemeSeg + encoded + u.pathname + u.search + u.hash;
    } catch (_) {
      return raw;
    }
  }

  function rewriteOpenUrl(raw) {
    if (typeof raw !== 'string' || !raw) return raw;
    var sameOriginRewritten = rewriteUrl(raw);
    if (sameOriginRewritten !== raw) return sameOriginRewritten;

    if (TARGET_HOST && /^http:\\/\\//i.test(raw)) {
      try {
        var u = new URL(raw);
        var curHost = window.location.hostname;
        var curPort = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
        var targetPort = u.port || '80';
        if (u.hostname === curHost && TARGET_HOST !== curHost && targetPort !== curPort) {
          u.hostname = TARGET_HOST;
          return u.href;
        }
      } catch (_) {}
    }
    return raw;
  }

  function isHearthProxyUrl(raw) {
    if (typeof raw !== 'string' || !raw) return false;
    try {
      var u = new URL(raw, SELF_ORIGIN);
      if (u.origin !== SELF_ORIGIN) return false;
      if (u.pathname === BASE) return true;
      if (u.pathname.indexOf(BASE + '/') !== 0) return false;
      if (u.pathname.indexOf(BASE + '/__ext/') === 0) return false;
      if (u.pathname.indexOf(BASE + '/w/') === 0) return false;
      if (u.pathname.indexOf(BASE + '/apps/') === 0) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function isWriteMethod(method) {
    if (typeof method !== 'string') return false;
    var upper = method.toUpperCase();
    return upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE';
  }

  function withWriteHeader(init, fallbackHeaders) {
    var nextInit = {};
    if (init && typeof init === 'object') {
      for (var k in init) {
        if (Object.prototype.hasOwnProperty.call(init, k)) {
          nextInit[k] = init[k];
        }
      }
    }
    if (typeof Headers !== 'undefined') {
      var headers = new Headers((init && init.headers) || fallbackHeaders || undefined);
      headers.set(WRITE_HEADER, WRITE_TOKEN);
      nextInit.headers = headers;
      return nextInit;
    }
    var map = {};
    var src = (init && init.headers) || fallbackHeaders;
    if (src && typeof src === 'object') {
      for (var hk in src) {
        if (Object.prototype.hasOwnProperty.call(src, hk)) {
          map[hk] = src[hk];
        }
      }
    }
    map[WRITE_HEADER] = WRITE_TOKEN;
    nextInit.headers = map;
    return nextInit;
  }

  var lastSessionExpiredAt = 0;
  function notifySessionExpired() {
    var now = Date.now();
    if (now - lastSessionExpiredAt < 3000) return;
    lastSessionExpiredAt = now;
    try {
      if (SELF_ORIGIN && window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: 'openclaw-hearth:session-expired' },
          SELF_ORIGIN
        );
      }
    } catch (_) {}
  }

  // 1. Wrap fetch
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var targetUrl = '';
      var method = (init && typeof init.method === 'string') ? init.method : 'GET';
      var reqHeaders;
      var promise;
      if (typeof input === 'string') {
        targetUrl = rewriteUrl(input);
        var strWrite = WRITE_TOKEN && targetUrl && isHearthProxyUrl(targetUrl) && isWriteMethod(method);
        promise = origFetch(targetUrl, strWrite ? withWriteHeader(init) : init);
      } else if (input instanceof URL) {
        targetUrl = rewriteUrl(input.href);
        var urlWrite = WRITE_TOKEN && targetUrl && isHearthProxyUrl(targetUrl) && isWriteMethod(method);
        promise = origFetch(targetUrl, urlWrite ? withWriteHeader(init) : init);
      } else if (typeof Request !== 'undefined' && input instanceof Request) {
        targetUrl = rewriteUrl(input.url);
        method = (init && typeof init.method === 'string') ? init.method : (input.method || 'GET');
        reqHeaders = input.headers;
        var reqWrite = WRITE_TOKEN && targetUrl && isHearthProxyUrl(targetUrl) && isWriteMethod(method);
        var reqInit = reqWrite ? withWriteHeader(init, reqHeaders) : init;
        if (targetUrl !== input.url) {
          promise = origFetch(new Request(targetUrl, input), reqInit);
        } else {
          promise = origFetch(input, reqInit);
        }
      } else {
        promise = origFetch(input, init);
      }
      if (targetUrl && isHearthProxyUrl(targetUrl) && promise && typeof promise.then === 'function') {
        return promise.then(function (res) {
          if (res && res.status === 401) {
            notifySessionExpired();
          }
          return res;
        });
      }
      return promise;
    };
  }

  // 2. Wrap EventSource
  if (typeof window.EventSource === 'function') {
    var OrigEventSource = window.EventSource;
    var PatchedEventSource = function (url, dict) {
      return new OrigEventSource(rewriteUrl(typeof url === 'string' ? url : String(url)), dict);
    };
    PatchedEventSource.prototype = OrigEventSource.prototype;
    PatchedEventSource.CONNECTING = OrigEventSource.CONNECTING;
    PatchedEventSource.OPEN = OrigEventSource.OPEN;
    PatchedEventSource.CLOSED = OrigEventSource.CLOSED;
    window.EventSource = PatchedEventSource;
  }

  // 3. Wrap XMLHttpRequest.open
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype && XMLHttpRequest.prototype.open) {
    var origXhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string') {
        args[1] = rewriteUrl(url);
      } else if (url instanceof URL) {
        args[1] = rewriteUrl(url.href);
      }
      var finalUrl = typeof args[1] === 'string' ? args[1] : '';
      this.__openclawHearthWrite = Boolean(
        WRITE_TOKEN && finalUrl && isHearthProxyUrl(finalUrl) && isWriteMethod(method)
      );
      if (finalUrl && isHearthProxyUrl(finalUrl) && !this.__openclawHearth401Bound && typeof this.addEventListener === 'function') {
        this.__openclawHearth401Bound = true;
        this.addEventListener('load', function () {
          if (this.status === 401) {
            notifySessionExpired();
          }
        });
      }
      return origXhrOpen.apply(this, args);
    };
    if (XMLHttpRequest.prototype.send) {
      var origXhrSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function () {
        if (this.__openclawHearthWrite && typeof this.setRequestHeader === 'function') {
          try {
            this.setRequestHeader(WRITE_HEADER, WRITE_TOKEN);
          } catch (_) {}
        }
        return origXhrSend.apply(this, arguments);
      };
    }
  }

  // 4. Wrap DOM src/href attributes and property setters
  var URL_TAGS = { IFRAME: 1, IMG: 1, SCRIPT: 1, LINK: 1, A: 1, SOURCE: 1 };
  if (typeof Element !== 'undefined' && Element.prototype && Element.prototype.setAttribute) {
    var origSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if (typeof name === 'string' && typeof value === 'string') {
        var lower = name.toLowerCase();
        if (lower === 'src' && this.tagName === 'IFRAME') {
          value = rewriteIframeUrl(value);
        } else if ((lower === 'src' || lower === 'href') && URL_TAGS[this.tagName]) {
          value = rewriteUrl(value);
        }
      }
      return origSetAttribute.call(this, name, value);
    };
  }

  function patchUrlProp(ctor, prop, rewriter) {
    if (!ctor || !ctor.prototype) return;
    var desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    if (!desc || !desc.set || !desc.configurable) return;
    Object.defineProperty(ctor.prototype, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (value) {
        desc.set.call(this, typeof value === 'string' ? rewriter(value) : value);
      },
    });
  }

  patchUrlProp(typeof HTMLIFrameElement !== 'undefined' ? HTMLIFrameElement : null, 'src', rewriteIframeUrl);
  patchUrlProp(typeof HTMLImageElement !== 'undefined' ? HTMLImageElement : null, 'src', rewriteUrl);
  patchUrlProp(typeof HTMLScriptElement !== 'undefined' ? HTMLScriptElement : null, 'src', rewriteUrl);
  patchUrlProp(typeof HTMLLinkElement !== 'undefined' ? HTMLLinkElement : null, 'href', rewriteUrl);
  patchUrlProp(typeof HTMLAnchorElement !== 'undefined' ? HTMLAnchorElement : null, 'href', rewriteUrl);

  // 5. Wrap window.open
  if (typeof window.open === 'function') {
    var origOpen = window.open.bind(window);
    window.open = function (url, target, features) {
      var nextUrl = typeof url === 'string' ? rewriteOpenUrl(url) : url;
      var nextFeatures = typeof features === 'string' ? features : '';
      if (typeof nextUrl === 'string' && /^https?:\\/\\//i.test(nextUrl)) {
        try {
          if (new URL(nextUrl).origin !== SELF_ORIGIN && nextFeatures.indexOf('noreferrer') === -1) {
            nextFeatures = nextFeatures ? nextFeatures + ',noopener,noreferrer' : 'noopener,noreferrer';
          }
        } catch (_) {}
      }
      return origOpen(nextUrl, target, nextFeatures);
    };
  }

  // 6. Service Worker. In the sandbox navigator.serviceWorker is unreadable — the
  //    getter itself throws SecurityError — and Hearth's notification code reads it without
  //    a guard. Replace the property with an inert container: listeners can be added, a
  //    registration can be asked for, and nothing is ever registered, so Hearth's /sw.js
  //    can never take over a scope on the OpenClaw Control UI origin.
  function fakeRegistration() {
    return {
      scope: SELF_ORIGIN + BASE + '/',
      active: null,
      installing: null,
      waiting: null,
      update: function () { return Promise.resolve(); },
      unregister: function () { return Promise.resolve(false); },
      addEventListener: function () {},
      removeEventListener: function () {},
      pushManager: {
        getSubscription: function () { return Promise.resolve(null); },
        permissionState: function () { return Promise.resolve('denied'); },
        subscribe: function () { return Promise.reject(new Error('Push notifications are not available here')); },
      },
    };
  }
  try {
    var nativeServiceWorker;
    try {
      nativeServiceWorker = navigator.serviceWorker;
    } catch (_) {
      nativeServiceWorker = undefined;
    }
    if (nativeServiceWorker && typeof nativeServiceWorker === 'object') {
      // A frame that does have a Service Worker container keeps it; only registration is
      // refused, as before.
      if (typeof nativeServiceWorker.register === 'function') {
        nativeServiceWorker.register = function () { return Promise.resolve(fakeRegistration()); };
      }
    } else {
      var swListeners = {};
      var resolveReady;
      var ready = new Promise(function (resolve) { resolveReady = resolve; });
      var stubContainer = {
        controller: null,
        onmessage: null,
        oncontrollerchange: null,
        ready: ready,
        addEventListener: function (type, listener) {
          swListeners[type] = swListeners[type] || [];
          swListeners[type].push(listener);
        },
        removeEventListener: function (type, listener) {
          var list = swListeners[type];
          if (!list) return;
          var index = list.indexOf(listener);
          if (index !== -1) list.splice(index, 1);
        },
        dispatchEvent: function () { return true; },
        startMessages: function () {},
        register: function () {
          var registration = fakeRegistration();
          resolveReady(registration);
          return Promise.resolve(registration);
        },
        getRegistration: function () { return Promise.resolve(null); },
        getRegistrations: function () { return Promise.resolve([]); },
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        enumerable: true,
        get: function () { return stubContainer; },
      });
    }
  } catch (_) {}

  // 7. Sync prefers-color-scheme & OpenClaw host palette tokens so Hearth's "跟随系统" (system)
  // mode follows OpenClaw's light/dark mode AND adopts OpenClaw's active appearance palette.
  // Both arrive with this script for the first paint; later changes arrive by message.
  function sanitizeTokens(input) {
    var out = {};
    if (!input || typeof input !== 'object') return out;
    for (var key in input) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      var val = input[key];
      if (!/^[a-z0-9-]{1,32}$/.test(key)) continue;
      if (typeof val !== 'string' || !val || val.length > 256) continue;
      if (/[;{}<>\\\\'"]/.test(val)) continue;
      out[key] = val;
    }
    return out;
  }
  var hostScheme = HOST_SCHEME;
  var hostTokens = HOST_TOKENS;
  var schemeMqls = [];

  function applyHostPaletteStyle() {
    if (!hostScheme || !hostTokens || typeof document === 'undefined' || !document.createElement) return;
    var lines = [];
    for (var key in hostTokens) {
      var val = hostTokens[key];
      if (!val || typeof val !== 'string') continue;
      if (/[;{}]/.test(val)) continue;
      lines.push('--' + key + ':' + val + ' !important;');
    }
    if (!lines.length) return;
    var selector = ':root:not([data-mode]),:root[data-mode="' + hostScheme + '"]';
    var cssText = selector + '{' + lines.join('') + '}';
    var styleEl = document.getElementById && document.getElementById('__openclaw_hearth_host_palette__');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = '__openclaw_hearth_host_palette__';
      var target = document.head || document.documentElement;
      if (target && target.appendChild) target.appendChild(styleEl);
    }
    if (styleEl) styleEl.textContent = cssText;
  }

  applyHostPaletteStyle();

  if (typeof window.matchMedia === 'function') {
    var origMatchMedia = window.matchMedia.bind(window);
    var SCHEME_QUERY_RE = /^\\s*\\(\\s*prefers-color-scheme\\s*:\\s*(dark|light)\\s*\\)\\s*$/i;

    function computeMatches(want, nativeMql) {
      if (hostScheme === 'dark' || hostScheme === 'light') {
        return hostScheme === want;
      }
      return Boolean(nativeMql && nativeMql.matches);
    }

    function notifySchemeChange() {
      for (var i = 0; i < schemeMqls.length; i++) {
        var entry = schemeMqls[i];
        var next = computeMatches(entry.want, entry.nativeMql);
        if (next === entry.lastMatches) continue;
        entry.lastMatches = next;
        var ev;
        try {
          ev = typeof MediaQueryListEvent === 'function'
            ? new MediaQueryListEvent('change', { matches: next, media: entry.media })
            : { type: 'change', matches: next, media: entry.media };
        } catch (_) {
          ev = { type: 'change', matches: next, media: entry.media };
        }
        if (typeof entry.proxy.onchange === 'function') {
          try { entry.proxy.onchange(ev); } catch (_) {}
        }
        var copy = entry.listeners.slice();
        for (var j = 0; j < copy.length; j++) {
          try {
            var fn = copy[j];
            if (typeof fn === 'function') fn(ev);
            else if (fn && typeof fn.handleEvent === 'function') fn.handleEvent(ev);
          } catch (_) {}
        }
      }
    }

    window.matchMedia = function (query) {
      var nativeMql = origMatchMedia(query);
      var m = typeof query === 'string' ? SCHEME_QUERY_RE.exec(query) : null;
      if (!m) return nativeMql;

      var want = m[1].toLowerCase();
      var entry = {
        want: want,
        media: query,
        nativeMql: nativeMql,
        lastMatches: computeMatches(want, nativeMql),
        listeners: [],
        proxy: null,
      };

      var proxy = {
        get media() { return entry.media; },
        get matches() { return computeMatches(entry.want, entry.nativeMql); },
        onchange: null,
        addEventListener: function (type, listener) {
          if (type === 'change' && listener && entry.listeners.indexOf(listener) === -1) {
            entry.listeners.push(listener);
          }
        },
        removeEventListener: function (type, listener) {
          if (type !== 'change') return;
          var idx = entry.listeners.indexOf(listener);
          if (idx !== -1) entry.listeners.splice(idx, 1);
        },
        addListener: function (listener) {
          if (listener && entry.listeners.indexOf(listener) === -1) {
            entry.listeners.push(listener);
          }
        },
        removeListener: function (listener) {
          var idx = entry.listeners.indexOf(listener);
          if (idx !== -1) entry.listeners.splice(idx, 1);
        },
        dispatchEvent: function () { return true; },
      };
      entry.proxy = proxy;
      schemeMqls.push(entry);

      if (nativeMql && typeof nativeMql.addEventListener === 'function') {
        nativeMql.addEventListener('change', function () {
          if (!hostScheme) notifySchemeChange();
        });
      }
      return proxy;
    };

    if (typeof window.addEventListener === 'function') {
      // Theme updates from the Control UI. The parent is trusted by identity (it is the
      // window that embeds this frame) and by origin (the origin this page is served from);
      // a message from anywhere else is not the Control UI's.
      window.addEventListener('message', function (event) {
        if (!event || !SELF_ORIGIN || event.origin !== SELF_ORIGIN) return;
        if (event.source !== window.parent) return;
        var data = event.data;
        if (!data || typeof data !== 'object' || data.type !== 'openclaw-hearth:host-theme') return;
        var schemeChanged = false;
        if (data.scheme === 'dark' || data.scheme === 'light') {
          if (hostScheme !== data.scheme) {
            hostScheme = data.scheme;
            schemeChanged = true;
          }
        }
        if (data.tokens && typeof data.tokens === 'object') {
          var tokens = sanitizeTokens(data.tokens);
          var hasTokens = false;
          for (var key in tokens) { if (Object.prototype.hasOwnProperty.call(tokens, key)) { hasTokens = true; break; } }
          if (hasTokens) hostTokens = tokens;
        }
        applyHostPaletteStyle();
        if (schemeChanged) {
          notifySchemeChange();
          // Also refresh any mounted /__ext/ external embed iframes so their rendered
          // CSS & matchMedia color scheme stays in lockstep with CropFrame's bands.
          try {
            if (typeof document !== 'undefined' && document.querySelectorAll && (hostScheme === 'dark' || hostScheme === 'light')) {
              var frames = document.querySelectorAll('iframe');
              var extPrefix = BASE + '/__ext/';
              for (var fi = 0; fi < frames.length; fi++) {
                var curSrc = frames[fi].getAttribute('src') || '';
                if (curSrc.indexOf(extPrefix) !== 0) continue;
                var rest = curSrc.slice(extPrefix.length);
                var stripped = rest.replace(/^(?:dark|light|auto)\\//, '');
                var nextSrc = extPrefix + hostScheme + '/' + stripped;
                if (nextSrc !== curSrc) {
                  frames[fi].setAttribute('src', nextSrc);
                }
              }
            }
          } catch (_) {}
        }
      });
    }
  }

  // 8. Intercept Hearth Agent Prompt copies and forward to parent OpenClaw Control UI.
  //    Only while the user is activating the page: a page that hands OpenClaw a prompt on
  //    its own, without a click, is not something the user asked for. The check is taken
  //    when the copy API is entered — inside the click's activation — because the prompt
  //    text itself may only arrive later, after Hearth has fetched it.
  var lastPromptText = '';
  var lastPromptAt = 0;

  function userIsActive() {
    try {
      return Boolean(navigator.userActivation && navigator.userActivation.isActive === true);
    } catch (_) {
      return false;
    }
  }

  function notifyPrompt(text, activated) {
    if (!activated) return false;
    if (typeof text !== 'string') return false;
    var trimmed = text.trim();
    if (!trimmed || !PROMPT_RE.test(trimmed)) return false;
    var now = Date.now();
    if (trimmed === lastPromptText && now - lastPromptAt < 1000) return true;
    lastPromptText = trimmed;
    lastPromptAt = now;
    try {
      if (SELF_ORIGIN && window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: 'openclaw-hearth:open-prompt', prompt: text },
          SELF_ORIGIN
        );
        return true;
      }
    } catch (_) {}
    return false;
  }

  try {
    var cb = navigator.clipboard;
    if (cb) {
      if (typeof cb.writeText === 'function') {
        var origWriteText = cb.writeText.bind(cb);
        var wrappedWriteText = function (text) {
          var activated = userIsActive();
          if (notifyPrompt(text, activated)) {
            return Promise.resolve();
          }
          return origWriteText(text);
        };
        try {
          cb.writeText = wrappedWriteText;
        } catch (_) {
          if (typeof Clipboard !== 'undefined' && Clipboard.prototype) {
            Object.defineProperty(Clipboard.prototype, 'writeText', {
              configurable: true,
              writable: true,
              value: wrappedWriteText,
            });
          }
        }
      }
      if (typeof cb.write === 'function') {
        var origWrite = cb.write.bind(cb);
        var wrappedWrite = function (items) {
          var activated = userIsActive();
          if (!items || !items.length) {
            return origWrite(items);
          }
          var first = items[0];
          if (first && typeof first.getType === 'function') {
            return Promise.resolve()
              .then(function () { return first.getType('text/plain'); })
              .then(function (blob) { return blob && typeof blob.text === 'function' ? blob.text() : ''; })
              .then(function (text) {
                if (text && notifyPrompt(text, activated)) {
                  return undefined;
                }
                return origWrite(items);
              })
              .catch(function () {
                return origWrite(items);
              });
          }
          return origWrite(items);
        };
        try {
          cb.write = wrappedWrite;
        } catch (_) {
          if (typeof Clipboard !== 'undefined' && Clipboard.prototype) {
            Object.defineProperty(Clipboard.prototype, 'write', {
              configurable: true,
              writable: true,
              value: wrappedWrite,
            });
          }
        }
      }
    }
  } catch (_) {}

  if (typeof document.execCommand === 'function') {
    var origExecCommand = document.execCommand.bind(document);
    document.execCommand = function (commandId) {
      if (typeof commandId === 'string' && commandId.toLowerCase() === 'copy') {
        var activated = userIsActive();
        var copied = '';
        try {
          var active = document.activeElement;
          if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') && typeof active.value === 'string') {
            var start = typeof active.selectionStart === 'number' ? active.selectionStart : 0;
            var end = typeof active.selectionEnd === 'number' ? active.selectionEnd : active.value.length;
            copied = end > start ? active.value.slice(start, end) : active.value;
          } else if (window.getSelection) {
            copied = String(window.getSelection() || '');
          }
        } catch (_) {}
        if (copied && notifyPrompt(copied, activated)) {
          return true;
        }
      }
      return origExecCommand.apply(document, arguments);
    };
  }
})();
`;
}

/**
 * Generates the read-only bridge script injected into official builtin pages (`/apps/<id>/`).
 *
 * Deliberately carries NO session id, NO write token, NO clipboard interception, and NO
 * prompt-handoff messaging. It only keeps root-relative `/w/`, `/apps/`, and `/api/` paths
 * inside the page's read-only capability route and keeps sandboxed storage/theme working.
 */
export function renderReadonlyBridgeScript(
  roBase: string,
  options: Omit<BridgeScriptOptions, "writeToken"> = {},
): string {
  const baseJson = JSON.stringify(roBase);
  const hostLocale = normalizeLocaleTag(options.locale);
  const hostLocalesJson = JSON.stringify(hostLocale ? [hostLocale] : []);
  const schemeJson = JSON.stringify(options.scheme === "dark" || options.scheme === "light" ? options.scheme : "");
  const tokensJson = JSON.stringify(sanitizeHostTokens(options.tokens));

  return `(function () {
  'use strict';
  if (window.__OPENCLAW_HEARTH_RO_BRIDGE__) return;
  window.__OPENCLAW_HEARTH_RO_BRIDGE__ = true;

  var RO_BASE = ${baseJson};
  var HOST_LOCALES = ${hostLocalesJson};
  var HOST_SCHEME = ${schemeJson};
  var HOST_TOKENS = ${tokensJson};
  var RO_PATH_RE = /^\\/(?:w|apps|api)\\//;

  if (HOST_LOCALES.length) {
    try {
      var browserLocales = (navigator.languages && navigator.languages.length)
        ? navigator.languages
        : (navigator.language ? [navigator.language] : []);
      var reportedLocales = HOST_LOCALES.slice();
      for (var li = 0; li < browserLocales.length; li++) {
        if (reportedLocales.indexOf(browserLocales[li]) === -1) {
          reportedLocales.push(browserLocales[li]);
        }
      }
      Object.freeze(reportedLocales);
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        get: function () { return reportedLocales; },
      });
      Object.defineProperty(navigator, 'language', {
        configurable: true,
        get: function () { return reportedLocales[0]; },
      });
    } catch (_) {}
  }

  function createMemoryStorage() {
    var map = new Map();
    return {
      get length() { return map.size; },
      key: function (index) {
        var n = Number(index);
        if (!isFinite(n) || n < 0 || n >= map.size) return null;
        return Array.from(map.keys())[n];
      },
      getItem: function (key) {
        var k = String(key);
        return map.has(k) ? map.get(k) : null;
      },
      setItem: function (key, value) { map.set(String(key), String(value)); },
      removeItem: function (key) { map.delete(String(key)); },
      clear: function () { map.clear(); },
    };
  }
  function installStorageShim(name) {
    var native;
    try { native = window[name]; } catch (_) { native = undefined; }
    if (native !== undefined && native !== null) return;
    var storage = createMemoryStorage();
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: function () { return storage; },
      });
    } catch (_) {}
  }
  try {
    installStorageShim('localStorage');
    installStorageShim('sessionStorage');
  } catch (_) {}

  function rewrite(raw) {
    if (typeof raw !== 'string') return raw;
    if (!raw || raw.charAt(0) === '#') return raw;
    if (raw === RO_BASE || raw.indexOf(RO_BASE + '/') === 0) return raw;
    if (raw.charAt(0) === '/' && raw.charAt(1) !== '/' && RO_PATH_RE.test(raw)) {
      return RO_BASE + raw;
    }
    return raw;
  }

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      if (typeof input === 'string') return origFetch(rewrite(input), init);
      if (input instanceof URL) return origFetch(rewrite(input.href), init);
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
      else if (url instanceof URL) args[1] = rewrite(url.href);
      return origOpen.apply(this, args);
    };
  }

  var URL_TAGS = { IMG: 1, SCRIPT: 1, LINK: 1, A: 1 };
  if (typeof Element !== 'undefined' && Element.prototype && Element.prototype.setAttribute) {
    var origSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if (typeof name === 'string' && typeof value === 'string') {
        var lower = name.toLowerCase();
        if ((lower === 'src' || lower === 'href') && URL_TAGS[this.tagName]) {
          value = rewrite(value);
        }
      }
      return origSetAttribute.call(this, name, value);
    };
  }

  function patchUrlProp(ctor, prop) {
    if (!ctor || !ctor.prototype) return;
    var desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    if (!desc || !desc.set || !desc.configurable) return;
    Object.defineProperty(ctor.prototype, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (value) {
        desc.set.call(this, typeof value === 'string' ? rewrite(value) : value);
      },
    });
  }
  patchUrlProp(typeof HTMLAnchorElement !== 'undefined' ? HTMLAnchorElement : null, 'href');
  patchUrlProp(typeof HTMLLinkElement !== 'undefined' ? HTMLLinkElement : null, 'href');
  patchUrlProp(typeof HTMLScriptElement !== 'undefined' ? HTMLScriptElement : null, 'src');
  patchUrlProp(typeof HTMLImageElement !== 'undefined' ? HTMLImageElement : null, 'src');

  if (HOST_SCHEME && HOST_TOKENS && typeof document !== 'undefined' && document.createElement) {
    var lines = [];
    for (var key in HOST_TOKENS) {
      if (!Object.prototype.hasOwnProperty.call(HOST_TOKENS, key)) continue;
      var val = HOST_TOKENS[key];
      if (!val || typeof val !== 'string' || /[;{}]/.test(val)) continue;
      lines.push('--' + key + ':' + val + ' !important;');
    }
    if (lines.length) {
      var selector = ':root:not([data-mode]),:root[data-mode="' + HOST_SCHEME + '"]';
      var styleEl = document.getElementById && document.getElementById('__openclaw_hearth_host_palette__');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = '__openclaw_hearth_host_palette__';
        var target = document.head || document.documentElement;
        if (target && target.appendChild) target.appendChild(styleEl);
      }
      if (styleEl) styleEl.textContent = selector + '{' + lines.join('') + '}';
    }
  }

  if (HOST_SCHEME && typeof window.matchMedia === 'function') {
    var origMatchMedia = window.matchMedia.bind(window);
    var SCHEME_RE = /^\\s*\\(\\s*prefers-color-scheme\\s*:\\s*(dark|light)\\s*\\)\\s*$/i;
    window.matchMedia = function (query) {
      var m = typeof query === 'string' ? SCHEME_RE.exec(query) : null;
      if (!m) return origMatchMedia(query);
      return {
        media: query,
        matches: m[1].toLowerCase() === HOST_SCHEME,
        onchange: null,
        addEventListener: function () {},
        removeEventListener: function () {},
        addListener: function () {},
        removeListener: function () {},
        dispatchEvent: function () { return true; },
      };
    };
  }
})();
`;
}
