/* 设置弹窗：模型、额外参数、默认权限模式。远程和本地分别储存偏好。
 * 无 chatId 时默认权限立即生效；有 chatId 时由顶栏下拉控制、下条消息生效。 */
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { getState, saveSettings, setState, useStore, type Settings } from '@/lib/store';
import { persist, setHint } from '@/lib/sessions';
import { effortLabel, permissionLabel, providerLabel } from '@/lib/providers';
import { ProviderIcon } from '@/components/ProviderIcon';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';

const DEFAULT_PERMS = ['bypassPermissions', 'manual', 'acceptEdits', 'default', 'plan'];
const SELECT_STYLE = 'block h-11 md:h-9 w-full min-w-0 truncate rounded-md border border-border bg-secondary px-2 text-base md:text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-65';

type Option = { id: string; label: string };
type Efforts = { efforts?: Option[]; defaultEffort?: string };
type ModelOptions = Efforts & { models: (Option & Efforts)[]; currentModel?: string };

function useModelOptions() {
  const enabled = useStore(s => !!s.boot?.modelOptions);
  const provider = useStore(s => s.provider);
  const [options, setOptions] = useState<ModelOptions>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // 每次打开只查询一次，输入模型 ID 时无需逐字启动 CLI。
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api<ModelOptions>('/api/cli/models', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider }),
      signal: controller.signal,
    }).then(data => {
      if (!Array.isArray(data?.models)) throw new Error('模型列表格式无效');
      if (!controller.signal.aborted) setOptions(data);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [enabled, provider, attempt]);

  return { enabled, options, failed, retry: () => { setFailed(false); setAttempt(n => n + 1); } };
}

function SettingsForm({
  settings,
  permModes,
}: {
  settings: Settings;
  permModes: string[];
}) {
  const [model, setModel] = useState(settings.model);
  const [effort, setEffort] = useState(settings.effort || '');
  const { enabled, options, failed, retry } = useModelOptions();
  const modelId = model.trim();
  const defaultModel = options?.models.find(m => m.id === options.currentModel);
  const selectedModel = modelId ? options?.models.find(m => m.id === modelId) : defaultModel;
  const efforts = selectedModel?.efforts ?? (modelId ? [] : options?.efforts ?? []);
  // Codex 的 model/list 返回推荐值，用户配置可能另有指定。
  const provider = useStore(s => s.provider);
  const defaultEffort = provider === 'antigravity' ? selectedModel?.defaultEffort : undefined;
  const defaultModelName = provider === 'antigravity' ? defaultModel?.label : undefined;
  const invalidEffort = !!options && !!effort && !efforts.some(e => e.id === effort);
  const changeModel = (value: string) => {
    if (enabled && value.trim() !== modelId) setEffort('');
    setModel(value);
  };
  const [extra, setExtra] = useState(settings.extra);
  const [defPerm, setDefPerm] = useState(settings.defPerm || 'bypassPermissions');
  const restricted = useStore(s => !!s.boot?.remoteCap) && !permModes.includes('bypassPermissions');
  const manual = useStore(s => !!s.chatId && s.mode === 'manual') || defPerm === 'manual';
  const extraNote = restricted ? '远程模式会忽略额外参数。'
    : manual ? '人工审批时会忽略额外参数，已保存的值仍会保留。' : '';

  const save = () => {
    const next = { model: modelId, effort: invalidEffort ? '' : effort, extra: extra.trim(), defPerm };
    const st = getState();
    const saved = saveSettings(st.boot, provider, next);
    // 还没有会话时，默认权限立即生效
    setState({ settings: next, mode: st.chatId ? st.mode : defPerm });
    setState({ settingsOpen: false });
    persist();
    setHint(saved ? '设置已保存' : '无法写入浏览器存储，设置仅在当前页面生效。刷新后请重新确认权限。', !saved);
  };

  return (
    <>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor={enabled ? 'model-select' : 'model'} className="text-xs text-muted-foreground block">模型</label>
          {enabled && (
            <select id="model-select" className={SELECT_STYLE} value={modelId} onChange={e => changeModel(e.target.value)}>
              <option value="">CLI 默认{defaultModelName && `（${defaultModelName}）`}</option>
              {options?.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
              {modelId && !selectedModel && <option value={modelId}>自定义（{modelId}）</option>}
            </select>
          )}
          <Input id="model" aria-label="模型 ID" value={model} onChange={e => changeModel(e.target.value)}
            placeholder={enabled ? '也可手动填写模型 ID' : '留空使用 CLI 默认模型'} className="bg-secondary border-border text-xs font-mono" />
          {enabled && !options && <p role="status" className="text-xs text-muted-foreground">
            {failed ? <>无法读取模型列表，可手动填写 ID。<button type="button" className="text-primary underline" onClick={retry}>重试</button></> : '正在读取模型列表…'}
          </p>}
        </div>
        {(enabled || effort) && <div className="space-y-1.5">
          <label htmlFor="effort" className="text-xs text-muted-foreground block">思考强度</label>
          <select id="effort" className={SELECT_STYLE} value={invalidEffort ? '' : effort}
            disabled={!efforts.length && (!effort || invalidEffort)} onChange={e => setEffort(e.target.value)}>
            <option value="">CLI 默认{defaultEffort && `（${effortLabel(defaultEffort)}）`}</option>
            {efforts.map(e => <option key={e.id} value={e.id}>
              {effortLabel(e.id) === e.id ? e.label : `${effortLabel(e.id)}（${e.id}）`}
            </option>)}
            {!options && effort && <option value={effort}>{effortLabel(effort)}</option>}
          </select>
          {invalidEffort ? <p className="text-xs text-amber">此模型不支持已选强度，保存后将使用 CLI 默认。</p>
            : !enabled ? <p className="text-xs text-amber">服务端版本较旧，请更新服务端或改回 CLI 默认。</p>
            : options && !efforts.length && <p className="text-xs text-muted-foreground">此模型未提供可选的思考强度。</p>}
        </div>}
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
          <DialogTitle className="flex items-center gap-2 max-sm:justify-center">
            <ProviderIcon provider={provider} className="size-5 shrink-0" />
            {cli?.name ?? providerLabel[provider]} 设置
          </DialogTitle>
          <DialogDescription className="text-xs">
            {boot?.modelOptions ? '模型和思考强度' : '模型设置'}从下一条消息开始生效。
          </DialogDescription>
        </DialogHeader>

        {open && (boot ? <SettingsForm key={provider} settings={settings} permModes={cli?.permissionModes ?? boot.permissionModes ?? DEFAULT_PERMS} />
          : <p className="text-sm text-muted-foreground">正在读取权限设置…</p>)}
      </DialogContent>
    </Dialog>
  );
}
