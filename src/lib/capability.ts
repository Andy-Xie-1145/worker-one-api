import type { Env } from '../types';
import type { Options } from './options';
import { stripAliasPrefix } from './pricing/llm';
import { IMAGE_CHANNEL_TYPE } from '../relay/images';

/**
 * 模型能力分诊。
 *
 * 起因是 Jev：它在 OpenRouter 上只接受 Decisions API（`/api/alpha/decisions`），
 * 请求体是 state/questions 而不是 messages，根本没有 chat/completions 这条路。
 * 标准 /v1/models 是不分协议的名称目录。模型发错端点时，由本模块的能力规则
 * 在请求上游前拒绝；Gemini 原生目录和计费等专用视图也复用这套规则。
 *
 * 第一版不动数据库：能力是**模型固有属性**（Jev 在哪个渠道上都只会决策），
 * 不是渠道配置，所以它属于代码里的常量表，和价格表同一个性质。真要给运维留口子，
 * options.DecisionOnlyModels 可以不发版就追加名字。
 */
export type Capability = 'chat' | 'decisions';

/**
 * 内置的 decision-only 模型前缀，匹配前先剥厂商前缀（见 stripAliasPrefix）。
 * 所以 `~typesafe/jev-latest`、`typesafe/jev-1.13`、`jev-latest` 都命中同一条。
 */
const DECISION_ONLY_PREFIXES = ['jev'];

/** 这个模型是不是只能走 /v1/decisions。 */
export function isDecisionOnlyModel(model: string, options?: Options, channelDeclared?: Set<string>): boolean {
  const name = (model ?? '').trim();
  if (!name) return false;
  // 运维追加的名字按原样匹配：写进配置的是客户端实际发来的那个串。
  // Array.isArray 不是多余的——配置是运维手写的 JSON，写成字符串的话
  // String.prototype.includes 会变成子串匹配，把一整批模型静悄悄地判成决策模型。
  const extra = Array.isArray(options?.DecisionOnlyModels) ? options!.DecisionOnlyModels : [];
  if (extra.includes(name)) return true;
  const bare = stripAliasPrefix(name);
  if (extra.includes(bare)) return true;
  // decisions 类型渠道的模型自动视为决策模型（channelDeclared 由调用方查库注入）。
  if (channelDeclared?.has(name) || channelDeclared?.has(bare)) return true;
  return DECISION_ONLY_PREFIXES.some((prefix) => bare.startsWith(prefix));
}

/**
 * `decisions` / `systemone` 类型渠道声明出的决策模型全集：只挂在这两类启用渠道上、
 * 且不在任何启用 chat 渠道上的模型（两边都挂的模型两扇门都开）。
 *
 * 一条聚合 SQL 拿全量；查询失败按空集处理（分诊退回静态规则，不拦请求）。
 */
export async function channelDeclaredDecisionOnly(env: Env): Promise<Set<string>> {
  try {
    const rows = await env.DB.prepare(
      `SELECT a.model AS model,
              MAX(CASE WHEN c.type IN ('decisions', 'systemone') THEN 1 ELSE 0 END) AS on_decision,
              MAX(CASE WHEN c.type NOT IN ('decisions', 'systemone') THEN 1 ELSE 0 END) AS on_chat
         FROM abilities a JOIN channels c ON c.id = a.channel_id
        WHERE a.enabled = 1 AND c.status = 1 AND c.type <> '${IMAGE_CHANNEL_TYPE}'
        GROUP BY a.model`,
    ).all<{ model: string; on_decision: number; on_chat: number }>();
    return new Set(
      (rows.results ?? []).filter((r) => r.on_decision === 1 && r.on_chat === 0).map((r) => r.model),
    );
  } catch (error) {
    console.error('[capability] 决策渠道模型扫描失败，按空集处理：', error);
    return new Set();
  }
}

export function modelCapability(model: string, options?: Options, channelDeclared?: Set<string>): Capability {
  return isDecisionOnlyModel(model, options, channelDeclared) ? 'decisions' : 'chat';
}

/** 按能力筛一份专用模型名单。 */
export function filterByCapability(models: string[], capability: Capability, options?: Options, channelDeclared?: Set<string>): string[] {
  return models.filter((m) => modelCapability(m, options, channelDeclared) === capability);
}
