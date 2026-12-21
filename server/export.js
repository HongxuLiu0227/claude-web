'use strict';
const { resolveTranscript, readTextTranscript, loadCustomTitles } = require('./transcripts');

function filenameFor(title) {
  // 限制码点数，避免切断表情。保留中文，同时避开 Windows 保留名、路径符和尾部的点。
  const clean = title.replace(/[<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\.md$/i, '');
  let name = Array.from(clean).slice(0, 60).join('').replace(/^[. ]+|[. ]+$/g, '');
  if (!name) name = '会话';
  if (/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name;
  return name + '.md';
}

// 生成中的消息可能停在代码块内。仅补齐未闭合的顶层围栏，避免下一条消息也变成代码。
function closeFence(text) {
  let open = '';
  for (const [, fence, rest] of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    if (!open) {
      if (fence[0] !== '`' || !rest.includes('`')) open = fence;
    } else if (fence.startsWith(open) && !rest.trim()) {
      open = '';
    }
  }
  return open ? text + (text.endsWith('\n') ? '' : '\n') + open : text;
}

function formatMarkdown(rawTitle, items, provider) {
  const title = rawTitle.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\s]+/gu, ' ').trim() || '(无标题)';
  const heading = title.replace(/[\\`*_~\[\]#<>&|]/g, '\\$&');
  const sections = [];
  let imageCount = 0;
  for (const { role, blocks } of items) {
    if (role !== 'user' && role !== 'assistant') continue;
    const parts = [];
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text);
      } else if (block.type === 'image') {
        parts.push('[图片已省略]');
        imageCount++;
      }
    }
    if (!parts.length) continue;
    const label = role === 'user' ? '你' : { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' }[provider];
    sections.push('## ' + label + '\n\n' + closeFence(parts.join('\n\n')));
  }
  return {
    filename: filenameFor(title),
    markdown: '# ' + heading + '\n\n' + sections.join('\n\n') + '\n',
    messageCount: sections.length,
    imageCount,
  };
}

function exportSession(req, res) {
  res.set('Cache-Control', 'no-store');
  const { id, recordKey } = req.body || {};
  if (typeof id !== 'string' || typeof recordKey !== 'string' || !recordKey.trim()) {
    return res.status(400).json({ error: '请提供会话 ID 和文件标识' });
  }
  const target = resolveTranscript(id, recordKey);
  if (target.error) return res.status(target.status).json({ error: target.error });

  let detail;
  try { detail = readTextTranscript(target); } catch {
    return res.status(409).json({ error: '无法读取最新会话记录，请刷新列表后重试' });
  }
  if (!detail) return res.status(409).json({ error: '会话记录已变更，请刷新列表后重试' });
  const data = formatMarkdown(loadCustomTitles()[id] || detail.title, detail.items, target.provider);
  if (!data.messageCount) return res.status(422).json({ error: '这段会话没有可导出的消息' });
  res.json(data);
}

module.exports = { exportSession };
