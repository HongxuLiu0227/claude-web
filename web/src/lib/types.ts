/* 与后端 API 契约对应的类型定义 */

export type Provider = 'claude' | 'codex' | 'antigravity';

export interface ProviderInfo {
  id: Provider;
  name: string;
  bin: string;
  version: string | null;
  permissionModes: string[];
}

export interface BootInfo {
  providers?: ProviderInfo[];
  modelOptions?: boolean;
  quota?: boolean;
  claude: string;
  claudeVersion: string | null;
  claudeHome: string;
  defaultCwd: string;
  home: string;
  permissionModes: string[];
  platform: string;
  remoteCap?: boolean;
  remoteFolders?: boolean;
  maxMessageBytes?: number;
  deliveryEpoch?: string;
  cookieAuth?: boolean;
}

export interface SessionMeta {
  provider?: Provider;
  id: string;
  recordKey?: string;
  conflict?: string;
  cwd: string;
  title: string;
  customTitle?: string;
  pinnedAt?: number | null;
  favorite?: boolean;
  mtime: number;
  size: number;
  msgs: number;
  model: string | null;
  activeStatus?: 'running' | 'starting';
  pendingApproval?: boolean;
}

export interface MessageHit {
  provider?: Provider;
  id: string;
  recordKey: string;
  cwd: string;
  title: string;
  index: number; // 对应历史回放 items，不是转录文件行号
  role: 'user' | 'assistant';
  ts: string | null;
  before: string;
  match: string;
  after: string;
}

export type Status = 'idle' | 'starting' | 'running' | 'error';

/** 只用于展示。提交决定时仅发审批编号，实际工具参数由服务端保管。 */
export interface Approval {
  id: string;
  sessionCwd: string;
  commandCwd?: string | null; // null 表示命令未声明目录，不用会话目录代填
  toolName: string;
  toolUseId?: string;
  description?: string;
  input: Record<string, unknown>;
}

export type AllowedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ImageAttachment {
  id: string;
  mediaType: AllowedImageMime;
  data: string; // 纯 base64（不含 data:...;base64, 前缀）
  name?: string;
}

/* 仅保存在当前页面。原 chatId 用于查回执，sessionId 用于从历史列表重新打开。 */
export interface Delivery {
  key: number;
  chatId: string;
  sessionId: string | null;
  cwd: string;
  requestId: string;
  deliveryEpoch: string;
  text: string;
  images: ImageAttachment[];
  draftRev?: number; // 仅当这次发送实际取走过输入框里的草稿时才有值
}

export interface SendIssue extends Delivery {
  state: 'rejected' | 'checking' | 'unknown' | 'expired';
  reason: string;
}

/* 渲染用消息块。历史回放时由服务端 normalizeTranscript 规整好形状；
 * 流式时由前端按 content_block_* 事件组装（text.done=false 表示还在流式追加） */
export type Block =
  | { type: 'text'; text: string; done?: boolean }
  | { type: 'image'; mediaType: string; data: string }
  | { type: 'thinking'; text: string }
  | {
      type: 'tool_use';
      id: string | null;
      name: string;
      json?: string;       // 流式期间累积的 partial_json
      input?: unknown;     // 解析后的输入参数
      result?: string;     // 工具输出（tool_result 回填）
      isError?: boolean;
    };

export interface Msg {
  key: number; // react key，前端生成
  role: 'user' | 'assistant' | 'system';
  blocks?: Block[]; // user/assistant
  text?: string; // system 通知
  isError?: boolean; // system 错误通知
  issue?: SendIssue; // 渲染时附加，不能混入服务端历史
  ts?: string | null;
  model?: string;
}
