import { fixedUnitQuota } from '../lib/pricing';
import type { Adaptor } from './adaptor';
import { openaiAdaptor } from './openai';

export const IMAGE_CHANNEL_TYPE = 'openai-images';
export const IMAGE_GENERATIONS_PATH = 'images/generations';

export const openaiImagesAdaptor: Adaptor = {
  ...openaiAdaptor,
  name: IMAGE_CHANNEL_TYPE,
  label: 'OpenAI Images（生图）',
  supportsDecisions: false,
  buildRequest(req, ctx) {
    if (ctx.mode !== 'images') throw new Error('OpenAI Images channels only support image generations');
    return openaiAdaptor.buildRequest(req, { ...ctx, path: IMAGE_GENERATIONS_PATH });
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

/** An explicit channel price is also the opt-in for sending this model to the Images API. */
export function imageUnitQuota(config: Record<string, any>, upstreamModel: string): number | null {
  const prices = config.image_generation_prices;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices) || !Object.hasOwn(prices, upstreamModel)) return null;
  return fixedUnitQuota({ mode: 'image', usd: prices[upstreamModel] });
}

export function deliveredImageCount(json: any, requested: number): number | null {
  const images = json?.data;
  if (!Array.isArray(images) || !images.length || images.length > requested) return null;
  const nonEmpty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  return images.every((image) => nonEmpty(image?.b64_json) || nonEmpty(image?.url)) ? images.length : null;
}
