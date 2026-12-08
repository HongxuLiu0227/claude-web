/* 令牌管理 + API 客户端。
 * 令牌来源：启动 URL 的 ?token=（服务端自动拼好）→ 存入 localStorage，之后从地址栏抹掉。 */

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

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers = { ...(opts.headers || {}), Authorization: `Bearer ${getToken()}` } as HeadersInit;
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    throw new ApiError('访问令牌无效：请用启动日志里打印的 URL 打开页面（或重启服务获取新令牌）', 401);
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j.error) msg = j.error;
    } catch { /* ignore */ }
    throw new ApiError(msg, res.status);
  }
  return (await res.json()) as T;
}

/* EventSource 不能加 header，令牌只能拼 query */
export function sseUrl(path: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}token=${encodeURIComponent(getToken())}`;
}

/* WebSocket 通道地址（ws/wss 跟随当前页面协议，token 走 query） */
export function wsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sep = path.includes('?') ? '&' : '?';
  return `${proto}//${window.location.host}${path}${sep}token=${encodeURIComponent(getToken())}`;
}
