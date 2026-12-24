/**
 * 临时抓包（持续截获，用完整段删除，不进主干）。
 *
 * 目的：把经过网关的请求完整落盘——客户端→网关、网关→上游的每一次尝试，各自的
 * 请求头/请求体/响应头/响应体。写入 D1 的临时表 capture_blobs，由诊断脚本搬回本地。
 *
 * 约束（每一条都是硬要求）：
 *   - 抓包任何一步出错都**放行原始流量**：诊断代码绝不能改变线上请求的结果；
 *     连续写失败 5 次后本实例停止抓包，不再白白消耗 CPU；
 *   - KV 里的 capture:pause = "1" 是暂停开关（每实例最多 15 秒重查一次）；
 *   - 鉴权字段（authorization / x-api-key / x-goog-api-key / api-key / cookie /
 *     set-cookie，以及 URL 里的 key 类查询参数）一律脱敏，不落盘；
 *   - 上游响应与客户端响应都是 tee 一份旁路读取，交给中继/客户端的那一份原样不动；
 *   - 内存有预算：单个正文最多 4 Mi 字符，一次抓包全部正文合计最多 12 Mi 字符（按实际
 *     读入记账），超出截断并标记——不让一条超大请求把 Worker 撑爆（那会连带影响线上请求）。
 *
 * 存储：刚到达时先写一份 kind='start'（至少保住请求侧），响应结束后写 kind='full'。
 * 文本按 UTF-8 字节切块（每块 ≤ 500 KB，不在多字节字符中间切），行带 (seq, parts)。
 */
import type { Env } from '../types';

const PAUSE_KEY = 'capture:pause';
const PAUSE_RECHECK_MS = 15_000;
const SECRET_HEADERS = new Set(['authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'cookie', 'set-cookie', 'proxy-authorization']);
const SECRET_PARAMS = /^(key|api_key|apikey|access_token|token)$/i;
const PER_BODY_CHARS = 4 * 1024 * 1024;
const TOTAL_CHARS = 12 * 1024 * 1024;
const CHUNK_BYTES = 500_000;
const TAP_WAIT_MS = 15_000;
const MAX_FAILURES = 5;

export interface WireRequest { url: string; method: string; headers: Record<string, string>; body: string; bodyTruncated: boolean }
export interface WireResponse { status: number; headers: Record<string, string>; body: string; bodyTruncated: boolean }
export interface UpstreamCapture {
  attempt: number;
  channel: { id: number; name: string; type: string };
  request: WireRequest;
  response?: WireResponse;
  error?: string;
}
export interface CaptureBundle {
  id: string;
  startedAt: string;
  colo?: string;
  state: 'started' | 'complete';
  meta: Record<string, unknown>;
  client: { request: WireRequest; response?: WireResponse };
  upstream: UpstreamCapture[];
  /** 以下都不序列化。 */
  budget: { used: number };
  clientRequestRead: Promise<void>;
  pending: Array<Promise<void>>;
}

function redactHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of headers) out[name] = SECRET_HEADERS.has(name.toLowerCase()) ? `<redacted ${value.length} chars>` : value;
  return out;
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const name of [...u.searchParams.keys()]) if (SECRET_PARAMS.test(name)) u.searchParams.set(name, '<redacted>');
    return u.toString();
  } catch {
    return url;
  }
}

/** 实际读入多少记多少账：每个正文有上限，所有正文合计也有上限；并行读取时各自看剩余额度。 */
function take(bundle: CaptureBundle, piece: string, already: number): { kept: string; truncated: boolean } {
  const room = Math.min(PER_BODY_CHARS - already, TOTAL_CHARS - bundle.budget.used);
  const kept = room < piece.length ? piece.slice(0, Math.max(0, room)) : piece;
  bundle.budget.used += kept.length;
  return { kept, truncated: piece.length > kept.length };
}

/** 发出去之前还拿得到的请求体（字符串/字节）；流式请求体不在这里读。 */
async function wireBody(body: unknown, bundle: CaptureBundle): Promise<{ body: string; bodyTruncated: boolean }> {
  if (body == null) return { body: '', bodyTruncated: false };
  let text: string;
  try {
    if (typeof body === 'string') text = body;
    else if (body instanceof ArrayBuffer) text = new TextDecoder().decode(body);
    else if (ArrayBuffer.isView(body)) text = new TextDecoder().decode(body as Uint8Array);
    else if (body instanceof URLSearchParams) text = body.toString();
    else if (typeof Blob !== 'undefined' && body instanceof Blob) text = await body.text();
    else return { body: `<not captured: ${Object.prototype.toString.call(body)}>`, bodyTruncated: false };
  } catch (e: any) {
    return { body: `<capture failed: ${e?.message ?? e}>`, bodyTruncated: false };
  }
  const got = take(bundle, text, 0);
  return { body: got.kept, bodyTruncated: got.truncated };
}

/** 旁路读完一个流并解码成文本；读失败不抛，把原因写进文本。 */
async function readAll(stream: ReadableStream<Uint8Array> | null, bundle: CaptureBundle): Promise<{ body: string; bodyTruncated: boolean }> {
  if (!stream) return { body: '', bodyTruncated: false };
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = decoder.decode(value, { stream: true });
      if (truncated) continue; // 超额了：继续把流读完（不让 tee 积压），只是不再保存
      const got = take(bundle, piece, text.length);
      text += got.kept;
      truncated = got.truncated;
    }
    const tail = truncated ? '' : decoder.decode();
    if (tail) {
      const got = take(bundle, tail, text.length);
      text += got.kept;
      truncated = got.truncated;
    }
  } catch (e: any) {
    text += `\n[capture: body read failed: ${e?.message ?? e}]`;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 已取消的流可能不允许 releaseLock，无妨。
    }
  }
  return { body: text, bodyTruncated: truncated };
}

const NO_BODY_STATUS = new Set([204, 205, 304]);

/** 旁路读 `response` 的体；交给调用方的那一份用 tee 分出来，字节完全一致。 */
function tapResponse(bundle: CaptureBundle, response: Response, record: (part: { body: string; bodyTruncated: boolean }) => void): Response {
  if (!response.body || NO_BODY_STATUS.has(response.status)) return response;
  const [served, tapped] = response.body.tee();
  bundle.pending.push(readAll(tapped, bundle).then(record));
  return new Response(served, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** 暂停开关的查询记忆，按 KV 绑定（即按环境）隔离：每个环境最多 15 秒查一次 KV。 */
const pauseMemo = new WeakMap<object, { checkedAt: number; paused: boolean }>();
let failures = 0;

/** 本次请求要不要抓。未暂停就抓；本实例已连续失败过就不再抓。 */
export async function captureEnabled(env: Env): Promise<boolean> {
  if (failures >= MAX_FAILURES) return false;
  let memo = pauseMemo.get(env.CACHE);
  if (!memo || Date.now() - memo.checkedAt > PAUSE_RECHECK_MS) {
    let nowPaused = false;
    try {
      nowPaused = (await env.CACHE.get(PAUSE_KEY)) === '1';
    } catch {
      nowPaused = false; // KV 读失败不代表用户要求暂停；真要停会直接撤掉这版部署。
    }
    memo = { checkedAt: Date.now(), paused: nowPaused };
    pauseMemo.set(env.CACHE, memo);
  }
  return !memo.paused;
}

const active = new WeakMap<Request, CaptureBundle>();

/** 请求刚到达：登记客户端侧请求（请求体在后台读，不拖慢中继）。 */
export function captureBegin(request: Request): CaptureBundle {
  const bundle: CaptureBundle = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    startedAt: new Date().toISOString(),
    colo: (request as unknown as { cf?: { colo?: string } }).cf?.colo,
    state: 'started',
    meta: {},
    client: {
      request: { url: redactUrl(request.url), method: request.method, headers: redactHeaders(request.headers), body: '', bodyTruncated: false },
    },
    upstream: [],
    budget: { used: 0 },
    clientRequestRead: Promise.resolve(),
    pending: [],
  };
  active.set(request, bundle);
  const cloned = request.clone();
  bundle.clientRequestRead = readAll(cloned.body, bundle).then((part) => {
    bundle.client.request = { ...bundle.client.request, ...part };
  });
  return bundle;
}

export function captureOf(request: Request): CaptureBundle | undefined {
  return active.get(request);
}

/**
 * 记一次上游尝试：发出前的请求，以及上游返回的原始响应（tee 旁路）。
 * `send` 是原本要执行的那次 fetch；这里的返回值语义与它完全一致。
 */
export async function captureUpstream(
  bundle: CaptureBundle,
  info: { channel: { id: number; name: string; type: string }; url: string; method: string; headers: Record<string, string>; body: unknown },
  send: () => Promise<Response>,
): Promise<Response> {
  const entry: UpstreamCapture = {
    attempt: bundle.upstream.length + 1,
    channel: { id: info.channel.id, name: info.channel.name, type: info.channel.type },
    request: { url: redactUrl(info.url), method: info.method, headers: redactHeaders(new Headers(info.headers)), ...(await wireBody(info.body, bundle)) },
  };
  bundle.upstream.push(entry);
  try {
    const response = await send();
    const status = response.status;
    const headers = redactHeaders(response.headers);
    return tapResponse(bundle, response, (part) => {
      entry.response = { status, headers, ...part };
    });
  } catch (e: any) {
    entry.error = `fetch failed: ${e?.message ?? e}`;
    throw e;
  }
}

/** 网关给客户端的响应：tee 旁路记录，交给客户端的那一份原样不动。 */
export function captureClientResponse(bundle: CaptureBundle, response: Response): Response {
  const status = response.status;
  const headers = redactHeaders(response.headers);
  return tapResponse(
    bundle,
    response,
    (part) => {
      bundle.client.response = { status, headers, ...part };
    },
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 落盘。final = true 时先等旁路读取（有上限），再写完整版。任何失败只记日志并计数。 */
export async function captureStore(env: Env, bundle: CaptureBundle, final: boolean): Promise<void> {
  try {
    if (final) await Promise.race([Promise.all(bundle.pending), sleep(TAP_WAIT_MS)]);
    else await Promise.race([bundle.clientRequestRead, sleep(TAP_WAIT_MS)]);
    const { pending, budget, clientRequestRead, ...rest } = bundle;
    const text = JSON.stringify({ ...rest, state: final ? 'complete' : 'started' });
    const bytes = new TextEncoder().encode(text);
    const parts = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    const kind = final ? 'full' : 'start';
    const at = Math.floor(Date.now() / 1000);
    const insert = env.DB.prepare('INSERT INTO capture_blobs (cap_id, kind, seq, parts, created_at, data) VALUES (?, ?, ?, ?, ?, ?)');
    let seq = 0;
    let from = 0;
    for (;;) {
      let to = Math.min(bytes.length, from + CHUNK_BYTES);
      // 不在多字节字符中间切：切点落在续字节上就往前挪。
      if (to < bytes.length) while (to > from && (bytes[to] & 0xc0) === 0x80) to--;
      const data = bytes.length ? new TextDecoder().decode(bytes.subarray(from, to)) : '';
      await insert.bind(bundle.id, kind, seq, parts, at, data).run();
      seq++;
      from = to;
      if (from >= bytes.length) break;
    }
    failures = 0;
  } catch (e) {
    failures++;
    console.error('[capture] store failed:', (e as any)?.message ?? e);
  }
}
