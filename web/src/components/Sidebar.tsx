/* 侧边栏：按 cwd 分组的历史会话列表（组头 sticky）、客户端搜索、底部 Claude 版本。
 * 移动端变抽屉：覆盖层 + 滑出面板（860px 断点，用 md: 实现）。 */
import { useMemo, useState } from 'react';
import { Plus, Search, X } from 'lucide-react';
import { setState, useStore } from '@/lib/store';
import { openSession } from '@/lib/sessions';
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

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const loaded = useStore((s) => s.sessionsLoaded);
  const chatId = useStore((s) => s.chatId);
  const open = useStore((s) => s.sidebarOpen);
  const boot = useStore((s) => s.boot);
  const [query, setQuery] = useState('');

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

  const body = (
    <>
      <div className="flex items-center justify-between px-4 h-14 border-b border-border shrink-0">
        <div className="flex items-center gap-2 font-semibold">
          <span className="text-primary text-lg">✦</span> Claude Web
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setState({ newChatOpen: true })}
            className="rounded-lg p-1.5 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            title="新建对话"
          >
            <Plus size={17} />
          </button>
          <button
            type="button"
            onClick={() => setState({ sidebarOpen: false })}
            className="md:hidden rounded-lg p-1.5 text-muted-foreground hover:text-foreground"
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
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索会话…"
            className="w-full rounded-lg bg-secondary border border-border pl-8 pr-3 py-1.5 text-xs outline-none placeholder:text-muted-foreground focus:border-primary/50"
          />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-2">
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
            {list.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => void openSession(s)}
                className={cn(
                  'w-full text-left px-3 py-2 rounded-lg mb-0.5 transition-colors',
                  chatId === 's:' + s.id
                    ? 'bg-accent border border-primary/30'
                    : 'hover:bg-accent/60 border border-transparent',
                )}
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
            ))}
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

  return (
    <>
      {/* 桌面：固定 288px 侧栏 */}
      <aside className="hidden md:flex w-72 shrink-0 flex-col bg-card border-r border-border">
        {body}
      </aside>
      {/* 移动端：抽屉 */}
      {open && (
        <div className="md:hidden fixed inset-0 z-50 flex">
          <div className="absolute inset-0 bg-black/60" onClick={() => setState({ sidebarOpen: false })} />
          <aside className="relative w-72 flex flex-col bg-card border-r border-border animate-in slide-in-from-left">
            {body}
          </aside>
        </div>
      )}
    </>
  );
}
