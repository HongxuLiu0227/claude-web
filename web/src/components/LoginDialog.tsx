/* 登录弹窗：远程访问时输入密码换会话 Cookie。
 * 登录成功直接刷新页面（所有连接带 Cookie 重建，最干净）。 */
import { useState } from 'react';
import { clearToken } from '@/lib/api';
import { setState, useStore } from '@/lib/store';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function LoginDialog() {
  const open = useStore((s) => s.loginRequired);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        clearToken();
        window.location.reload();
        return;
      }
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      setError(j.error || (res.status === 429 ? '失败次数过多，请稍后再试' : '密码错误'));
    } catch {
      setError('无法连接服务端');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => setState({ loginRequired: o })}>
      <DialogContent className="bg-card text-foreground border-border max-w-sm">
        <DialogHeader>
          <DialogTitle>输入密码</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            这台服务器开启了远程访问保护。密码在启动日志里（token 或 --password 指定的值）。
          </DialogDescription>
        </DialogHeader>
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
          placeholder="密码"
          className="bg-secondary border-border"
          autoFocus
        />
        {error && <div className="text-xs text-destructive">{error}</div>}
        <Button type="button" onClick={() => void submit()} disabled={busy || !password}>
          {busy ? '登录中…' : '登录'}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
