'use strict';
/* 两个 RPC 后端将增量推给现有渲染器，整轮只落一份正文，避免快照和增量重复。 */
const { randomUUID } = require('node:crypto');

function createTurn(model, emit, effort = '') {
  const id = randomUUID();
  const content = [];
  const textBlocks = new Map();
  const tools = new Map();
  const results = new Map();
  let contextTokens = 0;
  let contextWindow = 0;
  const stream = event => emit({ type: 'stream_event', event });
  stream({ type: 'message_start', message: { id, model } });

  function text(key, value, thinking = false, final = false) {
    if (typeof value !== 'string' || !value) return;
    let index = textBlocks.get(key);
    if (index === undefined) {
      index = content.length;
      textBlocks.set(key, index);
      const block = thinking ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
      content.push(block);
      stream({ type: 'content_block_start', index, content_block: block });
    }
    const field = thinking ? 'thinking' : 'text';
    const block = content[index];
    if (final && !value.startsWith(block[field])) {
      // CLI 在完成时可能修订已输出的内容，以最后的快照为准。
      block[field] = value;
      stream({ type: 'content_block_stop', index, content_block: block });
      return;
    }
    const delta = final ? value.slice(block[field].length) : value;
    if (!delta) return;
    block[field] += delta;
    stream({ type: 'content_block_delta', index, delta: { type: field + '_delta', [field]: delta } });
  }

  function tool(toolId, name, input) {
    if (!toolId) return;
    let block = tools.get(toolId);
    if (!block) {
      block = { type: 'tool_use', id: toolId };
      content.push(block);
      tools.set(toolId, block);
    }
    if (name) block.name = name;
    if (input != null) block.input = input;
    emit({ type: 'assistant', message: { id, content: [block] } });
  }

  function result(toolId, output, failed = false) {
    if (!tools.has(toolId)) return;
    const block = { type: 'tool_result', tool_use_id: toolId, is_error: failed,
      content: typeof output === 'string' ? output : JSON.stringify(output ?? '', null, 2) };
    results.set(toolId, block);
    emit({ type: 'user', message: { content: [block] } });
  }

  function usage(tokens, limit) {
    if (Number.isFinite(tokens) && tokens > 0) {
      contextTokens = tokens;
      stream({ type: 'message_delta', usage: { input_tokens: tokens } });
    }
    if (Number.isFinite(limit) && limit > 0) contextWindow = limit;
  }

  function records(error) {
    const rows = [];
    if (content.length) {
      rows.push({ type: 'assistant', message: { id, model, effort, content, contextWindow, usage: { input_tokens: contextTokens } } });
    }
    if (results.size) rows.push({ type: 'user', message: { content: [...results.values()] } });
    if (error) rows.push({ type: 'system', subtype: 'error', message: error });
    return rows;
  }

  return {
    text, tool, result, usage, records,
    toolInput: toolId => tools.get(toolId)?.input,
    modelUsage: () => contextWindow ? { [model]: { contextWindow } } : {},
  };
}

module.exports = { createTurn };
