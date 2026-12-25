/**
 * Locale negotiation, message formatting and error rendering shared by the Control UI
 * bundle (browser) and the gateway side (Node).
 *
 * This module must stay environment-agnostic: no DOM or Node APIs at import time.
 */
import { en, type MessageKey } from "./en.js";
import { zhCN } from "./zh-CN.js";
import { zhTW } from "./zh-TW.js";

export type { MessageKey };

/** Locales with a shipped catalog. `DEFAULT_LOCALE` backs everything else. */
export const SUPPORTED_LOCALES = ["en", "zh-CN", "zh-TW"] as const;
export type HearthLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: HearthLocale = "en";

export type MessageParams = Record<string, string | number>;
export type MessageCatalog = Record<MessageKey, string>;

export const MESSAGES: Readonly<Record<HearthLocale, Readonly<MessageCatalog>>> = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
};

export const MESSAGE_KEYS: readonly MessageKey[] = Object.keys(en) as MessageKey[];

export function isMessageKey(key: unknown): key is MessageKey {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(en, key);
}

/* ------------------------------------------------------------------ locale negotiation */

const LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const TRADITIONAL_CHINESE_MARKERS: ReadonlySet<string> = new Set(["hant", "tw", "hk", "mo"]);

/**
 * Canonical form of a BCP 47 tag ("zh_CN" → "zh-CN"), or "" when the input is not a
 * language tag at all (empty, "*", junk). Case is preserved; tags compare case-insensitively.
 */
export function normalizeLocaleTag(tag: string | null | undefined): string {
  if (typeof tag !== "string") return "";
  const normalized = tag.trim().replace(/_/g, "-");
  return LOCALE_TAG_RE.test(normalized) ? normalized : "";
}

/**
 * Maps one language tag to a shipped locale, or null when its language is not supported.
 * Resolution mirrors OpenClaw Control UI: exact tag, then script/region-aware Chinese
 * (Hant / TW / HK / MO → zh-TW, any other Chinese → zh-CN), then base language
 * ("en-GB" → "en", "pt-BR" → null).
 */
export function matchHearthLocale(tag: string | null | undefined): HearthLocale | null {
  const normalized = normalizeLocaleTag(tag);
  if (!normalized) return null;
  const exact = SUPPORTED_LOCALES.find(
    (locale) => locale.toLowerCase() === normalized.toLowerCase(),
  );
  if (exact) return exact;
  const [language, ...rest] = normalized.toLowerCase().split("-");
  if (language === "zh") {
    return rest.some((subtag) => TRADITIONAL_CHINESE_MARKERS.has(subtag)) ? "zh-TW" : "zh-CN";
  }
  return (
    SUPPORTED_LOCALES.find((locale) => locale.split("-")[0].toLowerCase() === language) ?? null
  );
}

/** The first candidate whose language is supported, else the default locale. */
export function resolveHearthLocale(...candidates: (string | null | undefined)[]): HearthLocale {
  for (const candidate of candidates) {
    const matched = matchHearthLocale(candidate);
    if (matched) return matched;
  }
  return DEFAULT_LOCALE;
}

/**
 * Language ranges of an RFC 9110 Accept-Language header, most preferred first.
 * Ranges with q=0 (not acceptable) are dropped; "*" is left for `matchHearthLocale` to skip.
 */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  if (typeof header !== "string" || !header.trim()) return [];
  const preferences: Array<{ tag: string; q: number; order: number }> = [];
  header.split(",").forEach((part, order) => {
    const [range, ...params] = part.split(";");
    const tag = range.trim();
    if (!tag) return;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*(\d+(?:\.\d+)?)\s*$/i.exec(param);
      if (match) q = Number(match[1]);
    }
    if (!(q > 0)) return;
    preferences.push({ tag, q: Math.min(q, 1), order });
  });
  preferences.sort((a, b) => b.q - a.q || a.order - b.order);
  return preferences.map((preference) => preference.tag);
}

/** Locale for an HTTP request, negotiated from its Accept-Language header. */
export function negotiateAcceptLanguage(header: string | null | undefined): HearthLocale {
  return resolveHearthLocale(...parseAcceptLanguage(header));
}

/* ------------------------------------------------------------------ message formatting */

function interpolate(text: string, params: MessageParams): string {
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

/**
 * Looks `key` up in `locale`, falling back to the default locale and finally the key
 * itself. Unresolved `{placeholders}` stay intact.
 */
export function formatMessage(
  locale: HearthLocale,
  key: MessageKey,
  params?: MessageParams,
): string {
  const template: string = MESSAGES[locale]?.[key] ?? MESSAGES[DEFAULT_LOCALE][key] ?? key;
  return params ? interpolate(template, params) : template;
}

export interface Translator {
  /** Translates in the locale that `getLocale` resolves to right now (live on every call). */
  (key: MessageKey, params?: MessageParams): string;
  readonly locale: HearthLocale;
  has(key: unknown): key is MessageKey;
  /** Renders a gateway `ErrorInfo` in the current locale; `fallback` is used for unknown codes. */
  error(info: ErrorInfo | null | undefined, fallback?: string): string;
}

export function createTranslator(getLocale: () => string | null | undefined): Translator {
  const currentLocale = (): HearthLocale => resolveHearthLocale(getLocale());
  const translate = (key: MessageKey, params?: MessageParams): string =>
    formatMessage(currentLocale(), key, params);
  const t = translate as Translator;
  Object.defineProperty(t, "locale", {
    enumerable: false,
    get: currentLocale,
  });
  t.has = (key: unknown): key is MessageKey => isMessageKey(key);
  t.error = (info: ErrorInfo | null | undefined, fallback = ""): string =>
    renderErrorInfo(info, t.locale, fallback);
  return t;
}

/* ------------------------------------------------------------------ error rendering */

/** Machine-readable failure: a stable code plus placeholder values, optionally with a cause. */
export interface ErrorInfo {
  /** Dotted code under `error.*` in the catalogs, e.g. "probe.unreachable". */
  code: string;
  params?: Record<string, string>;
  /** Nested failure, rendered into the parent message's `{reason}` placeholder. */
  cause?: Pick<ErrorInfo, "code" | "params">;
}

/**
 * Renders `info` in `locale`. A cause becomes the `{reason}` of its parent, or is appended
 * in parentheses when the parent message has no such placeholder. Unknown codes yield
 * `fallback` (or the code itself when no fallback is given).
 */
export function renderErrorInfo(
  info: ErrorInfo | null | undefined,
  locale: HearthLocale,
  fallback = "",
): string {
  if (!info || typeof info.code !== "string") return fallback;
  const key = `error.${info.code}` as MessageKey;
  if (!isMessageKey(key)) return fallback || info.code;

  const params: Record<string, string> = { ...(info.params ?? {}) };
  const cause = info.cause;
  const causeText = cause
    ? isMessageKey(`error.${cause.code}`)
      ? formatMessage(locale, `error.${cause.code}` as MessageKey, cause.params)
      : String(cause.params?.message ?? cause.code)
    : "";
  if (causeText) params.reason = causeText;

  const text = formatMessage(locale, key, params);
  if (causeText && !MESSAGES[locale][key].includes("{reason}")) return `${text} (${causeText})`;
  return text;
}
