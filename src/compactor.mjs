import { buildCompactTranscriptInput, extractAssistantText } from './handoff.mjs';
import { resolveSafeTranscriptPath } from './paths.mjs';
import { parseTranscriptEntries } from './transcript.mjs';

const DEFAULT_TIMEOUT_MS = 65000;
const DEFAULT_POLL_MS = 500;
const MIN_SUMMARY_CHARS = 80;

const LOCALE_LANGUAGE_NAMES = Object.freeze({
  'zh-CN': 'Simplified Chinese',
  'zh-TW': 'Traditional Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
  'es-419': 'Spanish',
  'pt-BR': 'Portuguese',
  ru: 'Russian',
  it: 'Italian',
  nl: 'Dutch',
  pl: 'Polish',
  tr: 'Turkish',
  vi: 'Vietnamese',
  th: 'Thai',
  id: 'Indonesian',
});

export function resolveCompactionModel({ configuredModel = 'same', conversationModel = '' } = {}) {
  const norm = typeof configuredModel === 'string' ? configuredModel.trim().toLowerCase() : 'same';
  if (norm === 'local') return '';
  if (norm === 'same') {
    const conv = typeof conversationModel === 'string' ? conversationModel.trim() : '';
    return conv && conv.toLowerCase() !== 'auto' ? conv : 'flash';
  }
  if (norm === 'pro' || norm === 'flash' || norm === 'flash_lite') return norm;
  const conv = typeof conversationModel === 'string' ? conversationModel.trim() : '';
  return conv && conv.toLowerCase() !== 'auto' ? conv : 'flash';
}

export function buildCompactionPrompt({
  compactInput,
  oldTitle = '',
  locale = 'en',
} = {}) {
  const langName = LOCALE_LANGUAGE_NAMES[locale] || 'the primary language used by the user';
  const titleHint = oldTitle ? `Conversation title: ${oldTitle}\n` : '';
  return [
    'You are producing a full-fidelity compaction checkpoint so a fresh conversation can resume seamlessly with zero loss of important context.',
    'STRICT INSTRUCTIONS:',
    '- Do NOT call any tools, do NOT read files, do NOT run shell commands, and do NOT ask questions.',
    '- Output ONLY the Markdown compaction checkpoint directly in your response.',
    `- Write in ${langName} (matching the user's primary language).`,
    '- Preserve EVERY enduring requirement, user preference, architectural or product decision (with rationale), exact file path, command, branch/PR/commit, test result, tool error, subagent work, preserved artifact/upload path, rejected option, bug resolved, and pending next step from the ENTIRE conversation — including earlier turns that still matter.',
    '- When referencing artifacts or uploaded files from the previous session, ALWAYS cite their preserved paths under [PRESERVED_ARTIFACTS_AND_UPLOADS] (because the previous shell conversation directory will be cleaned up).',
    '- Never invent file paths, commands, or facts not present in the transcript.',
    '- Keep the checkpoint well-structured and concise (~1500 to 3500 tokens).',
    '- Use these sections:',
    '  ## 1. Core Goal & User Requirements',
    '  ## 2. Completed Work & Key Decisions',
    '  ## 3. Technical Context, Key Files & Preserved Artifacts',
    '  ## 4. Errors, Tool Outcomes, Fixes & Rejected Approaches',
    '  ## 5. Subagents, Current State & Next Steps',
    '  ## 6. Recent Exchanges',
    '',
    titleHint,
    '=== FULL CONVERSATION RECORD ===',
    compactInput,
    '=== END CONVERSATION RECORD ===',
  ].join('\n');
}

function readHelperReplyFromDisk(helperId, env) {
  const txPath = resolveSafeTranscriptPath({ conversationId: helperId, env });
  if (!txPath) return null;
  const entries = parseTranscriptEntries(txPath);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (e?.type !== 'PLANNER_RESPONSE') continue;
    const text = extractAssistantText(e);
    if (text) {
      return {
        text,
        usage: {
          inputTokens: Number(e.input_tokens) || 0,
          cacheReadTokens: Number(e.cache_read_tokens) || 0,
          outputTokens: Number(e.output_tokens) || 0,
          model: typeof e.model === 'string' ? e.model : '',
        },
      };
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function compactConversationWithModel({
  lsClient,
  env = process.env,
  entries = [],
  priorSummary = '',
  preservedAssets = [],
  oldTitle = '',
  currentUserInput = '',
  locale = 'en',
  configuredModel = 'same',
  conversationModel = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_MS,
  onHelperCreated = null,
  onHelperDeleted = null,
  readHelperReplyFn = null,
} = {}) {
  const targetModel = resolveCompactionModel({ configuredModel, conversationModel });
  if (!targetModel) {
    return { ok: false, reason: 'local_mode' };
  }
  if (!lsClient || typeof lsClient.createConversation !== 'function' || typeof lsClient.getConversation !== 'function') {
    return { ok: false, reason: 'missing_client' };
  }

  const compactInput = buildCompactTranscriptInput({
    entries,
    priorSummary,
    preservedAssets,
    currentUserInput,
  });
  if (!compactInput.trim()) {
    return { ok: false, reason: 'empty_transcript' };
  }

  const prompt = buildCompactionPrompt({
    compactInput,
    oldTitle,
    locale,
  });

  let helperId = '';
  try {
    const created = await lsClient.createConversation({
      model: targetModel,
      tags: ['dynamic-context-summarizer'],
      prompt,
    });
    helperId = typeof created?.id === 'string' ? created.id : '';
    if (!helperId) {
      return { ok: false, reason: 'no_helper_id' };
    }
    if (typeof onHelperCreated === 'function') {
      try {
        onHelperCreated(helperId);
      } catch {}
    }

    const reader = typeof readHelperReplyFn === 'function'
      ? readHelperReplyFn
      : (id) => readHelperReplyFromDisk(id, env);

    const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    let latestReply = null;

    while (Date.now() < deadline) {
      await sleep(Math.max(10, Number(pollIntervalMs) || DEFAULT_POLL_MS));
      const conv = await lsClient.getConversation(helperId);
      const reply = reader(helperId, conv);
      if (reply && typeof reply.text === 'string' && reply.text.trim()) {
        latestReply = reply;
      }
      const runState = conv?.state?.runState || '';
      if (runState === 'RUN_STATE_IDLE' && latestReply) {
        break;
      }
      if (runState === 'RUN_STATE_CANCELLING') {
        break;
      }
    }

    if (!latestReply || latestReply.text.trim().length < MIN_SUMMARY_CHARS) {
      return { ok: false, reason: 'summary_timeout_or_too_short' };
    }

    return {
      ok: true,
      summary: latestReply.text.trim(),
      model: targetModel,
      usage: latestReply.usage || null,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || 'compaction_failed',
    };
  } finally {
    if (helperId) {
      try {
        if (typeof lsClient.deleteConversation === 'function') {
          await lsClient.deleteConversation(helperId);
        }
      } catch {}
      if (typeof onHelperDeleted === 'function') {
        try {
          onHelperDeleted(helperId);
        } catch {}
      }
    }
  }
}
