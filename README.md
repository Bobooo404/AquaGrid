# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is enabled on this template. See [this documentation](https://react.dev/learn/react-compiler) for more information.

Note: This will impact Vite dev & build performances.
You can also try [the experimental native React Compiler support in plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react/README.md#rust-react-compiler) by using `compiler: true` in the plugin options instead of using the Babel plugin.

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `oxlint-tsgolint` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```

## Automated Error Reporting & Security Monitoring

Server-side incident ingestion and alerting live in `netlify/functions/incident-report.mjs`
(with shared logic in `netlify/functions/_lib/incident-core.mjs`). The frontend only sends
sanitized metadata via `src/lib/errorReporter.ts`; it never sees email credentials or secrets.

- **Recipient:** required server-side `ALERT_EMAIL_TO` environment variable; there is no fallback recipient.
- **Email delivery:** configure one server-side provider in the Netlify site env vars:
  `RESEND_API_KEY` (preferred), or `SENDGRID_API_KEY`, or `MAILGUN_API_KEY` + `MAILGUN_DOMAIN`.
  See `.env.example`. Without a provider key, incidents are logged and deliveries are queued
  for retry on later invocations.
- **Coverage:** frontend crashes/unhandled rejections, failed/timeout API requests, invalid
  responses, device communication failures, upstream 5xx/504, repeated login failures,
  suspicious sign-ins, excessive API requests, and unauthorized access patterns.
- **Protection:** duplicate errors are grouped by fingerprint with attempt counts and email
  cooldowns; threshold and valve errors (wrong confirmation PIN, "Field-node offline — No
  changes applied", API/device failures) email on the first occurrence and then group
  duplicates silently; sign-in failures use a 3-strike rule (first two logged silently,
  3rd sends an immediate CRITICAL alert with the full attempt sequence); critical/security
  threats send immediate alerts; failed emails retry with exponential backoff; passwords,
  tokens, cookies and API secrets are always redacted.
- **Incident records:** sanitized structured JSON lines are written to Netlify Function logs.


See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.
