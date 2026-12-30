import type { CliResult } from './cli';
import { parseModelProbeConfig, type ProbeConfig } from './model-probe-config';

export type CliRequest = (path: string, method: 'GET' | 'POST' | 'PUT', body?: unknown) => Promise<Response>;
const fail = (output: string): CliResult => ({ ok: false, output });
const success = (output: string): CliResult => ({ ok: true, output });
const pretty = (value: unknown) => JSON.stringify(value, null, 2);

interface ProbeView {
  model: string; supported: boolean; config: ProbeConfig | null;
  last_result: { status?: string } | null; blocked_until: number; next_run_at: number | null;
}
interface ProbeList {
  models: ProbeView[]; runtime_ready: boolean; runtime_issues: string[]; mail_issues: string[]; webhook_issues: string[];
}

/** 调用现有管理操作；不把图片正文、上游请求或失败响应体直接复制到终端。 */
export async function adminCommand(tokens: string[], request: CliRequest): Promise<CliResult> {
  const [group, action, id, ...args] = tokens;
  if (!/^[1-9]\d*$/.test(id ?? '') || !Number.isSafeInteger(Number(id))) return fail(`请提供有效的正整数 ID，见 help ${group}`);
  const path = `/${group === 'token' ? 'tokens' : 'channels'}/${id}`;
  if (group !== 'probe') {
    const token = group === 'token';
    const model = args[0]?.startsWith('--') ? undefined : args.shift();
    const usage = token ? 'token test <id> <模型> [--mode chat|images|decisions] [--tier 档位] [--live] [--confirm-image]' : 'channel test <id> [模型] [--confirm-image]';
    if (token && !model?.trim()) return fail(`用法：${usage}`);
    const body: Record<string, unknown> = { model };
    while (args.length) {
      const flag = args.shift();
      if (flag === '--confirm-image' && !body.confirm_image_generation) body.confirm_image_generation = true;
      else if (token && flag === '--live' && !body.live) body.live = true;
      else if (token && (flag === '--mode' || flag === '--tier') && args[0] && !args[0].startsWith('--')) {
        const field = flag === '--mode' ? 'mode' : 'service_tier';
        if (field in body) return fail(`用法：${usage}`);
        body[field] = args.shift();
      } else return fail(`用法：${usage}`);
    }
    if (token && body.confirm_image_generation && !body.live) return fail('生图确认需要 --live，可能产生费用');
    const response = await request(`${path}/test`, 'POST', body);
    const { success: ok, data, message } = await response.json() as {
      success: boolean; message: string; data?: { allowed?: boolean; passed?: boolean; image?: unknown; reason?: string; elapsed_ms?: number };
    };
    if (!ok || !data) return fail(token ? message : `渠道测试失败：${message.split('\n')[0].split('：')[0]}`);
    if (!token) return success(message);
    const { image, reason, ...route } = data;
    const passed = data.allowed === true && (!body.live || data.passed === true);
    const title = `${body.live ? '实测' : '模拟'}${passed ? '通过' : '失败'}`;
    return { ok: passed, output: [title, pretty(route), ...(reason ? [body.live && data.allowed ? reason.split('\n')[0].split('：')[0] : reason] : [])].join('\n') };
  }

  const [model, value] = args;
  const endpoint = `${path}/model-probes`;
  if (action === 'run') {
    if (!model || args.length !== 2 || value !== '--confirm') return fail('用法：probe run <渠道ID> <模型> --confirm（会请求上游，可能收费）');
    const res = await request(`${endpoint}/run`, 'POST', { model, confirm: true });
    const result = await res.json() as { success: boolean; message: string };
    return { ok: result.success, output: result.message };
  }
  if (!(action === 'list' && !args.length || action === 'show' && args.length === 1 && model || action === 'set' && args.length >= 2 && model)) {
    return fail('用法：probe list <渠道ID> | show <渠道ID> <模型> | set <渠道ID> <模型> <JSON> | run <渠道ID> <模型> --confirm');
  }
  const response = await request(endpoint, 'GET');
  const result = await response.json() as { success: boolean; message: string; data: ProbeList };
  if (!result.success) return fail(result.message);
  const { models, ...runtime } = result.data;
  if (action === 'list') {
    const rows = models.map(row => [row.model, !row.supported ? '不支持' : row.config?.enabled ? '启用' : '停用', row.last_result?.status ?? '未检测', row.next_run_at ? new Date(row.next_run_at * 1000).toISOString() : '—'].join('  '));
    return success(['模型  状态  最近结果  下次检测（UTC）', ...rows, pretty(runtime)].join('\n'));
  }
  const selected = models.find(row => row.model === model);
  if (!selected) return fail('渠道未列出该模型');
  if (action === 'show') return success(pretty({ ...selected, ...runtime }));
  let patch: unknown;
  try { patch = JSON.parse(args.slice(1).join(' ')); } catch { return fail('请提供合法的探针 JSON 对象'); }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) return fail('探针修改必须为非空 JSON 对象');
  const parsed = parseModelProbeConfig({ enabled: false, ...selected.config, ...patch });
  if (!parsed.ok) return fail(parsed.error);
  if (selected.config && JSON.stringify(parsed.config) === JSON.stringify(selected.config)) return success('配置未变化，保留已有检测记录');
  const saved = await request(endpoint, 'PUT', { model, config: parsed.config });
  const answer = await saved.json() as { success: boolean; message: string };
  return { ok: answer.success, output: answer.success ? `已保存 ${model}（${parsed.config.enabled ? '启用' : '停用'}）` : answer.message };
}
