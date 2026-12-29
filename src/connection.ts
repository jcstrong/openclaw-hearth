import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_LOCALE,
  renderErrorInfo,
  resolveHearthLocale,
  type ErrorInfo,
} from "./i18n/index.js";

export type HearthState = "connected" | "not_configured" | "unreachable";
export type HearthSource = "config" | "saved" | "auto-local" | "none";

export type HearthUrlErrorCode =
  | "url.empty"
  | "url.invalid"
  | "url.scheme"
  | "url.noHost"
  | "url.credentials";

/**
 * Rejected Hearth URL. Carries a stable `code` so callers can present the reason in the
 * user's language; `message` is only the default-locale rendering for logs and other clients.
 */
export class HearthUrlError extends Error {
  readonly code: HearthUrlErrorCode;

  constructor(code: HearthUrlErrorCode) {
    super(renderErrorInfo({ code }, DEFAULT_LOCALE, code));
    this.name = "HearthUrlError";
    this.code = code;
  }

  get info(): ErrorInfo {
    return { code: this.code };
  }
}

/** Type guard that survives bundling (compares `name` rather than class identity). */
export function isHearthUrlError(err: unknown): err is HearthUrlError {
  return (
    err instanceof Error &&
    err.name === "HearthUrlError" &&
    typeof (err as Partial<HearthUrlError>).code === "string"
  );
}

export interface HearthProbeResult {
  ok: boolean;
  version: string;
  hostname: string;
  displayName: string;
  /** Default-locale rendering of `errorInfo`, kept for logs and non-UI clients. */
  error: string;
  /** Stable machine-readable reason; absent on success. */
  errorInfo?: ErrorInfo;
}

export interface HearthStatusResult {
  state: HearthState;
  url: string;
  source: HearthSource;
  configuredUrl: string;
  version: string;
  displayName: string;
  hostname: string;
  error: string;
  errorInfo?: ErrorInfo;
  probedLocal: boolean;
}

interface SavedConnectionFile {
  url: string;
  updatedAt: string;
}

export const DEFAULT_LOCAL_HEARTH_URL = "http://127.0.0.1:7700";

export function normalizeHearthUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HearthUrlError("url.empty");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new HearthUrlError("url.invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HearthUrlError("url.scheme");
  }
  if (!parsed.hostname) {
    throw new HearthUrlError("url.noHost");
  }
  if (parsed.username || parsed.password) {
    throw new HearthUrlError("url.credentials");
  }
  return parsed.origin;
}

export function resolveStateFilePath(stateDir?: string): string {
  const base =
    (typeof stateDir === "string" && stateDir.trim()) ||
    process.env.OPENCLAW_STATE_DIR?.trim() ||
    path.join(os.homedir(), ".openclaw");
  return path.join(base, "hearth", "connection.json");
}

export function readSavedHearthUrl(stateDir?: string): string {
  const filePath = resolveStateFilePath(stateDir);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SavedConnectionFile>;
    if (typeof parsed.url === "string" && parsed.url.trim()) {
      return normalizeHearthUrl(parsed.url);
    }
  } catch {
    // Missing or unreadable saved file is treated as unset.
  }
  return "";
}

export function writeSavedHearthUrl(url: string, stateDir?: string): void {
  const normalized = normalizeHearthUrl(url);
  const filePath = resolveStateFilePath(stateDir);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const payload: SavedConnectionFile = {
    url: normalized,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function clearSavedHearthUrl(stateDir?: string): void {
  const filePath = resolveStateFilePath(stateDir);
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
}

interface HttpJsonResult {
  status: number;
  body: Record<string, unknown> | null;
  /** Present only when the request never produced an HTTP response. */
  failure?: ErrorInfo;
}

const TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
]);

/** A Node connection error, with the peer fields Node attaches to some error codes. */
type NodeNetworkError = NodeJS.ErrnoException & {
  address?: string;
  port?: number | string;
  hostname?: string;
};

/** Collapses a Node connection error into a stable, localizable `net.*` failure. */
export function describeNetworkError(
  err: NodeNetworkError | null | undefined,
  host: string,
): ErrorInfo {
  const code = typeof err?.code === "string" ? err.code : "";
  const address =
    typeof err?.address === "string" && err.address
      ? err.port
        ? `${err.address}:${err.port}`
        : err.address
      : host;
  const hostname = typeof err?.hostname === "string" && err.hostname ? err.hostname : host;
  switch (true) {
    case code === "ECONNREFUSED":
      return { code: "net.refused", params: { address } };
    case code === "ENOTFOUND" ||
      code === "EAI_AGAIN" ||
      code === "EAI_NONAME" ||
      code === "EAI_NODATA":
      return { code: "net.notFound", params: { host: hostname } };
    case code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ENETDOWN":
      return { code: "net.unreachable", params: { address } };
    case code === "ECONNRESET":
      return { code: "net.reset" };
    case code === "ETIMEDOUT" || code === "ERR_STREAM_PREMATURE_CLOSE":
      return { code: "net.timeout" };
    case TLS_ERROR_CODES.has(code):
      return { code: "net.tls" };
    case code === "ECONNABORTED":
      return { code: "net.aborted" };
    default:
      return { code: "net.error", params: { message: err?.message || code || "unknown error" } };
  }
}

function httpGetJson(urlStr: string, timeoutMs: number): Promise<HttpJsonResult> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve({ status: 0, body: null, failure: { code: "net.invalidUrl" } });
      return;
    }
    let settled = false;
    const finish = (result: HttpJsonResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "openclaw-hearth/0.1.5",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        const limit = 256 * 1024;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > limit) {
            overflow = true;
            finish({
              status: 0,
              body: null,
              failure: { code: "net.error", params: { message: "Response too large" } },
            });
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (overflow || settled) return;
          const text = Buffer.concat(chunks).toString("utf8");
          let parsedBody: Record<string, unknown> | null = null;
          try {
            const val: unknown = JSON.parse(text);
            if (val && typeof val === "object" && !Array.isArray(val)) {
              parsedBody = val as Record<string, unknown>;
            }
          } catch {
            parsedBody = null;
          }
          finish({ status: res.statusCode ?? 0, body: parsedBody });
        });
        res.on("error", (err) => {
          finish({ status: 0, body: null, failure: describeNetworkError(err, parsed.host) });
        });
      },
    );
    req.on("timeout", () => {
      finish({ status: 0, body: null, failure: { code: "net.timeout" } });
      req.destroy();
    });
    req.on("error", (err) => {
      finish({ status: 0, body: null, failure: describeNetworkError(err, parsed.host) });
    });
    req.end();
  });
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function tryHttpOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Extracts all external http(s) origins referenced by apps in Hearth's /api/ui/apps payload
 * (embed widgets, preview URLs, and app URLs) for the plugin's read-only same-origin iframe proxy.
 */
export function extractExternalOriginsFromApps(apps: unknown): string[] {
  if (!Array.isArray(apps)) return [];
  const origins = new Set<string>();
  const add = (val: unknown) => {
    const origin = tryHttpOrigin(val);
    if (origin) origins.add(origin);
  };
  for (const item of apps) {
    if (!item || typeof item !== "object") continue;
    const app = item as Record<string, unknown>;
    add(app.preview_url);
    add(app.remote_url);
    add(app.url);
    const widgets = app.widgets;
    if (widgets && typeof widgets === "object") {
      const entries = Array.isArray(widgets) ? widgets : Object.values(widgets as Record<string, unknown>);
      for (const w of entries) {
        if (!w || typeof w !== "object") continue;
        const wRec = w as Record<string, unknown>;
        add(wRec.url);
        const embed = wRec.embed;
        if (embed && typeof embed === "object") {
          const eRec = embed as Record<string, unknown>;
          add(eRec.url);
          add(eRec.remote_url);
        }
      }
    }
  }
  return [...origins];
}

export async function fetchHearthExternalOrigins(
  baseUrl: string,
  timeoutMs = 2500,
): Promise<string[]> {
  let normalized: string;
  try {
    normalized = normalizeHearthUrl(baseUrl);
  } catch {
    return [];
  }
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(`${normalized}/api/ui/apps`);
    } catch {
      resolve([]);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "openclaw-hearth/0.1.5",
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve([]);
          return;
        }
        let settled = false;
        const finish = (origins: string[]) => {
          if (settled) return;
          settled = true;
          resolve(origins);
        };
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 4 * 1024 * 1024) {
            finish([]);
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          try {
            const parsedJson: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            finish(extractExternalOriginsFromApps(parsedJson));
          } catch {
            finish([]);
          }
        });
        res.on("error", () => finish([]));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve([]);
    });
    req.on("error", () => resolve([]));
    req.end();
  });
}

function probeFailure(info: ErrorInfo, locale: string): HearthProbeResult {
  return {
    ok: false,
    version: "",
    hostname: "",
    displayName: "",
    error: renderErrorInfo(info, resolveHearthLocale(locale), info.code),
    errorInfo: info,
  };
}

/**
 * Checks that `baseUrl` serves a formal Hearth server. Failure reasons are reported as
 * `errorInfo` (locale independent); `error` renders them in `locale` for logs and non-UI clients.
 */
export async function probeHearth(
  baseUrl: string,
  timeoutMs = 2500,
  locale: string = DEFAULT_LOCALE,
): Promise<HearthProbeResult> {
  let normalized: string;
  try {
    normalized = normalizeHearthUrl(baseUrl);
  } catch (err) {
    return probeFailure(
      isHearthUrlError(err) ? err.info : { code: "url.invalid" },
      locale,
    );
  }

  const health = await httpGetJson(`${normalized}/healthz`, timeoutMs);
  if (health.status !== 200 || asString(health.body?.status) !== "ok") {
    return probeFailure(
      health.failure
        ? { code: "probe.unreachable", params: { url: normalized }, cause: health.failure }
        : {
            code: "probe.notHearth",
            params: { url: normalized, status: String(health.status || 0) },
          },
      locale,
    );
  }

  const ver = await httpGetJson(`${normalized}/api/version`, timeoutMs);
  const version = asString(ver.body?.version);
  if (ver.status !== 200 || !version) {
    return probeFailure(
      ver.failure
        ? { code: "probe.unreachable", params: { url: normalized }, cause: ver.failure }
        : { code: "probe.version", params: { url: normalized } },
      locale,
    );
  }

  const [sysInfo, settings] = await Promise.all([
    httpGetJson(`${normalized}/api/system/info`, Math.min(timeoutMs, 1500)),
    httpGetJson(`${normalized}/api/settings`, Math.min(timeoutMs, 1500)),
  ]);

  const hostname = asString(sysInfo.body?.hostname);
  const displayName =
    asString(settings.body?.display_name) ||
    asString(settings.body?.title) ||
    hostname ||
    "Hearth";

  return {
    ok: true,
    version,
    hostname,
    displayName,
    error: "",
  };
}

export interface ResolveConnectionOptions {
  configUrl?: string;
  stateDir?: string;
  envUrl?: string;
  defaultLocalUrl?: string;
  timeoutMs?: number;
  /** Locale tag used to render the human-readable `error` field. */
  locale?: string;
}

export async function resolveHearthConnection(
  opts: ResolveConnectionOptions = {},
): Promise<HearthStatusResult> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const rawConfigUrl = typeof opts.configUrl === "string" ? opts.configUrl.trim() : "";
  const locale = opts.locale ?? DEFAULT_LOCALE;

  const savedUrl = readSavedHearthUrl(opts.stateDir);
  if (savedUrl) {
    const probe = await probeHearth(savedUrl, timeoutMs, locale);
    return {
      state: probe.ok ? "connected" : "unreachable",
      url: savedUrl,
      source: "saved",
      configuredUrl: savedUrl,
      version: probe.version,
      displayName: probe.displayName,
      hostname: probe.hostname,
      error: probe.error,
      errorInfo: probe.errorInfo,
      probedLocal: false,
    };
  }

  if (rawConfigUrl) {
    let normalized = rawConfigUrl;
    try {
      normalized = normalizeHearthUrl(rawConfigUrl);
    } catch (err) {
      return {
        state: "unreachable",
        url: rawConfigUrl,
        source: "config",
        configuredUrl: rawConfigUrl,
        ...probeFailure(
          isHearthUrlError(err) ? err.info : { code: "url.invalid" },
          locale,
        ),
        probedLocal: false,
      };
    }
    const probe = await probeHearth(normalized, timeoutMs, locale);
    return {
      state: probe.ok ? "connected" : "unreachable",
      url: normalized,
      source: "config",
      configuredUrl: normalized,
      version: probe.version,
      displayName: probe.displayName,
      hostname: probe.hostname,
      error: probe.error,
      errorInfo: probe.errorInfo,
      probedLocal: false,
    };
  }

  const candidates: string[] = [];
  const envUrl = typeof opts.envUrl === "string" ? opts.envUrl.trim() : process.env.HEARTH_URL?.trim() ?? "";
  if (envUrl) {
    try {
      candidates.push(normalizeHearthUrl(envUrl));
    } catch {
      // Ignore malformed env fallback
    }
  }
  const localUrl = opts.defaultLocalUrl ?? DEFAULT_LOCAL_HEARTH_URL;
  if (!candidates.includes(localUrl)) {
    candidates.push(localUrl);
  }

  for (const candidate of candidates) {
    const probe = await probeHearth(candidate, Math.min(timeoutMs, 1500), locale);
    if (probe.ok) {
      return {
        state: "connected",
        url: candidate,
        source: "auto-local",
        configuredUrl: "",
        version: probe.version,
        displayName: probe.displayName,
        hostname: probe.hostname,
        error: "",
        probedLocal: true,
      };
    }
  }

  return {
    state: "not_configured",
    url: "",
    source: "none",
    configuredUrl: "",
    version: "",
    displayName: "",
    hostname: "",
    error: "",
    probedLocal: true,
  };
}
