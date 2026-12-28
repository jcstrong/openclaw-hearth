/**
 * English message catalog — the source of truth for message keys.
 *
 * Every other locale must define exactly these keys (its catalog is typed as
 * `Record<MessageKey, string>`), and every `{placeholder}` must be kept in every
 * translation. To add a locale, create a sibling catalog and list it in
 * `SUPPORTED_LOCALES` in `index.ts`.
 */
export const en = {
  "nav.reload": "Reload Hearth",
  "nav.connectionSettings": "Connection settings…",
  "nav.openExternal": "Open Hearth in new tab",
  "action.prefillPrompt": "Fill Hearth prompt",

  "source.autoLocal": "Auto-detected local",
  "source.saved": "Saved in plugin",
  "source.config": "OpenClaw plugin config",
  "source.none": "Not configured",

  "loading.detecting": "Detecting local or configured Hearth…",

  "chat.createFailed": "Failed to create a new conversation",
  "chat.copiedFallback":
    "Prompt copied to clipboard, but failed to open a new conversation ({detail})",
  "handoff.title": "Hearth wants to open a new conversation",
  "handoff.from": "From: {name} ({host})",
  "handoff.fromUnknown": "From: the embedded Hearth",
  "handoff.note": "The prompt only fills the composer of a new conversation. Nothing is sent unless you send it.",
  "handoff.confirm": "Open new conversation",
  "handoff.dismiss": "Dismiss",

  "settings.title": "Hearth Connection Settings",
  "settings.currentUrl": "Current URL",
  "settings.source": "Connection source",
  "settings.instanceName": "Instance name",
  "settings.version": "Version",
  "settings.newUrlAria": "New Hearth URL",
  "settings.switchConnect": "Switch & Connect",
  "settings.connecting": "Connecting…",
  "settings.resetAutoDetect": "Disconnect & restore auto-detect",
  "settings.openNewTab": "Open in new tab",
  "settings.close": "Close",

  "onboarding.title": "Connect or Install Hearth",
  "onboarding.subUnreachable":
    "Configured Hearth ({url}) is currently unreachable. Retry, switch to another address, or install formal Hearth.",
  "onboarding.subNotConfigured":
    "No formal Hearth instance was detected on the OpenClaw host's default port (http://127.0.0.1:7700). Connect an existing instance or install Hearth to open your home screen here.",
  "onboarding.retry": "Retry connection",
  "onboarding.clearAndDetect": "Clear saved URL & detect local",
  "onboarding.connectTitle": "1. Connect to an existing Hearth",
  "onboarding.connectDesc":
    "If formal Hearth is already running on another local port, a LAN Linux host, or Tailscale, enter its URL to open your home screen.",
  "onboarding.connectPlaceholder": "http://127.0.0.1:7700 or http://192.168.1.20:7700",
  "onboarding.connectUrlAria": "Hearth server URL",
  "onboarding.connectBtn": "Connect Hearth",
  "onboarding.connectHint":
    'Tip: Hearth is served through OpenClaw Gateway\'s same-origin proxy. Clicking a "Copy prompt for Agent" button inside Hearth makes OpenClaw ask you to open a new chat with the prompt pre-filled; nothing is opened until you confirm in OpenClaw.',
  "onboarding.installTitle": "2. Haven't installed formal Hearth yet?",
  "onboarding.installBadge": "Recommended: install via OpenClaw",
  "onboarding.installDesc":
    "Formal Hearth is a single zero-dependency binary for Linux (amd64 / arm64, systemd --user) listening on port 7700 by default. Let OpenClaw install Hearth and configure MCP on this machine or a remote Linux host:",
  "onboarding.installWithOpenClaw": "Let OpenClaw install Hearth",
  "onboarding.recheck": "I've installed it, re-check",
  "onboarding.manualLabel": "Or review the script first, then run this command on your Linux host:",
  "onboarding.copyCmd": "Copy command",
  "onboarding.copied": "Copied",
  "onboarding.copyFailed": "Copy failed",
  "onboarding.installSkillPrompt": [
    "Please help me install formal Hearth and configure its MCP integration using the bundled `hearth` skill included with this plugin.",
    "",
    "Ask for my explicit confirmation before running any installation script, modifying SSH config/keys, or registering a systemd --user service. If this machine is Linux with systemd --user, explain the local setup (default port 7700); for another Linux host over LAN or Tailscale, wait for me to confirm the target host and guide me step by step. Once installed, share the Hearth URL so I can open it in OpenClaw.",
  ].join("\n"),

  // Errors. The gateway side emits a stable `code` plus `params` (see `ErrorInfo`) instead
  // of prose, so the Control UI can render them in the user's language and re-render on a
  // live language switch. `error.*` messages are rendered by both the browser and Node.

  // URL validation (`normalizeHearthUrl`).
  "error.url.empty": "Enter a Hearth URL, for example http://127.0.0.1:7700",
  "error.url.invalid": "That Hearth URL is not valid. Enter a full http:// or https:// address.",
  "error.url.scheme": "Hearth URLs must use http:// or https://",
  "error.url.noHost": "The Hearth URL is missing a host name",
  "error.url.credentials": "The Hearth URL must not contain a username or password",

  // Probing a Hearth server.
  "error.probe.unreachable": "Could not reach {url} ({reason})",
  "error.probe.notHearth": "Could not confirm Hearth at {url} (/healthz returned HTTP {status})",
  "error.probe.version": "{url} is reachable but is not a formal Hearth server (/api/version check failed)",

  // Network causes, nested under `probe.unreachable` as `{reason}`.
  "error.net.invalidUrl": "Invalid URL",
  "error.net.timeout": "Connection timed out",
  "error.net.refused": "Connection refused",
  "error.net.notFound": "Host not found: {host}",
  "error.net.unreachable": "Network unreachable ({address})",
  "error.net.reset": "Connection reset",
  "error.net.tls": "TLS certificate verification failed",
  "error.net.aborted": "Connection aborted",
  "error.net.error": "Network error: {message}",

  // JSON error bodies returned by the same-origin proxy (negotiated via Accept-Language).
  "error.proxy.bad_request": "Invalid request URL",
  "error.proxy.unauthorized": "Missing or invalid Hearth proxy session",
  "error.proxy.session_expired": "Hearth proxy session expired",
  "error.proxy.invalid_origin": "Invalid external origin",
  "error.proxy.origin_not_allowlisted": "External origin is not in Hearth's registered app allowlist",
  "error.proxy.bad_upstream": "Invalid upstream URL",
  "error.proxy.redirect_blocked": "External redirect blocked",
  "error.proxy.ext_proxy_error": "Failed to proxy external page ({message})",
  "error.proxy.ext_unreachable": "Could not reach the external site ({message})",
  "error.proxy.forbidden_origin": "Cross-origin write rejected",
  "error.proxy.forbidden_write": "Missing or invalid Hearth write capability",
  "error.proxy.readonly_route_denied": "This Hearth route is not permitted for read-only embedded views",
  "error.proxy.payload_too_large": "Request body exceeds the proxy size limit",
  "error.proxy.too_large": "Upstream response too large to rewrite",
  "error.proxy.busy": "Too many Hearth responses are being decoded right now; try again shortly",
  "error.proxy.slow_upstream": "Hearth took too long to send this response",
  "error.proxy.apps_read_failed": "Failed to read /api/ui/apps",
  "error.proxy.rewrite_failed": "Failed to rewrite Hearth response ({message})",
  "error.proxy.hearth_unreachable": "Could not reach Hearth ({message})",
} as const;

export type MessageKey = keyof typeof en;
