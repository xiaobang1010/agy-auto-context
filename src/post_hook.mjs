import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildCacheScopeKey, resolveAccount, resolveAccountAnchor } from './account.mjs';
import { loadConfig } from './config.mjs';
import { detectLocale, formatInPlaceTurnEndNoticeMarkdown } from './i18n.mjs';
import { loadState, recordAccountTurn } from './ledger.mjs';
import { createConversationClient } from './ls_client.mjs';
import { ensureDir, readJsonSafe, resolvePluginDataDir, resolveSafeTranscriptPath } from './paths.mjs';
import { evaluatePostInvocationCompact } from './policy.mjs';
import { sampleQuotaBestEffort, sampleQuotaViaBridge } from './quota.mjs';
import { bridgeInfoPath } from './sidecar.mjs';
import { analyzeEntries, parseTranscriptEntries } from './transcript.mjs';

const BRIDGE_POST_COMPACT_TIMEOUT_MS = 6500;

function logPostHook(pluginDataDir, message) {
  try {
    ensureDir(pluginDataDir);
    appendFileSync(join(pluginDataDir, 'hook.log'), `${new Date().toISOString()} [post] ${message}\n`, 'utf-8');
  } catch {}
}

export async function runPostInvocationHook({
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

    let state = loadState(pluginDataDir);
    const isInternalHelper = Boolean(state.internalHelpers?.[conversationId]);

    const transcriptPath = resolveSafeTranscriptPath({
      conversationId,
      explicitPath: typeof stdinPayload.transcriptPath === 'string' ? stdinPayload.transcriptPath : '',
      env,
    });
    const entries = transcriptPath ? parseTranscriptEntries(transcriptPath) : [];
    const metrics = analyzeEntries(entries, { nowMs });

    const rootConversationId = typeof stdinPayload.rootConversationId === 'string' ? stdinPayload.rootConversationId.trim() : '';
    const isSubagent = Boolean(rootConversationId && conversationId !== rootConversationId);

    const account = await resolveAccount({ pluginDataDir, env, fetchImpl, nowMs });
    const scopeKey = account.known ? buildCacheScopeKey(account.key, metrics.lastModel || '') : '';
    if (!isInternalHelper && !isSubagent && account.known && scopeKey && metrics.lastAssistantTimestampMs > 0) {
      state = recordAccountTurn(pluginDataDir, {
        conversationId,
        accountKey: scopeKey,
        timestampMs: metrics.lastAssistantTimestampMs,
      });
    }
    const bridge = readJsonSafe(bridgeInfoPath(pluginDataDir), null);
    const hasUsage = Object.keys(metrics.usageByModel || {}).length > 0;
    if (account.known && hasUsage) {
      const totals = {
        input: metrics.totalInputTokens,
        cacheRead: metrics.totalCacheReadTokens,
        output: metrics.totalOutputTokens,
        steps: metrics.plannerStepCount,
      };
      if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) {
        const lsClient = createConversationClient({
          lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
          fetchImpl,
          timeoutMs: 1500,
        });
        await sampleQuotaBestEffort({
          pluginDataDir,
          accountKey: account.key,
          client: lsClient,
          conversationId,
          model: metrics.lastModel || '',
          totals,
          modelTotals: metrics.usageByModel,
          firstUsageTimestampMs: metrics.firstUsageTimestampMs,
          nowMs,
        });
      } else {
        await sampleQuotaViaBridge({
          bridge,
          conversationId,
          model: metrics.lastModel || '',
          totals,
          modelTotals: metrics.usageByModel,
          firstUsageTimestampMs: metrics.firstUsageTimestampMs,
          fetchImpl,
        });
      }
    }
    if (isInternalHelper) return {};
    if (!config.nativeCompact) return {};

    const { anchorMs, cacheCold } = resolveAccountAnchor({
      state,
      conversationId,
      accountKey: scopeKey,
      transcriptAnchorMs: metrics.lastAssistantTimestampMs,
    });

    const decision = evaluatePostInvocationCompact({
      conversationId,
      rootConversationId,
      config,
      metrics,
      state,
      accountAnchorMs: anchorMs,
      accountCacheCold: cacheCold,
      nowMs,
    });
    if (!decision.shouldCompact) return {};

    if (!bridge || !bridge.port || !bridge.token) {
      logPostHook(pluginDataDir, `bridge unavailable for ${conversationId}`);
      return {};
    }

    const locale = detectLocale({
      configLanguage: config.language,
      detectedLocale: state.detectedLocale,
      env,
    });

    try {
      const res = await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/in-place-compact`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bridge-Token': bridge.token,
        },
        body: JSON.stringify({
          conversationId,
          transcriptPath: transcriptPath || '',
          triggerType: 'hot',
          origin: 'post_invocation',
          contextTokens: decision.contextTokens,
          idleMinutes: decision.idleMinutes,
          currentUserInput: '',
          attachmentPaths: [],
          locale,
        }),
        signal: AbortSignal.timeout(BRIDGE_POST_COMPACT_TIMEOUT_MS),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok && data?.mode === 'in_place') {
        const finalLocale = data.locale || locale;
        const notice = formatInPlaceTurnEndNoticeMarkdown({
          locale: finalLocale,
          triggerType: decision.triggerType,
          contextTokens: decision.contextTokens,
          idleMinutes: decision.idleMinutes,
        });
        return {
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
      if (!res.ok || !data?.ok) {
        const tag = data?.queued ? 'queued' : 'skipped';
        logPostHook(pluginDataDir, `${tag} for ${conversationId}: ${data?.reason || `HTTP ${res.status}`}`);
      }
    } catch (err) {
      logPostHook(pluginDataDir, `request failed for ${conversationId}: ${err?.message || err}`);
    }

    return {};
  } catch (err) {
    logPostHook(pluginDataDir, `unhandled error: ${err?.message || err}`);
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
    .then((payload) => runPostInvocationHook({ stdinPayload: payload }))
    .then((out) => {
      process.stdout.write(`${JSON.stringify(out || {})}\n`);
    })
    .catch((err) => {
      logPostHook(resolvePluginDataDir(process.env), `stdin error: ${err?.message || err}`);
      process.stdout.write('{}\n');
    });
}
