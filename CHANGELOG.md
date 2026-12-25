# Changelog

## Unreleased

## [0.8.0] - 2026-12-24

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
- Fix: with several origins, catalog ids are now scoped to their origin
  (`Qwen4-35B-A3B#local-basalt`) instead of handing the bare id to whichever
  origin came first. A stored selection keeps its own origin when origins are
  added, reordered via Refresh, or dropped out of the video list, and a stale
  selection still resolves to the model and origin its id names — the picker
  label, `resolveModel`, `acceptsVideo` and the routed request can no longer
  disagree. Old bare ids from earlier sessions keep resolving through the
  previous first-origin rule. The picker label slot reads the scope, so a
  model whose own name ends in parentheses (`Auto (Prefer Smart)`) keeps it.
- Fix: Refresh (settings-store rescan) that finds no configured provider now
  keeps the default endpoint instead of replacing the origin list with an
  empty one, which made every catalog read fail with
  `video backend model catalog request failed: undefined`.

## 0.7.0

- Declared DSH 0.2.x–0.3.x compatibility via `engines.dsh`.
- Settings page: Refresh button re-reads the DSH settings store for newly
  configured providers while origins are auto-detected.
