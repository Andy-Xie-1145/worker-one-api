/**
 * service_tier（服务档位）：按「渠道 + 模型」配置的档位规则、各上游方言的写法翻译，
 * 以及 OpenAI 的 `OpenAI-Service-Tier` 请求头规则。
 *
 * ## 配置（channels.config）
 *
 *   "service_tier": {
 *     "gpt-6.1-sol":    { "tiers": ["default", "fast", "ultrafast"], "default": "fast" },
 *     "gpt-6-astra":    { "tiers": ["ultrafast"], "default": "ultrafast", "force": true },
 *     "gemini-3.8-flash": "flex"        // 简写 = { "tiers": ["flex"], "default": "flex" }
 *   }
 *
 *   - tiers    允许的档位清单。**没列的模型一个档位都不支持**：调用方指定 → 400，网关也不注入。
 *   - default  调用方没指定时自动注入的档位（必须 ∈ tiers）。
 *   - force    true = 只用 default：调用方指定的档位必须等于 default，否则 400。
 *
 * 模型名按「渠道声明的名字 → model_mapping 后的上游名 → 客户端请求名」依次匹配。
 *
 * ## 为什么是清单，而不是原样透传
 *
 * 档位直接决定价格。写错的档位名上游多半回 400，那还算好；**静默忽略的更糟**——调用方
 * 以为在用 flex 省一半钱，实际按标准价收。所以一条渠道上「这个模型到底支持哪些档位」
 * 必须由运维显式声明，网关只放行声明过的。
 *
 * ## 各家方言的档位名不一样
 *
 *   OpenAI    default / flex / fast（旧名 priority，同一个档位）/ ultrafast / auto / scale
 *   Gemini    flex / priority，不传 = 标准档
 *   Anthropic 请求里只能写 auto（有优先容量就用）/ standard_only
 *
 * 跨方言时由 toUpstreamServiceTier 翻译。计费变量 `service_tier` 默认取**发出去**的档位——
 * HPD 这类上游按请求参数收费、回显不可信；渠道 config 写 `service_tier_billing: "served"`
 * 才取上游实际报告的档位（见 routes/relay.ts 的 tierBilling）。
 */

export interface ServiceTierRule {
  /** 允许的档位清单。 */
  tiers: string[];
  /** 调用方没指定时自动注入的档位。 */
  default?: string;
  /** true = 只用 default：调用方指定的档位必须等于 default。 */
  force?: boolean;
}

export type ServiceTierRules = Record<string, ServiceTierRule>;

const isName = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function normalizeRule(raw: unknown, model: string): { ok: true; rule: ServiceTierRule } | { ok: false; error: string } {
  if (isName(raw)) return { ok: true, rule: { tiers: [raw], default: raw } };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `service_tier.${model} 必须是档位字符串或 {tiers, default?, force?} 对象` };
  }
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.tiers) || !o.tiers.length || !o.tiers.every(isName)) {
    return { ok: false, error: `service_tier.${model}.tiers 必须是非空的档位名数组` };
  }
  const rule: ServiceTierRule = { tiers: [...new Set(o.tiers as string[])] };
  if (o.default !== undefined) {
    if (!isName(o.default)) return { ok: false, error: `service_tier.${model}.default 必须是档位名` };
    if (!rule.tiers.includes(o.default)) return { ok: false, error: `service_tier.${model}.default（${o.default}）必须在 tiers 里` };
    rule.default = o.default;
  }
  if (o.force !== undefined) {
    if (typeof o.force !== 'boolean') return { ok: false, error: `service_tier.${model}.force 必须是布尔值` };
    if (o.force && !rule.default) return { ok: false, error: `service_tier.${model}：force 需要同时给 default（强制的就是这个默认档位）` };
    if (o.force) rule.force = true;
  }
  return { ok: true, rule };
}

/** 保存渠道时校验 `config.service_tier`：坏配置在这里拦下，不等到请求时才发现。没配 = 合法（都不支持）。 */
export function validateServiceTierConfig(raw: unknown): { ok: true; rules: ServiceTierRules } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, rules: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'service_tier 必须是 { 模型名: 规则 } 对象' };
  const rules: ServiceTierRules = {};
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isName(model)) return { ok: false, error: 'service_tier 的键必须是模型名' };
    const r = normalizeRule(value, model);
    if (!r.ok) return r;
    rules[model] = r.rule;
  }
  return { ok: true, rules };
}

/** 请求期取规则。存量合法性由保存入口保证；真坏了就当没配（都不支持）并打日志，不拖垮请求。 */
export function parseServiceTierRules(config: Record<string, any> | null | undefined): ServiceTierRules {
  const r = validateServiceTierConfig(config?.service_tier);
  if (r.ok) return r.rules;
  console.error(`[service_tier] 渠道配置非法，按「不支持任何档位」处理：${r.error}`);
  return {};
}

export type TierDecision =
  /** 用这个档位发往上游；tier 为空 = 不带档位（上游按它的标准档）。 */
  | { kind: 'tier'; tier?: string }
  /** 这个渠道本次不可用：调用方要的档位这里不给。 */
  | { kind: 'refused'; code: 'service_tier_not_supported' | 'service_tier_forced'; message: string };

/**
 * 这个请求在这条渠道上用什么档位。
 *
 * OpenAI 方言里 fast 与 priority 是同一个档位的两个名字（官方：两者可互换；GPT-5.6 及更早的
 * 模型对 fast 的请求会回显 priority），所以在 OpenAI 形状的渠道上清单里写了任何一个，
 * 另一个也放行，forced 的相等判断同理。
 */
export function decideServiceTier(
  rules: ServiceTierRules,
  modelNames: string[],
  callerTier: string | undefined,
  model: string,
  channelType: string,
  channelName: string,
): TierDecision {
  const rule = modelNames.map((n) => rules[n]).find(Boolean);
  if (!callerTier) return { kind: 'tier', tier: rule?.default };
  // 别名只对别名表里的名字生效：两个都不在表里的名字查出来都是 undefined，不能因此算相等。
  const same = (a: string | undefined, b: string | undefined): boolean =>
    !!a && !!b && (a === b || (isOpenAiShaped(channelType) && ALIASES[a] !== undefined && ALIASES[a] === ALIASES[b]));
  const allowed = (t: string): boolean => !!rule && rule.tiers.some((x) => same(x, t));
  if (!allowed(callerTier)) {
    const supported = rule ? rule.tiers.join(', ') : 'none';
    return {
      kind: 'refused',
      code: 'service_tier_not_supported',
      message: `service_tier "${callerTier}" is not supported for model ${model} on channel "${channelName}" (supported: ${supported})`,
    };
  }
  if (rule!.force && !same(callerTier, rule!.default)) {
    return {
      kind: 'refused',
      code: 'service_tier_forced',
      message: `service_tier "${callerTier}" is not allowed for model ${model} on channel "${channelName}": it serves the model with a fixed service_tier "${rule!.default}"`,
    };
  }
  return { kind: 'tier', tier: callerTier };
}

const isOpenAiShaped = (channelType: string): boolean => channelType === 'openai' || channelType === 'openai-responses' || channelType === 'azure';
/** OpenAI 方言里的同义档位：归一后的名字用于相等判断和计费变量。 */
const ALIASES: Record<string, string> = { fast: 'fast', priority: 'fast' };

/**
 * 把档位名归一：OpenAI 形状的渠道把旧名 priority 归一成 fast（两者同价，表达式里只需要写
 * fast 一个名字）；其余方言原样（Gemini / Anthropic 的 priority 是它们自己的档位名）。
 *
 * 上游**报告**的档位和网关发出去的档位（计费依据的默认值）都先过这一道。
 */
export function reportedServiceTier(channelType: string | undefined, served: string | undefined): string | undefined {
  if (!served) return undefined;
  return isOpenAiShaped(channelType ?? '') ? (ALIASES[served] ?? served) : served;
}

/**
 * 中枢的档位名 → 这条渠道方言里的写法。返回空 = 这个档位在该方言里就是「不传字段」（标准档）。
 *
 * 调用方给的档位已经在清单里，所以只会出现各家的标准/快速说法之间的换算：
 *   - Anthropic 请求里只能写 auto / standard_only；
 *   - Gemini 的标准档是不传字段，OpenAI 说法的 fast 对应它的 priority。
 */
export function toUpstreamServiceTier(channelType: string, tier: string): string | undefined {
  const standard = tier === 'default' || tier === 'standard' || tier === 'standard_only';
  if (channelType === 'anthropic') {
    if (standard || tier === 'flex') return 'standard_only';
    if (ALIASES[tier] === 'fast' || tier === 'ultrafast') return 'auto';
    return tier;
  }
  if (channelType === 'gemini') {
    if (standard) return undefined;
    if (tier === 'fast') return 'priority';
    return tier;
  }
  // openai / openai-responses / azure：OpenAI 的写法原样；别家的「标准档」说法换成不传。
  return standard && tier !== 'default' ? undefined : tier;
}

/**
 * OpenAI 的 `OpenAI-Service-Tier` 请求头要不要带、带什么值。
 *
 * 官方说明（Fast mode FAQ）：这个头是可选的，可选值只有 fast 和 ultrafast，带了就必须和
 * 请求体里的 service_tier 一致。所以只在 fast / ultrafast 时带，且值与请求体相同。
 */
export function openAiServiceTierHeader(tier: string | undefined): string | undefined {
  return tier === 'fast' || tier === 'ultrafast' ? tier : undefined;
}
