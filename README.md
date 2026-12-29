**English** · [简体中文](README.zh-CN.md)

# openclaw-hearth

Embed your formal [Hearth](https://github.com/jcstrong/hearth) personal web-app home screen directly inside OpenClaw Control UI:

- **Native Left-Sidebar Entry**: Adds a dedicated **Hearth** icon (`assets/navigation-icon.svg`) to OpenClaw's left sidebar; clicking it opens your full formal Hearth home screen right inside OpenClaw.
- **Zero-Config Local Auto-Detection**: Automatically probes `http://127.0.0.1:7700` (or `HEARTH_URL`) when OpenClaw runs on the same machine as Hearth and opens your main screen immediately.
- **Guided Connect & Install Onboarding**: If Hearth is not yet running on the machine, presents a clean onboarding page to either connect an existing LAN / Tailscale Hearth URL or have OpenClaw guide installation using the bundled `hearth` skill (`skills/hearth/SKILL.md`).
- **Prompt Handoff to a New OpenClaw Chat, on Your Confirmation**: Clicking any **"Copy prompt for Agent"** button inside Hearth (Connect AI Agent, Publish App, Make/Edit Widget, Make Interactive Preview, Make Icon, Adapt App) makes OpenClaw ask you to open a new conversation with the full prompt pre-filled in the composer. OpenClaw shows which Hearth asked and what the prompt says, and opens the conversation only when you confirm — the embedded Hearth is upstream content and is never taken at its word. Prompts labelled in Chinese (`【Hearth 任务】`) or English (`[Hearth Task]`) are both recognised.
- **Same-Origin Gateway Proxy**: Serves Hearth and its SSE event stream through an authenticated same-origin OpenClaw Gateway proxy (`/_openclaw_hearth/s/<session>/`), and isolates official builtin pages (`/apps/system/`, `/apps/containers/`), widget iframes (`/w/...`), and external embeds (`/__ext/...`) behind separate read-only capability tokens, avoiding Mixed Content or CORS issues over localhost or Tailscale HTTPS.
- **Bundled Hearth Skill**: Ships `skills/hearth/SKILL.md` so OpenClaw agents know Hearth's installation, MCP setup, publishing, and widget verification rules out of the box.
- **Follows OpenClaw's Language**: The plugin has no language setting of its own. Its UI ships English, 简体中文, and 繁體中文; error messages, the proxy, and the embedded Hearth all follow the OpenClaw Control UI language (see [Languages](#languages)).

## Install from ClawHub

```bash
openclaw plugins install @jcstrong/openclaw-hearth
```

Community plugins on ClawHub are installed using the qualified `@publisher/package` form (`@jcstrong/openclaw-hearth`).

After installation:

1. Open OpenClaw Control UI and click **Hearth** in the left sidebar.
2. If formal Hearth is already running locally on port `7700`, you will enter your Hearth home screen immediately.
3. Otherwise, enter an existing Hearth URL (e.g. `http://192.168.1.20:7700` or `https://my-host.ts.net:8443`) or click **Let OpenClaw install Hearth** (**「让 OpenClaw 帮我安装 Hearth」** in Chinese) to install it with OpenClaw.

Right-click the **Hearth** icon in the left sidebar at any time to open **Connection settings…** (**连接设置…**; switch or reset the Hearth URL), **Reload Hearth** (**刷新 Hearth**), or **Open Hearth in new tab** (**在新标签页打开 Hearth**).

## Connection Resolution

`openclaw-hearth` resolves your formal Hearth server in this order:

1. Saved connection from the Hearth page UI (`<OPENCLAW_STATE_DIR>/hearth/connection.json`)
2. Plugin config `url` (`plugins.entries.hearth.config.url`, optional)
3. `HEARTH_URL` environment variable on the OpenClaw Gateway process (optional)
4. Automatic local probe at `http://127.0.0.1:7700`

Right-click the **Hearth** icon in the left sidebar at any time to switch Hearth URLs, restore local auto-detection, reload, or open Hearth in a new browser tab.

## Languages

The plugin has no language setting of its own; every surface follows the OpenClaw Control UI language.

- **Plugin UI** (sidebar actions, onboarding, connection settings, toasts) ships English, 简体中文, and 繁體中文. Any other OpenClaw UI language falls back to English. Switching the language in OpenClaw takes effect immediately, without reloading the page or losing what you typed.
- **Error messages** are emitted by the gateway as stable codes and rendered in your language. The proxy negotiates JSON error bodies from `Accept-Language` (or the session's UI language) and names the language used in `Content-Language`.
- **Embedded Hearth** follows OpenClaw as well: the proxy session carries the UI language to Hearth, so an English OpenClaw shows an English Hearth even in a Chinese browser. A language pinned in Hearth's own settings always wins.
- **Prompt handoff** recognizes Hearth agent prompts in either language (`【Hearth 任务】` / `【Hearth 接入】` and `[Hearth Task]` / `[Hearth Connect]`).

To add a language, copy `src/i18n/en.ts`, translate it, and list it in `SUPPORTED_LOCALES` in `src/i18n/index.ts`. The build fails on missing keys and `npm test` fails on mismatched `{placeholders}`.

## Local Development & Testing

```bash
npm install
npm run build
npm run validate
npm test

# Install locally into OpenClaw
openclaw plugins install .
```

To verify the exact ClawHub/npm tarball install flow before publishing:

```bash
npm pack --pack-destination /tmp
openclaw plugins install npm-pack:/tmp/jcstrong-openclaw-hearth-0.1.5.tgz --force
openclaw plugins inspect hearth --runtime --json
```

## Publish to ClawHub

```bash
npm i -g clawhub
clawhub login
clawhub package publish . --dry-run
clawhub package publish .
```

## Security Notes

- The Gateway proxy route (`/_openclaw_hearth`) requires a per-session 128-bit random capability token minted exclusively via OpenClaw's authenticated `operator.write` feature action (`mintSession`), and enforces same-origin `Sec-Fetch-Site` / `Origin` checks on all write methods (`POST`, `PUT`, `PATCH`, `DELETE`).
- Writes (`POST`, `PUT`, `PATCH`, `DELETE`) on a main Hearth session additionally require a separate 128-bit `X-OpenClaw-Hearth-Write` capability header injected only into the main frame's `__bridge.js` closure — never placed in URLs, redirects, widget/builtin pages, or external embeds — and verified in constant time. That header is stripped before forwarding upstream.
- Main proxy sessions expire after 6 hours of inactivity and have a 24-hour absolute lifetime; sub-tokens (widgets, builtin pages, external embeds) expire independently after 6 hours without refreshing the parent session's idle timer, are pruned automatically, and are revoked when the parent session ends.
- A proxy session can only ever reach the Hearth origin it was minted for. The resolved upstream URL must have exactly that origin; a request path that reads as a network-path reference (`//host`, `/\host`, or a percent-encoded form of either) is refused before anything is forwarded across all proxy routes.
- Both request and response headers use centralized allow-lists. Only safe request headers (content negotiation, cache validators, ranges, `User-Agent`, `X-Hearth-Locale`) reach Hearth — cookies, `Authorization`, gateway credentials (`x-openclaw-*`), forwarding metadata and `Sec-Fetch-*` never leave the gateway. Upstream responses across all proxy branches (main, read-only subpages, and external embeds) forward only safe rendering/caching/streaming headers; origin-affecting browser controls (`Clear-Site-Data`, `Set-Cookie`, `Strict-Transport-Security`, `Alt-Svc`, `WWW-Authenticate`, `NEL`, `Report-To`, `Reporting-Endpoints`, `Service-Worker-Allowed`, `Permissions-Policy`, `Document-Policy`, `Origin-Agent-Cluster`, `Cross-Origin-*`, `Refresh`, etc.) are never passed to the gateway origin. Upstream `Location` redirects on the main route are rewritten only when they resolve to the session's own Hearth origin with a safe path; cross-origin, network-path, or non-`http(s)` redirects are blocked (`502`).
- Request bodies uploaded through the proxy are capped at 16 MiB, and upstream probe/allowlist JSON reads destroy the response stream immediately if they exceed their byte limits.
- Every upstream request has an idle timeout; an SSE event stream is bounded by missed heartbeats instead, so a silent upstream never holds a request open.
- The embedded Hearth runs in an **opaque-origin sandbox** (the iframe's `sandbox` attribute without `allow-same-origin`, and a CSP `sandbox` on every proxied response a browser can turn into a scriptable document — HTML, but also an SVG or XHTML file). Upstream content therefore never runs with the Control UI's origin: it gets no gateway credentials or cookies, no shared storage, and cannot read the Control UI document. The upstream's own CSP is kept behind the sandbox, with `'self'` spelled out as the Control UI's origin, because an opaque-origin document does not match `'self'` for `connect-src` in WebKit.
- The frame and the Control UI talk only through `postMessage`: the Control UI sends the theme and palette to the frame it embedded, and accepts messages only from that frame and only from the opaque origin (`null`); the frame accepts theme messages only from its embedder on the gateway's own origin. CORS preflights (`OPTIONS`) are answered only after validating the capability token in the path, returning only the methods and headers permitted for that exact capability. Requests from opaque-origin frames receive `Access-Control-Allow-Origin: null` (never `*`, never with credentials), and non-opaque `Access-Control-Allow-Origin` echoing is permitted only when the incoming `Origin` matches the gateway `Host`.
- A prompt from the embedded Hearth never creates a conversation by itself. The frame is untrusted upstream content, so its message is only a **proposal**: the Control UI shows the Hearth it came from and the prompt itself, and opens the new conversation — with the prompt as a draft that is never sent automatically — only when the user confirms in the Control UI. One proposal waits at a time, a page that keeps asking is rate-limited, and only a recognisable Hearth agent prompt can be proposed at all. (The frame also forwards a prompt only during a user click; that is defense in depth, not the consent.)
- What the proxy decodes and rewrites is bounded. Upstream bodies are decoded off the event loop in a stream and cut off at a fixed decoded size whatever their compressed size, only a few are decoded at once, and every such response is under a deadline — a hostile upstream cannot exhaust the gateway with a compressed body.
- Widget/preview pages (`/w/*`), official builtin pages (`/apps/<id>/`), and third-party external embeds (`/__ext/...`) never hold the main Hearth session or write capability. Entering any of them redirects to a separate read-only token route (`/_openclaw_hearth/w/<token>/` or `/_openclaw_hearth/x/<token>/`):
  - Widget and builtin tokens are read-only (`GET`/`HEAD`, writes return `405`) and restricted to explicit read-only route allowlists (non-allowlisted routes return `403`). They never carry `sid`, `writeToken`, or prompt-handoff logic, and the proxy does not forge `Sec-Fetch-Site: same-origin` for them.
  - External embed tokens are read-only, bound to a single origin (redirects to other allowlisted origins and `https` → `http` downgrades are blocked), valid on `/_openclaw_hearth/x/<token>/` alone, expire after 6 hours, and are revoked when the session ends or Hearth removes the app.
- The bundled `skills/hearth/SKILL.md` only triggers when the user explicitly asks to install, connect, or work with Hearth. It instructs the agent to ask for explicit user confirmation before running install scripts, checking or editing SSH configuration, or managing `systemd --user` services, and never writes to other clients' global skills directories (such as `~/.claude/skills/` or `~/.codex/skills/`).
- `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff` are set on proxied responses, and `noopener,noreferrer` is applied when opening external URLs.
- Formal Hearth V0.1 itself has no built-in login; keep Hearth bound to a trusted loopback, LAN, or Tailscale tailnet.

## License

Apache-2.0 — see [LICENSE](LICENSE).
