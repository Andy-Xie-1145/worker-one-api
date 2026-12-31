import { fixedUnitQuota } from '../lib/pricing';
import type { Adaptor, ChatRequest } from './adaptor';
import { openaiAdaptor } from './openai';

export const IMAGE_CHANNEL_TYPE = 'openai-images';
export const IMAGE_GENERATIONS_PATH = 'images/generations';
export const IMAGE_EDITS_PATH = 'images/edits';
const EDIT_FORM = Symbol('edit_form');
type EditRequest = ChatRequest & { [EDIT_FORM]?: FormData };
const MAX_EDIT_BYTES = 32 * 1024 * 1024;

export const openaiImagesAdaptor: Adaptor = {
  ...openaiAdaptor,
  name: IMAGE_CHANNEL_TYPE,
  label: 'OpenAI Images（生图）',
  supportsDecisions: false,
  buildRequest(req, ctx) {
    if (ctx.mode !== 'images') throw new Error('OpenAI Images channels only support image generations and edits');
    const path = ctx.path === IMAGE_EDITS_PATH ? IMAGE_EDITS_PATH : IMAGE_GENERATIONS_PATH;
    const built = openaiAdaptor.buildRequest(req, { ...ctx, path });
    const input = path === IMAGE_EDITS_PATH ? (req as EditRequest)[EDIT_FORM] : undefined;
    if (!input) return built;
    // Rebuild per attempt; reuse File objects without consuming the original upload again.
    const form = new FormData();
    input.forEach((value, name) => form.append(name, name === 'model' ? ctx.upstreamModel : value));
    for (const header of Object.keys(built.headers)) {
      if (/^(content-type|content-length|transfer-encoding)$/i.test(header)) delete built.headers[header];
    }
    // fetch sets a Content-Type with a boundary matching the serialized form.
    return { ...built, body: form };
  },
};
const MAX_IMAGES = 10;

export function validateImageRequest(body: any): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Expected a JSON object';
  if (typeof body.model !== 'string' || !body.model.trim()) return "Field 'model' must be a non-empty string";
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) return "Field 'prompt' must be a non-empty string";
  if (body.n !== undefined && (!Number.isInteger(body.n) || body.n < 1 || body.n > MAX_IMAGES)) {
    return `Field 'n' must be an integer between 1 and ${MAX_IMAGES}`;
  }
  if ((body.stream !== undefined && body.stream !== false) || body.partial_images !== undefined) {
    return 'Streaming and partial images are not supported by this endpoint';
  }
}

type EditInput = { body: EditRequest } | { error: string; status: 400 | 413 | 415 };
const invalidEdit = (error: string): EditInput => ({ error, status: 400 });
const tooLarge = (): EditInput => ({ error: 'Image edit request exceeds 32 MiB', status: 413 });
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const filePart = (value: unknown): boolean => value instanceof Blob && value.size > 0;
const imageReference = (value: any): boolean => value != null && (nonEmpty(value.image_url) !== nonEmpty(value.file_id));

/** Parse only after auth. Bound buffered uploads even when Content-Length is absent. */
export async function readImageEdit(request: Request): Promise<EditInput> {
  const header = request.headers.get('content-type') ?? '';
  const media = header.split(';')[0].trim().toLowerCase();
  if (media !== 'multipart/form-data' && media !== 'application/json') {
    return { error: 'Image edits require multipart/form-data or application/json', status: 415 };
  }
  if (Number(request.headers.get('content-length')) > MAX_EDIT_BYTES) return tooLarge();
  let size = 0;
  let oversized = false;
  const stream = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_EDIT_BYTES) {
        oversized = true;
        controller.error(new Error('Image edit request too large'));
      } else controller.enqueue(chunk);
    },
  }));
  const bounded = new Response(stream, { headers: { 'Content-Type': header } });
  try {
    if (media === 'application/json') {
      const raw = await bounded.json<any>();
      const invalid = validateImageRequest(raw);
      if (invalid) return invalidEdit(invalid);
      if (raw.images !== undefined && (!Array.isArray(raw.images) || raw.images.length < 1 || raw.images.length > 16 || !raw.images.every(imageReference))) {
        return invalidEdit("Field 'images' must contain 1–16 image_url or file_id references");
      }
      if (!raw.images && !nonEmpty(raw.previous_request_id)) return invalidEdit("Provide 'images' or 'previous_request_id'");
      if (raw.mask != null && !imageReference(raw.mask)) return invalidEdit("Field 'mask' must be an image_url or file_id reference");
      return { body: { ...raw, model: raw.model.trim() } };
    }
    const form = await bounded.formData();
    for (const key of ['model', 'prompt', 'n', 'stream', 'partial_images', 'mask']) {
      if (form.getAll(key).length > 1) return invalidEdit(`Field '${key}' must not be repeated`);
    }
    const n = form.get('n');
    const streamFlag = form.get('stream');
    const body = {
      model: form.get('model'), prompt: form.get('prompt'),
      n: n == null ? undefined : typeof n === 'string' && /^\d+$/.test(n) ? Number(n) : NaN,
      stream: streamFlag == null ? undefined : streamFlag !== 'false',
      partial_images: form.has('partial_images') ? form.get('partial_images') : undefined,
    };
    const invalid = validateImageRequest(body);
    if (invalid) return invalidEdit(invalid);
    const files = [...form.getAll('image'), ...form.getAll('image[]')];
    if (!files.length || files.length > 16 || !files.every(filePart)) return invalidEdit("Upload 1–16 files with 'image' or 'image[]'");
    if (form.has('mask') && !filePart(form.get('mask'))) return invalidEdit("Field 'mask' must be a non-empty file");
    return { body: { ...body, model: (body.model as string).trim(), [EDIT_FORM]: form } };
  } catch {
    return oversized ? tooLarge() : invalidEdit(`Malformed ${media} image edit request`);
  }
}

/** An explicit channel price is also the opt-in for sending this model to the Images API. */
export function imageUnitQuota(config: Record<string, any>, upstreamModel: string): number | null {
  const prices = config.image_generation_prices;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices) || !Object.hasOwn(prices, upstreamModel)) return null;
  return fixedUnitQuota({ mode: 'image', usd: prices[upstreamModel] });
}

export function deliveredImageCount(json: any, requested: number): number | null {
  const images = json?.data;
  if (!Array.isArray(images) || !images.length || images.length > requested) return null;
  return images.every((image) => nonEmpty(image?.b64_json) || nonEmpty(image?.url)) ? images.length : null;
}
