# Notification template locales and fallback (#1568)

Notification templates are rendered by `EmailTemplateService`. All locale
settings live in one place: [`notification-locale.config.ts`](./notification-locale.config.ts).

## Locale precedence

For a user's `preferredLanguage`, the service builds an ordered fallback chain
and uses the first locale that has a **non-empty** translation:

1. **Exact tag**, normalised (`pt_BR` → `pt-br`), if it is supported.
2. **Dialect parents**, from longest to shortest (`zh-hant-tw` → `zh-hant` → `zh`).
3. **Configured fallbacks** for the primary language (`LOCALE_FALLBACKS`, e.g.
   `gl → es, pt`), plus any from `NOTIFICATION_LOCALE_FALLBACKS`.
4. **`DEFAULT_LOCALE` (`en`)**, which always ends the chain.

Unsupported locales are skipped, and no locale appears twice. The body and the
subject line are resolved independently: a locale with a translated body but no
subject uses the next locale's subject.

If no locale in the chain has a usable template, rendering throws
`TemplateRenderError`, so partial or empty content is never sent.

## Missing variables

| Policy | Behaviour |
| --- | --- |
| `placeholder` (default) | Replaces the `{{var}}` with a safe placeholder (empty string), so raw placeholders are never delivered. |
| `error` | Throws `TemplateRenderError` that lists the missing variable names. |

Set the policy globally with `NOTIFICATION_TEMPLATE_MISSING_VARIABLES=error`,
or for one call with `render(name, vars, locale, { missingVariablePolicy: 'error' })`.

## Configuration

| Variable | Example | Purpose |
| --- | --- | --- |
| `NOTIFICATION_LOCALE_FALLBACKS` | `gl:es,pt;ca:es` | Adds or overrides language fallbacks. |
| `NOTIFICATION_TEMPLATE_MISSING_VARIABLES` | `error` | Switches the missing-variable policy. |

## Render report

`renderWithReport()` returns the rendered email together with a
`TemplateRenderReport`. The report contains the requested locale, the locale
chain, the locale that supplied the body (`templateLocale`) and the subject
(`subjectLocale`), `fallbackUsed`, and the names of missing variables.
`render()` returns only the email, as before.

## Logging

Logs contain only template names, locales and missing variable **names**.
Variable values, which may include reset tokens, emails or amounts, are never
logged.
