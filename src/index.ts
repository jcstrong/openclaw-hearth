import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";
import {
  clearSavedHearthUrl,
  fetchHearthExternalOrigins,
  normalizeHearthUrl,
  probeHearth,
  resolveHearthConnection,
  writeSavedHearthUrl,
} from "./connection.js";
import {
  createHearthProxyHandler,
  PROXY_ROUTE_PREFIX,
  ProxySessionStore,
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

export default defineFeaturePlugin({
  contract,
  name: "Hearth",
  description:
    "Embed your formal Hearth personal web-app home screen directly in OpenClaw with one-click prompt handoff to new chats.",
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
      status: async () => {
        return resolveHearthConnection({
          configUrl: readPluginConfigUrl(api),
          stateDir: readStateDir(api),
        });
      },

      mint_session: async () => {
        const current = await resolveHearthConnection({
          configUrl: readPluginConfigUrl(api),
          stateDir: readStateDir(api),
        });
        if (current.state !== "connected" || !current.url) {
          return {
            ok: false,
            state: current.state,
            proxyUrl: "",
            targetUrl: current.url,
            source: current.source,
            configuredUrl: current.configuredUrl,
            version: current.version,
            displayName: current.displayName,
            hostname: current.hostname,
            error: current.error,
            probedLocal: current.probedLocal,
          };
        }
        const initialOrigins = await fetchHearthExternalOrigins(current.url, 2000);
        const { proxyUrl } = sessions.mint(current.url, initialOrigins);
        return {
          ok: true,
          state: "connected" as const,
          proxyUrl,
          targetUrl: current.url,
          source: current.source,
          configuredUrl: current.configuredUrl,
          version: current.version,
          displayName: current.displayName,
          hostname: current.hostname,
          error: "",
          probedLocal: current.probedLocal,
        };
      },

      connect: async ({ url }) => {
        const normalized = normalizeHearthUrl(url);
        const probe = await probeHearth(normalized, 3500);
        if (!probe.ok) {
          throw new Error(probe.error || `无法连接到 ${normalized}`);
        }
        writeSavedHearthUrl(normalized, readStateDir(api));
        sessions.clear();
        const initialOrigins = await fetchHearthExternalOrigins(normalized, 2000);
        const { proxyUrl } = sessions.mint(normalized, initialOrigins);
        return {
          ok: true,
          state: "connected" as const,
          proxyUrl,
          targetUrl: normalized,
          source: "saved" as const,
          configuredUrl: normalized,
          version: probe.version,
          displayName: probe.displayName,
          hostname: probe.hostname,
          error: "",
          probedLocal: false,
        };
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
