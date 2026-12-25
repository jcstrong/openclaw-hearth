import { normalizeLocaleTag } from "./i18n/index.js";

export interface BridgeScriptOptions {
  /**
   * Control UI language tag. When set, the embedded page reports it through
   * `navigator.language` / `navigator.languages` ahead of the browser's own list, so an
   * app that follows the browser language follows OpenClaw's UI language instead.
   */
  locale?: string;
}

/**
 * Generates the same-origin bridge script injected into proxied Hearth HTML pages.
 *
 * Responsibilities:
 * 1. Prefix Hearth root-relative paths (/api/*, /w/*, /apps/*, /assets/*, etc.) with
 *    the active proxy session base (/_openclaw_hearth/s/<sid>) for fetch, EventSource,
 *    XMLHttpRequest, DOM src/href attributes, and window.open.
 * 2. Guard navigator.serviceWorker.register inside the embedded frame so Hearth's
 *    /sw.js does not replace OpenClaw Control UI's root Service Worker.
 * 3. Rewrite LAN hosted app URLs when OpenClaw is proxying a remote Hearth instance.
 * 4. Report the Control UI language as the browser language so the page follows OpenClaw.
 * 5. Intercept Hearth Agent prompts (【Hearth 接入】 / 【Hearth 任务】 in Chinese,
 *    [Hearth Connect] / [Hearth Task] in English) copied via
 *    navigator.clipboard.write, navigator.clipboard.writeText, or execCommand("copy")
 *    and post them to the parent OpenClaw Control UI so it opens a new chat with the
 *    prompt pre-filled.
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

  return `(function () {
  'use strict';
  if (window.__OPENCLAW_HEARTH_BRIDGE__) return;
  window.__OPENCLAW_HEARTH_BRIDGE__ = true;

  var BASE = ${baseJson};
  var TARGET_ORIGIN = ${targetJson};
  var HOST_LOCALES = ${hostLocalesJson};
  var TARGET_HOST = '';
  try {
    TARGET_HOST = new URL(TARGET_ORIGIN).hostname;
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
        if (u.origin === window.location.origin) {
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
      if (u.origin === window.location.origin) return raw;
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
      var u = new URL(raw, window.location.origin);
      if (u.origin !== window.location.origin) return false;
      if (u.pathname === BASE) return true;
      if (u.pathname.indexOf(BASE + '/') !== 0) return false;
      return u.pathname.indexOf(BASE + '/__ext/') !== 0;
    } catch (_) {
      return false;
    }
  }

  var lastSessionExpiredAt = 0;
  function notifySessionExpired() {
    var now = Date.now();
    if (now - lastSessionExpiredAt < 3000) return;
    lastSessionExpiredAt = now;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: 'openclaw-hearth:session-expired' },
          window.location.origin
        );
      }
    } catch (_) {}
  }

  // 1. Wrap fetch
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var targetUrl = '';
      var promise;
      if (typeof input === 'string') {
        targetUrl = rewriteUrl(input);
        promise = origFetch(targetUrl, init);
      } else if (input instanceof URL) {
        targetUrl = rewriteUrl(input.href);
        promise = origFetch(targetUrl, init);
      } else if (typeof Request !== 'undefined' && input instanceof Request) {
        targetUrl = rewriteUrl(input.url);
        if (targetUrl !== input.url) {
          promise = origFetch(new Request(targetUrl, input), init);
        } else {
          promise = origFetch(input, init);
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
          if (new URL(nextUrl).origin !== window.location.origin && nextFeatures.indexOf('noreferrer') === -1) {
            nextFeatures = nextFeatures ? nextFeatures + ',noopener,noreferrer' : 'noopener,noreferrer';
          }
        } catch (_) {}
      }
      return origOpen(nextUrl, target, nextFeatures);
    };
  }

  // 6. Prevent Hearth's /sw.js from overriding OpenClaw Control UI's root Service Worker
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = function () {
        return Promise.resolve({
          scope: window.location.origin + BASE + '/',
          active: null,
          installing: null,
          waiting: null,
          update: function () { return Promise.resolve(); },
          unregister: function () { return Promise.resolve(false); },
          addEventListener: function () {},
          removeEventListener: function () {},
        });
      };
    }
  } catch (_) {}

  // 7. Sync prefers-color-scheme & OpenClaw host palette tokens so Hearth's "跟随系统" (system)
  // mode follows OpenClaw's light/dark mode AND adopts OpenClaw's active appearance palette.
  function readParentTheme() {
    var out = { scheme: null, tokens: null };
    try {
      if (window.parent && window.parent !== window && window.parent.document) {
        var el = window.parent.document.documentElement;
        if (el) {
          var ds = el.dataset || {};
          var v = ds.themeMode || ds.themeResolved || (el.style && el.style.colorScheme) || '';
          if (v === 'dark' || v === 'light') out.scheme = v;
          if (typeof window.parent.getComputedStyle === 'function') {
            var cs = window.parent.getComputedStyle(el);
            var pick = function () {
              for (var i = 0; i < arguments.length; i++) {
                var val = cs.getPropertyValue(arguments[i]);
                if (val && val.trim()) return val.trim();
              }
              return '';
            };
            var tokens = {
              canvas: pick('--bg-content', '--bg'),
              card: pick('--card', '--bg-elevated'),
              'card-2': pick('--bg-muted', '--bg-hover', '--panel'),
              menu: pick('--bg-elevated', '--card'),
              line: pick('--border'),
              'line-2': pick('--border-strong', '--border-hover'),
              track: pick('--bg-muted'),
              t1: pick('--text-strong', '--text'),
              t2: pick('--muted', '--muted-foreground'),
              t3: pick('--text-tertiary', '--muted'),
              accent: pick('--accent'),
              'accent-soft': pick('--accent-subtle', '--accent-muted'),
              'on-accent': pick('--accent-foreground'),
              ok: pick('--ok'),
              warn: pick('--warn'),
              bad: pick('--danger', '--error'),
            };
            var hasAny = false;
            for (var k in tokens) {
              if (tokens[k]) { hasAny = true; break; }
            }
            if (hasAny) out.tokens = tokens;
          }
        }
      }
    } catch (_) {}
    return out;
  }

  var initialHostTheme = readParentTheme();
  var hostScheme = initialHostTheme.scheme;
  var hostTokens = initialHostTheme.tokens;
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
      window.addEventListener('message', function (event) {
        if (!event || event.origin !== window.location.origin) return;
        if (event.source !== window.parent) return;
        var data = event.data;
        if (!data || data.type !== 'openclaw-hearth:host-theme') return;
        var schemeChanged = false;
        if (data.scheme === 'dark' || data.scheme === 'light') {
          if (hostScheme !== data.scheme) {
            hostScheme = data.scheme;
            schemeChanged = true;
          }
        }
        if (data.tokens && typeof data.tokens === 'object') {
          hostTokens = data.tokens;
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

  // 8. Intercept Hearth Agent Prompt copies and forward to parent OpenClaw Control UI
  var lastPromptText = '';
  var lastPromptAt = 0;

  function notifyPrompt(text) {
    if (typeof text !== 'string') return false;
    var trimmed = text.trim();
    if (!trimmed || !PROMPT_RE.test(trimmed)) return false;
    var now = Date.now();
    if (trimmed === lastPromptText && now - lastPromptAt < 1000) return true;
    lastPromptText = trimmed;
    lastPromptAt = now;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: 'openclaw-hearth:open-prompt', prompt: text },
          window.location.origin,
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
          if (notifyPrompt(text)) {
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
          if (!items || !items.length) {
            return origWrite(items);
          }
          var first = items[0];
          if (first && typeof first.getType === 'function') {
            return Promise.resolve()
              .then(function () { return first.getType('text/plain'); })
              .then(function (blob) { return blob && typeof blob.text === 'function' ? blob.text() : ''; })
              .then(function (text) {
                if (text && notifyPrompt(text)) {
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
        if (copied && notifyPrompt(copied)) {
          return true;
        }
      }
      return origExecCommand.apply(document, arguments);
    };
  }
})();
`;
}
