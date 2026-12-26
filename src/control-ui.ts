import {
  defineControlUiPlugin,
  type ControlUiHost,
} from "openclaw/plugin-sdk/control-ui";
import {
  createFeatureClient,
  type FeatureClientContract,
} from "openclaw/plugin-sdk/feature-contract";
import type { contract } from "./contract.js";
import { createTranslator, normalizeLocaleTag, type ErrorInfo } from "./i18n/index.js";
import { DEFAULT_KEEP_ALIVE_TTL_MS, WarmSessionCache } from "./keep-alive.js";
import "./control-ui.css";

const browserContract = {
  pluginId: "hearth",
  operations: {
    status: { kind: "query" },
    mint_session: { kind: "action" },
    connect: { kind: "action" },
    disconnect: { kind: "action" },
  },
} satisfies FeatureClientContract<typeof contract>;

const INSTALL_COMMAND = "curl -fsSL https://gethearth.pages.dev/install.sh | sh";

const PENDING_DRAFT_TTL_MS = 30_000;
const AUTO_PIN_STORAGE_KEY = "openclaw-hearth:auto-pinned:v1";
const ACTIVE_NAV_ICON_MASK = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#000" fill-rule="evenodd" d="M2 10.1a3 3 0 0 1 1.06-2.29l7-6a3 3 0 0 1 3.88 0l7 6A3 3 0 0 1 22 10.1V19a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3zM12.1 9.4c-.7 1.15-1.2 2.45-.88 4-.63-.2-1.13-.8-1.25-1.62-.66.73-1.18 1.63-1.18 2.68a3.2 3.2 0 0 0 6.4 0c0-1.8-1.2-3.4-3.09-5.06z"/></svg>',
)}")`;

interface SessionSnapshot {
  ok: boolean;
  state: "connected" | "not_configured" | "unreachable";
  proxyUrl: string;
  targetUrl: string;
  source: "config" | "saved" | "auto-local" | "none";
  configuredUrl: string;
  version: string;
  displayName: string;
  hostname: string;
  error: string;
  errorInfo?: ErrorInfo;
  /** Language tag bound to the proxy session by the gateway. */
  locale?: string;
  probedLocal: boolean;
}

/**
 * A failure to show the user: the gateway's stable `errorInfo` when it supplied one, plus
 * a ready-made message as fallback. Keeping the code lets a live language switch re-render.
 */
interface Failure {
  info?: ErrorInfo | null;
  message: string;
}

interface PendingDraft {
  sessionKey: string;
  agentId?: string;
  text: string;
  createdAt: number;
}

interface WarmPortalEntry {
  snapshot: SessionSnapshot;
  portalEl: HTMLDivElement;
  frame: HTMLIFrameElement;
  loaded: boolean;
  onFrameLoad?: () => void;
}

function setPortalParked(portalEl: HTMLDivElement, parked: boolean): void {
  const inertEl = portalEl as HTMLElement & { inert: boolean };
  if (parked) {
    portalEl.dataset.parked = "1";
    portalEl.setAttribute("aria-hidden", "true");
    inertEl.inert = true;
  } else {
    delete portalEl.dataset.parked;
    portalEl.removeAttribute("aria-hidden");
    inertEl.inert = false;
  }
}

function detectHostColorScheme(): "dark" | "light" {
  try {
    const el = document.documentElement;
    const raw =
      el.dataset.themeMode ||
      el.dataset.themeResolved ||
      el.style.colorScheme ||
      getComputedStyle(el).colorScheme ||
      "";
    if (raw === "dark" || raw === "light") return raw;
    if (raw.includes("dark") && !raw.includes("light")) return "dark";
    if (raw.includes("light") && !raw.includes("dark")) return "light";
  } catch {
    // Fall back to media query
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readHostPaletteTokens(): Record<string, string> {
  const tokens: Record<string, string> = {};
  try {
    const cs = getComputedStyle(document.documentElement);
    const pick = (...vars: string[]): string => {
      for (const name of vars) {
        const val = cs.getPropertyValue(name).trim();
        if (val) return val;
      }
      return "";
    };
    const mapped: Record<string, string> = {
      canvas: pick("--bg-content", "--bg"),
      card: pick("--card", "--bg-elevated"),
      "card-2": pick("--bg-muted", "--bg-hover", "--panel"),
      menu: pick("--bg-elevated", "--card"),
      line: pick("--border"),
      "line-2": pick("--border-strong", "--border-hover"),
      track: pick("--bg-muted"),
      t1: pick("--text-strong", "--text"),
      t2: pick("--muted", "--muted-foreground"),
      t3: pick("--text-tertiary", "--muted"),
      accent: pick("--accent"),
      "accent-soft": pick("--accent-subtle", "--accent-muted"),
      "on-accent": pick("--accent-foreground"),
      ok: pick("--ok"),
      warn: pick("--warn"),
      bad: pick("--danger", "--error"),
    };
    for (const [k, v] of Object.entries(mapped)) {
      if (v) tokens[k] = v;
    }
  } catch {
    // Ignore computed style errors
  }
  return tokens;
}

/**
 * What the gateway needs to render the embedded Hearth for this Control UI. The frame is an
 * opaque-origin sandbox: it cannot look at its parent, so where this page is served from
 * (for its CSP) and how it looks right now (for its first paint) travel with the session.
 */
function describeClientContext(): {
  origin: string;
  scheme: "dark" | "light";
  tokens: Record<string, string>;
} {
  return {
    origin: window.location.origin,
    scheme: detectHostColorScheme(),
    tokens: readHostPaletteTokens(),
  };
}

/** Upper bound for a prompt handed over from the embedded Hearth, in characters. */
const MAX_HANDOFF_PROMPT_CHARS = 200_000;
/**
 * What the embedded Hearth may propose to hand over: a Hearth agent prompt, known by its
 * opening label (Chinese or English). This narrows what can be proposed; it is not what
 * authorises it — that is the user's decision in this document.
 */
const HANDOFF_PROMPT_RE = /^(?:【|\[)\s*Hearth\s*(?:接入|任务|Connect|Task)\s*(?:】|\])/i;
/** How long a proposal waits for the user's decision before it is dropped. */
const HANDOFF_TTL_MS = 60_000;
/** A proposal is shown one at a time, and not more often than this. */
const HANDOFF_MIN_INTERVAL_MS = 2_000;
/** Characters of the proposed prompt shown in the confirmation; the rest is cut off. */
const HANDOFF_PREVIEW_CHARS = 600;

/** A prompt the embedded Hearth asks OpenClaw to place in a new conversation. */
interface HandoffProposal {
  prompt: string;
  /** Hearth instance the embedded frame is connected to, as the user knows it. */
  sourceName: string;
  sourceHost: string;
  /** The frame that proposed it; a proposal outlives neither that frame nor its page. */
  frame: HTMLIFrameElement;
}

function createHearthMarkSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.setAttribute("aria-hidden", "true");

  const house = document.createElementNS(ns, "path");
  house.setAttribute(
    "d",
    "M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  );
  house.setAttribute("fill", "none");
  house.setAttribute("stroke", "currentColor");
  house.setAttribute("stroke-width", "2");
  house.setAttribute("stroke-linecap", "round");
  house.setAttribute("stroke-linejoin", "round");

  const flame = document.createElementNS(ns, "path");
  flame.setAttribute(
    "d",
    "M12.1 9.8c1.9 1.65 3.1 3.25 3.1 5.05a3.2 3.2 0 0 1-6.4 0c0-1.05.52-1.95 1.18-2.68.12.82.62 1.42 1.25 1.62-.32-1.55.18-2.85.87-3.99z",
  );
  flame.setAttribute("fill", "#D9581A");

  svg.append(house, flame);
  return svg;
}

function formatSourceLabel(
  source: SessionSnapshot["source"],
  t: ReturnType<typeof createTranslator>,
): string {
  switch (source) {
    case "auto-local":
      return t("source.autoLocal");
    case "saved":
      return t("source.saved");
    case "config":
      return t("source.config");
    default:
      return t("source.none");
  }
}

async function copyFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function keysMatch(host: ControlUiHost, a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const normA = host.sessions.normalizeKey?.(a) ?? a;
    const normB = host.sessions.normalizeKey?.(b) ?? b;
    if (normA === normB) return true;
    if (normA.endsWith(`:${normB}`) || normB.endsWith(`:${normA}`)) return true;
  } catch {
    // Fall back to direct check
  }
  return a.endsWith(`:${b}`) || b.endsWith(`:${a}`);
}

export default defineControlUiPlugin({
  id: browserContract.pluginId,
  activate(host) {
    const t = createTranslator(
      () => host.locale || (typeof navigator !== "undefined" ? navigator.language : ""),
    );
    try {
      document.documentElement.style.setProperty("--openclaw-hearth-active-mask", ACTIVE_NAV_ICON_MASK);
      document.documentElement.dataset.openclawHearthMask = "1";
    } catch {
      // Ignore if DOM is unavailable
    }

    let pendingDraft: PendingDraft | null = null;
    let lastKnownTargetUrl = "";
    let pendingOpenSettings = false;
    let activeController: {
      reload: () => void;
      openSettings: () => void;
      focus: () => void;
    } | null = null;

    const warmCache = new WarmSessionCache<WarmPortalEntry>({
      ttlMs: DEFAULT_KEEP_ALIVE_TTL_MS,
      onEvict: (entry) => {
        entry.onFrameLoad = undefined;
        entry.portalEl.remove();
      },
    });

    let wasGatewayConnected = host.connection.connected;
    const unsubscribeGateway = host.subscribe(() => {
      const connected = host.connection.connected;
      if (wasGatewayConnected && !connected) {
        warmCache.clear();
      }
      wasGatewayConnected = connected;
    });

    const onNavEntryClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.nav-item[aria-label="Hearth"]')) return;
      if (!activeController) return;
      const ctrl = activeController;
      window.requestAnimationFrame(() => {
        if (activeController === ctrl) {
          ctrl.focus();
        }
      });
    };
    document.addEventListener("click", onNavEntryClick);

    const getActivePendingDraft = (): PendingDraft | null => {
      if (!pendingDraft) return null;
      if (Date.now() - pendingDraft.createdAt > PENDING_DRAFT_TTL_MS) {
        pendingDraft = null;
        return null;
      }
      return pendingDraft;
    };

    const clearPendingDraft = () => {
      if (!pendingDraft) return;
      pendingDraft = null;
      host.ui.invalidate();
    };

    const openNewChatWithPrompt = async (
      targetHost: ControlUiHost,
      prompt: string,
      onToast?: (msg: string) => void,
    ): Promise<void> => {
      const text = prompt.trim();
      if (!text) return;
      const agentId = targetHost.agents.selectedId || targetHost.agents.defaultId || undefined;

      try {
        let sessionKey = "";
        const created: unknown = await targetHost.sessions.create({
          ...(agentId ? { agentId } : {}),
        });
        if (typeof created === "string") {
          sessionKey = created.trim();
        } else if (created && typeof created === "object") {
          const rec = created as Record<string, unknown>;
          if (typeof rec.key === "string") sessionKey = rec.key.trim();
          else if (typeof rec.sessionKey === "string") sessionKey = rec.sessionKey.trim();
        }

        if (!sessionKey) {
          const raw = (await targetHost.request("sessions.create", {
            ...(agentId ? { agentId } : {}),
          })) as { key?: string } | null;
          if (typeof raw?.key === "string") {
            sessionKey = raw.key.trim();
          }
        }

        if (!sessionKey) {
          throw new Error(t("chat.createFailed"));
        }

        pendingDraft = {
          sessionKey,
          agentId,
          text: prompt,
          createdAt: Date.now(),
        };
        host.ui.invalidate();
        targetHost.sessions.open({
          sessionKey,
          ...(agentId ? { agentId } : {}),
        });
      } catch (err) {
        await copyFallback(prompt);
        const detail = err instanceof Error ? err.message : String(err);
        onToast?.(t("chat.copiedFallback", { detail }));
      }
    };

    // Hidden composer action that pre-fills the newly opened conversation's input box once.
    const disposeAction = host.ui.registerAction({
      id: "hearth-prompt-prefill",
      label: t("action.prefillPrompt"),
      placement: "composer",
      resolve({ sessionKey }) {
        const draft = getActivePendingDraft();
        if (!draft || !keysMatch(host, draft.sessionKey, sessionKey)) {
          return { hidden: true };
        }
        return { hidden: false, label: t("action.prefillPrompt") };
      },
      attach({ sessionKey, composer }) {
        const draft = getActivePendingDraft();
        if (!draft || !composer || !keysMatch(host, draft.sessionKey, sessionKey)) {
          return;
        }
        try {
          composer.setDraft(draft.text);
          clearPendingDraft();
        } catch {
          // Keep the button visible briefly so the user can click it manually if setDraft failed.
        }
      },
      run({ sessionKey, composer }) {
        const draft = getActivePendingDraft();
        if (!draft || !composer || !keysMatch(host, draft.sessionKey, sessionKey)) {
          return;
        }
        composer.setDraft(draft.text);
        clearPendingDraft();
      },
    });

    // Omit `icon` so OpenClaw uses manifest `controlUi.navigationIcon` (assets/navigation-icon.svg).
    const disposeNav = host.ui.registerNavigation({
      id: "hearth",
      label: "Hearth",
      page: { id: "hearth" },
      order: 25,
      get actions() {
        const items: Array<{
          id: string;
          label: string;
          icon?: string;
          run: () => void;
        }> = [
          {
            id: "reload",
            label: t("nav.reload"),
            icon: "refreshCw",
            run: () => {
              warmCache.clear();
              host.navigation.openPage({ id: "hearth" });
              activeController?.reload();
            },
          },
          {
            id: "connection",
            label: t("nav.connectionSettings"),
            icon: "settings",
            run: () => {
              if (!activeController) {
                pendingOpenSettings = true;
              }
              host.navigation.openPage({ id: "hearth" });
              activeController?.openSettings();
            },
          },
        ];
        if (lastKnownTargetUrl) {
          const urlToOpen = lastKnownTargetUrl;
          items.push({
            id: "open-external",
            label: t("nav.openExternal"),
            icon: "externalLink",
            run: () => {
              window.open(urlToOpen, "_blank", "noopener,noreferrer");
            },
          });
        }
        return items;
      },
    });

    // Pin Hearth onto the left sidebar once on first activation so users see the icon
    // immediately after installation; subsequent manual unpins are permanently respected.
    try {
      if (
        typeof window !== "undefined" &&
        window.localStorage?.getItem(AUTO_PIN_STORAGE_KEY) !== "1"
      ) {
        host.ui.pinNavigation("hearth");
        window.localStorage?.setItem(AUTO_PIN_STORAGE_KEY, "1");
      }
    } catch {
      // Ignore storage errors; the user can still pin manually from Pages.
    }

    const disposePage = host.ui.registerPage({
      id: "hearth",
      label: "Hearth",
      mount(container, context) {
        const feature = createFeatureClient<typeof contract>(browserContract, context.host);
        const root = document.createElement("section");
        root.className = "openclaw-hearth-page";
        root.tabIndex = -1;
        root.lang = t.locale;
        container.append(root);

        let snapshot: SessionSnapshot | null = null;
        let loading = true;
        let loadError = "";
        let settingsModalOpen = false;
        // Form state lives outside the DOM so re-renders (retry, live language switch)
        // keep what the user typed and re-localize the reason of a failed attempt.
        let connectDraft = "";
        let connectFailure: Failure | null = null;
        let settingsDraft = "";
        let settingsFailure: Failure | null = null;
        let connectPending = false;
        let lastLocale = t.locale;
        let lastHostLocale = host.locale ?? "";
        let activePortal: WarmPortalEntry | null = null;
        let activeFrame: HTMLIFrameElement | null = null;
        let toastTimer: number | null = null;
        let toastEl: HTMLDivElement | null = null;
        let isPresented = context.presented !== false;
        let pendingAutoFocus = isPresented;
        let focusRafId: number | null = null;
        let layoutRafId: number | null = null;
        let modalKeydownHandler: ((ev: KeyboardEvent) => void) | null = null;

        const overlayHost = (): HTMLElement =>
          activePortal && activePortal.portalEl.isConnected ? activePortal.portalEl : root;

        const syncPortalLayout = () => {
          if (!activePortal) return;
          if (context.signal.aborted || !isPresented || !root.isConnected) {
            setPortalParked(activePortal.portalEl, true);
            return;
          }
          const rect = root.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) {
            setPortalParked(activePortal.portalEl, true);
            return;
          }
          const style = activePortal.portalEl.style;
          style.left = `${rect.left}px`;
          style.top = `${rect.top}px`;
          style.width = `${rect.width}px`;
          style.height = `${rect.height}px`;
          setPortalParked(activePortal.portalEl, false);
        };

        const schedulePortalLayout = () => {
          syncPortalLayout();
          if (layoutRafId !== null) {
            window.cancelAnimationFrame(layoutRafId);
          }
          layoutRafId = window.requestAnimationFrame(() => {
            layoutRafId = null;
            syncPortalLayout();
          });
        };

        const layoutObserver =
          typeof ResizeObserver === "function"
            ? new ResizeObserver(() => {
                syncPortalLayout();
              })
            : null;
        layoutObserver?.observe(root);
        if (document.documentElement) {
          layoutObserver?.observe(document.documentElement);
        }
        const onLayoutEvent = () => {
          schedulePortalLayout();
        };
        window.addEventListener("resize", onLayoutEvent);
        window.addEventListener("scroll", onLayoutEvent, { capture: true, passive: true });
        document.addEventListener("transitionend", onLayoutEvent, true);

        const canAutoTransferFocus = (): boolean => {
          const active = document.activeElement;
          if (!active || active === document.body || active === document.documentElement) {
            return true;
          }
          if (root.contains(active)) return true;
          if (activePortal?.portalEl.contains(active)) return true;
          return active instanceof Element && Boolean(active.closest('.nav-item[aria-label="Hearth"]'));
        };

        const focusPlugin = (options?: { force?: boolean }) => {
          if (context.signal.aborted || !isPresented) return;
          if (!options?.force && !canAutoTransferFocus()) return;
          try {
            if (settingsModalOpen) {
              const modalHost = activePortal?.portalEl ?? root;
              const modalTarget =
                modalHost.querySelector<HTMLElement>(".openclaw-hearth-modal .openclaw-hearth-input") ??
                modalHost.querySelector<HTMLElement>(".openclaw-hearth-modal") ??
                root;
              modalTarget.focus({ preventScroll: true });
              return;
            }
            if (activeFrame && activeFrame.isConnected) {
              activeFrame.focus({ preventScroll: true });
              activeFrame.contentWindow?.focus();
              return;
            }
            const onboardingInput = root.querySelector<HTMLElement>(".openclaw-hearth-input");
            if (onboardingInput) {
              onboardingInput.focus({ preventScroll: true });
              return;
            }
            root.focus({ preventScroll: true });
          } catch {
            // Ignore focus errors
          }
        };

        const scheduleFocus = (options?: { force?: boolean }) => {
          focusPlugin(options);
          if (focusRafId !== null) {
            window.cancelAnimationFrame(focusRafId);
          }
          focusRafId = window.requestAnimationFrame(() => {
            focusRafId = null;
            focusPlugin(options);
          });
        };

        const showToast = (message: string) => {
          if (context.signal.aborted) return;
          if (toastTimer !== null) {
            window.clearTimeout(toastTimer);
            toastTimer = null;
          }
          const targetHost = overlayHost();
          if (!toastEl) {
            toastEl = document.createElement("div");
            toastEl.className = "openclaw-hearth-toast";
            toastEl.setAttribute("role", "status");
          }
          if (toastEl.parentElement !== targetHost) {
            targetHost.append(toastEl);
          }
          toastEl.textContent = message;
          toastTimer = window.setTimeout(() => {
            toastEl?.remove();
            toastEl = null;
            toastTimer = null;
          }, 4000);
        };

        // A prompt handed over from the embedded Hearth.
        //
        // The embedded page is not trusted to say that the user asked for this, however it
        // was clicked: the frame is sandboxed precisely because its content is upstream. Its
        // message is therefore a proposal. The proposal is shown here, in the Control UI's
        // own document, with the Hearth it came from and the prompt itself, and a
        // conversation is created only when the user confirms it here. One proposal waits at
        // a time, and a page that keeps asking cannot stack them.
        let pendingHandoff: HandoffProposal | null = null;
        let lastHandoffAt = 0;
        let handoffTimer: number | null = null;

        const removeHandoffPrompt = () => {
          root.querySelector(".openclaw-hearth-handoff-backdrop")?.remove();
          activePortal?.portalEl.querySelector(".openclaw-hearth-handoff-backdrop")?.remove();
        };

        const clearHandoff = () => {
          if (handoffTimer !== null) {
            window.clearTimeout(handoffTimer);
            handoffTimer = null;
          }
          removeHandoffPrompt();
          pendingHandoff = null;
        };

        const confirmHandoff = () => {
          const proposal = pendingHandoff;
          if (!proposal) return;
          clearHandoff();
          // The frame that proposed it is gone: so is whatever the user was being asked.
          if (activeFrame !== proposal.frame || !proposal.frame.isConnected) return;
          // Opens the conversation and puts the prompt in its composer. It stays a draft:
          // nothing is sent unless the user sends it.
          void openNewChatWithPrompt(context.host, proposal.prompt, showToast);
        };

        const renderHandoffPrompt = () => {
          const proposal = pendingHandoff;
          if (!proposal || context.signal.aborted) return;
          removeHandoffPrompt();

          const backdrop = document.createElement("div");
          backdrop.className = "openclaw-hearth-modal-backdrop openclaw-hearth-handoff-backdrop";
          const dialog = document.createElement("div");
          dialog.className = "openclaw-hearth-modal openclaw-hearth-handoff";
          dialog.setAttribute("role", "alertdialog");
          dialog.setAttribute("aria-modal", "true");
          dialog.setAttribute("aria-labelledby", "openclaw-hearth-handoff-title");
          dialog.setAttribute("aria-describedby", "openclaw-hearth-handoff-note");

          const title = document.createElement("h2");
          title.id = "openclaw-hearth-handoff-title";
          title.textContent = t("handoff.title");

          const source = document.createElement("p");
          source.className = "openclaw-hearth-handoff-source";
          const sourceName = proposal.sourceName || proposal.sourceHost;
          const sourceHost = proposal.sourceHost || proposal.sourceName;
          source.textContent = sourceName
            ? t("handoff.from", { name: sourceName, host: sourceHost })
            : t("handoff.fromUnknown");

          const preview = document.createElement("pre");
          preview.className = "openclaw-hearth-handoff-prompt";
          preview.setAttribute("tabindex", "0");
          preview.textContent =
            proposal.prompt.length > HANDOFF_PREVIEW_CHARS
              ? `${proposal.prompt.slice(0, HANDOFF_PREVIEW_CHARS)}…`
              : proposal.prompt;

          const note = document.createElement("p");
          note.id = "openclaw-hearth-handoff-note";
          note.className = "openclaw-hearth-handoff-note";
          note.textContent = t("handoff.note");

          const actions = document.createElement("div");
          actions.className = "openclaw-hearth-row-actions";

          const confirmBtn = document.createElement("button");
          confirmBtn.type = "button";
          confirmBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--primary";
          confirmBtn.textContent = t("handoff.confirm");
          confirmBtn.addEventListener("click", confirmHandoff);

          const dismissBtn = document.createElement("button");
          dismissBtn.type = "button";
          dismissBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
          dismissBtn.textContent = t("handoff.dismiss");
          dismissBtn.addEventListener("click", clearHandoff);

          actions.append(confirmBtn, dismissBtn);
          dialog.append(title, source, preview, note, actions);
          backdrop.append(dialog);
          overlayHost().append(backdrop);
          dialog.addEventListener("keydown", (ev) => {
            if (ev.key !== "Escape") return;
            ev.preventDefault();
            ev.stopPropagation();
            clearHandoff();
          });
          try {
            confirmBtn.focus({ preventScroll: true });
          } catch {
            // Focus is a convenience; the dialog works without it
          }
          if (handoffTimer !== null) window.clearTimeout(handoffTimer);
          handoffTimer = window.setTimeout(clearHandoff, HANDOFF_TTL_MS);
        };

        const proposeHandoff = (prompt: string) => {
          if (context.signal.aborted || !activeFrame) return;
          if (!HANDOFF_PROMPT_RE.test(prompt)) return;
          const now = Date.now();
          if (pendingHandoff || now - lastHandoffAt < HANDOFF_MIN_INTERVAL_MS) return;
          lastHandoffAt = now;
          let sourceHost = "";
          try {
            sourceHost = snapshot?.targetUrl ? new URL(snapshot.targetUrl).host : "";
          } catch {
            // An unparsable address still names the instance by its display name
          }
          pendingHandoff = {
            prompt,
            sourceName: snapshot?.displayName ?? "",
            sourceHost,
            frame: activeFrame,
          };
          renderHandoffPrompt();
        };

        const describeFailure = (failure: Failure | null): string =>
          failure ? t.error(failure.info, failure.message) : "";

        /** A submit button shows "Connecting…" for as long as a connect attempt is in flight. */
        const labelConnectButton = (button: HTMLButtonElement, idleLabel: string) => {
          button.disabled = connectPending;
          button.textContent = connectPending ? t("settings.connecting") : idleLabel;
        };

        const failureFromError = (err: unknown): Failure => ({
          info: (err as { info?: ErrorInfo | null } | null)?.info ?? null,
          message: err instanceof Error ? err.message : String(err),
        });

        /** Adopts a connected snapshot after a successful connect or re-connect. */
        const adoptSnapshot = (next: SessionSnapshot) => {
          warmCache.clear();
          activePortal = null;
          activeFrame = null;
          snapshot = next;
          loadError = "";
          connectDraft = "";
          connectFailure = null;
          settingsDraft = "";
          settingsFailure = null;
          lastKnownTargetUrl = next.targetUrl;
          host.ui.invalidate();
        };

        /**
         * Validates, probes and connects to `url`. Resolves to a failure description rather
         * than throwing, so the reason survives re-renders in the current language. Sets
         * `connectPending` synchronously and clears it when the attempt settles.
         */
        const connectTo = async (
          url: string,
        ): Promise<{ ok: true; snapshot: SessionSnapshot } | { ok: false; failure: Failure }> => {
          connectPending = true;
          try {
            const trimmed = url.trim();
            if (!trimmed) {
              return {
                ok: false,
                failure: { info: { code: "url.empty" }, message: t("error.url.empty") },
              };
            }
            const next = (await feature.invoke("connect", {
              url: trimmed,
              locale: host.locale || undefined,
              client: describeClientContext(),
            })) as SessionSnapshot;
            if (next.ok) return { ok: true, snapshot: next };
            return { ok: false, failure: { info: next.errorInfo, message: next.error } };
          } catch (err) {
            return { ok: false, failure: failureFromError(err) };
          } finally {
            connectPending = false;
          }
        };

        // Remember the caret so a re-render (for example a live language switch) restores it.
        let savedSelection: { value: string; start: number | null; end: number | null } | null = null;
        const captureSelection = () => {
          const active = document.activeElement;
          savedSelection =
            active instanceof HTMLInputElement && root.contains(active)
              ? { value: active.value, start: active.selectionStart, end: active.selectionEnd }
              : null;
        };
        const restoreSelection = () => {
          const saved = savedSelection;
          savedSelection = null;
          if (!saved) return;
          const input = root.querySelector<HTMLInputElement>(".openclaw-hearth-input");
          if (!input || input.value !== saved.value) return;
          try {
            input.focus({ preventScroll: true });
            if (saved.start !== null && saved.end !== null) {
              input.setSelectionRange(saved.start, saved.end);
            }
          } catch {
            // Ignore focus errors
          }
        };

        const renderLoading = (label = t("loading.detecting")) => {
          warmCache.clear();
          activePortal = null;
          activeFrame = null;
          // The frame a pending proposal came from is going away with the portal.
          clearHandoff();
          root.replaceChildren();
          const center = document.createElement("div");
          center.className = "openclaw-hearth-center";
          const box = document.createElement("div");
          box.className = "openclaw-hearth-loading";
          const spinner = document.createElement("div");
          spinner.className = "openclaw-hearth-spinner";
          const text = document.createElement("span");
          text.textContent = label;
          box.append(spinner, text);
          center.append(box);
          root.append(center);
        };

        const detachModalKeydown = () => {
          if (modalKeydownHandler) {
            document.removeEventListener("keydown", modalKeydownHandler, true);
            modalKeydownHandler = null;
          }
        };

        const closeSettingsModal = (restoreFocus = true) => {
          settingsModalOpen = false;
          settingsDraft = "";
          settingsFailure = null;
          detachModalKeydown();
          root.querySelector(".openclaw-hearth-modal-backdrop")?.remove();
          activePortal?.portalEl.querySelector(".openclaw-hearth-modal-backdrop")?.remove();
          if (restoreFocus) {
            scheduleFocus({ force: true });
          }
        };

        const renderSettingsModal = () => {
          detachModalKeydown();
          root.querySelector(".openclaw-hearth-modal-backdrop")?.remove();
          activePortal?.portalEl.querySelector(".openclaw-hearth-modal-backdrop")?.remove();
          if (!settingsModalOpen || !snapshot) return;

          const backdrop = document.createElement("div");
          backdrop.className = "openclaw-hearth-modal-backdrop";
          backdrop.addEventListener("click", (ev) => {
            if (ev.target === backdrop) {
              closeSettingsModal(true);
            }
          });

          const modal = document.createElement("div");
          modal.className = "openclaw-hearth-modal";
          modal.setAttribute("role", "dialog");
          modal.setAttribute("aria-label", t("settings.title"));

          const title = document.createElement("h2");
          title.textContent = t("settings.title");
          title.style.margin = "0";
          title.style.fontSize = "16px";

          const dl = document.createElement("dl");
          dl.className = "openclaw-hearth-meta-list";
          const addMeta = (k: string, v: string) => {
            const dt = document.createElement("dt");
            dt.textContent = k;
            const dd = document.createElement("dd");
            dd.textContent = v || "—";
            dl.append(dt, dd);
          };
          addMeta(t("settings.currentUrl"), snapshot.targetUrl);
          addMeta(t("settings.source"), formatSourceLabel(snapshot.source, t));
          addMeta(t("settings.instanceName"), snapshot.displayName);
          addMeta(t("settings.version"), snapshot.version);

          const form = document.createElement("form");
          form.className = "openclaw-hearth-form";
          const input = document.createElement("input");
          input.type = "url";
          input.className = "openclaw-hearth-input";
          input.placeholder = "http://127.0.0.1:7700";
          input.value =
            settingsDraft || snapshot.targetUrl || snapshot.configuredUrl || "http://127.0.0.1:7700";
          input.setAttribute("aria-label", t("settings.newUrlAria"));
          input.addEventListener("input", () => {
            settingsDraft = input.value;
          });

          const submitBtn = document.createElement("button");
          submitBtn.type = "submit";
          submitBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--primary";
          labelConnectButton(submitBtn, t("settings.switchConnect"));

          const errEl = document.createElement("p");
          errEl.className = "openclaw-hearth-error";
          errEl.hidden = settingsFailure === null;
          if (settingsFailure) errEl.textContent = describeFailure(settingsFailure);

          form.append(input, submitBtn);
          form.addEventListener("submit", async (ev) => {
            ev.preventDefault();
            if (connectPending) return;
            settingsDraft = input.value;
            settingsFailure = null;
            errEl.hidden = true;
            const attempt = connectTo(settingsDraft);
            labelConnectButton(submitBtn, t("settings.switchConnect"));
            const result = await attempt;
            if (context.signal.aborted) return;
            if (result.ok) {
              adoptSnapshot(result.snapshot);
              settingsModalOpen = false;
              detachModalKeydown();
              renderCurrent();
              return;
            }
            settingsFailure = result.failure;
            // A language switch may have re-rendered the dialog while the request was in flight.
            if (!form.isConnected) {
              if (settingsModalOpen) renderSettingsModal();
              return;
            }
            errEl.textContent = describeFailure(settingsFailure);
            errEl.hidden = false;
            labelConnectButton(submitBtn, t("settings.switchConnect"));
          });

          const actions = document.createElement("div");
          actions.className = "openclaw-hearth-row-actions";

          if (snapshot.source === "saved") {
            const resetBtn = document.createElement("button");
            resetBtn.type = "button";
            resetBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
            resetBtn.textContent = t("settings.resetAutoDetect");
            resetBtn.addEventListener("click", async () => {
              resetBtn.disabled = true;
              try {
                await feature.invoke("disconnect", {});
                if (context.signal.aborted) return;
                warmCache.clear();
                activePortal = null;
                activeFrame = null;
                settingsModalOpen = false;
                detachModalKeydown();
                await refreshSession();
              } catch (err) {
                if (context.signal.aborted) return;
                settingsFailure = failureFromError(err);
                errEl.textContent = describeFailure(settingsFailure);
                errEl.hidden = false;
                resetBtn.disabled = false;
              }
            });
            actions.append(resetBtn);
          }

          if (snapshot.targetUrl) {
            const openBtn = document.createElement("button");
            openBtn.type = "button";
            openBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
            openBtn.textContent = t("settings.openNewTab");
            openBtn.addEventListener("click", () => {
              window.open(snapshot!.targetUrl, "_blank", "noopener,noreferrer");
            });
            actions.append(openBtn);
          }

          const closeBtn = document.createElement("button");
          closeBtn.type = "button";
          closeBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
          closeBtn.textContent = t("settings.close");
          closeBtn.addEventListener("click", () => {
            closeSettingsModal(true);
          });
          actions.append(closeBtn);

          modalKeydownHandler = (ev: KeyboardEvent) => {
            if (ev.key !== "Escape" || !settingsModalOpen) return;
            ev.preventDefault();
            ev.stopPropagation();
            closeSettingsModal(true);
          };
          document.addEventListener("keydown", modalKeydownHandler, true);

          modal.append(title, dl, form, errEl, actions);
          backdrop.append(modal);
          overlayHost().append(backdrop);
          try {
            input.focus({ preventScroll: true });
          } catch {
            // Ignore focus errors
          }
        };

        const renderOnboarding = () => {
          warmCache.clear();
          activePortal = null;
          activeFrame = null;
          root.replaceChildren();

          const center = document.createElement("div");
          center.className = "openclaw-hearth-center";
          const shell = document.createElement("div");
          shell.className = "openclaw-hearth-shell";

          // Hero
          const hero = document.createElement("div");
          hero.className = "openclaw-hearth-hero";
          const mark = document.createElement("div");
          mark.className = "openclaw-hearth-mark";
          mark.append(createHearthMarkSvg());
          const heroText = document.createElement("div");
          heroText.className = "openclaw-hearth-hero-text";
          const h1 = document.createElement("h1");
          h1.textContent = t("onboarding.title");
          const sub = document.createElement("p");
          sub.textContent =
            snapshot?.state === "unreachable"
              ? t("onboarding.subUnreachable", { url: snapshot.configuredUrl })
              : t("onboarding.subNotConfigured");
          heroText.append(h1, sub);
          hero.append(mark, heroText);
          shell.append(hero);

          // Unreachable / load error banner
          const bannerMsg =
            loadError ||
            describeFailure(snapshot ? { info: snapshot.errorInfo, message: snapshot.error } : null);
          if (bannerMsg) {
            const alert = document.createElement("div");
            alert.className = "openclaw-hearth-alert";
            const msg = document.createElement("div");
            msg.textContent = bannerMsg;
            alert.append(msg);

            const alertActions = document.createElement("div");
            alertActions.className = "openclaw-hearth-alert-actions";

            const retryBtn = document.createElement("button");
            retryBtn.type = "button";
            retryBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
            retryBtn.textContent = t("onboarding.retry");
            retryBtn.addEventListener("click", () => {
              void refreshSession();
            });
            alertActions.append(retryBtn);

            if (snapshot?.source === "saved") {
              const clearBtn = document.createElement("button");
              clearBtn.type = "button";
              clearBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
              clearBtn.textContent = t("onboarding.clearAndDetect");
              clearBtn.addEventListener("click", async () => {
                clearBtn.disabled = true;
                try {
                  await feature.invoke("disconnect", {});
                } catch {
                  // Continue to refresh even if already cleared
                }
                if (!context.signal.aborted) {
                  void refreshSession();
                }
              });
              alertActions.append(clearBtn);
            }

            alert.append(alertActions);
            shell.append(alert);
          }

          // Card 1: Connect to existing Hearth
          const connectCard = document.createElement("section");
          connectCard.className = "openclaw-hearth-card";
          const connectHeader = document.createElement("div");
          connectHeader.className = "openclaw-hearth-card-header";
          const connectTitle = document.createElement("h2");
          connectTitle.textContent = t("onboarding.connectTitle");
          connectHeader.append(connectTitle);

          const connectDesc = document.createElement("p");
          connectDesc.className = "openclaw-hearth-desc";
          connectDesc.textContent = t("onboarding.connectDesc");

          const form = document.createElement("form");
          form.className = "openclaw-hearth-form";
          const urlInput = document.createElement("input");
          urlInput.type = "text";
          urlInput.className = "openclaw-hearth-input";
          urlInput.placeholder = t("onboarding.connectPlaceholder");
          urlInput.value = connectDraft || snapshot?.configuredUrl || "http://127.0.0.1:7700";
          urlInput.setAttribute("aria-label", t("onboarding.connectUrlAria"));
          urlInput.addEventListener("input", () => {
            connectDraft = urlInput.value;
          });

          const connectBtn = document.createElement("button");
          connectBtn.type = "submit";
          connectBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--primary";
          labelConnectButton(connectBtn, t("onboarding.connectBtn"));

          const connectErr = document.createElement("p");
          connectErr.className = "openclaw-hearth-error";
          connectErr.hidden = connectFailure === null;
          if (connectFailure) connectErr.textContent = describeFailure(connectFailure);

          form.append(urlInput, connectBtn);
          form.addEventListener("submit", async (ev) => {
            ev.preventDefault();
            if (connectPending) return;
            connectDraft = urlInput.value;
            connectFailure = null;
            connectErr.hidden = true;
            const attempt = connectTo(connectDraft);
            labelConnectButton(connectBtn, t("onboarding.connectBtn"));
            const result = await attempt;
            if (context.signal.aborted) return;
            if (result.ok) {
              adoptSnapshot(result.snapshot);
              renderCurrent();
              return;
            }
            connectFailure = result.failure;
            // A language switch may have re-rendered the form while the request was in flight.
            if (!form.isConnected) {
              renderOnboarding();
              return;
            }
            connectErr.textContent = describeFailure(connectFailure);
            connectErr.hidden = false;
            labelConnectButton(connectBtn, t("onboarding.connectBtn"));
          });

          const connectHint = document.createElement("p");
          connectHint.className = "openclaw-hearth-hint";
          connectHint.textContent = t("onboarding.connectHint");

          connectCard.append(connectHeader, connectDesc, form, connectErr, connectHint);
          shell.append(connectCard);

          // Card 2: Install formal Hearth
          const installCard = document.createElement("section");
          installCard.className = "openclaw-hearth-card";
          const installHeader = document.createElement("div");
          installHeader.className = "openclaw-hearth-card-header";
          const installTitle = document.createElement("h2");
          installTitle.textContent = t("onboarding.installTitle");
          const badge = document.createElement("span");
          badge.className = "openclaw-hearth-badge";
          badge.textContent = t("onboarding.installBadge");
          installHeader.append(installTitle, badge);

          const installDesc = document.createElement("p");
          installDesc.className = "openclaw-hearth-desc";
          installDesc.textContent = t("onboarding.installDesc");

          const agentInstallRow = document.createElement("div");
          agentInstallRow.className = "openclaw-hearth-row-actions";

          const agentInstallBtn = document.createElement("button");
          agentInstallBtn.type = "button";
          agentInstallBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--primary";
          agentInstallBtn.textContent = t("onboarding.installWithOpenClaw");
          agentInstallBtn.addEventListener("click", () => {
            void openNewChatWithPrompt(context.host, t("onboarding.installSkillPrompt"), showToast);
          });

          const recheckBtn = document.createElement("button");
          recheckBtn.type = "button";
          recheckBtn.className = "openclaw-hearth-btn";
          recheckBtn.textContent = t("onboarding.recheck");
          recheckBtn.addEventListener("click", () => {
            void refreshSession();
          });

          agentInstallRow.append(agentInstallBtn, recheckBtn);

          const divider = document.createElement("div");
          divider.className = "openclaw-hearth-divider";

          const manualLabel = document.createElement("p");
          manualLabel.className = "openclaw-hearth-hint";
          manualLabel.textContent = t("onboarding.manualLabel");

          const codeRow = document.createElement("div");
          codeRow.className = "openclaw-hearth-code-row";
          const code = document.createElement("code");
          code.className = "openclaw-hearth-code";
          code.textContent = INSTALL_COMMAND;

          const copyCmdBtn = document.createElement("button");
          copyCmdBtn.type = "button";
          copyCmdBtn.className = "openclaw-hearth-btn openclaw-hearth-btn--sm";
          copyCmdBtn.textContent = t("onboarding.copyCmd");
          copyCmdBtn.addEventListener("click", async () => {
            const ok = await copyFallback(INSTALL_COMMAND);
            copyCmdBtn.textContent = ok ? t("onboarding.copied") : t("onboarding.copyFailed");
            window.setTimeout(() => {
              if (!context.signal.aborted) {
                copyCmdBtn.textContent = t("onboarding.copyCmd");
              }
            }, 1800);
          });
          codeRow.append(code, copyCmdBtn);

          installCard.append(
            installHeader,
            installDesc,
            agentInstallRow,
            divider,
            manualLabel,
            codeRow,
          );
          shell.append(installCard);

          center.append(shell);
          root.append(center);
          restoreSelection();
          if (pendingAutoFocus) {
            pendingAutoFocus = false;
            scheduleFocus();
          }
        };

        const postHostThemeToFrame = () => {
          if (!activeFrame?.contentWindow) return;
          try {
            // The frame is sandboxed without `allow-same-origin`, so its origin is opaque
            // ("null") and a concrete target origin would never match: the message would be
            // dropped. Only the theme name and palette colours travel this way — nothing
            // secret — so "*" is safe here; the frame checks who the message came from.
            activeFrame.contentWindow.postMessage(
              {
                type: "openclaw-hearth:host-theme",
                scheme: detectHostColorScheme(),
                tokens: readHostPaletteTokens(),
              },
              "*",
            );
          } catch {
            // Ignore cross-frame timing errors before initial load
          }
        };

        const renderConnected = () => {
          if (!snapshot || !snapshot.ok || !snapshot.proxyUrl) {
            renderOnboarding();
            return;
          }
          root.replaceChildren();
          if (
            activePortal &&
            activePortal.snapshot.proxyUrl === snapshot.proxyUrl &&
            activePortal.portalEl.isConnected
          ) {
            activePortal.snapshot = snapshot;
            activeFrame = activePortal.frame;
            schedulePortalLayout();
            postHostThemeToFrame();
            if (!settingsModalOpen && pendingAutoFocus) {
              pendingAutoFocus = false;
              scheduleFocus();
            }
            if (settingsModalOpen) {
              renderSettingsModal();
            }
            return;
          }

          const portalEl = document.createElement("div");
          portalEl.className = "openclaw-hearth-portal";
          setPortalParked(portalEl, true);

          const frame = document.createElement("iframe");
          frame.className = "openclaw-hearth-frame";
          frame.tabIndex = -1;
          frame.src = snapshot.proxyUrl;
          frame.title = snapshot.displayName || "Hearth";
          // Sandboxed without `allow-same-origin`: the embedded Hearth — and anything it
          // goes on to load — runs with an opaque origin, so upstream content can never act
          // with the Control UI's origin. It gets no shared storage, no gateway credentials
          // and no access to this document; scripts, forms, downloads, modals and popups
          // (which escape the sandbox) keep working.
          frame.setAttribute(
            "sandbox",
            "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals",
          );
          frame.setAttribute("allow", "clipboard-write");
          frame.setAttribute("referrerpolicy", "no-referrer");

          const entry: WarmPortalEntry = {
            snapshot,
            portalEl,
            frame,
            loaded: false,
            onFrameLoad: () => {
              postHostThemeToFrame();
              if (!settingsModalOpen && pendingAutoFocus) {
                pendingAutoFocus = false;
                scheduleFocus();
              }
            },
          };

          frame.addEventListener("load", () => {
            entry.loaded = true;
            entry.onFrameLoad?.();
          });

          portalEl.append(frame);
          (document.body ?? root).append(portalEl);
          warmCache.set(entry);
          activePortal = entry;
          activeFrame = frame;
          schedulePortalLayout();
          if (!settingsModalOpen && pendingAutoFocus) {
            scheduleFocus();
          }
          if (settingsModalOpen) {
            renderSettingsModal();
          }
        };

        const renderCurrent = () => {
          if (context.signal.aborted) return;
          if (loading) {
            renderLoading();
            return;
          }
          if (snapshot?.ok && snapshot.proxyUrl) {
            renderConnected();
          } else {
            renderOnboarding();
          }
        };

        const refreshSession = async () => {
          loading = true;
          loadError = "";
          renderLoading();
          try {
            const next = (await feature.invoke("mint_session", {
              locale: host.locale || undefined,
              client: describeClientContext(),
            })) as SessionSnapshot;
            if (context.signal.aborted) return;
            snapshot = next;
            lastKnownTargetUrl = next.ok ? next.targetUrl : "";
            host.ui.invalidate();
          } catch (err) {
            if (context.signal.aborted) return;
            snapshot = null;
            loadError = err instanceof Error ? err.message : String(err);
          } finally {
            if (!context.signal.aborted) {
              loading = false;
              if (pendingOpenSettings) {
                pendingOpenSettings = false;
                if (snapshot?.ok) {
                  settingsModalOpen = true;
                }
              }
              renderCurrent();
            }
          }
        };

        let lastAutoRecoverAt = 0;

        const onWindowMessage = (event: MessageEvent) => {
          if (context.signal.aborted) return;
          // The embedded Hearth is sandboxed without `allow-same-origin`, so every message
          // it sends reports the opaque origin "null". Anything else — another window, or a
          // message with a real origin — is not the embedded Hearth, whatever it claims.
          if (event.origin !== "null") return;
          if (!activeFrame || event.source !== activeFrame.contentWindow) return;
          const data = event.data as { type?: unknown; prompt?: unknown } | null;
          if (!data || typeof data !== "object") return;
          if (data.type === "openclaw-hearth:session-expired") {
            const now = Date.now();
            if (loading || now - lastAutoRecoverAt < 5000) return;
            lastAutoRecoverAt = now;
            warmCache.clear();
            activePortal = null;
            activeFrame = null;
            void refreshSession();
            return;
          }
          if (data.type !== "openclaw-hearth:open-prompt") return;
          if (typeof data.prompt !== "string") return;
          const prompt = data.prompt.trim();
          if (!prompt || prompt.length > MAX_HANDOFF_PROMPT_CHARS) return;
          // Not an instruction: the embedded page proposes, the user decides here.
          proposeHandoff(prompt);
        };

        window.addEventListener("message", onWindowMessage);

        const readThemeSignature = () =>
          `${detectHostColorScheme()}|${JSON.stringify(readHostPaletteTokens())}`;
        let lastSyncedSignature = readThemeSignature();
        const syncThemeIfChanged = () => {
          const nextSig = readThemeSignature();
          if (nextSig !== lastSyncedSignature) {
            lastSyncedSignature = nextSig;
            postHostThemeToFrame();
          }
        };
        // OpenClaw can switch UI language while this page is mounted; host.subscribe fires
        // for it, and every label is re-read live through `t`.
        const handleLocaleChange = () => {
          if (context.signal.aborted) return;
          const nextLocale = t.locale;
          const nextHostLocale = host.locale ?? "";
          if (nextLocale === lastLocale && nextHostLocale === lastHostLocale) return;
          const hostLocaleChanged = nextHostLocale !== lastHostLocale;
          lastLocale = nextLocale;
          lastHostLocale = nextHostLocale;
          root.lang = nextLocale;
          // Sidebar actions and the composer action pick up their new labels.
          host.ui.invalidate();
          // A proposal waiting for the user is re-shown in the new language.
          if (pendingHandoff) renderHandoffPrompt();
          if (loading) {
            renderLoading();
            return;
          }
          if (snapshot?.ok && snapshot.proxyUrl) {
            // The embedded Hearth follows OpenClaw through the proxy session's language.
            if (
              hostLocaleChanged &&
              normalizeLocaleTag(snapshot.locale) !== normalizeLocaleTag(nextHostLocale)
            ) {
              void refreshSession();
              return;
            }
            if (settingsModalOpen) renderSettingsModal();
            return;
          }
          captureSelection();
          renderOnboarding();
        };
        const unsubscribeHost = context.host.subscribe(() => {
          syncThemeIfChanged();
          handleLocaleChange();
        });
        const themeObserver =
          typeof MutationObserver === "function"
            ? new MutationObserver(syncThemeIfChanged)
            : null;
        themeObserver?.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme-mode", "data-theme-resolved", "data-theme", "style", "class"],
        });

        activeController = {
          reload: () => {
            void refreshSession();
          },
          openSettings: () => {
            if (snapshot?.ok) {
              settingsModalOpen = true;
              renderSettingsModal();
            } else {
              void refreshSession();
            }
          },
          focus: () => {
            pendingAutoFocus = true;
            scheduleFocus({ force: true });
          },
        };

        const cached = warmCache.claim();
        // A session minted before a language switch would embed Hearth in the old language.
        const cachedLocaleMatches =
          Boolean(cached) &&
          normalizeLocaleTag(cached?.snapshot.locale) === normalizeLocaleTag(host.locale ?? "");
        if (
          cached &&
          cachedLocaleMatches &&
          cached.portalEl.isConnected &&
          cached.snapshot.ok &&
          cached.snapshot.proxyUrl
        ) {
          snapshot = cached.snapshot;
          loading = false;
          loadError = "";
          lastKnownTargetUrl = cached.snapshot.targetUrl;
          activePortal = cached;
          activeFrame = cached.frame;
          cached.onFrameLoad = () => {
            postHostThemeToFrame();
            if (!settingsModalOpen && pendingAutoFocus) {
              pendingAutoFocus = false;
              scheduleFocus();
            }
          };
          schedulePortalLayout();
          postHostThemeToFrame();
          if (pendingOpenSettings) {
            pendingOpenSettings = false;
            settingsModalOpen = true;
            renderSettingsModal();
          }
          if (isPresented && !settingsModalOpen) {
            pendingAutoFocus = false;
            scheduleFocus({ force: true });
          }
        } else {
          warmCache.clear();
          void refreshSession();
          if (isPresented) {
            scheduleFocus({ force: true });
          }
        }

        return {
          update(nextContext) {
            const wasPresented = isPresented;
            isPresented = nextContext.presented !== false;
            schedulePortalLayout();
            if (!wasPresented && isPresented) {
              postHostThemeToFrame();
              pendingAutoFocus = true;
              scheduleFocus({ force: true });
            }
          },
          focus() {
            pendingAutoFocus = true;
            scheduleFocus({ force: true });
          },
          dispose() {
            if (focusRafId !== null) {
              window.cancelAnimationFrame(focusRafId);
              focusRafId = null;
            }
            if (layoutRafId !== null) {
              window.cancelAnimationFrame(layoutRafId);
              layoutRafId = null;
            }
          layoutObserver?.disconnect();
          window.removeEventListener("resize", onLayoutEvent);
          window.removeEventListener("scroll", onLayoutEvent, true);
          document.removeEventListener("transitionend", onLayoutEvent, true);
          window.removeEventListener("message", onWindowMessage);
          clearHandoff();
          unsubscribeHost();
            themeObserver?.disconnect();
            if (toastTimer !== null) {
              window.clearTimeout(toastTimer);
              toastTimer = null;
            }
            detachModalKeydown();
            root.querySelector(".openclaw-hearth-modal-backdrop")?.remove();
            activePortal?.portalEl.querySelector(".openclaw-hearth-modal-backdrop")?.remove();
            toastEl?.remove();
            toastEl = null;
            if (activePortal) {
              activePortal.onFrameLoad = undefined;
              setPortalParked(activePortal.portalEl, true);
              warmCache.park();
              activePortal = null;
            }
            activeFrame = null;
            activeController = null;
            root.remove();
          },
        };
      },
    });

    return () => {
      document.removeEventListener("click", onNavEntryClick);
      unsubscribeGateway();
      warmCache.clear();
      try {
        document.documentElement.style.removeProperty("--openclaw-hearth-active-mask");
        delete document.documentElement.dataset.openclawHearthMask;
      } catch {
        // Ignore cleanup errors
      }
      pendingDraft = null;
      activeController = null;
      disposePage();
      disposeNav();
      disposeAction();
    };
  },
});
