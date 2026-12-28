import type { MessageKey } from "./en.js";

/** 繁體中文（台灣）用語詞彙表。鍵集合必須與 `en.ts` 完全一致，`{佔位符}` 不得增刪。 */
export const zhTW: Record<MessageKey, string> = {
  "nav.reload": "重新整理 Hearth",
  "nav.connectionSettings": "連線設定…",
  "nav.openExternal": "在新分頁開啟 Hearth",
  "action.prefillPrompt": "填入 Hearth 提示詞",

  "source.autoLocal": "自動偵測本機",
  "source.saved": "外掛已儲存的網址",
  "source.config": "OpenClaw 外掛設定",
  "source.none": "未設定",

  "loading.detecting": "正在偵測本機或已設定的 Hearth…",

  "chat.createFailed": "無法建立新對話",
  "chat.copiedFallback": "提示詞已複製到剪貼簿，但無法自動開啟新對話（{detail}）",
  "handoff.title": "Hearth 請求新增對話",
  "handoff.from": "來自：{name}（{host}）",
  "handoff.fromUnknown": "來自：內嵌的 Hearth",
  "handoff.note": "提示詞只會填入新對話的輸入框，在你傳送之前不會有任何內容被送出。",
  "handoff.confirm": "新增對話",
  "handoff.dismiss": "忽略",

  "settings.title": "Hearth 連線設定",
  "settings.currentUrl": "目前網址",
  "settings.source": "連線來源",
  "settings.instanceName": "實例名稱",
  "settings.version": "版本",
  "settings.newUrlAria": "新的 Hearth 網址",
  "settings.switchConnect": "切換並連線",
  "settings.connecting": "連線中…",
  "settings.resetAutoDetect": "中斷連線並恢復自動偵測",
  "settings.openNewTab": "在新分頁開啟",
  "settings.close": "關閉",

  "onboarding.title": "連線或安裝 Hearth",
  "onboarding.subUnreachable":
    "已設定的 Hearth（{url}）目前無法連線。你可以重試連線、更換網址，或重新安裝正式版 Hearth。",
  "onboarding.subNotConfigured":
    "未在 OpenClaw 所在機器的預設連接埠（http://127.0.0.1:7700）偵測到正式版 Hearth。連線到已有實例，或直接安裝後即可在此進入完整的 Hearth 主畫面。",
  "onboarding.retry": "重試連線",
  "onboarding.clearAndDetect": "清除已儲存的網址並偵測本機",
  "onboarding.connectTitle": "1. 連線到已有的 Hearth",
  "onboarding.connectDesc":
    "如果你已在本機其他連接埠、區域網路 Linux 主機或 Tailscale 上執行了正式版 Hearth，輸入網址即可直接進入主畫面。",
  "onboarding.connectPlaceholder": "http://127.0.0.1:7700 或 http://192.168.1.20:7700",
  "onboarding.connectUrlAria": "Hearth 伺服器網址",
  "onboarding.connectBtn": "連線 Hearth",
  "onboarding.connectHint":
    "提示：連線後將經由 OpenClaw Gateway 同源代理載入正式版 Hearth。點擊主畫面內的「複製給 Agent 的提示詞」後，OpenClaw 會請你確認，確認後才新增對話並填好提示詞。",
  "onboarding.installTitle": "2. 還沒有安裝正式版 Hearth？",
  "onboarding.installBadge": "建議交給 OpenClaw 安裝",
  "onboarding.installDesc":
    "正式版 Hearth 是單一無外部相依性的二進位檔，適用於 Linux（amd64 / arm64，systemd --user），預設監聽 7700 連接埠。你可以一鍵讓 OpenClaw 幫你在本機或遠端 Linux 主機完成安裝與 MCP 整合：",
  "onboarding.installWithOpenClaw": "讓 OpenClaw 幫我安裝 Hearth",
  "onboarding.recheck": "我已安裝，重新偵測",
  "onboarding.manualLabel": "或者先審閱安裝指令碼，再在你的 Linux 主機終端機執行：",
  "onboarding.copyCmd": "複製命令",
  "onboarding.copied": "已複製",
  "onboarding.copyFailed": "複製失敗",
  "onboarding.installSkillPrompt": [
    "請使用本外掛隨附的 `hearth` Skill，幫我規劃並安裝正式版 Hearth 以及接入 MCP。",
    "",
    "說明：執行任何安裝指令碼、修改 SSH 設定或金鑰、或註冊 systemd --user 服務之前，請先展示擬執行的命令並取得我明確確認。如果目標機器是本機 Linux（預設監聽 7700 連接埠），先說明本機安裝步驟；如果是區域網路或 Tailscale 上的另一台 Linux 主機，請先讓我確認目標主機後再分步引導。安裝完成後請告訴我 Hearth 連線網址，我回到 OpenClaw 左側的 Hearth 圖示即可進入主畫面。",
  ].join("\n"),

  // 錯誤：閘道端只輸出穩定的 code + params，由介面依使用者語言渲染。
  "error.url.empty": "請輸入 Hearth 網址，例如 http://127.0.0.1:7700",
  "error.url.invalid": "Hearth 網址格式無效，請輸入完整的 http:// 或 https:// 位址",
  "error.url.scheme": "Hearth 網址僅支援 http:// 或 https:// 通訊協定",
  "error.url.noHost": "Hearth 網址缺少主機名稱",
  "error.url.credentials": "Hearth 網址不可包含使用者名稱或密碼",

  "error.probe.unreachable": "無法連線到 {url}（{reason}）",
  "error.probe.notHearth": "無法確認 {url} 上的 Hearth 服務（/healthz 回傳 HTTP {status}）",
  "error.probe.version": "{url} 可以連線，但不是正式版 Hearth 服務（/api/version 驗證失敗）",

  "error.net.invalidUrl": "網址無效",
  "error.net.timeout": "連線逾時",
  "error.net.refused": "連線遭拒",
  "error.net.notFound": "找不到主機 {host}",
  "error.net.unreachable": "網路無法連線（{address}）",
  "error.net.reset": "連線被重設",
  "error.net.tls": "TLS 憑證驗證失敗",
  "error.net.aborted": "連線已中止",
  "error.net.error": "網路錯誤：{message}",

  "error.proxy.bad_request": "請求網址無效",
  "error.proxy.unauthorized": "缺少或無效的 Hearth 代理工作階段",
  "error.proxy.session_expired": "Hearth 代理工作階段已過期",
  "error.proxy.invalid_origin": "外部來源網址無效",
  "error.proxy.origin_not_allowlisted": "外部來源不在 Hearth 已登錄應用程式的允許清單中",
  "error.proxy.bad_upstream": "上游網址無效",
  "error.proxy.redirect_blocked": "已封鎖外部重新導向",
  "error.proxy.ext_proxy_error": "代理外部頁面失敗（{message}）",
  "error.proxy.ext_unreachable": "無法連線到外部網站（{message}）",
  "error.proxy.forbidden_origin": "已拒絕跨來源寫入請求",
  "error.proxy.forbidden_write": "缺少或無效的 Hearth 寫入憑證",
  "error.proxy.readonly_route_denied": "唯讀內嵌檢視無權存取該 Hearth 路由",
  "error.proxy.payload_too_large": "請求內容大小超出代理上限",
  "error.proxy.too_large": "上游回應過大，無法改寫",
  "error.proxy.busy": "正在解碼的 Hearth 回應過多，請稍後再試",
  "error.proxy.slow_upstream": "Hearth 傳送該回應用時過長",
  "error.proxy.apps_read_failed": "讀取 /api/ui/apps 失敗",
  "error.proxy.rewrite_failed": "改寫 Hearth 回應失敗（{message}）",
  "error.proxy.hearth_unreachable": "無法連線到 Hearth（{message}）",
};
