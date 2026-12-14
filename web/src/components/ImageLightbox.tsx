/* 图片大图预览弹层：点击消息或输入框中的缩略图放大查看，支持 Esc / 点击遮罩关闭。 */
import { useEffect } from 'react';
import { X } from 'lucide-react';
import { setState, useStore } from '@/lib/store';

export function ImageLightbox() {
  const src = useStore((s) => s.previewImage);

  useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setState({ previewImage: null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [src]);

  if (!src) return null;

  return (
    <div
      role="dialog"
      aria-label="图片预览"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-xs p-4"
      onClick={() => setState({ previewImage: null })}
    >
      <button
        type="button"
        onClick={() => setState({ previewImage: null })}
        title="关闭预览 (Esc)"
        className="absolute top-4 right-4 rounded-full bg-black/60 p-2 text-white/80 hover:text-white hover:bg-black/80 transition"
      >
        <X size={20} />
      </button>
      <img
        src={src}
        alt="预览大图"
        className="max-w-[92vw] max-h-[88vh] rounded-lg object-contain shadow-2xl select-none"
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
}
