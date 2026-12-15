import { useEffect, useRef, useState } from 'react';
import { Ellipsis, FileDown, LoaderCircle, Pencil, Pin, PinOff, Star, StarOff, Trash2 } from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import type { SessionMeta } from '@/lib/types';

interface Props {
  session: SessionMeta;
  saving: boolean;
  onPin: () => void;
  onFavorite: () => void;
  onRename: () => void;
  onExport: (trigger: HTMLButtonElement | null) => void;
  onDelete: () => void;
}

const itemClass = 'flex min-h-9 max-lg:min-h-11 items-center gap-2.5 rounded-lg px-3 text-[13px] outline-none data-highlighted:bg-accent data-disabled:opacity-50';

export function SessionActions({ session, saving, onPin, onFavorite, onRename, onExport, onDelete }: Props) {
  const [confirming, setConfirming] = useState(false);
  const confirmation = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pin = session.pinnedAt ? '取消置顶' : '置顶会话';
  const favorite = session.favorite ? '取消收藏' : '收藏会话';
  const PinIcon = session.pinnedAt ? PinOff : Pin;
  const StarIcon = session.favorite ? StarOff : Star;

  // 确认态只属于这一行，跨组移动、点到其他区域或移开键盘焦点时自动取消。
  useEffect(() => {
    if (!confirming) return;
    const outside = (event: Event) => {
      if (!confirmation.current?.contains(event.target as Node)) setConfirming(false);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [confirming]);

  if (confirming) {
    return (
      <div ref={confirmation} className="flex shrink-0 items-center gap-1 text-xs"
        onKeyDown={e => { if (e.key === 'Escape') setConfirming(false); }}>
        <button type="button" autoFocus className="min-h-8 max-lg:min-h-11 px-2 text-muted-foreground"
          onClick={() => setConfirming(false)}>取消</button>
        <button type="button" title="再次点击确认删除"
          className="min-h-8 max-lg:min-h-11 px-2 rounded-lg bg-destructive text-destructive-foreground"
          onClick={() => { setConfirming(false); onDelete(); }}>确认删除</button>
      </div>
    );
  }

  return (
    <DropdownMenu.Root onOpenChange={open => { if (open) moveFocus.current = false; }}>
      <DropdownMenu.Trigger
        ref={trigger}
        type="button" title="会话操作" aria-label={`会话操作，${session.title}`} disabled={saving}
        className="grid size-8 max-lg:size-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-background hover:text-foreground data-[state=open]:bg-background data-[state=open]:text-primary"
      >
        {saving ? <LoaderCircle size={15} className="animate-spin" /> : <Ellipsis size={17} />}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end" sideOffset={4} collisionPadding={8}
          onCloseAutoFocus={e => { if (moveFocus.current) e.preventDefault(); }}
          className="z-[60] w-44 max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          <DropdownMenu.Item title={pin} onSelect={onPin} disabled={!session.recordKey} className={itemClass}>
            <PinIcon size={15} /> {pin}
          </DropdownMenu.Item>
          <DropdownMenu.Item title={favorite} onSelect={onFavorite} disabled={!session.recordKey} className={itemClass}>
            <StarIcon size={15} /> {favorite}
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="mx-1 my-1 h-px bg-border" />
          <DropdownMenu.Item title="重命名会话" className={itemClass}
            onSelect={() => { moveFocus.current = true; onRename(); }}>
            <Pencil size={15} /> 重命名会话
          </DropdownMenu.Item>
          <DropdownMenu.Item title="导出 Markdown" className={itemClass} disabled={!session.recordKey}
            onSelect={() => { moveFocus.current = true; onExport(trigger.current); }}>
            <FileDown size={15} /> 导出 Markdown
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="mx-1 my-1 h-px bg-border" />
          <DropdownMenu.Item title="删除会话" className={itemClass + ' text-destructive'}
            onSelect={() => { moveFocus.current = true; setConfirming(true); }}>
            <Trash2 size={15} /> 删除会话
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
