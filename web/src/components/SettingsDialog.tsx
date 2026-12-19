/* 设置弹窗：模型、额外参数、默认权限模式。远程和本地分别储存偏好。
 * 无 chatId 时默认权限立即生效；有 chatId 时由顶栏下拉控制、下条消息生效。 */
import { useState } from 'react';
import { getState, LS, setState, settingsKey, useStore, type Settings } from '@/lib/store';
import { persist, setHint } from '@/lib/sessions';
import { permissionLabel, providerLabel } from '@/lib/providers';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';

const DEFAULT_PERMS = ['bypassPermissions', 'manual', 'acceptEdits', 'default', 'plan'];

function SettingsForm({
  settings,
  permModes,
}: {
  settings: Settings;
  permModes: string[];
}) {
  const [model, setModel] = useState(settings.model);
  const provider = useStore(s => s.provider);
  const [extra, setExtra] = useState(settings.extra);
  const [defPerm, setDefPerm] = useState(settings.defPerm || 'bypassPermissions');
  const restricted = useStore(s => !!s.boot?.remoteCap) && !permModes.includes('bypassPermissions');
  const manual = useStore(s => !!s.chatId && s.mode === 'manual') || defPerm === 'manual';
  const extraNote = restricted ? '远程模式会忽略额外参数。'
    : manual ? '人工审批时会忽略额外参数，已保存的值仍会保留。' : '';

  const save = () => {
    const next = { model: model.trim(), extra: extra.trim(), defPerm };
    const st = getState();
    LS.set(settingsKey(st.boot, provider), next);
    // 还没有会话时，默认权限立即生效
    setState({ settings: next, mode: st.chatId ? st.mode : defPerm });
    setState({ settingsOpen: false });
    persist();
    setHint('设置已保存');
  };

  return (
    <>
      <div className="space-y-4">
        <div>
          <label htmlFor="model" className="text-xs text-muted-foreground mb-1 block">
            模型{provider === 'claude' ? '（可选，如 opus / sonnet）' : '（可选，填写 CLI 支持的模型 ID）'}
          </label>
          <Input id="model" value={model} onChange={(e) => setModel(e.target.value)} placeholder="留空 = CLI 默认模型" className="bg-secondary border-border text-xs" />
        </div>
        {provider === 'claude' && <div>
          <label htmlFor="extra-args" className="text-xs text-muted-foreground mb-1 block">额外参数</label>
          <Input id="extra-args" aria-describedby={extraNote ? 'extra-note' : undefined}
            value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="例如 --debug" className="bg-secondary border-border text-xs font-mono" />
          {extraNote && <p id="extra-note" className="mt-1.5 text-xs text-muted-foreground">{extraNote}</p>}
        </div>}
        <div>
          <label className="text-xs text-muted-foreground mb-1 block">默认权限模式（新对话生效）</label>
          <Select value={defPerm} onValueChange={setDefPerm}>
            <SelectTrigger className="bg-secondary border-border text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {permModes.map((m) => (
                <SelectItem key={m} value={m} className="text-xs">{permissionLabel(provider, m, true)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={() => setState({ settingsOpen: false })}>取消</Button>
        <Button type="button" onClick={save}>保存</Button>
      </DialogFooter>
    </>
  );
}

export function SettingsDialog() {
  const open = useStore((s) => s.settingsOpen);
  const settings = useStore((s) => s.settings);
  const boot = useStore((s) => s.boot);
  const provider = useStore(s => s.provider);
  const cli = boot?.providers?.find(p => p.id === provider);

  return (
    <Dialog open={open} onOpenChange={(o) => setState({ settingsOpen: o })}>
      <DialogContent className="bg-card text-foreground border-border">
        <DialogHeader>
          <DialogTitle>{cli?.name ?? providerLabel[provider]} 设置</DialogTitle>
        </DialogHeader>

        {open && (boot ? <SettingsForm key={provider} settings={settings} permModes={cli?.permissionModes ?? boot.permissionModes ?? DEFAULT_PERMS} />
          : <p className="text-sm text-muted-foreground">正在读取权限设置…</p>)}
      </DialogContent>
    </Dialog>
  );
}
