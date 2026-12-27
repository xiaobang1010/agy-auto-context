import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  ensureDir,
  resolveChainAssetsDir,
  resolveChainJsonlPath,
  resolveChainMarkdownPath,
  resolveConversationBrainDir,
  resolveHandoffPath,
  writeTextAtomic,
} from './paths.mjs';
import { extractUserText } from './transcript.mjs';

const MAX_TOOL_HINT_CHARS = 160;
const MAX_CHAIN_SEGMENT_TEXT = 12000;
const MAX_TOOL_RESULT_CHARS = 900;
const HEADER_STRIP_RE = /^(?:(?:Created|Completed) At:\s*\S+\s*)+/i;
const RAW_FILE_READ_RE = /^(?:Showing lines \d+-\d+ of \d+|Partial read \(lines \d+-\d+ of \d+\)|Showing bytes \d+-\d+)/i;
const ERROR_OUTCOME_RE = /\b(?:error|failed|failure|exception|traceback|assertionerror|enoent|eacces|econnrefused|exit(?:ed with)? code [1-9]\d*|status:\s*error)\b/i;
const SIGNIFICANT_OUTCOME_RE = /\b(?:command exited with code|made \d+ replacement|applied \d+ edits|created file|https?:\/\/|pass \d+|fail \d+|conversationid|subagent)\b/i;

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
    for (const key of ['Path', 'path', 'filePath', 'TargetFile', 'CommandLine', 'Role', 'Recipient', 'query', 'DirectoryPath', 'SearchPath']) {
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

export function classifyToolResultEntry(entry) {
  if (!entry || entry.type !== 'GENERIC' || typeof entry.content !== 'string') return null;
  const stripped = entry.content.replace(HEADER_STRIP_RE, '').trim();
  if (!stripped || stripped === 'OK') return null;
  if (RAW_FILE_READ_RE.test(stripped)) return null;

  const isError = entry.status === 'ERROR' || ERROR_OUTCOME_RE.test(stripped);
  if (isError) {
    return {
      kind: 'error',
      text: clipBlock(stripped, 1200),
    };
  }
  if (stripped.length <= 500 || SIGNIFICANT_OUTCOME_RE.test(stripped)) {
    return {
      kind: 'result',
      text: clipBlock(stripped, MAX_TOOL_RESULT_CHARS),
    };
  }
  return null;
}

function collectFilesRecursive(dirPath, rootDir = dirPath, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const name of readdirSync(dirPath)) {
    const full = join(dirPath, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectFilesRecursive(full, rootDir, out);
    } else if (st.isFile()) {
      out.push({
        relativePath: relative(rootDir, full).replace(/\\/g, '/'),
        fullPath: full,
        sizeBytes: st.size,
      });
    }
  }
  return out;
}

export function backupConversationAssets({
  pluginDataDir,
  chainId,
  conversationId,
  env = process.env,
} = {}) {
  const brainDir = resolveConversationBrainDir({ conversationId, env });
  const targetDir = resolveChainAssetsDir(pluginDataDir, chainId, conversationId);
  if (!brainDir || !targetDir) {
    return { assetsDir: targetDir || '', files: [], logsDir: '', transcriptPath: '', transcriptFullPath: '' };
  }

  let copiedAny = false;
  for (const name of readdirSync(brainDir)) {
    if (name === '.system_generated') continue;
    const src = join(brainDir, name);
    const dst = join(targetDir, name);
    try {
      ensureDir(targetDir);
      cpSync(src, dst, { recursive: true, force: true });
      copiedAny = true;
    } catch {}
  }

  const rawLogsDir = join(brainDir, '.system_generated', 'logs');
  const backupLogsDir = join(targetDir, 'logs');
  let transcriptPath = '';
  let transcriptFullPath = '';
  if (existsSync(rawLogsDir)) {
    for (const logName of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const src = join(rawLogsDir, logName);
      if (!existsSync(src)) continue;
      const dst = join(backupLogsDir, logName);
      try {
        ensureDir(backupLogsDir);
        cpSync(src, dst, { force: true });
        copiedAny = true;
        if (logName === 'transcript.jsonl') transcriptPath = dst;
        if (logName === 'transcript_full.jsonl') transcriptFullPath = dst;
      } catch {}
    }
  }

  if (!copiedAny && !existsSync(targetDir)) {
    return { assetsDir: targetDir, files: [], logsDir: '', transcriptPath: '', transcriptFullPath: '' };
  }

  const allFiles = collectFilesRecursive(targetDir).filter(
    (f) => !f.relativePath.startsWith('logs/'),
  );
  return {
    assetsDir: targetDir,
    files: allFiles,
    logsDir: existsSync(backupLogsDir) ? backupLogsDir : '',
    transcriptPath,
    transcriptFullPath,
  };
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
      const mediaCount = Array.isArray(entry.media) ? entry.media.length : 0;
      if (text || mediaCount > 0) {
        items.push({ role: 'user', timestamp, text, mediaCount });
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
      continue;
    }
    if (entry.type === 'GENERIC') {
      const outcome = classifyToolResultEntry(entry);
      if (outcome) {
        items.push({
          role: outcome.kind === 'error' ? 'tool_error' : 'tool_result',
          timestamp,
          text: outcome.text,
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
    if (Array.isArray(seg.preservedAssets) && seg.preservedAssets.length > 0) {
      lines.push('- Preserved Artifacts & Uploads:');
      for (const a of seg.preservedAssets) {
        lines.push(`  - ${a.fullPath}`);
      }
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
        if (item.mediaCount > 0) {
          lines.push(`- Attachments: ${item.mediaCount} file(s)`);
        }
        if (item.text) lines.push(item.text);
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
      } else if (item.role === 'tool_error') {
        lines.push(`### Tool Error${item.timestamp ? ` (${item.timestamp})` : ''}`);
        lines.push(item.text);
        lines.push('');
      } else if (item.role === 'tool_result') {
        lines.push(`### Tool Outcome${item.timestamp ? ` (${item.timestamp})` : ''}`);
        lines.push(item.text);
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
  preservedAssets = [],
  nowIso = new Date().toISOString(),
}) {
  const markdownPath = resolveChainMarkdownPath(pluginDataDir, chainId);
  const jsonlPath = resolveChainJsonlPath(pluginDataDir, chainId);
  if (!markdownPath || !jsonlPath) {
    throw new Error('Invalid chainId for chain storage');
  }

  const segments = readChainSegments(pluginDataDir, chainId);
  const existingIdx = segments.findIndex((s) => s.conversationId === conversationId);
  const prevAssets = existingIdx >= 0 && Array.isArray(segments[existingIdx].preservedAssets)
    ? segments[existingIdx].preservedAssets
    : [];
  const mergedAssets = preservedAssets.length > 0 ? preservedAssets : prevAssets;

  const nextSegment = {
    conversationId,
    title: String(title || '').trim() || (existingIdx >= 0 ? segments[existingIdx].title || '' : ''),
    triggerType: triggerType === 'cold' ? 'cold' : 'hot',
    contextTokens: Math.max(0, Math.round(Number(contextTokens) || 0)),
    recordedAt: nowIso,
    preservedAssets: mergedAssets,
    items: extractTimelineItems(entries),
  };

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
    preservedAssets: mergedAssets,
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
