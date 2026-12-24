import type { Env } from '../types';

export type CreditReason = 'trial' | 'grant' | 'purchase' | 'consume' | 'refund' | 'budget' | 'adjust';

export interface ApplyCreditArgs {
  userId: number;
  /** Signed: positive credits, negative debits. */
  delta: number;
  reason: CreditReason;
  /** Idempotency key. A repeat with the same non-empty ref is rejected as a duplicate. */
  ref?: string;
  /**
   * When true (the default for debits), the balance is not allowed to go
   * negative and the call fails instead. Settlement passes false: the service
   * was already delivered, so the charge must land even if it overdraws.
   */
  guard?: boolean;
  /** Extra statements to commit alongside the ledger row. */
  also?: D1PreparedStatement[];
  /**
   * ref 是刚生成、不可能重复的（如预扣的 uuid）——跳过那次去重查询。
   *
   * 只在**能证明唯一**的地方传 true。它省的是每个中继请求热路径上的一次 D1 往返；
   * 结算和退款绝不能传，那两处正要靠去重来互斥。
   */
  assumeNew?: boolean;
  /**
   * 这笔钱是用哪种货币买的（'CNY' | 'USD'）。只有充值行有意义。
   * 历史遗留列：多币种钱包已随平台生态移除，新写入一律记 'USD'，仅供对账参考。
   */
  currency?: string;
  /** 成交那一刻的汇率，1 USD = rateE4 / 10000 该币种。冻结不重算。 */
  rateE4?: number;
  /** 原币金额（分 / cent），带符号，仅供展示与对账。 */
  amountMinor?: number;
}

export type ApplyCreditResult =
  | { ok: true; balance: number; duplicate?: false }
  | { ok: true; balance: number; duplicate: true }
  | { ok: false; reason: 'insufficient' | 'no_such_user'; balance?: number };

/** Commit the ledger, balance, and caller statements in one D1 transaction. */
export async function applyCredit(env: Env, args: ApplyCreditArgs): Promise<ApplyCreditResult> {
  const { userId, delta, reason, ref = '', also = [], amountMinor = 0 } = args;
  const currency = args.currency || 'USD';
  const rateE4 = args.rateE4 || 10_000;
  const guard = args.guard ?? delta < 0;

  if (ref && !args.assumeNew && (await isDuplicate(env, ref))) {
    const balance = await getBalance(env, userId);
    return { ok: true, balance, duplicate: true };
  }

  // A rejected guard or missing user produces NULL balance_after. Its existing
  // NOT NULL constraint aborts the entire batch, including caller statements.
  // The unique ref is claimed before any balance or caller side effects run.
  const stmts = [
    env.DB.prepare(
      `INSERT INTO credits (user_id, delta, reason, ref, balance_after, created_at, currency, rate_e4, amount_minor)
       VALUES (?1, ?2, ?3, ?4,
         (SELECT quota + ?2 FROM users WHERE id = ?1${guard ? ' AND quota + ?2 >= 0' : ''}),
         ?5, ?6, ?7, ?8)`,
    ).bind(userId, delta, reason, ref, Math.floor(Date.now() / 1000), currency, rateE4, amountMinor),
    env.DB.prepare('UPDATE users SET quota = quota + ?1 WHERE id = ?2 RETURNING quota').bind(delta, userId),
    ...also,
  ];
  try {
    const results = await env.DB.batch(stmts);
    const row = results[1]?.results?.[0] as { quota: number } | undefined;
    if (!row) throw new Error('Atomic credit batch did not return the updated balance');
    return { ok: true, balance: row.quota };
  } catch (error) {
    if (ref && isUniqueViolation(error)) {
      const balance = await getBalance(env, userId);
      return { ok: true, balance, duplicate: true };
    }
    const message = error instanceof Error ? `${error.message} ${(error.cause as Error | undefined)?.message ?? ''}` : String(error);
    if (/NOT NULL constraint failed:\s*credits\.balance_after\b/i.test(message)) {
      const exists = await env.DB.prepare('SELECT quota FROM users WHERE id = ?').bind(userId).first<{ quota: number }>();
      if (!exists) return { ok: false, reason: 'no_such_user' };
      return { ok: false, reason: 'insufficient', balance: exists.quota };
    }
    throw error;
  }
}

/**
 * 门控谓词：这笔账的账本行已经落地。
 *
 * 每一条 `also` 语句都要追加它，绑定同一个 ref。所以那些语句**必须已经带 WHERE**。
 */
const CREDIT_LANDED = 'EXISTS (SELECT 1 FROM credits WHERE ref = ?)';

export interface GatedStatement {
  /** 必须已经带 WHERE 子句——本模块会往后面追加 ` AND <门控>`。 */
  sql: string;
  binds: unknown[];
}

export interface ApplyCreditGatedArgs {
  userId: number;
  delta: number;
  reason: CreditReason;
  /** 必填且非空。它同时是幂等键和门控依据。 */
  ref: string;
  /** 追加到账本 INSERT 的守门条件，可以引用别名 `u`（users 那一行）。 */
  guardSql: string;
  guardBinds?: unknown[];
  /** 在账本行之前执行的语句（比如抢结算权的 CAS）。不门控。 */
  before?: GatedStatement[];
  /** 与这笔账同生共死的语句。会被自动追加门控谓词。 */
  also?: GatedStatement[];
  currency?: string;
  rateE4?: number;
  amountMinor?: number;
}

export type ApplyCreditGatedResult =
  /** 账本行插进去了，余额和附加语句都跟着做了。 */
  | { applied: true; duplicate: false }
  /** 守门条件不成立（余额不够 / 前置状态不对），什么都没发生。 */
  | { applied: false; duplicate: false }
  /** 这个 ref 之前就用过了。整批回滚，什么都没发生。 */
  | { applied: false; duplicate: true };

/**
 * Commit a guarded credit together with caller CAS and dependent statements.
 * D1 batch executes these statements transactionally. The non-empty unique ref
 * serializes competing settlement and recovery attempts. Dependent statements
 * require the credit row, so a rejected guard leaves them unchanged.
 * RETURNING id reports whether this batch inserted the credit.
 */
export async function applyCreditGated(env: Env, args: ApplyCreditGatedArgs): Promise<ApplyCreditGatedResult> {
  const { userId, delta, reason, ref, guardSql, guardBinds = [], before = [], also = [], amountMinor = 0 } = args;
  const currency = args.currency || 'USD';
  const rateE4 = args.rateE4 || 10_000;
  const createdAt = Math.floor(Date.now() / 1000);

  const stmts = [
    ...before.map((s) => env.DB.prepare(s.sql).bind(...s.binds)),
    env.DB.prepare(
      `INSERT INTO credits (user_id, delta, reason, ref, balance_after, created_at, currency, rate_e4, amount_minor)
       SELECT ?, ?, ?, ?, u.quota + ?, ?, ?, ?, ?
         FROM users u
        WHERE u.id = ? AND (${guardSql})
       RETURNING id`,
    ).bind(userId, delta, reason, ref, delta, createdAt, currency, rateE4, amountMinor, userId, ...guardBinds),
    env.DB.prepare(`UPDATE users SET quota = quota + ? WHERE id = ? AND ${CREDIT_LANDED}`).bind(delta, userId, ref),
    ...also.map((s) => env.DB.prepare(`${s.sql} AND ${CREDIT_LANDED}`).bind(...s.binds, ref)),
  ];

  let results;
  try {
    results = await env.DB.batch(stmts);
  } catch (error) {
    if (isUniqueViolation(error)) return { applied: false, duplicate: true };
    throw error;
  }

  const inserted = (results[before.length]?.results ?? []).length > 0;
  return inserted ? { applied: true, duplicate: false } : { applied: false, duplicate: false };
}

/** Identify the credit ref constraint across D1's wrapped SQLite errors. */
function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${(error.cause as Error | undefined)?.message ?? ''}` : String(error);
  return /UNIQUE constraint failed:\s*credits\.ref\b/i.test(message);
}

/** 兼容旧名。 */
const isDuplicateRef = isUniqueViolation;

async function isDuplicate(env: Env, ref: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS hit FROM credits WHERE ref = ?').bind(ref).first<{ hit: number }>();
  return !!row;
}

export async function getBalance(env: Env, userId: number): Promise<number> {
  const row = await env.DB.prepare('SELECT quota FROM users WHERE id = ?').bind(userId).first<{ quota: number }>();
  return row?.quota ?? 0;
}

export interface Reconciliation {
  user_id: number;
  username: string;
  materialized: number;
  ledger_sum: number;
  drift: number;
}

/**
 * Compares each account's materialized balance against the ledger. A non-zero
 * drift means some write bypassed applyCredit() — that is the bug to hunt, not
 * the number.
 *
 * LEFT JOIN（而不是内连接）：让「有余额却完全没有账本行」的账户也现形——
 * 恰恰是那种「余额 UPDATE 成功、账本 INSERT 失败」的事故形态。合法的零余额
 * 无账本账户（quota=0）不会误报。
 */
export async function reconcile(env: Env): Promise<Reconciliation[]> {
  const rows = await env.DB.prepare(
    `SELECT u.id AS user_id, u.username, u.quota AS materialized, COALESCE(SUM(c.delta), 0) AS ledger_sum
     FROM users u
     LEFT JOIN credits c ON c.user_id = u.id
     GROUP BY u.id
     HAVING u.quota != COALESCE(SUM(c.delta), 0)`,
  ).all<Omit<Reconciliation, 'drift'>>();
  return (rows.results ?? []).map((r) => ({ ...r, drift: r.materialized - r.ledger_sum }));
}
