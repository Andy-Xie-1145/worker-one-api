# Private LMFPD scorer

## Cloudflare Worker: service binding only

Install the repository root dependencies (`npm ci`), then run the following from `services/lmfpd-scorer` with Node 22+ and the gateway's Wrangler login. Only the last three commands contact Cloudflare.

```sh
npm ci --ignore-scripts
npm test
npm run upload
npm run deploy
npm run smoke
```

`npm run build` derives the account and `CACHE` namespace from the root Wrangler file, writing `dist/wrangler.jsonc`. Do **not** deploy the incomplete template directly. The generated code only uses pinned offline SDK sections, extracts the original `rerank.wasm` for static import, and embeds the small reference manifest. The verified 12,459,328-byte detector is staged uncompressed under `dist/`. `upload` writes this binary to a dedicated content-addressed KV key. It never deletes or rewrites unrelated cache entries. Wait for KV propagation before testing; missing or corrupted data yields HTTP 503. Keep old keys for rollback. The free Worker CPU limit may be too low for cold starts; check CPU metrics on the production plan.

`oneapi-scorer` has no domain, routes, preview URLs or workers.dev endpoint. Never enable them. Give the gateway a service binding to `oneapi-scorer` and call `POST https://scorer.internal/challenges` with `{}` or `POST https://scorer.internal/score` with the same JSON described below. Use `Content-Type: application/json`. No bearer token is needed on this binding. The hostname check is not authentication; isolation depends on the service-only deployment.

`npm run smoke` creates a local Wrangler client using a temporary remote service binding (requires Cloudflare remote development permissions). It does not deploy a test route or call a model. It checks challenge generation, then compares deterministic synthetic samples against the original SDK, including all 84 model probabilities. If remote development is unavailable, use the gateway's private service binding from an authenticated administrative test; do not expose a public debug URL. `npm test` uses local KV and Wasm substitutes with real model data, not the network. For a bundle-only check use `npm run build` then `npx wrangler deploy --config dist/wrangler.jsonc --dry-run`.

## Alternative: private Node.js ≥22 server

Cloudflare Workers cannot run the unmodified SDK's runtime Wasm compilation. This small private service uses the official **`lmfpd-sdk@0.4.0`** unchanged: `generateChallenges(3)` and `detector.analyze(outputs, { strict: true })`. The Worker alone contacts the explicitly configured channel/model; the scorer never performs inference and cannot accept inference URLs, channel credentials, model names, user prompts, request headers, or SDK live detection options.

## Install and run

From this directory, with Node.js 22+:

```sh
npm ci --registry=https://registry.npmjs.org --ignore-scripts
npm test
# Supply a unique random secret (at least 32 random bytes) using your deployment secret store.
# LMFPD_SCORER_TOKEN must match the Worker setting.
npm start
```

This package has a separate lockfile and dependencies from the Worker. Start only on an administrator-controlled machine/service; no deployment occurs by installing or running tests. The default bind is `127.0.0.1:8789`; `LMFPD_SCORER_HOST` may be `127.0.0.1` or `::1`, `LMFPD_SCORER_PORT` may override 8789. A production HTTPS reverse proxy or private tunnel on the same host must forward just the two scorer paths to the loopback listener (strip its prefix if using one). Restrict ingress to trusted callers, limit concurrency/request size, disable request/body/header logging, and terminate TLS correctly. Do not expose the Node port or plain HTTP on a public interface. Set Worker `LMFPD_SCORER_URL` to the trusted HTTPS base URL (no credentials, query or fragment), and `LMFPD_SCORER_TOKEN` to the same secret. Literal loopback HTTP URLs are accepted only by the sampler for local testing; the production scheduler requires HTTPS. Redirects are rejected on both the inference and scorer calls.

## Pinned bank / detector

Default source: the integrity-pinned official npm package `lmfpd-data@0.0.1797796594110` (84 models, `built_at` `2026-12-18T17:45:14.810Z`). The manifest and compressed chunks are verified before decompression; the raw detector is separately hashed. Bank SHA-256: `41e0a98d7ec30ac24d2d9a37f82f14826a63100cdce81d387f183ac638c0f65f`; raw detector SHA-256: `fcb574e118f6ed1a5d60594284125d9fa9c69ff1dc286b7b94fd7bf162646fd2`. The SDK opens verified, private, temporary local files; the service never downloads data or refreshes a remote cache at runtime.

To opt into a different trusted compatible data build, prepare `unified_bank.json` and the **uncompressed** `shared_detector.bin` in a local, read-only deployment-controlled directory, set `LMFPD_DETECTOR_DIR` to that path, and set both `LMFPD_BANK_SHA256` and `LMFPD_DETECTOR_SHA256` to your independently verified lowercase hexadecimal SHA-256 values. The defaults remain enforced if no hashes are configured. Startup fails closed if a hash, format or SDK compatibility check fails. Data updates must be reviewed and explicitly pinned; do not use a mutable `latest` source. The official data distribution and SDK source are described in the [SDK data documentation](https://lm.ikale.io/docs/en/sdk/data). Bank/version changes can change closed-set calibration; `model_version` is the official SDK's `base_sha256`, and `bank_version` is the verified pair's `builtAt@bankSHA256:detectorSHA256`, so calibration-only changes invalidate prior evidence too.

## Wire contract

Both endpoints are authenticated `POST`, `Authorization: Bearer <LMFPD_SCORER_TOKEN>`, `Content-Type: application/json`; exact paths, no query params.

- `/challenges` body `{}`; returns `{ "challenges": [{ "id": "...", "prompt": "...", "expected_count": 300 }, ...] }`, always 3 official generated questions with distinct counts in `[292,332]`.
- `/score` body `{ "outputs": [{ "text": "1,2,3,...", "expected_count": 300 }, ...] }`, exactly 3 distinct counts. Only bounded numeric text/punctuation/whitespace is accepted, no explanatory prose or arbitrary data; `text` is not parsed/reformatted by the bridge before official SDK analysis. Per reply ≤32 KiB; JSON request body ≤640 KiB. The Worker verifies successful native completion status (e.g. rejects `length`, missing finish state, tool calls and refusals); unsupported or ambiguous replies are inconclusive. In addition to the full 3-output gate the SDK itself checks sample eligibility and may return `not_model` or `unscorable`.
- Result: `decision`, `probability_status`, `prediction` (exact bank model ID, empty for no ranking), `results` array of `{model, probability}` (probability may be `null`), `model_version`, `bank_version` only. An HTTP error, malformed contract, or unavailable calibration cannot be taken as evidence of degradation. The probability is calibrated **within the finite pinned reference bank**, not proof of identity or a probability over unknown models.

The service limits headers, active requests, sockets, body reading time and body sizes, and returns generic errors. The Worker sends 3 bounded non-streaming native requests in parallel, with a 45-second shared upstream deadline and 10-second scorer request deadlines. No upstream inference is invoked by tests; they use local mock endpoints and synthetic numeric fixtures. Neither component logs raw samples or secrets.
