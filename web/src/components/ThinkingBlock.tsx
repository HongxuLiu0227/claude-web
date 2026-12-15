/* 思考过程折叠块（violet 虚线框样式延续旧版） */
import { CopyButton } from './CopyButton';

export function ThinkingBlock({ text }: { text: string }) {
  return (
    <div className="relative my-2">
      <details className="think">
        <summary>思考过程</summary>
        <div className="think-body">{text}</div>
      </details>
      <div className="absolute right-1 top-px">
        <CopyButton label="复制思考过程" caption="复制" text={text} />
      </div>
    </div>
  );
}
