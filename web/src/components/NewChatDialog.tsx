/* 新建对话弹窗：cwd 输入（浏览按钮调系统目录选择器）+ 最近目录 chips。
 * model / extraArgs / 默认权限在设置弹窗，分开的设计与旧版一致。 */
import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { setState, useStore } from '@/lib/store';
import { api } from '@/lib/api';
import { recentCwds, startNewChat } from '@/lib/sessions';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

function NewChatForm({
  initialCwd,
  remoteCap,
  recents,
}: {
  initialCwd: string;
  remoteCap: boolean;
  recents: string[];
}) {
  const [value, setValue] = useState(initialCwd);
  const [note, setNote] = useState('');

  const browse = async () => {
    try {
      const j = await api<{ path: string | null }>('/api/pick-folder', { method: 'POST' });
      if (j.path) setValue(j.path);
      else setNote('未选择目录，也可以手动粘贴路径');
    } catch (e) {
      setNote('调起系统选择器失败：' + (e as Error).message + '（可手动粘贴路径）');
    }
  };

  const confirm = () => {
    const v = value.trim().replace(/^["']|["']$/g, '');
    if (!v) { setNote('请填写工作目录'); return; }
    startNewChat(v);
  };

  return (
    <>
      <div className="flex gap-2">
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) confirm();
          }}
          placeholder="/path/to/project"
          className="font-mono text-xs bg-secondary border-border"
          autoFocus
        />
        {!remoteCap && (
          <Button type="button" variant="outline" onClick={() => void browse()} className="shrink-0 border-border">
            <FolderOpen size={14} className="mr-1.5" /> 浏览…
          </Button>
        )}
      </div>

      {recents.length > 0 && (
        <div className="flex flex-wrap gap-1.5 max-sm:max-h-[clamp(3rem,calc(var(--view-height)-14rem),15rem)] overflow-y-auto overscroll-contain">
          {recents.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setValue(r)}
              className="max-sm:min-h-9 max-sm:w-full text-left text-xs font-mono px-2 py-1 rounded-md bg-secondary text-muted-foreground hover:text-foreground hover:bg-accent transition-colors max-w-full truncate"
              title={r}
            >
              {r}
            </button>
          ))}
        </div>
      )}

      <DialogFooter className="items-center flex-row">
        <span className="flex-1 text-xs text-destructive">{note}</span>
        <Button type="button" variant="ghost" onClick={() => setState({ newChatOpen: false })}>
          取消
        </Button>
        <Button type="button" onClick={confirm}>开始</Button>
      </DialogFooter>
    </>
  );
}

export function NewChatDialog() {
  const open = useStore((s) => s.newChatOpen);
  const cwd = useStore((s) => s.cwd);
  const boot = useStore((s) => s.boot);

  const remoteCap = !!boot?.remoteCap;
  const recents = open ? recentCwds() : [];
  /* 预填优先级：当前 cwd > 最近用过 > boot.defaultCwd */
  const initialCwd = cwd || recents[0] || boot?.defaultCwd || '';

  return (
    <Dialog open={open} onOpenChange={(o) => setState({ newChatOpen: o })}>
      <DialogContent className="bg-card text-foreground border-border">
        <DialogHeader>
          <DialogTitle>新建对话</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            选择这次对话使用的工作目录
          </DialogDescription>
        </DialogHeader>

        {open && (
          <NewChatForm
            initialCwd={initialCwd}
            remoteCap={remoteCap}
            recents={recents}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
