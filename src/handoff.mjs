import { resolveHandoffPath, writeTextAtomic } from './paths.mjs';
import { extractUserText } from './transcript.mjs';

const MAX_HANDOFF_CHARS = 6000;
const MAX_GOALS = 6;
const MAX_PROGRESS = 6;
const MAX_FILES = 15;
const PATH_IN_TEXT_RE = /(?:[A-Za-z]:\\[^\s"'`<>|]+|\/(?:Users|home|workspace|var|etc|opt|tmp|srv)\/[^\s"'`<>|]+)/g;

function clip(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen).trim()}...` : s;
}

function collectFilesFromEntries(entries) {
  const seen = new Set();
  const addPath = (raw) => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/^["'`]+|["'`.,;:)]+$/g, '');
    if (!cleaned || cleaned.length < 3 || cleaned.length > 260) return;
    if (cleaned.includes('.system_generated') || cleaned.includes('.user_uploaded')) return;
    seen.add(cleaned);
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
  }
  return [...seen].slice(-MAX_FILES);
}

function extractAssistantText(entry) {
  for (const key of ['response', 'text', 'message', 'content']) {
    if (typeof entry?.[key] === 'string' && entry[key].trim()) {
      return entry[key].trim();
    }
  }
  return '';
}

export function buildHandoffMarkdown({
  conversationId,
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
    `- Generated At: ${nowIso}`,
    '',
  ];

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
  if (doc.length > MAX_HANDOFF_CHARS) {
    doc = `${doc.slice(0, MAX_HANDOFF_CHARS - 24).trimEnd()}\n\n[truncated]\n`;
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

export function buildContinuationPrompt({ handoffPath, oldConversationId, oldTitle = '', currentUserInput = '' }) {
  const titlePart = oldTitle ? ` ("${oldTitle}")` : '';
  const userPart = String(currentUserInput || '').trim();
  const header = [
    `This conversation continues previous conversation ${oldConversationId}${titlePart}.`,
    `Read the compact local handoff summary first: ${handoffPath}`,
    `Only inspect the previous conversation transcript if specific details are missing from the summary.`,
  ].join('\n');
  return userPart ? `${header}\n\n---\n\n${userPart}` : header;
}
