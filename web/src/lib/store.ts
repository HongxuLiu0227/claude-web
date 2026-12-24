import { create } from 'zustand';
import type { Approval, BootInfo, ImageAttachment, Msg, Provider, SendIssue, SessionMeta, Status } from './types';

/* localStorage 封装：键统一 cw. 前缀，与老版本一致，用户数据不丢 */
export const LS = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem('cw.' + k);
      return v ? (JSON.parse(v) as T) : d;
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem('cw.' + k, JSON.stringify(v));
      return true;
    } catch { return false; }
  },
};

export interface Settings {
  model: string;
  effort: string;
  extra: string;
  defPerm: string;
}

interface Store {
  boot: BootInfo | null;
  provider: Provider;
  chatId: string; // 'n:随机'（新对话）或 's:<sessionId>'（打开的历史会话）
  cwd: string;
  sessionId: string | null;
  recordKey?: string; // 打开历史记录时确认的文件标识
  status: Status;
  approvals: Approval[]; // 当前连接最后一次 state 的快照，不写入历史和 localStorage
  procAlive: boolean; // 当前会话在服务端是否有存活的 CLI 子进程
  cost: number;
  contextTokens: number; // 最新一轮 assistant 占用的上下文 token 数
  contextWindow: number; // CLI 报告的上下文窗口上限（0 表示按模型名自动推断）
  modelId: string; // 服务端实际返回的模型
  activeEffort: string; // 当前进程报告的强度，与下轮设置分开
  mode: string; // 权限模式（用户的选择）
  modeUserSet: boolean; // 用户显式选过：state 广播不得覆盖（服务端广播的是进程实际配置）
  settings: Settings;
  sessions: SessionMeta[];
  sessionsLoaded: boolean;
  search: string;
  searchMessages: boolean;
  searchTarget?: { key: number; match: string; jump: number };
  favoritesOnly: boolean;
  messages: Msg[];
  sendIssues: SendIssue[];
  histSig: string;
  hint: { text: string; isErr: boolean };
  sidebarOpen: boolean;
  newChatOpen: boolean;
  settingsOpen: boolean;
  runningInfo: { startedAt: number; thinkingTokens: number } | null;
  theme: 'light' | 'dark';
  /* 草稿按会话存：发送被拒/失败时原文恢复到「发起会话」的草稿里，
   * 不覆盖其他会话的输入；draftRevs 是用户输入代际，防止回滚覆盖后来输入的内容 */
  drafts: Record<string, string>;
  draftImages: Record<string, ImageAttachment[]>;
  pendingImages: Record<string, number>; // 按会话预留正在读取、缩放的附件名额
  draftRevs: Record<string, number>;
  previewImage: string | null; // 点击图片放大预览的 DataURL
  loginRequired: boolean; // 服务端要求密码登录（远程访问模式），弹登录框并暂停重连
}

const defaultSettings: Settings = { model: '', effort: '', extra: '', defPerm: 'bypassPermissions' };
// 仅保留写入失败的偏好，正常保存后仍能读取其他标签页的修改。
const unsaved = new Map<string, Settings>();

export const useStore = create<Store>(() => {
  const settings = settingsFor(null, 'claude');
  return {
    boot: null,
    provider: 'claude',
    chatId: '',
    cwd: '',
    sessionId: null,
    status: 'idle',
    approvals: [],
    procAlive: false,
    cost: 0,
    contextTokens: 0,
    contextWindow: 0,
    modelId: '',
    activeEffort: '',
    mode: settings.defPerm || 'bypassPermissions',
    modeUserSet: false,
    settings,
    sessions: [],
    sessionsLoaded: false,
    search: '',
    searchMessages: false,
    favoritesOnly: false,
    messages: [],
    sendIssues: [],
    histSig: '',
    hint: { text: '', isErr: false },
    sidebarOpen: false,
    newChatOpen: false,
    settingsOpen: false,
    runningInfo: null,
    theme: 'dark',
    drafts: {},
    draftImages: {},
    pendingImages: {},
    draftRevs: {},
    previewImage: null,
    loginRequired: false,
  };
});

export const setState = (p: Partial<Store>) => useStore.setState(p);
export const getState = () => useStore.getState();

// 远程初次连接不继承本地或老版本的自动放行偏好。
function settingsKey(boot: BootInfo | null, provider: Provider) {
  const key = boot?.remoteCap ? 'remoteSettings' : 'settings';
  return provider === 'claude' ? key : key + '.' + provider;
}

export function saveSettings(boot: BootInfo | null, provider: Provider, value: Settings) {
  const key = settingsKey(boot, provider);
  const saved = LS.set(key, value);
  if (saved) unsaved.delete(key);
  else unsaved.set(key, value);
  return saved;
}

function safeMode(modes: string[] = []) {
  // 如果两者都不可用，发送前会要求用户重新选择。
  return !modes.includes('manual') && modes.includes('plan') ? 'plan' : 'manual';
}

export function settingsFor(boot: BootInfo | null, provider: Provider): Settings {
  const key = settingsKey(boot, provider);
  const defaults = key === 'settings' ? defaultSettings : { ...defaultSettings, defPerm: 'manual' };
  const saved = unsaved.get(key) ?? LS.get<Settings>(key, defaults);
  const modes = boot?.providers?.find(p => p.id === provider)?.permissionModes ?? boot?.permissionModes;
  const defPerm = saved?.defPerm && (!modes || modes.includes(saved.defPerm)) ? saved.defPerm : safeMode(modes);
  return { ...defaults, ...saved, defPerm, extra: provider === 'claude' ? saved?.extra || '' : '' };
}

export function applyBoot(boot: BootInfo) {
  const s = getState();
  const available = boot.providers?.filter(p => p.version);
  const provider = s.chatId || available?.some(p => p.id === s.provider)
    ? s.provider : available?.[0]?.id ?? 'claude';
  const settings = settingsFor(boot, provider);
  const modes = boot.providers?.find(p => p.id === provider)?.permissionModes ?? boot.permissionModes;
  // 会话切换会清除 modeUserSet。登录续期不应让默认权限或重连后的旧进程覆盖当前选择。
  const sameChat = !!s.chatId && s.provider === provider;
  const changedPolicy = s.boot && !!s.boot.remoteCap !== !!boot.remoteCap;
  const fallback = sameChat && (changedPolicy || !modes.includes(s.mode));
  const keepMode = sameChat && !fallback && (s.boot || s.procAlive || !boot.remoteCap);
  setState({
    boot, provider, settings,
    mode: fallback ? safeMode(modes) : keepMode ? s.mode : settings.defPerm,
    modeUserSet: fallback || (keepMode && s.modeUserSet),
  });
}

/* Msg.key 自增分配 */
let keyCounter = 1;
export const nextKey = () => keyCounter++;
