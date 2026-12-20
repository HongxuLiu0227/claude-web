/* 目录浏览仅回填路径。用户点「开始」时才切换到新对话。 */
import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { setState, useStore } from '@/lib/store';
import { api } from '@/lib/api';
import { recentCwds, startNewChat } from '@/lib/sessions';
import { providerLabel } from '@/lib/providers';
import { ProviderIcon } from '@/components/ProviderIcon';
import type { Provider } from '@/lib/types';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RemoteFolderPicker } from './RemoteFolderPicker';
import { CliHistory } from './CliHistory';

function NewChatForm({
  initialCwd,
  recents,
}: {
  initialCwd: string;
  recents: string[];
}) {
  const boot = useStore(s => s.boot);
  const active = useStore(s => s.provider);
  const [choice, setChoice] = useState<Provider>();
  const available = boot?.providers?.filter(p => p.version);
  const provider = choice ?? available?.find(p => p.id === active)?.id ?? available?.[0]?.id ?? active;
  const missing = available?.length === 0;
  const remote = boot?.remoteCap === true;
  const canBrowse = boot?.remoteCap === false || (remote && boot.remoteFolders);
  const [browsing, setBrowsing] = useState(false);
  const [history, setHistory] = useState(false);
  const [value, setValue] = useState(initialCwd);
  const [typed, setTyped] = useState(false);
  const [note, setNote] = useState('');

  const choose = (path: string) => {
    setValue(path);
    setTyped(false);
    setNote('');
    setBrowsing(false);
  };

  const browse = async () => {
    if (remote) {
      setBrowsing(true);
      return;
    }
    try {
      const j = await api<{ path: string | null }>('/api/pick-folder', { method: 'POST' });
      if (j.path) choose(j.path);
      else setNote('未选择目录，也可以手动粘贴路径');
    } catch (e) {
      setNote('调起系统选择器失败：' + (e as Error).message + '（可手动粘贴路径）');
    }
  };

  // 只有手工粘贴的路径需要移除包在外面的成对引号，目录名本身可含尾部空格或引号。
  const cwd = typed ? value.trim().replace(/^(["'])(.*)\1$/, '$2') : value;
  const confirm = () => {
    if (!cwd) { setNote('请填写工作目录'); return; }
    if (!boot || missing) return;
    startNewChat(cwd, provider);
  };

  return (
    <DialogContent className="gap-3 rounded-2xl bg-card text-foreground border-border"
      onEscapeKeyDown={event => {
        if (browsing || history) {
          event.preventDefault();
          if (!event.isComposing) { setBrowsing(false); setHistory(false); }
        }
      }}>
      {history ? <CliHistory cwd={cwd} provider={provider} back={() => setHistory(false)} />
        : browsing ? <RemoteFolderPicker onSelect={choose} onCancel={() => setBrowsing(false)} /> : (
        <>
          <DialogHeader>
            <DialogTitle>新建对话</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {remote ? '选择远程电脑上的工作目录' : '选择这次对话使用的工作目录'}
            </DialogDescription>
          </DialogHeader>
          {boot?.providers && (
            <div role="group" aria-label="使用的 CLI" className="grid grid-cols-3 gap-1 rounded-xl bg-secondary p-1">
              {boot.providers.map(p => (
                <button key={p.id} type="button" data-provider={p.id}
                  disabled={!p.version} aria-pressed={p.id === provider && !missing}
                  title={p.version ? p.name + ' · ' + p.version : '主机未检测到 ' + p.name}
                  onClick={() => setChoice(p.id)}
                  className="min-h-10 min-w-0 rounded-lg py-1.5 text-xs font-medium text-muted-foreground transition-colors enabled:hover:text-foreground aria-pressed:bg-card aria-pressed:text-primary aria-pressed:shadow-sm disabled:opacity-60 sm:text-sm">
                  <span className="flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5">
                    <ProviderIcon provider={p.id} className="size-5 shrink-0" />
                    <span className="max-w-full truncate">{providerLabel[p.id]}</span>
                  </span>
                  {!p.version && <span className="block text-[10px]">未检测到</span>}
                </button>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <Input
              value={value}
              onChange={(e) => { setValue(e.target.value); setTyped(true); setNote(''); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) confirm();
              }}
              placeholder="/path/to/project"
              aria-label="工作目录"
              className="font-mono text-xs bg-secondary border-border max-lg:h-11"
              autoFocus={!remote}
            />
            {canBrowse && (
              <Button type="button" variant="outline" onClick={() => void browse()} data-browse-folder
                autoFocus={remote} aria-label={remote ? '浏览远程目录' : '浏览本机目录'}
                className="shrink-0 border-border max-lg:h-11">
                <FolderOpen /> 浏览…
              </Button>
            )}
          </div>
          {recents.length > 0 && (
            <div className="flex flex-wrap gap-1.5 max-sm:max-h-[clamp(2.5rem,calc(var(--view-height)-18rem),15rem)] overflow-y-auto overscroll-contain">
              {recents.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => choose(r)}
                  className="max-sm:min-h-9 max-sm:w-full text-left text-xs font-mono px-2 py-1 rounded-md bg-secondary text-muted-foreground hover:text-foreground hover:bg-accent transition-colors max-w-full truncate"
                  title={r}
                >
                  {r}
                </button>
              ))}
            </div>
          )}
          <DialogFooter className="items-center flex-row">
            {provider !== 'claude' && !missing && (
              <Button type="button" variant="outline" disabled={!cwd} onClick={() => setHistory(true)}>终端会话</Button>
            )}
            <span className="flex-1 text-xs text-destructive" role="alert">{missing ? '请运行 npm run doctor 检查安装' : note}</span>
            <Button type="button" variant="ghost" onClick={() => setState({ newChatOpen: false })}>
              取消
            </Button>
            <Button type="button" disabled={!boot || missing} onClick={confirm}>开始</Button>
          </DialogFooter>
        </>
      )}
    </DialogContent>
  );
}

export function NewChatDialog() {
  const open = useStore((s) => s.newChatOpen);
  const cwd = useStore((s) => s.cwd);
  const boot = useStore((s) => s.boot);

  const recents = open ? recentCwds() : [];
  /* 预填优先级：当前 cwd > 最近用过 > boot.defaultCwd */
  const initialCwd = cwd || recents[0] || boot?.defaultCwd || '';

  return (
    <Dialog open={open} onOpenChange={(o) => setState({ newChatOpen: o })}>
      {open && <NewChatForm initialCwd={initialCwd} recents={recents} />}
    </Dialog>
  );
}
