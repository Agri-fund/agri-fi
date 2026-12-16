import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { PinoLogger } from 'nestjs-pino';
import {
  DEFAULT_LOCALE,
  DEFAULT_MISSING_VARIABLE_POLICY,
  LOCALE_FALLBACKS,
  MISSING_VARIABLE_PLACEHOLDER,
  MissingVariablePolicy,
  SUPPORTED_LOCALES,
  SupportedLocale,
  buildLocaleChain,
  parseLocaleFallbacks,
} from './notification-locale.config';

// Re-exported so existing imports from this module keep working (#1568
// moved locale configuration into notification-locale.config.ts).
export { DEFAULT_LOCALE, SUPPORTED_LOCALES };
export type { SupportedLocale };

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Describes how a template was rendered: which locale was asked for, which
 * locales actually supplied the body and subject, and whether fallback was
 * needed (#1568). Contains no variable values, so it is safe to log.
 */
export interface TemplateRenderReport {
  templateName: string;
  /** The raw preference passed in, or null when none was given. */
  requestedLocale: string | null;
  /** Ordered locales tried, per the documented precedence. */
  localeChain: string[];
  /** Locale whose template file supplied the body. */
  templateLocale: string;
  /** Locale whose catalog supplied the subject, or null if none had one. */
  subjectLocale: string | null;
  /** True when body or subject came from anything but the first chain entry. */
  fallbackUsed: boolean;
  /** Names (never values) of placeholders that had no supplied value. */
  missingVariables: string[];
}

export interface RenderOptions {
  /** Overrides the configured missing-variable policy for this call. */
  missingVariablePolicy?: MissingVariablePolicy;
}

/** Raised when a template cannot be rendered safely (#1568). */
export class TemplateRenderError extends Error {
  constructor(
    message: string,
    readonly templateName: string,
    readonly localeChain: string[],
    readonly missingVariables: string[] = [],
  ) {
    super(message);
    this.name = 'TemplateRenderError';
  }
}

/**
 * Renders localized transactional emails from Handlebars/Mustache-style
 * `.hbs` template files (#897).
 *
 * Layout on disk:
 *   templates/{locale}/{templateName}.hbs   — HTML body
 *   templates/i18n/{locale}.json            — translated subject lines
 *
 * Behaviour:
 * - Variable substitution supports `{{var}}` (HTML-escaped) and `{{{var}}}`
 *   (raw, used for pre-built fragments such as SVG charts / table rows).
 * - Walks the locale fallback chain from notification-locale.config.ts
 *   (exact → dialect parents → configured fallbacks → English) when a
 *   translation is missing or empty, so a partially-translated rollout never
 *   breaks delivery or sends blank content (#1568).
 * - Missing variables become a safe placeholder, or fail rendering when the
 *   policy is `error` (`NOTIFICATION_TEMPLATE_MISSING_VARIABLES=error`).
 * - Logs only template names, locales and missing variable *names* — never
 *   variable values, which may hold tokens, emails or amounts.
 */
@Injectable()
export class EmailTemplateService {
  private readonly templatesDir: string;
  private readonly localeFallbacks: Readonly<Record<string, readonly string[]>>;
  private readonly missingVariablePolicy: MissingVariablePolicy;
  private readonly cache = new Map<string, string>();
  private readonly subjectCache = new Map<string, Record<string, string>>();
  private readonly catalogCache = new Map<string, Record<string, any>>();

  constructor(
    private readonly config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    (this.logger as any).setContext(EmailTemplateService.name);
    this.templatesDir =
      this.config.get<string>('EMAIL_TEMPLATES_DIR') ??
      path.resolve(process.cwd(), 'templates');
    this.localeFallbacks = {
      ...LOCALE_FALLBACKS,
      ...parseLocaleFallbacks(
        this.config.get<string>('NOTIFICATION_LOCALE_FALLBACKS'),
      ),
    };
    this.missingVariablePolicy =
      this.config.get<string>('NOTIFICATION_TEMPLATE_MISSING_VARIABLES') ===
      'error'
        ? 'error'
        : DEFAULT_MISSING_VARIABLE_POLICY;
  }

  /** Ordered locales to try for a preference (see notification-locale.config). */
  getLocaleChain(preferred?: string | null): string[] {
    return buildLocaleChain(preferred, { fallbacks: this.localeFallbacks });
  }

  /** All locales that ship translated templates. */
  getSupportedLocales(): readonly string[] {
    return SUPPORTED_LOCALES;
  }

  /**
   * Resolves the best available locale for a user preference: the first
   * entry of its fallback chain (exact match, then dialect parent such as
   * `fr-CA` → `fr`, then configured fallbacks, then English).
   */
  resolveLocale(preferred?: string | null): SupportedLocale {
    return this.getLocaleChain(preferred)[0] as SupportedLocale;
  }

  /**
   * Renders a template in the requested locale, walking the fallback chain
   * for missing or empty translations.
   *
   * @param templateName e.g. "welcome", "account-lockout", "deal-digest"
   * @param vars         substitution values, e.g. { dealName, amount }
   * @param preferredLanguage user's preferredLanguage column value or null
   */
  render(
    templateName: string,
    vars: Record<string, unknown> = {},
    preferredLanguage?: string | null,
    options: RenderOptions = {},
  ): RenderedEmail {
    return this.renderWithReport(
      templateName,
      vars,
      preferredLanguage,
      options,
    ).email;
  }

  /**
   * Same as {@link render}, but also returns a {@link TemplateRenderReport}
   * describing the locale used and whether fallback occurred (#1568).
   *
   * @throws TemplateRenderError when no locale in the chain has a non-empty
   *   template, or when variables are missing under the `error` policy.
   */
  renderWithReport(
    templateName: string,
    vars: Record<string, unknown> = {},
    preferredLanguage?: string | null,
    options: RenderOptions = {},
  ): { email: RenderedEmail; report: TemplateRenderReport } {
    const chain = this.getLocaleChain(preferredLanguage);
    const policy = options.missingVariablePolicy ?? this.missingVariablePolicy;

    // Body: first locale in the chain with a non-empty template file.
    let html: string | undefined;
    let templateLocale: string | undefined;
    for (const locale of chain) {
      const candidate = this.tryLoadTemplate(templateName, locale);
      if (candidate !== undefined && candidate.trim().length > 0) {
        html = candidate;
        templateLocale = locale;
        break;
      }
      this.logger.warn(
        { templateName, locale },
        `Missing or empty template "${templateName}" for locale "${locale}" — trying next fallback`,
      );
    }
    if (html === undefined || templateLocale === undefined) {
      this.logger.warn(
        { templateName, localeChain: chain },
        `No usable template "${templateName}" in any fallback locale`,
      );
      throw new TemplateRenderError(
        `No usable template "${templateName}" for locales [${chain.join(', ')}]`,
        templateName,
        chain,
      );
    }

    // Subject: first locale in the chain with a non-empty subject line.
    let subject: string | undefined;
    let subjectLocale: string | null = null;
    for (const locale of chain) {
      const candidate = this.loadSubjects(locale)[templateName];
      if (candidate !== undefined && candidate.trim().length > 0) {
        subject = candidate;
        subjectLocale = locale;
        break;
      }
    }

    const missing = new Set<string>();
    const body = this.substituteTracked(html, vars, missing);
    const missingVariables = [...missing].sort();

    const report: TemplateRenderReport = {
      templateName,
      requestedLocale: preferredLanguage ?? null,
      localeChain: chain,
      templateLocale,
      subjectLocale,
      fallbackUsed:
        templateLocale !== chain[0] ||
        (subjectLocale !== null && subjectLocale !== chain[0]),
      missingVariables,
    };

    if (missingVariables.length > 0) {
      // Names only — values are never logged (#1568).
      this.logger.warn(
        { templateName, locale: templateLocale, missingVariables },
        `Template "${templateName}" rendered with missing variables`,
      );
      if (policy === 'error') {
        throw new TemplateRenderError(
          `Template "${templateName}" is missing variables: ${missingVariables.join(', ')}`,
          templateName,
          chain,
          missingVariables,
        );
      }
    }

    if (report.fallbackUsed) {
      this.logger.warn(
        {
          templateName,
          requestedLocale: report.requestedLocale,
          templateLocale,
          subjectLocale,
        },
        `Template "${templateName}" rendered using locale fallback`,
      );
    }

    return {
      email: {
        subject: subject ?? templateName,
        html: body,
        text: this.htmlToText(body),
      },
      report,
    };
  }

  /**
   * Renders the email-change verification email (#1414).
   *
   * Convenience wrapper around {@link render} that supplies the variables the
   * `email-change-verification` template expects and guarantees the
   * confirmation link is passed through raw (never HTML-escaped) so query
   * strings survive intact.
   */
  renderEmailChangeVerification(
    vars: {
      newEmail: string;
      oldEmail: string;
      verificationUrl: string;
      expiresInHours?: number;
      userName?: string;
    },
    preferredLanguage?: string | null,
  ): RenderedEmail {
    return this.render(
      'email-change-verification',
      {
        userName: vars.userName ?? '',
        newEmail: vars.newEmail,
        oldEmail: vars.oldEmail,
        verificationUrl: vars.verificationUrl,
        expiresInHours: vars.expiresInHours ?? 24,
      },
      preferredLanguage,
    );
  }

  /**
   * Localized section headings for the weekly digest (#892), e.g.
=======
   * { deals: "Funding progress", milestones: "...", ... } — English fallback.
   */
  getSectionHeadings(preferredLanguage?: string | null): {
    deals: string;
    milestones: string;
    documents: string;
    actions: string;
    unsubscribe: string;
  } {
    const locale = this.resolveLocale(preferredLanguage);
    const catalog = this.loadCatalog(locale);
    const english = this.loadCatalog(DEFAULT_LOCALE);

    // Section labels live under "deal-digest.sections" in each i18n file.
    const sections = {
      ...((english['deal-digest']?.sections as Record<string, string>) ?? {}),
      ...((catalog['deal-digest']?.sections as Record<string, string>) ?? {}),
    };

    return {
      deals: sections.deals ?? 'Funding progress',
      milestones: sections.milestones ?? 'Upcoming milestones this week',
      documents: sections.documents ?? 'Documents awaiting submission',
      actions: sections.actions ?? 'Action items',
      unsubscribe: sections.unsubscribe ?? 'Unsubscribe from these emails',
    };
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private templatePath(templateName: string, locale: string): string {
    return path.join(this.templatesDir, locale, `${templateName}.hbs`);
  }

  private loadTemplate(templateName: string, locale: string): string {
    const key = `${locale}/${templateName}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const filePath = this.templatePath(templateName, locale);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const content = fs.readFileSync(filePath, 'utf8');
    this.cache.set(key, content);
    return content;
  }

  /** Like {@link loadTemplate}, but returns undefined when the file is absent. */
  private tryLoadTemplate(
    templateName: string,
    locale: string,
  ): string | undefined {
    try {
      return this.loadTemplate(templateName, locale);
    } catch {
      return undefined;
    }
  }

  private loadSubjects(locale: string): Record<string, string> {
    const cached = this.subjectCache.get(locale);
    if (cached) return cached;

    const catalog = this.loadCatalog(locale);
    const subjects: Record<string, string> = {};
    for (const [template, value] of Object.entries(catalog)) {
      if (value && typeof value === 'object' && 'subject' in value) {
        subjects[template] = String((value as { subject: unknown }).subject);
      }
    }
    this.subjectCache.set(locale, subjects);
    return subjects;
  }

  /** Loads (and caches) the full i18n catalog for a locale. */
  private loadCatalog(locale: string): Record<string, any> {
    const cached = this.catalogCache.get(locale);
    if (cached) return cached;

    try {
      const filePath = path.join(this.templatesDir, 'i18n', `${locale}.json`);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      this.catalogCache.set(locale, parsed);
      return parsed;
    } catch {
      this.logger.warn(
        { locale },
        `No subject translations found for locale "${locale}"`,
      );
      const empty: Record<string, any> = {};
      this.catalogCache.set(locale, empty);
      return empty;
    }
  }

  /**
   * Substitutes `{{var}}` (HTML-escaped) and `{{{var}}}` (raw) placeholders.
   * Unknown variables are replaced with {@link MISSING_VARIABLE_PLACEHOLDER}
   * rather than leaking raw placeholders into delivered mail.
   */
  substitute(template: string, vars: Record<string, unknown>): string {
    return this.substituteTracked(template, vars, new Set<string>());
  }

  /** {@link substitute}, recording the names of variables with no value. */
  private substituteTracked(
    template: string,
    vars: Record<string, unknown>,
    missing: Set<string>,
  ): string {
    const resolve = (name: string): string => {
      const value = this.lookup(vars, name);
      if (value === undefined) {
        missing.add(name);
        return MISSING_VARIABLE_PLACEHOLDER;
      }
      return value;
    };
    return template
      .replace(/\{\{\{\s*([\w.]+)\s*\}\}\}/g, (_, name: string) =>
        resolve(name),
      )
      .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, name: string) =>
        escapeHtml(resolve(name)),
      );
  }

  /** Returns the stringified value, or undefined when it is null/undefined. */
  private lookup(
    vars: Record<string, unknown>,
    name: string,
  ): string | undefined {
    const value = name
      .split('.')
      .reduce<unknown>(
        (acc, part) =>
          acc !== null && acc !== undefined
            ? (acc as Record<string, unknown>)[part]
            : undefined,
        vars as unknown,
      );
    if (value === null || value === undefined) return undefined;
    return String(value);
  }

  /** Naive tag-stripper used to produce the plain-text alternative body. */
  private htmlToText(html: string): string {
    return html
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
