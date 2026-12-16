/**
 * Central configuration for notification template locales and the fallback
 * chain used when a translation is missing (#1568).
 *
 * Locale precedence (highest first) — see NOTIFICATION_LOCALES.md:
 *   1. The exact requested tag, normalised (`pt_BR` → `pt-br`), if supported.
 *   2. Each shorter parent of a dialect tag (`zh-hant-tw` → `zh-hant` → `zh`).
 *   3. Explicit fallbacks configured for the primary language in
 *      {@link LOCALE_FALLBACKS} (or `NOTIFICATION_LOCALE_FALLBACKS`).
 *   4. {@link DEFAULT_LOCALE} — always last, so a chain is never empty.
 *
 * Only supported locales appear in a chain, and each appears at most once.
 */

/** Locales with translated notification templates (#897). */
export const SUPPORTED_LOCALES = ['en', 'es', 'fr', 'pt', 'sw'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** Final fallback for every chain. Must be fully translated. */
export const DEFAULT_LOCALE: SupportedLocale = 'en';

/**
 * Explicit, language-level fallbacks applied after the requested locale and
 * its parents, before {@link DEFAULT_LOCALE}. Keys are primary language
 * subtags; values are ordered locale lists. Example: Galician readers are
 * better served by Spanish or Portuguese than by English.
 */
export const LOCALE_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  gl: ['es', 'pt'],
  ca: ['es', 'fr'],
};

/** How {{placeholders}} without a supplied value are handled. */
export type MissingVariablePolicy = 'placeholder' | 'error';

/**
 * Default policy: substitute {@link MISSING_VARIABLE_PLACEHOLDER} so a raw
 * `{{token}}` never reaches a recipient. `error` makes rendering fail instead.
 */
export const DEFAULT_MISSING_VARIABLE_POLICY: MissingVariablePolicy =
  'placeholder';

/** Safe replacement for a missing variable (keeps prior empty-string output). */
export const MISSING_VARIABLE_PLACEHOLDER = '';

/** Normalises a locale tag: trims, lower-cases, and uses `-` as separator. */
export function normalizeLocale(tag: string): string {
  return tag.trim().toLowerCase().replace(/_/g, '-');
}

/**
 * Parses `NOTIFICATION_LOCALE_FALLBACKS`, e.g. `"gl:es,pt;ca:es"`, into a
 * fallback map. Malformed entries are ignored.
 */
export function parseLocaleFallbacks(
  raw?: string | null,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!raw) return result;
  for (const entry of raw.split(';')) {
    const [key, values] = entry.split(':');
    if (!key || !values) continue;
    const locales = values
      .split(',')
      .map((v) => normalizeLocale(v))
      .filter((v) => v.length > 0);
    if (locales.length > 0) result[normalizeLocale(key)] = locales;
  }
  return result;
}

/**
 * Builds the ordered, de-duplicated fallback chain for a preferred locale,
 * following the documented precedence. Always ends with `defaultLocale`.
 */
export function buildLocaleChain(
  preferred: string | null | undefined,
  options: {
    supported?: readonly string[];
    defaultLocale?: string;
    fallbacks?: Readonly<Record<string, readonly string[]>>;
  } = {},
): string[] {
  const supported = options.supported ?? SUPPORTED_LOCALES;
  const defaultLocale = options.defaultLocale ?? DEFAULT_LOCALE;
  const fallbacks = options.fallbacks ?? LOCALE_FALLBACKS;

  const chain: string[] = [];
  const add = (locale: string) => {
    if (supported.includes(locale) && !chain.includes(locale)) {
      chain.push(locale);
    }
  };

  const normalized = preferred ? normalizeLocale(preferred) : '';
  if (normalized) {
    const parts = normalized.split('-').filter((p) => p.length > 0);
    // Exact tag first, then each shorter parent (dialect → language).
    for (let i = parts.length; i > 0; i--) {
      add(parts.slice(0, i).join('-'));
    }
    for (const fallback of fallbacks[parts[0]] ?? []) {
      add(fallback);
    }
  }
  add(defaultLocale);
  if (chain.length === 0) chain.push(defaultLocale);
  return chain;
}
