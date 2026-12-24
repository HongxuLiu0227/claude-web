/* 侧边栏：置顶区、按项目分组的历史会话、收藏筛选与搜索。
 * 桌面常驻，移动端用模态抽屉，只挂载一份会话列表。 */
import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Folder, FolderOpen, Pin, Plus, Search, Star, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { LS, setState, useStore } from '@/lib/store';
import { providerLabel } from '@/lib/providers';
import { ProviderIcon } from '@/components/ProviderIcon';
import { deleteSession, openSession, renameSession, setSessionFlag } from '@/lib/sessions';
import { cn } from '@/lib/utils';
import type { SessionMeta } from '@/lib/types';
import { SessionActions } from './SessionActions';
import { ExportDialog, type ExportTarget } from './ExportDialog';
import { MessageResults } from './MessageResults';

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

// 保存在常驻侧栏，关闭手机抽屉或切换布局不会重置。完整路径用来区分同名项目。
function useProjectCollapse() {
  const [saved, setSaved] = useState(() => {
    const paths = LS.get<unknown>('collapsedProjects', []);
    return new Set<string>(Array.isArray(paths) ? paths.filter(p => typeof p === 'string') : []);
  });
  const [temporary, setTemporary] = useState(() => new Set<string>());
  const filtering = useStore(s => s.favoritesOnly || !!s.search.trim());
  const collapsed = filtering ? temporary : saved;

  function toggleProject(cwd: string) {
    const next = new Set(collapsed);
    if (!next.delete(cwd)) next.add(cwd);
    if (filtering) {
      setTemporary(next);
    } else {
      setSaved(next);
      LS.set('collapsedProjects', [...next]);
    }
  }

  // 每次更换筛选条件都先展示所有匹配项，不改变「全部」里的折叠偏好。
  function filter(search: string, favoritesOnly: boolean) {
    if (temporary.size) setTemporary(new Set());
    setState({ search, favoritesOnly });
  }

  return { collapsed, toggleProject, filter };
}

function ProjectButton({ cwd, label, list, collapsed, onToggle, current }: {
  cwd: string;
  label: string;
  list: SessionMeta[];
  collapsed: boolean;
  onToggle: () => void;
  current: boolean;
}) {
  const pending = collapsed && list.some(s => s.pendingApproval);
  const running = collapsed && list.some(s => s.activeStatus);
  const FolderIcon = collapsed ? Folder : FolderOpen;
  return (
    <button type="button" data-project-toggle={cwd} title={cwd || '未指定项目'} aria-expanded={!collapsed}
      onClick={e => {
        const button = e.currentTarget;
        onToggle();
        // 从长列表中段点击吸顶标题后，仍能在原处找到它并重新展开。
        if (!collapsed) requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
      }}
      className={cn(
        'sticky top-0 z-10 flex w-full min-h-8 max-lg:min-h-11 items-center gap-1.5 rounded-lg bg-card px-2 text-left text-xs font-medium',
        'hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
        collapsed && current ? 'text-primary' : 'text-foreground/90',
      )}>
      <ChevronRight size={14} className={cn('shrink-0 text-muted-foreground motion-safe:transition-transform', !collapsed && 'rotate-90')} />
      <FolderIcon size={17} aria-hidden="true" className="shrink-0 text-primary fill-primary/15" />
      <span className="flex-1 truncate text-sm font-semibold">{label || '未指定项目'}</span>
      {collapsed && current && <span className="sr-only">当前会话所在项目</span>}
      {pending ? <span className="shrink-0 text-amber">待审批</span> : running && (
        <span className="run-dot shrink-0" title="运行中"><span className="sr-only">运行中</span></span>
      )}
      <span className="shrink-0 tabular-nums text-muted-foreground">{list.length}<span className="sr-only"> 个会话</span></span>
    </button>
  );
}

// 请求可能晚于手机抽屉关闭，操作进度和错误跟随常驻组件。
function useSessionFlags() {
  const [saving, setSaving] = useState<Set<string>>(new Set());
  const [flagError, setFlagError] = useState('');

  const changeFlag = async (s: SessionMeta, change: Parameters<typeof setSessionFlag>[1]) => {
    const key = s.recordKey;
    if (!key || s.conflict || saving.has(key)) return;
    setFlagError('');
    setSaving(prev => new Set(prev).add(key));
    try {
      await setSessionFlag(s, change);
    } catch (e) {
      setFlagError('未能保存标记。' + (e as Error).message);
    } finally {
      setSaving(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  return { saving, flagError, setFlagError, changeFlag };
}

export function Sidebar() {
  const flags = useSessionFlags();
  const projects = useProjectCollapse();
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
      <aside className="hidden lg:flex w-72 shrink-0 flex-col bg-card border-r border-border [container:sidebar/size]">
        <SidebarContent {...flags} {...projects} />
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
          <aside className="fixed left-0 top-[var(--view-top)] z-50 flex h-[var(--view-height)] w-[min(20rem,88vw)] flex-col bg-card border-r border-border animate-in slide-in-from-left [container:sidebar/size]">
            <Dialog.Title className="sr-only">会话列表</Dialog.Title>
            <SidebarContent {...flags} {...projects} />
          </aside>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SidebarContent({
  saving, flagError, setFlagError, changeFlag, collapsed, toggleProject, filter,
}: ReturnType<typeof useSessionFlags> & ReturnType<typeof useProjectCollapse>) {
  const sessions = useStore((s) => s.sessions);
  const loaded = useStore((s) => s.sessionsLoaded);
  const chatId = useStore((s) => s.chatId);
  const sessionId = useStore((s) => s.sessionId);
  const boot = useStore((s) => s.boot);
  const provider = useStore(s => s.provider);
  const cli = boot?.providers?.find(p => p.id === provider);
  const version = cli ? cli.version : boot?.claudeVersion;
  const query = useStore(s => s.search);
  const searchMessages = useStore(s => s.searchMessages);
  const searchLabel = searchMessages ? '搜索消息' : '搜索会话';
  const [searchRevision, refresh] = useState(0);
  const favoritesOnly = useStore(s => s.favoritesOnly);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [exportTarget, setExportTarget] = useState<ExportTarget | null>(null);

  // 仅调整侧栏的显示顺序，最近工作目录等其他地方仍按原来的更新时间排序。
  const { groups, favorites } = useMemo(() => {
    const q = searchMessages ? '' : query.trim().toLowerCase();
    const pinned: SessionMeta[] = [];
    let favorites = 0;
    const map = new Map<string, SessionMeta[]>();
    for (const s of sessions) {
      if (s.favorite && !s.conflict) favorites++;
      else if (favoritesOnly) continue;
      if (q && !(s.title + ' ' + s.cwd + ' ' + providerLabel[s.provider ?? 'claude']).toLowerCase().includes(q)) continue;
      if (s.pinnedAt && !s.conflict) {
        pinned.push(s);
        continue;
      }
      const list = map.get(s.cwd) || [];
      list.push(s);
      map.set(s.cwd, list);
    }
    // 同名项目带上一级目录，手机上无需悬停也能看出区别。
    const names = new Map<string, number>();
    for (const cwd of map.keys()) {
      const name = shortPath(cwd);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    const groups = [...map].map(([cwd, list]) => {
      const name = shortPath(cwd);
      const parent = names.get(name) === 1 ? '' : cwd.split(/[\\/]/).filter(Boolean).at(-2);
      return { cwd, list, pinned: false, label: parent ? parent + ' / ' + name : name };
    });
    if (pinned.length) {
      pinned.sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
      groups.unshift({ cwd: '', list: pinned, pinned: true, label: '置顶' });
    }
    return { groups, favorites };
  }, [sessions, query, favoritesOnly, searchMessages]);

  const isActive = (s: SessionMeta) => sessionId === s.id || chatId === 's:' + s.id;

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
      <div className="sidebar-header flex items-center justify-between px-4 h-14 border-b border-border shrink-0">
        <div className="sidebar-brand flex min-w-0 items-center gap-2 font-semibold max-lg:text-sm">
          <ProviderIcon provider={provider} className="size-5 shrink-0" />
          <span className="truncate">{providerLabel[provider]} Web</span>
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

      <div className="session-filters px-3 pt-3 pb-2 shrink-0 grid grid-cols-[1fr_1.25fr] gap-2">
        <div className="search-field col-span-full relative min-w-0">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => filter(e.target.value, favoritesOnly)}
            placeholder={searchLabel + '…'}
            aria-label={searchLabel}
            enterKeyHint="search"
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (searchMessages) refresh(n => n + 1);
              e.currentTarget.blur();
            }}
            className="w-full rounded-lg bg-secondary border border-border pl-8 pr-9 py-1.5 text-xs outline-none placeholder:text-muted-foreground focus:border-primary/50"
          />
          {query && (
            <button type="button" aria-label="清空搜索" onClick={() => filter('', favoritesOnly)}
              className="absolute right-0 inset-y-0 grid w-9 place-items-center text-muted-foreground hover:text-foreground">
              <X size={14} />
            </button>
          )}
        </div>
        <div className="search-scope flex gap-1 rounded-lg bg-secondary p-1" role="group" aria-label="搜索范围">
          {[false, true].map(messages => (
            <button key={String(messages)} type="button" title={messages ? '搜索消息' : '搜索会话'}
              aria-pressed={searchMessages === messages} onClick={() => setState({ searchMessages: messages })}
              className={cn(
                'flex-1 rounded-md min-h-7 max-lg:min-h-10 text-xs font-medium transition-colors',
                searchMessages === messages ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
              )}>
              {messages ? '消息' : '会话'}
            </button>
          ))}
        </div>
        <div className="flex gap-1 rounded-lg bg-secondary p-1" role="group" aria-label="筛选会话">
          {[false, true].map(only => (
            <button key={String(only)} type="button" title={only ? '只看收藏' : '全部会话'}
              aria-pressed={favoritesOnly === only} onClick={() => filter(query, only)}
              className={cn(
                'flex flex-1 items-center justify-center gap-1.5 rounded-md min-h-7 max-lg:min-h-10 text-xs font-medium transition-colors',
                favoritesOnly === only ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
              )}>
              {only ? (
                <>
                  <Star size={13} className={cn(favoritesOnly && 'fill-current text-amber')} />
                  收藏 <span className="text-[11px] tabular-nums text-muted-foreground">{favorites}</span>
                </>
              ) : '全部'}
            </button>
          ))}
        </div>
        {flagError && (
          <div role="alert" className="col-span-full flex items-start justify-between gap-1 text-xs text-destructive">
            <span>{flagError}</span>
            <button type="button" aria-label="关闭错误提示" className="shrink-0 p-1" onClick={() => setFlagError('')}><X size={14} /></button>
          </div>
        )}
      </div>

      {searchMessages ? (
        <MessageResults key={searchRevision + ':' + favoritesOnly + ':' + query.trim()}
          query={query.trim()} favoritesOnly={favoritesOnly} />
      ) : (
      <div key={String(favoritesOnly)} className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
        {loaded && !groups.length && (
          <div className="text-center text-xs leading-6 text-muted-foreground py-8 px-2">
            {query.trim() ? '没有匹配的会话' : favoritesOnly
              ? <>还没有收藏的会话<br />在会话的「…」中选择「收藏会话」</>
              : '还没有历史会话。点右上角 ＋ 新建一个。'}
          </div>
        )}
        {groups.map(({ cwd, list, pinned, label }) => (
          <section key={pinned ? 'pinned' : 'dir:' + cwd} data-pinned={pinned || undefined} className="mb-1">
            {pinned ? (
              <div className="sticky top-0 z-10 px-2 py-1 text-xs text-muted-foreground bg-card flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-primary"><Pin size={15} /> {label}</span>
                <span className="text-muted-foreground/80 tabular-nums">{list.length}</span>
              </div>
            ) : (
              <ProjectButton cwd={cwd} label={label} list={list} collapsed={collapsed.has(cwd)}
                current={collapsed.has(cwd) && list.some(isActive)} onToggle={() => toggleProject(cwd)} />
            )}
            {(pinned || !collapsed.has(cwd)) && list.map((s) => {
              const active = isActive(s);
              const key = s.recordKey || s.id;
              const isEditing = editingId === key && !s.conflict;
              if (s.conflict) {
                return (
                  <div key={key} className="px-3 py-2 text-xs text-muted-foreground">
                    <div className="truncate text-[15px] leading-5">{s.title}</div>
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
                      className="w-full rounded bg-background/80 border border-border px-2 py-1 text-[15px] leading-5 outline-none focus:border-primary"
                    />
                  </div>
                );
              }

              return (
                <div
                  key={key}
                  data-session-id={s.id}
                  className={cn(
                    'relative flex items-center rounded-lg mb-0.5 pr-1 border transition-colors',
                    active ? 'bg-accent border-primary/30' : 'hover:bg-accent/60 border-transparent',
                  )}
                >
                  <button
                    type="button" title={s.title} aria-current={active || undefined}
                    onClick={() => void openSession(s)}
                    className={cn('flex-1 min-w-0 text-left pr-1 py-2', pinned ? 'pl-3' : 'pl-7')}
                  >
                    <div className="flex items-center gap-1.5">
                      {s.pendingApproval ? (
                        <span className="shrink-0 text-xs font-medium text-amber">待审批</span>
                      ) : (s.activeStatus === 'running' || s.activeStatus === 'starting') && (
                        <span className="run-dot shrink-0" title={s.activeStatus === 'starting' ? '启动中' : '生成中'} />
                      )}
                      <span className="truncate text-[15px] leading-5">{s.title}</span>
                      {s.favorite && <Star size={12} aria-label="已收藏" className="shrink-0 fill-current text-amber" />}
                    </div>
                    <div className="flex gap-1.5 items-center text-xs text-muted-foreground mt-0.5">
                      <span className="flex min-w-0 items-center gap-1">
                        <ProviderIcon provider={s.provider ?? 'claude'} className="size-3.5 shrink-0" />
                        <span className="truncate">{providerLabel[s.provider ?? 'claude']}</span>
                      </span>
                      {pinned && <span className="truncate" title={s.cwd}>{shortPath(s.cwd) || '未指定项目'} ·</span>}
                      <span className="shrink-0">{timeAgo(s.mtime)} · {s.msgs} 条</span>
                    </div>
                  </button>
                  <SessionActions
                    session={s} saving={saving.has(key)}
                    onPin={() => void changeFlag(s, { pinned: !s.pinnedAt })}
                    onFavorite={() => void changeFlag(s, { favorite: !s.favorite })}
                    onRename={() => { setEditingId(key); setEditValue(s.title); }}
                    onExport={trigger => {
                      if (s.recordKey) setExportTarget({ id: s.id, recordKey: s.recordKey, trigger });
                    }}
                    onDelete={() => void deleteSession(s)}
                  />
                </div>
              );
            })}
          </section>
        ))}
      </div>

      )}
      {exportTarget && <ExportDialog target={exportTarget} onClose={() => setExportTarget(null)} />}
      <div className="sidebar-version shrink-0 px-4 py-2 border-t border-border text-[11px] text-muted-foreground truncate" title={cli?.bin ?? boot?.claude}>
        {version
          ? `${cli?.name ?? 'Claude Code'} ${version.replace(' (Claude Code)', '').replace(/^codex-cli /, '')}`
          : boot ? '⚠ 未检测到 ' + (cli?.name ?? 'Claude Code') : '正在检测 CLI…'}
      </div>
    </>
  );
}
