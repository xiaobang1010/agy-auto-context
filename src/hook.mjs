import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import {
  detectLocale,
  formatFallbackNoticeMarkdown,
  formatInPlaceNoticeMarkdown,
  formatNoticeMarkdown,
} from './i18n.mjs';
import { loadState, recordReminderState } from './ledger.mjs';
import { ensureDir, readJsonSafe, resolvePluginDataDir, resolveSafeTranscriptPath } from './paths.mjs';
import { evaluateHandoff, shouldEmitFallbackReminder } from './policy.mjs';
import { bridgeInfoPath } from './sidecar.mjs';
import { analyzeEntries, parseTranscriptEntries, resolveEffectiveModel } from './transcript.mjs';

const BRIDGE_HANDOFF_TIMEOUT_MS = 85000;
const BRIDGE_INPLACE_TIMEOUT_MS = 6500;
const BRIDGE_CLEANUP_TIMEOUT_MS = 2500;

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
    const hasAttachment = Boolean(metrics.latestUserInput?.hasAttachment);
    const attachmentPaths = Array.isArray(metrics.latestUserInput?.mediaPaths) ? metrics.latestUserInput.mediaPaths : [];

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
      nowMs,
    });

    if (!decision.shouldHandoff) return {};

    const locale = detectLocale({
      configLanguage: config.language,
      detectedLocale: state.detectedLocale,
      env,
      textSample: lastUserInput,
    });

    if (!bridge || !bridge.port || !bridge.token) {
      logHookError(pluginDataDir, `bridge unavailable for ${conversationId}`);
      return buildFallbackOutput({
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
      });
    }

    if (config.nativeCompact && decision.triggerType === 'hot') {
      try {
        const inPlaceRes = await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/in-place-compact`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Bridge-Token': bridge.token,
          },
          body: JSON.stringify({
            conversationId,
            transcriptPath: transcriptPath || '',
            triggerType: decision.triggerType,
            contextTokens: decision.contextTokens,
            idleMinutes: decision.idleMinutes,
            currentUserInput: lastUserInput,
            attachmentPaths,
            locale,
          }),
          signal: AbortSignal.timeout(BRIDGE_INPLACE_TIMEOUT_MS),
        });
        const inPlaceData = await inPlaceRes.json().catch(() => null);
        if (inPlaceRes.ok && inPlaceData?.ok && inPlaceData?.mode === 'in_place') {
          const finalLocale = inPlaceData.locale || locale;
          const notice = formatInPlaceNoticeMarkdown({
            locale: finalLocale,
            triggerType: decision.triggerType,
            contextTokens: decision.contextTokens,
            idleMinutes: decision.idleMinutes,
          });
          return {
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
          };
        }
        if (inPlaceData?.reason) {
          logHookError(pluginDataDir, `in-place compact fallback for ${conversationId}: ${inPlaceData.reason}`);
        }
      } catch (err) {
        logHookError(pluginDataDir, `in-place compact error for ${conversationId}: ${err?.message || err}`);
      }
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
      return buildFallbackOutput({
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
      });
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

    return {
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
    };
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
