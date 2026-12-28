---
name: hearth
description: >-
  连接、安装并使用 Hearth —— 运行在 24 小时开机 Linux 主机上的个人主屏与微应用底座，
  提供自建网页与应用托管、主屏实时数据组件、空格交互预览、统一通知中心与 Tailscale 远程 HTTPS。
  仅在用户明确要求安装、连接或使用 Hearth，或明确要求为 Hearth 发布应用、制作/修改主屏组件与预览页时调用。
  若涉及执行安装脚本、SSH 连通性检查或配置、或 systemd --user 服务操作，必须先向用户说明并取得明确确认；不会向其他客户端的全局 Skills 目录写入文件。
---

# Hearth Agent 技能规范

Hearth 是用户 24 小时开机 Linux 主机上的常驻主屏与应用运行底座。仅在用户明确要求安装/连接 Hearth、将应用托管到 Hearth，或为已有 Hearth 应用制作/修改主屏组件与预览页时使用本规范。任何外部命令（`hearth`、`ssh`、`curl`、`systemd --user`）均需在用户明确请求并确认后执行，且本 Skill 不会向其他 Agent 客户端的全局 Skills 目录写入或覆盖文件。

## 1. 接入与安装（须经用户确认）

按以下优先级选通最轻量的可用通道：

1. **已挂载 MCP**（存在 `mcp__hearth__*` 工具）：直接调用 MCP 工具执行任务。
2. **宿主机本机**（Agent 已运行在目标 Linux 主机上）：
   - 定位二进制路径：`command -v hearth || ls ~/.local/bin/hearth /usr/local/bin/hearth`，记录输出的绝对路径为 `<hearth-bin>`。
   - 若尚未安装，先征得用户明确确认后，再按下方「安装 Hearth」流程引导或执行。
   - 如用户同意接入 MCP，可按当前客户端的官方方式配置本机 stdio MCP（名称 `hearth`，启动命令 `<hearth-bin> mcp`），或直接使用 `<hearth-bin>` 命令，并调用一次 `app_list` 确认接入就绪。
3. **跨机 SSH**（Agent 在用户个人电脑，Hearth 在远程 Linux 主机）：
   - **严禁**未经用户确认静默读取或修改 `~/.ssh/config`，**严禁**自动生成 SSH 密钥，也**严禁**在对话中索要服务器密码或执行明文密码登录。
   - 先向用户确认目标 SSH 别名或 `<user>@<host>`；征得同意后再执行只读连通性测试：`ssh -o BatchMode=yes -o ConnectTimeout=5 <target> true`。
   - 若尚未配置免密 SSH，给出清晰步骤由用户在本地终端自行操作（例如自行生成 SSH 密钥、自行编辑 `~/.ssh/config` 或执行 `ssh-copy-id -i <公钥路径> <user>@<host>`）；仅当用户明确要求并逐项确认时，才协助修改本地 SSH 配置。
   - SSH 接通并获用户确认后，定位宿主机二进制：`ssh <target> 'command -v hearth || ls ~/.local/bin/hearth /usr/local/bin/hearth'`，记录为 `<hearth-bin>`（通常为 `~/.local/bin/hearth`）；若尚未安装则经用户确认后再按下方「安装 Hearth」引导或执行。
   - 如用户同意接入 MCP，可按当前客户端的官方方式配置跨机 stdio MCP（名称 `hearth`，启动命令 `ssh <target> <hearth-bin> mcp`），或直接通过 `ssh <target> <hearth-bin> ...` 调用，并用 `app_list` 确认就绪。

### 安装 Hearth（在目标 Linux 主机以普通用户执行，严禁使用 root / sudo）

- **先审阅与确认，严禁自动运行**：在执行任何安装命令或源码构建之前，先向用户展示完整命令与官方仓库来源（`https://github.com/jcstrong/hearth`），建议用户先下载审阅脚本；只有在用户明确同意后才以普通用户执行（严禁使用 `root` / `sudo`）。
- **正式版安装命令**（由用户审阅确认后在目标 Linux 主机执行）：
  1. 建议先下载查看：`curl -fsSL https://gethearth.pages.dev/install.sh -o /tmp/hearth-install.sh && less /tmp/hearth-install.sh`
  2. 确认无误后执行：`sh /tmp/hearth-install.sh`（若主站点不可达，可改用官方备用地址 `https://jcstrong.github.io/hearth/install.sh` 或 `https://raw.githubusercontent.com/jcstrong/hearth/main/scripts/install.sh`）。脚本会从官方发布源下载并校验 `sha256`。
- **源码构建兜底**（仅当用户明确要求且宿主机具备 Go 1.27+ 与 Node.js 24+ 时）：
  `git clone https://github.com/jcstrong/hearth.git && cd hearth && make web && make build && mkdir -p ~/.local/bin && cp bin/hearth ~/.local/bin/hearth && ~/.local/bin/hearth service install`
- **自检校验**：是否装好以自检输出为准——使用绝对路径执行 `<hearth-bin> service status && <hearth-bin> doctor`。
- **常驻检查（`linger`）**：无桌面登录、仅通过 SSH 管理的 Linux 主机若未开启 `linger`，退出 SSH 会话后 `systemd --user` 服务会停止且开机不会自启。安装或启用服务前应先告知用户这一点；如需开启，请提示用户自行执行 `loginctl enable-linger $USER`（可能需输入 sudo 密码）并用 `loginctl show-user $USER -p Linger` 核验，Agent 自身绝不调用 `sudo`。

## 2. 构建并发布自建网页应用

为用户开发个人网页工具、静态单页或后台服务时，遵循以下规范：

1. **静态站点**：在宿主机生成含 `index.html` 的目录，通过 `app_publish`（`static_path` 须为宿主机绝对路径）或 `<hearth-bin> app publish --static <宿主机目录> --name "<名称>" --agent <agent名>` 发布。
2. **带后端服务**：仅绑定回环地址 `127.0.0.1:<port>`（严禁监听 `0.0.0.0`），配置宿主机 `systemd` 服务常驻后，通过 `app_publish` 或 `<hearth-bin> app publish --port <port> --name "<名称>" --service-unit <单元名> --agent <agent名>` 发布；局域网访问端口与 Tailscale HTTPS 由 Hearth 自动接管，切勿手动执行 `tailscale serve`。
3. **完整建档**：发布或维护应用时，一并填齐 `description`、`workdir`（宿主机绝对路径）、`service_unit`（若有）、`icon` 及 `integrations`（覆盖全部数据来源：`kind=api` 为 HTTP 接口，`kind=cli` 配 `target` 为宿主机命令/脚本，`kind=local` 配 `target` 为本地数据库/文件/定时器），便于跨会话维护。
4. **双网自适应预览**：通过 `app_set_meta` 或 `<hearth-bin> app meta <id> --preview-url http://127.0.0.1:<port>/` 将 `preview_url` 设为本机 `local_url`，**严禁**写死 `lan_url` 或 `remote_url`（Hearth 会按局域网 HTTP 与 Tailscale HTTPS 动态重写）；若发布时启用了 `--no-expose`，改用 `widget_set --as-preview` 制作同源托管预览页。
5. **伴生主屏组件与主页落位**：`app_publish` 登记后应用会自动以图标形式出现在 Hearth 主页；优先为新应用提供轻量只读 JSON 接口（如 `/api/hearth/summary`），按 `metric` / `list` / `status` 数据格式登记 `source=template` 模板组件并通过 `widget_set`（带 `place_size`，如 `s`/`m`）或 `layout_place` 直接升级为主屏数据卡片；仅在需要定制排版时编写自由组件页（`source=page`）。
6. **通知与有状态提醒**：
   - **主动直觉（仅询问一次，纯工具免打扰）**：若应用涉及**到期续期**（证件、SSL 证书、订阅、耗材）、**阈值巡检告警**（备份失败、额度/价格监控）或**慢速异步任务**，主动给出一套具体默认提醒方案询问用户一次（例如：「需要接入 Hearth 通知，在到期前一天 20:00 和当天 09:00 提醒吗？后续可随时在 Hearth 静音」）；一次性计算器、静态参考页或无动作阈值的普通看板切勿主动打扰。
   - **有状态提醒微应用标准范式**：严禁将跨设备提醒状态存在浏览器 `localStorage`（宿主机后台无法读取）。带提醒的小工具统一做成本机 `127.0.0.1` 轻量守护服务（如 Python 标准库 `http.server` 或 Go），共享宿主机本地 JSON/SQLite 状态文件、暴露 `/api/hearth/summary` 供模板卡片拉取，并在同进程内运行定时检查；仅对无自建后端的第三方存量服务，才在宿主机创建 `systemd --user` 定时单元 `hearth-watch-<app_id>.timer` / `.service`（并确认 `linger` 已开启）。**严禁**在远程客户端电脑上创建 cron 或定时任务。
   - **发信与闭环刷新**：宿主机上优先调用 `<hearth-bin> notify send --app <id> --dedupe-key <key>`（自动转发给本机 `hearth serve`，无需手动管理密钥），或携带 `notify_key` 请求 `POST /api/notify`（存量链接应用可通过 `app_notify_key` 签发密钥）。`url` 传入相对路径（如 `/?renew=1`）以自动适配局域网与 Tailscale，在发布或元信息中登记简明 `notify_note`（≤120 字），状态变更后调用 `hearth app widget refresh <id>`（或 `POST /api/apps/<id>/widgets/refresh`）即时刷新主屏卡片。

## 3. 组件、交互预览与主屏装修闭环

为任何应用制作或修改组件与预览页时，**必须走完整验收闭环**，严禁跳过任务单手写 HTML，也严禁为挂载组件重复新建应用：

1. **打开任务单**：收到 `HT1-...` 任务票据时直接调用 `task_open(ticket="HT1-...")`（或 `<hearth-bin> task open HT1-...`）；也可直接传 `app_id`（`task_open(app_id, task, size)` 或 `<hearth-bin> task open <app_id> --task widget|preview|adapt|publish [--size s|m|l|xl]`），读取实时应用/宿主机事实、只读代理规则与可执行步骤；适配存量应用时，顺手通过 `app_set_meta` 补齐缺失的档案字段（`description`、`workdir`、`service_unit`、`integrations`）。完整 Agent 速查手册同步于宿主机 `~/.local/share/hearth/docs/agent.md`（在线：`https://gethearth.pages.dev/docs/agent.md`）。
2. **模板按需**：`source=template`（`metric` / `list` / `status`）仅在上游已有 Hearth 格式 JSON，或用户明确要求零 HTML、稳定优先时选用；其余情况用 `source=page`。
3. **自由页面开发（`source=page`）**：
   - 先探查真实数据形态，再调用 `widget_scaffold` 获取无预设版式的 0 告警起步页（组件页与预览页均只含数据通道、占位态与空 `<main>`），按 `task_open` 指引在 `<main>` 内依数据形态设计布局；
   - 主屏卡片保持**纯只读展示**（严禁放入 `<button>`、`<input>`、`<form>` 或出现滚动条），交互控件放入 `--as-preview`（空格/长按快览页，写操作仅做打开原应用的外链）；
   - 颜色严格使用 Hearth 样式套件语义变量（`--t1`、`--t2`、`--t3`、`--accent`、`--accent-soft`、`--on-accent`、`--ok`、`--warn`、`--bad`、`--card-2`、`--line`、`--line-2`、`--track`、`--scrim`、`--plate`），零硬编码色值，零外部 CDN/字体与 `http://` 资源引用；
   - 先用 `widget_set`（`dry_run=true`）试写并清零静态告警后正式写入，再调用 `widget_shoot`（MCP 或 CLI）在无头 Chrome 中完成真实渲染、溢出测量与截图自检，最后调用 `task_check` 验收（输出 `PASS`，或仅剩需用户配合的「等待密钥」「等待实测」即为完成）。
