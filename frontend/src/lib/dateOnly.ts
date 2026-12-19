const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const DATE_ONLY_FALLBACK = '—';

export interface DateOnlyParts {
  year: number;
  month: number;
  day: number;
}

/**
 * Parse a YYYY-MM-DD string into calendar date parts without any timezone
 * conversion. Returns null for empty, malformed, or non-existent dates.
 */
export function parseDateOnly(value: string | null | undefined): DateOnlyParts | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }

  const match = DATE_ONLY_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  // Validate the calendar date (rejects e.g. 2023-02-30) using UTC to avoid
  // any local timezone or DST influence.
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

/**
 * Convert a YYYY-MM-DD string into a Date anchored at UTC midnight so that
 * formatting with timeZone: 'UTC' never shifts the calendar day.
 */
export function toUtcDate(value: string | null | undefined): Date | null {
  const parts = parseDateOnly(value);
  if (!parts) {
    return null;
  }
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
}

export interface FormatDateOnlyOptions {
  locale?: string | string[];
  /** Intl.DateTimeFormat options; defaults to a medium numeric date. */
  options?: Intl.DateTimeFormatOptions;
}

const DEFAULT_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
};

/**
 * Format a date-only value for display. The calendar date is never shifted by
 * the browser's local timezone, DST transitions, or UTC boundaries.
 * Returns DATE_ONLY_FALLBACK for empty or invalid inputs.
 */
export function formatDateOnly(
  value: string | null | undefined,
  options: FormatDateOnlyOptions = {},
): string {
  const date = toUtcDate(value);
  if (!date) {
    return DATE_ONLY_FALLBACK;
  }

  const { locale, options: formatOptions } = options;

  try {
    const formatter = new Intl.DateTimeFormat(locale, {
      ...DEFAULT_FORMAT_OPTIONS,
      ...formatOptions,
      timeZone: 'UTC',
    });
    return formatter.format(date);
  } catch {
    // Fall back to a stable, timezone-independent representation if Intl
    // rejects the locale or options.
    const parts = parseDateOnly(value);
    if (!parts) {
      return DATE_ONLY_FALLBACK;
    }
    const mm = String(parts.month).padStart(2, '0');
    const dd = String(parts.day).padStart(2, '0');
    return `${parts.year}-${mm}-${dd}`;
  }
}

/**
 * Format a date-only value using a named locale format style.
 */
export function formatDateOnlyForLocale(
  value: string | null | undefined,
  locale?: string | string[],
  style: 'short' | 'medium' | 'long' | 'full' = 'medium',
): string {
  const styleOptions: Record<string, Intl.DateTimeFormatOptions> = {
    short: { year: 'numeric', month: 'numeric', day: 'numeric' },
    medium: { year: 'numeric', month: 'short', day: 'numeric' },
    long: { year: 'numeric', month: 'long', day: 'numeric' },
    full: { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' },
  };

  return formatDateOnly(value, { locale, options: styleOptions[style] });
}

/**
 * Normalize a date-only value to canonical YYYY-MM-DD form, or return null
 * when the input is empty or invalid.
 */
export function normalizeDateOnly(value: string | null | undefined): string | null {
  const parts = parseDateOnly(value);
  if (!parts) {
    return null;
  }
  const mm = String(parts.month).padStart(2, '0');
  const dd = String(parts.day).padStart(2, '0');
  return `${parts.year}-${mm}-${dd}`;
}

/**
 * Returns true when the value is a valid date-only string.
 */
export function isValidDateOnly(value: string | null | undefined): boolean {
  return parseDateOnly(value) !== null;
}