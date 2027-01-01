import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  type Env, type Vars, type TokenRow, type ChannelRow,
  ChannelStatusEnabled, ChannelStatusManuallyDisabled, ChannelStatusAutoDisabled, TokenStatusEnabled, LogTypeManage,
} from '../types';
import { randomKey } from '../lib/crypto';
import { publicToken, revealTokenKey } from '../lib/token-key';
import { requireAdmin, invalidateTokenCache, ensureOwner } from '../lib/auth';
import { getOptions, setOptions, DEFAULT_OPTIONS, validateDefaultPrice, validatePricingOptions } from '../lib/options';
import { rebuildAbilities, deleteAbilities, listModels, csv, mapModel, parseConfig, resolveTestModel, validateTokenAclInput, parseTokenAcl, normalizeChannelTags, validateChannelConfig } from '../lib/channel';
import { buildProbeRequest } from '../lib/channel-probe';
import { captureOf, captureUpstream } from '../lib/capture';
import { channelDeclaredDecisionOnly } from '../lib/capability';
import { MODEL_PROBE_MODEL_NAME_LIMIT, modelProbeTargetSignature, parseModelProbeConfig, supportsModelProbe } from '../lib/model-probe-config';
import { modelProbeRuntimeReady, probeIssues, mailIssues, webhookIssues } from '../lib/model-probe-runtime';
import { runManualProbe } from '../lib/model-probe-scheduler';
import { sampleModelFingerprint } from '../lib/model-probe-sample';
import type { ProbeResult } from '../lib/model-probe-policy';
import { listUpstreamModels } from '../lib/upstream-models';
import { loadModelBilling, ACTUAL_MODEL } from '../lib/model-billing';
import { reconcile, applyCredit } from '../lib/ledger';
import { getHeartbeat, runWatchdog } from '../lib/watchdog';
import { listInflight } from '../lib/inflight';
import { readRequestTrace, TRACE_UUID } from '../lib/request-trace';
import { listCooling, deriveState, overallState, percentiles, engineOf } from '../lib/health';
import { clearChannelDenied403 } from '../lib/deny403';
import { ADAPTORS, OPENAI_COMPATIBLE_PRESETS } from '../relay';
import { PRICE_TABLE, DEFAULT_PRICE, ALIAS_PREFIXES, QUOTA_PER_USD, quotaToUSD, validatePriceOverrides, type Price, type PriceSpec } from '../lib/pricing';
import { simulateTokenRoute } from './relay';
import { runCli } from '../lib/cli';
import { SPA_BUILD } from '../lib/version';
import type { AdaptorContext } from '../relay/adaptor';
import { deliveredImageCount } from '../relay/images';
import { getExchangeRates } from '../lib/exchange-rates';

function imageTestPreview(json: any): { b64_json: string } | { url: string } | null {
  if (json?.error || json?.status === 'failed' || deliveredImageCount(json, 1) !== 1) return null;
  const image = json.data[0];
  const b64 = image.b64_json;
  if (typeof b64 === 'string' && b64.length <= 16 * 1024 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { b64_json: b64 };
  if (typeof image.url === 'string' && image.url.length <= 8192) {
    try {
      const url = new URL(image.url);
      if (url.protocol === 'https:' && !url.username && !url.password) return { url: url.href };
    } catch { /* Not a previewable URL. */ }
  }
  return null;
}

// 管理端排障文本：URL 只显示 origin/path，绝不附带请求头或查询参数。
function imageTestUrl(raw: string, base?: string): string {
  try {
    const url = new URL(raw, base);
    return url.origin + url.pathname;
  } catch { return '（URL 无效）'; }
}

function imageTestException(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return String(error);
  const code = 'code' in error && typeof error.code === 'string' ? ` [${error.code}]` : '';
  const cause = depth < 3 && error.cause != null ? `\n原因：${imageTestException(error.cause, depth + 1)}` : '';
  return `${error.name}${code}: ${error.message}${cause}`;
}

async function imageTestErrorBody(resp: Response): Promise<string> {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let left = 16 * 1024;
  let text = '';
  try {
    while (left > 0) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value.subarray(0, left), { stream: true });
      left -= value.length;
    }
    return text + decoder.decode() + '\n…（上游正文已截断）';
  } finally {
    if (left <= 0) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function imageTestRedact(text: string, key: string, headers: Record<string, string>): string {
  const values = [key, ...Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type').flatMap(([, value]) =>
    typeof value === 'string' ? [value, value.replace(/^(?:bearer|basic)\s+/i, '')] : [],
  )];
  const secrets = new Set(values.filter(Boolean));
  for (const value of values.filter(Boolean)) {
    secrets.add(JSON.stringify(value).slice(1, -1));
    try { secrets.add(encodeURIComponent(value)); } catch { /* 无效 Unicode 不影响遮盖原值。 */ }
  }
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, '[已隐藏]');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [已隐藏]')
    .replace(/([?&](?:key|api[_-]?key|token|access_token|sig|signature|x-amz-signature)=)[^&#\s"'<>]+/gi, '$1[已隐藏]');
  return text.length > 8192 ? text.slice(0, 8192) + '\n…（详情已截断）' : text;
}

const api = new Hono<{ Bindings: Env; Variables: Vars }>();

const ok = (data: unknown = null, message = '') => ({ success: true, message, data });
const fail = (message: string) => ({ success: false, message, data: null });
const now = () => Math.floor(Date.now() / 1000);

function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 8 ? '****' : `${key.slice(0, 4)}****${key.slice(-4)}`;
}

/**
 * 规整一个渠道的按模型价格覆盖（channels.price_config）。
 * 接受对象或 JSON 字符串；空 / `{}` 归一为 ''；逐条走 validatePriceSpec。
 * 键是 **model_mapping 之后的实际模型名**（无映射时就是请求名）。
 */
function normalizeChannelPriceConfig(input: unknown): { ok: true; json: string } | { ok: false; error: string } {
  if (input === null || input === undefined) return { ok: true, json: '' };
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return { ok: true, json: '' };
    try {
      input = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'price_config 不是合法 JSON' };
    }
  }
  const result = validatePriceOverrides(input);
  if (!result.ok) return { ok: false, error: `price_config：${result.error}` };
  const { overrides } = result;
  return { ok: true, json: Object.keys(overrides).length ? JSON.stringify(overrides) : '' };
}

/** DB 里的渠道价格 JSON 文本 → 响应对象（null = 无覆盖）。 */
function channelPriceOut(row: ChannelRow): Record<string, PriceSpec> | null {
  if (!row.price_config) return null;
  try {
    const parsed = JSON.parse(row.price_config);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- status（免鉴权）

api.get('/status', async (c) => {
  const options = await getOptions(c.env);
  return c.json(
    ok({
      system_name: options.SystemName,
      version: '0.2.0',
      spa_build: SPA_BUILD,
      quota_per_usd: QUOTA_PER_USD,
    }),
  );
});

/**
 * 公开状态页的数据源。**无鉴权**，所以每个字段都按"会被全世界看到"来选。
 *
 * 给出去的：引擎名、状态枚举、四舍五入的成功率、延迟档位、样本数、24 小时历史。
 * 不给的：渠道 id/名称、模型 id、分组名、上游报文、用户 id——那些是排障用的，
 * 在 /api/health/* 后面，要管理员令牌。
 *
 * 只回枚举不回中文/英文文案：翻译在前端做，加语言不用动 worker，也让这个接口对
 * 第三方保持语言中立。
 */
api.get('/status/public', async (c) => {
  const windowSec = windowSeconds(c.req.query('window'));
  // 键只由规范化后的窗口秒数决定，原始 query（大小写、乱序参数、`?window=60m` vs `1h`）
  // 一律折叠到同一个键上，外人凑不出无限多的缓存条目。
  const key = new Request(new URL(`/api/status/public?window_sec=${windowSec}`, c.req.url).toString());
  const edge = edgeCache();

  if (edge) {
    const hit = await edge.match(key).catch(() => undefined);
    if (hit) {
      // 命中时 Cloudflare 会按 zone 的 Browser Cache TTL（默认 4 小时）改写 Cache-Control，
      // 原样返回会让浏览器把状态页冻住几个小时。对客户端只给这一条的剩余寿命；
      // 条目本身何时失效由 put 时的 max-age=60 决定，不受这里影响。
      const age = Math.max(0, Math.floor(Number(hit.headers.get('Age')) || 0));
      const res = new Response(hit.body, hit);
      res.headers.set('Cache-Control', `public, max-age=${Math.max(0, PUBLIC_STATUS_TTL_SEC - age)}`);
      return res;
    }
  } else {
    const hit = memoryCache.get(windowSec);
    if (hit && Date.now() - hit.at < PUBLIC_STATUS_TTL_SEC * 1000) return publicStatusResponse(hit.body);
  }

  const body = JSON.stringify(await buildPublicStatus(c.env, windowSec));
  if (edge) {
    const put = edge.put(key, publicStatusResponse(body)).catch((e) => console.error('[status] cache put failed:', e));
    try {
      c.executionCtx.waitUntil(put);
    } catch {
      await put; // 没有 ExecutionContext（测试 / 非 Workers 运行时）
    }
  } else {
    if (memoryCache.size >= MEMORY_CACHE_MAX) memoryCache.clear();
    memoryCache.set(windowSec, { at: Date.now(), body });
  }
  return publicStatusResponse(body);
});

/*
 * 公开状态页每个打开的浏览器每分钟轮询一次，每次 5 条聚合查询扫 logs / relay_events。
 * 缓存 60 秒：数据本来就是分钟级的统计，晚一分钟看到没有区别。
 *
 * 主路径是 Cache API（caches.default）：同一机房的所有 isolate 共享，isolate 重启也不丢。
 * 只有运行时没有 caches 时（本地 node 测试）才退到进程内的小 Map。
 *
 * 只缓存这一个无鉴权、只读、不含用户数据的接口。计费、余额、鉴权、管理员的
 * /api/health/* 全都不经过这里，照旧每次直读 D1。查询抛错时不写缓存。
 */
const PUBLIC_STATUS_TTL_SEC = 60;
const MEMORY_CACHE_MAX = 16;
const memoryCache = new Map<number, { at: number; body: string }>();

function edgeCache(): Cache | undefined {
  try {
    return (globalThis as { caches?: CacheStorage & { default?: Cache } }).caches?.default;
  } catch {
    return undefined;
  }
}

function publicStatusResponse(body: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      // Cache API 按它决定条目寿命；浏览器 / CDN 也跟着少来几次
      'Cache-Control': `public, max-age=${PUBLIC_STATUS_TTL_SEC}`,
    },
  });
}

/** 仅供测试：清掉内存 fallback。 */
export function resetPublicStatusCache() {
  memoryCache.clear();
}

async function buildPublicStatus(env: Env, windowSec: number) {
  const since = now() - windowSec;
  const dayAgo = now() - 24 * 3600;

  const [successes, failures, latencies, okHours, errHours] = await Promise.all([
    env.DB.prepare(`SELECT ${ACTUAL_MODEL} AS model_name, COUNT(*) AS n FROM logs WHERE type = 2 AND created_at >= ? GROUP BY ${ACTUAL_MODEL}`)
      .bind(since).all<{ model_name: string; n: number }>(),
    env.DB.prepare(`SELECT ${ACTUAL_MODEL} AS model_name, SUM(final) AS finals FROM relay_events WHERE created_at >= ? GROUP BY ${ACTUAL_MODEL}`)
      .bind(since).all<{ model_name: string; finals: number }>(),
    env.DB.prepare(`SELECT ${ACTUAL_MODEL} AS model_name, elapsed_ms FROM logs WHERE type = 2 AND created_at >= ? AND elapsed_ms > 0 ORDER BY created_at DESC LIMIT 1000`)
      .bind(since).all<{ model_name: string; elapsed_ms: number }>(),
    env.DB.prepare(
      `SELECT strftime('%Y-%m-%dT%H:00Z', created_at, 'unixepoch') AS hour, COUNT(*) AS n
       FROM logs WHERE type = 2 AND created_at >= ? GROUP BY hour`,
    ).bind(dayAgo).all<{ hour: string; n: number }>(),
    env.DB.prepare(
      `SELECT strftime('%Y-%m-%dT%H:00Z', created_at, 'unixepoch') AS hour, SUM(final) AS n
       FROM relay_events WHERE created_at >= ? GROUP BY hour`,
    ).bind(dayAgo).all<{ hour: string; n: number }>(),
  ]);

  type Bucket = { id: string; label: string; successes: number; failures: number; ms: number[] };
  const engines = new Map<string, Bucket>();
  const bucket = (model: string) => {
    const { id, label } = engineOf(model);
    let b = engines.get(id);
    if (!b) engines.set(id, (b = { id, label, successes: 0, failures: 0, ms: [] }));
    return b;
  };
  for (const r of successes.results ?? []) bucket(r.model_name).successes += r.n;
  for (const r of failures.results ?? []) bucket(r.model_name).failures += r.finals ?? 0;
  for (const r of latencies.results ?? []) bucket(r.model_name).ms.push(r.elapsed_ms);

  const list = [...engines.values()]
    .filter((b) => b.id !== 'other' || b.successes + b.failures > 0)
    .map((b) => {
      const { p50 } = percentiles(b.ms);
      const samples = b.successes + b.failures;
      return {
        id: b.id,
        label: b.label,
        state: deriveState({ successes: b.successes, failures: b.failures, p50Ms: p50, slowMs: SLOW_MS }),
        // 只给档位，不给毫秒：具体延迟是供应商的经营信息，不该挂在公网上
        latency: p50 === 0 ? 'unknown' : p50 > SLOW_MS ? 'slow' : p50 > SLOW_MS / 2 ? 'normal' : 'fast',
        success_rate: samples ? Number((b.successes / samples).toFixed(3)) : null,
        samples,
      };
    })
    .sort((a, b) => b.samples - a.samples);

  const okByHour = new Map((okHours.results ?? []).map((r) => [r.hour, r.n]));
  const errByHour = new Map((errHours.results ?? []).map((r) => [r.hour, r.n ?? 0]));
  const history: Array<{ hour: string; state: string }> = [];
  for (let i = 23; i >= 0; i--) {
    const d = new Date((now() - i * 3600) * 1000);
    const hour = `${d.toISOString().slice(0, 13)}:00Z`;
    const good = okByHour.get(hour) ?? 0;
    const bad = errByHour.get(hour) ?? 0;
    history.push({ hour, state: deriveState({ successes: good, failures: bad }) });
  }

  const down = list.filter((e) => e.state === 'down').length;
  const known = list.filter((e) => e.state !== 'unknown').length;
  const overall = !known
    ? 'unknown'
    : down && down * 2 >= known
      ? 'down'
      : list.some((e) => e.state === 'down' || e.state === 'degraded')
        ? 'degraded'
        : 'ok';

  return ok({ generated_at: now(), window_minutes: Math.round(windowSec / 60), overall, engines: list, history, notice: '' });
}

// ---------------------------------------------------------------- tokens（管理令牌）

/**
 * 令牌列表**不含明文**：只给 key_masked。明文只能由 GET /tokens/:id/key 显式取回
 * （SPA 的「复制」按钮 / 脚本），否则一次 GET 就能把全部 key 捞走。
 */
api.get('/tokens', requireAdmin, async (c) => {
  const rows = await c.env.DB.prepare('SELECT * FROM tokens ORDER BY id DESC').all<TokenRow>();
  return c.json(ok((rows.results ?? []).map(publicToken)));
});

api.post('/tokens', requireAdmin, async (c) => {
  const b = await c.req.json<any>();

  const owner = await ensureOwner(c.env);
  const key = randomKey(24);
  const unlimited = b.unlimited_quota ? 1 : 0;
  const acl = validateTokenAclInput(b.channel_acl);
  if (!acl.ok) return c.json(fail(acl.error), 400);
  await c.env.DB.prepare(
    'INSERT INTO tokens (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota, unlimited_quota, models, channel_acl) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      owner.id, key, TokenStatusEnabled, String(b.name ?? '默认令牌'), now(), now(),
      Number.isFinite(b.expired_time) ? Number(b.expired_time) : -1,
      unlimited ? 0 : Math.max(0, Number(b.remain_quota) || 0),
      unlimited, String(b.models ?? ''), acl.json,
    )
    .run();
  const token = await c.env.DB.prepare('SELECT * FROM tokens WHERE key = ?').bind(key).first<TokenRow>();
  // 创建响应同样只回遮罩：明文要就给剪贴板，不要给"回显"。
  return c.json(ok(publicToken(token!), '令牌已创建'));
});

/**
 * 唯一返回明文的管理接口。调用方负责不进 DOM/不回显（SPA 直接丢剪贴板）。
 * 每次取回写一条管理日志——密钥外泄时至少能回溯「什么时候被谁取过」。
 */
api.get('/tokens/:id/key', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const token = await c.env.DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(id).first<TokenRow>();
  if (!token) return c.json(fail('令牌不存在'), 404);
  return c.json(ok({ id, name: token.name, key: await revealTokenKey(c.env, token) }));
});

api.post('/tokens/:id/test', requireAdmin, bodyLimit({ maxSize: 4096, onError: (c) => c.json(fail('测试参数过长'), 413) }), async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id < 1) return c.json(fail('令牌 ID 无效'), 400);
  const input = await c.req.json<{ model?: unknown; mode?: unknown; service_tier?: unknown; live?: unknown; confirm_image_generation?: unknown }>().catch(() => null);
  const model = typeof input?.model === 'string' ? input.model.trim() : '';
  const mode = input?.mode ?? 'chat';
  const tier = input?.service_tier;
  if (!model || model.length > 256) return c.json(fail('请输入有效的模型名'), 400);
  if (mode !== 'chat' && mode !== 'images' && mode !== 'decisions') return c.json(fail('测试接口无效'), 400);
  if (tier !== undefined && (mode !== 'chat' || typeof tier !== 'string' || tier.length > 64)) return c.json(fail('服务档位无效'), 400);
  const token = await c.env.DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(id).first<TokenRow>();
  if (!token) return c.json(fail('令牌不存在'), 404);
  const simulated = await simulateTokenRoute(c, token, model, mode, tier?.trim());
  const result = await simulated.json() as { channel_id?: number; matched_model?: string; error?: { message?: string; type?: string; code?: string } };
  if (simulated.ok && input?.live === true) {
    const channel = await c.env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(result.channel_id).first<ChannelRow>();
    if (!channel || !result.matched_model) return c.json(fail('渠道已变更，请重试'), 409);
    const response = await testChannel(c, channel, result.matched_model, input.confirm_image_generation === true);
    const tested = await response.json() as { success: boolean; message: string; data?: { elapsed_ms: number; image?: unknown } };
    return c.json(ok({ ...result, allowed: true, passed: tested.success, elapsed_ms: tested.data?.elapsed_ms,
      image: tested.data?.image, reason: tested.success ? undefined : tested.message }), 200, { 'Cache-Control': 'no-store' });
  }
  const data = simulated.ok ? { allowed: true, ...result } : {
    allowed: false, status: simulated.status, reason: result.error?.message ?? '模拟请求被拒绝',
    code: result.error?.code ?? result.error?.type,
  };
  return c.json(ok(data), 200, { 'Cache-Control': 'no-store' });
});

api.put('/tokens/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const token = await c.env.DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(id).first<TokenRow>();
  if (!token) return c.json(fail('令牌不存在'), 404);

  const b = await c.req.json<any>();
  const unlimited = b.unlimited_quota !== undefined ? (b.unlimited_quota ? 1 : 0) : token.unlimited_quota;
  const acl = validateTokenAclInput(b.channel_acl !== undefined ? b.channel_acl : token.channel_acl);
  if (!acl.ok) return c.json(fail(acl.error), 400);
  await c.env.DB.prepare('UPDATE tokens SET name = ?, status = ?, expired_time = ?, remain_quota = ?, unlimited_quota = ?, models = ?, channel_acl = ? WHERE id = ?')
    .bind(
      String(b.name ?? token.name),
      Number(b.status ?? token.status),
      b.expired_time !== undefined ? Number(b.expired_time) : token.expired_time,
      b.remain_quota !== undefined ? Math.max(0, Number(b.remain_quota) || 0) : token.remain_quota,
      unlimited,
      b.models !== undefined ? String(b.models) : token.models,
      acl.json,
      id,
    )
    .run();
  await invalidateTokenCache(c.env, token.key);
  return c.json(ok(null, '已保存'));
});

api.delete('/tokens/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const token = await c.env.DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(id).first<TokenRow>();
  if (!token) return c.json(fail('令牌不存在'), 404);
  await c.env.DB.prepare('DELETE FROM tokens WHERE id = ?').bind(id).run();
  await invalidateTokenCache(c.env, token.key);
  return c.json(ok(null, '已删除'));
});

// ---------------------------------------------------------------- pricing（管理令牌）

api.get('/pricing/exchange-rates', requireAdmin, async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(ok(await getExchangeRates(c.env)));
});

/** 内置价格表外显 + 全局覆盖现状。每个 Key 的生效视图在 `GET /v1/pricing`（sk- 鉴权）。 */
api.get('/pricing', requireAdmin, async (c) => {
  const options = await getOptions(c.env);
  const channelModels = await listModels(c.env);
  return c.json(
    ok({
      built_in: PRICE_TABLE,
      default_price: options.DefaultPrice ?? DEFAULT_PRICE,
      global_overrides: options.ModelPriceOverride ?? {},
      alias_prefixes: ALIAS_PREFIXES,
      channel_models: channelModels,
      quota_per_usd: QUOTA_PER_USD,
    }),
  );
});

/**
 * 全局价格配置，**整包替换**：
 *
 *   { "overrides"?: {"模型名": PriceSpec | null}, "default_price"?: Price | null }
 *
 * - 传入 overrides 时整包替换。值为 null 或未列出的模型清除覆盖（回到内置价）。
 * - default_price（可选，只支持 token 常量）= 未知模型的兜底价；null 启用严格计费。
 * 每条都校验（固定单价 / token 费率），任何一条不合法整包拒绝。
 * 渠道还可以在「渠道」里配自己的价格覆盖（channels.price_config），优先级比这里高。
 */
api.put('/pricing/overrides', requireAdmin, async (c) => {
  const body = await c.req.json<{ overrides?: Record<string, unknown>; default_price?: unknown }>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json(fail('body 必须是 {"overrides"?: {...}, "default_price"?: {...} | null}'), 400);
  }
  const patch: Record<string, unknown> = {};
  let overrides: Record<string, PriceSpec> | undefined;
  let defaultPrice: Price | null | undefined;
  if (body.overrides !== undefined) {
    const result = validatePriceOverrides(body.overrides);
    if (!result.ok) return c.json(fail(`overrides：${result.error}`), 400);
    patch.ModelPriceOverride = overrides = result.overrides;
  }
  if (body.default_price !== undefined) {
    const result = validateDefaultPrice(body.default_price);
    if (!result.ok) return c.json(fail(`default_price 有误：${result.error}`), 400);
    patch.DefaultPrice = defaultPrice = result.spec;
  }

  await setOptions(c.env, patch);
  const options = await getOptions(c.env);
  return c.json(ok({
    overrides: overrides ?? options.ModelPriceOverride,
    default_price: defaultPrice === undefined ? options.DefaultPrice : defaultPrice,
  }, '已保存'));
});

// ---------------------------------------------------------------- owner（管理令牌）

/** 唯一账户（owner）的余额与消耗。 */
api.get('/owner', requireAdmin, async (c) => {
  const user = await ensureOwner(c.env);
  return c.json(
    ok({
      id: user.id,
      username: user.username,
      quota: user.quota,
      usd: quotaToUSD(user.quota),
      used_quota: user.used_quota,
      used_usd: quotaToUSD(user.used_quota),
      request_count: user.request_count,
    }),
  );
});

/** 调整预算。正数充值、负数扣减；guard 关闭——扣成负数是管理员明确要求的口径。 */
api.post('/owner/adjust', requireAdmin, async (c) => {
  const b = await c.req.json<{ usd?: number }>().catch(() => ({}) as { usd?: number });
  const usd = Number(b.usd);
  if (!Number.isFinite(usd) || usd === 0) return c.json(fail('usd 必填且不为 0（正=充值，负=扣减）'), 400);
  const user = await ensureOwner(c.env);
  const delta = Math.round(usd * QUOTA_PER_USD);
  const result = await applyCredit(c.env, {
    userId: user.id,
    delta,
    reason: 'adjust',
    guard: false,
    also: [
      c.env.DB.prepare('INSERT INTO logs (user_id, created_at, type, content, username, quota) VALUES (?, ?, ?, ?, ?, ?)').bind(
        user.id, now(), LogTypeManage, `调整预算 ${usd > 0 ? '+' : ''}$${usd.toFixed(2)}`, user.username, delta,
      ),
    ],
  });
  if (!result.ok) return c.json(fail(`调整失败：${result.reason}`), 400);
  return c.json(ok({ balance: result.balance, usd: quotaToUSD(result.balance) }, '已调整'));
});

// ---------------------------------------------------------------- channels（管理令牌）

api.get('/channels', requireAdmin, async (c) => {
  const rows = await c.env.DB.prepare('SELECT * FROM channels ORDER BY id DESC').all<ChannelRow>();
  return c.json(ok((rows.results ?? []).map((ch) => ({ ...ch, key: maskKey(ch.key), price_config: channelPriceOut(ch) }))));
});

api.get('/channels/meta', requireAdmin, (c) =>
  c.json(
    ok({
      adaptors: Object.values(ADAPTORS).map((a) => ({ name: a.name, label: a.label, default_base_url: a.defaultBaseURL })),
      presets: OPENAI_COMPATIBLE_PRESETS,
      known_models: Object.keys(PRICE_TABLE).sort(),
    }),
  ),
);

api.get('/channels/:id/model-probes', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id < 1) return c.json(fail('渠道不存在'), 404);
  const { env } = c;
  const channel = await env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
  if (!channel) return c.json(fail('渠道不存在'), 404);
  const [options, decisionOnly, saved] = await Promise.all([
    getOptions(env),
    channelDeclaredDecisionOnly(env),
    env.DB.prepare(`SELECT model, config_json, target_signature, last_result_json, next_run_at, mail_state, blocked_until
      FROM model_probes WHERE channel_id = ?`).bind(id).all<{
        model: string; config_json: string; target_signature: string; last_result_json: string | null;
        next_run_at: number; mail_state: string | null; blocked_until: number;
      }>(),
  ]);
  const probes = new Map((saved.results ?? []).map((row) => [row.model, row]));
  return c.json(ok({
    models: await Promise.all([...new Set(csv(channel.models))].map(async (model) => {
      const row = probes.get(model);
      const parsed = row && parseModelProbeConfig(parseStoredProbeJson(row.config_json));
      const config = parsed?.ok ? parsed.config : null;
      const supported = supportsModelProbe(channel, model, options, decisionOnly);
      const currentEvidence = supported && config?.enabled && row && (row.last_result_json || row.mail_state)
        && row.target_signature === await modelProbeTargetSignature(channel, model) ? row : null;
      const mail = currentEvidence?.mail_state;
      return {
        model,
        upstream_model: mapModel(channel, model),
        supported,
        config,
        last_result: currentEvidence ? publicProbeResult(currentEvidence.last_result_json) : null,
        blocked_until: currentEvidence?.blocked_until ?? 0,
        next_run_at: supported && channel.status === ChannelStatusEnabled && config?.enabled && row?.next_run_at ? row.next_run_at : null,
        mail_state: mail === 'pending' || mail === 'sent' || mail === 'expired' ? mail : null,
      };
    })),
    runtime_ready: modelProbeRuntimeReady(env),
    runtime_issues: probeIssues(env),
    mail_issues: mailIssues(env),
    webhook_issues: webhookIssues(env),
  }), 200, { 'Cache-Control': 'no-store' });
});

function parseStoredProbeJson(raw: string | null): unknown {
  if (raw === null || raw.length > 64 * 1024) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Allowlist only safe result metadata, including nested candidate fields.
function publicProbeResult(raw: string | null): ProbeResult | null {
  const parsed = parseStoredProbeJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  const { status, reason, checked_at } = row;
  if ((status !== 'pass' && status !== 'suspected' && status !== 'inconclusive') ||
      typeof reason !== 'string' || !/^[a-z0-9_]{1,100}$/.test(reason) ||
      typeof checked_at !== 'number' || !Number.isSafeInteger(checked_at) || checked_at <= 0) return null;
  const out: ProbeResult = { status, reason, checked_at };
  const validLabel = (value: unknown): value is string => typeof value === 'string' && value.length > 0
    && value.length <= MODEL_PROBE_MODEL_NAME_LIMIT && !/[\u0000-\u001f\u007f]/.test(value);
  const validProbability = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;
  for (const field of ['prediction', 'bank_version', 'model_version'] as const) {
    const value = row[field];
    if (validLabel(value)) out[field] = value;
  }
  if (validProbability(row.primary_probability)) out.primary_probability = row.primary_probability;
  const count = row.concentration_count;
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) out.concentration_count = count;
  if (Array.isArray(row.candidates)) {
    out.candidates = [];
    for (const candidate of row.candidates.slice(0, 10)) {
      if (validLabel(candidate?.model) && validProbability(candidate?.probability)) {
        out.candidates.push({ model: candidate.model, probability: candidate.probability });
      }
    }
  }
  return out;
}

api.post('/channels/:id/model-probes/run', requireAdmin, bodyLimit({
  maxSize: 4096, onError: (c) => c.json(fail('参数过长'), 413),
}), async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json<{ model?: unknown; confirm?: unknown }>().catch(() => null);
  if (!Number.isSafeInteger(id) || id < 1 || typeof body?.model !== 'string' || !body.model.trim() ||
      body.model.length > MODEL_PROBE_MODEL_NAME_LIMIT || body.confirm !== true) return c.json(fail('请选择模型并确认上游费用'), 400);
  if (!modelProbeRuntimeReady(c.env)) return c.json(fail(probeIssues(c.env).join('、')), 503);
  try {
    await runManualProbe(c.env, sampleModelFingerprint, id, body.model);
    return c.json(ok(null, '复测完成'), 200, { 'Cache-Control': 'no-store' });
  } catch {
    return c.json(fail('复测未完成，请检查模型是否已启用、是否正在运行或距上次检测未满 60 秒。'), 409);
  }
});

api.put('/channels/:id/model-probes', requireAdmin, bodyLimit({
  maxSize: 64 * 1024,
  onError: (c) => c.json(fail('探针配置超过大小限制'), 413),
}), async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id < 1) return c.json(fail('渠道不存在'), 404);
  const { env } = c;
  const channel = await env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
  if (!channel) return c.json(fail('渠道不存在'), 404);
  const body = await c.req.json<{ model?: unknown; config?: unknown }>().catch(() => null);
  const model = body?.model;
  if (typeof model !== 'string' || !model || model.length > MODEL_PROBE_MODEL_NAME_LIMIT || !csv(channel.models).includes(model)) {
    return c.json(fail('model 必须是渠道已列出的模型'), 400);
  }
  const [options, decisionOnly] = await Promise.all([getOptions(env), channelDeclaredDecisionOnly(env)]);
  if (!supportsModelProbe(channel, model, options, decisionOnly)) return c.json(fail('该模型或渠道协议不支持探针'), 400);
  const parsed = parseModelProbeConfig(body?.config);
  if (!parsed.ok) return c.json(fail(parsed.error), 400);
  const { config } = parsed;
  const signature = await modelProbeTargetSignature(channel, model);
  const intervalSeconds = config.interval_hours * 3600;

  // Changing a config invalidates in-flight work and evidence, not the last-start cooldown.
  await env.DB.prepare(`
    INSERT INTO model_probes (channel_id, model, enabled, config_json, target_signature, next_run_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (channel_id, model) DO UPDATE SET
      enabled = excluded.enabled,
      config_json = excluded.config_json,
      target_signature = excluded.target_signature,
      version = model_probes.version + 1,
      next_run_at = CASE
        WHEN model_probes.last_started_at = 0 THEN excluded.next_run_at
        WHEN NOT json_valid(model_probes.config_json) THEN model_probes.last_started_at + ?
        WHEN json_extract(model_probes.config_json, '$.interval_hours') IS NOT ? THEN model_probes.last_started_at + ?
        ELSE MAX(model_probes.next_run_at, model_probes.last_started_at + ?)
      END,
      run_token = NULL,
      blocked_until = 0,
      last_result_json = NULL,
      failure_streak = 0,
      evidence_version = NULL,
      incident_id = NULL,
      mail_state = NULL,
      mail_first_at = 0,
      mail_next_at = 0,
      mail_payload = NULL
    WHERE model_probes.config_json <> excluded.config_json OR model_probes.target_signature <> excluded.target_signature
  `).bind(id, model, Number(config.enabled), JSON.stringify(config), signature, config.enabled ? now() : 0,
    intervalSeconds, config.interval_hours, intervalSeconds, intervalSeconds).run();
  return c.json(ok(null, '已保存'), 200, { 'Cache-Control': 'no-store' });
});

function channelFromBody(b: any, existing?: ChannelRow): { ch: Omit<ChannelRow, 'id' | 'created_time' | 'test_time' | 'response_time' | 'balance' | 'used_quota'>; priceJson?: string; priceError?: string; configError?: string } {
  // price_config 不出现 = 不修改（编辑时）；显式传 {} / '' / null = 清空。
  let priceJson: string | undefined;
  if (b.price_config !== undefined || !existing) {
    const price = normalizeChannelPriceConfig(b.price_config);
    if (!price.ok) return { ch: null as never, priceError: price.error };
    priceJson = price.json;
  }
  // tags 不出现 = 原样保留存量（绝不再规范化）；传数组 / 逗号分隔 / JSON 数组字符串 = 设置，[] = 清空。
  // 曾经的写法是把存量 JSON 字符串塞回规范化函数，导致 ["HPD-DOG"] 被双重编码、标签 ACL 全灭。
  let tagsJson: string;
  if (b.tags !== undefined) {
    const tagsNorm = normalizeChannelTags(b.tags);
    if (!tagsNorm.ok) return { ch: null as never, priceError: tagsNorm.error };
    tagsJson = tagsNorm.json;
  } else {
    tagsJson = existing?.tags ?? '[]';
  }
  // 额外配置里按结构读取的键（service_tier）配了就必须合法：坏配置在保存时拦下，不等到请求时才发现。
  const configText = String(b.config ?? existing?.config ?? '');
  const configError = validateChannelConfig(configText);
  if (configError) return { ch: null as never, configError };
  return {
    ch: {
      type: String(b.type ?? existing?.type ?? 'openai'),
      key: b.key !== undefined && b.key !== '' && !String(b.key).includes('****') ? String(b.key) : (existing?.key ?? ''),
      status: b.status !== undefined ? Number(b.status) : (existing?.status ?? ChannelStatusEnabled),
      name: String(b.name ?? existing?.name ?? ''),
      weight: Math.max(1, Number(b.weight ?? existing?.weight ?? 1)),
      priority: Number(b.priority ?? existing?.priority ?? 0),
      base_url: String(b.base_url ?? existing?.base_url ?? ''),
      models: String(b.models ?? existing?.models ?? ''),
      tags: tagsJson,
      // 旧单值 "group" 列：被 tags 取代，更新时不再改写（惰性遗留）。
      model_mapping: String(b.model_mapping ?? existing?.model_mapping ?? ''),
      config: configText,
      system_prompt: String(b.system_prompt ?? existing?.system_prompt ?? ''),
      price_config: priceJson !== undefined ? priceJson : (existing?.price_config ?? ''),
    },
  };
}

api.post('/channels', requireAdmin, async (c) => {
  const b = await c.req.json<any>();
  const { ch, priceError, configError } = channelFromBody(b);
  if (priceError) return c.json(fail(priceError), 400);
  if (configError) return c.json(fail(configError), 400);
  if (!ch.name) return c.json(fail('渠道名称不能为空'), 400);
  if (!ch.models) return c.json(fail('至少填写一个模型'), 400);

  await c.env.DB.prepare(
    'INSERT INTO channels (type, key, status, name, weight, priority, created_time, base_url, models, tags, model_mapping, config, system_prompt, price_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(ch.type, ch.key, ch.status, ch.name, ch.weight, ch.priority, now(), ch.base_url, ch.models, ch.tags, ch.model_mapping, ch.config, ch.system_prompt, ch.price_config)
    .run();

  const created = await c.env.DB.prepare('SELECT * FROM channels ORDER BY id DESC LIMIT 1').first<ChannelRow>();
  await rebuildAbilities(c.env, created!);
  return c.json(ok({ ...created!, key: maskKey(created!.key), price_config: channelPriceOut(created!) }, '渠道已创建'));
});

api.put('/channels/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const existing = await c.env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
  if (!existing) return c.json(fail('渠道不存在'), 404);

  const { ch, priceError, configError } = channelFromBody(await c.req.json<any>(), existing);
  if (priceError) return c.json(fail(priceError), 400);
  if (configError) return c.json(fail(configError), 400);
  await c.env.DB.prepare(
    'UPDATE channels SET type = ?, key = ?, status = ?, name = ?, weight = ?, priority = ?, base_url = ?, models = ?, tags = ?, model_mapping = ?, config = ?, system_prompt = ?, price_config = ? WHERE id = ?',
  )
    .bind(ch.type, ch.key, ch.status, ch.name, ch.weight, ch.priority, ch.base_url, ch.models, ch.tags, ch.model_mapping, ch.config, ch.system_prompt, ch.price_config, id)
    .run();

  const updated = await c.env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
  await rebuildAbilities(c.env, updated!);
  return c.json(ok({ ...updated!, key: maskKey(updated!.key), price_config: channelPriceOut(updated!) }, '已保存'));
});

api.delete('/channels/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  await c.env.DB.prepare('DELETE FROM channels WHERE id = ?').bind(id).run();
  await deleteAbilities(c.env, id);
  return c.json(ok(null, '已删除'));
});

/**
 * 探一发上游，验证渠道凭据与连通性。
 *
 * 请求形状按渠道类型决定（见 lib/channel-probe.ts）：chat 渠道发 1-token 的
 * chat/completions；decisions / systemone 发各自方言的最小决策请求——**不能**
 * 拿 chat 形状去测决策渠道，那测的是端点错误不是渠道好坏。
 */
api.post('/channels/:id/test', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const channel = await c.env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
  if (!channel) return c.json(fail('渠道不存在'), 404);

  // model 支持 JSON body {model}（SPA 走法）与 ?model=（旧调用方兼容）。
  const body = await c.req.json<{ model?: unknown; confirm_image_generation?: unknown }>().catch(() => null);
  const picked = resolveTestModel(channel, body?.model ?? c.req.query('model'));
  if ('error' in picked) return c.json(fail(picked.error), 400);
  const model = picked.model;

  return testChannel(c, channel, model, body?.confirm_image_generation === true);
});

async function testChannel(c: import('hono').Context<{ Bindings: Env; Variables: Vars }>, channel: ChannelRow, model: string, confirmed: boolean) {
  const id = channel.id;
  const probeRes = buildProbeRequest(channel, model, confirmed);
  if (!probeRes.ok) return c.json(fail(probeRes.error), 200);
  const probe = probeRes.probe;
  const kindLabel = probe.label;

  const started = Date.now();
  let imageStage = '连接上游 / 等待响应头';
  let imageResponse: Response | undefined;
  const imageFailure = (detail: string) => {
    const reqId = imageResponse?.headers.get('x-request-id') ?? imageResponse?.headers.get('request-id');
    const ray = imageResponse?.headers.get('cf-ray');
    const location = imageResponse?.headers.get('location');
    const lines = [
      `生图测试未完成：${imageStage}（${Date.now() - started} ms）`,
      `请求：POST ${imageTestUrl(probe.url)}`,
      `模型：${model} → ${mapModel(channel, model)}`,
      ...(imageResponse ? [`上游 HTTP ${imageResponse.status}${imageResponse.statusText ? ' ' + imageResponse.statusText : ''}`] : []),
      ...(location && imageResponse && imageResponse.status >= 300 && imageResponse.status < 400 ? [`重定向（未跟随）：${imageTestUrl(location, probe.url)}`] : []),
      ...(reqId ? [`上游请求 ID：${reqId}`] : []),
      ...(ray ? [`CF-Ray：${ray}`] : []),
      '', detail,
    ];
    return c.json(fail(imageTestRedact(lines.join('\n'), channel.key, probe.built.headers)), 200, { 'Cache-Control': 'no-store' });
  };
  try {
    let resp: Response;
    const send = () =>
      fetch(probe.url, {
        method: 'POST',
        headers: probe.built.headers,
        body: probe.built.body,
        signal: AbortSignal.timeout(probe.kind === 'images' ? 120_000 : 30_000),
        ...(probe.kind === 'images' ? { redirect: 'manual' as const } : {}),
      });
    /* 临时抓包（见 lib/capture.ts）：登记过就旁路记录这次上游尝试，语义不变。 */
    const cap = captureOf(c.req.raw);
    if (cap) {
      cap.meta = { kind: 'admin-channel-test', channelId: channel.id, model };
      resp = await captureUpstream(cap, { channel, url: probe.url, method: 'POST', headers: probe.built.headers, body: probe.built.body }, send);
    } else resp = await send();
    if (probe.kind === 'images') {
      imageResponse = resp;
      imageStage = '读取上游响应体';
      const text = resp.ok ? await resp.text() : await imageTestErrorBody(resp);
      const elapsed = Date.now() - started;
      imageStage = '记录测试耗时';
      try {
        await c.env.DB.prepare('UPDATE channels SET test_time = ?, response_time = ? WHERE id = ?').bind(now(), elapsed, id).run();
      } catch {
        // Don’t replace an upstream error or suggest a generation retry if only the timing write failed.
        console.warn('[channel-test] unable to save image test timing', id);
      }
      imageStage = '检查上游响应';
      if (!resp.ok) return imageFailure(text || '（上游未返回错误正文）');
      let json: unknown;
      try { json = JSON.parse(text); } catch (error) {
        imageStage = '解析上游 JSON';
        return imageFailure(`${imageTestException(error)}\n\n${text || '（响应体为空）'}`);
      }
      const preview = imageTestPreview(json);
      if (!preview) return imageFailure(`上游未返回可预览的图片。\n\n${text}`);
      const cleared = await clearChannelDenied403(c.env, id);
      return c.json(ok({ elapsed_ms: elapsed, model, kind: probe.kind, image: preview, ...(cleared ? { cleared_deny403: cleared } : {}) }, `生图测试成功，耗时 ${elapsed}ms${cleared ? `，已清除 ${cleared} 条 402/403 熔断` : ''}`), 200, { 'Cache-Control': 'no-store' });
    }
    const elapsed = Date.now() - started;
    const text = await resp.text();
    await c.env.DB.prepare('UPDATE channels SET test_time = ?, response_time = ? WHERE id = ?').bind(now(), elapsed, id).run();
    if (!resp.ok) {
      return c.json(fail(`测试失败（${kindLabel} ${probe.url}，HTTP ${resp.status}，耗时 ${elapsed}ms）：${text.slice(0, 500)}`), 200);
    }
    const cleared = await clearChannelDenied403(c.env, id);
    return c.json(ok({ elapsed_ms: elapsed, model, url: probe.url, kind: probe.kind, ...(cleared ? { cleared_deny403: cleared } : {}) }, `测试成功（${model}，${kindLabel}），耗时 ${elapsed}ms${cleared ? `，已清除 ${cleared} 条 402/403 熔断` : ''}`));
  } catch (e: any) {
    // 网络/构建失败没有可用的上游耗时，如实说，不要编一个数字。
    if (probe.kind === 'images') return imageFailure(`${imageTestException(e)}\n\n再次测试前请先确认上游是否已生成或计费。`);
    return c.json(fail(`测试失败（${kindLabel} ${probe.url}）：${e?.message ?? e}`), 200);
  }
}

/**
 * 用渠道的 key 请求上游 /models 拉取模型列表（渠道表单的「从上游拉取」按钮）。
 *
 * 凭据二选一：
 *   - {channel_id}           编辑已有渠道：用库存 key，key 绝不回传前端；
 *   - {type, base_url, key}  新增渠道：内联凭据，只在本次请求内存里用一次，不落库。
 * 上游错误净化后返回 502 + 截断文本（完整报文可能回显 key，绝不能透传）。
 */
api.post('/channels/fetch-models', requireAdmin, async (c) => {
  const body = await c.req.json<any>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json(fail('body 必须是 JSON 对象'), 400);

  let type = '';
  let baseUrl = '';
  let key = '';
  let config: Record<string, unknown> | undefined;
  if (body.channel_id !== undefined && body.channel_id !== null && body.channel_id !== '') {
    const id = Number(body.channel_id);
    if (!Number.isInteger(id) || id <= 0) return c.json(fail('channel_id 必须是正整数'), 400);
    const channel = await c.env.DB.prepare('SELECT * FROM channels WHERE id = ?').bind(id).first<ChannelRow>();
    if (!channel) return c.json(fail('渠道不存在'), 404);
    type = channel.type;
    baseUrl = channel.base_url ?? '';
    key = channel.key;
    config = parseConfig(channel);
  } else {
    type = String(body.type ?? '').trim();
    baseUrl = String(body.base_url ?? '').trim();
    key = String(body.key ?? '');
    if (body.config !== undefined && body.config !== null && body.config !== '') {
      if (typeof body.config === 'string') {
        try {
          config = JSON.parse(body.config);
        } catch {
          return c.json(fail('config 不是合法 JSON'), 400);
        }
      } else if (typeof body.config === 'object' && !Array.isArray(body.config)) {
        config = body.config;
      } else {
        return c.json(fail('config 必须是对象或 JSON 字符串'), 400);
      }
    }
  }
  if (!['openai', 'openai-responses', 'openai-images', 'anthropic', 'gemini', 'azure'].includes(type)) {
    return c.json(fail(`不支持的渠道类型：${type || '(空)'}`), 400);
  }
  if (!key) return c.json(fail('缺少 key（新增渠道请先填 Key；编辑已有渠道可留空改用库存 key）'), 400);

  try {
    const models = await listUpstreamModels({ type, baseUrl, key, config });
    return c.json(ok({ models }, `拉取到 ${models.length} 个模型`));
  } catch (e: any) {
    return c.json(fail(e?.message ?? '拉取失败'), 502);
  }
});

// ---------------------------------------------------------------- model-billing（管理令牌）

/**
 * 「模型计费」页：每个启用渠道的模型（按 model_mapping 展开）怎么收费、近 7 天用量、
 * 缓存命中、有没有漏配价。一次返回整页数据，见 lib/model-billing.ts。只读。
 */
api.get('/model-billing', requireAdmin, async (c) => c.json(ok(await loadModelBilling(c.env.DB, await getOptions(c.env)))));

// ---------------------------------------------------------------- health（管理令牌）

/*
 * 健康度 = logs 里 type=2 的成功行 ∪ relay_events 里的失败行。
 *
 * 两个数据源是因为保留期不同（见 migrations/0009）。窗口默认 60 分钟：够长到
 * 有样本，够短到"刚坏"能立刻看见。
 */
const windowSeconds = (raw: string | undefined, fallback = 3600) => {
  const m = /^(\d+)([mh])$/.exec(raw ?? '');
  if (!m) return fallback;
  const n = Number(m[1]);
  return Math.min(7 * 86400, Math.max(300, m[2] === 'h' ? n * 3600 : n * 60));
};

/** oneapi 侧的「慢」线。字幕 worker 按它自己的超时另算。 */
const SLOW_MS = 20_000;

api.get('/health/channels', requireAdmin, async (c) => {
  const windowSec = windowSeconds(c.req.query('window'));
  const since = now() - windowSec;

  const [channels, successes, failures, latencies, lastErrors, cooling] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM channels ORDER BY priority DESC, id').all<ChannelRow>(),
    c.env.DB.prepare('SELECT channel_id, COUNT(*) AS n FROM logs WHERE type = 2 AND created_at >= ? GROUP BY channel_id')
      .bind(since).all<{ channel_id: number; n: number }>(),
    // inband：已经吐了内容才在流里失败的请求（stage='stream' 且 final=1，见 routes/relay.ts 的 shellInbandFailure）。
    c.env.DB.prepare(`SELECT channel_id, COUNT(*) AS n, SUM(final) AS finals,
        SUM(CASE WHEN final = 1 AND stage = 'stream' THEN 1 ELSE 0 END) AS inband
      FROM relay_events WHERE created_at >= ? GROUP BY channel_id`)
      .bind(since).all<{ channel_id: number; n: number; finals: number; inband: number | null }>(),
    c.env.DB.prepare('SELECT channel_id, elapsed_ms FROM logs WHERE type = 2 AND created_at >= ? AND elapsed_ms > 0 ORDER BY created_at DESC LIMIT 1000')
      .bind(since).all<{ channel_id: number; elapsed_ms: number }>(),
    c.env.DB.prepare(
      `SELECT channel_id, MAX(created_at) AS at, stage, status, model_name, error_text
       FROM relay_events WHERE created_at >= ? AND channel_id > 0 GROUP BY channel_id`,
    ).bind(since).all<any>(),
    listCooling(c.env),
  ]);

  const okBy = new Map((successes.results ?? []).map((r) => [r.channel_id, r.n]));
  const errBy = new Map((failures.results ?? []).map((r) => [r.channel_id, r]));
  const errAt = new Map((lastErrors.results ?? []).map((r) => [r.channel_id, r]));
  const msBy = new Map<number, number[]>();
  for (const row of latencies.results ?? []) {
    const list = msBy.get(row.channel_id) ?? [];
    list.push(row.elapsed_ms);
    msBy.set(row.channel_id, list);
  }

  const data = (channels.results ?? []).map((ch) => {
    const finals = errBy.get(ch.id)?.finals ?? 0;
    /*
     * 流内失败的请求同样落了一条用量日志（内容已经吐出去了，照常结算），但那不是成功：
     * 从成功数里扣掉，避免同一个请求既算成功又算失败。
     */
    const good = Math.max(0, (okBy.get(ch.id) ?? 0) - Number(errBy.get(ch.id)?.inband ?? 0));
    const err = errBy.get(ch.id);
    const cool = cooling.get(ch.id);
    const { p50, p95 } = percentiles(msBy.get(ch.id) ?? []);
    const last = errAt.get(ch.id);

    return {
      id: ch.id,
      name: ch.name,
      type: ch.type,
      priority: ch.priority,
      status: ch.status,
      requests: good + finals,
      successes: good,
      failures: finals,
      // 含重试中间态，用来解释「这个渠道被跳过了多少次」
      attempts_failed: err?.n ?? 0,
      success_rate: good + finals ? Number((good / (good + finals)).toFixed(4)) : null,
      p50_ms: p50,
      p95_ms: p95,
      state: deriveState({
        successes: good,
        failures: finals,
        p50Ms: p50,
        // 说清是谁关的：手动停用不是故障，系统自动禁用才是。
        disabled:
          ch.status === ChannelStatusManuallyDisabled ? 'manual'
          : ch.status === ChannelStatusAutoDisabled ? 'auto'
          : undefined,
        cooling: cool?.cooling,
        slowMs: SLOW_MS,
      }),
      cooldown: cool ?? { cooling: false, secondsLeft: 0, strike: 0 },
      test_time: ch.test_time,
      response_time: ch.response_time,
      last_error: last ? { at: last.at, stage: last.stage, status: last.status, model: last.model_name, text: last.error_text } : null,
    };
  });

  // 整体状态由服务端给（页面不再自己取最差值）：手动停用的渠道不参与打分。
  return c.json(ok({ window_sec: windowSec, overall: overallState(data.map((d) => d.state)), channels: data }));
});

api.get('/health/models', requireAdmin, async (c) => {
  const windowSec = windowSeconds(c.req.query('window'), 24 * 3600);
  const since = now() - windowSec;

  const [successes, failures, gaps] = await Promise.all([
    c.env.DB.prepare(`SELECT ${ACTUAL_MODEL} AS model_name, COUNT(*) AS n FROM logs WHERE type = 2 AND created_at >= ? GROUP BY ${ACTUAL_MODEL}`)
      .bind(since).all<{ model_name: string; n: number }>(),
    c.env.DB.prepare(`SELECT ${ACTUAL_MODEL} AS model_name, COUNT(*) AS n, SUM(final) AS finals FROM relay_events WHERE created_at >= ? GROUP BY ${ACTUAL_MODEL}`)
      .bind(since).all<{ model_name: string; n: number; finals: number }>(),
    /*
     * 路由缺口：请求了但一个渠道都匹配不上的模型。
     *
     * 这就是本次事故的形状——OneAI 只回一句「没有可用渠道」，而那句话里的模型名
     * 从来没被记下来过。LEFT JOIN abilities 的两个计数把「这个分组下真的一个都
     * 没有」和「有但都被禁用了」分开，因为两者的修法完全不同。
     *
     * 只认 final = 1：重试循环里「候选已试完」记的是 final=0，那不是缺口——
     * 模型有渠道、渠道也启用着，只是这一轮全挂了，真实原因在 upstream 事件里。
     * 令牌 ACL 拒绝走 stage='acl_denied'（403），也不该算作路由缺口。
     */
    c.env.DB.prepare(
      `SELECT e.model_name, COUNT(*) AS n, MAX(e.created_at) AS last_at,
              (SELECT COUNT(*) FROM abilities a WHERE a.model = e.model_name) AS declared,
              (SELECT COUNT(*) FROM abilities a WHERE a.model = e.model_name AND a.enabled = 1) AS enabled
       FROM relay_events e
       WHERE e.stage = 'no_channel' AND e.final = 1 AND e.created_at >= ?
       GROUP BY e.model_name ORDER BY n DESC`,
    ).bind(since).all<any>(),
  ]);

  const okBy = new Map((successes.results ?? []).map((r) => [r.model_name, r.n]));
  const errBy = new Map((failures.results ?? []).map((r) => [r.model_name, r]));
  const models = new Set([...okBy.keys(), ...errBy.keys()]);

  const data = [...models]
    .filter(Boolean)
    .map((model) => {
      const good = okBy.get(model) ?? 0;
      const finals = errBy.get(model)?.finals ?? 0;
      return {
        model,
        requests: good + finals,
        successes: good,
        failures: finals,
        success_rate: good + finals ? Number((good / (good + finals)).toFixed(4)) : null,
        state: deriveState({ successes: good, failures: finals }),
      };
    })
    .sort((a, b) => b.requests - a.requests);

  return c.json(ok({ window_sec: windowSec, models: data, missing: gaps.results ?? [] }));
});

api.get('/health/events', requireAdmin, async (c) => {
  const limit = Math.min(500, Math.max(1, Number(c.req.query('limit')) || 100));
  const offset = Math.max(0, Number(c.req.query('offset')) || 0);

  const filters: string[] = [];
  const binds: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    filters.push(sql);
    binds.push(value);
  };
  if (c.req.query('channel_id')) add('channel_id = ?', Number(c.req.query('channel_id')));
  if (c.req.query('model')) add('model_name = ?', c.req.query('model'));
  if (c.req.query('stage')) add('stage = ?', c.req.query('stage'));
  if (c.req.query('status')) add('status = ?', Number(c.req.query('status')));
  if (c.req.query('since')) add('created_at >= ?', Number(c.req.query('since')));
  const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';

  const rows = await c.env.DB.prepare(`SELECT * FROM relay_events${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...binds, limit, offset)
    .all();
  return c.json(ok(rows.results ?? []));
});

// ---------------------------------------------------------------- logs / dashboard（管理令牌）

api.get('/logs', requireAdmin, async (c) => {
  const limit = Math.min(500, Math.max(1, Number(c.req.query('limit')) || 100));
  const offset = Math.max(0, Number(c.req.query('offset')) || 0);
  const rows = await c.env.DB.prepare(
    `SELECT l.*, ch.name AS channel_name FROM logs l
     LEFT JOIN channels ch ON ch.id = l.channel_id
     ORDER BY l.id DESC LIMIT ? OFFSET ?`,
  ).bind(limit, offset).all();
  return c.json(ok(rows.results ?? []));
});

// 查询追踪只读，不触发活跃请求列表的懒回收。
api.get('/request-traces/:id', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
}, requireAdmin, async (c) => {
  const id = c.req.param('id');
  if (!TRACE_UUID.test(id)) return c.json(fail('Invalid request ID'), 400);
  try {
    const trace = await readRequestTrace(c.env, id.toLowerCase());
    if (!trace) return c.json(fail('Request trace not found'), 404);
    return c.json(ok(trace));
  } catch (error) {
    console.error('[request-traces] 查询失败：', error);
    return c.json(fail('Request trace query unavailable'), 500);
  }
});

// 活跃请求（migration 0021）：此刻仍在进行的调用 + 阶段。悬挂行（运行时强拆的调用）
// 按 started_at 懒回收，见 lib/inflight.ts。
api.get('/inflight', requireAdmin, async (c) => {
  return c.json(ok(await listInflight(c.env)));
});

api.get('/dashboard', requireAdmin, async (c) => {
  const range = c.req.query('range');
  if (range !== undefined) {
    const window = range === '1h' ? [3600, 300]
      : range === '24h' ? [86400, 3600]
      : range === '7d' ? [7 * 86400, 21600]
      : null;
    if (!window) return c.json(fail('range 必须为 1h、24h 或 7d'), 400);

    const [duration, step] = window;
    const end = now();
    const start = end - duration;
    // 窗口右端点也计入最后一个桶，不额外生成一个桶。
    const lastBucket = duration / step - 1;
    const [rows, owner] = await Promise.all([
      c.env.DB.prepare(
        `SELECT CAST(MIN((created_at - ?) / ?, ?) AS INTEGER) AS bucket, ${ACTUAL_MODEL} AS model_name,
                COUNT(*) AS count, SUM(quota) AS quota, SUM(prompt_tokens) AS prompt_tokens,
                SUM(completion_tokens) AS completion_tokens
         FROM logs WHERE type = 2 AND created_at BETWEEN ? AND ?
         GROUP BY bucket, ${ACTUAL_MODEL} ORDER BY bucket, model_name`,
      ).bind(start, step, lastBucket, start, end).all(),
      ensureOwner(c.env),
    ]);
    return c.json(ok({ start, end, step, rows: rows.results ?? [], self: { quota: owner.quota, used_quota: owner.used_quota } }));
  }

  const since = now() - 7 * 86400;

  const daily = await c.env.DB.prepare(
    `SELECT date(created_at, 'unixepoch') AS day, ${ACTUAL_MODEL} AS model_name, COUNT(*) AS count, SUM(quota) AS quota,
            SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens
     FROM logs WHERE type = 2 AND created_at >= ?
     GROUP BY day, ${ACTUAL_MODEL} ORDER BY day`,
  ).bind(since).all();

  const totals = await c.env.DB.prepare(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(quota), 0) AS quota FROM logs WHERE type = 2 AND created_at >= ?`,
  ).bind(since).first<{ requests: number; quota: number }>();

  const owner = await ensureOwner(c.env);
  return c.json(
    ok({
      daily: daily.results ?? [],
      totals: { ...totals, usd: quotaToUSD(totals?.quota ?? 0) },
      self: { quota: owner.quota, used_quota: owner.used_quota, usd: quotaToUSD(owner.quota) },
    }),
  );
});

api.get('/available-models', requireAdmin, async (c) => c.json(ok(await listModels(c.env))));

// ---------------------------------------------------------------- options（管理令牌）

api.get('/options', requireAdmin, async (c) => c.json(ok({ current: await getOptions(c.env), defaults: DEFAULT_OPTIONS })));

api.put('/options', requireAdmin, async (c) => {
  const patch = await c.req.json<Record<string, unknown>>();
  const allowed = new Set(Object.keys(DEFAULT_OPTIONS));
  const filtered = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.has(k)));
  if (!Object.keys(filtered).length) return c.json(fail('没有可保存的配置项'), 400);
  const validated = validatePricingOptions(filtered);
  if (!validated.ok) return c.json(fail(validated.error), 400);
  await setOptions(c.env, validated.patch);
  return c.json(ok(null, '已保存'));
});

// ---------------------------------------------------------------- 自检（管理令牌）

/**
 * 自检的现状与手动触发。
 *
 * 定时任务只在**有偏差时**写日志，所以"没有告警"既可能是一切正常、也可能是 cron 根本
 * 没跑。心跳把这两者分开：`lastRun` 是空的或者很旧，就说明该去看 cron 而不是庆幸。
 */
api.get('/watchdog', requireAdmin, async (c) => c.json(ok({ lastRun: await getHeartbeat(c.env) })));

/** 不想等到明天凌晨时用。和 cron 走同一个函数，免得两条路的行为漂开。 */
api.post('/watchdog/run', requireAdmin, async (c) => c.json(ok(await runWatchdog(c.env))));

/**
 * Compares the owner's materialized balance against the sum of the ledger
 * entries. Non-empty output means some write bypassed applyCredit() — the
 * drift is a symptom, the bypassing write is the bug.
 */
api.get('/reconcile', requireAdmin, async (c) => {
  const drifts = await reconcile(c.env);
  return c.json(ok({ ok: drifts.length === 0, drifts }, drifts.length ? `${drifts.length} 个账户与账本不一致` : '账本一致'));
});

/**
 * D1 的 batch 到底是不是一个事务？
 *
 * 流式计费的整个正确性论证都绕着这个问题走：`applyCreditGated()` 把「抢状态、记账、
 * 动钱」放进一个 batch，如果它原子，中间态压根不存在。而 **Cloudflare 的类型声明里
 * 对 `batch()` 的原子性只字未提**——本地 miniflare 确实包了事务
 * （`state.storage.transactionSync`），生产那段逻辑在 D1 服务端，本地无从证实。
 *
 * 与其一直挂着这个假设，不如去问一次：发一个**故意在第二条撞主键**的 batch，然后看
 * 第一条的效果还在不在。
 *
 *   n 没变  → 回滚了，batch 是原子的
 *   n 变了  → 不原子，前面的语句已经落地
 *
 * 只碰自己那张草稿表，不靠近 users / credits 一步。留着不删：重跑一次很便宜，D1 平台
 * 以后有变化能立刻发现。结论请连同日期记进 README。
 */
api.get('/diagnostics/d1-batch', requireAdmin, async (c) => {
  await c.env.DB.prepare('CREATE TABLE IF NOT EXISTS _d1_probe (id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)').run();
  await c.env.DB.prepare('INSERT INTO _d1_probe (id, n) VALUES (1, 0) ON CONFLICT(id) DO UPDATE SET n = 0').run();

  let threw = '';
  try {
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE _d1_probe SET n = n + 1 WHERE id = 1'),
      // 主键冲突，必抛。抛之前上面那条已经执行过了。
      c.env.DB.prepare('INSERT INTO _d1_probe (id, n) VALUES (1, 0)'),
    ]);
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }

  const row = await c.env.DB.prepare('SELECT n FROM _d1_probe WHERE id = 1').first<{ n: number }>();
  const n = row?.n ?? -1;
  await c.env.DB.prepare('DELETE FROM _d1_probe WHERE id = 1').run();

  if (!threw) {
    // 第二条没抛就说明这个探针本身失效了（比如主键约束没生效），结论不可信。
    return c.json(ok({ atomic: null, n, threw }, '探针失效：故意冲突的那条语句没有报错'));
  }
  const atomic = n === 0;
  return c.json(
    ok(
      { atomic, n, threw },
      atomic ? 'batch 是原子的：失败时前面的语句被回滚了' : '⚠️ batch 不原子：失败时前面的语句已经落地',
    ),
  );
});

// ---------------------------------------------------------------- CLI（管理令牌）

/**
 * 内置命令行：POST /api/cli {"command": "channel list"} → {output: 纯文本}。
 * 命令语言见 lib/cli.ts 的 help；SPA 终端页和终端里的 curl 走同一套解析。
 * 失败的命令也返回 success:true（output 里带错误），HTTP 层只对请求本身出错报错。
 */
api.post('/cli', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
}, requireAdmin, async (c) => {
  const body = await c.req.json<{ command?: string }>().catch(() => null);
  const command = String(body?.command ?? '').trim();
  if (!command) return c.json(fail('command 必填'), 400);
  // 只分派给指定的管理路由；不回源自身，也不把 CLI 请求的其它头、查询串或正文带过去。
  const result = await runCli(c.env, command, async (path: string, method: 'GET' | 'POST' | 'PUT', input?: unknown) => {
    const allowed = (method === 'POST' && /^\/(?:tokens|channels)\/[1-9]\d*\/test$/.test(path))
      || ((method === 'GET' || method === 'PUT') && /^\/channels\/[1-9]\d*\/model-probes$/.test(path))
      || (method === 'POST' && /^\/channels\/[1-9]\d*\/model-probes\/run$/.test(path));
    if (!allowed) return c.json(fail('不支持的命令行操作'), 403);

    const raw = c.req.raw;
    const request = new Request(new URL(path, raw.url), {
      method, signal: raw.signal, cf: raw.cf,
      headers: { Authorization: c.req.header('Authorization') ?? '', 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(input ?? {}),
    });
    // Node 的 Request 忽略 cf，测试环境仍需按原请求的机房模拟选路。
    if (raw.cf && !request.cf) Object.defineProperty(request, 'cf', { value: raw.cf });
    let ctx: typeof c.executionCtx | undefined;
    try { ctx = c.executionCtx; } catch { /* Hono 的本地 request 可以不传 executionCtx。 */ }
    return api.request(request, undefined, c.env, ctx);
  });
  return c.json(ok({ output: result.output, ok: result.ok }));
});

export default api;
