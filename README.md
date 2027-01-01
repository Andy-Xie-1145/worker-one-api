# one-api on Cloudflare Workers

[![License: AGPLNC-1.0](https://img.shields.io/badge/license-AGPLNC--1.0-blue.svg)](./LICENSE)
[![Runtime: Cloudflare Workers](https://img.shields.io/badge/runtime-Cloudflare%20Workers-f6821f)](https://workers.cloudflare.com/)
[![Language: TypeScript](https://img.shields.io/badge/lang-TypeScript-3178c6)](https://www.typescriptlang.org/)
[![Framework: Hono](https://img.shields.io/badge/framework-Hono-e36002)](https://hono.dev/)
[![Tests](https://img.shields.io/badge/tests-32%20suites-brightgreen)](#development)
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**English** | [简体中文](./README.zh-CN.md)

A personal LLM API gateway that runs entirely on one Cloudflare Worker — no server,
no container, no daemon. D1 for storage, KV for caching, a built-in SPA and CLI
for administration, and a single `ADMIN_KEY` instead of a user system. It pools
API keys from every platform into one endpoint your clients never have to change.

## Highlights

- **Runs on Workers, managed from your phone if you like** — deploy is
  `wrangler deploy`; there is nothing else to keep alive. The free tier covers
  light personal use (heavy traffic wants Workers Paid for CPU headroom).
- **Protocol translation matrix** — any of the 4 LLM inbound protocols × any of
  the 5 LLM channel types: an Anthropic SDK client can land on an
  `openai-responses` channel and never know. Inbound: OpenAI Chat, OpenAI
  Responses, Anthropic Messages, Gemini,
  plus two decision protocols (TypeSafe System One, OpenAI Decisions) nobody
  else relays. Streaming and incremental tool-call arguments are translated
  event by event.
- **Prices that mean what they say** — every price field is a direct
  USD-per-1M-tokens rate, split into four buckets (fresh input, cache read,
  cache write 5m/1h, output). Tiered or time-based pricing is ordinary
  arithmetic, not a ratio maze: `"in": "4 * (context > 272k ? 2 : 1)"`. Strict
  mode (`503 model_price_not_configured`) refuses unpriced models before any
  upstream call instead of silently billing a fallback.
- **Model alias system** — vendor prefixes (`openai/`, `zai/`, …), spelling
  variants (`claude-opus-5.5` → `claude-opus-5-5`), date-snapshot suffixes and
  alias groups are all fully interchangeable names for the same model — across
  routing, token allowlists, upstream name translation and pricing alike.
  Aliases carry no billing semantics.
- **Channel tags** — channels carry tags; tokens carry a whitelist/blacklist
  ACL mixing channel IDs and tags (empty whitelist = deny all). This replaces
  one-api's group system; a denial is an honest `403 permission_error`, never a
  fake `503 no channel`.
- **Observability you can debug from** — per-channel success rates and latency
  percentiles; failure events keep the upstream's original error text; every
  client-facing error is a gateway-written shell that states whose fault it is
  (upstream/channel/status) with the upstream's words attached; route-gap alerts
  with recovery notices (WeCom webhook); a live in-flight panel for running
  requests. The request log can look up a gateway `X-OneAPI-Request-ID` and
  show the upstream attempts, response outcome, and settlement separately.

## Design: less than one-api

Semantic inspiration from [songquanpeng/one-api](https://github.com/songquanpeng/one-api)
(MIT); this is an independent TypeScript rewrite that deliberately deletes the
complexity a single-operator gateway never needed:

| | this gateway | one-api / NewAPI |
|---|---|---|
| Deployment | one Worker + D1 + KV — `wrangler deploy`, free tier covers light use | Go server + MySQL (Redis optional) |
| Admin surface | one `ADMIN_KEY`, no sessions | registration, login, user roles |
| Channel access control | channel tags + per-token whitelist/blacklist ACL | user groups × group ratio |
| Price representation | direct USD / 1M-token rates per bucket; tiers & time windows via plain arithmetic | model ratio × completion ratio × group ratio |
| Balance integrity | every change is a ledger entry; daily self-check + `reconcile` | quota columns updated in place |
| Protocol coverage | LLM: 4 inbound protocols (Chat / Responses / Messages / Gemini) × 5 channel types (those four + Azure), any-to-any; plus Decision Model: 2 inbound (Decisions / System One) × 2 channel types | fixed inbound set, no decision protocols |
| Client-facing errors | gateway-written shell: whose fault + channel + upstream's original words | pass-through |
| Long streams | `finish_reason` synthesized when the upstream omits it; no total-duration cap | pass-through |

Stateless either way: `previous_response_id` → 400; bring full context.

## Quick start

Requires a Cloudflare account, Node.js 18+, and `wrangler`.

```bash
npm install

# 1. Create resources (put the returned ids into wrangler.jsonc)
wrangler d1 create oneapi
wrangler kv namespace create CACHE

# 2. Apply all migrations once to the new, empty database (in Bash)
npm run db:migrate

# 3. Set the admin key (vars.ADMIN_KEY or: wrangler secret put ADMIN_KEY)
#    — the only credential for the admin surface; use a long random string

# 4. Deploy
npm run deploy
```

Open the site, unlock the SPA with `ADMIN_KEY` → add an upstream in
**Channels** → create an `sk-` key in **Tokens** (copied to clipboard) → call:

```bash
curl https://<your-site>/v1/chat/completions \
  -H "Authorization: Bearer sk-xxxxx" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Upgrading an existing database: apply only the migrations it has not already
run, in order, before deploying. For request tracing, apply
[`0024_request_tracing.sql`](./migrations/0024_request_tracing.sql) once before
deploying the new Worker. See the [request trace API and rollout notes](./docs/request-tracing-research.md#接入与上线顺序).

## Channel types

| Type | Upstream protocol | Notes |
|---|---|---|
| `openai` | OpenAI Chat Completions | any compatible API: OpenAI, DeepSeek, Moonshot, Groq, Zhipu, DashScope, SiliconFlow, OpenRouter, xAI, NVIDIA NIM, … |
| `openai-responses` | OpenAI Responses | upstreams that only expose `/v1/responses` |
| `anthropic` | Anthropic Messages | tool_use, images, thinking |
| `gemini` | Google Gemini | `generateContent` / `streamGenerateContent`, functionCall, inlineData |
| `azure` | Azure OpenAI | deployment name = model name, `api-key` auth |
| `decisions` | OpenAI Decisions | `{model, input, questions:[]}` — predicate / choice / score |
| `systemone` | TypeSafe System One | `{model, state, questions:{}}` — noul / choice / score |

Models on `decisions`/`systemone` channels are auto-triaged as decision-only;
others can be declared via built-in rules or `options.DecisionOnlyModels`.

## Endpoints

| Endpoint | Client protocol | Auth |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI Chat | `Authorization: Bearer sk-…` |
| `POST /v1/responses` | OpenAI Responses | same |
| `POST /v1/images/generations` | OpenAI Images (non-streaming) | same |
| `POST /v1/images/edits` | OpenAI image editing (non-streaming) | same |
| `POST /v1/messages`, `POST /api/anthropic/v1/messages` | Anthropic Messages | `x-api-key` (also accepts `Authorization`) |
| `POST /gemini/v1beta/models/{model}:generateContent` (`:streamGenerateContent?alt=sse`) | Gemini | `x-goog-api-key` |
| `GET /gemini/v1beta/models` (`pageSize` / `pageToken`) | Gemini model list | `x-goog-api-key` (also accepts `Authorization: Bearer sk-…`) |
| `POST /v1/decisions`, `POST /v1/systemone` | Decision protocols | `Authorization: Bearer sk-…` |
| `GET /v1/models` | unified list of chat, image generation and decision models visible to the token; no filter required | same |
| `GET /v1/pricing` / `GET /v1/usage` | this key's effective prices / usage | same |
| `GET /api/status` · `GET /api/status/public` | public status | none |
| `POST /api/cli` | built-in CLI | admin |

Anthropic SDK base URL: `https://<site>` or `https://<site>/api/anthropic`.
Decision-channel outbound URL is `{base_url}/{endpoint}`; the version segment
belongs to `base_url`, overridable via `config.decisions_path`. The two inbound
decision dialects are auto-detected and cross-translated.

### OpenAI image generation

Send JSON with `model` and `prompt` to `POST /v1/images/generations`. `n` defaults to 1 (range 1–10). Options such as `size`, `quality`, and `response_format` are passed through for the upstream to validate. The gateway returns the upstream JSON with its base64 images or URLs.

For [image edits](https://developers.openai.com/api/reference/resources/images/methods/edit/), send `POST /v1/images/edits` with an explicit `model` and `prompt`. Upload a single `image` or repeat `image[]` for multiple files; `mask` is optional. JSON `images` references (`image_url` or `file_id`) and `previous_request_id` are forwarded without fetching source images at the gateway. File IDs and previous request IDs must be accessible to the selected upstream credential. Edits use the same channels, model mapping, access rules and prices as generations. The body limit is 32 MiB; streaming and partial images are not supported. Edits are excluded from temporary wire capture.

Select the dedicated **OpenAI Images（生图）** (`openai-images`) channel type. Image models appear in `GET /v1/models` even before a price is set; generation still requires a configured price and uses `POST /v1/images/generations`. The channel's **Test** action requires confirmation and sends one generation to that channel only. It shows a preview and elapsed time or redacted upstream error details. The upstream may charge for the test; gateway token quota is not used. The **Request example** action makes no request.

## Pricing

Set model defaults on the admin **Pricing** page, or override them by upstream model in a channel. Each request uses one tariff, never a combination:

| Mode | Price spec example | Settlement |
|---|---|---|
| Per token | `{"in":1.32,"out":3.96}` | USD per million tokens; existing cache rates and rate expressions still work |
| Per request | `{"mode":"request","usd":0.02}` | Once per successful request, independent of token or image count; failures are refunded |
| Per image | `{"mode":"image","usd":0.04}` | Images only; reserves for `n`, charges for valid images returned, regardless of size or quality |

Images take a fixed channel override, legacy `config.image_generation_prices`, or a fixed global model price in that order. An explicit zero is free; without an applicable fixed tariff the model is not forwarded. The global fallback stays token-only. `/v1/pricing` reports base pricing for the standard relay, not the final channel override.

The ledger settles in USD (500,000 quota per dollar). The price editor accepts USD, CNY, EUR, HKD and JPY numeric prices and converts them to USD when entered; switching display currency does not change a saved or unedited price. Token rate expressions and legacy image-price JSON are always in USD. Reference rates come from ECB data via Frankfurter, with a cached last-good quote or approximate static rates if unavailable (the UI shows the source). They are estimates for price entry, not live billing rates: later exchange-rate changes do not alter stored prices or past charges.

Token calculation:

```
quota = ceil( (fresh×in + cacheRead×cached + cw5m×cw5 + cw1h×cw1 + out×out) / 1e6 × 500000 )
fresh = prompt − cacheRead − cw5m − cw1h          # 500000 quota == $1
```

- Cache reads map from OpenAI `cached_tokens`, DeepSeek `prompt_cache_hit_tokens`,
  Anthropic `cache_read_input_tokens`; writes split 5m/1h per Anthropic's tiers.
- Pre-charged on estimate, settled on real usage; interrupted requests are
  swept by a cron. Every balance change goes through one ledger entry point and
  `reconcile` can prove it at any time.

**Price sources, first hit wins**: channel override (`channels.price_config`)
→ global override → built-in `PRICE_TABLE` → fallback price. Everything is keyed
by the **model actually called** — after `model_mapping` redirection and alias
resolution, not by the name the client sent (upstreams bill the real model, so a
redirection never inherits the old name's price). Channel overrides let the same
model cost differently per channel (reservations re-pin on failover, never
cross-billing). Clearing the fallback enables strict mode: unpriced models get
`503`, no upstream call, no reservation.

**Name resolution**: strip vendor prefix → spelling aliases → strip date-snapshot
suffix → exact match. No prefix matching — near-names never get billed wrong.

**Arithmetic prices**: each field may be a number or an expression evaluated
once per request (pinned to the reservation, reused at settlement):

```jsonc
{ "in": 1.32, "out": 3.96, "cached_in": 0.044 }
{ "in": "4 * (context > 272k ? 2 : 1)" }                                  // tiered
{ "in": "0.3 * (hour('Asia/Shanghai') >= 1 && hour('Asia/Shanghai') < 5 ? 0.5 : 1)" }
{ "out": "has(header('anthropic-beta'), 'fast-mode') ? 30 : 20" }
{ "in": "service_tier == 'ultrafast' ? 60 : 1.32" }                        // service tier
```

Variables: `context`/`len`, `n`, `service_tier`; probes: `param()`, `header()`; functions:
`min max abs ceil floor tier hour minute weekday day month`; operators:
`+ - * / %`, comparisons, `&& || !`, ternary, `k`/`m` suffixes. Invalid
expressions are rejected at save time.

**Service tiers (`service_tier`)**: the same model can be called on different
tiers — OpenAI's `fast` (formerly `priority`) / `ultrafast`, Gemini's `flex` /
`priority`. Which tiers a model supports is declared per **channel + model** in
the channel's extra config (`channels.config`). **A model that isn't listed
supports none**: nothing is injected, and a caller that asks for one gets `400`.

```jsonc
"service_tier": {
  "gpt-6.1-sol":      { "tiers": ["default", "fast", "ultrafast"], "default": "fast" },
  "gpt-6-astra":      { "tiers": ["ultrafast"], "default": "ultrafast", "force": true },
  "gemini-3.8-flash": "flex"        // a string = { "tiers": ["flex"], "default": "flex" }
}
```

- The admin UI edits all of this: channel → edit → the **Service tiers** panel
  (per-model tier checkboxes, the default tier, force, and the billing basis).
  It is merged into the JSON above on save and leaves other keys alone; an
  untouched panel never rewrites the config.
- `tiers` are the allowed tiers; `default` is injected when the caller doesn't
  ask; `force` pins the model to `default` and rejects any other request. A
  channel that won't serve the requested tier is skipped in favour of the next
  one; `400` only when none will.
- The gateway translates each vendor's spelling: Anthropic only accepts
  `auto` / `standard_only`, Gemini's standard tier is an absent field, and
  OpenAI's `fast` / `ultrafast` also send the `OpenAI-Service-Tier` header.
- The `service_tier` pricing variable defaults to the tier that was **sent**:
  some upstreams (HPD, for one) bill by request parameter — `fast` costs 2× —
  while echoing `default`. Set `"service_tier_billing": "served"` in the channel
  config to use the tier the upstream **actually reports** instead (direct
  OpenAI, which downgrades: a `ultrafast` request served as `default` is billed
  by the upstream at the standard rate, and so is it here). When the upstream
  reports nothing, both modes fall back to the tier that was sent. OpenAI's
  `priority` is normalised to `fast`. In the usage log's `billing_meta`,
  `service_tier` is what billing used, `requested_service_tier` is what was
  sent, and `served_service_tier` is what the upstream reported (recorded only
  when it differs from what billing used).

**Reasoning effort (`reasoning_effort`)**: the caller's spelling is translated
across dialects, and an explicit request always wins. Responses'
`reasoning.effort` ⇄ chat's `reasoning_effort`; on Gemini channels it becomes
`generationConfig.thinkingConfig.thinkingLevel`, clamped to the levels the model
supports (asking lower lands on the lowest level — Gemini 4 cannot turn thinking
off and rejects `minimal`; `xhigh` exists only on Hydrogen and Neon and drops to
`high` elsewhere). Only when the caller says nothing does the channel config's
`thinking_budget` apply (non-Gemini-4 only — it is deprecated on Gemini 4 and
never sent there), and failing that, non-4 models default to the lowest level
`LOW`. On Anthropic channels it becomes the Messages API's top-level
`output_config.effort` (`low` / `medium` / `high` / `xhigh` / `max`; `minimal`
lands on `low`; `none` turns thinking off — `between_tools` on Sonnet 5.5,
`disabled` on Haiku 5.5, and only drops to `low` on models that cannot turn it
off). The `thinking.budget_tokens` form, deprecated since Claude 4.7 where it
is a 400, is never sent. `includeThoughts` is sent only when the client explicitly asks for
reasoning summaries (`reasoning.summary`) — summaries are billed as output
tokens. Thinking text coming back from the upstream always travels through
`reasoning_content`.

## Routing & fault tolerance

- Priority layers, weighted random within a layer; failures walk to the next
  candidate channel.
- `401` auto-disables the channel; `403` soft-circuit-breaks the
  channel×model×colo triple for 30 min and retries elsewhere; `429` enters an
  escalating cooldown; `408`/`5xx` retry.
- Other 4xx (`400`/`404`…) are treated as the caller's fault and stop at once. The one
  exception is a channel that declares `{"retry_on_400": true}` in its config: its `400`
  is handled like a `5xx` — the gateway walks to the next channel, spending retry budget
  the same way (for upstreams such as Google's free tier, which answers 400 for
  unsupported locations).
- Three-tier upstream timeouts: headers 60s, stream idle 300s, non-stream body
  600s — **no total-duration cap on streams**. Healthy long streams are never
  cut; if an upstream omits `finish_reason`, the gateway synthesizes the
  terminal chunk so clients always get a proper end of stream.
- No channel left → `503` + WeCom alert (deduplicated per model, recovery notice
  included).

## Admin SPA & CLI

Pages: overview, tokens, channels, pricing, model billing, health, logs,
terminal, settings. Same powers over `POST /api/cli`:

```bash
curl -X POST https://<your-site>/api/cli -H "Authorization: Bearer <ADMIN_KEY>" \
  -H "Content-Type: application/json" -d '{"command":"channel list"}'
```

```text
channel list|add|set|show|test|pull|price|on|off|del    token list|new|set|key|on|off|del
price list|get|set|rm|default|aliases                   billing list|get|check
opt list|set                                            status / models / owner / logs / health / reconcile / watchdog
```

Channel tests use each channel type's native protocol — the same adaptor code
as real relays. Token secrets: created → clipboard only, never re-displayed;
every plaintext read is logged.

## Operations

- Health page: per-channel success/latency percentiles, cooldown/breaker state,
  recent failure events with upstream originals.
- Model-billing page: effective price + source per model, 7-day usage, cache
  hit rate, unpriced warnings.
- Crons: daily ledger self-check (alerts only on drift); every 5 min, sweep
  unclaimed reservations and recover route gaps.
- Pre-deploy: `npm run audit:llm-billing` (non-zero if any enabled channel has
  unpriced models); `npm run test:d1` (local vs remote migration parity).
- Logs live in D1 — archive periodically under heavy use.

### Model probe email alerts with Resend

Probes check each channel/model pair against a reference fingerprint using dedicated requests, not user conversations. **Adding email credentials does not enable any probes.** The five-minute cron runs due checks only. Each enabled model defaults to a two-hour interval and makes three potentially billable upstream requests per round.

After a suspected mismatch, the gateway schedules a second check about 15 minutes later. Two consecutive confirmed mismatches trigger one alert per incident. Timeouts and insufficient samples do not count. If the alert was sent successfully, the first subsequent pass triggers one recovery email. A routing block expiring is not a pass. Email alone does not change routing.

1. **Prepare the gateway.** Follow the [probe setup guide](./docs/model-probes.md#自托管) to deploy the private scorer and apply D1 migrations `0022` and `0023`. Set `MODEL_PROBE_ENABLED` to `1` and keep the five-minute cron enabled.
2. **Configure delivery.** [Verify a sending domain in Resend](https://resend.com/domains) and create a sending-only API key. From the repository root, run each command and enter the key, sender address on the verified domain, and default recipient at the respective prompts. For a named environment, append the same `--env <environment>` to each command.

   ```sh
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put MODEL_PROBE_MAIL_FROM
   npx wrangler secret put MODEL_PROBE_MAIL_TO
   ```

   Keep actual values out of command arguments, source files and `wrangler.jsonc`. Use `npx wrangler secret list` to verify the names.
3. **Opt in.** In Channels → 降智探针, select a model, enter its exact reference ID and direct threshold, enable the probe, select email and save. Leave the recipient blank to inherit the global address or enter one address for this channel/model pair. Without either address, no email is sent.
4. **Verify.** Check the probe panel for configuration issues, the latest result and mail status. A manual retest calls the upstream; it is not a test email. A healthy first run sends nothing. If mail is marked sent but missing, check Resend delivery events and spam. Failed sends retry for up to about 23 hours from the first attempt.

## Architecture

```
client ──sk-…──▶ Worker
                  ├─ /v1/* /api/anthropic/* /gemini/*   relay: auth → route → translate → bill
                  ├─ /api/*                             admin API + built-in CLI
                  └─ /*                                 admin SPA (static assets)
                  ├─ D1: users/tokens/channels/abilities/logs/credits/options/relay_events
                  └─ KV: token & options cache (TTL 60s)
```

`abilities` is the model→channel index; routing is one indexed query. Every
balance mutation is a single atomic SQL through the ledger.

## Known limitations

- Stateless proxy: no `previous_response_id` (400); `store`/`metadata`/`include` ignored.
- Responses reasoning returns as text items, no `encrypted_content`.
- Anthropic upstreams have no `response_format` equivalent — use
  OpenAI/Responses/Gemini channels for strict JSON.
- Gemini streaming requires `streamGenerateContent?alt=sse` (SDK default).
- Decision endpoints are non-streaming (`stream:true` → 400).
- Image generation is non-streaming only; image edits and native Gemini/Imagen image output are not relayed.
- `/v1/embeddings` only works with upstreams that expose it.

## Development

```bash
npm install && npm run dev      # local wrangler dev
npm run typecheck
npm test                        # 32 suites: protocols, billing, expressions,
                                # routing, tokens, decisions, streaming, …
```

## License

[AGPLNC-1.0](LICENSE) (`LicenseRef-PerryLink-AGPLNC-1.0`, see [NOTICE](NOTICE)). This version is source-available under the PerryLink AGPLNC-1.0 license (AGPL-3.0-derived strong network copyleft with No-Claude restrictions excluding Anthropic, PBC and its Affiliates). Earlier versions published under AGPL-3.0 remain under AGPL-3.0. Semantic inspiration from
[songquanpeng/one-api](https://github.com/songquanpeng/one-api) (MIT); no code
shared.
