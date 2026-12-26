import { existsSync, readFileSync } from 'node:fs';
import {
  resolveChainJsonlPath,
  resolveChainMarkdownPath,
  resolveHandoffPath,
  writeTextAtomic,
} from './paths.mjs';
import { extractUserText } from './transcript.mjs';

const MAX_TOOL_HINT_CHARS = 160;
const MAX_CHAIN_SEGMENT_TEXT = 12000;

function extractAssistantReply(entry) {
  for (const key of ['response', 'text', 'message', 'content']) {
    if (typeof entry?.[key] === 'string' && entry[key].trim()) {
      return entry[key].trim();
    }
  }
  return '';
}

function summarizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
  const items = [];
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const name = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'tool';
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    let hint = '';
    for (const key of ['Path', 'path', 'filePath', 'TargetFile', 'CommandLine', 'query', 'DirectoryPath', 'SearchPath']) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        hint = args[key].replace(/\s+/g, ' ').trim().slice(0, MAX_TOOL_HINT_CHARS);
        break;
      }
    }
    items.push(hint ? `${name}(${hint})` : name);
  }
  return items;
}

function clipBlock(text, maxLen) {
  const s = String(text || '').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen).trimEnd()}\n...[truncated]` : s;
}

export function extractTimelineItems(entries = []) {
  const items = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const timestamp = typeof entry.created_at === 'string' ? entry.created_at : '';
    if (entry.type === 'CHECKPOINT' && typeof entry.content === 'string' && entry.content.trim()) {
      items.push({
        role: 'checkpoint',
        timestamp,
        text: clipBlock(entry.content, MAX_CHAIN_SEGMENT_TEXT),
      });
      continue;
    }
    if (entry.type === 'USER_INPUT') {
      const text = clipBlock(extractUserText(entry.content), MAX_CHAIN_SEGMENT_TEXT);
      if (text) {
        items.push({ role: 'user', timestamp, text });
      }
      continue;
    }
    if (entry.type === 'PLANNER_RESPONSE') {
      const tools = summarizeToolCalls(entry.tool_calls);
      const reply = clipBlock(extractAssistantReply(entry), MAX_CHAIN_SEGMENT_TEXT);
      if (tools.length > 0 || reply) {
        items.push({
          role: 'assistant',
          timestamp,
          tools,
          text: reply,
        });
      }
    }
  }
  return items;
}

export function readChainSegments(pluginDataDir, chainId) {
  const jsonlPath = resolveChainJsonlPath(pluginDataDir, chainId);
  if (!jsonlPath || !existsSync(jsonlPath)) return [];
  let raw = '';
  try {
    raw = readFileSync(jsonlPath, 'utf-8');
  } catch {
    return [];
  }
  const segments = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && typeof parsed.conversationId === 'string') {
        segments.push(parsed);
      }
    } catch {}
  }
  return segments;
}

export function renderChainMarkdown(chainId, segments) {
  const lines = [
    '# Unified Conversation History',
    '',
    `- Chain ID: ${chainId}`,
    `- Segments: ${segments.length}`,
    '',
  ];

  segments.forEach((seg, idx) => {
    const num = idx + 1;
    const title = seg.title ? ` · ${seg.title}` : '';
    const ctxK = Math.round((Number(seg.contextTokens) || 0) / 1000);
    lines.push(`## Segment ${num}${title}`);
    lines.push(`- Conversation ID: ${seg.conversationId}`);
    lines.push(`- Recorded At: ${seg.recordedAt || ''}`);
    if (ctxK > 0) {
      lines.push(`- Peak Context: ${ctxK}K (${seg.triggerType || 'hot'})`);
    }
    lines.push('');

    const items = Array.isArray(seg.items) ? seg.items : [];
    for (const item of items) {
      if (item.role === 'checkpoint') {
        lines.push('### Prior Checkpoint');
        lines.push(item.text);
        lines.push('');
      } else if (item.role === 'user') {
        lines.push(`### User${item.timestamp ? ` (${item.timestamp})` : ''}`);
        lines.push(item.text);
        lines.push('');
      } else if (item.role === 'assistant') {
        lines.push(`### Assistant${item.timestamp ? ` (${item.timestamp})` : ''}`);
        if (Array.isArray(item.tools) && item.tools.length > 0) {
          lines.push(`- Tools: ${item.tools.join(', ')}`);
        }
        if (item.text) {
          lines.push(item.text);
        }
        lines.push('');
      }
    }
  });

  return `${lines.join('\n').trimEnd()}\n`;
}

export function appendSegmentToChain({
  pluginDataDir,
  chainId,
  conversationId,
  title = '',
  triggerType = 'hot',
  contextTokens = 0,
  entries = [],
  nowIso = new Date().toISOString(),
}) {
  const markdownPath = resolveChainMarkdownPath(pluginDataDir, chainId);
  const jsonlPath = resolveChainJsonlPath(pluginDataDir, chainId);
  if (!markdownPath || !jsonlPath) {
    throw new Error('Invalid chainId for chain storage');
  }

  const segments = readChainSegments(pluginDataDir, chainId);
  const nextSegment = {
    conversationId,
    title: String(title || '').trim(),
    triggerType: triggerType === 'cold' ? 'cold' : 'hot',
    contextTokens: Math.max(0, Math.round(Number(contextTokens) || 0)),
    recordedAt: nowIso,
    items: extractTimelineItems(entries),
  };

  const existingIdx = segments.findIndex((s) => s.conversationId === conversationId);
  if (existingIdx >= 0) {
    segments[existingIdx] = nextSegment;
  } else {
    segments.push(nextSegment);
  }

  const jsonlBody = `${segments.map((s) => JSON.stringify(s)).join('\n')}\n`;
  writeTextAtomic(jsonlPath, jsonlBody);
  const markdown = renderChainMarkdown(chainId, segments);
  writeTextAtomic(markdownPath, markdown);

  return {
    chainId,
    markdownPath,
    jsonlPath,
    segmentCount: segments.length,
  };
}

export function readPriorHandoffSummary({ pluginDataDir, conversationId, state }) {
  const fromId = state?.handoffTargets?.[conversationId]?.fromConversationId || '';
  if (!fromId) return '';
  const p = resolveHandoffPath(pluginDataDir, fromId);
  if (!p || !existsSync(p)) return '';
  try {
    return readFileSync(p, 'utf-8').trim();
  } catch {
    return '';
  }
}
