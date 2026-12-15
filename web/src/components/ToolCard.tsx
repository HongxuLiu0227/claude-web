/* 工具调用卡片：头部（箭头+名称徽章+摘要+三态状态），展开看输入/输出。
 * 新增能力：Edit / Write / MultiEdit 用 react-diff-view 渲染 diff，不再是裸 JSON。 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { createTwoFilesPatch } from 'diff';
import { parseDiff, Diff, Hunk } from 'react-diff-view';
import 'react-diff-view/style/index.css';
import type { Block } from '@/lib/types';
import { useStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import { CopyButton } from './CopyButton';

type ToolBlock = Extract<Block, { type: 'tool_use' }>;

/* 摘要键优先级：取第一个非空字符串做一行摘要（与旧版一致） */
const SUMMARY_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'query', 'prompt'];

function summary(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input.slice(0, 140);
  const o = input as Record<string, unknown>;
  for (const k of SUMMARY_KEYS) {
    const v = o[k];
    if (typeof v === 'string' && v) {
      let s = v;
      if (k === 'pattern' && typeof o.path === 'string' && o.path) s += ' · ' + o.path;
      return s.length > 140 ? s.slice(0, 140) : s;
    }
  }
  try {
    return JSON.stringify(input).slice(0, 130);
  } catch {
    return '';
  }
}

const MAX_OUTPUT = 6000;

function prettyJson(v: unknown): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/* Edit/Write/MultiEdit → 合成 unified diff */
interface Patch {
  file: string;
  oldStr: string;
  newStr: string;
}

function buildPatches(name: string, input: unknown): Patch[] {
  const o = (input || {}) as Record<string, unknown>;
  const file = String(o.file_path || 'file');
  if (name === 'Edit' && typeof o.old_string === 'string') {
    return [{ file, oldStr: o.old_string, newStr: String(o.new_string ?? '') }];
  }
  if (name === 'Write' && typeof o.content === 'string') {
    return [{ file, oldStr: '', newStr: o.content }];
  }
  if (name === 'MultiEdit' && Array.isArray(o.edits)) {
    return (o.edits as Array<Record<string, unknown> | null | undefined>)
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
      .map((e) => ({
        file,
        oldStr: String(e.old_string ?? ''),
        newStr: String(e.new_string ?? ''),
      }));
  }
  return [];
}

function DiffView({ patch, fallback }: { patch: Patch; fallback: ReactNode }) {
  let diffText: string;
  try {
    diffText = createTwoFilesPatch(patch.file, patch.file, patch.oldStr, patch.newStr, '', '', { context: 3 });
  } catch {
    return fallback;
  }
  // react-diff-view 的解析器不认 createTwoFilesPatch 加的 Index:/=== 头，先剥掉
  const clean = diffText
    .split('\n')
    .filter((l) => !l.startsWith('Index:') && !l.startsWith('==='))
    .join('\n');
  let files;
  try {
    files = parseDiff(clean, { nearbySequences: 'zip' });
  } catch {
    return fallback;
  }
  const file = files[0];
  // 无变化时解析结果可能没有文件或 hunk，保留原始输入，避免空白或解构异常。
  if (!file?.hunks?.length) return fallback;
  const { type, hunks } = file;
  return (
    <Diff
      className="diff"
      viewType="unified"
      diffType={type}
      hunks={hunks}
      optimizeSelection={false}
    >
      {(hs) => hs.map((h) => <Hunk key={h.content} hunk={h} />)}
    </Diff>
  );
}

export function ToolCard({ block, pending }: { block: ToolBlock; pending: boolean }) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const waiting = useStore(s => !!block.id && s.approvals.some(a => a.toolUseId === block.id));

  const hasResult = block.result !== undefined;
  const state = block.isError ? 'err' : hasResult ? 'done' : waiting ? 'waiting' : pending ? 'running' : 'done';
  const stateLabel =
    state === 'err' ? '✕ 失败' : state === 'done' ? '✓ 完成' : state === 'waiting' ? '等待审批' : '执行中…';

  const command = block.name === 'Bash' && block.input && typeof block.input === 'object'
    && 'command' in block.input && typeof block.input.command === 'string' ? block.input.command : '';
  const patches = open && typeof block.input === 'object' && block.input !== null
    ? buildPatches(block.name, block.input)
    : [];
  const showDiff = patches.length > 0;
  const input = open ? prettyJson(block.input) : '';
  const rawInput = (
    <pre className="font-mono text-xs max-h-[300px] overflow-auto whitespace-pre-wrap break-all text-foreground/90">
      {input}
    </pre>
  );

  const output = block.result ?? '';
  const truncated =
    !expanded && output.length > MAX_OUTPUT ? output.slice(0, MAX_OUTPUT) : output;

  return (
    <div className="my-2 rounded-xl border border-border bg-card text-sm overflow-hidden">
      <div className="flex items-center">
        <button
          type="button" aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="min-w-0 flex-1 flex items-center gap-2 px-3 py-2 max-md:min-h-11 text-left hover:bg-accent/50 transition-colors"
        >
          <span className={cn('text-muted-foreground transition-transform', open && 'rotate-90')}>▸</span>
          <span className="max-w-[45%] truncate font-mono text-xs px-1.5 py-0.5 rounded bg-primary/15 text-primary">
            {block.name || 'tool'}
          </span>
          <span className="flex-1 truncate text-muted-foreground text-xs">
            {summary(block.input)}
          </span>
          <span className={cn(
            'text-xs shrink-0',
            state === 'done' && 'text-green',
            state === 'waiting' && 'text-amber',
            state === 'err' && 'text-destructive',
            state === 'running' && 'text-muted-foreground animate-pulse',
          )}>
            {stateLabel}
          </span>
        </button>
        {command && <div className="pr-1"><CopyButton label="复制命令" caption="复制命令" text={command} /></div>}
      </div>

      {open && (
        <div className="border-t border-border px-3 py-2 space-y-3">
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
              输入
              <CopyButton label="复制输入" caption="复制参数" text={input} />
            </div>
            {showDiff ? (
              patches.map((p, i) => (
                <DiffView
                  key={i}
                  patch={p}
                  fallback={
                    patches.length === 1 ? rawInput : (
                      <pre className="font-mono text-xs max-h-[300px] overflow-auto whitespace-pre-wrap break-all text-foreground/90">
                        {prettyJson({ file_path: p.file, old_string: p.oldStr, new_string: p.newStr })}
                      </pre>
                    )
                  }
                />
              ))
            ) : (
              rawInput
            )}
          </div>
          {hasResult && (
            <div>
              <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
                输出
                <CopyButton label="复制输出" caption={output.length > MAX_OUTPUT ? '复制全部输出' : '复制输出'} text={output} />
              </div>
              <pre className={cn(
                'font-mono text-xs max-h-[300px] overflow-auto whitespace-pre-wrap break-all',
                block.isError ? 'text-destructive' : 'text-foreground/90',
              )}>
                {truncated}
              </pre>
              {!expanded && output.length > MAX_OUTPUT && (
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  className="mt-1 text-xs text-primary hover:underline"
                >
                  展开全部（{output.length.toLocaleString()} 字符）
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
