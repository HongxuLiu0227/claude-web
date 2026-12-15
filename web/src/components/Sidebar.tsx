/* 侧边栏：按 cwd 分组的历史会话列表（组头 sticky）、重命名与两步确认删除、客户端搜索、底部 Claude 版本。
 * 桌面常驻，移动端用模态抽屉，只挂载一份会话列表。 */
import { useEffect, useMemo, useState } from 'react';
import { Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { setState, useStore } from '@/lib/store';
import { deleteSession, openSession, renameSession } from '@/lib/sessions';
import { cn } from '@/lib/utils';
import type { SessionMeta } from '@/lib/types';

function timeAgo(ms: number): string {
  const d = Date.now() - ms;
  if (d < 60e3) return '刚刚';
  if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
  if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
  if (d < 7 * 86400e3) return Math.floor(d / 86400e3) + ' 天前';
  const dt = new Date(ms);
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}

function shortPath(p: string): string {
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}

const desktop = window.matchMedia('(min-width: 64rem)');

export function Sidebar() {
  const open = useStore((s) => s.sidebarOpen);
  const [wide, setWide] = useState(desktop.matches);
  useEffect(() => {
    const resize = () => {
      setWide(desktop.matches);
      setState({ sidebarOpen: false });
    };
    desktop.addEventListener('change', resize);
    return () => desktop.removeEventListener('change', resize);
  }, []);

  if (wide) {
    return (
      <aside className="hidden lg:flex w-72 shrink-0 flex-col bg-card border-r border-border">
        <SidebarContent />
      </aside>
    );
  }
  return (
    <Dialog.Root open={open} onOpenChange={(sidebarOpen) => setState({ sidebarOpen })}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <Dialog.Content asChild aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            // 编辑时 Esc 先取消重命名，避免抽屉先关闭。
            if (e.isComposing || (e.target instanceof HTMLInputElement && e.target.hasAttribute('data-rename'))) {
              e.preventDefault();
            }
          }}>
          <aside className="fixed left-0 top-[var(--view-top)] z-50 flex h-[var(--view-height)] w-[min(20rem,88vw)] flex-col bg-card border-r border-border animate-in slide-in-from-left">
            <Dialog.Title className="sr-only">会话列表</Dialog.Title>
            <SidebarContent />
          </aside>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SidebarContent() {
  const sessions = useStore((s) => s.sessions);
  const loaded = useStore((s) => s.sessionsLoaded);
  const chatId = useStore((s) => s.chatId);
  const sessionId = useStore((s) => s.sessionId);
  const boot = useStore((s) => s.boot);
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  /* 按 cwd 分组，保持全局 mtime 倒序（服务端已排好） */
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? sessions.filter((s) => (s.title + ' ' + s.cwd).toLowerCase().includes(q))
      : sessions;
    const map = new Map<string, SessionMeta[]>();
    for (const s of filtered) {
      const list = map.get(s.cwd) || [];
      list.push(s);
      map.set(s.cwd, list);
    }
    return [...map.entries()];
  }, [sessions, query]);

  const commitRename = (s: SessionMeta) => {
    if (editingId !== (s.recordKey || s.id) || s.conflict) return;
    setEditingId(null);
    const next = editValue.trim();
    const prevCustom = s.customTitle || '';
    if (next === s.title && (next === prevCustom || !prevCustom)) return;
    void renameSession(s, next);
  };

  return (
    <>
      <div className="flex items-center justify-between px-4 h-14 border-b border-border shrink-0">
        <div className="flex items-center gap-2 font-semibold">
          <span className="text-primary text-lg">✦</span> Claude Web
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setState({ newChatOpen: true })}
            className="grid place-items-center max-lg:size-11 rounded-lg p-1.5 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            title="新建对话"
          >
            <Plus size={17} />
          </button>
          <button
            type="button"
            onClick={() => setState({ sidebarOpen: false })}
            className="lg:hidden grid place-items-center size-11 rounded-lg p-1.5 text-muted-foreground hover:text-foreground"
            title="关闭"
          >
            <X size={17} />
          </button>
        </div>
      </div>

      <div className="px-3 py-2 shrink-0">
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => { setQuery(e.target.value); setConfirmDeleteId(null); }}
            placeholder="搜索会话…"
            className="w-full rounded-lg bg-secondary border border-border pl-8 pr-3 py-1.5 text-xs outline-none placeholder:text-muted-foreground focus:border-primary/50"
          />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
        {loaded && !groups.length && (
          <div className="text-center text-xs text-muted-foreground py-8">
            {query ? '没有匹配的会话' : '还没有历史会话。点右上角 ＋ 新建一个。'}
          </div>
        )}
        {groups.map(([cwd, list]) => (
          <div key={cwd} className="mb-1">
            <div className="sticky top-0 z-10 px-2 py-1.5 text-xs text-muted-foreground bg-sidebar bg-card flex items-center justify-between">
              <span className="truncate" title={cwd}>{shortPath(cwd) || cwd}</span>
              <span className="text-muted-foreground/60">{list.length}</span>
            </div>
            {list.map((s) => {
              const active = sessionId === s.id || chatId === 's:' + s.id;
              const key = s.recordKey || s.id;
              const isEditing = editingId === key && !s.conflict;
              const isConfirming = confirmDeleteId === key;
              if (s.conflict) {
                return (
                  <div key={key} className="px-3 py-2 text-xs text-muted-foreground">
                    <div className="truncate">{s.title}</div>
                    <div className="text-amber">{s.conflict}，已暂停操作</div>
                  </div>
                );
              }

              if (isEditing) {
                return (
                  <div
                    key={key}
                    className="px-2.5 py-1.5 rounded-lg mb-0.5 bg-accent border border-primary/40"
                  >
                    <input
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      onFocus={(e) => e.currentTarget.select()}
                      onBlur={() => commitRename(s)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename(s);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingId(null);
                        }
                      }}
                      placeholder="输入标题（留空恢复默认）"
                      aria-label="编辑会话标题"
                      data-rename
                      autoFocus
                      className="w-full rounded bg-background/80 border border-border px-2 py-1 text-xs outline-none focus:border-primary"
                    />
                  </div>
                );
              }

              return (
                <div
                  key={key}
                  onMouseLeave={() => {
                    if (isConfirming) setConfirmDeleteId(null);
                  }}
                  className={cn(
                    'group relative flex items-center rounded-lg mb-0.5 transition-colors',
                    active
                      ? 'bg-accent border border-primary/30'
                      : 'hover:bg-accent/60 border border-transparent',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => void openSession(s)}
                    className="flex-1 min-w-0 text-left pl-3 pr-1 py-2"
                  >
                    <div className="flex items-center gap-1.5">
                      {(s.activeStatus === 'running' || s.activeStatus === 'starting') && (
                        <span
                          className="run-dot shrink-0"
                          title={s.activeStatus === 'starting' ? '启动中' : '生成中'}
                        />
                      )}
                      <div className="text-xs truncate flex-1">{s.title}</div>
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      {timeAgo(s.mtime)} · {s.msgs} 条
                    </div>
                  </button>

                  <div
                    className={cn(
                      'flex items-center gap-0.5 pr-1.5 shrink-0 transition-opacity',
                      isConfirming
                        ? 'opacity-100'
                        : 'max-lg:opacity-70 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-within:opacity-100',
                    )}
                  >
                    <button
                      type="button"
                      title="重命名会话"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteId(null);
                        setEditingId(key);
                        setEditValue(s.title);
                      }}
                      className="grid place-items-center max-lg:size-10 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-background/70 transition-colors"
                    >
                      <Pencil className="size-4 lg:size-3" />
                    </button>
                    <button
                      type="button"
                      title={isConfirming ? '再次点击确认删除' : '删除会话'}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isConfirming) {
                          setConfirmDeleteId(null);
                          void deleteSession(s);
                        } else {
                          setConfirmDeleteId(key);
                        }
                      }}
                      className={cn(
                        'grid place-items-center max-lg:size-10 rounded px-1 py-1 text-[11px] transition-colors',
                        isConfirming
                          ? 'bg-destructive text-destructive-foreground font-medium px-1.5'
                          : 'text-muted-foreground hover:text-destructive hover:bg-background/70',
                      )}
                    >
                      {isConfirming ? '删?' : <Trash2 className="size-4 lg:size-3" />}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="shrink-0 px-4 py-2 border-t border-border text-[11px] text-muted-foreground truncate" title={boot?.claude}>
        {boot?.claudeVersion
          ? `Claude Code ${boot.claudeVersion.replace(' (Claude Code)', '')}`
          : '⚠ 未检测到 claude CLI'}
      </div>
    </>
  );
}
