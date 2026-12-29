import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadConfig, saveConfig } from './config.mjs';
import { detectLocale } from './i18n.mjs';
import { computeSavingsSummary, loadState } from './ledger.mjs';
import { createConversationClient } from './ls_client.mjs';
import {
  isValidConversationId,
  readJsonSafe,
  resolveChainMarkdownPath,
  resolvePluginDataDir,
  resolveSafeTranscriptPath,
} from './paths.mjs';
import { classifyTriggerType } from './policy.mjs';
import { bridgeInfoPath, executeCompactedHandoff, executePendingCleanup } from './sidecar.mjs';
import { analyzeEntries, parseTranscriptEntries, resolveEffectiveModel } from './transcript.mjs';
import { checkForUpdate, installReleaseUpdate } from './updater.mjs';

const CLI_HANDOFF_TIMEOUT_MS = 85000;

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] || 'status';
  const flags = {};
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = 'true';
    }
  }
  return { command, flags };
}

function parseBoolFlag(val) {
  if (val === 'true' || val === '1' || val === 'on') return true;
  if (val === 'false' || val === '0' || val === 'off') return false;
  return val;
}

export async function runCli({
  argv = process.argv,
  env = process.env,
  fetchImpl = globalThis.fetch,
  lsClientFactory = createConversationClient,
  compactorOptions = {},
  updaterOptions = {},
} = {}) {
  const { command, flags } = parseArgs(argv);
  const pluginDataDir = resolvePluginDataDir(env);

  if (command === 'status') {
    const conversationId = flags.conversation || env.ANTIGRAVITY_CONVERSATION_ID || '';
    const config = loadConfig(pluginDataDir);
    const state = loadState(pluginDataDir);
    const locale = detectLocale({
      configLanguage: config.language,
      detectedLocale: state.detectedLocale,
      env,
    });
    let current = null;
    let chainPath = '';
    if (conversationId && isValidConversationId(conversationId)) {
      const p = resolveSafeTranscriptPath({ conversationId, env });
      if (p) {
        const m = analyzeEntries(parseTranscriptEntries(p));
        current = {
          conversationId,
          contextTokens: m.contextTokens,
          cacheHitRate: m.cacheHitRate,
          idleMinutes: Math.round(m.idleMinutes),
          plannerStepCount: m.plannerStepCount,
        };
      }
      const chainId = state.chains[conversationId]?.chainId || '';
      const candidate = chainId ? resolveChainMarkdownPath(pluginDataDir, chainId) : '';
      if (candidate && existsSync(candidate)) {
        chainPath = candidate;
      }
    }
    const savings = computeSavingsSummary({ pluginDataDir, env });
    return { ok: true, command: 'status', locale, config, current, chainPath, savings };
  }

  if (command === 'config') {
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(flags, 'enabled')) {
      patch.enabled = parseBoolFlag(flags.enabled);
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'native-compact')) {
      patch.nativeCompact = parseBoolFlag(flags['native-compact']);
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'check-updates')) {
      patch.checkUpdates = parseBoolFlag(flags['check-updates']);
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'hot-max-k')) {
      patch.hotMaxContextK = Number(flags['hot-max-k']);
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'cold-idle-min')) {
      patch.coldIdleMinutes = Number(flags['cold-idle-min']);
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'cold-min-k')) {
      patch.coldMinContextK = Number(flags['cold-min-k']);
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'language')) {
      patch.language = flags.language;
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'compaction-model')) {
      patch.compactionModel = flags['compaction-model'];
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'old-session')) {
      patch.oldSessionAction = flags['old-session'];
    }
    const config = Object.keys(patch).length > 0 ? saveConfig(pluginDataDir, patch) : loadConfig(pluginDataDir);
    return { ok: true, command: 'config', config };
  }

  if (command === 'cleanup') {
    const conversationId = flags.conversation || env.ANTIGRAVITY_CONVERSATION_ID || '';
    if (!isValidConversationId(conversationId)) {
      return { ok: false, command: 'cleanup', error: 'Invalid or missing conversation ID' };
    }
    const bridge = readJsonSafe(bridgeInfoPath(pluginDataDir), null);
    if (bridge && bridge.port && bridge.token) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${bridge.port}/_internal/cleanup`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Bridge-Token': bridge.token,
          },
          body: JSON.stringify({ conversationId }),
          signal: AbortSignal.timeout(6000),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data) {
          return { ...data, command: 'cleanup', via: 'sidecar' };
        }
      } catch {}
    }
    if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
      return { ok: false, command: 'cleanup', error: 'Sidecar bridge and local ConversationService are unavailable' };
    }
    const client = lsClientFactory({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      fetchImpl,
    });
    const result = await executePendingCleanup({
      pluginDataDir,
      lsClient: client,
      env,
      conversationId,
    });
    return { ...result, command: 'cleanup', via: 'direct' };
  }

  if (command === 'handoff') {
    const conversationId = flags.conversation || env.ANTIGRAVITY_CONVERSATION_ID || '';
    if (!isValidConversationId(conversationId)) {
      return { ok: false, command: 'handoff', error: 'Invalid or missing conversation ID' };
    }
    const config = loadConfig(pluginDataDir);
    const state = loadState(pluginDataDir);
    const transcriptPath = resolveSafeTranscriptPath({ conversationId, env });
    const entries = transcriptPath ? parseTranscriptEntries(transcriptPath) : [];
    const metrics = analyzeEntries(entries);
    const currentUserInput = flags.prompt || '';
    const triggerType = classifyTriggerType({ idleMinutes: metrics.idleMinutes, config });
    const locale = detectLocale({
      configLanguage: config.language,
      detectedLocale: state.detectedLocale,
      env,
      textSample: currentUserInput,
    });
    const effectiveModel = resolveEffectiveModel({
      stdinModelName: flags.model || '',
      lastTranscriptModel: metrics.lastModel || '',
    });

    const bridge = readJsonSafe(bridgeInfoPath(pluginDataDir), null);
    if (bridge && bridge.port && bridge.token) {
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
            triggerType,
            contextTokens: metrics.contextTokens,
            idleMinutes: metrics.idleMinutes,
            model: effectiveModel,
            currentUserInput,
            locale,
          }),
          signal: AbortSignal.timeout(CLI_HANDOFF_TIMEOUT_MS),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.ok && data?.newConversationId) {
          return {
            ok: true,
            command: 'handoff',
            via: 'sidecar',
            newConversationId: data.newConversationId,
            newTitle: data.newTitle,
            handoffPath: data.handoffPath,
            chainPath: data.chainPath,
            summaryMode: data.summaryMode,
          };
        }
      } catch {}
    }

    if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
      return {
        ok: false,
        command: 'handoff',
        error: 'Sidecar bridge and local ConversationService are unavailable',
      };
    }

    const client = lsClientFactory({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      fetchImpl,
    });

    const result = await executeCompactedHandoff({
      pluginDataDir,
      lsClient: client,
      env,
      oldConversationId: conversationId,
      transcriptPath: transcriptPath || '',
      triggerType,
      contextTokens: metrics.contextTokens,
      idleMinutes: metrics.idleMinutes,
      model: effectiveModel,
      currentUserInput,
      locale,
      projectIdFallback: env.ANTIGRAVITY_PROJECT_ID || '',
      compactorOptions,
    });

    return {
      ok: true,
      command: 'handoff',
      via: 'direct',
      newConversationId: result.newConversationId,
      newTitle: result.newTitle,
      handoffPath: result.handoffPath,
      chainPath: result.chainPath,
      summaryMode: result.summaryMode,
    };
  }

  if (command === 'check-update') {
    const result = await checkForUpdate({
      pluginDataDir,
      fetchImpl,
      force: true,
      tag: typeof flags.version === 'string' ? flags.version : '',
      ...updaterOptions,
    });
    return { command: 'check-update', ...result };
  }

  if (command === 'update') {
    const result = await installReleaseUpdate({
      pluginDataDir,
      targetDir: typeof flags.target === 'string' ? flags.target : '',
      version: typeof flags.version === 'string' ? flags.version : '',
      fetchImpl,
      ...updaterOptions,
    });
    return { command: 'update', ...result };
  }

  return { ok: false, error: `Unknown command: ${command}` };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  runCli()
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2)}\n`);
      process.exit(1);
    });
}
