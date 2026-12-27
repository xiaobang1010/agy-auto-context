import { classifyToolResultEntry } from './chain.mjs';
import { resolveHandoffPath, writeTextAtomic } from './paths.mjs';
import { extractUserText } from './transcript.mjs';

const MAX_HANDOFF_CHARS = 18000;
const MAX_FALLBACK_HANDOFF_CHARS = 8000;
const MAX_GOALS = 12;
const MAX_PROGRESS = 12;
const MAX_FILES = 25;
const DEFAULT_MAX_COMPACT_INPUT_CHARS = 320000;
const PATH_IN_TEXT_RE = /(?:[A-Za-z]:\\[^\s"'`<>|()[\]{}，。；：！？（）【】]+|\/(?:Users|home|workspace|var|etc|opt|tmp|srv)\/[^\s"'`<>|()[\]{}，。；：！？（）【】]+)/g;

function clip(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen).trim()}...` : s;
}

function clipMultiline(text, maxLen) {
  const s = String(text || '').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen).trimEnd()}...` : s;
}

function cleanCandidatePath(raw) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim().replace(/^["'`(<[]+|["'`.,;:!?)\]>]+$/g, '');
  cleaned = cleaned.replace(/^file:\/{2,3}/i, '');
  if (!cleaned || cleaned.length < 4 || cleaned.length > 260) return '';
  if (cleaned.includes('.system_generated') || cleaned.includes('.user_uploaded')) return '';
  if (/\[eval\d*\]/i.test(cleaned)) return '';
  if (/[\u4e00-\u9fff]/.test(cleaned) && /[)：；，]/.test(cleaned)) return '';
  return cleaned;
}

function collectFilesFromEntries(entries) {
  const seen = new Set();
  const addPath = (raw) => {
    const cleaned = cleanCandidatePath(raw);
    if (cleaned) seen.add(cleaned);
  };

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.tool_calls)) {
      for (const tc of entry.tool_calls) {
        const args = tc?.args;
        if (!args || typeof args !== 'object') continue;
        for (const key of ['Path', 'path', 'filePath', 'TargetFile', 'DirectoryPath', 'SearchPath']) {
          if (typeof args[key] === 'string') {
            addPath(args[key].replace(/^"|"$/g, '').replace(/\\\\/g, '\\'));
          }
        }
      }
    }
    if (typeof entry.content === 'string') {
      for (const m of entry.content.matchAll(PATH_IN_TEXT_RE)) {
        addPath(m[0]);
      }
    }
    const resp = extractAssistantText(entry);
    if (resp) {
      for (const m of resp.matchAll(PATH_IN_TEXT_RE)) {
        addPath(m[0]);
      }
    }
  }
  return [...seen].slice(-MAX_FILES);
}

export function extractAssistantText(entry) {
  for (const key of ['response', 'text', 'message', 'content']) {
    if (typeof entry?.[key] === 'string' && entry[key].trim()) {
      return entry[key].trim();
    }
  }
  return '';
}

function summarizeToolCallsForCompact(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return { tools: '', subagents: [] };
  const parts = [];
  const subagents = [];
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const name = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'tool';
    const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
    if (/subagent/i.test(name) || name === 'send_message') {
      const role = typeof args.Role === 'string' ? args.Role.trim() : '';
      const typeName = typeof args.TypeName === 'string' ? args.TypeName.trim() : '';
      const recipient = typeof args.Recipient === 'string' ? args.Recipient.trim() : '';
      const msg = typeof args.Prompt === 'string' ? args.Prompt : (typeof args.Message === 'string' ? args.Message : '');
      subagents.push(`${name}(${[typeName, role, recipient].filter(Boolean).join(' / ') || 'call'}${msg ? `: ${clip(msg, 180)}` : ''})`);
    }
    let hint = '';
    for (const key of ['Path', 'path', 'filePath', 'TargetFile', 'CommandLine', 'Role', 'Recipient', 'query', 'DirectoryPath', 'SearchPath']) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        hint = args[key].replace(/\s+/g, ' ').trim().slice(0, 120);
        break;
      }
    }
    parts.push(hint ? `${name}(${hint})` : name);
  }
  return { tools: parts.join(', '), subagents };
}

export function buildCompactTranscriptInput({
  entries = [],
  priorSummary = '',
  preservedAssets = [],
  currentUserInput = '',
  maxChars = DEFAULT_MAX_COMPACT_INPUT_CHARS,
} = {}) {
  const blocks = [];

  if (typeof priorSummary === 'string' && priorSummary.trim()) {
    blocks.push({
      priority: 3,
      text: `[PRIOR_COMPACTION_SUMMARY]\n${clipMultiline(priorSummary, 10000)}`,
    });
  }

  if (Array.isArray(preservedAssets) && preservedAssets.length > 0) {
    const assetLines = preservedAssets
      .filter((a) => a && typeof a.fullPath === 'string')
      .map((a) => `- ${a.relativePath || a.fullPath} -> ${a.fullPath}`);
    if (assetLines.length > 0) {
      blocks.push({
        priority: 3,
        text: `[PRESERVED_ARTIFACTS_AND_UPLOADS]\n${assetLines.join('\n')}`,
      });
    }
  }

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'CHECKPOINT' && typeof entry.content === 'string' && entry.content.trim()) {
      blocks.push({
        priority: 3,
        text: `[NATIVE_CHECKPOINT]\n${clipMultiline(entry.content, 8000)}`,
      });
      continue;
    }
    if (entry.type === 'USER_INPUT') {
      const txt = clipMultiline(extractUserText(entry.content), 2400);
      const mediaNote = Array.isArray(entry.media) && entry.media.length > 0
        ? `[ATTACHMENTS: ${entry.media.length} file(s)] `
        : '';
      if (txt || mediaNote) {
        blocks.push({ priority: 2, text: `[USER]\n${mediaNote}${txt}`.trim() });
      }
      continue;
    }
    if (entry.type === 'PLANNER_RESPONSE') {
      const { tools, subagents } = summarizeToolCallsForCompact(entry.tool_calls);
      const resp = clipMultiline(extractAssistantText(entry), 3000);
      for (const sa of subagents) {
        blocks.push({ priority: 2, text: `[SUBAGENT] ${sa}` });
      }
      if (tools) {
        blocks.push({ priority: 1, text: `[TOOLS] ${tools}` });
      }
      if (resp) {
        blocks.push({ priority: 2, text: `[ASSISTANT]\n${resp}` });
      }
      continue;
    }
    if (entry.type === 'GENERIC') {
      const outcome = classifyToolResultEntry(entry);
      if (outcome) {
        blocks.push({
          priority: outcome.kind === 'error' ? 2 : 1,
          text: `${outcome.kind === 'error' ? '[TOOL_ERROR]' : '[TOOL_RESULT]'}\n${outcome.text}`,
        });
      }
    }
  }

  const trimmedCurrent = clipMultiline(currentUserInput, 2400);
  if (trimmedCurrent) {
    const lastBlock = blocks[blocks.length - 1];
    const currentTag = `[USER]\n${trimmedCurrent}`;
    if (!lastBlock || lastBlock.text !== currentTag) {
      blocks.push({ priority: 3, text: `[PENDING_USER_REQUEST]\n${trimmedCurrent}` });
    }
  }

  const joined = blocks.map((b) => b.text).join('\n\n');
  if (joined.length <= maxChars) return joined;

  const headKeep = Math.min(8, blocks.length);
  const tailKeep = Math.min(24, Math.max(0, blocks.length - headKeep));
  const selected = new Array(blocks.length).fill(false);
  let total = 0;

  const tryPick = (idx) => {
    if (selected[idx]) return true;
    const len = blocks[idx].text.length + 2;
    if (total + len > maxChars) return false;
    selected[idx] = true;
    total += len;
    return true;
  };

  for (let i = 0; i < headKeep; i += 1) tryPick(i);
  for (let i = blocks.length - 1; i >= blocks.length - tailKeep; i -= 1) tryPick(i);
  for (let i = headKeep; i < blocks.length - tailKeep; i += 1) {
    if (blocks[i].priority >= 2) tryPick(i);
  }
  for (let i = headKeep; i < blocks.length - tailKeep; i += 1) {
    if (blocks[i].priority === 1) tryPick(i);
  }

  const out = [];
  let omitted = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    if (selected[i]) {
      if (omitted > 0) {
        out.push(`[... ${omitted} earlier low-priority tool entries omitted ...]`);
        omitted = 0;
      }
      out.push(blocks[i].text);
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    out.push(`[... ${omitted} entries omitted ...]`);
  }
  return out.join('\n\n').slice(0, maxChars);
}

export function collectUserRequests(entries = []) {
  const reqs = [];
  for (const entry of entries) {
    if (!entry || entry.type !== 'USER_INPUT') continue;
    const txt = clip(extractUserText(entry.content), 420);
    if (txt) reqs.push(txt);
  }
  return reqs;
}

export function collectSubagents(entries = []) {
  const list = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || entry.type !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue;
    for (const tc of entry.tool_calls) {
      const name = typeof tc?.name === 'string' ? tc.name.trim() : '';
      if (!/subagent/i.test(name)) continue;
      const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
      const typeName = typeof args.TypeName === 'string' ? args.TypeName.trim() : '';
      const role = typeof args.Role === 'string' ? args.Role.trim() : '';
      const prompt = typeof args.Prompt === 'string' ? clip(args.Prompt, 160) : '';
      const label = [typeName, role].filter(Boolean).join(' / ') || name;
      const line = prompt ? `${label}: ${prompt}` : label;
      if (!seen.has(line)) {
        seen.add(line);
        list.push(line);
      }
    }
  }
  return list;
}

export function formatCompactedHandoffMarkdown({
  conversationId,
  chainId = '',
  chainPath = '',
  rawTranscriptPath = '',
  rawTranscriptFullPath = '',
  preservedAssets = [],
  entries = [],
  oldTitle = '',
  triggerType = 'hot',
  contextTokens = 0,
  idleMinutes = 0,
  summaryModel = '',
  summaryBody = '',
  currentUserInput = '',
  nowIso = new Date().toISOString(),
}) {
  const lines = [
    '# Resuming from a compaction',
    '',
    '## Source',
    `- Previous Conversation ID: ${conversationId}`,
    `- Previous Title: ${oldTitle || '(untitled)'}`,
    `- Trigger: ${triggerType} (context=${Math.round(contextTokens / 1000)}K, idle=${Math.round(idleMinutes)}m)`,
    `- Compaction Mode: llm (${summaryModel || 'same'})`,
    `- Generated At: ${nowIso}`,
  ];
  if (chainId) lines.push(`- Chain ID: ${chainId}`);
  lines.push('');
  lines.push(String(summaryBody || '').trim());
  lines.push('');

  const userReqs = collectUserRequests(entries);
  if (userReqs.length > 0) {
    lines.push('# User Requests');
    userReqs.slice(-25).forEach((r, idx) => {
      lines.push(`${idx + 1}. ${r}`);
    });
    lines.push('');
  }

  if (Array.isArray(preservedAssets) && preservedAssets.length > 0) {
    lines.push('# Preserved Artifacts & Uploads');
    for (const a of preservedAssets.slice(0, 30)) {
      if (a?.fullPath) lines.push(`- ${a.fullPath}`);
    }
    lines.push('');
  }

  const subagents = collectSubagents(entries);
  if (subagents.length > 0) {
    lines.push('# Subagents');
    for (const sa of subagents.slice(0, 20)) {
      lines.push(`- ${sa}`);
    }
    lines.push('');
  }

  if (rawTranscriptPath || rawTranscriptFullPath || chainPath) {
    lines.push('# Conversation Logs');
    if (rawTranscriptPath) lines.push(`- Compact Transcript: ${rawTranscriptPath}`);
    if (rawTranscriptFullPath) lines.push(`- Full Verbatim Transcript: ${rawTranscriptFullPath}`);
    if (chainPath) lines.push(`- Unified Chain History: ${chainPath}`);
    lines.push('');
  }

  const trimmedCurrent = clipMultiline(currentUserInput, 1200);
  if (trimmedCurrent) {
    lines.push('## Current Request');
    lines.push(trimmedCurrent);
    lines.push('');
  }

  let doc = lines.join('\n');
  if (doc.length > MAX_HANDOFF_CHARS) {
    doc = `${doc.slice(0, MAX_HANDOFF_CHARS - 24).trimEnd()}\n\n[truncated]\n`;
  }
  return doc;
}

export function buildHandoffMarkdown({
  conversationId,
  chainId = '',
  chainPath = '',
  preservedAssets = [],
  priorSummary = '',
  oldTitle = '',
  triggerType = 'hot',
  contextTokens = 0,
  idleMinutes = 0,
  entries = [],
  currentUserInput = '',
  nowIso = new Date().toISOString(),
}) {
  const goals = [];
  const progress = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'USER_INPUT') {
      const txt = clip(extractUserText(entry.content), 320);
      if (txt) goals.push(txt);
    } else if (entry.type === 'PLANNER_RESPONSE') {
      const txt = clip(extractAssistantText(entry), 360);
      if (txt) progress.push(txt);
    }
  }

  const trimmedCurrent = clip(currentUserInput, 800);
  const recentGoals = goals.slice(-MAX_GOALS);
  if (recentGoals.length > 0 && trimmedCurrent && recentGoals[recentGoals.length - 1] === clip(currentUserInput, 320)) {
    recentGoals.pop();
  }
  const recentProgress = progress.slice(-MAX_PROGRESS);
  const keyFiles = collectFilesFromEntries(entries);

  const lines = [
    '# Conversation Handoff',
    '',
    '## Source',
    `- Previous Conversation ID: ${conversationId}`,
    `- Previous Title: ${oldTitle || '(untitled)'}`,
    `- Trigger: ${triggerType} (context=${Math.round(contextTokens / 1000)}K, idle=${Math.round(idleMinutes)}m)`,
    `- Compaction Mode: local`,
    `- Generated At: ${nowIso}`,
  ];
  if (chainId) lines.push(`- Chain ID: ${chainId}`);
  if (chainPath) lines.push(`- Unified Local History: ${chainPath}`);
  if (Array.isArray(preservedAssets) && preservedAssets.length > 0) {
    lines.push('- Preserved Artifacts & Uploads:');
    for (const a of preservedAssets.slice(0, 20)) {
      if (a?.fullPath) lines.push(`  - ${a.fullPath}`);
    }
  }
  lines.push('');

  if (typeof priorSummary === 'string' && priorSummary.trim()) {
    lines.push('## Prior Chain Summary');
    lines.push(clipMultiline(priorSummary, 1600));
    lines.push('');
  }

  if (recentGoals.length > 0) {
    lines.push('## Recent User Goals');
    for (const g of recentGoals) lines.push(`- ${g}`);
    lines.push('');
  }

  if (recentProgress.length > 0) {
    lines.push('## Recent Progress');
    for (const p of recentProgress) lines.push(`- ${p}`);
    lines.push('');
  }

  if (keyFiles.length > 0) {
    lines.push('## Key Files');
    for (const f of keyFiles) lines.push(`- ${f}`);
    lines.push('');
  }

  if (trimmedCurrent) {
    lines.push('## Current Request');
    lines.push(trimmedCurrent);
    lines.push('');
  }

  let doc = lines.join('\n');
  if (doc.length > MAX_FALLBACK_HANDOFF_CHARS) {
    doc = `${doc.slice(0, MAX_FALLBACK_HANDOFF_CHARS - 24).trimEnd()}\n\n[truncated]\n`;
  }
  return doc;
}

export function writeHandoffFile({ pluginDataDir, conversationId, markdown }) {
  const filePath = resolveHandoffPath(pluginDataDir, conversationId);
  if (!filePath) {
    throw new Error('Invalid conversationId for handoff path');
  }
  writeTextAtomic(filePath, markdown);
  return filePath;
}

export function buildMentionPrompt({
  oldConversationId,
  oldTitle = '',
  rawTranscriptPath = '',
  rawTranscriptFullPath = '',
  preservedAssets = [],
  attachedFiles = [],
  currentUserInput = '',
}) {
  const displayTitle = oldTitle || '(untitled)';
  const userPart = String(currentUserInput || '').trim();
  const headerLines = [
    `@[conversation:"${displayTitle}"]`,
    `Conversation ID: ${oldConversationId}, Title: ${displayTitle}`,
  ];
  if (rawTranscriptPath) {
    headerLines.push(`Transcript (compact): ${rawTranscriptPath}`);
  }
  if (rawTranscriptFullPath) {
    headerLines.push(`Transcript (full): ${rawTranscriptFullPath}`);
  }
  if (Array.isArray(preservedAssets) && preservedAssets.length > 0) {
    const assetPaths = preservedAssets
      .map((a) => (typeof a === 'string' ? a : a?.fullPath))
      .filter(Boolean)
      .slice(0, 20);
    if (assetPaths.length > 0) {
      headerLines.push('Preserved artifacts & uploads:');
      for (const p of assetPaths) headerLines.push(`- ${p}`);
    }
  }
  if (Array.isArray(attachedFiles) && attachedFiles.length > 0) {
    headerLines.push('The user attached file(s) with this message — inspect them via read_file before responding:');
    for (const f of attachedFiles) {
      headerLines.push(`- ${f}`);
    }
  }
  const header = headerLines.join('\n');
  return userPart ? `${header}\n\n---\n\n${userPart}` : header;
}

export function buildContinuationPrompt({
  handoffPath,
  chainPath = '',
  rawTranscriptPath = '',
  attachedFiles = [],
  oldConversationId,
  oldTitle = '',
  currentUserInput = '',
}) {
  const titlePart = oldTitle ? ` ("${oldTitle}")` : '';
  const userPart = String(currentUserInput || '').trim();
  const headerLines = [
    `This conversation continues previous conversation ${oldConversationId}${titlePart}.`,
    `Read the compaction summary first: ${handoffPath}`,
  ];
  if (Array.isArray(attachedFiles) && attachedFiles.length > 0) {
    headerLines.push(`The user attached file(s) with this message — inspect them via read_file before responding:`);
    for (const f of attachedFiles) {
      headerLines.push(`- ${f}`);
    }
  }
  if (rawTranscriptPath || chainPath) {
    const refs = [rawTranscriptPath, chainPath].filter(Boolean).join(' ; ');
    headerLines.push(`Only inspect the preserved conversation logs if specific verbatim details are missing from the summary: ${refs}`);
  } else {
    headerLines.push(`Only inspect the previous conversation transcript if specific details are missing from the summary.`);
  }
  const header = headerLines.join('\n');
  return userPart ? `${header}\n\n---\n\n${userPart}` : header;
}
