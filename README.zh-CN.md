[English](README.md) · **简体中文**

# openclaw-hearth

把正式版 [Hearth](https://github.com/jcstrong/hearth) 个人主屏直接嵌入 OpenClaw Control UI：

- **原生左侧栏入口**：在 OpenClaw 左侧栏新增独立的 **Hearth** 图标（`assets/navigation-icon.svg`），点击即可在 OpenClaw 内打开完整的正式版 Hearth 主屏。
- **零配置本机自动检测**：OpenClaw 与 Hearth 运行在同一台机器上时，自动探测 `http://127.0.0.1:7700`（或 `HEARTH_URL`）并立即进入主屏。
- **引导式连接与安装**：本机尚未运行 Hearth 时，显示简洁的引导页，既可以连接局域网 / Tailscale 上已有的 Hearth，也可以让 OpenClaw 使用插件内置的 `hearth` Skill（`skills/hearth/SKILL.md`）分步引导安装。
- **经你确认后把提示词交给新的 OpenClaw 会话**：在 Hearth 内点击任意 **「复制给 Agent 的提示词」**按钮（接入 Agent、发布应用、制作/修改组件、制作交互预览、制作图标、适配应用）时，OpenClaw 会请求新建会话并把完整提示词填进输入框。OpenClaw 会显示是哪个 Hearth 提出的、提示词是什么，只有你确认后才打开会话——嵌入的 Hearth 属于上游内容，不会被直接采信。无论 Hearth 以中文（`【Hearth 任务】`）还是英文（`[Hearth Task]`）标注提示词均可。
- **同源网关代理**：通过需鉴权的同源 OpenClaw Gateway 代理（`/_openclaw_hearth/s/<session>/`）加载 Hearth 与其 SSE 事件流，并将官方内置页面（`/apps/system/`、`/apps/containers/`）、沙箱组件 iframe（`/w/...`）与外部嵌入（`/__ext/...`）隔离在独立的只读能力令牌路由后，避免 localhost 或 Tailscale HTTPS 下的 Mixed Content / CORS 问题。
- **内置 Hearth Skill**：随插件附带 `skills/hearth/SKILL.md`，OpenClaw Agent 开箱即了解 Hearth 的安装、MCP 接入、发布与组件验收规范。
- **跟随 OpenClaw 的语言**：插件没有独立的语言设置。界面提供英文、简体中文、繁体中文；错误信息、代理与内嵌的 Hearth 均跟随 OpenClaw Control UI 的语言（见[语言](#语言)）。

## 从 ClawHub 安装

```bash
openclaw plugins install @jcstrong/openclaw-hearth
```

ClawHub 上的社区插件需要使用 `@发布者/包名` 格式安装（`@jcstrong/openclaw-hearth`）。

安装后：

1. 打开 OpenClaw Control UI，点击左侧栏的 **Hearth**。
2. 如果本机 `7700` 端口已运行正式版 Hearth，会直接进入你的 Hearth 主屏。
3. 否则，输入已有的 Hearth 地址（如 `http://192.168.1.20:7700` 或 `https://my-host.ts.net:8443`），或点击 **「让 OpenClaw 帮我安装 Hearth」**（英文界面为 **Let OpenClaw install Hearth**）让 OpenClaw 代为安装。

随时右键左侧栏的 **Hearth** 图标，可打开 **连接设置…**（切换或重置 Hearth 地址）、**刷新 Hearth**，或 **在新标签页打开 Hearth**。

## 连接解析

`openclaw-hearth` 按以下顺序解析正式版 Hearth 服务：

1. 在 Hearth 页面里保存的连接（`<OPENCLAW_STATE_DIR>/hearth/connection.json`）
2. 插件配置 `url`（`plugins.entries.hearth.config.url`，可选）
3. OpenClaw Gateway 进程上的 `HEARTH_URL` 环境变量（可选）
4. 自动探测本机 `http://127.0.0.1:7700`

随时右键左侧栏的 **Hearth** 图标，即可切换 Hearth 地址、恢复本机自动检测、刷新，或在新的浏览器标签页中打开 Hearth。

## 语言

插件没有独立的语言设置，所有界面都跟随 OpenClaw Control UI 的语言。

- **插件界面**（侧栏操作、引导页、连接设置、提示条）提供英文、简体中文与繁体中文。OpenClaw 的其他界面语言回退为英文。在 OpenClaw 里切换语言会立即生效，无需刷新页面，也不会丢失已输入的内容。
- **错误信息**由网关以稳定的错误码输出，再按你的语言渲染。代理的 JSON 错误会依据 `Accept-Language`（或会话的界面语言）选择语言，并通过 `Content-Language` 标明所用语言。
- **内嵌的 Hearth** 同样跟随 OpenClaw：代理会话会把界面语言传给 Hearth，因此即便浏览器是中文，英文的 OpenClaw 里显示的也是英文 Hearth。在 Hearth 自身设置里固定语言时，以 Hearth 的设置为准。
- **提示词接力**同时识别中英文的 Hearth Agent 提示词（`【Hearth 任务】` / `【Hearth 接入】` 与 `[Hearth Task]` / `[Hearth Connect]`）。

新增语言只需复制 `src/i18n/en.ts` 翻译一份，并在 `src/i18n/index.ts` 的 `SUPPORTED_LOCALES` 中登记。缺少词条会导致构建失败，`{占位符}` 不一致会导致 `npm test` 失败。

## 本地开发与测试

```bash
npm install
npm run build
npm run validate
npm test

# 本地安装进 OpenClaw
openclaw plugins install .
```

发布前验证与 ClawHub/npm 安装包完全一致的安装流程：

```bash
npm pack --pack-destination /tmp
openclaw plugins install npm-pack:/tmp/jcstrong-openclaw-hearth-0.1.5.tgz --force
openclaw plugins inspect hearth --runtime --json
```

## 发布到 ClawHub

```bash
npm i -g clawhub
clawhub login
clawhub package publish . --dry-run
clawhub package publish .
```

## 安全说明

- 代理路由（`/_openclaw_hearth`）需要通过 OpenClaw 已鉴权的 `operator.write` 功能动作（`mintSession`）签发的每会话 128 位随机能力令牌，并对所有写方法（`POST`、`PUT`、`PATCH`、`DELETE`）校验同源的 `Sec-Fetch-Site` / `Origin`。
- 主 Hearth 会话的写操作（`POST`、`PUT`、`PATCH`、`DELETE`）还必须携带仅注入主帧 `__bridge.js` 闭包的独立 128 位 `X-OpenClaw-Hearth-Write` 请求头（绝不出现在 URL、重定向、小组件/内置页或外部嵌入中），服务端以常量时间比对校验，并在转发至上游前剥离。
- 主代理会话采用 6 小时空闲过期 + 24 小时绝对有效期；子令牌（小组件、内置页、外部嵌入）各自在 6 小时后绝对过期且不会保活父会话，随 `prune()` 自动清理，并在父会话结束时立即撤销。
- 代理会话只能访问签发时对应的 Hearth origin：解析后的上游地址必须与该 origin 完全一致；所有代理路由都会在转发前拒绝形如网络路径引用的请求路径（`//host`、`/\host` 及其百分号编码形式）。
- 请求头与响应头均采用集中式白名单过滤。仅转发安全请求头（内容协商、缓存校验、范围请求、`User-Agent`、`X-Hearth-Locale`），Cookie、`Authorization`、网关凭据（`x-openclaw-*`）、转发元数据与 `Sec-Fetch-*` 均不会离开网关；主路由、只读子页面与外部嵌入三条代理路径仅回传渲染、缓存、下载与流式传输所需的安全响应头，天然阻断 `Clear-Site-Data`、`Set-Cookie`、`Strict-Transport-Security`、`Alt-Svc`、`WWW-Authenticate`、`NEL`、`Report-To`、`Reporting-Endpoints`、`Service-Worker-Allowed`、`Permissions-Policy`、`Document-Policy`、`Origin-Agent-Cluster`、`Cross-Origin-*`、`Refresh` 等所有影响网关 origin 浏览器状态的响应头。主路由上游 `Location` 重定向仅允许解析到当前会话 Hearth origin 的安全路径并改写，跨源、网络路径或非 `http(s)` 重定向一律拒绝（`502`）。
- 经代理上传的客户端请求体上限为 16 MiB；探测与白名单 JSON 读取超出字节上限时会立即销毁上游响应流。
- 每个上游请求都有空闲超时；SSE 事件流则改为按丢失的心跳次数来限定，沉默的上游不会让请求一直挂着。
- 嵌入的 Hearth 运行在**不透明 origin 的沙箱**里（iframe 的 `sandbox` 属性不含 `allow-same-origin`，并且代理对每一种浏览器可能当作可执行文档解析的响应——HTML，也包括 SVG、XHTML 等——都下发 CSP `sandbox`）。因此上游内容绝不会以 Control UI 的 origin 运行：拿不到网关凭据或 Cookie，没有共享存储，也读不到 Control UI 文档。上游自己的 CSP 保留在沙箱之后，其中的 `'self'` 会被显式改写为 Control UI 的 origin，因为在 WebKit 下不透明 origin 的文档里 `connect-src` 的 `'self'` 并不匹配。
- 帧与 Control UI 之间只通过 `postMessage` 通信：Control UI 把主题与调色板发给它所嵌入的那个帧，并且只接受来自该帧、来自不透明 origin（`null`）的消息；帧只接受来自网关自身 origin 的嵌入者发来的主题消息。CORS 预检（`OPTIONS`）必须在验证路径中的能力令牌有效后才返回该令牌实际允许的方法与请求头。不透明 origin 请求以 `Access-Control-Allow-Origin: null` 响应（绝不返回 `*`，绝不带凭据）；非不透明请求的 `Access-Control-Allow-Origin` 仅在请求 `Origin` 与网关 `Host` 同源时才回显。
- 来自嵌入 Hearth 的提示词绝不会自行创建会话。帧是不可信的上游内容，它的消息只是一份**提案**：Control UI 显示提案来自哪个 Hearth 以及提示词全文，只有在 Control UI 里由用户确认后，才新建会话——提示词只是一份草稿，绝不会自动发送。同一时间只保留一份待确认的提案，反复请求会被限速，而且只有可识别的 Hearth Agent 提示词才能被提出。（帧内另有一道「仅用户点击时才转发」的检查，那是纵深防御，不是同意本身。）
- 代理解码与改写的内容是有界的。上游响应体在事件循环之外以流方式解码，无论压缩后多小，解压输出超过固定大小即被截断；同时解码的数量受限，每个这样的响应都有处理时限——被攻破的上游无法用压缩炸弹耗尽网关。
- 小组件/预览页（`/w/*`）、官方内置页（`/apps/<id>/`）与第三方外部嵌入（`/__ext/...`）均不会持有主 Hearth 会话或写能力。访问这些入口会重定向到独立的只读令牌路由（`/_openclaw_hearth/w/<token>/` 或 `/_openclaw_hearth/x/<token>/`）：
  - 小组件与内置页令牌仅允许只读（`GET`/`HEAD`，写操作返回 `405`）并受严格只读路由白名单限制（非白名单路由返回 `403`），不含 `sid`、`writeToken` 或提示词交接逻辑，且代理不会为其伪造 `Sec-Fetch-Site: same-origin`。
  - 外部嵌入令牌仅允许只读、严格绑定单一 origin（禁止 302 跨跳到白名单中的其他应用 origin 及 `https` → `http` 协议降级），仅在 `/_openclaw_hearth/x/<token>/` 上有效，6 小时后绝对过期，并随会话结束或 Hearth 移除应用而撤销。
- 随包附带的 `skills/hearth/SKILL.md` 仅在用户明确要求安装、连接或操作 Hearth 时触发；涉及安装脚本、SSH 检查/配置或 `systemd --user` 服务操作前必须征得用户明确确认，且不会写入其他客户端的全局 Skills 目录（如 `~/.claude/skills/` 或 `~/.codex/skills/`）。
- 代理响应设置 `Referrer-Policy: no-referrer` 与 `X-Content-Type-Options: nosniff`，打开外部地址时使用 `noopener,noreferrer`。
- 正式版 Hearth V0.1 本身没有登录机制；请让 Hearth 只绑定在可信的回环地址、局域网或 Tailscale tailnet 上。

## 许可证

Apache-2.0 — 见 [LICENSE](LICENSE)。
