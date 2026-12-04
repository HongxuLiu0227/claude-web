'use strict';
/* 访问令牌校验：本机无鉴权是已知的攻击面（恶意网页可向 127.0.0.1 发请求）。
 * 单 token 模型：--token / CLAUDE_WEB_TOKEN 指定，否则启动时随机生成并打印。 */
const { TOKEN } = require('./config');

/** 校验 query.token 或 Authorization: Bearer（EventSource 不能加 header，只能走 query） */
function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const t = req.query.token || (header.startsWith('Bearer ') ? header.slice(7) : '');
  if (t !== TOKEN) return res.status(401).json({ error: 'unauthorized' });
  next();
}

module.exports = auth;
