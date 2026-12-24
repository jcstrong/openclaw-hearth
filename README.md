# openclaw-hearth

Embed your formal [Hearth](https://github.com/jcstrong/hearth) personal web-app home screen directly inside OpenClaw Control UI:

- **Native Left-Sidebar Entry**: Adds a dedicated **Hearth** icon (`assets/navigation-icon.svg`) to OpenClaw's left sidebar; clicking it opens your full formal Hearth home screen right inside OpenClaw.
- **Zero-Config Local Auto-Detection**: Automatically probes `http://127.0.0.1:7700` (or `HEARTH_URL`) when OpenClaw runs on the same machine as Hearth and opens your main screen immediately.
- **Guided Connect & Install Onboarding**: If Hearth is not yet running on the machine, presents a clean onboarding page to either connect an existing LAN / Tailscale Hearth URL or have OpenClaw install Hearth automatically via the official Hearth Skill (`https://gethearth.pages.dev/skill.md`).
- **One-Click Prompt Handoff to New OpenClaw Chat**: Clicking any **"Copy prompt for Agent"** button inside Hearth (Connect AI Agent, Publish App, Make/Edit Widget, Make Interactive Preview, Make Icon, Adapt App) automatically opens a new OpenClaw conversation with the full prompt pre-filled in the composer.
- **Same-Origin Gateway Proxy**: Serves Hearth, its SSE event stream, official builtin pages (`/apps/system/`, `/apps/containers/`), and sandboxed widget iframes (`/w/...`) through an authenticated same-origin OpenClaw Gateway proxy (`/_openclaw_hearth/s/<session>/`), avoiding Mixed Content or CORS issues over localhost or Tailscale HTTPS.
- **Bundled Hearth Skill**: Ships `skills/hearth/SKILL.md` so OpenClaw agents know Hearth's installation, MCP setup, publishing, and widget verification rules out of the box.

## Install from ClawHub

```bash
openclaw plugins install openclaw-hearth
```

After installation:

1. Open OpenClaw Control UI and click **Hearth** in the left sidebar.
2. If formal Hearth is already running locally on port `7700`, you will enter your Hearth home screen immediately.
3. Otherwise, enter an existing Hearth URL (e.g. `http://192.168.1.20:7700` or `https://my-host.ts.net:8443`) or click **「让 OpenClaw 帮我安装 Hearth」** to install it with OpenClaw.

Right-click the **Hearth** icon in the left sidebar at any time to open **连接设置…** (switch or reset the Hearth URL), **刷新 Hearth**, or **在新标签页打开 Hearth**.

## Connection Resolution

`openclaw-hearth` resolves your formal Hearth server in this order:

1. Saved connection from the Hearth page UI (`<OPENCLAW_STATE_DIR>/hearth/connection.json`)
2. Plugin config `url` (`plugins.entries.hearth.config.url`, optional)
3. `HEARTH_URL` environment variable on the OpenClaw Gateway process (optional)
4. Automatic local probe at `http://127.0.0.1:7700`

Right-click the **Hearth** icon in the left sidebar at any time to switch Hearth URLs, restore local auto-detection, reload, or open Hearth in a new browser tab.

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
openclaw plugins install npm-pack:/tmp/openclaw-hearth-0.1.0.tgz --force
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
- `Referrer-Policy: no-referrer` is set on proxied HTML responses and `noopener,noreferrer` is applied when opening external URLs.
- Formal Hearth V0.1 itself has no built-in login; keep Hearth bound to a trusted loopback, LAN, or Tailscale tailnet.

## License

Apache-2.0 — see [LICENSE](LICENSE).
