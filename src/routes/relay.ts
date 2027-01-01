import { Hono, type Context } from 'hono';
import { type Env, type Vars, type ChannelRow, type TokenRow, type UserRow, ChannelStatusAutoDisabled } from '../types';
import { authenticateToken, checkStoredToken } from '../lib/auth';
import { decisionProbeBody } from '../lib/channel-probe';
import { captureOf, captureUpstream } from '../lib/capture';
import { getOptions, type Options } from '../lib/options';
import { preConsume, postConsume, refund, type Usage } from '../lib/billing';
import { registerInflight, updateInflight, deleteInflight } from '../lib/inflight';
import {
  resolvePrice, quotaToUSD, QUOTA_PER_USD,
  fixedUnitQuota, resolveRates, sameBillingIdentity, quotaFromRates,
  MODEL_PRICE_NOT_CONFIGURED, type BillingIdentity, type RateSet,
} from '../lib/pricing';
import type { ProbeContext } from '../lib/pricing/expr';
import { selectChannel, mapModel, parseConfig, listModels, csv, resolveChannelBilling, parseTokenAcl, anyChannelServes, channelAclModelNames, type TokenChannelAcl } from '../lib/channel';
import { getAliasIndex, componentOf } from '../lib/alias';
import { markRateLimited, clearRateLimit } from '../lib/cooldown';
import {
  markDenied403, clearDenied403, extractDeniedMessage, UNKNOWN_COLO, DENY_403_FALLBACK_MESSAGE,
} from '../lib/deny403';
import { recordRelayEvents, type RelayEvent } from '../lib/health';
import { alertRouteGap } from '../lib/route-alert';
import { getAdaptor } from '../relay';
import { type AdaptorContext, type ChatRequest, type RelayMode, type InboundRawBody, type StreamState, INBOUND_RAW, newStreamState } from '../relay/adaptor';
import { readSSE, sseChunk, SSE_DONE, SSE_HEADERS, type SSEEvent } from '../relay/sse';
import { estimateUsage, normalizeUsage } from '../relay/openai';
import { deliveredImageCount, IMAGE_CHANNEL_TYPE, IMAGE_EDITS_PATH, IMAGE_GENERATIONS_PATH, readImageEdit, validateImageRequest } from '../relay/images';
import { withoutRejectedReasoning } from '../relay/responses';
import { DECISIONS_PATH, SYSTEMONE_PATH, decisionsPromptPayload, decisionsSupport, estimateDecisionsUsage } from '../relay/decisions';
import {
  ResponsesInboundError, responsesToChatRequest, chatResponseToResponses,
  newResponsesEncoder, encodeResponsesChunk, finishResponsesStream, responsesErrorEvent,
} from '../relay/responses-inbound';
import {
  GeminiInboundError, geminiToChatRequest, chatResponseToGemini,
  newGeminiEncoder, encodeGeminiChunk, finishGeminiStream, geminiErrorEvent,
} from '../relay/gemini-inbound';
import { filterByCapability, isDecisionOnlyModel, channelDeclaredDecisionOnly } from '../lib/capability';
import { detectDecisionsDialect, decisionsDialectOf } from '../relay/decisions-translate';
import {
  type AnthropicRequest,
  anthropicToChatRequest,
  chatResponseToAnthropic,
  encodeAnthropicChunk,
  finishAnthropicStream,
  newAnthropicEncoder,
  anthropicError,
} from '../relay/anthropic-inbound';
import { decideServiceTier, parseServiceTierRules, reportedServiceTier, toUpstreamServiceTier, type TierDecision } from '../relay/service-tier';

const relay = new Hono<{ Bindings: Env; Variables: Vars }>();

// 上游超时已改为三段式（见 options.ts Upstream*TimeoutSec 注释）：
//   响应头 60s / 流式空闲 300s / 非流式体 600s——流式没有总时长上限，健康长流绝不主动切。

function errorBody(message: string, type = 'one_api_error', code?: string) {
  return { error: { message, type, code: code ?? null } };
}

/**
 * 调用方在请求体里指定的服务档位（`service_tier`；Gemini REST 也接受驼峰 `serviceTier`）。
 * 空 = 没指定；'invalid' = 类型不对（不是字符串），由调用处回 400。
 */
function readCallerServiceTier(raw: any): string | undefined | 'invalid' {
  const v = raw?.service_tier ?? raw?.serviceTier;
  if (v === undefined || v === null || v === '') return undefined;
  return typeof v === 'string' ? v.trim() || undefined : 'invalid';
}

/** Gemini 在响应头 `x-gemini-service-tier` 里报告实际服务的档位（它的响应体里没有这个信息）。 */
function headerServiceTier(upstream: Response, ctx: AdaptorContext): string | undefined {
  if (ctx.channel.type !== 'gemini') return undefined;
  const served = upstream.headers.get('x-gemini-service-tier');
  return served ? reportedServiceTier(ctx.channel.type, served) : undefined;
}

/**
 * 计费按哪个档位（费率表达式里的 `service_tier`）。
 *
 * 默认按**发出去**的档位：HPD 这类上游按请求参数收费——请求体 service_tier=fast 就收 2 倍、
 * 头和体都是 ultrafast 收 6 倍——回显却是 default（2026-12-08 实测）。按回显计费会把
 * fast / ultrafast 记成标准价。渠道 config 写 `service_tier_billing: "served"` 才按上游
 * **实际报告**的档位（直连 OpenAI 这类会降级的上游：被降级的请求它按标准价收）；
 * 上游没报告时两种模式都退回发出去的档位。
 *
 * 上游报告的档位无论如何都交给记账另存一条，审计时看得出「要的」和「它说给的」。
 */
function tierBilling(ctx: AdaptorContext, sent: string | undefined, reported: string | undefined): { billedServiceTier?: string; reportedServiceTier?: string } {
  const canonical = reportedServiceTier(ctx.channel.type, sent);
  return {
    billedServiceTier: ctx.config.service_tier_billing === 'served' && reported ? reported : canonical,
    reportedServiceTier: reported,
  };
}

/** GET /v1/models：统一目录，按令牌权限列全部模型，不按协议或价格过滤。 */
relay.get('/models', async (c) => {
  const auth = await authenticateToken(c.env, c.req.header('Authorization') ?? '');
  if ('error' in auth) return c.json(errorBody(auth.error), auth.status as 401 | 403);
  const visible = await visibleModels(c.env, auth.token, 'all', parseTokenAcl(auth.token.channel_acl));
  return c.json({
    object: 'list',
    data: visible.map((id) => ({ id, object: 'model', created: 1700000000, owned_by: 'one-api' })),
  });
});

async function visibleModels(env: Env, token: TokenRow, capability: 'chat' | 'all', channelAcl: TokenChannelAcl | null): Promise<string[]> {
  const scope = capability === 'chat' ? 'non-images' : 'all';
  const models = await listModels(env, scope);
  // Gemini 的原生目录仍只列 generateContent 模型。
  const visible = capability === 'chat'
    ? filterByCapability(models, 'chat', await getOptions(env), await channelDeclaredDecisionOnly(env))
    : models;
  const allowed = csv(token.models);
  if (!allowed.length && !channelAcl) return visible;
  const index = await getAliasIndex(env);
  // 块内任一名字在令牌白名单 = 全块可见（可用别名一并列出）。
  const modelNames = allowed.length ? new Set(allowed.flatMap((name) => componentOf(index, name))) : null;
  const routedNames = channelAcl ? await channelAclModelNames(env, channelAcl, index, scope) : null;
  return visible.filter((m) => (!modelNames || modelNames.has(m)) && (!routedNames || routedNames.has(m)));
}
relay.get('/models/:model', (c) =>
  c.json({ id: c.req.param('model'), object: 'model', created: 1700000000, owned_by: 'one-api' }),
);

/**
 * GET /v1/pricing — 用这把 Key 调用时的**实际价格表**。
 *
 * 内置价格表在这里外显：四级优先（Key 覆盖 > 全局覆盖 > 内置表 > 默认价）解析后的
 * 每个模型都带 `source` 标注来源。客户端/脚本可以据此在调用前算出成本；
 * 管理端的全量视图（含内置表原文与全局覆盖）在 `GET /api/pricing`。
 */
relay.get('/pricing', async (c) => {
  const auth = await authenticateToken(c.env, c.req.header('Authorization') ?? '');
  if ('error' in auth) return c.json(errorBody(auth.error), auth.status as 401 | 403);
  const capability = c.req.query('capability') === 'decisions' ? 'decisions' : 'chat';
  const options = await getOptions(c.env);
  const models = filterByCapability(await listModels(c.env, 'non-images'), capability, options, await channelDeclaredDecisionOnly(c.env));
  const allowed = csv(auth.token.models);
  const visible = allowed.length ? models.filter((m) => allowed.includes(m)) : models;
  return c.json({
    object: 'list',
    quota_per_usd: QUOTA_PER_USD,
    unit: 'USD per 1M tokens',
    // 这是**基础价**（全局覆盖 > 内置表 > 兜底）——不带渠道维度：实际计费在路由到
    // 具体渠道后还可能命中该渠道自己的价格覆盖（渠道 > 全局）。想看渠道价去后台。
    note: 'base price without channel overrides; actual billing may use a channel-specific price',
    data: visible.map((model) => {
      const { spec, source } = resolvePrice(model, options);
      return {
        model,
        object: 'model_pricing',
        source,
        unit: 'mode' in spec ? (spec.mode === 'request' ? 'USD per request' : 'USD per image') : 'USD per 1M tokens',
        price: spec,
      };
    }),
  });
});

/**
 * User-facing balance, in money.
 *
 * The launcher's usage panel reads this. The legacy relay reported raw token
 * counts, which stopped meaning anything once models had different prices —
 * this reports the amount actually charged instead.
 */
relay.get('/usage', async (c) => {
  const auth = await authenticateToken(c.env, c.req.header('Authorization') ?? '');
  if ('error' in auth) return c.json(errorBody(auth.error, 'authentication_error'), auth.status as 401 | 403);
  const { user, token } = auth;

  const since = Math.floor(Date.now() / 1000) - 86400;
  const day = await c.env.DB.prepare(
    'SELECT COUNT(*) AS requests, COALESCE(SUM(quota),0) AS quota, COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens FROM logs WHERE user_id = ? AND type = 2 AND created_at >= ?',
  )
    .bind(user.id, since)
    .first<{ requests: number; quota: number; tokens: number }>();

  return c.json({
    user_id: user.id,
    email: user.email || null,
    currency: 'USD',
    quota_per_usd: QUOTA_PER_USD,
    // Balance is the user's; the token may additionally cap what this key can spend.
    balance: user.quota,
    balance_usd: quotaToUSD(user.quota),
    used_quota: user.used_quota,
    used_usd: quotaToUSD(user.used_quota),
    token_name: token.name,
    token_unlimited: !!token.unlimited_quota,
    token_remaining: token.unlimited_quota ? null : token.remain_quota,
    token_remaining_usd: token.unlimited_quota ? null : quotaToUSD(token.remain_quota),
    request_count: user.request_count,
    last_24h: {
      requests: day?.requests ?? 0,
      quota: day?.quota ?? 0,
      usd: quotaToUSD(day?.quota ?? 0),
      tokens: day?.tokens ?? 0,
    },
  });
});

relay.post('/chat/completions', (c) => handleRelay(c, 'chat', 'chat/completions'));
relay.post('/completions', (c) => handleRelay(c, 'completions', 'completions'));
relay.post('/embeddings', (c) => handleRelay(c, 'embeddings', 'embeddings'));
relay.post(`/${IMAGE_GENERATIONS_PATH}`, (c) => handleRelay(c, 'images', IMAGE_GENERATIONS_PATH));
relay.post(`/${IMAGE_EDITS_PATH}`, (c) => handleRelay(c, 'images', IMAGE_EDITS_PATH));

/**
 * POST /v1/decisions — OpenRouter Decisions API（Jev）。
 *
 * 形状归 relay/decisions.ts，其余一个字节都不另起炉灶：鉴权、令牌模型权限、
 * 预扣、选渠道、429 冷却、重试、结算/退款、relay_events 全走 handleRelay。
 * 单独实现一遍的代价不是多写几行，是两套计费逻辑从第二次改动起就开始漂移。
 */
relay.post('/decisions', (c) => handleRelay(c, 'decisions', DECISIONS_PATH));

/**
 * POST /v1/systemone — TypeSafe System One 原生入口。
 *
 * 决策 API 有两个公开协议，客户端只认其中一个：OpenAI Decisions 说
 * `{input, questions:[]}`（走 /v1/decisions），System One 说 `{state, questions:{}}`
 * （走 /v1/systemone）。**两个入口网关都要接**，否则用 System One 协议的客户端
 * 只会拿到 404——真实事故：Simple Work Agent 的 11 次决策请求里有 1 次是这种 404。
 *
 * 端点本身声明了方言，所以不用猜（force dialect）；上游说什么方言由渠道决定，
 * 翻译器负责两个方向，其余（选路/计费/重试/退款/事件）与 /v1/decisions 同一套。
 */
relay.post('/systemone', (c) => handleRelay(c, 'decisions', SYSTEMONE_PATH, 'openai', { dialect: 'systemone' }));

/**
 * Native Anthropic Messages API.
 *
 * 个人客户端把 Claude Code / OpenClaw 指到这里（ANTHROPIC_BASE_URL），所以
 * 请求和响应都必须是 Anthropic 形状——但选路、计费、重试与 /v1 是同一套机器，
 * 只在边缘换协议。
 *
 * **路径带版本**：官方文档与官方 SDK 都是 `POST /v1/messages`——SDK 的 base 只填
 * origin（默认 `https://api.anthropic.com`），版本段由 SDK 拼在资源路径里
 * （anthropic-sdk-typescript: `this._client.post('/v1/messages', …)`）。所以两个
 * base 写法都得软着陆：
 *
 *   ANTHROPIC_BASE_URL=https://站点                → SDK 打 /v1/messages          ← 主流写法
 *   ANTHROPIC_BASE_URL=https://站点/api/anthropic   → SDK 打 /api/anthropic/v1/messages
 */
export const anthropicRoute = new Hono<{ Bindings: Env; Variables: Vars }>();
anthropicRoute.post('/v1/messages', (c) => handleRelay(c, 'chat', 'chat/completions', 'anthropic'));
/** 根路径的 `/v1/messages`：与上面同一个 handler，只是换了个挂载点。 */
relay.post('/messages', (c) => handleRelay(c, 'chat', 'chat/completions', 'anthropic'));

/**
 * 入站 OpenAI Responses API（协议翻译器）。
 *
 * 客户端说 Responses，网关翻成中枢 chat 形状去选路/计费/重试，再把响应翻回
 * Responses——上游渠道是什么方言与客户端无关（翻译器语义见 relay/responses-inbound.ts）。
 */
relay.post('/responses', (c) => handleRelay(c, 'chat', 'chat/completions', 'responses'));

/**
 * 入站 Google Gemini generateContent（协议翻译器）。
 *
 * URL：`/gemini/v1beta/models/{model}:generateContent`（或 `:streamGenerateContent?alt=sse`）；
 * 也接受 `/v1/gemini/v1beta/models/...` 变体。鉴权用 `x-goog-api-key` 头
 * （也接受 Authorization Bearer）。模型名在 URL 里，请求体没有 model 字段——
 * 从路径解析出来塞进 ChatRequest。
 */
export function geminiHandler(c: any) {
  const tail = c.req.path.replace(/^\/(?:v1\/)?gemini\/v1beta\/models\//, '');
  const colon = tail.lastIndexOf(':');
  const model = colon > 0 ? tail.slice(0, colon) : '';
  const action = colon > 0 ? tail.slice(colon + 1) : '';
  if (!model || (action !== 'generateContent' && action !== 'streamGenerateContent')) {
    return c.json({ error: { code: 404, message: `Unknown Gemini endpoint: ${tail}`, status: 'NOT_FOUND' } }, 404);
  }
  if (action === 'streamGenerateContent' && new URL(c.req.url).searchParams.get('alt') !== 'sse') {
    return c.json({ error: { code: 400, message: 'Streaming requires streamGenerateContent?alt=sse (the official SDK default)', status: 'INVALID_ARGUMENT' } }, 400);
  }
  return handleRelay(c, 'chat', 'chat/completions', 'gemini', { urlModel: model, forceStream: action === 'streamGenerateContent' });
}

async function geminiListModels(c: Context<{ Bindings: Env; Variables: Vars }>) {
  const credential = c.req.header('Authorization') ?? c.req.header('x-goog-api-key') ?? '';
  const auth = await authenticateToken(c.env, credential);
  if ('error' in auth) {
    const code = auth.status as 401 | 403;
    return c.json({ error: { code, message: auth.error, status: code === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED' } }, code);
  }
  const invalid = (message: string) => c.json({ error: { code: 400, message, status: 'INVALID_ARGUMENT' } }, 400);
  const rawSize = c.req.query('pageSize') ?? '0';
  if (!/^\d+$/.test(rawSize)) return invalid('Invalid pageSize');
  const pageSize = Math.min(Number(rawSize) || 50, 1000);
  const pageToken = c.req.query('pageToken');
  let offset = 0;
  if (pageToken) {
    let decoded: string;
    try { decoded = atob(pageToken); } catch { return invalid('Invalid pageToken'); }
    const match = /^(\d+):(\d+)$/.exec(decoded);
    if (!match || Number(match[1]) !== pageSize || !Number.isSafeInteger(Number(match[2]))) return invalid('Invalid pageToken');
    offset = Number(match[2]);
  }
  const visible = await visibleModels(c.env, auth.token, 'chat', parseTokenAcl(auth.token.channel_acl));
  const end = offset + pageSize;
  return c.json({
    models: visible.slice(offset, end).map((id) => ({
      name: `models/${id}`,
      baseModelId: id,
      displayName: id,
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
    })),
    ...(end < visible.length ? { nextPageToken: btoa(`${pageSize}:${end}`) } : {}),
  });
}

relay.get('/gemini/v1beta/models', geminiListModels);
relay.post('/gemini/v1beta/models/*', geminiHandler);

/** 根级挂载（index.ts）：README 写的 /gemini/v1beta/... 走这里。 */
export const geminiRoute = new Hono<{ Bindings: Env; Variables: Vars }>();
geminiRoute.get('/v1beta/models', geminiListModels);
geminiRoute.post('/v1beta/models/*', geminiHandler);

type Protocol = 'openai' | 'anthropic' | 'responses' | 'gemini';

type TokenQuote = { kind: 'tokens'; identity: BillingIdentity; rates: RateSet; trace?: { matchedTier?: string }; serviceTier?: string };
type FixedQuote = { kind: 'image' | 'request'; unitQuota: number; identity: BillingIdentity; serviceTier?: string };
type Quote = TokenQuote | FixedQuote;
type Reserved<Q extends Quote = Quote> = Q & { amount: number; reserveRef: string; settleRef: string };

function fixedBilling(quote: FixedQuote, imageCount?: number) {
  return {
    mode: quote.kind, unitQuota: quote.unitQuota, imageCount,
    billingModel: quote.identity.billingModel, via: quote.identity.via, source: quote.identity.source, serviceTier: quote.serviceTier,
  };
}

function billingFor(quote: Quote, started: number, n: number) {
  if (quote.kind !== 'tokens') return { fixedBilling: fixedBilling(quote) };
  const { identity, rates, trace, serviceTier } = quote;
  return { billing: { rates, trace, serviceTier, source: identity.source, via: identity.via, billingModel: identity.billingModel, spec: identity.spec, pinTime: new Date(started), n } };
}

function sameQuote(pinned: Quote, next: Quote): boolean {
  return pinned.kind === next.kind && pinned.serviceTier === next.serviceTier && sameBillingIdentity(pinned.identity, next.identity);
}

// Only the authenticated management handler can supply a simulation. Public
// request fields and headers never control whether quota is charged.
export function simulateTokenRoute(c: Context<{ Bindings: Env; Variables: Vars }>, token: TokenRow,
  model: string, mode: 'chat' | 'images' | 'decisions', serviceTier?: string) {
  const body: ChatRequest = mode === 'images' ? { model, prompt: 'test', n: 1 }
    : mode === 'decisions' ? decisionProbeBody({ type: 'decisions' }, model)
    : { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, ...(serviceTier ? { service_tier: serviceTier } : {}) };
  const path = mode === 'images' ? IMAGE_GENERATIONS_PATH : mode === 'decisions' ? DECISIONS_PATH : 'chat/completions';
  return handleRelay(c, mode, path, 'openai', undefined, { token, body });
}

type RelayVia = { urlModel?: string; forceStream?: boolean; dialect?: 'systemone' | 'openai' };
type RelaySimulation = { token: TokenRow; body: ChatRequest };
type InflightLifetime = { requestId?: string; streaming?: boolean };

async function handleRelay(
  c: Context<{ Bindings: Env; Variables: Vars }>,
  mode: RelayMode,
  path: string,
  protocol: Protocol = 'openai',
  via?: RelayVia,
  simulation?: RelaySimulation,
): Promise<Response> {
  const inflight: InflightLifetime = {};
  try {
    const response = await runRelay(c, mode, path, protocol, via, simulation, inflight);
    // All responses here are constructed by the gateway. Preserve upstream IDs
    // and SSE bodies: only add our own header, after registration was attempted.
    if (inflight.requestId) response.headers.set('X-OneAPI-Request-ID', inflight.requestId);
    return response;
  } finally {
    // Own every exit after registration, except an established SSE response:
    // its stream owns the row until completion, failure or cancellation.
    if (inflight.requestId && !inflight.streaming) {
      c.executionCtx.waitUntil(deleteInflight(c.env, inflight.requestId));
    }
  }
}

async function runRelay(
  c: any,
  mode: RelayMode,
  path: string,
  protocol: Protocol,
  via: RelayVia | undefined,
  simulation: RelaySimulation | undefined,
  inflight: InflightLifetime,
): Promise<Response> {
  const started = Date.now();
  const fail = (message: string, type: string, status: number, code?: string) => {
    if (protocol === 'anthropic') return c.json(anthropicError(message, type), status);
    if (protocol === 'gemini') {
      const statusText = status === 400 ? 'INVALID_ARGUMENT' : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'PERMISSION_DENIED' : status === 404 ? 'NOT_FOUND' : status === 503 ? 'UNAVAILABLE' : 'INTERNAL';
      return c.json({ error: { code: status, message, status: statusText } }, status);
    }
    return c.json(errorBody(message, type, code), status);
  };

  // Anthropic clients authenticate with x-api-key; OpenAI ones with Authorization;
  // Gemini ones with x-goog-api-key.
  const credential =
    c.req.header('Authorization') ?? c.req.header('x-api-key') ?? c.req.header('x-goog-api-key') ?? '';
  const auth = simulation ? await checkStoredToken(c.env, simulation.token, true) : await authenticateToken(c.env, credential);
  if ('error' in auth) return fail(auth.error, 'authentication_error', auth.status);
  const { token, user } = auth;

  let body: ChatRequest;
  let inbound: AnthropicRequest | null = null;
  /** 客户端原始请求体：同方言直通要用它（chat 中枢承载不了 cache_control 这类字段）。 */
  let rawInbound: any;
  const imageEdit = mode === 'images' && path === IMAGE_EDITS_PATH;
  try {
    let raw;
    if (imageEdit) {
      const edit = await readImageEdit(c.req.raw);
      if ('error' in edit) return fail(edit.error, 'invalid_request_error', edit.status);
      raw = edit.body;
    } else raw = simulation?.body ?? await c.req.json();
    rawInbound = raw;
    if (protocol === 'anthropic') {
      inbound = raw as AnthropicRequest;
      body = anthropicToChatRequest(inbound);
    } else if (protocol === 'responses') {
      body = responsesToChatRequest(raw);
    } else if (protocol === 'gemini') {
      body = geminiToChatRequest(raw, via?.urlModel ?? '');
    } else {
      body = raw;
    }
  } catch (e) {
    if (e instanceof ResponsesInboundError || e instanceof GeminiInboundError) return fail(e.message, 'invalid_request_error', 400);
    return fail('Request body is not valid JSON', 'invalid_request_error', 400);
  }
  if (mode === 'images' && !imageEdit) {
    const error = validateImageRequest(body);
    if (error) return fail(error, 'invalid_request_error', 400);
  }
  if (via?.urlModel) body.model = via.urlModel;
  if (via?.forceStream) body.stream = true;
  // 符号键：不参与序列化，也不会漏进发往上游的请求体。
  (body as any)[INBOUND_RAW] = { dialect: protocol, body: rawInbound } satisfies InboundRawBody;

  /*
   * service_tier（服务档位）：调用方可以在请求体里指定（四种 LLM 入站都认这个字段）。
   * 这里只读出来并校验类型；「这个模型在这条渠道上允不允许」要等选完渠道才知道，
   * 见下面的重试循环和 relay/service-tier.ts。
   */
  const callerServiceTier = mode === 'chat' ? readCallerServiceTier(rawInbound) : undefined;
  if (callerServiceTier === 'invalid') return fail("Field 'service_tier' must be a non-empty string", 'invalid_request_error', 400);

  const requestedModel = String(body.model ?? '');
  if (!requestedModel) return fail("Missing 'model' field", 'invalid_request_error', 400);

  /*
   * 活跃请求登记（migration 0021）：鉴权通过即写一行，响应完全送达后由 waitUntil 删除。
   * logs 只在结算时落库、relay_events 只记失败，「正在跑」的请求原本完全不可见——
   * 客户端半路断开、运行时强拆调用时连 cancel() 都不会执行（watchdog.ts 实测过零痕迹）。
   * 有了这行，GET /api/inflight 随时能回答「此刻有哪些请求、在哪个阶段」。
   * 强拆时删除不会执行 → 行悬挂，读取端按 started_at 懒回收（lib/inflight.ts）。
   */
  const requestId = crypto.randomUUID();
  // 等登记完成再清理，避免 DELETE 跑赢 INSERT。模拟请求不登记。
  if (!simulation) {
    inflight.requestId = requestId;
    await registerInflight(c.env, {
      requestId, tokenId: token.id, tokenName: token.name, userId: user.id, username: user.username,
      modelName: requestedModel, protocol, stream: body.stream === true, startedAt: Math.floor(started / 1000),
    });
  }

  // 别名并查集：一次解析（options 走 KV 缓存），授权检查与选路共用同一份。
  const aliasIndex = await getAliasIndex(c.env);

  const options = await getOptions(c.env);

  /*
   * 能力分诊，在花掉任何额度之前。
   *
   * 两个方向都要拦：decision-only 模型走 chat/completions 会在上游拿到一个
   * 语焉不详的 404，而普通模型走 /v1/decisions 会被 OpenRouter 拒；两种都是
   * 客户端选错了门，说清楚是哪扇门比转发一个上游错误有用得多。
   */
  // 静态规则没命中时再问渠道维度：decisions 类型渠道上的模型自动是决策模型
  //（含剥厂商前缀后的裸名匹配，见 isDecisionOnlyModel）。
  let decisionOnly = isDecisionOnlyModel(requestedModel, options);
  if (!decisionOnly) {
    decisionOnly = isDecisionOnlyModel(requestedModel, options, await channelDeclaredDecisionOnly(c.env));
  }
  if (mode === 'decisions' && !decisionOnly) {
    return fail(`Model ${requestedModel} is not a decision model; use /v1/chat/completions instead`, 'invalid_request_error', 400);
  }
  if (mode !== 'decisions' && decisionOnly) {
    return fail(`Model ${requestedModel} only supports the decisions API; use POST /v1/decisions or POST /v1/systemone`, 'invalid_request_error', 400);
  }
  /*
   * 入站决策方言：state = TypeSafe（System One），input = OpenAI（Decisions）。
   * 识别不了（两种主字段都没有）按不翻译透传——attemptUpstream 里 from=to。
   */
  const decisionsDialect = mode === 'decisions' ? (via?.dialect ?? detectDecisionsDialect(body)) : undefined;
  /*
   * Decisions 不是流式接口，`stream: true` 就是调用错误，明说。
   *
   * 早先这里是静默 `delete body.stream`。那样请求确实能成，但客户端会一直以为自己
   * 拿到的是流——它等的那个 SSE 永远不来，而网关这边一切正常，没有任何一处会记下
   * 「有人在按流式用一个非流式接口」。改写客户端的请求是在替它把 bug 藏起来。
   */
  if (mode === 'decisions' && body.stream) {
    return fail('The decisions API does not support streaming (stream); remove that field and retry', 'invalid_request_error', 400);
  }

  /*
   * 预扣推迟到选中第一个渠道之后（严格计费的前提）。
   *
   * 价格可能要靠渠道的 model_mapping 才查得到（gemini-flash-lite-latest →
   * gemini-3.1-flash-lite），而预扣和最终结算必须用同一个计费身份。所以每个渠道
   * 先解析计费身份：
   *   - 查不到价 → 这个渠道跳过，不调上游、不预扣（fail-closed，见循环里 pricing 事件）；
   *   - 第一次解析成功 → 按它预扣，并把身份+费率钉在 reservation 上，结算只认它；
   *   - 之后换渠道时身份不同（另一条映射指向另一种价）→ 先用旧 fin ref 把旧预扣退掉，
   *     再生成**一对全新的 pre/fin ref** 按新价重新预扣。旧 ref 已经写过退款，绝不复用。
   *
   * 请求探针（param/header）在解析费率时注入：body 是已解析的请求体，headers 从
   * 原始请求读。探针取值不缓存——表达式自己在求值时决定读什么。
   */
  const probes: ProbeContext = {
    header: (key) => simulation ? (key.toLowerCase() === 'content-type' ? 'application/json' : undefined) : c.req.header(key),
    param: (path) => pathGet(body, path),
  };
  let reservation: Reserved | null = null;
  // 没有预扣就没有要退的；有了就用它自己的结算 ref 退，和 postConsume 抢同一个唯一键。
  const release = async (): Promise<void> => {
    if (!reservation) return;
    const r = reservation;
    reservation = null;
    await refund(c.env, token, user, r.amount, r.settleRef);
  };

  const tried: number[] = [];
  /*
   * RetryTimes 是**消耗配额的尝试**（5xx/408/429/401）的上限，不是循环轮次上限。
   * 403 换渠道不占配额：它语义上是「这家拒了，下一家可能就过」，第 4、5 个可用
   * 渠道不该因为 RetryTimes=3 被漏掉。配额计数（quotaAttempts）与轮次计数
   * （round）分开推进；死循环不存在——每个真正尝试过的渠道都进 tried，
   * selectChannel 绝不重复给出，候选耗尽/全部熔断时循环必然退出。
   */
  const maxAttempts = Math.max(1, options.RetryTimes ?? 3);
  let quotaAttempts = 0;
  let round = 0;
  /** 最后一次尝试的失败现场：状态码 + 上游体 + 「是哪种失败、哪条渠道」——报错文案要用它们。 */
  let lastError: { status: number; stage: AttemptStage; channelName: string; body: unknown } | null = null;
  /** 因查不到价/费率求值失败而跳过的渠道数——全部渠道都因此跳过时，最终错误要如实说。 */
  let pricingSkips = 0;
  /** 因「不给调用方要的服务档位」而跳过的渠道及各自的理由——全部渠道都因此跳过时回 400。 */
  const tierRefusals: Extract<TierDecision, { kind: 'refused' }>[] = [];

  /*
   * 403 软熔断的第三维度：机房（colo）。同一个渠道在不同机房面对的地区策略可以
   * 完全不同，所以熔断 key 必须带上它。本地/测试环境没有 cf，统一落到 UNKNOWN
   * 这个共享命名空间——宁可少熔断一阵，也不能因为取不到机房就把 key 拼歪。
   */
  const colo = typeof (c.req.raw as any)?.cf?.colo === 'string' ? (c.req.raw as any).cf.colo : UNKNOWN_COLO;

  /*
   * 失败事件攒在这里，退出前一次性写（lib/health.ts）。
   *
   * 攒起来而不是每个分支各写一次：一个用满重试的请求会产生 3~4 条事件，逐条写
   * 就是逐条往 D1 打一个往返。成功路径一条都不产生，postConsume 那边已经记过了。
   */
  const events: RelayEvent[] = [];
  const flushEvents = (): Promise<void> | undefined => {
    if (simulation || !events.length || options.HealthEventsEnabled === false) return;
    const written = recordRelayEvents(c.env, events.splice(0).map((event) => ({
      ...event,
      requestId,
      traceProtocol: protocol,
      traceKind: event.traceKind ?? (event.final ? 'terminal' : 'skip'),
    })));
    c.executionCtx?.waitUntil?.(written);
    return written;
  };

  // 令牌级渠道 ACL（白/黑名单）。解析一次，重试循环的每一轮都带同一份；
  // 白名单无匹配 / 黑名单全覆盖 = 令牌无权用这些渠道 → 403 permission_error
  // （selectChannel 回 acl_denied 区分于「配置里没这个模型的渠道」的 503）。
  const channelAcl = parseTokenAcl(token.channel_acl);

  /*
   * 模型授权列表（tokens.models）。判定顺序：**存在性优先于权限**。
   *
   * 令牌受限、且请求的模型不在其允许列表里时，要先问「这个模型到底有没有渠道
   * 声明」：
   *   - 一个都没有 → 503 no_channel（真·路由缺口，去补渠道声明或改模型名）；
   *   - 有 → 403 permission_error（去改令牌允许列表）。
   * 反过来的话，一个根本不存在的模型会回 403「令牌无权访问」，把人引去查令牌
   * 配置，而真正该修的是模型名——排查方向从一开始就错了（2026-11-14）。
   *
   * 查询只在**将被拒绝**时发生：放行的请求不为这条判定付任何 D1 往返。
   */
  const allowedModels = csv(token.models);
  if (allowedModels.length) {
    // 别名联通块展开：令牌拥有块内任一名字 = 拥有全块——请求块内任意别名都放行。
    const members = componentOf(aliasIndex, requestedModel);
    if (!members.some((m) => allowedModels.includes(m))) {
      if (!(await anyChannelServes(c.env, members, mode === 'images' ? 'images' : 'non-images'))) {
        events.push({
          stage: 'no_channel',
          status: 503,
          modelName: requestedModel,
          userId: user.id,
          attempt: 0,
          final: true,
          errorCode: 'no_channel',
        });
        const written = flushEvents();
        if (!simulation) c.executionCtx?.waitUntil?.(
          Promise.resolve(written).then(() => alertRouteGap(c.env, { model: requestedModel })),
        );
        await release();
        return fail(`No channel available for model ${requestedModel}`, 'invalid_request_error', 503);
      }
      return fail(`Token is not allowed to access model ${requestedModel}`, 'permission_error', 403);
    }
  }

  while (quotaAttempts < maxAttempts) {
    const attempt = round++;
    const selection = await selectChannel(c.env, requestedModel, tried, colo, channelAcl, aliasIndex, mode === 'images' ? 'images' : 'non-images');

    /*
     * 令牌的渠道 ACL 把候选全拒了：这是**权限问题**，必须回 403 permission_error。
     *
     * 不能落到下面的 503 no_channel——那是在说「服务端没给这个模型配渠道」，会让
     * 调用方去查路由配置，而实际原因是这把 Key 的白/黑名单不允许。两类原因混在
     * 一个状态码里，排查方向从一开始就是错的。
     */
    if (selection?.kind === 'acl_denied') {
      const reason =
        selection.aclMode === 'whitelist'
          ? `Token channel whitelist matched no upstream serving model ${requestedModel}`
          : `Token channel blacklist excluded every upstream serving model ${requestedModel}`;
      events.push({
        stage: 'acl_denied',
        status: 403,
        modelName: requestedModel,
        userId: user.id,
        attempt,
        final: true,
        errorCode: 'acl_denied',
        errorText: reason,
      });
      flushEvents();
      await release();
      return fail(reason, 'permission_error', 403);
    }

    if (selection?.kind === 'all_probe_blocked') {
      // 重试时只剩受限渠道，沿用已发生的上游错误（尤其是 402/403），不覆盖为 503。
      if (lastError || tierRefusals.length || pricingSkips) break;
      flushEvents();
      await release();
      c.header('Retry-After', String(Math.max(1, selection.retryAt - Math.floor(Date.now() / 1000))));
      return fail(`All eligible channels for model ${requestedModel} are temporarily blocked by model probes. Retry at ${new Date(selection.retryAt * 1000).toISOString()}.`,
        'api_error', 503, 'all_channels_probe_blocked');
    }

    if (!selection) {
      /*
       * 走到这里有两种完全不同的情况，必须分开：
       *
       *   attempt === 0：配置里**真的没有**该模型的启用渠道 → 真·路由缺口，
       *     记 no_channel 事件 + 告警 + 503。
       *   attempt > 0：候选已经试完（前面的尝试都失败了）→ **不是缺口**，
       *     模型有渠道、渠道也启用着，只是这次全挂了。真实原因已经在
       *     upstream/network 事件里，这里再记一条 no_channel 只会把健康的
       *     模型（声明/启用 1/1）冤枉成"路由缺口"（2026-11-14 实况：
       *     elephant-1 因上游 502 重试耗尽，被记成缺口）。
       */
      if (attempt > 0) break;

      events.push({
        stage: 'no_channel',
        status: 503,
        modelName: requestedModel,
        userId: user.id,
        attempt,
        final: true,
        errorCode: 'no_channel',
      });

      const written = flushEvents();
      /*
       * 路由缺口告警（lib/route-alert.ts）。排在事件落库之后，「近 1 小时次数」才含本次；
       * 挂 waitUntil，不占这条 503 的响应时间。alertRouteGap 自己吞异常、自己冷却去重。
       */
      if (!simulation) c.executionCtx?.waitUntil?.(
        Promise.resolve(written).then(() => alertRouteGap(c.env, { model: requestedModel })),
      );
      await release();
      return fail(`No channel available for model ${requestedModel}`, 'invalid_request_error', 503);
    }

    /*
     * 候选全部处于**仍有效**的 403 软熔断：一个上游请求都不发，直接回 403。
     *
     * message 复用最早到期记录缓存的上次上游文案——客户端靠它识别「OpenRouter
     * TOS 拒绝」这类可读原因；没有缓存就用中性文案，不猜原因、也不谎称一定是
     * 地区限制。注意这不是 no_channel（503）：模型配置着呢，只是这一阵全被拒。
     */
    if (selection.kind === 'all_denied_403') {
      events.push({
        stage: 'deny403',
        status: 403,
        modelName: requestedModel,
        userId: user.id,
        attempt,
        final: true,
        errorCode: 'all_channels_denied_403',
        errorText: selection.earliest.message ?? '',
      });
      flushEvents();
      await release();
      if (simulation) return fail('当前机房的可用渠道均处于 402/403 熔断期', 'permission_error', 403, 'all_channels_denied_403');
      return fail(selection.earliest.message ?? DENY_403_FALLBACK_MESSAGE, 'permission_error', 403);
    }

    const channel = selection.channel;
    tried.push(channel.id);
    // 别名解析出的成员：该渠道在 abilities 里实际拥有的名字（出站就用它）。
    const servedModel = selection.matchedModel ?? requestedModel;
    const upstreamModel = mapModel(channel, servedModel);

    /*
     * 服务档位：这个模型在这条渠道上允许哪些档位，由渠道 config 声明（没配 = 都不支持）。
     * 调用方要的档位这条渠道不给 → 换下一条渠道（同 pricing 跳过，不占 RetryTimes）；
     * 所有渠道都不给才回 400——那是请求和渠道配置对不上，重试无济于事。
     * 决策必须在算费率**之前**：费率表达式里的 `service_tier` 用的是这里定下来的档位。
     */
    const tier = mode === 'images' ? { kind: 'omit' as const, tier: undefined } : decideServiceTier(
      parseServiceTierRules(parseConfig(channel)),
      [servedModel, upstreamModel, requestedModel],
      callerServiceTier,
      servedModel,
      channel.type,
      channel.name,
    );
    if (tier.kind === 'refused') {
      tierRefusals.push(tier);
      continue;
    }

    /*
     * 计费身份 + 费率，在发出任何上游请求、动任何一分钱之前解析。
     *
     * 渠道自己的价格覆盖（channels.price_config）在这一步进链——**路由到谁就按
     * 谁的价**（渠道 > 全局 > 内置表）。换渠道时身份/费率不同，预扣会退旧开新
     * （见下面 reservation 那段），所以渠道间价差不会串账。
     *
     * 跳过不占 RetryTimes 配额：tried 每轮都在长，selectChannel 不会重复给出，
     * 循环必然结束。`stage: 'pricing'` 的事件让「哪个模型没配价/哪条表达式坏了」
     * 直接落在健康页里，不用开 tail 蹲现场。
     */
    const identity = resolveChannelBilling(channel, requestedModel, upstreamModel, options);
    if (!identity) {
      events.push({
        stage: 'pricing',
        status: 503,
        modelName: requestedModel,
        upstreamModel,
        channelId: channel.id,
        channelType: channel.type,
        userId: user.id,
        attempt,
        final: false,
        errorCode: MODEL_PRICE_NOT_CONFIGURED,
      });
      pricingSkips++;
      continue;
    }
    let quote: Quote;
    if ('mode' in identity.spec) {
      const unitQuota = fixedUnitQuota(identity.spec);
      if (unitQuota === null) continue; // resolveChannelBilling already validates fixed tariffs.
      quote = { kind: identity.spec.mode, identity, unitQuota, serviceTier: tier.tier };
    } else {
      const ratesRes = resolveRates(
        identity.spec,
        { context: estimatePromptTokens(body, mode), n: typeof body.n === 'number' ? body.n : 1, service_tier: tier.tier ?? null },
        probes,
      );
      if (!ratesRes.ok) {
        events.push({
          stage: 'pricing',
          status: 503,
          modelName: requestedModel,
          upstreamModel,
          channelId: channel.id,
          channelType: channel.type,
          userId: user.id,
          attempt,
          final: false,
          errorCode: 'pricing_eval_failed',
          errorText: ratesRes.error,
        });
        pricingSkips++;
        continue;
      }
      quote = { kind: 'tokens', identity, rates: ratesRes.rates, trace: ratesRes.trace, serviceTier: tier.tier };
    }

    /*
     * 建立或换签预扣。身份相同就**沿用已钉住的费率**（哪怕时间函数走到了另一档，
     * 结算也必须和预扣同价）；身份变了才退旧开新。服务档位同理算「身份」的一部分：
     * 两条渠道模型和价格一样、默认档位不同时，沿用旧费率就把 flex 当标准价收了。
     */
    if (!reservation || !sameQuote(reservation, quote)) {
      await release();
      const amount = quote.kind === 'tokens'
        ? estimateCharge(quote.rates, body, mode, options)
        : quote.unitQuota * (quote.kind === 'image' ? body.n ?? 1 : 1);
      if (simulation) {
        // Stop before any reservation or network I/O. Use the same adaptor build
        // as a live call, but never return its URL, headers or body.
        if (amount > 0 && !token.unlimited_quota && token.remain_quota < amount) return fail('令牌额度不足', 'insufficient_quota', 403);
        if (amount > 0 && user.quota < amount) return fail('账户余额不足', 'insufficient_quota', 403);
        const prepared = prepareUpstream({ channel, body, requestedModel, servedModel, mode, path, protocol, decisionsDialect, serviceTier: tier.tier });
        if (prepared.kind === 'error') {
          quotaAttempts++;
          lastError = { status: 500, stage: 'build', channelName: channel.name, body: errorBody('渠道无法构造该协议请求') };
          continue;
        }
        return c.json({ channel_id: channel.id, channel_name: channel.name, channel_type: channel.type,
          model: requestedModel, matched_model: servedModel, upstream_model: upstreamModel, colo,
          service_tier: tier.tier ?? null, billing_model: identity.billingModel, price_source: identity.source,
          estimated_quota: amount, skipped_channels: tried.slice(0, -1) });
      }
      const reserveRef = `pre:${token.id}:${crypto.randomUUID()}`;
      const settleRef = `fin:${reserveRef.slice(4)}`;
      const pre = await preConsume(c.env, token, user, amount, reserveRef);
      if (!pre.ok) {
        flushEvents();
        return fail(pre.message ?? 'Insufficient quota', 'insufficient_quota', 403);
      }
      reservation = { ...quote, amount, reserveRef, settleRef };
    }

    const attemptStarted = Date.now();
    const result = await attemptUpstream(c, {
      channel, body, requestedModel, servedModel, mode, path, token, user, options, decisionsDialect, reservation, started, protocol, requestId, attempt,
      serviceTier: tier.tier,
    });
    if (result.kind === 'ok') {
      inflight.streaming = result.streaming === true;
      // 成功即清掉退避计数，否则偶发限流会让这个渠道一直踩着上次的档位往上爬
      c.executionCtx?.waitUntil?.(clearRateLimit(c.env, channel.id));
      // 403 软熔断同理：这个组合又能用了（探测成功或正常成功），立刻恢复
      c.executionCtx?.waitUntil?.(clearDenied403(c.env, channel.id, requestedModel, colo));
      flushEvents(); // 前几次尝试的失败照记：用户拿到了结果，但那些渠道确实坏着
      return result.response;
    }

    /*
     * 每次尝试各记一条，带 channel_id。渠道健康度就是从这里来的——
     * 只记最终失败的话，「3 个渠道试了 2 个才成功」这种半坏状态永远看不见。
     */
    events.push({
      // 'body'（响应体读不回来）在事件表里归到 network：都是「连接没把话说完」。
      stage: result.stage === 'body' ? 'network' : result.stage,
      status: result.status,
      modelName: requestedModel,
      upstreamModel: mapModel(channel, servedModel),
      channelId: channel.id,
      channelType: channel.type,
      userId: user.id,
      attempt,
      final: false,
      traceKind: 'attempt',
      elapsedMs: Date.now() - attemptStarted,
      errorText: result.errorText,
    });

    lastError = { status: result.status, stage: result.stage, channelName: channel.name, body: result.body };
    if (shouldAutoDisable(result.status)) {
      // 401 与其它有限重试的错误一样占配额：key 失效重试几个渠道就该到头了。
      quotaAttempts++;
      await autoDisableChannel(c.env, channel, result.status);
    } else if (result.status === 402 || result.status === 403) {
      /*
       * 402（渠道余额不足）/ 403 软熔断（lib/deny403.ts）：记下
       * channel+model+colo 这个组合被拒，30 分钟内同组合的选路直接绕开；
       * 本次请求继续走循环里的下一个渠道。
       *
       * **不占 RetryTimes 配额**：拒掉的渠道再多，只要还有未尝试且未熔断的候选
       * 就继续试——配额耗尽时的「漏掉第 4 个可用渠道」正是这里要避免的。
       *
       * 必须 await：紧接着的下一个请求要立刻看到这条记录，异步写会跟它赛跑，
       * 让熔断在最需要它的头几秒里形同虚设。KV 写失败在 markDenied403 内部
       * 已经 fail-open，await 不会把网关打挂。402/403 也不下线 abilities——渠道
       * 对别的模型/机房可能完全正常（402 常见于聚合器单渠道欠费：换一家就好）。
       */
      await markDenied403(c.env, channel.id, requestedModel, colo, extractDeniedMessage(result.body));
    } else if (result.status === 429) {
      /*
       * 限流不是渠道坏了，只是这一阵不能用，所以按住一段时间而不是永久禁用。
       * 必须 await：本次请求的后续重试要立刻看到这条冷却，否则同一个循环里
       * selectChannel 还会把它算作可用。
       */
      const seconds = await markRateLimited(c.env, channel.id, options.ChannelCooldownBaseSec, options.ChannelCooldownMaxSec);
      if (seconds) console.log(`[cooldown] 渠道 ${channel.id}「${channel.name}」返回 429，冷却 ${seconds}s`);
      quotaAttempts++; // 429 占配额：冷却重试是有限次退避，不是无限换渠道
    }
    /*
     * 特判：config 声明了 retry_on_400 的渠道，它的 400 按 5xx 处理——换下一个渠道、占重试配额。
     *
     * 为什么需要（2026-12-13 实测）：Google 官方接口对不受支持的地区回的是
     * 400 FAILED_PRECONDITION「User location is not supported for the API use」——
     * 是渠道所在位置的问题，不是请求的问题，同一条请求交给别的渠道就能处理，
     * 而下面的默认规则会把它当成调用方的错、立刻终止。
     *
     * 只对 400、只对声明了这个开关的渠道生效；没声明的渠道和其它 4xx（404 等）照旧立刻停止。
     */
    else if (result.status === 400 && parseConfig(channel).retry_on_400 === true) quotaAttempts++;
    /*
     * 其余 4xx（400/404…）是调用方的错，换渠道无济于事，立刻停止（无需占配额，
     * 循环马上就要退出了）。
     */
    /*
     * 其它 4xx（400/404…，以及 402/403——它们上面已经处理完软熔断/换渠道）
     * 是调用方或渠道侧的确定性错误，换渠道无济于事，立刻停止（无需占配额，
     * 循环马上就要退出了）。
     */
    else if (result.status < 500 && result.status !== 408 && result.status !== 402 && result.status !== 403) break;
    // 5xx/408：上游侧/超时问题，占配额的有限重试。
    else quotaAttempts++;
  }

  // 走到这里 = 所有渠道都试过了还是失败，这条就是用户看到的那次。
  if (lastError) {
    events.push({
      stage: 'upstream',
      status: lastError.status,
      modelName: requestedModel,
      userId: user.id,
      attempt: tried.length,
      final: true,
      elapsedMs: Date.now() - started,
      errorCode: 'all_channels_failed',
      errorText: typeof (lastError.body as any)?.error?.message === 'string' ? (lastError.body as any).error.message : '',
    });
  }
  flushEvents();

  await release();

  // 一个上游请求都没发出去（全部渠道都不给调用方要的服务档位）：逐条说明哪个档位在哪条渠道上
  // 不行；错误码取首选渠道的那条。这是调用方的请求与渠道配置对不上，不是渠道故障。
  if (!lastError && tierRefusals.length) {
    return fail([...new Set(tierRefusals.map((t) => t.message))].join('; '), 'invalid_request_error', 400, tierRefusals[0].code);
  }
  // 一个上游请求都没发出去（全部渠道被定价关卡跳过）：如实告诉用户是价格没配，
  // 而不是「渠道全部失败」——前者去价格页补一行就能修，后者只会让人去查渠道。
  if (!lastError && pricingSkips > 0) {
    if (mode === 'images') return fail(`No channel has an image price configured for ${requestedModel}`, 'invalid_request_error', 503, MODEL_PRICE_NOT_CONFIGURED);
    if (protocol === 'anthropic') return c.json(anthropicError(`Model ${requestedModel} has no price configured (model_price_not_configured)`, 'api_error'), 503);
    if (protocol === 'gemini') return c.json({ error: { code: 503, message: `Model ${requestedModel} has no price configured (model_price_not_configured)`, status: 'UNAVAILABLE' } }, 503);
    return c.json(errorBody(`Model ${requestedModel} has no price configured (strict billing)`, 'invalid_request_error', MODEL_PRICE_NOT_CONFIGURED), 503);
  }
  if (protocol === 'anthropic') {
    return c.json(anthropicError(lastError ? upstreamFailureMessage(lastError) : 'All upstream channels failed', 'api_error'), (lastError?.status ?? 502) as any);
  }
  /*
   * 客户端错误体 = **我们自己的壳子**：不裸透传上游原文，也不把它改写成只剩一句
   * 「上游失败」——两头都丢信息，排查时都要猜。
   *
   * 2026-11-16 真实教训：HPD 回源抖了两分钟、上游只回一句 `error code: 521\n`，
   * 网关原样转给客户端，客户端只能看到 521 和这句话：是网关坏了还是上游坏了没人
   * 能判断，只能来问人。所以这里固定包一层：
   *   - `message`：先给判定（谁的错 + 哪条渠道 + 状态码），**再附上上游原话**；
   *   - `upstream`：同一份原话的结构化副本，方便程序读。
   *
   * 同时保住原审计结论：上游响应体除 error.message 外一律丢弃（防密钥/请求体回显）。
   */
  const safe = lastError ? clientSafeErrorBody(lastError) : errorBody('All upstream channels failed', 'upstream_error');
  return c.json(safe, (lastError?.status ?? 502) as any);
}

/**
 * 把一次上游失败包成客户端可读的**我们的**文案。
 *
 * 壳子和证据都要在一句话里：先回答「这是谁的错」，再原样附上上游说的话。
 * 上游原话不删（删了就没法判断是模型名错了、参数错了还是对方真挂了），
 * 只做两件安全处理：去掉换行（避免把日志/HTML 拉成多行）和截断长度。
 */
export function upstreamFailureMessage(failure: { stage: AttemptStage; status: number; channelName: string; body: unknown }): string {
  const raw = normalizeUpstreamText((failure.body as any)?.error?.message);
  const said = raw ? `. Upstream said: ${raw}` : '';
  const ch = failure.channelName ? `channel "${failure.channelName}"` : 'upstream channel';
  if (failure.stage === 'build') return `Channel misconfiguration on ${ch} (gateway-side config error): ${raw || 'invalid channel config'}`;
  if (failure.stage === 'network') return `Upstream unreachable (network failure, not a gateway fault) on ${ch}: ${raw || 'fetch failed'}`;
  if (failure.stage === 'body') return `Upstream response unreadable (not a gateway fault): ${ch} returned a body that could not be read: ${raw || 'empty or truncated body'}`;
  if (failure.stage === 'stream') return `Upstream failure, not a gateway fault: ${ch} reported a failure inside an HTTP 200 response before producing any output${said}`;
  if (failure.status >= 500 || failure.status === 408 || failure.status === 429) {
    return `Upstream failure, not a gateway fault: ${ch} returned HTTP ${failure.status}${said}`;
  }
  // 4xx：上游明确拒了这次请求。可能是参数，也可能是我们的翻译——不能替上游认成「网关故障」。
  return `Upstream rejected the request: ${ch} returned HTTP ${failure.status}${said}`;
}

/**
 * 上游原话的单行化：压缩空白（上游偶尔回 HTML/多行堆栈，压成一行才不会把错误
 * 撑成十几行），并截断到 1000 字符——保留信息，但不让错误体变成日志转储。
 */
function normalizeUpstreamText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, 1000);
}

/**
 * 上游错误体 → 客户端安全的错误壳子。
 *
 * `message` = 判定文案（见 upstreamFailureMessage，已含上游原话）；`upstream` 是
 * 同一份原话的结构化副本；上游响应体的其余字段一律丢弃。
 */
function clientSafeErrorBody(failure: { stage: AttemptStage; status: number; channelName: string; body: unknown }) {
  const err = (failure.body as any)?.error;
  const raw = normalizeUpstreamText(err?.message);
  const type = typeof err?.type === 'string' && err.type ? err.type : 'upstream_error';
  const code = typeof err?.code === 'string' ? err.code : typeof err?.code === 'number' ? String(err.code) : null;
  return {
    error: {
      message: upstreamFailureMessage(failure),
      type,
      code,
      upstream: { status: failure.status, message: raw || `HTTP ${failure.status}` },
    },
  };
}

interface AttemptArgs {
  channel: ChannelRow;
  body: ChatRequest;
  requestedModel: string;
  /** 别名解析后该渠道实际拥有的成员名（无别名 = 请求名）。出站 body 与计费都用它。 */
  servedModel: string;
  mode: RelayMode;
  path: string;
  token: TokenRow;
  user: UserRow;
  options: Options;
  /** 入站决策方言（state=systemone / input=openai）；null = 不翻译透传。 */
  decisionsDialect?: 'systemone' | 'openai' | null;
  /** 已钉住的预扣：金额、计费身份、费率与一对 pre/fin ref，见 handleRelay 那段注释。 */
  reservation: Reserved;
  started: number;
  protocol: Protocol;
  /** 活跃请求登记行的 request_id（inflight_requests），进入上游/流式阶段时更新它。 */
  requestId: string;
  /** 选路轮次（不是上游 HTTP 请求次数）。 */
  attempt: number;
  /** 这次尝试用的服务档位（中继里的名字）；空 = 不带档位。见 relay/service-tier.ts。 */
  serviceTier?: string;
}

/*
 * 失败变体多带两个字段，专门给 relay_events 用。
 *
 * 不这么做的话，调用方只能拿着 status 和一个 unknown body 反过来猜「这次是渠道
 * 配置错了、网络断了，还是上游真的返回了错误」——三种情况的处理完全不同，猜是猜
 * 不出来的，而这里本来就知道。
 */
type AttemptResult =
  | { kind: 'ok'; response: Response; streaming?: true }
  | { kind: 'error'; status: number; body: unknown; stage: AttemptStage; errorText: string };

/**
 * 一次尝试失败在哪一步：渠道/网关配置、连不上、响应体读不回来、上游有响应但报了错，
 * 还是上游回 200 却在响应里报失败（stream：流内失败，或 200 的 body 里带 error）。
 */
export type AttemptStage = 'build' | 'network' | 'body' | 'upstream' | 'stream';

function prepareUpstream(args: Pick<AttemptArgs, 'channel' | 'body' | 'requestedModel' | 'servedModel' | 'mode' | 'path' | 'protocol' | 'decisionsDialect' | 'serviceTier'>) {
  const { channel, body, requestedModel, servedModel, mode, path, protocol } = args;
  const upstreamModel = mapModel(channel, servedModel);
  const config = parseConfig(channel);
  const ctx: AdaptorContext = { channel, upstreamModel, requestedModel, mode, path, config, inboundDialect: protocol };
  /*
   * 把这次要用的档位写进请求——换成这条渠道方言里的写法之后，中枢 body 和（直通用的）
   * 客户端原始 body 都写：直通读原始 body，翻译读中枢 body（openai / azure 整段展开中枢，
   * 其余 adaptor 取 ctx.serviceTier 自己放）。每次尝试都重新赋值：同一次请求换渠道后
   * 档位可能不同，上一次写进去的不能带过去；换算结果为「不传」时要把调用方自带的删掉。
   */
  const nativeTier = args.serviceTier ? toUpstreamServiceTier(channel.type, args.serviceTier) : undefined;
  for (const target of [body, (body as any)[INBOUND_RAW]?.body]) {
    if (!target || typeof target !== 'object') continue;
    if (nativeTier) target.service_tier = nativeTier;
    else delete target.service_tier;
  }
  ctx.serviceTier = nativeTier;
  // The dedicated Images adaptor owns the image-only wire format.
  const adaptor = getAdaptor(channel.type);

  /*
   * 决策能力在**发出任何请求之前**核一遍，而且是按渠道核，不是按 adaptor 类型。
   *
   * 500 这个状态码是有意的：handleRelay 只在 <500 时停止重试，所以一个配错的渠道
   * 会被跳过、循环继续去试下一个候选（真正的 OpenRouter 渠道通常优先级更低，排在
   * 后面）。若这里回 4xx，一次配置错误就会把整条模型路径打死。
   */
  if (mode === 'decisions') {
    const support = !adaptor.supportsDecisions
      ? { ok: false as const, reason: `channel type ${channel.type} is not OpenAI-shaped` }
      : decisionsSupport(channel, config);
    if (!support.ok) {
      // 渠道名不进 message：客户端壳子（upstreamFailureMessage）已经统一写渠道名。
      const message = `does not support the decisions API: ${support.reason}`;
      return { kind: 'error' as const, status: 500, body: errorBody(message), stage: 'build' as const, errorText: `Channel ${channel.name} ${message}` };
    }
    // 路径由渠道决定（decisions→/v1/decisions、systemone→/v1/systemone，config.decisions_path 可覆盖）。
    ctx.path = support.path;
    // 方言：入站识别不了（null）就按上游方言处理 = 不翻译透传。
    ctx.decisionsTo = decisionsDialectOf(channel);
    ctx.decisionsFrom = args.decisionsDialect ?? ctx.decisionsTo;
  } else if (channel.type === 'decisions' || channel.type === 'systemone') {
    /*
     * Decision API 渠道只承接决策请求。正常情况下到不了这里——它的模型在分诊层
     * 就已按决策模型拦下 chat；这条守卫是给「模型同时挂在 chat 渠道」的边角：
     * 500 = 跳过此渠道继续换下一个，而不是把整条路径打死。
     */
    const message = `is decisions-only (${channel.type}); it serves only POST /v1/decisions or POST /v1/systemone`;
    return { kind: 'error' as const, status: 500, body: errorBody(message), stage: 'build' as const, errorText: `Channel ${channel.name} ${message}` };
  }

  let built;
  try {
    /*
     * 同方言直通优先：入站方言与渠道方言一致时，直接把客户端原始请求体发出去，
     * 只做 model 映射 / stream 归一 / 渠道 system 提示词注入。跨方言才走中枢翻译。
     * 判别放在 adaptor 里（passthrough 返回 null 即不适用），这里不做协议特判。
     */
    const rawInbound = (body as any)[INBOUND_RAW] as InboundRawBody | undefined;
    built = (mode === 'chat' && rawInbound ? adaptor.passthrough?.(rawInbound, body, ctx) : null) ?? adaptor.buildRequest(body, ctx);
  } catch (e: any) {
    const message = `invalid channel config: ${e?.message ?? e}`;
    return { kind: 'error' as const, status: 500, body: errorBody(message), stage: 'build' as const, errorText: `Channel ${channel.name} ${message}` };
  }

  return { kind: 'ready' as const, upstreamModel, ctx, adaptor, built };
}

async function attemptUpstream(c: any, args: AttemptArgs): Promise<AttemptResult> {
  const { channel, body, requestedModel, servedModel, mode, path, token, user, options, reservation, started, protocol, requestId, attempt } = args;
  const trace = { requestId, protocol, attempt, outcome: 'gateway_finished' } as const;

  // 活跃面板：这一笔正在打哪个渠道。fire-and-forget，失败只留日志。
  c.executionCtx?.waitUntil?.(
    updateInflight(c.env, requestId, { phase: 'upstream', channelId: channel.id, channelName: channel.name }),
  );

  const prepared = prepareUpstream(args);
  if (prepared.kind === 'error') return prepared;
  const { upstreamModel, ctx, adaptor, built } = prepared;

  let upstream: Response;
  let ctrl: AbortController;
  // 仅在首次明确拒绝历史推理密文后原渠道补发一次，复用同一笔预扣。
  let outboundBody = built.body;
  for (let retried = false; ; retried = true) {
    // 响应头阶段单独限速（默认 60s，UpstreamHeadersTimeoutSec）：排队型上游死不给头时
    // 快速失败换渠道。收到头立刻解除——**流式 body 不设总时长上限**（2026-11-13 废除
    // 120s 一刀切：45 万 token 的正常长流会被拦腰截断），存活判据是 sse.ts 的空闲超时。
    const headersMs = Math.max(1, Number(options.UpstreamHeadersTimeoutSec ?? 60)) * 1000;
    ctrl = new AbortController();
    const headersTimer = setTimeout(() => ctrl.abort(new Error(`Upstream headers timeout (no response within ${headersMs / 1000}s)`)), headersMs);
    try {
      const send = () =>
        fetch(built.url, {
          method: 'POST',
          headers: built.headers,
          body: outboundBody,
          signal: ctrl.signal,
          ...(path === IMAGE_EDITS_PATH ? { redirect: 'manual' as const } : {}),
        });
      /* 临时抓包（见 lib/capture.ts）：登记过就旁路记录这次上游尝试，语义不变。 */
      const cap = captureOf(c.req.raw);
      if (cap) {
        cap.meta = { requestId, protocol, mode, requestedModel, servedModel, tokenId: token.id, tokenName: token.name, stream: Boolean(body.stream) };
        upstream = await captureUpstream(
          cap,
          { channel, url: built.url, method: 'POST', headers: built.headers, body: outboundBody },
          send,
        );
      } else upstream = await send();
    } catch (e: any) {
      const message = `fetch failed: ${e?.message ?? e}`;
      return { kind: 'error', status: 502, body: errorBody(message, 'upstream_error'), stage: 'network', errorText: `Channel ${channel.name} ${message}` };
    } finally {
      clearTimeout(headersTimer); // 头到了就解除信号——此后绝不再 abort，长流不受任何总时长限制
    }

    if (upstream.ok) break;
    /*
     * 错误响应体读取/解析也可能失败（空响应、连接中断）——同样的兜底，
     * 保证错误路径总能拿到一个可回给客户端的形状。
     */
    let text = '';
    try {
      text = await upstream.text();
    } catch {
      text = '';
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = errorBody(text.slice(0, 2000) || `Upstream returned ${upstream.status}`, 'upstream_error');
    }
    if (!retried && upstream.status === 400 && protocol === 'responses' && channel.type === 'openai-responses' && typeof outboundBody === 'string') {
      const clean = withoutRejectedReasoning(outboundBody, parsed);
      if (clean) {
        outboundBody = clean;
        continue;
      }
    }
    return { kind: 'error', status: upstream.status, body: parsed, stage: 'upstream', errorText: text };
  }

  if (mode === 'images' || !body.stream || !upstream.body) {
    /*
     * 成功状态下的响应体读取/解析同样可能失败（空体、截断、非 JSON）。
     * 这类失败按 502 计入既有重试/退款路径——上游可能已经为这次生成扣了费，
     * 但响应丢了就等于没交付，换下一个渠道重试是正确语义。
     * 非流式没有"空闲"概念，整体读给一个兜底上限（默认 600s，可配 0 关闭——
     * 关闭后头阶段之外的挂死无人管，不建议）。
     */
    let json: any;
    const bodyMs = Math.max(0, Number(options.UpstreamBodyTimeoutSec ?? 600)) * 1000;
    // any：workerd 的 setTimeout 返回数字，Node（测试环境）返回 Timeout 对象——
    // 用 typeof==='number' 判会漏清定时器，进程要多等满超时才退出。
    let bodyTimer: any;
    try {
      json = await Promise.race([
        upstream.json<any>(),
        bodyMs
          ? new Promise<never>((_, rej) => {
              bodyTimer = setTimeout(() => {
                ctrl.abort(new Error('Upstream body timeout'));
                rej(new Error(`Upstream body read timeout (${bodyMs / 1000}s)`));
              }, bodyMs);
            })
          : new Promise<never>(() => {}),
      ]);
    } catch (e: any) {
      const message = `body read/parse failed: ${e?.message ?? e}`;
      return { kind: 'error', status: 502, body: errorBody(message, 'upstream_error'), stage: 'body', errorText: `Channel ${channel.name} ${message}` };
    } finally {
      if (bodyTimer !== undefined) clearTimeout(bodyTimer);
    }
    /*
     * 上游 HTTP 200 却在响应体里报失败（有的后端把错误塞进 200 的 body）：这是上游失败，
     * 不能把一个空壳当成成功交给客户端——按流内失败同一口径处理。
     */
    const inband = json?.error && typeof json.error === 'object' ? json.error : json?.status === 'failed' ? { message: 'Upstream returned status=failed without error details' } : null;
    if (inband) {
      return { kind: 'error', status: inbandFailureStatus(inband), body: inbandErrorBody(inband), stage: 'stream', errorText: String(inband.message ?? '') };
    }
    if (mode === 'images' && reservation.kind !== 'tokens') {
      const count = deliveredImageCount(json, body.n ?? 1);
      if (count === null) {
        const message = 'Upstream did not return a valid Images API response';
        return { kind: 'error', status: 502, body: errorBody(message, 'upstream_error'), stage: 'body', errorText: message };
      }
      c.executionCtx.waitUntil(postConsume(c.env, {
        token, user, channelId: channel.id, modelName: requestedModel, upstreamModel,
        usage: normalizeUsage(json.usage), preConsumed: reservation.amount, options, elapsedMs: Date.now() - started,
        settleRef: reservation.settleRef,
        trace,
        fixedBilling: fixedBilling(reservation, count),
      }));
      const headers = new Headers({ 'X-OneAPI-Channel': String(channel.id) });
      const upstreamRequestId = upstream.headers.get('x-request-id');
      if (upstreamRequestId) headers.set('x-request-id', upstreamRequestId);
      return { kind: 'ok', response: Response.json(json, { headers }) };
    }
    const { body: converted, usage, serviceTier: reportedTier } = adaptor.convertResponse(json, ctx);
    // 上游报告的实际服务档位（响应体，或 Gemini 的响应头）；没报告就不带，结算退回发出去的档位。
    const servedTier = reportedTier ?? headerServiceTier(upstream, ctx);
    /*
     * 上游没报 usage 时的兜底。Decisions 走自己的估算：它的提示词在 state/
     * questions 里，chat 那版会把它看成空串，于是 Jev 每次都按 0 token 免费结算。
     */
    const finalUsage =
      usage.prompt_tokens || usage.completion_tokens
        ? usage
        : mode === 'decisions'
          ? estimateDecisionsUsage(body)
          : estimateUsage(body, newStreamState());
    c.executionCtx.waitUntil(
      postConsume(c.env, {
        token, user, channelId: channel.id, modelName: requestedModel, upstreamModel: ctx.upstreamModel,
        usage: finalUsage, preConsumed: reservation.amount, options, elapsedMs: Date.now() - started,
        settleRef: reservation.settleRef,
        trace,
        ...tierBilling(ctx, reservation.serviceTier, servedTier),
        ...billingFor(reservation, started, typeof body.n === 'number' ? body.n : 1),
      }),
    );
    const payload =
      protocol === 'anthropic' ? chatResponseToAnthropic(converted, requestedModel)
      : protocol === 'responses' ? chatResponseToResponses(converted, requestedModel)
      : protocol === 'gemini' ? chatResponseToGemini(converted, requestedModel)
      : converted;
    return {
      kind: 'ok',
      response: new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-OneAPI-Channel': String(channel.id) },
      }),
    };
  }

  /*
   * 流式：先把 200 的流预读到「开始产出」或「流内报失败」为止（见 primeStream）。
   * 还没产出就失败的，当成一次上游失败交回重试循环——客户端拿到的是 HTTP 错误而不是
   * 一个中途夭折的 200 流，换渠道/退款/记失败都走既有的路。
   */
  const idleMs = Math.max(1, Number(options.UpstreamBodyIdleTimeoutSec ?? 300)) * 1000;
  const priming = await primeStream(upstream, adaptor, ctx, newStreamState(), idleMs, channel.name);
  if (priming.kind === 'failed') {
    return { kind: 'error', status: priming.status, body: priming.body, stage: 'stream', errorText: priming.errorText };
  }
  return { kind: 'ok', streaming: true, response: streamResponse(c, upstream, adaptor, ctx, { ...args, reservation }, priming) };
}

/**
 * 这个 chat chunk 是否携带「生成已终结」的证据。
 *
 * 两种形态（都按 OpenAI 兼容流的口径）：
 *   - `choices[0].finish_reason` 非空（stop / length / tool_calls …）；
 *   - include_usage 的末尾 usage-only chunk：带 usage 且 choices 为空。
 *
 * HPD 的 sol/terra 在 [DONE] 与连接关闭上都不靠谱，但这两类证据稳定出现，
 * 所以用它来判定"内容已完整、可以收尾"，而不是死等 `data: [DONE]`。
 */
function isTerminalChatChunk(chunk: any): boolean {
  if (!chunk || typeof chunk !== 'object') return false;
  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  if (choice && choice.finish_reason) return true;
  return !!chunk.usage && Array.isArray(chunk.choices) && chunk.choices.length === 0;
}

/**
 * 上游没给状态码的失败（200 的流里报错 / 200 的响应体里带 error）该回什么 HTTP 状态。
 *
 * 按上游的错误类型、错误码和原话估「非流式时它会回的状态」。5xx 和 429 客户端与重试循环
 * 都会重试，4xx 不会——所以只把**明确属于调用方**的错误归成 400，其余一律当上游故障（可重试）。
 */
export function inbandFailureStatus(err: any): number {
  const s = `${err?.type ?? ''} ${err?.code ?? ''} ${err?.message ?? ''}`.toLowerCase();
  if (/invalid|bad_request|context_length|not_found|unsupported|param|permission/.test(s)) return 400;
  if (/rate.?limit|usage_limit|quota|slow_down|too_many/.test(s)) return 429;
  return 503;
}

/** 上面那种失败回给重试循环的错误体：与 clientSafeErrorBody 读的形状一致（error.message/type/code）。 */
function inbandErrorBody(err: any) {
  return {
    error: {
      message: String(err?.message ?? 'Upstream reported a failure'),
      type: typeof err?.type === 'string' && err.type ? err.type : 'upstream_error',
      code: err?.code ?? null,
    },
  };
}

/** 中枢 chunk 里有没有「看得见的内容」增量（正文 / 推理文本 / 工具调用）。 */
function hasStreamContent(chunk: any): boolean {
  const d = chunk?.choices?.[0]?.delta;
  return !!(
    d && (
      (typeof d.content === 'string' && d.content) ||
      (typeof d.reasoning_content === 'string' && d.reasoning_content) ||
      (Array.isArray(d.tool_calls) && d.tool_calls.length)
    )
  );
}

type StreamOut = { chunks: any[]; usage?: Usage; done?: boolean; serviceTier?: string };

/**
 * 预读的结果：要么是可以直接回放给流式管线的产物，要么是一次可以当成「上游失败」处理的
 * 流内失败（还没产出任何东西就报错）。
 */
type Priming =
  | { kind: 'stream'; state: StreamState; idleMs: number; outs: StreamOut[]; iter: AsyncIterator<SSEEvent>; failure?: unknown }
  | { kind: 'failed'; status: number; body: unknown; errorText: string };

/**
 * 上游回了 200 之后，先把它的流读到「开始产出」或「流内报失败」为止，再决定交给客户端什么。
 *
 * 为什么要有它（2026-12-01 线上事故）：Codex 后端过载时 HTTP 照样回 200，错误塞在流里的
 * response.failed（code=server_is_overloaded）。流一旦以 200 交给客户端，状态码就再也改不了，
 * 于是这种失败只能流内转述——客户端看到的是上游原文（分不清是谁的错），也不会重试；网关
 * 自己的失败记录里一条都没有，还照常扣输入 token 的费（luna 3 个请求 2 个这样失败，
 * relay_events 0 行；sol 10 分钟内 4 次、扣了 2.4 万额度的输入费）。
 *
 * 现在的口径：
 *   - 还没开始产出就失败 → 当成上游失败（HTTP 503/429…），走既有的重试/换渠道/退款/记失败那条路；
 *   - 已经开始产出（outputStarted / 出现内容增量）→ 立刻停止预读，照常流式转发，之后失败只能流内转述；
 *   - 预读期间上游就断了/空闲超时 → 原样交给流式管线，按它原有的口径处理（stream_interrupted）。
 *
 * 预读不改变健康请求的首字节时间：以前客户端也是等第一个内容增量才收到东西。
 */
async function primeStream(
  upstream: Response,
  adaptor: ReturnType<typeof getAdaptor>,
  ctx: AdaptorContext,
  state: StreamState,
  idleMs: number,
  channelName: string,
): Promise<Priming> {
  const iter = readSSE(upstream.body!, { idleMs })[Symbol.asyncIterator]();
  const outs: StreamOut[] = [];
  try {
    for (;;) {
      const step = await iter.next();
      if (step.done) return { kind: 'stream', state, idleMs, outs, iter };
      const out = adaptor.convertStreamEvent(step.value, ctx, state);
      outs.push(out);
      const failed = out.chunks.find((ch: any) => ch?.error && typeof ch.error === 'object');
      if (failed) {
        // 上游的流不用再读了：显式归还，让 readSSE 的 finally 取消它。
        try { await (iter as any).return?.(); } catch { /* 已关闭 */ }
        const status = inbandFailureStatus(failed.error);
        return {
          kind: 'failed',
          status,
          body: inbandErrorBody(failed.error),
          errorText: `Channel ${channelName} reported a failure inside an HTTP 200 response before any output (treated as HTTP ${status}): ${String(failed.error.message ?? '')}`,
        };
      }
      if (out.done || out.outputStarted || out.chunks.some(isTerminalChatChunk) || out.chunks.some(hasStreamContent)) {
        return { kind: 'stream', state, idleMs, outs, iter };
      }
    }
  } catch (e) {
    return { kind: 'stream', state, idleMs, outs, iter, failure: e };
  }
}

/**
 * Pipes the upstream SSE through the adaptor's converter without buffering,
 * accumulating usage so billing can be settled once the stream ends.
 *
 * `primed`：primeStream 预读阶段的产物，先按顺序回放，再接着读上游。
 */
function streamResponse(c: any, upstream: Response, adaptor: ReturnType<typeof getAdaptor>, ctx: AdaptorContext, args: AttemptArgs, primed: Extract<Priming, { kind: 'stream' }>): Response {
  const { channel, body, requestedModel, token, user, options, reservation, started, protocol, requestId, attempt } = args;

  // 活跃面板：流已建立，正在逐事件转发上游 SSE。
  c.executionCtx?.waitUntil?.(updateInflight(c.env, requestId, { phase: 'stream' }));
  const encoder = new TextEncoder();
  // 预读和流式转发必须共用同一个 state：转换器的累加器（文本、工具序号…）只能前进一次。
  const state = primed.state;
  /** 预读阶段已经转换过的产物，按顺序回放。 */
  const replay = [...primed.outs];
  /** 预读阶段上游就断了/空闲超时：回放完之后在管线原来的 try 里抛出，走原有的处理。 */
  const pendingFailure = primed.failure;
  // Anthropic's stream is explicitly bracketed, so it needs its own state
  // across chunks; the OpenAI path just forwards what the adaptor produced.
  // 入站 Responses 同理：chat chunk 要翻成 response.* SSE 事件序列。
  const anthropic = protocol === 'anthropic' ? newAnthropicEncoder() : null;
  const responsesEnc = protocol === 'responses' ? newResponsesEncoder() : null;
  const geminiEnc = protocol === 'gemini' ? newGeminiEncoder() : null;
  let usage: Usage | undefined;
  let settled = false;
  /** 上游报告的实际服务档位：Gemini 一上来就在响应头里给，其余方言在流里某个事件上给。 */
  let servedTier: string | undefined = headerServiceTier(upstream, ctx);

  const settle = (completed: boolean, outcome: 'gateway_finished' | 'stream_failed' | 'client_cancelled') => {
    if (settled) return;
    settled = true;
    // 活跃登记行随流的终结一并删除（正常结束 / 上游中断 / 客户端取消都走这里）。
    // 强拆调用时这里不会执行 → 行悬挂，由 /api/inflight 的分层回收兜底。
    c.executionCtx?.waitUntil?.(deleteInflight(c.env, requestId));
    if (reservation.kind === 'request' && !completed) {
      c.executionCtx.waitUntil(refund(c.env, token, user, reservation.amount, reservation.settleRef));
      return;
    }
    const finalUsage = usage ?? estimateUsage(body, state);
    c.executionCtx.waitUntil(
      postConsume(c.env, {
        token, user, channelId: channel.id, modelName: requestedModel, upstreamModel: ctx.upstreamModel,
        usage: finalUsage, preConsumed: reservation.amount, options, elapsedMs: Date.now() - started,
        settleRef: reservation.settleRef,
        trace: { requestId, protocol, attempt, outcome },
        ...tierBilling(ctx, reservation.serviceTier, servedTier),
        ...billingFor(reservation, started, typeof body.n === 'number' ? body.n : 1),
      }),
    );
  };

  let terminalSeen = false;
  let inbandFailure: { chunk: any } | null = null;
  let completed = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // 流式空闲超时（默认 300s 无字节才判死，UpstreamBodyIdleTimeoutSec 可调）：
      // 没有总时长上限——健康长流跑多久都行，网关绝不主动切。预读阶段用的是同一个值。
      const idleMs = primed.idleMs;
      /*
       * 终止证据之后的收尾窗口（HPD sol/terra 的固定毛病，2026-11-14 生产实测）：
       * 它们发完内容后**不保证**补 `data: [DONE]`、也不保证干净关闭连接——有时直接
       * 断连接（我们曾把它记成 stream_interrupted: Network connection lost），有时
       * 干脆把连接吊着（客户端永远等不到结束标记）。
       *
       * 判据用「终止证据」而不是靠 [DONE]：finish_reason 非空，或 include_usage 的
       * 末尾 usage-only chunk（choices 为空）。证据一到，内容与计费都已完整——
       * 之后无论上游断开还是继续沉默，都按**正常结束**处理：补发我们自己的终结
       * 事件（[DONE] / response.completed / message_stop），并给上游 3 秒收尾窗口。
       */
      const GRACE_MS = 3000;
      let graceTimer: any;
      let fireGrace: (() => void) | null = null;
      const graceP = new Promise<'grace'>((resolve) => { fireGrace = () => resolve('grace'); });
      const armGrace = (): void => {
        if (terminalSeen) return;
        terminalSeen = true;
        graceTimer = setTimeout(() => fireGrace?.(), GRACE_MS);
      };
      const finalizeTail = (): void => {
        /*
         * 客户端要求 usage（stream_options.include_usage）但上游方言不产 usage-only
         * chunk 时，由网关补一个（choices: []、带 usage）。
         *
         * 这是 chat 入站 + anthropic 渠道的固定缺口：Anthropic 把 usage 放在
         * message_delta 里，我们的翻译只把它交给计费，客户端一个字节都收不到
         * （2026-11-23 实测）。OpenAI 上游自己会发，所以只在没发过时补。
         * 缓存字段显式给 0，与官方 usage 形状一致。
         */
        if (!anthropic && !responsesEnc && !geminiEnc && wantsUsage && usage && !sawUsageChunk) {
          const cw5 = usage.cache_write_5m_tokens ?? 0;
          const cw1 = usage.cache_write_1h_tokens ?? 0;
          const usageChunk = {
            id: lastChunk?.id ?? `chatcmpl-${requestId}`,
            object: 'chat.completion.chunk',
            created: Number(lastChunk?.created ?? Math.floor(Date.now() / 1000)),
            model: requestedModel,
            choices: [],
            usage: {
              ...usage,
              cached_tokens: usage.cached_tokens ?? 0,
              cache_write_5m_tokens: cw5,
              cache_write_1h_tokens: cw1,
              prompt_tokens_details: { cached_tokens: usage.cached_tokens ?? 0, cache_write_tokens: usage.cache_write_tokens ?? cw5 + cw1 },
            },
          };
          controller.enqueue(encoder.encode(sseChunk(usageChunk)));
          sawUsageChunk = true;
        }
        const tail = anthropic
          ? finishAnthropicStream(anthropic, usage)
          : responsesEnc
            ? finishResponsesStream(responsesEnc, requestedModel, usage)
            : geminiEnc
              ? finishGeminiStream(geminiEnc, requestedModel, usage)
              : SSE_DONE;
        controller.enqueue(encoder.encode(tail));
      };
      // 接着用预读阶段的那个迭代器：上游的流只能有一个读者，再开一个会因为流已锁定而读不出来。
      const iter = primed.iter;
      /*
       * 上游从不给 finish_reason 时由网关补齐（HPD sol/terra 的固定毛病，2026-11-15）：
       * 它们的 SSE 带工具参数、也带 [DONE]，但整条流里**一个 finish_reason 都没有**。
       * OpenAI 客户端靠 finish_reason 判断"为什么结束"，Anthropic/Gemini 客户端更直接
       * ——它们的结束标记就是 message_delta.stop_reason / finishReason，缺了等于流没结束。
       * 非流式响应里这个字段是有的，所以同一个请求改非流式就正常。
       *
       * 补发时机：流收尾前（无论上游给的是 [DONE]、断连接还是沉默），只要真有内容产出
       * 且全程未见 finish_reason，就构造一个标准终止 chunk 走同一条编码管线：
       *   有工具调用 → tool_calls；撞到 max_tokens → length；否则 stop。
       */
      let sawFinishReason = false;
      let sawToolCall = false;
      let sawAnyDelta = false;
      let lastChunk: any = null;
      /** 客户端是否要 usage 尾块（OpenAI 的 stream_options.include_usage）。 */
      const wantsUsage = !!(body as any).stream_options?.include_usage;
      /** 已经给客户端发过 usage-only chunk（choices 为空 + usage）了吗。 */
      let sawUsageChunk = false;
      const emitSyntheticFinish = (): void => {
        if (sawFinishReason || !sawAnyDelta) return;
        const maxTok = Number((body as any).max_tokens ?? (body as any).max_completion_tokens ?? 0);
        const completion = usage?.completion_tokens ?? 0;
        const finish = sawToolCall ? 'tool_calls' : maxTok > 0 && completion >= maxTok ? 'length' : 'stop';
        const synthetic = {
          id: lastChunk?.id ?? `chatcmpl-${requestId}`,
          object: 'chat.completion.chunk',
          created: Number(lastChunk?.created ?? Math.floor(Date.now() / 1000)),
          model: requestedModel,
          choices: [{ index: 0, delta: {}, finish_reason: finish }],
        };
        /*
         * 直接进**协议编码器**，绝不回灌 `adaptor.convertStreamEvent`。
         *
         * 合成 chunk 已经是中枢 chat 形状；而上游适配器（如 openai-responses）
         * 的 convertStreamEvent 是按**上游方言**分派的（switch on type/event），
         * 拿一个 chat chunk 喂它只会落到 default → chunks: [] → 静默丢弃。
         * 这正是 HPD GPT 渠道（type=openai-responses）补发无效的根因（2026-11-15）。
         */
        const text = anthropic
          ? encodeAnthropicChunk(synthetic, requestedModel, anthropic)
          : responsesEnc
            ? encodeResponsesChunk(responsesEnc, synthetic, requestedModel)
            : geminiEnc
              ? encodeGeminiChunk(geminiEnc, synthetic, requestedModel)
              : sseChunk(synthetic);
        controller.enqueue(encoder.encode(text));
      };
      /**
       * 上游在流里报的失败（HTTP 早已是 200，错误藏在流里；预读之后才发生的那些）。
       * 状态码改不了，但两件事必须做：给客户端的 message 包上网关的壳子（错误码原样保留，
       * 客户端按码做的判定不受影响），并记一条用户可见的失败——以前这种失败一条记录都不留。
       * 一个请求只记一次。
       */
      const shellInbandFailure = (chunk: any): any => {
        const err = chunk?.error;
        if (!err || typeof err !== 'object') return chunk;
        if (inbandFailure) return inbandFailure.chunk;
        const message = `Upstream reported failure in stream (not a gateway fault): channel "${channel.name}" — ${String(err.message ?? 'upstream error')}`;
        const shelled = { ...chunk, error: { ...err, message } };
        inbandFailure = { chunk: shelled };
        if (options.HealthEventsEnabled !== false) {
          c.executionCtx?.waitUntil?.(
            recordRelayEvents(c.env, [{
              stage: 'stream',
              status: 200,
              modelName: requestedModel,
              upstreamModel: ctx.upstreamModel,
              channelId: channel.id,
              channelType: channel.type,
              userId: user.id,
              attempt,
              requestId,
              traceProtocol: protocol,
              traceKind: 'stream',
              final: true,
              elapsedMs: Date.now() - started,
              errorCode: String(err.code ?? 'inband_upstream_error').slice(0, 64),
              errorText: message,
            }]),
          );
        }
        return shelled;
      };
      try {
        for (;;) {
          let out: StreamOut;
          if (replay.length) {
            // 预读阶段已经转换过的产物先回放（必须排空再读上游，否则上游一关连接它们就丢了）。
            out = replay.shift()!;
          } else {
            if (pendingFailure !== undefined) throw pendingFailure;
            const next = terminalSeen ? await Promise.race([iter.next(), graceP]) : await iter.next();
            if (next === 'grace') break; // 收尾窗口用尽：上游不再说话，正常结束
            const step = next as IteratorResult<SSEEvent>;
            if (step.done) break; // 上游关闭连接：同样按正常结束（有无 [DONE] 都一样）
            out = adaptor.convertStreamEvent(step.value, ctx, state);
          }
          if (out.usage && (out.usage.prompt_tokens || out.usage.completion_tokens)) usage = out.usage;
          if (out.serviceTier) servedTier = out.serviceTier;
          for (const produced of out.chunks) {
            const chunk = shellInbandFailure(produced);
            if (chunk && typeof chunk === 'object') {
              lastChunk = chunk;
              if (chunk.usage && Array.isArray(chunk.choices) && chunk.choices.length === 0) sawUsageChunk = true;
              const ch = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
              if (ch) {
                if (ch.finish_reason) sawFinishReason = true;
                const d = ch.delta;
                if (d && typeof d === 'object') {
                  if (Array.isArray(d.tool_calls) && d.tool_calls.length) { sawToolCall = true; sawAnyDelta = true; }
                  if ((typeof d.content === 'string' && d.content) || (typeof d.reasoning_content === 'string' && d.reasoning_content)) sawAnyDelta = true;
                }
              }
            }
            const text = anthropic
              ? encodeAnthropicChunk(chunk, requestedModel, anthropic)
              : responsesEnc
                ? encodeResponsesChunk(responsesEnc, chunk, requestedModel)
                : geminiEnc
                  ? encodeGeminiChunk(geminiEnc, chunk, requestedModel)
                  : sseChunk(chunk);
            controller.enqueue(encoder.encode(text));
          }
          if (out.done) { armGrace(); break; } // 上游给了 [DONE]
          if (out.chunks.some(isTerminalChatChunk)) armGrace(); // finish_reason / usage 尾块
        }
        if (!cancelled) {
          emitSyntheticFinish();
          finalizeTail();
          completed = !inbandFailure && (terminalSeen || sawAnyDelta);
        }
      } catch (e: any) {
        if (cancelled) return;
        if (terminalSeen) {
          /*
           * 终止证据已到，随后上游断连接（"Network connection lost"）或空闲超时：
           * 内容与 usage 都已完整，这只是收尾不干净——按正常结束补发终结事件，
           * 不记失败事件、不给客户端错误事件。缺 finish_reason 时一并补上。
           */
          emitSyntheticFinish();
          finalizeTail();
          completed = !inbandFailure;
        } else {
          const idle = e?.name === 'UpstreamIdleTimeoutError';
          /*
           * 给客户端的同样是**我们的壳子**：先说断的是上游（不是网关），再写渠道与细节。
           * 客户端这时早就拿到 200 了，只能从流里的错误事件得知真相。
           */
          const message = idle
            ? `Upstream stream idle timeout (not a gateway fault): channel "${channel.name}" sent no data for ${Math.round(Number(e?.idleMs ?? idleMs) / 1000)}s`
            : `Upstream stream interrupted (not a gateway fault): channel "${channel.name}" — ${e?.message ?? e}`;
          /*
           * 客户端早就拿到 200 了，所以这次不算进用户可见的失败率（final=0），
           * 但渠道确实断在半路上，健康度必须看得见。空闲超时单独记 errorCode，
           * 「正常长流被误杀」与「连接假死」在事件页一眼可分。
           */
          if (options.HealthEventsEnabled !== false) {
            c.executionCtx?.waitUntil?.(
              recordRelayEvents(c.env, [{
                stage: 'stream',
                status: 200,
                modelName: requestedModel,
                channelId: channel.id,
                channelType: channel.type,
                userId: user.id,
                attempt,
                requestId,
                traceProtocol: protocol,
                traceKind: 'stream',
                final: false,
                elapsedMs: Date.now() - started,
                errorCode: idle ? 'stream_idle_timeout' : 'stream_interrupted',
                errorText: message,
              }]),
            );
          }
          if (anthropic) {
            controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(anthropicError(message))}\n\n`));
            controller.enqueue(encoder.encode(finishAnthropicStream(anthropic, usage)));
          } else if (responsesEnc) {
            // 编码器已经发过终结事件（例如上游错误 chunk 已经产出 response.failed）时
            // 不再补发第二个，避免客户端见到「终结事件之后还有事件」。
            if (!responsesEnc.finished) controller.enqueue(encoder.encode(responsesErrorEvent(requestedModel, message)));
          } else if (geminiEnc) {
            controller.enqueue(encoder.encode(geminiErrorEvent(message)));
          } else {
            controller.enqueue(encoder.encode(sseChunk({ error: { message, type: 'upstream_error' } })));
            controller.enqueue(encoder.encode(SSE_DONE));
          }
        }
      } finally {
        clearTimeout(graceTimer);
        // 手动迭代器不会自动收尾：显式 return 让 readSSE 的 finally 取消上游流。
        try { await (iter as any).return?.(); } catch { /* 已关闭 */ }
        if (!cancelled) controller.close();
        settle(completed, completed ? 'gateway_finished' : 'stream_failed');
      }
    },
    cancel() {
      cancelled = true;
      // Preserve token usage billing; a fixed request requires a complete result.
      settle(terminalSeen && !inbandFailure, 'client_cancelled');
    },
  });

  return new Response(stream, { status: 200, headers: { ...SSE_HEADERS, 'X-OneAPI-Channel': String(channel.id) } });
}

/** Estimates the prompt size (chars / 3) for the pre-charge. Decisions 的提示词在 state/questions 里。 */
function estimatePromptTokens(body: ChatRequest, mode: RelayMode): number {
  const promptSource = mode === 'decisions' ? decisionsPromptPayload(body) : (body.messages ?? body.input ?? '');
  return Math.ceil(JSON.stringify(promptSource ?? '').length / 3);
}

/**
 * 用**已钉住的费率**估算预扣额（floored by the configured minimum）。
 *
 * 预扣下限只在估算为正时生效：免费的模型（全 0 费率）必须真的 0 预扣——
 * 若垫 500 quota 下限，免费模型的并发会被这个下限错误地挡住。
 */
function estimateCharge(rates: RateSet, body: ChatRequest, mode: RelayMode, options: Options): number {
  const maxOut = Math.min(body.max_tokens ?? body.max_completion_tokens ?? 0, 4096);
  const estimate = quotaFromRates(rates, {
    prompt_tokens: estimatePromptTokens(body, mode),
    completion_tokens: maxOut,
    n: typeof body.n === 'number' ? body.n : 1,
  });
  return estimate > 0 ? Math.max(options.PreConsumedQuota ?? 500, estimate) : 0;
}

/** 点分路径读请求体（费率表达式的 param() 探针）；缺失一律 null，中间层非对象也 null。 */
function pathGet(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur === undefined ? null : cur;
}

/*
 * 只有 401 能确认「这个渠道的 key 失效了」——换一个渠道是唯一出路，禁掉才合理。
 *
 * 403 不能这么判。真实场景：OpenRouter 在受限地区调 OpenAI/Claude 等模型时，会按
 * 上游的地区规则回 403，key 本身和其他模型、其他地区都还是好的。把 403 也当成渠道
 * 失效，等于让一个地区的策略永久关掉整个渠道。所以 403 只记 relay_events、不禁用，
 * 渠道保持启用；请求本身则记入 tried 后继续试下一个渠道（见循环里的分支）。
 */
export function shouldAutoDisable(status: number): boolean {
  return status === 401;
}

async function autoDisableChannel(env: Env, channel: ChannelRow, status: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('UPDATE channels SET status = ? WHERE id = ? AND status = 1').bind(ChannelStatusAutoDisabled, channel.id),
    env.DB.prepare('UPDATE abilities SET enabled = 0 WHERE channel_id = ?').bind(channel.id),
    env.DB.prepare('INSERT INTO logs (user_id, created_at, type, content, channel_id) VALUES (0, ?, 4, ?, ?)').bind(
      Math.floor(Date.now() / 1000),
      `渠道「${channel.name}」返回 ${status}，已自动禁用`,
      channel.id,
    ),
  ]);
}

export default relay;
