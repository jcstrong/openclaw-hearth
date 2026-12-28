[English](README.md) · **简体中文**

# openclaw-hearth

把正式版 [Hearth](https://github.com/jcstrong/hearth) 个人主屏直接嵌入 OpenClaw Control UI：

- **原生左侧栏入口**：在 OpenClaw 左侧栏新增独立的 **Hearth** 图标（`assets/navigation-icon.svg`），点击即可在 OpenClaw 内打开完整的正式版 Hearth 主屏。
- **零配置本机自动检测**：OpenClaw 与 Hearth 运行在同一台机器上时，自动探测 `http://127.0.0.1:7700`（或 `HEARTH_URL`）并立即进入主屏。
- **引导式连接与安装**：本机尚未运行 Hearth 时，显示简洁的引导页，既可以连接局域网 / Tailscale 上已有的 Hearth，也可以让 OpenClaw 通过官方 Hearth Skill（`https://gethearth.pages.dev/skill.md`）自动安装。
- **经你确认后把提示词交给新的 OpenClaw 会话**：在 Hearth 内点击任意 **「复制给 Agent 的提示词」**按钮（接入 Agent、发布应用、制作/修改组件、制作交互预览、制作图标、适配应用）时，OpenClaw 会请求新建会话并把完整提示词填进输入框。OpenClaw 会显示是哪个 Hearth 提出的、提示词是什么，只有你确认后才打开会话——嵌入的 Hearth 属于上游内容，不会被直接采信。无论 Hearth 以中文（`【Hearth 任务】`）还是英文（`[Hearth Task]`）标注提示词均可。
- **同源网关代理**：通过需鉴权的同源 OpenClaw Gateway 代理（`/_openclaw_hearth/s/<session>/`）加载 Hearth、其 SSE 事件流、官方内置页面（`/apps/system/`、`/apps/containers/`）与沙箱组件 iframe（`/w/...`），避免 localhost 或 Tailscale HTTPS 下的 Mixed Content / CORS 问题。
- **内置 Hearth Skill**：随插件附带 `skills/hearth/SKILL.md`，OpenClaw Agent 开箱即了解 Hearth 的安装、MCP 接入、发布与组件验收规范。
- **跟随 OpenClaw 的语言**：插件没有独立的语言设置。界面提供英文、简体中文、繁体中文；错误信息、代理与内嵌的 Hearth 均跟随 OpenClaw Control UI 的语言（见[语言](#语言)）。

## 从 ClawHub 安装

```bash
openclaw plugins install openclaw-hearth
```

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
openclaw plugins install npm-pack:/tmp/openclaw-hearth-0.1.2.tgz --force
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
- 代理会话只能访问签发时对应的 Hearth origin：解析后的上游地址必须与该 origin 完全一致；形如网络路径引用的请求路径（`//host`、`/\host` 及其二者的百分号编码形式）会在转发任何内容之前被拒绝；外部嵌入（`__ext`）的重定向也只能落在其已加入允许列表的主机上。
- 转发给 Hearth 的请求头只有一份允许列表（内容协商、缓存校验、范围请求、`User-Agent`、`X-Hearth-Locale`）。Cookie、`Authorization`、网关凭据（`x-openclaw-*`）、转发元数据与 `Sec-Fetch-*` 都不会离开网关；上游的 `Set-Cookie` 也不会回传，网关 origin 因此不会积累来自 Hearth 的 Cookie。
- 每个上游请求都有空闲超时；SSE 事件流则改为按丢失的心跳次数来限定，沉默的上游不会让请求一直挂着。
- 嵌入的 Hearth 运行在**不透明 origin 的沙箱**里（iframe 的 `sandbox` 属性不含 `allow-same-origin`，并且代理对每一种浏览器可能当作可执行文档解析的响应——HTML，也包括 SVG、XHTML 等——都下发 CSP `sandbox`）。因此上游内容绝不会以 Control UI 的 origin 运行：拿不到网关凭据或 Cookie，没有共享存储，也读不到 Control UI 文档。上游自己的 CSP 保留在沙箱之后，其中的 `'self'` 会被显式改写为 Control UI 的 origin，因为在 WebKit 下不透明 origin 的文档里 `connect-src` 的 `'self'` 并不匹配。
- 帧与 Control UI 之间只通过 `postMessage` 通信：Control UI 把主题与调色板发给它所嵌入的那个帧，并且只接受来自该帧、来自不透明 origin（`null`）的消息；帧只接受来自网关自身 origin 的嵌入者发来的主题消息。来自帧的请求以 `Access-Control-Allow-Origin: null` 响应，且绝不带凭据；为其写操作授权的是路径中的会话 id。
- 来自嵌入 Hearth 的提示词绝不会自行创建会话。帧是不可信的上游内容，它的消息只是一份**提案**：Control UI 显示提案来自哪个 Hearth 以及提示词全文，只有在 Control UI 里由用户确认后，才新建会话——提示词只是一份草稿，绝不会自动发送。同一时间只保留一份待确认的提案，反复请求会被限速，而且只有可识别的 Hearth Agent 提示词才能被提出。（帧内另有一道「仅用户点击时才转发」的检查，那是纵深防御，不是同意本身。）
- 代理解码与改写的内容是有界的。上游响应体在事件循环之外以流方式解码，无论压缩后多小，解压输出超过固定大小即被截断；同时解码的数量受限，每个这样的响应都有处理时限——被攻破的上游无法用压缩炸弹耗尽网关。
- Hearth 嵌入的其他 origin 的页面绝不会持有 Hearth 会话。嵌入的 Hearth 给这类帧的地址只是一个入口：代理先核对该 origin 是否属于 Hearth 所嵌入的应用，再签发一个只绑定这一个 origin 的令牌，并把帧重定向到令牌自己的地址。此后该页面的 URL、资源与注入其中的桥接脚本只携带令牌。令牌只读、只在外部嵌入路由上有效（对 Hearth 路由与 Hearth 桥接脚本一律无效）、六小时后过期，并随会话结束或应用被移除而撤销。由 Hearth 自己提供的页面——其内置页面、其上的组件与托管应用——属于 Hearth 会话的一部分，与在 Hearth 中时一致。
- 代理响应设置 `Referrer-Policy: no-referrer` 与 `X-Content-Type-Options: nosniff`，打开外部地址时使用 `noopener,noreferrer`。
- 正式版 Hearth V0.1 本身没有登录机制；请让 Hearth 只绑定在可信的回环地址、局域网或 Tailscale tailnet 上。

## 许可证

Apache-2.0 — 见 [LICENSE](LICENSE)。
