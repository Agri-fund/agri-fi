import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  EmailTemplateService,
  TemplateRenderError,
} from './email-template.service';
import {
  DEFAULT_LOCALE,
  buildLocaleChain,
  normalizeLocale,
  parseLocaleFallbacks,
} from './notification-locale.config';

/**
 * Locale fallback chain for notification templates (#1568).
 *
 * Uses a throw-away templates directory so each case controls exactly which
 * translations exist, are empty, or are missing.
 */

function writeFile(root: string, relative: string, content: string): void {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeService(
  templatesDir: string,
  env: Record<string, string> = {},
): { service: EmailTemplateService; logger: { warn: jest.Mock } } {
  const config = {
    get: jest.fn((key: string) =>
      key === 'EMAIL_TEMPLATES_DIR' ? templatesDir : env[key],
    ),
  } as unknown as ConfigService;
  const logger = { setContext: jest.fn(), warn: jest.fn() };
  const service = new EmailTemplateService(
    config,
    logger as unknown as PinoLogger,
  );
  return { service, logger };
}

describe('notification locale config (#1568)', () => {
  it('normalizes tags to lower-case with "-" separators', () => {
    expect(normalizeLocale('  pt_BR ')).toBe('pt-br');
  });

  it('builds exact → dialect parent → configured fallback → default', () => {
    expect(
      buildLocaleChain('pt-BR', {
        supported: ['en', 'pt', 'pt-br', 'es'],
        fallbacks: { pt: ['es'] },
      }),
    ).toEqual(['pt-br', 'pt', 'es', 'en']);
  });

  it('drops unsupported dialects and falls back to the language', () => {
    expect(buildLocaleChain('fr-CA')).toEqual(['fr', DEFAULT_LOCALE]);
  });

  it('applies the built-in language fallbacks before the default', () => {
    expect(buildLocaleChain('gl')).toEqual(['es', 'pt', 'en']);
  });

  it('returns only the default locale for empty or unknown preferences', () => {
    expect(buildLocaleChain(null)).toEqual(['en']);
    expect(buildLocaleChain('')).toEqual(['en']);
    expect(buildLocaleChain('xx-YY')).toEqual(['en']);
  });

  it('never repeats a locale in the chain', () => {
    const chain = buildLocaleChain('en-GB', { fallbacks: { en: ['en'] } });
    expect(chain).toEqual(['en']);
  });

  it('parses NOTIFICATION_LOCALE_FALLBACKS and ignores malformed entries', () => {
    expect(parseLocaleFallbacks('gl:es,PT; bad ;ca:')).toEqual({
      gl: ['es', 'pt'],
    });
    expect(parseLocaleFallbacks(undefined)).toEqual({});
  });
});

describe('EmailTemplateService locale fallback (#1568)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agri-fi-templates-'));
    writeFile(dir, 'en/greeting.hbs', '<p>Hello {{userName}}</p>');
    writeFile(dir, 'fr/greeting.hbs', '<p>Bonjour {{userName}}</p>');
    writeFile(dir, 'es/greeting.hbs', '   \n  '); // present but empty
    writeFile(
      dir,
      'i18n/en.json',
      JSON.stringify({ greeting: { subject: 'Hello' } }),
    );
    writeFile(
      dir,
      'i18n/fr.json',
      JSON.stringify({ greeting: { subject: 'Bonjour' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('renders the requested locale without reporting a fallback', () => {
    const { service } = makeService(dir);
    const { email, report } = service.renderWithReport(
      'greeting',
      { userName: 'Amara' },
      'fr',
    );

    expect(email.subject).toBe('Bonjour');
    expect(email.html).toBe('<p>Bonjour Amara</p>');
    expect(report).toEqual({
      templateName: 'greeting',
      requestedLocale: 'fr',
      localeChain: ['fr', 'en'],
      templateLocale: 'fr',
      subjectLocale: 'fr',
      fallbackUsed: false,
      missingVariables: [],
    });
  });

  it('resolves a dialect to its language template', () => {
    const { service } = makeService(dir);
    const { email, report } = service.renderWithReport(
      'greeting',
      { userName: 'Amara' },
      'fr_CA',
    );

    expect(email.html).toBe('<p>Bonjour Amara</p>');
    expect(report.templateLocale).toBe('fr');
    expect(report.fallbackUsed).toBe(false);
  });

  it('skips an empty translation instead of sending blank content', () => {
    const { service, logger } = makeService(dir);
    const { email, report } = service.renderWithReport(
      'greeting',
      { userName: 'Amara' },
      'es',
    );

    expect(email.html).toBe('<p>Hello Amara</p>');
    expect(email.subject).toBe('Hello');
    expect(report.templateLocale).toBe('en');
    expect(report.subjectLocale).toBe('en');
    expect(report.fallbackUsed).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('follows configured fallbacks from NOTIFICATION_LOCALE_FALLBACKS', () => {
    const { service } = makeService(dir, {
      NOTIFICATION_LOCALE_FALLBACKS: 'sw:fr',
    });
    const { email, report } = service.renderWithReport(
      'greeting',
      { userName: 'Amara' },
      'sw',
    );

    expect(report.localeChain).toEqual(['sw', 'fr', 'en']);
    expect(report.templateLocale).toBe('fr');
    expect(email.html).toBe('<p>Bonjour Amara</p>');
    expect(report.fallbackUsed).toBe(true);
  });

  it('reports fallback when only the subject comes from another locale', () => {
    writeFile(dir, 'pt/greeting.hbs', '<p>Olá {{userName}}</p>');
    const { service } = makeService(dir);
    const { email, report } = service.renderWithReport(
      'greeting',
      { userName: 'Amara' },
      'pt',
    );

    expect(email.html).toBe('<p>Olá Amara</p>');
    expect(report.templateLocale).toBe('pt');
    expect(report.subjectLocale).toBe('en');
    expect(report.fallbackUsed).toBe(true);
  });

  it('fails with TemplateRenderError when every locale in the chain is missing', () => {
    const { service } = makeService(dir);
    expect(() => service.render('does-not-exist', {}, 'fr')).toThrow(
      TemplateRenderError,
    );
    try {
      service.render('does-not-exist', {}, 'fr');
    } catch (err) {
      expect((err as TemplateRenderError).localeChain).toEqual(['fr', 'en']);
    }
  });

  it('fails when the only template is empty in every fallback locale', () => {
    writeFile(dir, 'en/blank.hbs', '');
    const { service } = makeService(dir);
    expect(() => service.render('blank', {}, 'es')).toThrow(
      TemplateRenderError,
    );
  });

  it('replaces missing variables with a safe placeholder by default', () => {
    const { service } = makeService(dir);
    const { email, report } = service.renderWithReport('greeting', {}, 'en');

    expect(email.html).toBe('<p>Hello </p>');
    expect(email.html).not.toContain('{{');
    expect(report.missingVariables).toEqual(['userName']);
  });

  it('fails validation for missing variables under the "error" policy', () => {
    const { service } = makeService(dir, {
      NOTIFICATION_TEMPLATE_MISSING_VARIABLES: 'error',
    });
    expect(() => service.render('greeting', {}, 'en')).toThrow(
      /missing variables: userName/,
    );
  });

  it('allows the policy to be overridden per call', () => {
    const { service } = makeService(dir);
    expect(() =>
      service.render('greeting', {}, 'en', { missingVariablePolicy: 'error' }),
    ).toThrow(TemplateRenderError);
  });

  it('never logs template variable values', () => {
    const secret = 'reset-token-abc123';
    const { service, logger } = makeService(dir);

    service.renderWithReport('greeting', { userName: secret }, 'es');
    service.renderWithReport('greeting', { other: secret }, 'en');

    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).not.toContain(secret);
  });

  it('keeps render() returning only the rendered email', () => {
    const { service } = makeService(dir);
    expect(service.render('greeting', { userName: 'Amara' }, 'fr')).toEqual({
      subject: 'Bonjour',
      html: '<p>Bonjour Amara</p>',
      text: 'Bonjour Amara',
    });
  });
});
