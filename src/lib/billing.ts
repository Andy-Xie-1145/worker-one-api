import { type Env, type TokenRow, type UserRow, LogTypeConsume, TokenStatusExhausted } from '../types';
import { calcQuotaDetailed, quotaFromRates, quotaToUSD, LLM_PRICING_VERSION } from './pricing';
import type { RateSet, PriceSource, PriceSpec } from './pricing/llm';
import { resolveRates } from './pricing/llm';
import type { ExprTrace } from './pricing/expr';
import { applyCreditGated, applyCredit } from './ledger';
import type { Options } from './options';

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  /** Subset of prompt_tokens served from the vendor's prompt cache, when reported. */
  cached_tokens?: number;
  /** 5 分钟 TTL 缓存写入 token（Anthropic cache_creation.ephemeral_5m_input_tokens）。 */
  cache_write_5m_tokens?: number;
  /** 1 小时 TTL 缓存写入 token（Anthropic cache_creation.ephemeral_1h_input_tokens）。 */
  cache_write_1h_tokens?: number;
  /**
   * OpenRouter / OpenAI 报的缓存**写入**（prompt_tokens_details.cache_write_tokens）。
   * 只进 billing_meta 供审计，按普通输入价计——绝不当成缓存命中，也绝不让它影响金额。
   */
  cache_write_tokens?: number;
}

/**
 * Reserves an estimated charge before the upstream call.
 *
 * The reservation is what makes concurrency safe: 预扣是一条**原子链**
 * （applyCreditGated：账本行先行，账户余额守卫和 Key 硬上限守卫都长在同一个
 * WHERE 上），N 个并发请求不可能各自通过检查、各花各的——任何一个守卫失败，
 * 整条链一个字节都不写。
 *
 * `tokens.remain_quota` 是这把 Key 的**硬消费上限**：不限额令牌（unlimited）
 * 完全不受约束；限额令牌在预扣那一刻就被守卫挡住，并发下也不许越过 0。
 * 结算（postConsume）仍允许找平时把 Key 扣成负数——服务已交付，钱必须入账。
 */
export async function preConsume(
  env: Env,
  token: TokenRow,
  user: UserRow,
  amount: number,
  /**
   * 这笔预留的账本标识（`pre:<tokenId>:<uuid>`）。
   *
   * 它不是为了幂等——uuid 按构造不会重复——而是为了**事后能找回没结算的预留**：
   * 客户端半路断开时整个请求会被运行时拆掉，postConsume 和 refund 都没机会跑，
   * 那笔预扣就永远挂在账上。有了这个 ref，回收器才能把它认出来退回去
   * （lib/watchdog.ts 的 reclaimAbandonedReservations）。
   */
  ref?: string,
): Promise<{ ok: boolean; message?: string }> {
  if (amount <= 0) return { ok: true };

  // Cheap early rejection off the (possibly stale) cached token row. The
  // authoritative check is the guarded chain below; this only avoids the
  // round trip for tokens that are obviously exhausted.
  if (!token.unlimited_quota && token.remain_quota < amount) {
    return { ok: false, message: '令牌额度不足' };
  }

  /*
   * 原子预扣：账本行（INSERT ... SELECT，带全部守卫）先行，余额/计数/Key 扣减
   * 全部 EXISTS 门控在它身上——前缀提交不产生任何效果。
   *
   * 守卫（guardSql 里的 ? 依次为 guardBinds）：
   *   u.quota + delta >= 0            账户余额不许扣穿
   *   unlimited = 1                   不限额令牌跳过 Key 守卫
   *   t.remain_quota >= amount        Key 硬上限：并发下同样不许越过
   */
  const unlimited = token.unlimited_quota ? 1 : 0;
  const result = await applyCreditGated(env, {
    userId: user.id,
    delta: -amount,
    reason: 'consume',
    ref: ref ?? '',
    guardSql: 'u.quota + ? >= 0 AND (? = 1 OR (SELECT t.remain_quota FROM tokens t WHERE t.id = ?) >= ?)',
    guardBinds: [-amount, unlimited, token.id, amount],
    also: [
      { sql: 'UPDATE users SET request_count = request_count + 1 WHERE id = ?', binds: [user.id] },
      {
        sql: 'UPDATE tokens SET remain_quota = remain_quota - ? WHERE id = ? AND unlimited_quota = ? AND remain_quota >= ?',
        binds: [amount, token.id, unlimited, amount],
      },
    ],
  });

  if (!result.applied) {
    if (result.duplicate) return { ok: true }; // uuid ref 不可能重复；防御性放行
    // 守卫失败：查一眼是谁拦的，错误信息点名责任方。
    const tk = !token.unlimited_quota
      ? await env.DB.prepare('SELECT remain_quota FROM tokens WHERE id = ?').bind(token.id).first<{ remain_quota: number }>()
      : null;
    if (tk && tk.remain_quota < amount) return { ok: false, message: '令牌额度不足' };
    const fresh = await env.DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first<{ quota: number }>();
    if ((fresh?.quota ?? 0) < amount) return { ok: false, message: '用户额度不足' };
    return { ok: false, message: '用户不存在' };
  }
  return { ok: true };
}

/** Settles the difference between the reservation and real usage, and writes the log row. */
export async function postConsume(
  env: Env,
  args: {
    token: TokenRow;
    user: UserRow;
    channelId: number;
    modelName: string;
    /** model_mapping 之后的真实模型名。请求名没定价时按它查价，见 pricing/llm.ts 的 resolvePrice。 */
    upstreamModel?: string;
    usage: Usage;
    preConsumed: number;
    options: Options;
    elapsedMs: number;
    content?: string;
    /** 运维追踪与结算标识独立；重试可能换结算标识，不换请求 ID。 */
    trace?: {
      requestId: string;
      protocol: string;
      attempt: number;
      outcome: 'gateway_finished' | 'stream_failed' | 'client_cancelled';
    };
    /**
     * 结算标识（`fin:<tokenId>:<uuid>`，与预留的 ref 同一个后缀）。
     *
     * `credits.ref` 上的唯一索引让它同时成为**互斥令牌**：结算和回收器的退款抢同
     * 一个 ref，谁先写谁赢，晚到的被当成重复跳过。所以一笔预留不可能既被退掉又被
     * 扣掉——这正是回收器敢在 15 分钟后无条件退款的前提。
     */
    settleRef?: string;
    /**
     * 预扣时钉住的计费身份产物（费率 + 来源 + trace）。传入就**直接用它结算**，
     * 不再重新查价——两次解析之间配置/时间函数可能变化，前后不一致会让找平出错。
     * 缺省时回退到重新解析（老调用方/测试的兼容路径）。
     */
    billing?: {
      rates: RateSet;
      source: PriceSource;
      via?: 'requested' | 'upstream';
      billingModel?: string;
      trace?: ExprTrace;
      /** 预扣时用的价格 spec：带分档表达式的费率在结算时按**实测 token 数**重判档。 */
      spec?: PriceSpec;
      /** 预扣时刻：分档重求值时传给时间函数，保持与预扣同一时间语义。 */
      pinTime?: Date;
      /** 请求级数量（费率表达式里的 `n`）。 */
      n?: number;
      /** 发往上游的服务档位（没走档位为空）。只用于审计（billing_meta.requested_service_tier）。 */
      serviceTier?: string;
    };
    /** Fixed tariffs reuse the pre-consume unit and price identity, never re-resolve the price. */
    fixedBilling?: {
      mode: 'image' | 'request'; unitQuota: number; imageCount?: number;
      billingModel: string; via: 'requested' | 'upstream'; source: PriceSource; serviceTier?: string;
    };
    /** 计费依据的档位：费率表达式里的 `service_tier`。由中继定好（见 routes/relay.ts 的 tierBilling）。 */
    billedServiceTier?: string;
    /** 上游报告的实际服务档位；与计费依据不同时另记进 billing_meta.served_service_tier。 */
    reportedServiceTier?: string;
  },
): Promise<number> {
  const { token, user, channelId, modelName, usage, preConsumed, options, elapsedMs } = args;
  let detail: { quota: number; source: PriceSource; trace?: ExprTrace };
  const fixed = args.fixedBilling;
  const requestedTier = args.billing?.serviceTier ?? fixed?.serviceTier;
  const serviceTier = args.billedServiceTier || requestedTier;
  if (fixed) {
    detail = { quota: fixed.unitQuota * (fixed.mode === 'image' ? fixed.imageCount ?? 0 : 1), source: fixed.source };
  } else if (args.billing) {
    /*
     * 分档费率按上游实测 token 数重判档。预扣时的 context 只有字符估算
     * （JSON 长度÷3，中文被高估 2~3 倍），34 万 token 的中文载荷会被估过
     * 50 万分档线、按长档双倍计费（2026-11-13 实况）。这里用上游回报的
     * prompt_tokens 对**同一个 spec** 重新求值——计费身份/来源仍然钉住，
     * 只有档位回归实测；pinTime 让时间函数与预扣同时刻，语义不变。
     * 服务档位（`service_tier` 变量）在预扣和结算之间也可能变：默认不变（都是发出去的
     * 档位）；按上游实际报告计费的渠道，结算时换成它报告的档位。
     * 重新求值失败 → 保守沿用预扣钉住的费率。
     */
    let rates = args.billing.rates;
    let tier = args.billing.trace?.matchedTier;
    if (args.billing.spec) {
      const re = resolveRates(
        args.billing.spec,
        { context: Math.max(0, usage.prompt_tokens), n: args.billing.n ?? 1, service_tier: serviceTier ?? null },
        undefined,
        args.billing.pinTime,
      );
      if (re.ok) {
        rates = re.rates;
        if (re.trace.matchedTier) tier = re.trace.matchedTier;
      }
    }
    detail = {
      quota: quotaFromRates(rates, usage),
      source: args.billing.source,
      trace: { ...args.billing.trace, ...(tier ? { matchedTier: tier } : {}) },
    };
  } else {
    detail = calcQuotaDetailed(modelName, usage, options, args.upstreamModel);
  }
  const quota = detail.quota;
  const delta = quota - preConsumed;
  const now = Math.floor(Date.now() / 1000);

  const pricePart = detail.trace?.matchedTier ? `，计费档「${detail.trace.matchedTier}」` : '';
  const cachePart =
    usage.cache_write_5m_tokens || usage.cache_write_1h_tokens
      ? `，缓存写入 ${usage.cache_write_5m_tokens ?? 0}/${usage.cache_write_1h_tokens ?? 0}`
      : '';
  const upstreamPart = args.upstreamModel && args.upstreamModel !== modelName ? `，渠道模型 ${args.upstreamModel}` : '';
  const serviceTierPart = serviceTier ? `，服务档位 ${serviceTier}` : '';
  const content =
    args.content ??
    (fixed
      ? `${fixed.mode === 'image' ? `按张计费：${fixed.imageCount} 张图片` : '按请求计费：1 次'}，消耗 $${quotaToUSD(quota).toFixed(6)}${upstreamPart}`
      : `输入 ${usage.prompt_tokens} tokens${usage.cached_tokens ? `（缓存命中 ${usage.cached_tokens}）` : ''}${cachePart}，` +
        `输出 ${usage.completion_tokens} tokens${pricePart}${serviceTierPart}，消耗 $${quotaToUSD(quota).toFixed(6)}${upstreamPart}`);

  const also: D1PreparedStatement[] = [
    env.DB.prepare('UPDATE users SET used_quota = used_quota + ? WHERE id = ?').bind(quota, user.id),
    env.DB.prepare('UPDATE tokens SET used_quota = used_quota + ?, accessed_time = ? WHERE id = ?').bind(quota, now, token.id),
    env.DB.prepare('UPDATE channels SET used_quota = used_quota + ? WHERE id = ?').bind(quota, channelId),
    env.DB.prepare(
      `INSERT INTO logs (user_id, created_at, type, content, username, token_name, model_name, upstream_model, quota, prompt_tokens, completion_tokens, channel_id, elapsed_ms, billing_meta,
                         request_id, trace_protocol, trace_attempt, trace_outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      user.id, now, LogTypeConsume, content, user.username, token.name, modelName, args.upstreamModel ?? '', quota,
      usage.prompt_tokens, usage.completion_tokens, channelId, elapsedMs,
      // billing_meta（0016）：「模型计费」页的缓存命中/价格版本都从这列聚合。
      // 部署顺序是先迁移后发版，这里不做缺列兼容分支。
      JSON.stringify({
        pricing_version: LLM_PRICING_VERSION,
        billing_model: fixed?.billingModel ?? args.billing?.billingModel ?? modelName,
        source: detail.source,
        via: fixed?.via ?? args.billing?.via ?? null,
        billing_mode: fixed?.mode ?? 'token',
        ...(fixed?.imageCount !== undefined ? { image_count: fixed.imageCount } : {}),
        ...(fixed?.mode === 'image' ? { image_unit_quota: fixed.unitQuota } : {}),
        ...(fixed?.mode === 'request' ? { request_count: 1, request_unit_quota: fixed.unitQuota } : {}),
        cached_tokens: usage.cached_tokens ?? 0,
        cache_write_5m_tokens: usage.cache_write_5m_tokens ?? 0,
        cache_write_1h_tokens: usage.cache_write_1h_tokens ?? 0,
        cache_write_tokens: usage.cache_write_tokens ?? 0,
        ...(args.billing?.trace?.matchedTier ? { tier: args.billing.trace.matchedTier } : {}),
        // 服务档位：service_tier 是计费依据；requested_service_tier 是网关发往上游的；
        // served_service_tier 是上游报告实际服务的——与计费依据不同才记（被降级，或回显不可信）。
        ...(serviceTier ? { service_tier: serviceTier } : {}),
        ...(requestedTier ? { requested_service_tier: requestedTier } : {}),
        ...(args.reportedServiceTier && args.reportedServiceTier !== serviceTier ? { served_service_tier: args.reportedServiceTier } : {}),
      }),
      args.trace?.requestId ?? null,
      args.trace?.protocol ?? null,
      args.trace?.attempt ?? null,
      args.trace?.outcome ?? null,
    ),
  ];
  if (delta !== 0 && !token.unlimited_quota) {
    also.push(env.DB.prepare('UPDATE tokens SET remain_quota = remain_quota - ? WHERE id = ?').bind(delta, token.id));
  }

  // Unguarded on purpose: the response was already delivered, so the charge has
  // to land even when the real usage overran the reservation and overdraws the
  // balance. Blocking here would mean giving the call away for free.
  const settled = await applyCredit(env, { userId: user.id, delta: -delta, reason: 'consume', guard: false, also, ref: args.settleRef });
  // 回收器已经把这笔预留退掉了（迟到的结算）。钱和日志都不再写，否则会双重记账。
  if ('duplicate' in settled && settled.duplicate) return 0;
  /*
   * 这里**不**主动失效令牌缓存。
   *
   * 配额是否够用的权威判断在 D1 的守卫 SQL（preConsume 的 guardSql），KV 里的
   * token 行只是加速层；让它按 60s TTL 自然过期即可。早期实现每个请求都
   * delete 一次 token 缓存，免费额度下 delete 只有 1000/天，直接被请求量打爆
   * （2026-11-03 实测 2983 次/天）。管理端改令牌（token set/on/off/del）仍会显式
   * 失效，所以不存在「改了配置一小时不生效」的问题。
   */

  if (!token.unlimited_quota) {
    await env.DB.prepare('UPDATE tokens SET status = ? WHERE id = ? AND remain_quota <= 0').bind(TokenStatusExhausted, token.id).run();
  }
  return quota;
}

/** Returns a reservation when the upstream call failed outright. */
export async function refund(env: Env, token: TokenRow, user: UserRow, amount: number, ref?: string): Promise<void> {
  if (amount <= 0) return;
  const also = token.unlimited_quota
    ? []
    : [env.DB.prepare('UPDATE tokens SET remain_quota = remain_quota + ? WHERE id = ?').bind(amount, token.id)];
  // 用结算 ref 退款：和 postConsume 抢同一个唯一键，退过就扣不成、扣过就退不了。
  await applyCredit(env, { userId: user.id, delta: amount, reason: 'refund', also, ref });
  // 同上：不失效令牌缓存（配额守卫在 D1，缓存按 TTL 自然过期）。
}
