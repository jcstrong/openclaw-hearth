import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

export type HearthState = "connected" | "not_configured" | "unreachable";
export type HearthSource = "config" | "saved" | "auto-local" | "none";

export interface HearthProbeResult {
  ok: boolean;
  version: string;
  hostname: string;
  displayName: string;
  error: string;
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
    throw new Error("请输入 Hearth 地址，例如 http://127.0.0.1:7700");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Hearth 地址格式无效，请输入完整的 http:// 或 https:// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Hearth 地址仅支持 http:// 或 https:// 协议");
  }
  if (!parsed.hostname) {
    throw new Error("Hearth 地址缺少主机名");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Hearth 地址不能包含用户名或密码");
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

function httpGetJson(
  urlStr: string,
  timeoutMs: number,
): Promise<{ status: number; body: Record<string, unknown> | null; error?: string }> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve({ status: 0, body: null, error: "地址无效" });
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
          "User-Agent": "openclaw-hearth/0.1.0",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const limit = 256 * 1024;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= limit) {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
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
          resolve({ status: res.statusCode ?? 0, body: parsedBody });
        });
        res.on("error", (err) => {
          resolve({ status: 0, body: null, error: err.message });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("连接超时"));
    });
    req.on("error", (err) => {
      resolve({ status: 0, body: null, error: err.message });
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
          "User-Agent": "openclaw-hearth/0.1.0",
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve([]);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 4 * 1024 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
          try {
            const parsedJson: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(extractExternalOriginsFromApps(parsedJson));
          } catch {
            resolve([]);
          }
        });
        res.on("error", () => resolve([]));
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

export async function probeHearth(baseUrl: string, timeoutMs = 2500): Promise<HearthProbeResult> {
  let normalized: string;
  try {
    normalized = normalizeHearthUrl(baseUrl);
  } catch (err) {
    return {
      ok: false,
      version: "",
      hostname: "",
      displayName: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const health = await httpGetJson(`${normalized}/healthz`, timeoutMs);
  if (health.status !== 200 || asString(health.body?.status) !== "ok") {
    const reason = health.error
      ? `无法连接 ${normalized}（${health.error}）`
      : `无法确认 ${normalized} 上的 Hearth 服务（/healthz 返回 HTTP ${health.status || 0}）`;
    return { ok: false, version: "", hostname: "", displayName: "", error: reason };
  }

  const ver = await httpGetJson(`${normalized}/api/version`, timeoutMs);
  const version = asString(ver.body?.version);
  if (ver.status !== 200 || !version) {
    return {
      ok: false,
      version: "",
      hostname: "",
      displayName: "",
      error: `${normalized} 可访问，但不是正式版 Hearth 服务（/api/version 校验失败）`,
    };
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
}

export async function resolveHearthConnection(
  opts: ResolveConnectionOptions = {},
): Promise<HearthStatusResult> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const rawConfigUrl = typeof opts.configUrl === "string" ? opts.configUrl.trim() : "";

  const savedUrl = readSavedHearthUrl(opts.stateDir);
  if (savedUrl) {
    const probe = await probeHearth(savedUrl, timeoutMs);
    return {
      state: probe.ok ? "connected" : "unreachable",
      url: savedUrl,
      source: "saved",
      configuredUrl: savedUrl,
      version: probe.version,
      displayName: probe.displayName,
      hostname: probe.hostname,
      error: probe.error,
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
        version: "",
        displayName: "",
        hostname: "",
        error: err instanceof Error ? err.message : String(err),
        probedLocal: false,
      };
    }
    const probe = await probeHearth(normalized, timeoutMs);
    return {
      state: probe.ok ? "connected" : "unreachable",
      url: normalized,
      source: "config",
      configuredUrl: normalized,
      version: probe.version,
      displayName: probe.displayName,
      hostname: probe.hostname,
      error: probe.error,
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
    const probe = await probeHearth(candidate, Math.min(timeoutMs, 1500));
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
