import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildCacheScopeKey, resolveAccount, resolveAccountAnchor, resolveScopeModel } from './account.mjs';
import { enrichSegmentMetadata, readChainSegments, stripContinuationTitle } from './chain.mjs';
import { loadConfig } from './config.mjs';
import { isNativeCompactSupported } from './desktop_compact.mjs';
import {
  detectLocale,
  formatFallbackNoticeMarkdown,
  formatHistoryNavMarkdown,
  formatInPlaceCompletedNoticeMarkdown,
  formatNoticeMarkdown,
} from './i18n.mjs';
import { clearPendingCompactNotice, loadState, markHistoryNavInjected, recordReminderState } from './ledger.mjs';
import {
  ensureDir,
  isValidConversationId,
  readJsonSafe,
  resolvePluginDataDir,
  resolveSafeTranscriptPath,
} from './paths.mjs';
import { evaluateHandoff, shouldEmitFallbackReminder } from './policy.mjs';
import { bridgeInfoPath } from './sidecar.mjs';
import { analyzeEntries, parseTranscriptEntries, resolveEffectiveModel } from './transcript.mjs';

const BRIDGE_HANDOFF_TIMEOUT_MS = 85000;
const BRIDGE_CLEANUP_TIMEOUT_MS = 2500;
const MENTION_CONV_ID_RE = /^Conversation ID:\s*([a-zA-Z0-9._:/-]+)(?:,|\s|$)/m;
const CHAIN_FILE_ID_RE = /chains[\\/]([a-zA-Z0-9._-]+)\.md/i;

function resolveContinuationChainId({ conversationId, lastUserInput, state }) {
  const fromTarget = state?.handoffTargets?.[conversationId]?.chainId || '';
  if (fromTarget && isValidConversationId(fromTarget)) return fromTarget;
  const fromChain = state?.chains?.[conversationId]?.chainId || '';
  if (fromChain && isValidConversationId(fromChain)) return fromChain;
  const fromParent = state?.handoffTargets?.[conversationId]?.fromConversationId || '';
  if (fromParent && isValidConversationId(fromParent)) {
    return state?.chains?.[fromParent]?.chainId || fromParent;
  }
  if (typeof lastUserInput === 'string' && lastUserInput) {
    const mMention = MENTION_CONV_ID_RE.exec(lastUserInput);
    if (mMention && isValidConversationId(mMention[1])) {
      const refId = mMention[1];
      return state?.chains?.[refId]?.chainId || refId;
    }
    const mChain = CHAIN_FILE_ID_RE.exec(lastUserInput);
    if (mChain && isValidConversationId(mChain[1])) {
      return mChain[1];
    }
  }
  return '';
}

function maybeBuildHistoryNavOutput({ pluginDataDir, conversationId, invocationNum, lastUserInput, metrics, state, config, env, nowMs }) {
  if (invocationNum !== 0 || (metrics?.plannerStepCount || 0) !== 0) return null;
  if (state?.historyNavInjected?.[conversationId]) return null;
  const chainId = resolveContinuationChainId({ conversationId, lastUserInput, state });
  if (!chainId) return null;
  const priorSegments = readChainSegments(pluginDataDir, chainId)
    .filter((s) => s?.conversationId && s.conversationId !== conversationId);
  if (priorSegments.length === 0) return null;

  const locale = detectLocale({
    configLanguage: config.language,
    detectedLocale: state.detectedLocale,
    env,
    textSample: lastUserInput,
  });
  const pendingOldId = state?.pendingCleanup?.[conversationId]?.oldConversationId || '';
  const pendingAction = state?.pendingCleanup?.[conversationId]?.action || '';
  const fallbackBaseTitle = priorSegments.map((s) => stripContinuationTitle(s?.title || '')).find(Boolean) || '';
  const segments = priorSegments.map((s, idx) => {
    const meta = enrichSegmentMetadata(s, idx + 1, fallbackBaseTitle);
    return {
      index: idx + 1,
      conversationId: s.conversationId,
      title: s.title || '',
      topic: meta.topic,
      chapterTitle: meta.chapterTitle,
      deleted: state?.cleanedUp?.[s.conversationId]?.action === 'delete'
        || (pendingOldId === s.conversationId && pendingAction === 'delete')
        || (!state?.cleanedUp?.[s.conversationId] && !pendingOldId && config.oldSessionAction === 'delete'),
    };
  });
  const markdown = formatHistoryNavMarkdown({
    locale,
    segments,
    totalSegments: priorSegments.length + 1,
    oldSessionAction: pendingAction || config.oldSessionAction,
  });
  if (!markdown) return null;
  markHistoryNavInjected(pluginDataDir, conversationId, nowMs);
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

function logHookError(pluginDataDir, message) {
  try {
    ensureDir(pluginDataDir);
    appendFileSync(join(pluginDataDir, 'hook.log'), `${new Date().toISOString()} ${message}\n`, 'utf-8');
  } catch {}
}

function buildFallbackOutput({ pluginDataDir, conversationId, lastAssistantTimestampMs, state, config, locale, triggerType, contextTokens, idleMinutes, nowMs }) {
  if (!shouldEmitFallbackReminder({
    conversationId,
    lastAssistantTimestampMs,
    state,
    coldIdleMinutes: config.coldIdleMinutes,
    nowMs,
  })) {
    return {};
  }
  recordReminderState(pluginDataDir, { conversationId, nowMs });
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: formatFallbackNoticeMarkdown({
              locale,
              triggerType,
              contextTokens,
              idleMinutes,
            }),
          },
        },
      },
    ],
  };
}

async function notifyDeferredCleanup({ bridge, conversationId, fetchImpl }) {
  if (!bridge || !bridge.port || !bridge.token || !conversationId) return;
  try {
    await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/cleanup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': bridge.token,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(BRIDGE_CLEANUP_TIMEOUT_MS),
    });
  } catch {}
}

export async function runPreInvocationHook({
  stdinPayload,
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  nativeCompactSupported = isNativeCompactSupported(),
} = {}) {
  const pluginDataDir = resolvePluginDataDir(env);
  try {
    if (!stdinPayload || typeof stdinPayload !== 'object') return {};

    const conversationId = typeof stdinPayload.conversationId === 'string' ? stdinPayload.conversationId.trim() : '';
    if (!conversationId) return {};

    const config = loadConfig(pluginDataDir);
    if (!config.enabled) return {};

    const state = loadState(pluginDataDir);
    if (state.internalHelpers?.[conversationId]) return {};

    const transcriptPath = resolveSafeTranscriptPath({
      conversationId,
      explicitPath: typeof stdinPayload.transcriptPath === 'string' ? stdinPayload.transcriptPath : '',
      env,
    });
    const entries = transcriptPath ? parseTranscriptEntries(transcriptPath) : [];
    const metrics = analyzeEntries(entries, { nowMs });

    const invocationNum = Number(stdinPayload.invocationNum) || 0;
    const bridge = readJsonSafe(bridgeInfoPath(pluginDataDir), null);

    if (invocationNum === 0 && metrics.plannerStepCount >= 1 && state.pendingCleanup?.[conversationId]) {
      await notifyDeferredCleanup({ bridge, conversationId, fetchImpl });
    }

    const lastUserInput = typeof stdinPayload.lastUserInput === 'string' ? stdinPayload.lastUserInput : '';
    const isCompactSlash = lastUserInput.trim().startsWith('/compact');
    let pendingNoticeStep = null;
    if (invocationNum === 0 && !isCompactSlash && state.pendingCompactNotice?.[conversationId]) {
      const pendingNotice = state.pendingCompactNotice[conversationId];
      clearPendingCompactNotice(pluginDataDir, conversationId);
      const noticeLocale = detectLocale({
        configLanguage: config.language,
        detectedLocale: state.detectedLocale,
        env,
        textSample: lastUserInput,
      });
      pendingNoticeStep = {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: formatInPlaceCompletedNoticeMarkdown({
              locale: noticeLocale,
              triggerType: pendingNotice.triggerType || 'hot',
              contextTokens: pendingNotice.contextTokens || 0,
              idleMinutes: pendingNotice.idleMinutes || 0,
            }),
          },
        },
      };
    }

    const withPendingNotice = (output = {}) => {
      if (!pendingNoticeStep) return output;
      const existing = Array.isArray(output?.injectSteps) ? output.injectSteps : [];
      return {
        ...output,
        injectSteps: [pendingNoticeStep, ...existing],
      };
    };

    const historyNav = maybeBuildHistoryNavOutput({
      pluginDataDir,
      conversationId,
      invocationNum,
      lastUserInput,
      metrics,
      state,
      config,
      env,
      nowMs,
    });
    if (historyNav) return withPendingNotice(historyNav);

    const hasAttachment = Boolean(metrics.latestUserInput?.hasAttachment);
    const attachmentPaths = Array.isArray(metrics.latestUserInput?.mediaPaths) ? metrics.latestUserInput.mediaPaths : [];

    const account = await resolveAccount({ pluginDataDir, env, fetchImpl, nowMs });
    const scopeModel = resolveScopeModel({
      stdinModelName: stdinPayload.modelName || '',
      lastTranscriptModel: metrics.lastModel || '',
    });
    const scopeKey = account.known ? buildCacheScopeKey(account.key, scopeModel) : '';
    const { anchorMs, cacheCold } = resolveAccountAnchor({
      state,
      conversationId,
      accountKey: scopeKey,
      transcriptAnchorMs: metrics.lastAssistantTimestampMs,
    });

    const decision = evaluateHandoff({
      conversationId,
      rootConversationId: typeof stdinPayload.rootConversationId === 'string' ? stdinPayload.rootConversationId.trim() : '',
      invocationNum,
      lastUserInput,
      hasAttachment,
      attachmentPaths,
      config,
      metrics,
      state,
      accountAnchorMs: anchorMs,
      accountCacheCold: cacheCold,
      nowMs,
    });

    if (!decision.shouldHandoff) return withPendingNotice({});

    if (config.nativeCompact && decision.triggerType === 'hot' && nativeCompactSupported) {
      return withPendingNotice({});
    }

    const locale = detectLocale({
      configLanguage: config.language,
      detectedLocale: state.detectedLocale,
      env,
      textSample: lastUserInput,
    });

    if (!bridge || !bridge.port || !bridge.token) {
      logHookError(pluginDataDir, `bridge unavailable for ${conversationId}`);
      return withPendingNotice(buildFallbackOutput({
        pluginDataDir,
        conversationId,
        lastAssistantTimestampMs: metrics.lastAssistantTimestampMs,
        state,
        config,
        locale,
        triggerType: decision.triggerType,
        contextTokens: decision.contextTokens,
        idleMinutes: decision.idleMinutes,
        nowMs,
      }));
    }

    const effectiveModel = resolveEffectiveModel({
      stdinModelName: stdinPayload.modelName || '',
      lastTranscriptModel: metrics.lastModel || '',
    });

    let response;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/handoff`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bridge-Token': bridge.token,
        },
        body: JSON.stringify({
          oldConversationId: conversationId,
          transcriptPath: transcriptPath || '',
          triggerType: decision.triggerType,
          contextTokens: decision.contextTokens,
          idleMinutes: decision.idleMinutes,
          model: effectiveModel,
          currentUserInput: lastUserInput,
          locale,
        }),
        signal: AbortSignal.timeout(BRIDGE_HANDOFF_TIMEOUT_MS),
      });
      response = await res.json().catch(() => null);
      if (!res.ok || !response?.ok || !response?.newConversationId) {
        throw new Error(response?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      logHookError(pluginDataDir, `handoff request failed for ${conversationId}: ${err?.message || err}`);
      return withPendingNotice(buildFallbackOutput({
        pluginDataDir,
        conversationId,
        lastAssistantTimestampMs: metrics.lastAssistantTimestampMs,
        state,
        config,
        locale,
        triggerType: decision.triggerType,
        contextTokens: decision.contextTokens,
        idleMinutes: decision.idleMinutes,
        nowMs,
      }));
    }

    const finalLocale = response.locale || locale;
    const notice = formatNoticeMarkdown({
      locale: finalLocale,
      triggerType: decision.triggerType,
      contextTokens: decision.contextTokens,
      idleMinutes: decision.idleMinutes,
      newTitle: response.newTitle,
      newConversationId: response.newConversationId,
    });

    return withPendingNotice({
      terminationBehavior: 'terminate',
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: notice,
            },
          },
        },
      ],
    });
  } catch (err) {
    logHookError(pluginDataDir, `unhandled hook error: ${err?.message || err}`);
    return {};
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  readStdin()
    .then((payload) => runPreInvocationHook({ stdinPayload: payload }))
    .then((out) => {
      process.stdout.write(`${JSON.stringify(out || {})}\n`);
    })
    .catch((err) => {
      logHookError(resolvePluginDataDir(process.env), `stdin error: ${err?.message || err}`);
      process.stdout.write('{}\n');
    });
}
