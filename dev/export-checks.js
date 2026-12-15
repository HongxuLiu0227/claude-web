'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function checkExport({ BASE, TOKEN, FAKE_CLAUDE_HOME, AUDIT_LOG, check, get }) {
  const post = async (body, action = 'export', auth = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = 'Bearer ' + TOKEN;
    const res = await fetch(BASE + '/api/session/' + action, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    return { status: res.status, cache: res.headers.get('cache-control'), ...await res.json() };
  };

  const dir = path.join(FAKE_CLAUDE_HOME, 'projects', 'export');
  fs.mkdirSync(dir);
  const id = 'export-mixed';
  const file = path.join(dir, id + '.jsonl');
  const hidden = '省略内容_732';
  const imageData = Buffer.from('示例图片').toString('base64');
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } };
  const user = content => ({ type: 'user', message: { content } });
  const ai = (id, ...content) => ({ type: 'assistant', message: { id, model: hidden, content } });
  const text = text => ({ type: 'text', text });
  const write = rows => fs.writeFileSync(file, rows.map(row =>
    JSON.stringify({ sessionId: id, cwd: '/example/private-notes', ...row })).join('\n') + '\n');
  const reference = async () => {
    const { sessions } = JSON.parse((await get('/api/sessions')).body);
    return { id, recordKey: sessions.find(s => s.id === id).recordKey };
  };
  const code = '```js\nfunction demo() {\n\n  return "你好";\n}\n```';
  write([
    { type: 'ai-title', aiTitle: '编程笔记' },
    { ...user(hidden), isMeta: true }, { ...ai('side', text(hidden)), isSidechain: true },
    user([image, text('导出示例 📝')]),
    ai('tool', { type: 'thinking', thinking: hidden }, { type: 'tool_use', id: 't', name: hidden, input: { hidden } }),
    user([{ type: 'tool_result', tool_use_id: 't', content: hidden }]),
    { type: 'system', subtype: 'error', message: hidden },
    ai('answer', text('保留**格式**。')), ai('answer', text(code)),
    user([image]),
  ]);
  fs.utimesSync(file, 100, 100);
  const original = fs.readFileSync(file, 'utf8');
  const originalTime = fs.statSync(file).mtimeMs;
  const ref = await reference();
  check('导出需要登录', (await post(ref, 'export', false)).status === 401);
  const invalid = [{ id }, { recordKey: ref.recordKey }, { ...ref, recordKey: 1 }, { ...ref, id: '' }];
  check('导出必须指定会话和文件标识', (await Promise.all(invalid.map(body => post(body)))).every(r => r.status === 400));
  const result = await post({ ...ref, title: hidden });
  const md = result.markdown || '';
  check('导出保留中文标题和角色顺序，连续助手分块合并，只有工具和思考的消息不算正文',
    result.status === 200 && result.messageCount === 3 && md.startsWith('# 编程笔记\n')
    && md.match(/^## .+$/gm)?.join('|') === '## 你|## Claude|## 你');
  const [, first, reply, last] = md.split(/^## .+$/gm);
  check('Markdown 保留中文、表情、代码块内缩进和空行',
    first?.includes('导出示例 📝') && reply?.includes('保留**格式**。') && reply.indexOf(code) > reply.indexOf('保留**格式**。'));
  check('图文和纯图消息各保留占位，响应不含图片数据、工具、内部信息或路径',
    result.imageCount === 2 && first?.includes('[图片已省略]') && last?.trim() === '[图片已省略]'
    && md.split('[图片已省略]').length === 3
    && ![hidden, imageData, '/example/private-notes', id, ref.recordKey].some(value => JSON.stringify(result).includes(value)));
  check('导出响应禁止缓存，正文不进入审计日志',
    result.cache === 'no-store' && !fs.readFileSync(AUDIT_LOG, 'utf8').includes('导出示例'));

  await post({ ...ref, title: '中文笔记 / 代码:*?"<>|\\' }, 'rename');
  const renamed = await post(ref);
  check('导出跟随最新自定义标题，中文文件名移除跨平台禁用字符',
    renamed.markdown?.startsWith('# 中文笔记') && renamed.filename?.includes('中文笔记')
    && renamed.filename.endsWith('.md') && !/[\\/:*?"<>|]/.test(renamed.filename));
  check('导出不修改转录正文、更新时间或创建副本', fs.readFileSync(file, 'utf8') === original
    && fs.statSync(file).mtimeMs === originalTime && fs.readdirSync(dir).length === 1);

  write([user('````md\n```'), ai('code', text('~~~js\nexample()')), user('后续消息')]);
  const fences = (await post(ref)).markdown || '';
  check('补齐未闭合的反引号和波浪线围栏，短围栏不提前结束代码块',
    /````md\n```\n+````\n+## Claude\n+~~~js\nexample\(\)\n+~~~\n+## 你\n+后续消息/.test(fences));
  write([ai('empty', { type: 'thinking', thinking: hidden })]);
  const empty = await post(ref);
  check('无可导出正文时给出明确提示', empty.status === 422 && !!empty.error && !empty.markdown);

  fs.renameSync(file, file + '.old');
  check('已移走的会话不能导出', (await post(ref)).status === 404);
  write([user('同名新记录')]);
  const stale = await post(ref);
  check('旧列表不能导出已被替换的记录', stale.status === 409 && !stale.markdown);
};
