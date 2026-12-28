import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import zlib from "node:zlib";
import {
  HOST_TOKEN_KEYS,
  renderBridgeScript,
  renderReadonlyBridgeScript,
  sanitizeHostTokens,
  type HostColorScheme,
  type HostTokenKey,
} from "./bridge-script.js";
import {
  describeNetworkError,
  extractExternalOriginsFromApps,
  fetchHearthExternalOrigins,
} from "./connection.js";
import {
  DEFAULT_LOCALE,
  negotiateAcceptLanguage,
  renderErrorInfo,
  resolveHearthLocale,
  type ErrorInfo,
  type HearthLocale,
} from "./i18n/index.js";

export const PROXY_ROUTE_PREFIX = "/_openclaw_hearth";
export const WRITE_TOKEN_HEADER = "x-openclaw-hearth-write";
/** Where widgets and official builtin pages live under their own read-only tokens. */
export const SUBPAGE_ROUTE_PREFIX = `${PROXY_ROUTE_PREFIX}/w`;

const SESSION_PATH_RE = /^\/_openclaw_hearth\/s\/([a-f0-9]{32})(\/.*)?$/;
const EXT_PATH_RE = /^\/__ext\/(?:(dark|light|auto)\/)?([A-Za-z0-9_-]{4,256})(\/.*)?$/;
/** Where an external embed lives once it holds its own token: no Hearth session in the URL. */
const EXT_ROUTE_PREFIX = `${PROXY_ROUTE_PREFIX}/x`;
const EXT_TOKEN_PATH_RE = /^\/_openclaw_hearth\/x\/([a-f0-9]{32})(?:\/(dark|light|auto))?(\/.*)?$/;
const SUBPAGE_TOKEN_PATH_RE = /^\/_openclaw_hearth\/w\/([a-f0-9]{32})(\/.*)?$/;
const SESSION_IDLE_TTL_MS = 6 * 60 * 60 * 1000;
const SESSION_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWLIST_REFRESH_COOLDOWN_MS = 3000;
/** Absolute lifetime of an external-embed token, however active the page using it is. */
const EXTERNAL_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
/** Absolute lifetime of a widget/builtin read-only token, however active the page using it is. */
const SUBPAGE_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const MAX_REWRITE_BYTES = 8 * 1024 * 1024;
/** Decoded (content-encoding removed) body the proxy holds for one response. */
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
/** Body the proxy produces for one response after rewriting. */
const MAX_REWRITTEN_BYTES = 16 * 1024 * 1024;
/** Whole budget for reading, decoding and rewriting one upstream response. */
const DEFAULT_REWRITE_DEADLINE_MS = 10_000;
/**
 * Compressed upstream responses decoded at the same time. The proxy asks for uncompressed
 * responses wherever it rewrites, so a compressed body is the exception; the gate is one a
 * hostile upstream pays, not the home screen's own assets.
 */
const DEFAULT_MAX_CONCURRENT_DECODES = 4;
/** Idle limit for an ordinary upstream request (connect, headers, body). */
const DEFAULT_UPSTREAM_TIMEOUT_MS = 12_000;
/**
 * Idle limit for a `text/event-stream` response once its headers arrived. Hearth beats
 * every 25 s, so this is three missed beats: a dead upstream is noticed, a live one never
 * trips it.
 */
const DEFAULT_SSE_IDLE_TIMEOUT_MS = 90_000;
const EXT_SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";
/**
 * Sandbox of the embedded Hearth document itself, sent as a CSP directive as well as set on
 * the iframe: it also holds when the proxy URL is opened as a top-level page. Scripts,
 * forms, downloads, modals and popups are allowed; `allow-same-origin` is deliberately
 * absent, so the document's origin is opaque and upstream content never runs with the
 * Control UI's origin, storage or credentials.
 */
const EMBED_SANDBOX_DIRECTIVE =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";
/** Directives the proxy decides for the embed; an upstream value is replaced, not merged. */
const EMBED_OWNED_DIRECTIVE_RE =
  /^(?:frame-ancestors|upgrade-insecure-requests|block-all-mixed-content)\b/i;
/** Request headers a preflight may ask for on behalf of the embedded frame. */
const PREFLIGHT_READONLY_HEADERS = [
  "accept",
  "accept-language",
  "cache-control",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "last-event-id",
  "pragma",
  "range",
  "x-hearth-locale",
];
const PREFLIGHT_MAIN_HEADERS = [
  ...PREFLIGHT_READONLY_HEADERS,
  "content-type",
  WRITE_TOKEN_HEADER,
];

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

/**
 * Request headers a client may send through to Hearth. An allow-list rather than a
 * strip-list: cookies, `authorization`, gateway credentials (`x-openclaw-*`), forwarding
 * metadata and `sec-fetch-*` never reach the upstream, and a header that does not exist
 * today cannot leak by omission. Headers a proxy must set itself (host, origin,
 * sec-fetch-site, accept-encoding when rewriting) are assigned after this list is applied.
 */
const FORWARDED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-type",
  "content-length",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "last-event-id",
  "pragma",
  "range",
  "user-agent",
  "x-hearth-locale",
]);

/**
 * Response headers an upstream may send back through the proxy. An explicit allow-list
 * rather than a strip-list: origin-affecting browser controls (`Clear-Site-Data`,
 * `Set-Cookie`, `Strict-Transport-Security`, `Alt-Svc`, `WWW-Authenticate`, `NEL`,
 * `Report-To`, `Reporting-Endpoints`, `Service-Worker-Allowed`, `Permissions-Policy`,
 * `Document-Policy`, `Origin-Agent-Cluster`, `Cross-Origin-*`, `X-Frame-Options`,
 * `Refresh`, etc.) are never forwarded to the Gateway origin through any proxy branch.
 */
const FORWARDED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "accept-ranges",
  "age",
  "allow",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-length",
  "content-range",
  "content-type",
  "date",
  "etag",
  "expires",
  "last-modified",
  "pragma",
  "retry-after",
  "vary",
]);

interface CopySafeHeadersOptions {
  dropLengthAndEncoding: boolean;
  opaqueOrigin?: boolean;
  csp?: string | null;
  /** Only for Hearth-origin routes (main / readonly subpage), never external embeds. */
  allowHearthKeyState?: boolean;
  /** Optional safe CORS origin echo for non-opaque same-host requests on the main route. */
  sameHostOriginEcho?: {
    incomingOrigin: string;
    upstreamOrigin: string;
    hostHeader: string | string[] | undefined;
  };
}

/**
 * Copies only allow-listed upstream response headers onto `res` and enforces consistent
 * security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and
 * optional `Content-Security-Policy`) across all proxy routes.
 */
function copySafeUpstreamHeaders(
  upstreamHeaders: IncomingMessage["headers"],
  res: ServerResponse,
  opts: CopySafeHeadersOptions,
): void {
  let hasHearthKeyState = false;
  for (const [k, v] of Object.entries(upstreamHeaders)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (opts.allowHearthKeyState && lower === "x-hearth-key-state") {
      res.setHeader("X-Hearth-Key-State", v);
      hasHearthKeyState = true;
      continue;
    }
    if (
      opts.sameHostOriginEcho &&
      !opts.opaqueOrigin &&
      lower === "access-control-allow-origin" &&
      typeof v === "string" &&
      opts.sameHostOriginEcho.incomingOrigin &&
      v === opts.sameHostOriginEcho.upstreamOrigin &&
      isSameHostOrigin(opts.sameHostOriginEcho.incomingOrigin, opts.sameHostOriginEcho.hostHeader)
    ) {
      res.setHeader("Access-Control-Allow-Origin", opts.sameHostOriginEcho.incomingOrigin);
      continue;
    }
    if (!FORWARDED_RESPONSE_HEADERS.has(lower)) continue;
    if (opts.dropLengthAndEncoding && (lower === "content-length" || lower === "content-encoding")) {
      continue;
    }
    if (opts.opaqueOrigin && lower === "vary") {
      res.setHeader("Vary", withVary(v, "Origin"));
      continue;
    }
    res.setHeader(k, v);
  }
  if (hasHearthKeyState) {
    res.setHeader("Access-Control-Expose-Headers", "X-Hearth-Key-State");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (opts.csp) {
    res.setHeader("Content-Security-Policy", opts.csp);
  }
}

/** What the Control UI reported about itself when the session was minted. */
export interface ClientContext {
  /** http(s) origin the Control UI is served from ("" when it did not say). */
  origin: string;
  scheme: HostColorScheme | "";
  tokens: Partial<Record<HostTokenKey, string>>;
}

interface ProxySession {
  sid: string;
  /** Non-URL write capability injected only into the main frame's `__bridge.js` closure. */
  writeToken: string;
  targetUrl: string;
  /**
   * Origin of `targetUrl` as minted ("" when it is not an http(s) origin). Every proxied
   * request must resolve to exactly this origin; a mismatch is refused.
   */
  targetOrigin: string;
  /** Control UI language tag ("" when unknown); forwarded to Hearth as X-Hearth-Locale. */
  locale: string;
  /** Control UI origin, scheme and palette, rendered into the embed's CSP and bridge script. */
  client: ClientContext;
  createdAt: number;
  lastUsedAt: number;
  allowedExternalOrigins: Set<string>;
  lastAllowlistRefreshAt: number;
}

export interface ProxyHandlerOptions {
  /** Idle timeout for ordinary upstream requests, in milliseconds. */
  upstreamTimeoutMs?: number;
  /** Idle timeout for `text/event-stream` upstream responses, in milliseconds. */
  sseIdleTimeoutMs?: number;
  /** Whole budget for reading, decoding and rewriting one upstream response, in milliseconds. */
  rewriteDeadlineMs?: number;
  /** Compressed upstream responses decoded at the same time. */
  maxConcurrentDecodes?: number;
}

/** The http(s) origin of `targetUrl`, or "" when it is not one. */
function originOf(targetUrl: string): string {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : "";
  } catch {
    return "";
  }
}

/** Header names nominated by `Connection` (RFC 9110 §7.6.1), which are hop-by-hop too. */
function connectionNominees(headers: IncomingMessage["headers"]): Set<string> {
  const nominees = new Set<string>();
  for (const value of [headers.connection ?? []].flat()) {
    for (const token of String(value).split(",")) {
      const name = token.trim().toLowerCase();
      if (name) nominees.add(name);
    }
  }
  return nominees;
}

/**
 * True when a request path below a session base could be read as a network-path
 * reference, i.e. as naming another host than the session's upstream.
 *
 * `new URL("//host/x", base)` resolves to `http://host/x`, and for special schemes the
 * URL parser treats `\` as `/`, so `/\host/x` and `\/host/x` do the same. Any path that
 * starts with `//`, `/\`, `\/` or `\` can therefore send the proxy to another host.
 * Percent-encoded forms (`/%2f/`, `/%5c`) become the same thing in an upstream that
 * decodes before routing, so the path is decoded — repeatedly, to catch double encoding —
 * and every form is checked. A path that cannot be decoded is treated as ambiguous.
 */
const AMBIGUOUS_PATH_PREFIX_RE = /^(?:\/[\\/]|\\)/;

export function isAmbiguousProxyPath(restPath: string): boolean {
  let candidate = restPath;
  for (let round = 0; round < 4; round++) {
    if (AMBIGUOUS_PATH_PREFIX_RE.test(candidate)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      return true;
    }
    if (decoded === candidate) break;
    candidate = decoded;
  }
  return AMBIGUOUS_PATH_PREFIX_RE.test(candidate);
}

const ORIGIN_LIKE_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#]+$/i;
const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d{1,5})?$/i;

/**
 * Validates the client context an authenticated Control UI sent with a mint request. Only
 * an http(s) origin, a known scheme and known palette keys with plain CSS color values
 * are kept: everything here ends up in a response header or the bridge script.
 */
export function sanitizeClientContext(input: unknown): ClientContext {
  const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  let origin = "";
  if (typeof rec.origin === "string" && rec.origin.length <= 300 && ORIGIN_LIKE_RE.test(rec.origin)) {
    try {
      const parsed = new URL(rec.origin);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password &&
        parsed.origin === rec.origin
      ) {
        origin = parsed.origin;
      }
    } catch {
      // Not an origin
    }
  }
  return {
    origin,
    scheme: rec.scheme === "dark" || rec.scheme === "light" ? rec.scheme : "",
    tokens: sanitizeHostTokens(rec.tokens),
  };
}

/**
 * The Content-Security-Policy of an embedded Hearth document: the upstream's own policy,
 * with the proxy's sandbox in front of it and `'self'` spelled out.
 *
 * The document's origin is opaque, and in an opaque-origin document `'self'` does not
 * match every directive in every engine — WebKit applies it to scripts and styles but not
 * to `connect-src`, which would leave the embed unable to call its own API — so `'self'`
 * is widened by the explicit origins the document is actually served from.
 * `frame-ancestors` and scheme-upgrade directives are the proxy's to decide. The proxy's
 * `sandbox` is always set, and an upstream `sandbox` directive is kept as well: a policy
 * with two applies the restrictions of both, so the result is never looser than either.
 */
export function composeEmbedCsp(
  upstreamCsp: string | string[] | undefined,
  selfOrigins: readonly string[],
): string {
  const policies = Array.isArray(upstreamCsp) ? upstreamCsp : upstreamCsp ? [upstreamCsp] : [];
  const directives = policies
    .flatMap((policy) => policy.split(";"))
    .map((directive) => directive.trim())
    .filter((directive) => directive && !EMBED_OWNED_DIRECTIVE_RE.test(directive));
  const spelledOut = ["'self'", ...selfOrigins].join(" ");
  const rewritten = selfOrigins.length
    ? directives.map((directive) => directive.replace(/'self'/gi, spelledOut))
    : directives;
  return [EMBED_SANDBOX_DIRECTIVE, ...rewritten].join("; ");
}

/** Origins a request's `Host` header names, for spelling out `'self'` when nothing better is known. */
function hostHeaderOrigins(hostHeader: string | undefined): string[] {
  const host = String(hostHeader ?? "").trim();
  return host && HOST_HEADER_RE.test(host) ? [`http://${host}`, `https://${host}`] : [];
}

/** `Vary` value with `token` added, keeping whatever the upstream already varies on. */
function withVary(value: string | string[], token: string): string {
  const tokens = (Array.isArray(value) ? value.join(",") : String(value))
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!tokens.some((entry) => entry.toLowerCase() === token.toLowerCase())) tokens.push(token);
  return tokens.join(", ");
}

/**
 * Whether a response a browser will parse as a document that can carry script: HTML, but
 * also SVG (an app icon can be one), XHTML and XML — and anything unlabelled, which a
 * browser sniffs. Opened as a page or a popup, such a response must never run with the
 * gateway's origin, so it gets the sandbox whether or not it is the embedded document.
 */
export function isScriptableDocumentType(contentType: string | undefined): boolean {
  const mime = String(contentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return (
    mime === "" ||
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    mime === "image/svg+xml" ||
    mime === "application/xml" ||
    mime === "text/xml"
  );
}

/**
 * An external embed's own capability. A page from another origin that Hearth embeds is never
 * given the Hearth session: it gets a token that is bound to one origin, read-only, expires on
 * its own, and lives and dies with the session it was issued under.
 */
interface ExternalEmbedToken {
  sid: string;
  origin: string;
  createdAt: number;
}

export type SubpageScope = "widget" | "builtin";

/**
 * A read-only capability for Hearth widgets (`/w/*`) or official builtin pages (`/apps/<id>/`).
 * Neither holds the main session id or write token, and each is restricted to an explicit allowlist.
 */
interface SubpageToken {
  sid: string;
  scope: SubpageScope;
  createdAt: number;
}

export class ProxySessionStore {
  private readonly sessions = new Map<string, ProxySession>();
  private readonly externalTokens = new Map<string, ExternalEmbedToken>();
  private readonly subpageTokens = new Map<string, SubpageToken>();
  private readonly activeStreams = new Set<() => void>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  trackStream(close: () => void): () => void {
    this.activeStreams.add(close);
    return () => {
      this.activeStreams.delete(close);
    };
  }

  mint(
    targetUrl: string,
    initialExternalOrigins: string[] = [],
    locale: string = "",
    client: ClientContext = { origin: "", scheme: "", tokens: {} },
  ): { sid: string; proxyUrl: string; writeToken: string } {
    this.prune();
    const sid = crypto.randomBytes(16).toString("hex");
    const writeToken = crypto.randomBytes(16).toString("hex");
    const now = this.now();
    this.sessions.set(sid, {
      sid,
      writeToken,
      targetUrl,
      targetOrigin: originOf(targetUrl),
      locale,
      client,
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
        this.deleteSession(oldestKey);
      }
    }
    return {
      sid,
      proxyUrl: `${PROXY_ROUTE_PREFIX}/s/${sid}/`,
      writeToken,
    };
  }

  updateAllowedExternalOrigins(sid: string, origins: string[]): void {
    const sess = this.sessions.get(sid);
    if (!sess) return;
    sess.allowedExternalOrigins = new Set(origins);
    sess.lastAllowlistRefreshAt = this.now();
    // An origin Hearth no longer embeds loses its tokens with its place on the board.
    for (const [token, cap] of this.externalTokens) {
      if (cap.sid === sid && !sess.allowedExternalOrigins.has(cap.origin)) {
        this.externalTokens.delete(token);
      }
    }
  }

  isExternalOriginAllowed(sid: string, origin: string): boolean {
    const sess = this.sessions.get(sid);
    if (!sess) return false;
    return sess.allowedExternalOrigins.has(origin);
  }

  canRefreshAllowlist(sid: string): boolean {
    const sess = this.sessions.get(sid);
    if (!sess) return false;
    return this.now() - sess.lastAllowlistRefreshAt >= ALLOWLIST_REFRESH_COOLDOWN_MS;
  }

  get(sid: string, options: { touch?: boolean } = {}): ProxySession | null {
    const sess = this.sessions.get(sid);
    if (!sess) return null;
    const now = this.now();
    if (now - sess.lastUsedAt > SESSION_IDLE_TTL_MS || now - sess.createdAt >= SESSION_MAX_TTL_MS) {
      this.deleteSession(sid);
      return null;
    }
    if (options.touch !== false) {
      sess.lastUsedAt = now;
    }
    return sess;
  }

  /**
   * The external-embed capability for `origin` under a live session: the token already issued
   * for that origin while it is fresh, else a new one. Null when the session is gone.
   */
  externalToken(sid: string, origin: string): string | null {
    if (!this.sessions.has(sid)) return null;
    for (const [token, cap] of this.externalTokens) {
      if (cap.sid === sid && cap.origin === origin) {
        if (this.now() - cap.createdAt < EXTERNAL_TOKEN_TTL_MS) return token;
        this.externalTokens.delete(token);
      }
    }
    const token = crypto.randomBytes(16).toString("hex");
    this.externalTokens.set(token, { sid, origin, createdAt: this.now() });
    return token;
  }

  /** The live session and the one origin an external-embed token opens; null when it is none. */
  resolveExternalToken(token: string): { sess: ProxySession; origin: string } | null {
    const cap = this.externalTokens.get(token);
    if (!cap) return null;
    if (this.now() - cap.createdAt >= EXTERNAL_TOKEN_TTL_MS) {
      this.externalTokens.delete(token);
      return null;
    }
    const sess = this.get(cap.sid, { touch: false });
    if (!sess) {
      this.deleteExternalTokens(cap.sid);
      return null;
    }
    return { sess, origin: cap.origin };
  }

  /**
   * The read-only capability for a Hearth subpage scope (`widget` or `builtin`) under a live
   * session. Reused while fresh; null when the parent session is gone.
   */
  subpageToken(sid: string, scope: SubpageScope): string | null {
    if (!this.sessions.has(sid)) return null;
    for (const [token, cap] of this.subpageTokens) {
      if (cap.sid === sid && cap.scope === scope) {
        if (this.now() - cap.createdAt < SUBPAGE_TOKEN_TTL_MS) return token;
        this.subpageTokens.delete(token);
      }
    }
    const token = crypto.randomBytes(16).toString("hex");
    this.subpageTokens.set(token, { sid, scope, createdAt: this.now() });
    return token;
  }

  /** Resolves a read-only subpage token without refreshing the parent session's idle timer. */
  resolveSubpageToken(token: string): { sess: ProxySession; scope: SubpageScope } | null {
    const cap = this.subpageTokens.get(token);
    if (!cap) return null;
    if (this.now() - cap.createdAt >= SUBPAGE_TOKEN_TTL_MS) {
      this.subpageTokens.delete(token);
      return null;
    }
    const sess = this.get(cap.sid, { touch: false });
    if (!sess) {
      this.deleteSubpageTokens(cap.sid);
      return null;
    }
    return { sess, scope: cap.scope };
  }

  clear(): void {
    this.sessions.clear();
    this.externalTokens.clear();
    this.subpageTokens.clear();
    for (const close of [...this.activeStreams]) {
      try {
        close();
      } catch {
        // Ignore stream teardown errors
      }
    }
    this.activeStreams.clear();
  }

  private deleteExternalTokens(sid: string): void {
    for (const [token, cap] of this.externalTokens) {
      if (cap.sid === sid) this.externalTokens.delete(token);
    }
  }

  private deleteSubpageTokens(sid: string): void {
    for (const [token, cap] of this.subpageTokens) {
      if (cap.sid === sid) this.subpageTokens.delete(token);
    }
  }

  private deleteSession(sid: string): void {
    this.sessions.delete(sid);
    this.deleteExternalTokens(sid);
    this.deleteSubpageTokens(sid);
  }

  private prune(): void {
    const now = this.now();
    for (const [key, sess] of this.sessions) {
      if (now - sess.lastUsedAt > SESSION_IDLE_TTL_MS || now - sess.createdAt >= SESSION_MAX_TTL_MS) {
        this.deleteSession(key);
      }
    }
    for (const [token, cap] of this.externalTokens) {
      if (now - cap.createdAt >= EXTERNAL_TOKEN_TTL_MS || !this.sessions.has(cap.sid)) {
        this.externalTokens.delete(token);
      }
    }
    for (const [token, cap] of this.subpageTokens) {
      if (now - cap.createdAt >= SUBPAGE_TOKEN_TTL_MS || !this.sessions.has(cap.sid)) {
        this.subpageTokens.delete(token);
      }
    }
  }
}

/** Constant-time verification of the main frame's non-URL write capability header. */
export function isWriteTokenValid(
  expected: string,
  provided: string | string[] | undefined,
): boolean {
  if (typeof provided !== "string" || !expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const WIDGET_ALLOW_PATTERNS = [
  /^\/w(?:\/.*)?$/,
  /^\/api\/apps\/[^/]+\/integrations\/[^/]+\/proxy(?:\/.*)?$/,
  /^\/apps\/[a-z0-9][a-z0-9-]*\/api\/metrics$/,
  /^\/api\/apps\/[^/]+\/icon$/,
];

const BUILTIN_ALLOW_PATTERNS = [
  /^\/apps\/[a-z0-9][a-z0-9-]*(?:\/(?:api\/metrics)?)?$/,
  /^\/w\/_kit\/(?:kit\.css|kit\.js)$/,
  /^\/api\/apps\/[^/]+\/icon$/,
];

/** Whether a path is allowed under the read-only token for a widget or official builtin page. */
export function isReadonlySubpagePathAllowed(scope: SubpageScope, restPath: string): boolean {
  if (isAmbiguousProxyPath(restPath)) return false;
  if (scope === "widget") {
    return WIDGET_ALLOW_PATTERNS.some((re) => re.test(restPath));
  }
  if (restPath === "/api/theme" || restPath === "/api/settings" || restPath === "/__ro_bridge.js") {
    return true;
  }
  return BUILTIN_ALLOW_PATTERNS.some((re) => re.test(restPath));
}

function classifyReadonlySubpageEntry(restPath: string): SubpageScope | null {
  if (restPath === "/w" || restPath.startsWith("/w/")) return "widget";
  if (restPath.startsWith("/apps/")) return "builtin";
  return null;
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

export function rewriteBuiltinAppHtml(html: string, roBase: string): string {
  const bridgeTag = `<script src="${roBase}/__ro_bridge.js"></script>`;
  let out = rewriteWidgetText(html, roBase);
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

/**
 * Issues an external embed its own capability and sends the frame there.
 *
 * The embedded Hearth names a third-party page as `…/s/<sid>/__ext/<origin>/…`, which carries
 * the Hearth session — and a page from another origin must never hold that, since the session
 * reads and writes Hearth. So this address is only an entry: the origin is checked against the
 * apps Hearth embeds, a token bound to (session, origin) is issued, and the frame is redirected
 * to the token's own address, which names no session. From there on everything the page sees —
 * its URL, its resources, the bridge script — carries the token alone.
 */
async function beginExternalEmbed(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: ProxySessionStore,
  sess: ProxySession,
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

  const locale = requestLocale(req, sess);
  if (isAmbiguousProxyPath(extRestPath || "/")) {
    respondProxyError(res, 400, "bad_request", {}, locale);
    return;
  }
  const extOrigin = decodeExternalOrigin(encodedOrigin);
  if (!extOrigin) {
    respondProxyError(res, 400, "invalid_origin", {}, locale);
    return;
  }

  let allowed = sessions.isExternalOriginAllowed(sess.sid, extOrigin);
  if (!allowed && sessions.canRefreshAllowlist(sess.sid)) {
    const freshOrigins = await fetchHearthExternalOrigins(sess.targetUrl, 2000);
    sessions.updateAllowedExternalOrigins(sess.sid, freshOrigins);
    allowed = sessions.isExternalOriginAllowed(sess.sid, extOrigin);
  }
  if (!allowed) {
    respondProxyError(res, 403, "origin_not_allowlisted", {}, locale);
    return;
  }
  const token = sessions.externalToken(sess.sid, extOrigin);
  if (!token) {
    respondProxyError(res, 401, "session_expired", {}, locale);
    return;
  }

  const schemeSegment = scheme === "dark" || scheme === "light" ? `/${scheme}` : "";
  res.statusCode = 302;
  res.setHeader("Location", `${EXT_ROUTE_PREFIX}/${token}${schemeSegment}${extRestPath}${search}`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end();
}

/**
 * Serves an external embed that holds its own token: `extBase` is the token's address (no
 * session in it), `extOrigin` the one origin the token opens, and everything the page is given
 * is rewritten to `extBase`.
 */
async function handleExternalEmbedProxy(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: ProxySessionStore,
  sess: ProxySession,
  upstreamTimeoutMs: number,
  budget: RewriteBudget,
  extBase: string,
  scheme: ExternalColorScheme,
  extOrigin: string,
  extRestPath: string,
  search: string,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end();
    return;
  }

  const locale = requestLocale(req, sess);
  if (isAmbiguousProxyPath(extRestPath || "/")) {
    respondProxyError(res, 400, "bad_request", {}, locale);
    return;
  }
  // The token was issued for an origin Hearth embeds at that time; a page Hearth has since
  // dropped loses its tokens (see `updateAllowedExternalOrigins`), and is refused here too.
  if (!sessions.isExternalOriginAllowed(sess.sid, extOrigin)) {
    respondProxyError(res, 403, "origin_not_allowlisted", {}, locale);
    return;
  }

  if (extRestPath === "/__ext_bridge.js") {
    const script = Buffer.from(renderExternalBridgeScript(extBase, scheme), "utf8");
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Length", String(script.byteLength));
    res.end(req.method === "HEAD" ? undefined : script);
    return;
  }

  // Every upstream request of this embed — the first one and each redirect hop — must be
  // bound to the token's single origin (same host with or without a leading `www.`), and
  // never downgrade HTTPS to HTTP or jump to another allowlisted app's origin.
  const boundUrl = new URL(extOrigin);
  const boundHost = boundUrl.host;
  const boundProtocol = boundUrl.protocol;
  const isExtTargetAllowed = (url: URL): boolean => {
    const protocolAllowed =
      url.protocol === boundProtocol ||
      (boundProtocol === "http:" && url.protocol === "https:");
    return (
      protocolAllowed &&
      (url.host === boundHost ||
        url.host === `www.${boundHost}` ||
        boundHost === `www.${url.host}`)
    );
  };

  const forward = async (targetUrlStr: string, redirectsLeft: number): Promise<void> => {
    let targetUrl: URL;
    try {
      targetUrl = new URL(targetUrlStr);
    } catch {
      respondProxyError(res, 502, "bad_upstream", {}, locale);
      return;
    }
    if (!isExtTargetAllowed(targetUrl)) {
      respondProxyError(res, 502, "redirect_blocked", {}, locale);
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
          timeout: upstreamTimeoutMs,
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
              if (isExtTargetAllowed(nextUrl)) {
                void forward(nextUrl.href, redirectsLeft - 1)
                  .then(done)
                  .catch(() => {
                    respondProxyError(res, 502, "ext_proxy_error", {}, locale);
                    done();
                  });
                return;
              }
            } catch {
              // Fall through to 502
            }
            respondProxyError(res, 502, "redirect_blocked", {}, locale);
            done();
            return;
          }

          const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
          const isHtml = contentType.includes("text/html");
          const isCss = contentType.includes("text/css");
          const shouldRewrite = req.method !== "HEAD" && (isHtml || isCss);

          const opaqueOrigin =
            typeof req.headers.origin === "string" && req.headers.origin.trim() === "null";
          const copyExtHeaders = (dropLengthAndEncoding: boolean) => {
            // Nothing from another origin may run as a document with the gateway's origin,
            // whether it is the embedded page or a scriptable document (an SVG, say) opened
            // on its own.
            copySafeUpstreamHeaders(upstreamRes.headers, res, {
              dropLengthAndEncoding,
              opaqueOrigin,
              csp: isScriptableDocumentType(contentType) ? EXT_SANDBOX_CSP : null,
            });
          };

          if (shouldRewrite) {
            budget
              .run((signal) =>
                budget.decode(
                  (inner) => collectResponseBody(upstreamRes, MAX_REWRITE_BYTES, inner),
                  upstreamRes.headers["content-encoding"],
                  signal,
                ),
              )
              .then(({ decoded }) => {
                const rawText = decoded.toString("utf8");
                const rewritten = isHtml
                  ? rewriteExternalHtml(rawText, extBase, scheme)
                  : rewriteExternalCss(rawText, extBase, scheme);
                const outBuf = Buffer.from(rewritten, "utf8");
                if (outBuf.byteLength > MAX_REWRITTEN_BYTES) {
                  throw new ProxyResponseError({ code: "proxy.too_large" });
                }
                res.statusCode = status;
                copyExtHeaders(true);
                res.setHeader("Content-Length", String(outBuf.byteLength));
                res.end(outBuf);
                done();
              })
              .catch((err) => {
                const bounded = boundedProcessingFailure(err);
                if (bounded) {
                  respondProxyError(res, bounded.status, bounded.code, {}, locale);
                } else {
                  respondProxyError(
                    res,
                    502,
                    "ext_proxy_error",
                    proxyErrorDetail(err, "ext_proxy_error"),
                    locale,
                  );
                }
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
        proxyReq.destroy(Object.assign(new Error("Upstream timeout"), { code: "ETIMEDOUT" }));
      });
      proxyReq.on("error", (err) => {
        respondProxyError(
          res,
          502,
          "ext_unreachable",
          { params: { message: networkReason(err, targetUrl.host, locale) } },
          locale,
        );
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

/**
 * Entry for Hearth widgets (`/w/*`) and official builtin pages (`/apps/<id>/`).
 * Redirects to a separate read-only capability route so neither page ever holds the main
 * Hearth session id or write token.
 */
function beginReadonlySubpage(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: ProxySessionStore,
  sess: ProxySession,
  scope: SubpageScope,
  restPath: string,
  search: string,
): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end();
    return;
  }
  const locale = requestLocale(req, sess);
  if (isAmbiguousProxyPath(restPath)) {
    respondProxyError(res, 400, "bad_request", {}, locale);
    return;
  }
  if (!isReadonlySubpagePathAllowed(scope, restPath)) {
    respondProxyError(res, 403, "readonly_route_denied", {}, locale);
    return;
  }
  const token = sessions.subpageToken(sess.sid, scope);
  if (!token) {
    respondProxyError(res, 401, "session_expired", {}, locale);
    return;
  }
  res.statusCode = 302;
  res.setHeader("Location", `${SUBPAGE_ROUTE_PREFIX}/${token}${restPath}${search}`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end();
}

/**
 * Serves a Hearth widget or official builtin page under its own read-only token.
 * Only `GET`/`HEAD` requests matching the scope's explicit read-only allowlist reach Hearth,
 * and `Sec-Fetch-Site: same-origin` is never forged.
 */
async function handleReadonlySubpageProxy(
  req: IncomingMessage,
  res: ServerResponse,
  sess: ProxySession,
  upstreamTimeoutMs: number,
  budget: RewriteBudget,
  roBase: string,
  scope: SubpageScope,
  restPath: string,
  search: string,
  opaqueOrigin: boolean,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.end();
    return;
  }
  const locale = requestLocale(req, sess);
  if (isAmbiguousProxyPath(restPath)) {
    respondProxyError(res, 400, "bad_request", {}, locale);
    return;
  }
  if (!isReadonlySubpagePathAllowed(scope, restPath)) {
    respondProxyError(res, 403, "readonly_route_denied", {}, locale);
    return;
  }

  if (scope === "builtin" && restPath === "/__ro_bridge.js") {
    const script = Buffer.from(
      renderReadonlyBridgeScript(roBase, {
        locale: sess.locale,
        scheme: sess.client.scheme || undefined,
        tokens: sess.client.tokens,
      }),
      "utf8",
    );
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Length", String(script.byteLength));
    res.end(req.method === "HEAD" ? undefined : script);
    return;
  }

  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(`${restPath}${search}`, sess.targetUrl);
  } catch {
    respondProxyError(res, 502, "bad_upstream", {}, locale);
    return;
  }
  if (!sess.targetOrigin || upstreamUrl.origin !== sess.targetOrigin) {
    respondProxyError(res, 502, "bad_upstream", {}, locale);
    return;
  }

  const hopNominees = connectionNominees(req.headers);
  const outHeaders: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (!FORWARDED_REQUEST_HEADERS.has(lower)) continue;
    if (lower === "content-length" || lower === "content-type") continue;
    if (HOP_BY_HOP_HEADERS.has(lower) || hopNominees.has(lower)) continue;
    outHeaders[lower] = value;
  }
  outHeaders["host"] = upstreamUrl.host;
  if (sess.locale && !outHeaders["x-hearth-locale"]) {
    outHeaders["x-hearth-locale"] = sess.locale;
  }
  if (opaqueOrigin) {
    outHeaders["origin"] = "null";
  }
  const mayRewrite =
    (scope === "builtin" && /^\/apps\/[a-z0-9][a-z0-9-]*\/?$/.test(restPath)) ||
    (scope === "widget" && restPath.startsWith("/w/"));
  if (mayRewrite) {
    outHeaders["accept-encoding"] = "identity";
  }
  const embedSelfOrigins = sess.client.origin
    ? [sess.client.origin]
    : hostHeaderOrigins(typeof req.headers.host === "string" ? req.headers.host : undefined);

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
        timeout: upstreamTimeoutMs,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502;
        const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
        const loc = upstreamRes.headers.location;
        if (
          typeof loc === "string" &&
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
        ) {
          try {
            const nextUrl = new URL(loc, upstreamUrl);
            if (
              nextUrl.origin === sess.targetOrigin &&
              isReadonlySubpagePathAllowed(scope, nextUrl.pathname)
            ) {
              upstreamRes.resume();
              res.statusCode = status;
              res.setHeader("Location", `${roBase}${nextUrl.pathname}${nextUrl.search}`);
              res.setHeader("Cache-Control", "no-store");
              res.setHeader("Referrer-Policy", "no-referrer");
              res.setHeader("X-Content-Type-Options", "nosniff");
              res.end();
              done();
              return;
            }
          } catch {
            // Fall through to redirect_blocked
          }
          upstreamRes.resume();
          respondProxyError(res, 502, "redirect_blocked", {}, locale);
          done();
          return;
        }

        const needsRewrite =
          req.method !== "HEAD" &&
          ((scope === "builtin" &&
            /^\/apps\/[a-z0-9][a-z0-9-]*\/?$/.test(restPath) &&
            contentType.includes("text/html")) ||
            (scope === "widget" &&
              restPath.startsWith("/w/") &&
              (contentType.includes("text/html") ||
                contentType.includes("javascript") ||
                contentType.includes("text/css"))));
        const embedCsp = isScriptableDocumentType(contentType)
          ? composeEmbedCsp(upstreamRes.headers["content-security-policy"], embedSelfOrigins)
          : null;

        const copyHeaders = (dropLengthAndEncoding: boolean) => {
          copySafeUpstreamHeaders(upstreamRes.headers, res, {
            dropLengthAndEncoding,
            opaqueOrigin,
            csp: embedCsp,
            allowHearthKeyState: true,
          });
        };

        if (needsRewrite) {
          budget
            .run((signal) =>
              budget.decode(
                (inner) => collectResponseBody(upstreamRes, MAX_REWRITE_BYTES, inner),
                upstreamRes.headers["content-encoding"],
                signal,
              ),
            )
            .then(({ decoded }) => {
              const rawText = decoded.toString("utf8");
              const rewritten =
                scope === "builtin"
                  ? rewriteBuiltinAppHtml(rawText, roBase)
                  : rewriteWidgetText(rawText, roBase);
              const outBuf = Buffer.from(rewritten, "utf8");
              if (outBuf.byteLength > MAX_REWRITTEN_BYTES) {
                throw new ProxyResponseError({ code: "proxy.too_large" });
              }
              res.statusCode = status;
              copyHeaders(true);
              res.setHeader("Content-Length", String(outBuf.byteLength));
              res.end(outBuf);
              done();
            })
            .catch((err) => {
              const bounded = boundedProcessingFailure(err);
              if (bounded) {
                respondProxyError(res, bounded.status, bounded.code, {}, locale);
              } else {
                respondProxyError(
                  res,
                  502,
                  "hearth_proxy_error",
                  proxyErrorDetail(err, "rewrite_failed"),
                  locale,
                );
              }
              done();
            });
          return;
        }

        res.statusCode = status;
        copyHeaders(false);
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
      proxyReq.destroy(Object.assign(new Error("Upstream timed out"), { code: "ETIMEDOUT" }));
    });
    proxyReq.on("error", (err) => {
      respondProxyError(
        res,
        502,
        "hearth_unreachable",
        { params: { message: networkReason(err, upstreamUrl.host, locale) } },
        locale,
      );
      done();
    });
    req.on("aborted", () => {
      proxyReq.destroy();
      done();
    });
    proxyReq.end();
  });
}

function respondPreflight(res: ServerResponse, allowMethods: string, allowHeaders: readonly string[]): void {
  res.statusCode = 204;
  res.setHeader("Access-Control-Allow-Methods", allowMethods);
  res.setHeader("Access-Control-Allow-Headers", allowHeaders.join(", "));
  res.setHeader("Access-Control-Max-Age", "86400");
  res.end();
}

function isSameHostOrigin(origin: string, hostHeader: string | string[] | undefined): boolean {
  const hostText = String(Array.isArray(hostHeader) ? hostHeader[0] : hostHeader ?? "").trim();
  if (!origin || !hostText) return false;
  try {
    return new URL(origin).host.toLowerCase() === hostText.toLowerCase();
  } catch {
    return false;
  }
}

type ProxyErrorDetail = {
  /** Catalog key under `error.proxy.*`; defaults to the wire `code`. */
  messageCode?: string;
  params?: Record<string, string>;
};

/** Internal failure that already carries a stable, localizable reason. */
class ProxyResponseError extends Error {
  constructor(readonly info: ErrorInfo) {
    super(renderErrorInfo(info, DEFAULT_LOCALE, info.code));
    this.name = "ProxyResponseError";
  }
}

function proxyErrorDetail(err: unknown, fallbackCode: string): ProxyErrorDetail {
  if (err instanceof ProxyResponseError) {
    return { messageCode: err.info.code.replace(/^proxy\./, ""), params: err.info.params };
  }
  return {
    messageCode: fallbackCode,
    params: { message: err instanceof Error ? err.message : String(err) },
  };
}

/** Human-readable reason for a failed upstream connection, rendered in the request language. */
function networkReason(err: unknown, host: string, locale: HearthLocale): string {
  const fallback = err instanceof Error ? err.message : String(err);
  const info = describeNetworkError(err as NodeJS.ErrnoException, host);
  return renderErrorInfo(info, locale, fallback) || fallback;
}

/** Language of a proxied request: the session's Control UI language, else Accept-Language. */
function requestLocale(req: IncomingMessage, sess?: ProxySession | null): HearthLocale {
  if (sess?.locale) return resolveHearthLocale(sess.locale);
  return negotiateAcceptLanguage(req.headers["accept-language"]);
}

function isWriteMethod(method: string | undefined): boolean {
  const m = (method ?? "GET").toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";
}

/**
 * Whether a write (POST, PUT, PATCH, DELETE) comes from the page that is allowed to write.
 *
 * The embedded Hearth runs in an opaque-origin sandbox, so its requests arrive with
 * `Origin: null` and `Sec-Fetch-Site: cross-site`. What authorises them is the session id
 * in the request path: a 128-bit secret that only the Control UI and the frame it embedded
 * hold, so an opaque origin that presents a valid one is that frame. Anything with a real
 * origin has to be the gateway itself: same-origin or no site per `Sec-Fetch-Site`, else
 * an `Origin` whose host is the request's host.
 */
export function isWriteOriginAllowedFor(
  origin: string | string[] | undefined,
  secFetchSite: string | string[] | undefined,
  host: string | string[] | undefined,
): boolean {
  if (typeof origin === "string" && origin.trim() === "null") return true;
  const site = String(secFetchSite ?? "").toLowerCase();
  if (site) {
    return site === "same-origin" || site === "none";
  }
  const originText = String(origin ?? "");
  if (!originText) return true;
  const hostText = String(host ?? "").trim();
  if (!hostText) return false;
  try {
    return new URL(originText).host.toLowerCase() === hostText.toLowerCase();
  } catch {
    return false;
  }
}

function isWriteOriginAllowed(req: IncomingMessage): boolean {
  return isWriteOriginAllowedFor(
    typeof req.headers.origin === "string" ? req.headers.origin : undefined,
    typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"] : undefined,
    typeof req.headers.host === "string" ? req.headers.host : undefined,
  );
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

/**
 * JSON error body in the request's language. `code` is the stable wire code; the message
 * comes from the `error.proxy.*` catalog and `Content-Language` names the language used.
 */
function respondProxyError(
  res: ServerResponse,
  status: number,
  code: string,
  detail: ProxyErrorDetail = {},
  locale: HearthLocale = DEFAULT_LOCALE,
): void {
  if (res.headersSent) return;
  const messageCode = detail.messageCode ?? code;
  const info: ErrorInfo = { code: `proxy.${messageCode}`, params: detail.params };
  const payload = {
    error: {
      code,
      message: renderErrorInfo(info, locale, messageCode),
      ...(detail.params ? { params: detail.params } : {}),
    },
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Language", locale);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", String(body.byteLength));
  res.end(body);
}

/** Wire status and code for a bounded-processing failure, else null for other errors. */
function boundedProcessingFailure(err: unknown): { status: number; code: string } | null {
  if (!(err instanceof ProxyResponseError)) return null;
  switch (err.info.code) {
    case "proxy.busy":
      return { status: 503, code: "busy" };
    case "proxy.slow_upstream":
      return { status: 504, code: "slow_upstream" };
    case "proxy.too_large":
      return { status: 502, code: "too_large" };
    default:
      return null;
  }
}

/** Reads an upstream body up to `maxBytes`; a response past the limit is cut off, not read. */
function collectResponseBody(
  upstreamRes: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const settle = (outcome: () => void) => {
      signal.removeEventListener("abort", onAbort);
      outcome();
    };
    const onAbort = () => {
      upstreamRes.destroy();
      settle(() => reject(signal.reason));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    upstreamRes.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new ProxyResponseError({ code: "proxy.too_large" }));
        upstreamRes.destroy();
        return;
      }
      chunks.push(chunk);
    });
    upstreamRes.on("end", () => settle(() => resolve(Buffer.concat(chunks))));
    upstreamRes.on("error", (err) => settle(() => reject(err)));
  });
}

/** An upstream body as received, and the same body with its content-encoding removed. */
interface DecodedBody {
  received: Buffer;
  decoded: Buffer;
}

type CompressedEncoding = "gzip" | "deflate" | "br";

function isCompressedEncoding(encoding: string): encoding is CompressedEncoding {
  return encoding === "gzip" || encoding === "deflate" || encoding === "br";
}

/**
 * Inflates an in-memory body through a stream, counting the bytes it emits: decoding stops
 * as soon as the decoded output passes `maxBytes`, however small the input was. `pipeline`
 * destroys every stream when the limit, the deadline or an error ends it.
 */
async function inflate(
  compressed: Buffer,
  encoding: CompressedEncoding,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const once = (decompressor: Transform): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let total = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        total += chunk.length;
        if (total > maxBytes) {
          callback(new ProxyResponseError({ code: "proxy.too_large" }));
          return;
        }
        chunks.push(chunk);
        callback(null);
      },
    });
    return streamPipeline(Readable.from([compressed]), decompressor, limiter, { signal }).then(
      () => Buffer.concat(chunks),
    );
  };
  try {
    return await once(
      encoding === "gzip"
        ? zlib.createGunzip()
        : encoding === "br"
          ? zlib.createBrotliDecompress()
          : zlib.createInflate(),
    );
  } catch (err) {
    // "deflate" in the wild is sometimes a raw stream without the zlib wrapper.
    if (encoding === "deflate" && (err as NodeJS.ErrnoException)?.code === "Z_DATA_ERROR") {
      return once(zlib.createInflateRaw());
    }
    throw err;
  }
}

/**
 * What one upstream response may cost the gateway while it is read, decoded and rewritten.
 *
 * Decoding is the attack surface: a few kilobytes of gzip can inflate to gigabytes, and
 * doing it synchronously would hand the gateway's event loop to the upstream. So bodies
 * are decoded off the event loop, under bounds that do not depend on the compressed size:
 * every response that is read for rewriting gets a deadline, the decoded output is cut
 * off at a fixed size, and only a few compressed responses are read and decoded at once.
 */
export class RewriteBudget {
  private decoding = 0;

  constructor(
    private readonly maxConcurrentDecodes: number = DEFAULT_MAX_CONCURRENT_DECODES,
    private readonly deadlineMs: number = DEFAULT_REWRITE_DEADLINE_MS,
  ) {}

  /** Runs `work` under the deadline; its signal aborts when the deadline passes. */
  run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new ProxyResponseError({ code: "proxy.slow_upstream" })),
      this.deadlineMs,
    );
    timer.unref?.();
    return work(controller.signal)
      .catch((err: unknown) => {
        throw controller.signal.aborted ? (controller.signal.reason ?? err) : err;
      })
      .finally(() => clearTimeout(timer));
  }

  /**
   * Reads one upstream response and decodes it. An uncompressed body is only read; a
   * compressed one is read and decoded inside the concurrency gate.
   */
  decode(
    read: (signal: AbortSignal) => Promise<Buffer>,
    encodingHeader: string | string[] | undefined,
    signal: AbortSignal,
  ): Promise<DecodedBody> {
    const encoding = String(Array.isArray(encodingHeader) ? encodingHeader[0] : encodingHeader ?? "")
      .toLowerCase()
      .trim();
    if (!isCompressedEncoding(encoding)) {
      return read(signal).then((received) => ({ received, decoded: received }));
    }
    if (this.decoding >= this.maxConcurrentDecodes) {
      return Promise.reject(new ProxyResponseError({ code: "proxy.busy" }));
    }
    this.decoding += 1;
    return read(signal)
      .then(async (received) => ({
        received,
        decoded: await inflate(received, encoding, MAX_DECODED_BYTES, signal),
      }))
      .finally(() => {
        this.decoding -= 1;
      });
  }
}

export function createHearthProxyHandler(
  sessions: ProxySessionStore,
  options: ProxyHandlerOptions = {},
) {
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const sseIdleTimeoutMs = options.sseIdleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
  const budget = new RewriteBudget(options.maxConcurrentDecodes, options.rewriteDeadlineMs);

  return async function handleHearthProxy(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, "http://localhost");
    } catch {
      respondProxyError(res, 400, "bad_request", {}, requestLocale(req));
      return true;
    }

    if (
      parsed.pathname !== PROXY_ROUTE_PREFIX &&
      !parsed.pathname.startsWith(`${PROXY_ROUTE_PREFIX}/`)
    ) {
      return false;
    }

    // The embedded Hearth is an opaque-origin sandbox (see control-ui.ts): every request it
    // makes is cross-origin, and its scripts can read only responses carrying these headers
    // — errors included, so the bridge can see a 401 and recover the session. Never with
    // credentials: an opaque origin has none, and the session id in the path is the only
    // authority a request needs.
    const opaqueOrigin =
      typeof req.headers.origin === "string" && req.headers.origin.trim() === "null";
    if (opaqueOrigin) {
      res.setHeader("Access-Control-Allow-Origin", "null");
      res.setHeader("Vary", "Origin");
    }

    // An external embed holding its own token. The token is the whole authority here: it is
    // valid on this route alone, for the one origin it was issued for, and names no session.
    const extTokenMatch = EXT_TOKEN_PATH_RE.exec(parsed.pathname);
    if (extTokenMatch) {
      const resolved = sessions.resolveExternalToken(extTokenMatch[1]);
      if (!resolved) {
        respondProxyError(res, 401, "session_expired", {}, requestLocale(req));
        return true;
      }
      const token = extTokenMatch[1];
      const scheme = (extTokenMatch[2] as ExternalColorScheme | undefined) ?? "auto";
      const schemeSegment = extTokenMatch[2] ? `/${extTokenMatch[2]}` : "";
      const extRestPath = extTokenMatch[3] || "/";
      const extLocale = requestLocale(req, resolved.sess);
      if (isAmbiguousProxyPath(extRestPath)) {
        respondProxyError(res, 400, "bad_request", {}, extLocale);
        return true;
      }
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        res.statusCode = 405;
        res.setHeader("Allow", "GET, HEAD");
        res.end();
        return true;
      }
      if (!sessions.isExternalOriginAllowed(resolved.sess.sid, resolved.origin)) {
        respondProxyError(res, 403, "origin_not_allowlisted", {}, extLocale);
        return true;
      }
      if (opaqueOrigin && req.method === "OPTIONS") {
        req.resume();
        respondPreflight(res, "GET, HEAD", PREFLIGHT_READONLY_HEADERS);
        return true;
      }
      await handleExternalEmbedProxy(
        req,
        res,
        sessions,
        resolved.sess,
        upstreamTimeoutMs,
        budget,
        `${EXT_ROUTE_PREFIX}/${token}${schemeSegment}`,
        scheme,
        resolved.origin,
        extRestPath,
        parsed.search,
      );
      return true;
    }

    // A Hearth widget or official builtin page holding its own read-only token.
    const subpageMatch = SUBPAGE_TOKEN_PATH_RE.exec(parsed.pathname);
    if (subpageMatch) {
      const resolved = sessions.resolveSubpageToken(subpageMatch[1]);
      if (!resolved) {
        respondProxyError(res, 401, "session_expired", {}, requestLocale(req));
        return true;
      }
      const subRestPath = subpageMatch[2] || "/";
      const subLocale = requestLocale(req, resolved.sess);
      if (isAmbiguousProxyPath(subRestPath)) {
        respondProxyError(res, 400, "bad_request", {}, subLocale);
        return true;
      }
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        res.statusCode = 405;
        res.setHeader("Allow", "GET, HEAD");
        res.end();
        return true;
      }
      if (!isReadonlySubpagePathAllowed(resolved.scope, subRestPath)) {
        respondProxyError(res, 403, "readonly_route_denied", {}, subLocale);
        return true;
      }
      if (opaqueOrigin && req.method === "OPTIONS") {
        req.resume();
        respondPreflight(res, "GET, HEAD", PREFLIGHT_READONLY_HEADERS);
        return true;
      }
      await handleReadonlySubpageProxy(
        req,
        res,
        resolved.sess,
        upstreamTimeoutMs,
        budget,
        `${SUBPAGE_ROUTE_PREFIX}/${subpageMatch[1]}`,
        resolved.scope,
        subRestPath,
        parsed.search,
        opaqueOrigin,
      );
      return true;
    }

    const match = SESSION_PATH_RE.exec(parsed.pathname);
    if (!match) {
      respondProxyError(res, 401, "unauthorized", {}, requestLocale(req));
      return true;
    }

    const sid = match[1];
    const sess = sessions.get(sid, { touch: req.method !== "OPTIONS" });
    if (!sess) {
      respondProxyError(res, 401, "session_expired", {}, requestLocale(req));
      return true;
    }

    const sessionBase = `${PROXY_ROUTE_PREFIX}/s/${sid}`;
    const restPath = match[2];
    const locale = requestLocale(req, sess);
    if (!restPath) {
      if (opaqueOrigin && req.method === "OPTIONS") {
        req.resume();
        respondPreflight(res, "GET, HEAD", PREFLIGHT_READONLY_HEADERS);
        return true;
      }
      res.statusCode = 302;
      res.setHeader("Location", `${sessionBase}/${parsed.search}`);
      res.setHeader("Cache-Control", "no-store");
      res.end();
      return true;
    }

    // A path that reads as a network-path reference would move the request to another
    // host; refuse it before anything is forwarded.
    if (isAmbiguousProxyPath(restPath)) {
      respondProxyError(res, 400, "bad_request", {}, locale);
      return true;
    }

    // Preflights are answered only after the path capability has been validated, and offer
    // no more than that exact route permits.
    if (opaqueOrigin && req.method === "OPTIONS") {
      req.resume();
      const readonlyEntry =
        restPath === "/__bridge.js" ||
        EXT_PATH_RE.test(restPath) ||
        classifyReadonlySubpageEntry(restPath) !== null;
      if (readonlyEntry) {
        respondPreflight(res, "GET, HEAD", PREFLIGHT_READONLY_HEADERS);
      } else {
        respondPreflight(
          res,
          "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
          PREFLIGHT_MAIN_HEADERS,
        );
      }
      return true;
    }

    if (restPath === "/__bridge.js") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.setHeader("Allow", "GET, HEAD");
        res.end();
        return true;
      }
      const script = Buffer.from(
        renderBridgeScript(sessionBase, sess.targetUrl, {
          locale: sess.locale,
          scheme: sess.client.scheme || undefined,
          tokens: sess.client.tokens,
          writeToken: sess.writeToken,
        }),
        "utf8",
      );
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
      await beginExternalEmbed(
        req,
        res,
        sessions,
        sess,
        scheme,
        extMatch[2],
        extMatch[3] || "/",
        parsed.search,
      );
      return true;
    }

    // Widgets and official builtin pages are redirected onto separate read-only tokens so they
    // never hold the main Hearth session id or write capability.
    const subpageScope = classifyReadonlySubpageEntry(restPath);
    if (subpageScope) {
      beginReadonlySubpage(req, res, sessions, sess, subpageScope, restPath, parsed.search);
      return true;
    }

    if (isWriteMethod(req.method) && !isWriteOriginAllowed(req)) {
      respondProxyError(res, 403, "forbidden_origin", {}, locale);
      return true;
    }
    if (isWriteMethod(req.method) && !isWriteTokenValid(sess.writeToken, req.headers[WRITE_TOKEN_HEADER])) {
      respondProxyError(res, 403, "forbidden_write", {}, locale);
      return true;
    }

    const rawContentLength = req.headers["content-length"];
    if (typeof rawContentLength === "string") {
      const declaredLength = Number(rawContentLength);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
        req.resume();
        respondProxyError(res, 413, "payload_too_large", {}, locale);
        return true;
      }
    }

    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(`${restPath}${parsed.search}`, sess.targetUrl);
    } catch {
      respondProxyError(res, 502, "bad_upstream", {}, locale);
      return true;
    }
    // The resolved target is authoritative: whatever the path looked like, the request
    // goes to the session's upstream origin or nowhere.
    if (!sess.targetOrigin || upstreamUrl.origin !== sess.targetOrigin) {
      respondProxyError(res, 502, "bad_upstream", {}, locale);
      return true;
    }

    const rewriteKind = shouldRewritePath(restPath);
    const shouldSniffApps = req.method === "GET" && restPath === "/api/ui/apps";
    const rewritesBody = rewriteKind !== "none" || shouldSniffApps;
    // Only allow-listed headers are forwarded, and none that this connection nominates as
    // hop-by-hop. Credentials, cookies and gateway metadata are thereby never proxied.
    const hopNominees = connectionNominees(req.headers);
    const outHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (!FORWARDED_REQUEST_HEADERS.has(lower)) continue;
      if (HOP_BY_HOP_HEADERS.has(lower) || hopNominees.has(lower)) continue;
      outHeaders[lower] = value;
    }
    outHeaders["host"] = upstreamUrl.host;
    outHeaders["sec-fetch-site"] = "same-origin";
    // Let the embedded Hearth follow the Control UI language. An X-Hearth-Locale sent by
    // Hearth's own SPA reflects the language it resolved (including one pinned in Hearth's
    // settings), so it wins over the session's tag.
    if (sess.locale && !outHeaders["x-hearth-locale"]) {
      outHeaders["x-hearth-locale"] = sess.locale;
    }
    const incomingOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (opaqueOrigin) {
      // Preserve the frame's opaque origin so Hearth's integrationProxyCORS (and any other
      // origin-aware route) sees the request as the sandboxed one it is.
      outHeaders["origin"] = "null";
    } else if (incomingOrigin) {
      outHeaders["origin"] = upstreamUrl.origin;
    }
    // Origins the embedded document is served from: what the Control UI said when the
    // session was minted, else what this request's Host header names.
    const embedSelfOrigins = sess.client.origin
      ? [sess.client.origin]
      : hostHeaderOrigins(typeof req.headers.host === "string" ? req.headers.host : undefined);
    if (rewritesBody) {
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
          timeout: upstreamTimeoutMs,
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
          const loc = upstreamRes.headers.location;
          if (
            typeof loc === "string" &&
            (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
          ) {
            if (!isAmbiguousProxyPath(loc)) {
              try {
                const nextUrl = new URL(loc, upstreamUrl);
                if (
                  (nextUrl.protocol === "http:" || nextUrl.protocol === "https:") &&
                  nextUrl.origin === sess.targetOrigin &&
                  !isAmbiguousProxyPath(nextUrl.pathname)
                ) {
                  upstreamRes.resume();
                  res.statusCode = status;
                  res.setHeader("Location", `${sessionBase}${nextUrl.pathname}${nextUrl.search}`);
                  res.setHeader("Cache-Control", "no-store");
                  res.setHeader("Referrer-Policy", "no-referrer");
                  res.setHeader("X-Content-Type-Options", "nosniff");
                  res.end();
                  done();
                  return;
                }
              } catch {
                // Fall through to redirect_blocked
              }
            }
            upstreamRes.resume();
            respondProxyError(res, 502, "redirect_blocked", {}, locale);
            done();
            return;
          }
          const isSse = contentType.includes("text/event-stream");
          const needsHtmlRewrite =
            req.method !== "HEAD" &&
            ((rewriteKind === "main" && contentType.includes("text/html")) ||
              (rewriteKind === "builtin" && contentType.includes("text/html")) ||
              (rewriteKind === "widget" &&
                (contentType.includes("text/html") ||
                  contentType.includes("javascript") ||
                  contentType.includes("text/css"))));

          // Every response a browser can parse as a scriptable document — the home screen
          // and the builtin pages loaded into the plugin's frame, but also an SVG icon or
          // any HTML opened on its own — gets the proxy's composition: sandbox plus the
          // upstream's policy, which is never looser than either (a popup the frame opens
          // escapes the iframe's sandbox attribute, not this).
          const embedCsp = isScriptableDocumentType(contentType)
            ? composeEmbedCsp(upstreamRes.headers["content-security-policy"], embedSelfOrigins)
            : null;

          const copyHeaders = (dropLengthAndEncoding: boolean) => {
            copySafeUpstreamHeaders(upstreamRes.headers, res, {
              dropLengthAndEncoding,
              opaqueOrigin,
              csp: embedCsp,
              allowHearthKeyState: true,
              sameHostOriginEcho: {
                incomingOrigin,
                upstreamOrigin: upstreamUrl.origin,
                hostHeader: req.headers.host,
              },
            });
          };

          if (shouldSniffApps && status === 200 && contentType.includes("application/json")) {
            budget
              .run((signal) =>
                budget.decode(
                  (inner) => collectResponseBody(upstreamRes, MAX_REWRITE_BYTES, inner),
                  upstreamRes.headers["content-encoding"],
                  signal,
                ),
              )
              .then(({ received, decoded }) => {
                try {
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
                res.setHeader("Content-Length", String(received.byteLength));
                res.end(received);
                done();
              })
              .catch((err) => {
                const bounded = boundedProcessingFailure(err);
                if (bounded) {
                  respondProxyError(res, bounded.status, bounded.code, {}, locale);
                } else {
                  respondProxyError(
                    res,
                    502,
                    "hearth_proxy_error",
                    { messageCode: "apps_read_failed" },
                    locale,
                  );
                }
                done();
              });
            return;
          }

          if (needsHtmlRewrite) {
            budget
              .run((signal) =>
                budget.decode(
                  (inner) => collectResponseBody(upstreamRes, MAX_REWRITE_BYTES, inner),
                  upstreamRes.headers["content-encoding"],
                  signal,
                ),
              )
              .then(({ decoded }) => {
                const rawText = decoded.toString("utf8");
                let rewritten = rawText;
                if (rewriteKind === "main") {
                  rewritten = rewriteMainHtml(rawText, sessionBase);
                } else if (rewriteKind === "builtin") {
                  rewritten = rewriteBuiltinAppHtml(rawText, sessionBase);
                } else if (rewriteKind === "widget") {
                  rewritten = rewriteWidgetText(rawText, sessionBase);
                }
                const outBuf = Buffer.from(rewritten, "utf8");
                if (outBuf.byteLength > MAX_REWRITTEN_BYTES) {
                  throw new ProxyResponseError({ code: "proxy.too_large" });
                }
                res.statusCode = status;
                copyHeaders(true);
                res.setHeader("Content-Length", String(outBuf.byteLength));
                res.end(outBuf);
                done();
              })
              .catch((err) => {
                const bounded = boundedProcessingFailure(err);
                if (bounded) {
                  respondProxyError(res, bounded.status, bounded.code, {}, locale);
                } else {
                  respondProxyError(
                    res,
                    502,
                    "hearth_proxy_error",
                    proxyErrorDetail(err, "rewrite_failed"),
                    locale,
                  );
                }
                done();
              });
            return;
          }

          res.statusCode = status;
          copyHeaders(false);
          let untrackStream: (() => void) | null = null;
          if (isSse) {
            // An event stream is idle between beats by design; bound it by missed
            // heartbeats rather than by the ordinary request timeout.
            proxyReq.setTimeout(sseIdleTimeoutMs);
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
          // A dropped upstream (timeout included) ends the client's stream so a
          // consumer such as EventSource reconnects instead of waiting forever.
          const endClientStream = () => {
            if (!res.writableEnded) {
              res.end();
            }
            finishStream();
          };
          upstreamRes.on("error", endClientStream);
          upstreamRes.on("aborted", endClientStream);
          res.on("close", () => {
            upstreamRes.destroy();
            proxyReq.destroy();
            finishStream();
          });
          upstreamRes.pipe(res);
          res.on("finish", finishStream);
        },
      );

      proxyReq.on("timeout", () => {
        proxyReq.destroy(Object.assign(new Error("Upstream timed out"), { code: "ETIMEDOUT" }));
      });
      proxyReq.on("error", (err) => {
        respondProxyError(
          res,
          502,
          "hearth_unreachable",
          { params: { message: networkReason(err, upstreamUrl.host, locale) } },
          locale,
        );
        done();
      });

      req.on("aborted", () => {
        proxyReq.destroy();
        done();
      });

      if (req.method === "GET" || req.method === "HEAD") {
        proxyReq.end();
      } else {
        let uploaded = 0;
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            uploaded += chunk.length;
            if (uploaded > MAX_REQUEST_BODY_BYTES) {
              callback(new ProxyResponseError({ code: "proxy.payload_too_large" }));
              return;
            }
            callback(null, chunk);
          },
        });
        limiter.on("error", () => {
          req.unpipe(limiter);
          limiter.unpipe(proxyReq);
          proxyReq.destroy();
          req.resume();
          respondProxyError(res, 413, "payload_too_large", {}, locale);
          done();
        });
        req.pipe(limiter).pipe(proxyReq);
      }
    });

    return true;
  };
}
