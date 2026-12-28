import type { MessageKey } from "./en.js";

/** 简体中文词条表。键集合必须与 `en.ts` 完全一致，`{占位符}` 不得增删。 */
export const zhCN: Record<MessageKey, string> = {
  "nav.reload": "刷新 Hearth",
  "nav.connectionSettings": "连接设置…",
  "nav.openExternal": "在新标签页打开 Hearth",
  "action.prefillPrompt": "填入 Hearth 提示词",

  "source.autoLocal": "自动检测本机",
  "source.saved": "插件已保存地址",
  "source.config": "OpenClaw 插件配置",
  "source.none": "未配置",

  "loading.detecting": "正在检测本机或已配置的 Hearth…",

  "chat.createFailed": "未能创建新会话",
  "chat.copiedFallback": "提示词已复制到剪贴板，但未能自动打开新会话（{detail}）",
  "handoff.title": "Hearth 请求新建会话",
  "handoff.from": "来自：{name}（{host}）",
  "handoff.fromUnknown": "来自：嵌入的 Hearth",
  "handoff.note": "提示词只会填入新会话的输入框，在你发送之前不会有任何内容被提交。",
  "handoff.confirm": "新建会话",
  "handoff.dismiss": "忽略",

  "settings.title": "Hearth 连接设置",
  "settings.currentUrl": "当前地址",
  "settings.source": "连接方式",
  "settings.instanceName": "实例名称",
  "settings.version": "版本",
  "settings.newUrlAria": "新的 Hearth 地址",
  "settings.switchConnect": "切换并连接",
  "settings.connecting": "连接中…",
  "settings.resetAutoDetect": "断开并恢复自动检测",
  "settings.openNewTab": "在新标签页打开",
  "settings.close": "关闭",

  "onboarding.title": "连接或安装 Hearth",
  "onboarding.subUnreachable":
    "已配置的 Hearth（{url}）当前无法访问。你可以重试连接、更换地址，或重新安装正式版 Hearth。",
  "onboarding.subNotConfigured":
    "未在 OpenClaw 所在机器的默认端口（http://127.0.0.1:7700）检测到正式版 Hearth。连接已有实例，或直接安装后即可在此进入完整 Hearth 主屏。",
  "onboarding.retry": "重试连接",
  "onboarding.clearAndDetect": "清除已保存地址并检测本机",
  "onboarding.connectTitle": "1. 连接到已有的 Hearth",
  "onboarding.connectDesc":
    "如果你已在本机其他端口、局域网 Linux 主机或 Tailscale 上运行了正式版 Hearth，输入地址即可直接进入主屏。",
  "onboarding.connectPlaceholder": "http://127.0.0.1:7700 或 http://192.168.1.20:7700",
  "onboarding.connectUrlAria": "Hearth 服务地址",
  "onboarding.connectBtn": "连接 Hearth",
  "onboarding.connectHint":
    "提示：连接后将经由 OpenClaw Gateway 同源代理加载正式版 Hearth。点主屏内的「复制给 Agent 的提示词」后，OpenClaw 会请你确认，确认后才新建会话并填好提示词。",
  "onboarding.installTitle": "2. 还没有安装正式版 Hearth？",
  "onboarding.installBadge": "推荐交给 OpenClaw 安装",
  "onboarding.installDesc":
    "正式版 Hearth 是单个无依赖二进制，面向 Linux（amd64 / arm64，systemd --user），默认监听 7700 端口。你可以一键让 OpenClaw 帮你在本机或远程 Linux 主机完成安装与 MCP 接入：",
  "onboarding.installWithOpenClaw": "让 OpenClaw 帮我安装 Hearth",
  "onboarding.recheck": "我已安装，重新检测",
  "onboarding.manualLabel": "或者先审阅安装脚本，再在你的 Linux 主机终端执行：",
  "onboarding.copyCmd": "复制命令",
  "onboarding.copied": "已复制",
  "onboarding.copyFailed": "复制失败",
  "onboarding.installSkillPrompt": [
    "请使用本插件随包自带的 `hearth` Skill，帮我规划并安装正式版 Hearth 以及接入 MCP。",
    "",
    "说明：执行任何安装脚本、修改 SSH 配置或密钥、或注册 systemd --user 服务之前，请先展示拟执行的命令并征得我明确确认。如果目标机器是本机 Linux（默认监听 7700 端口），先说明本地安装步骤；如果是局域网或 Tailscale 上的另一台 Linux 主机，请先让我确认目标主机后再分步引导。安装完成后请告诉我 Hearth 访问地址，我回到 OpenClaw 左侧 Hearth 图标即可直接进入主屏。",
  ].join("\n"),

  // 错误：网关侧只输出稳定的 code + params，由界面按用户语言渲染。
  "error.url.empty": "请输入 Hearth 地址，例如 http://127.0.0.1:7700",
  "error.url.invalid": "Hearth 地址格式无效，请输入完整的 http:// 或 https:// 地址",
  "error.url.scheme": "Hearth 地址仅支持 http:// 或 https:// 协议",
  "error.url.noHost": "Hearth 地址缺少主机名",
  "error.url.credentials": "Hearth 地址不能包含用户名或密码",

  "error.probe.unreachable": "无法连接 {url}（{reason}）",
  "error.probe.notHearth": "无法确认 {url} 上的 Hearth 服务（/healthz 返回 HTTP {status}）",
  "error.probe.version": "{url} 可访问，但不是正式版 Hearth 服务（/api/version 校验失败）",

  "error.net.invalidUrl": "地址无效",
  "error.net.timeout": "连接超时",
  "error.net.refused": "连接被拒绝",
  "error.net.notFound": "找不到主机 {host}",
  "error.net.unreachable": "网络不可达（{address}）",
  "error.net.reset": "连接被重置",
  "error.net.tls": "TLS 证书校验失败",
  "error.net.aborted": "连接已中止",
  "error.net.error": "网络错误：{message}",

  "error.proxy.bad_request": "请求地址无效",
  "error.proxy.unauthorized": "缺少或无效的 Hearth 代理会话",
  "error.proxy.session_expired": "Hearth 代理会话已过期",
  "error.proxy.invalid_origin": "外部站点地址无效",
  "error.proxy.origin_not_allowlisted": "外部站点不在 Hearth 已登记应用的允许列表中",
  "error.proxy.bad_upstream": "上游地址无效",
  "error.proxy.redirect_blocked": "已拦截外部重定向",
  "error.proxy.ext_proxy_error": "代理外部页面失败（{message}）",
  "error.proxy.ext_unreachable": "无法访问外部站点（{message}）",
  "error.proxy.forbidden_origin": "已拒绝跨源写请求",
  "error.proxy.forbidden_write": "缺少或无效的 Hearth 写操作凭证",
  "error.proxy.readonly_route_denied": "只读嵌入视图无权访问该 Hearth 路由",
  "error.proxy.payload_too_large": "请求体大小超出代理上限",
  "error.proxy.too_large": "上游响应过大，无法改写",
  "error.proxy.busy": "正在解码的 Hearth 响应过多，请稍后重试",
  "error.proxy.slow_upstream": "Hearth 发送该响应用时过长",
  "error.proxy.apps_read_failed": "读取 /api/ui/apps 失败",
  "error.proxy.rewrite_failed": "改写 Hearth 响应失败（{message}）",
  "error.proxy.hearth_unreachable": "无法连接到 Hearth（{message}）",
};
