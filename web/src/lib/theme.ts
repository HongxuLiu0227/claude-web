/* 主题管理：亮/暗切换。CSS 变量分 :root（亮）和 .dark（暗）两套，
 * 切换就是给 <html> 加/去 dark class；shadcn 组件全部基于变量所以自动适配。
 * 持久化到 LS（cw.theme），下次启动保持。 */
import { getState, LS, setState } from './store';

export type Theme = 'light' | 'dark';

export function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  LS.set('theme', theme);
  setState({ theme });
}

export function toggleTheme() {
  applyTheme(getState().theme === 'dark' ? 'light' : 'dark');
}

/* boot 时调用：恢复上次选择（默认暗色，延续一直以来的 Tokyo Night） */
export function initTheme() {
  const theme = LS.get<Theme>('theme', 'dark');
  document.documentElement.classList.toggle('dark', theme === 'dark');
  setState({ theme });
}
