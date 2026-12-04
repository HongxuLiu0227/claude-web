/* 思考过程折叠块（violet 虚线框样式延续旧版） */
export function ThinkingBlock({ text }: { text: string }) {
  return (
    <details className="think">
      <summary>思考过程</summary>
      <div className="think-body">{text}</div>
    </details>
  );
}
