/* 令牌管理 + API 客户端。
 * 令牌来源：启动 URL 的 ?token=（服务端自动拼好）→ 存入 localStorage，之后从地址栏抹掉。
 * 远程访问时主鉴权是登录后的 HttpOnly 会话 Cookie（fetch 自动携带），token 为兼容路径。 */

import { useStore } from './store';

const TOKEN_KEY = 'cw.token';

export function initToken(): string {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get('token');
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    url.searchParams.delete('token');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  return getToken();
}

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function clearToken() {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export class ApiError extends Error {
  status: number;
  deliveryEpoch?: string;
  constructor(message: string, status: number, deliveryEpoch?: string) {
    super(message);
    this.status = status;
    this.deliveryEpoch = deliveryEpoch;
  }
}

export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    // 远程模式：cookie 会话失效/未登录 → 弹密码登录框
    useStore.setState({ loginRequired: true });
    throw new ApiError('需要登录', 401);
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let deliveryEpoch: string | undefined;
    try {
      const j = (await res.json()) as { error?: string; deliveryEpoch?: string };
      if (j.error) msg = j.error;
      if (typeof j.deliveryEpoch === 'string') deliveryEpoch = j.deliveryEpoch;
    } catch { /* ignore */ }
    throw new ApiError(msg, res.status, deliveryEpoch);
  }
  return (await res.json()) as T;
}

/* EventSource 不能加 header，仅本机 token 模式才拼 query（Cookie 模式自动随请求携带） */
export function sseUrl(path: string): string {
  const token = getToken();
  if (!token) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}token=${encodeURIComponent(token)}`;
}

/* WebSocket 通道地址（ws/wss 跟随当前页面协议，仅非空 token 时拼 query） */
export function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = getToken();
  if (!token) return `${proto}//${window.location.host}${path}`;
  const sep = path.includes('?') ? '&' : '?';
  return `${proto}//${window.location.host}${path}${sep}token=${encodeURIComponent(token)}`;
}
