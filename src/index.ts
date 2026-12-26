import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";
import {
  clearSavedHearthUrl,
  fetchHearthExternalOrigins,
  isHearthUrlError,
  normalizeHearthUrl,
  probeHearth,
  resolveHearthConnection,
  writeSavedHearthUrl,
  type HearthStatusResult,
} from "./connection.js";
import {
  normalizeLocaleTag,
  renderErrorInfo,
  resolveHearthLocale,
  type ErrorInfo,
} from "./i18n/index.js";
import {
  createHearthProxyHandler,
  PROXY_ROUTE_PREFIX,
  ProxySessionStore,
  sanitizeClientContext,
} from "./proxy.js";

function readPluginConfigUrl(api: { pluginConfig?: Record<string, unknown> }): string {
  const raw = api.pluginConfig?.url;
  return typeof raw === "string" ? raw.trim() : "";
}

function readStateDir(api: {
  runtime?: { state?: { resolveStateDir?: (env?: NodeJS.ProcessEnv) => string } };
}): string | undefined {
  try {
    const resolved = api.runtime?.state?.resolveStateDir?.();
    if (typeof resolved === "string" && resolved.trim()) {
      return resolved.trim();
    }
  } catch {
    // Fall back to default state directory resolution in connection.ts
  }
  return undefined;
}

/** Normalizes the optional `locale` input to a BCP 47 tag, or "" when the client sent none. */
function readLocale(input: { locale?: string } | undefined): string {
  return normalizeLocaleTag(input?.locale);
}

/**
 * Failures are returned (not thrown) so the stable `errorInfo` reaches the client: the
 * Control UI renders the reason in the user's language and re-renders it on a live
 * language switch, while `error` stays a readable fallback for logs and other clients.
 */
function failureResult(current: HearthStatusResult, locale: string) {
  return {
    ok: false as const,
    state: current.state,
    proxyUrl: "",
    targetUrl: current.url,
    source: current.source,
    configuredUrl: current.configuredUrl,
    version: current.version,
    displayName: current.displayName,
    hostname: current.hostname,
    error: current.error,
    ...(current.errorInfo ? { errorInfo: current.errorInfo } : {}),
    locale,
    probedLocal: current.probedLocal,
  };
}

function urlRejection(code: ErrorInfo["code"], rawUrl: string, locale: string) {
  const info: ErrorInfo = { code };
  const trimmed = rawUrl.trim();
  return failureResult(
    {
      state: "unreachable",
      url: trimmed,
      source: "none",
      configuredUrl: trimmed,
      version: "",
      displayName: "",
      hostname: "",
      error: renderErrorInfo(info, resolveHearthLocale(locale), info.code),
      errorInfo: info,
      probedLocal: false,
    },
    locale,
  );
}

function probeRejection(
  probe: Awaited<ReturnType<typeof probeHearth>>,
  url: string,
  locale: string,
) {
  return failureResult(
    {
      state: "unreachable",
      url,
      source: "none",
      configuredUrl: url,
      version: probe.version,
      displayName: probe.displayName,
      hostname: probe.hostname,
      error: probe.error,
      errorInfo: probe.errorInfo,
      probedLocal: false,
    },
    locale,
  );
}

function connectedResult(fields: {
  proxyUrl: string;
  targetUrl: string;
  source: HearthStatusResult["source"];
  configuredUrl: string;
  version: string;
  displayName: string;
  hostname: string;
  locale: string;
  probedLocal: boolean;
}) {
  return {
    ok: true as const,
    state: "connected" as const,
    proxyUrl: fields.proxyUrl,
    targetUrl: fields.targetUrl,
    source: fields.source,
    configuredUrl: fields.configuredUrl,
    version: fields.version,
    displayName: fields.displayName,
    hostname: fields.hostname,
    error: "",
    locale: fields.locale,
    probedLocal: fields.probedLocal,
  };
}

export default defineFeaturePlugin({
  contract,
  name: "Hearth",
  description:
    "Embed your formal Hearth personal web-app home screen directly in OpenClaw with prompt handoff to new chats that you confirm.",
  setup(api) {
    const sessions = new ProxySessionStore();
    const proxyHandler = createHearthProxyHandler(sessions);

    api.registerHttpRoute({
      path: PROXY_ROUTE_PREFIX,
      auth: "plugin",
      match: "prefix",
      handler: proxyHandler,
    });

    api.registerService({
      id: "hearth:proxy-sessions",
      start() {
        // Sessions are minted lazily on authenticated mintSession/connect calls.
      },
      stop() {
        sessions.clear();
      },
    });

    return {
      status: async (input) => {
        const current = await resolveHearthConnection({
          configUrl: readPluginConfigUrl(api),
          stateDir: readStateDir(api),
          locale: readLocale(input),
        });
        const {
          state,
          url,
          source,
          configuredUrl,
          version,
          displayName,
          hostname,
          error,
          errorInfo,
          probedLocal,
        } = current;
        return {
          state,
          url,
          source,
          configuredUrl,
          version,
          displayName,
          hostname,
          error,
          ...(errorInfo ? { errorInfo } : {}),
          probedLocal,
        };
      },

      mint_session: async (input) => {
        const locale = readLocale(input);
        const current = await resolveHearthConnection({
          configUrl: readPluginConfigUrl(api),
          stateDir: readStateDir(api),
          locale,
        });
        if (current.state !== "connected" || !current.url) {
          return failureResult(current, locale);
        }
        const initialOrigins = await fetchHearthExternalOrigins(current.url, 2000);
        // The session carries the Control UI language so the embedded Hearth follows OpenClaw,
        // and what the Control UI reported about its own origin and appearance, which the
        // embedded (sandboxed) Hearth needs with its first paint and in its CSP.
        const { proxyUrl } = sessions.mint(
          current.url,
          initialOrigins,
          locale,
          sanitizeClientContext(input.client),
        );
        return connectedResult({
          proxyUrl,
          targetUrl: current.url,
          source: current.source,
          configuredUrl: current.configuredUrl,
          version: current.version,
          displayName: current.displayName,
          hostname: current.hostname,
          locale,
          probedLocal: current.probedLocal,
        });
      },

      connect: async ({ url, locale: rawLocale, client }) => {
        const locale = readLocale({ locale: rawLocale });
        let normalized: string;
        try {
          normalized = normalizeHearthUrl(url);
        } catch (err) {
          return urlRejection(isHearthUrlError(err) ? err.code : "url.invalid", url, locale);
        }
        const probe = await probeHearth(normalized, 3500, locale);
        if (!probe.ok) {
          return probeRejection(probe, normalized, locale);
        }
        writeSavedHearthUrl(normalized, readStateDir(api));
        sessions.clear();
        const initialOrigins = await fetchHearthExternalOrigins(normalized, 2000);
        const { proxyUrl } = sessions.mint(normalized, initialOrigins, locale, sanitizeClientContext(client));
        return connectedResult({
          proxyUrl,
          targetUrl: normalized,
          source: "saved",
          configuredUrl: normalized,
          version: probe.version,
          displayName: probe.displayName,
          hostname: probe.hostname,
          locale,
          probedLocal: false,
        });
      },

      disconnect: async () => {
        clearSavedHearthUrl(readStateDir(api));
        sessions.clear();
        return {
          ok: true,
          remainingConfigUrl: readPluginConfigUrl(api),
        };
      },
    };
  },
});
