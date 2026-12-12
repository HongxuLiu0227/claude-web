import { Component } from 'react';
import type { ReactNode } from 'react';

interface Props {
  children: ReactNode;
  message?: string;
}

/** 隔离渲染异常；重试不会清除会话、消息或输入框中的草稿。 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="m-4 rounded-xl border border-destructive/40 p-4 text-sm text-foreground">
        <p>{this.props.message || '这部分内容暂时无法显示。'}</p>
        <button
          type="button"
          className="mt-2 text-primary hover:underline"
          onClick={() => this.setState({ failed: false })}
        >
          重试显示
        </button>
      </div>
    );
  }
}
