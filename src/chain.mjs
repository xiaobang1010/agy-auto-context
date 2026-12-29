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
const CHAPTER_SUFFIX_RE = /\s*·\s*#\d+(?:\s*·.*)?$/;
const CONT_SUFFIX_RE = /(?:\s*(?:（[续續続]）|\((?:cont\.|Forts\.|suite|계속|продолж\.|vervolg|cd\.|devam|tiếp|ต่อ|lanj\.|прод\.|pokr\.|jatk\.)\)))+$/i;
const HANDOFF_PROMPT_PREFIX_RE = /^(?:@\[conversation:|This conversation continues|# Resuming from a compaction|Context handoff:)/i;
const TRIVIAL_REQUEST_RE = /^(?:可以|好的|好|好的谢谢|嗯+|行|没问题|ok|okay|yes|yep|y|no|a|b|c|方案\s*[a-z0-9]|继续|继续吧|开始|确认|同意|已合入|合入了|我已经合入了|推送|提交|切分支[\s，,。]*推送|切分支[\s，,。]*提交|嗯+可以[\s，,。]*先?切分支提交|就这样做|嗯+可以[\s，,。]*就这样做)[。！!？?~～\s]*$/i;
const LEADING_FILLER_RE = /^(?:[？?！!，,。、；;：:\-\s]+|(?:嗯+|好的|好|可以|行|没问题|ok|okay|我已经合入了?|我合入了?|已合入|合入了?|收到)+[，,。！!、；;：:\s]+)+/i;
const SLASH_CMD_RE = /^\/[a-z0-9_-]+(?:\s+.*)?$/i;

export function stripContinuationTitle(rawTitle) {
  let s = typeof rawTitle === 'string' ? rawTitle.replace(/\s+/g, ' ').trim() : '';
  if (!s) return '';
  s = s.replace(CHAPTER_SUFFIX_RE, '').trim();
  while (CONT_SUFFIX_RE.test(s)) {
    s = s.replace(CONT_SUFFIX_RE, '').trim();
  }
  return s;
}

export function extractCleanUserRequestText(rawText) {
  let text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return '';
  if (HANDOFF_PROMPT_PREFIX_RE.test(text)) {
    const parts = text.split(/\r?\n-{3,}\r?\n/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      text = parts[parts.length - 1];
    } else {
      const cleanedLines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l
          && !/^@\[conversation:/i.test(l)
          && !/^Conversation ID:/i.test(l)
          && !/^Transcript\s*\(/i.test(l)
          && !/^Preserved artifacts/i.test(l)
          && !/^-\s+[A-Za-z]:\\/i.test(l)
          && !/^-\s+\//i.test(l));
      text = cleanedLines.join(' ').trim();
    }
  }
  text = text
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function truncateWeighted(text, maxWeight = 18) {
  const s = String(text || '').trim();
  if (!s) return '';
  let weight = 0;
  let cutIdx = s.length;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    const w = code > 127 ? 1 : 0.55;
    if (weight + w > maxWeight) {
      cutIdx = i;
      break;
    }
    weight += w;
  }
  if (cutIdx >= s.length) return s;
  let head = s.slice(0, cutIdx);
  if (/[A-Za-z0-9]/.test(s.charAt(cutIdx)) && /\s/.test(head)) {
    const lastSpace = head.lastIndexOf(' ');
    if (lastSpace >= Math.floor(cutIdx * 0.6)) {
      head = head.slice(0, lastSpace);
    }
  }
  head = head.replace(/[，,。、：:；;（(\-\s]+$/g, '').trim();
  return head ? `${head}…` : `${s.slice(0, cutIdx).trim()}…`;
}

export function extractSegmentTopic(itemsOrEntries = [], { maxWeight = 18 } = {}) {
  if (!Array.isArray(itemsOrEntries) || itemsOrEntries.length === 0) return '';
  const candidates = [];
  for (const item of itemsOrEntries) {
    if (!item || typeof item !== 'object') continue;
    let raw = '';
    if (item.type === 'USER_INPUT') {
      raw = extractUserText(item.content);
    } else if (item.role === 'user') {
      raw = typeof item.text === 'string' ? item.text : '';
    } else {
      continue;
    }
    const cleaned = extractCleanUserRequestText(raw);
    if (!cleaned || SLASH_CMD_RE.test(cleaned)) continue;
    candidates.push(cleaned);
  }
  if (candidates.length === 0) return '';

  for (const text of candidates) {
    if (TRIVIAL_REQUEST_RE.test(text)) continue;
    const stripped = text.replace(LEADING_FILLER_RE, '').trim() || text;
    if (TRIVIAL_REQUEST_RE.test(stripped)) continue;
    const nonSpaceLen = stripped.replace(/\s+/g, '').length;
    if (nonSpaceLen >= 4) {
      return truncateWeighted(stripped, maxWeight);
    }
  }

  let best = candidates[0];
  for (const text of candidates) {
    if (text.length > best.length) best = text;
  }
  const stripped = best.replace(LEADING_FILLER_RE, '').trim() || best;
  return truncateWeighted(stripped, maxWeight);
}

export function formatDateKey(isoOrMs) {
  if (isoOrMs === undefined || isoOrMs === null || isoOrMs === '') return '';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(String(isoOrMs));
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatShortDate(dateKey) {
  if (typeof dateKey !== 'string') return '';
  const match = dateKey.match(/^\d{4}-(\d{2})-(\d{2})$/);
  return match ? `${match[1]}/${match[2]}` : '';
}

export function formatChapterTitle({ baseTitle = '', segmentIndex = 1, dateKey = '', topic = '' } = {}) {
  const cleanBase = stripContinuationTitle(baseTitle);
  const num = `#${String(Math.max(1, Number(segmentIndex) || 1)).padStart(2, '0')}`;
  const mmdd = formatShortDate(dateKey);
  const cleanTopic = typeof topic === 'string' ? topic.replace(/\s+/g, ' ').trim() : '';
  return [cleanBase, num, mmdd, cleanTopic].filter(Boolean).join(' · ');
}

export function enrichSegmentMetadata(seg, index = 1, fallbackBaseTitle = '') {
  const segmentIndex = Number(seg?.segmentIndex) > 0
    ? Math.floor(Number(seg.segmentIndex))
    : Math.max(1, Math.floor(Number(index) || 1));
  const items = Array.isArray(seg?.items) ? seg.items : [];
  const turnCount = Number.isFinite(Number(seg?.turnCount)) && Number(seg.turnCount) > 0
    ? Math.floor(Number(seg.turnCount))
    : items.filter((it) => it?.role === 'user').length;
  let startedAt = typeof seg?.startedAt === 'string' ? seg.startedAt : '';
  let endedAt = typeof seg?.endedAt === 'string' ? seg.endedAt : '';
  if (!startedAt) {
    const firstWithTs = items.find((it) => typeof it?.timestamp === 'string' && it.timestamp);
    startedAt = firstWithTs?.timestamp || seg?.recordedAt || '';
  }
  if (!endedAt) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (typeof items[i]?.timestamp === 'string' && items[i].timestamp) {
        endedAt = items[i].timestamp;
        break;
      }
    }
    if (!endedAt) endedAt = seg?.recordedAt || startedAt;
  }
  const dateKey = (typeof seg?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(seg.dateKey))
    ? seg.dateKey
    : formatDateKey(endedAt || startedAt || seg?.recordedAt);
  const topic = (typeof seg?.topic === 'string' && seg.topic.trim())
    ? seg.topic.trim()
    : extractSegmentTopic(items);
  const baseTitle = stripContinuationTitle(seg?.title || fallbackBaseTitle || '');
  const chapterTitle = (typeof seg?.chapterTitle === 'string' && seg.chapterTitle.trim())
    ? seg.chapterTitle.trim()
    : formatChapterTitle({ baseTitle, segmentIndex, dateKey, topic });
  return {
    segmentIndex,
    baseTitle,
    topic,
    chapterTitle,
    dateKey,
    shortDate: formatShortDate(dateKey),
    turnCount,
    startedAt,
    endedAt,
  };
}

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
    if (seg.chapterTitle && seg.chapterTitle !== seg.title) {
      lines.push(`- Chapter: ${seg.chapterTitle}`);
    }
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
  const existing = existingIdx >= 0 ? segments[existingIdx] : null;
  const prevAssets = existing && Array.isArray(existing.preservedAssets)
    ? existing.preservedAssets
    : [];
  const mergedAssets = preservedAssets.length > 0 ? preservedAssets : prevAssets;
  const items = extractTimelineItems(entries);
  const segmentIndex = existingIdx >= 0 ? existingIdx + 1 : segments.length + 1;
  const rawTitle = String(title || '').trim() || (existing ? existing.title || '' : '');
  const fallbackBase = segments.map((s) => stripContinuationTitle(s?.title || '')).find(Boolean) || '';
  const meta = enrichSegmentMetadata(
    {
      segmentIndex,
      title: rawTitle,
      recordedAt: nowIso,
      items,
    },
    segmentIndex,
    fallbackBase,
  );

  const nextSegment = {
    conversationId,
    segmentIndex,
    title: rawTitle,
    topic: meta.topic,
    chapterTitle: meta.chapterTitle,
    dateKey: meta.dateKey,
    turnCount: meta.turnCount,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    triggerType: triggerType === 'cold' ? 'cold' : 'hot',
    contextTokens: Math.max(0, Math.round(Number(contextTokens) || 0)),
    recordedAt: nowIso,
    preservedAssets: mergedAssets,
    items,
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
    segmentIndex,
    topic: meta.topic,
    chapterTitle: meta.chapterTitle,
    dateKey: meta.dateKey,
    turnCount: meta.turnCount,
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
