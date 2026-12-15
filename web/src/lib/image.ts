/* 图片附件处理：格式校验、大图自动缩放压缩（防 Retina 巨幅截图撑爆内存/隧道）、DataURL 辅助。 */
import type { AllowedImageMime, ImageAttachment } from './types';

export const MAX_IMAGES = 6;
const MAX_RAW_BYTES = 5 * 1024 * 1024; // 单张上限 5MB
const RESIZE_CHECK_BYTES = 512 * 1024; // 超过 512KB 才解码检查分辨率，小截图零开销直通
const RESIZE_TRIGGER_BYTES = 1.5 * 1024 * 1024;
const MAX_EDGE = 2048; // Claude Vision 推荐长边不超过 ~1568-2048px

const ALLOWED = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isSupportedImageMime(mime: string): mime is AllowedImageMime {
  return ALLOWED.has(mime.toLowerCase());
}

export function imageDataUrl(img: { mediaType: string; data: string }): string {
  return `data:${img.mediaType};base64,${img.data}`;
}

function parseDataUrl(dataUrl: string): { mediaType: AllowedImageMime; data: string } {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/i.exec(dataUrl);
  if (!m) throw new Error('图片编码格式不受支持');
  return { mediaType: m[1].toLowerCase() as AllowedImageMime, data: m[2] };
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取图片失败'));
    r.onabort = () => reject(new Error('已取消读取图片'));
    r.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('解码图片失败'));
    img.src = src;
  });
}

function approxBytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

let imgSeq = 1;

export async function fileToImageAttachment(file: File): Promise<ImageAttachment> {
  const mime = (file.type || '').toLowerCase();
  if (!isSupportedImageMime(mime)) {
    throw new Error('仅支持 PNG、JPEG、GIF、WebP 格式图片');
  }

  const rawUrl = await readAsDataUrl(file);
  let parsed = parseDataUrl(rawUrl);

  // 非 GIF 大图：按长边 2048px 等比缩放，必要时转 WebP 压缩（保留透明通道）
  if (mime !== 'image/gif' && file.size > RESIZE_CHECK_BYTES) {
    try {
      const img = await loadImage(rawUrl);
      const longest = Math.max(img.naturalWidth, img.naturalHeight);
      if (longest > MAX_EDGE || file.size > RESIZE_TRIGGER_BYTES) {
        const scale = longest > MAX_EDGE ? MAX_EDGE / longest : 1;
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, w, h);
          const targetMime = mime === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
          let compressed = canvas.toDataURL(targetMime, 0.88);
          if (!compressed.startsWith(`data:${targetMime}`)) {
            compressed = canvas.toDataURL('image/jpeg', 0.86);
          }
          const candidate = parseDataUrl(compressed);
          if (candidate.data.length < parsed.data.length) {
            parsed = candidate;
          }
        }
      }
    } catch {
      // 解码失败则回退使用原图继续做体积校验
    }
  }

  if (approxBytes(parsed.data) > MAX_RAW_BYTES) {
    throw new Error('单张图片不能超过 5MB，请裁剪或压缩后重试');
  }

  return {
    id: `img_${Date.now()}_${imgSeq++}`,
    mediaType: parsed.mediaType,
    data: parsed.data,
    name: file.name || undefined,
  };
}
