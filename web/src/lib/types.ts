/* 与后端 API 契约对应的类型定义 */

export interface BootInfo {
  claude: string;
  claudeVersion: string | null;
  claudeHome: string;
  defaultCwd: string;
  home: string;
  permissionModes: string[];
  platform: string;
  remoteCap?: boolean;
  maxMessageBytes?: number;
  cookieAuth?: boolean;
}

export interface SessionMeta {
  id: string;
  recordKey?: string;
  conflict?: string;
  cwd: string;
  title: string;
  customTitle?: string;
  mtime: number;
  size: number;
  msgs: number;
  model: string | null;
  activeStatus?: 'running' | 'starting';
}

export type Status = 'idle' | 'starting' | 'running' | 'error';

export type AllowedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ImageAttachment {
  id: string;
  mediaType: AllowedImageMime;
  data: string; // 纯 base64（不含 data:...;base64, 前缀）
  name?: string;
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
  failed?: boolean; // user 消息发送失败（被拒/未投送），保留供复制重发
  ts?: string | null;
  model?: string;
}
