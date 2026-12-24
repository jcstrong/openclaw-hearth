export type HearthLocale = "zh" | "en";

export const MESSAGES = {
  zh: {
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
      "提示：连接后将经由 OpenClaw Gateway 同源代理加载正式版 Hearth，点主屏内的「复制给 Agent 的提示词」会自动跳到 OpenClaw 新建会话并填好提示词。",
    "onboarding.installTitle": "2. 还没有安装正式版 Hearth？",
    "onboarding.installBadge": "推荐交给 OpenClaw 安装",
    "onboarding.installDesc":
      "正式版 Hearth 是单个无依赖二进制，面向 Linux（amd64 / arm64，systemd --user），默认监听 7700 端口。你可以一键让 OpenClaw 帮你在本机或远程 Linux 主机完成安装与 MCP 接入：",
    "onboarding.installWithOpenClaw": "让 OpenClaw 帮我安装 Hearth",
    "onboarding.recheck": "我已安装，重新检测",
    "onboarding.manualLabel": "或者在你的 Linux 主机终端执行一行命令手动安装：",
    "onboarding.copyCmd": "复制命令",
    "onboarding.copied": "已复制",
    "onboarding.copyFailed": "复制失败",
    "onboarding.installSkillPrompt": [
      "按这份 Skill 帮我把正式版 Hearth 装好，并接好 MCP：",
      "Skill 地址：https://gethearth.pages.dev/skill.md",
      "",
      "说明：如果当前机器就是 Linux 且支持 systemd --user，可以直接安装在本机（默认监听 7700 端口）；如果需要安装到局域网或 Tailscale 上的另一台 Linux 主机，请按 Skill 中的免密自愈流程引导我完成。安装完成后请告诉我 Hearth 访问地址，我回到 OpenClaw 左侧 Hearth 图标即可直接进入主屏。",
    ].join("\n"),
  },
  en: {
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
      'Tip: Hearth is served through OpenClaw Gateway\'s same-origin proxy. Clicking any "Copy prompt for Agent" button inside Hearth automatically opens a new OpenClaw chat with the prompt pre-filled.',
    "onboarding.installTitle": "2. Haven't installed formal Hearth yet?",
    "onboarding.installBadge": "Recommended: install via OpenClaw",
    "onboarding.installDesc":
      "Formal Hearth is a single zero-dependency binary for Linux (amd64 / arm64, systemd --user) listening on port 7700 by default. Let OpenClaw install Hearth and configure MCP on this machine or a remote Linux host:",
    "onboarding.installWithOpenClaw": "Let OpenClaw install Hearth",
    "onboarding.recheck": "I've installed it, re-check",
    "onboarding.manualLabel": "Or run this one-liner in your Linux host terminal:",
    "onboarding.copyCmd": "Copy command",
    "onboarding.copied": "Copied",
    "onboarding.copyFailed": "Copy failed",
    "onboarding.installSkillPrompt": [
      "Please install formal Hearth and configure its MCP integration using this Skill:",
      "Skill URL: https://gethearth.pages.dev/skill.md",
      "",
      "Note: If this machine is Linux with systemd --user, install locally (default port 7700); if installing onto another Linux host over LAN or Tailscale, follow the passwordless setup flow in the Skill. Once installed, share the Hearth URL so I can click the Hearth icon in OpenClaw.",
    ].join("\n"),
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)["zh"];

export function resolveHearthLocale(locale?: string): HearthLocale {
  const raw =
    (typeof locale === "string" ? locale.trim() : "") ||
    (typeof navigator !== "undefined" && typeof navigator.language === "string"
      ? navigator.language.trim()
      : "");
  return /^zh(?:-|_|$)/i.test(raw) ? "zh" : "en";
}

export function formatMessage(
  locale: HearthLocale,
  key: MessageKey,
  params?: Record<string, string>,
): string {
  const table = MESSAGES[locale] ?? MESSAGES.en;
  let text: string = table[key] ?? MESSAGES.en[key];
  if (params) {
    for (const [paramKey, value] of Object.entries(params)) {
      text = text.replaceAll(`{${paramKey}}`, value);
    }
  }
  return text;
}

export function createTranslator(getLocale: () => string | undefined) {
  return (key: MessageKey, params?: Record<string, string>): string =>
    formatMessage(resolveHearthLocale(getLocale()), key, params);
}
