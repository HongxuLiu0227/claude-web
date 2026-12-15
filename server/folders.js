'use strict';
/* 远程选择器只在服务端选定的目录内按层列举，不接受客户端提供的绝对路径。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const PAGE_SIZE = 100;
const order = new Intl.Collator('zh-CN', { numeric: true });
const win = process.platform === 'win32';

function createRoots(configured, home = os.homedir(), cwd = process.cwd()) {
  const defaults = [
    { location: path.join(home, 'Desktop'), label: '桌面' },
    { location: path.join(home, 'Documents'), label: '文稿' },
    { location: cwd, label: '启动项目' },
  ];
  const locations = configured?.length ? configured.map(location => ({ location })) : defaults;
  const roots = new Map();
  for (const { location, label } of locations) {
    const folder = location === '~' ? home : path.resolve(cwd,
      location.startsWith('~/') ? path.join(home, location.slice(2)) : location);
    try {
      const real = fs.realpathSync.native(folder);
      if (roots.has(real)) continue;
      if (real === path.parse(real).root || !fs.statSync(real).isDirectory()) {
        if (configured?.length) console.warn('[claude-web] 浏览入口需要指定一个文件夹，不能是磁盘根目录', folder);
        continue;
      }
      roots.set(real, { id: randomUUID(), real, path: folder, label: label || path.basename(folder) });
    } catch {
      // 默认位置可能不存在。显式配置失效时也不回退到其他位置。
      if (configured?.length) console.warn('[claude-web] 无法打开指定的浏览目录', folder);
    }
  }
  return [...roots.values()];
}

function folderName(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 255 && !s.startsWith('.')
    && !/[/\\\x00-\x1f\x7f]/.test(s) && !(win && (s.includes(':') || /[. ]$/.test(s)));
}

function badInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return true;
  if (!Object.keys(body).length) return false;
  const { rootId, parts, query = '', offset = 0, select = false } = body;
  return Object.keys(body).some(k => !['rootId', 'parts', 'query', 'offset', 'select'].includes(k))
    || typeof rootId !== 'string' || !Array.isArray(parts) || parts.length > 128 || !parts.every(folderName)
    || typeof query !== 'string' || query.length > 255 || typeof select !== 'boolean'
    || !Number.isSafeInteger(offset) || offset < 0;
}

const fold = s => s.normalize('NFC').toLowerCase();

// 根目录可以是启动者指定的别名。只打开启动时记录的真实路径，子目录不跟随链接。
async function resolveFolder(root, parts) {
  let folder = root.real;
  if (!(await fs.promises.lstat(folder)).isDirectory()) return null;
  for (const name of parts) {
    folder = path.join(folder, name);
    if (!(await fs.promises.lstat(folder)).isDirectory()) return null;
  }
  const real = await fs.promises.realpath(folder);
  if (path.relative(root.real, real) !== parts.join(path.sep)) return null;
  // 返回给会话的路径沿用启动者看到的形式，并确认它仍指向同一位置。
  const display = path.join(root.path, ...parts);
  if (display !== folder && await fs.promises.realpath(display) !== real) return null;
  return { real, display };
}

function createFolderBrowser(enabled, configured) {
  const roots = enabled ? createRoots(configured) : [];
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return res.status(403).json({ error: '本机模式请使用系统目录选择器。' });
    if (badInput(req.body)) return res.status(400).json({ error: '目录选择参数无效。' });
    if (!Object.keys(req.body).length) {
      return res.json({ roots: roots.map(({ id, label, path }) => ({ id, label, path })) });
    }

    const { rootId, parts, query = '', offset = 0, select } = req.body;
    const root = roots.find(r => r.id === rootId);
    if (!root) return res.status(404).json({ error: '目录入口已变化，请返回重新选择。' });
    const missing = () => res.status(404).json({ error: '目录已移动或不可用，请返回上级重新选择。' });
    try {
      const target = await resolveFolder(root, parts);
      if (!target) return missing();
      if (select) {
        await fs.promises.access(target.real, fs.constants.R_OK | fs.constants.X_OK);
        return res.json({ path: target.display });
      }

      const filter = fold(query);
      const folders = [];
      const dir = await fs.promises.opendir(target.real);
      for await (const item of dir) {
        if (res.destroyed) return;
        if (item.isDirectory() && folderName(item.name) && (!filter || fold(item.name).includes(filter))) {
          folders.push(item.name);
        }
      }
      folders.sort(order.compare);
      const end = offset + PAGE_SIZE;
      return res.json({
        path: target.display, folders: folders.slice(offset, end), total: folders.length,
        nextOffset: end < folders.length ? end : null,
      });
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') return missing();
      if (err.code === 'ENAMETOOLONG' || err.code === 'EINVAL') {
        return res.status(400).json({ error: '目录路径过长或无效，请返回上级重新选择。' });
      }
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        return res.status(403).json({ error: '运行 Claude Web 的电脑没有权限读取此目录。' });
      }
      return res.status(500).json({ error: '无法读取目录，请重试。' });
    }
  };
}

module.exports = { createFolderBrowser, createRoots };
