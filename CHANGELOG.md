# Changelog

## Unreleased

- `engines.dsh` now accepts `0.4.0-alpha.1` up to `< 0.5.0-0` (range widened from
  `>=0.2.0-0 <0.4.0-0`). Every host and client surface the plugin uses was
  verified unchanged or additive-only between `dsh-v0.3.0-rc.5` and
  `dsh-v0.4.0-alpha.1`: `ctx.inject`/`ctx.get` service keys, `ctx.tools.register`,
  `llm.registerAdapter`, the `@deepseek-ai/dsh-llm` `LlmAdapter`/`LlmError`
  base (byte-identical), `connection.fetch.register`, `settings.describe`,
  `modelController.catalog` (additive optional fields only), the cordis patch
  loader entry shape, `window.__ModuleLoader__.load`, the `settings.section` and
  `conversation.input.model.label` slots, `configForms`, the speech Remote
  (`prepare`/`follow`/`cancelPreparation`), the `dsh.client.inject` roster, and
  `@deepseek-ai/dsh-client-ui-primitives/client`.
- Note: the client keeps the dotted `remote.speech` inject key. DSH 0.4.0
  renames associated service keys to `remote:speech` but still normalizes the
  dotted form (temporary compatibility); the colon form would not resolve on
  the 0.2.x/0.3.x ranges this plugin still supports, so the dotted form stays
  until the compatibility layer is removed upstream.

## 0.7.0

- Declared DSH 0.2.x–0.3.x compatibility via `engines.dsh`.
- Settings page: Refresh button re-reads the DSH settings store for newly
  configured providers while origins are auto-detected.
