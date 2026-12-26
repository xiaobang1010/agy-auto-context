import { pathToFileURL } from 'node:url';
import { loadConfig, saveConfig } from './config.mjs';
import { buildContinuationPrompt, buildHandoffMarkdown, writeHandoffFile } from './handoff.mjs';
import { detectLocale, formatTitleCont } from './i18n.mjs';
import { appendLedgerEntry, computeSavingsSummary, loadState, recordHandoffState } from './ledger.mjs';
import { createConversationClient } from './ls_client.mjs';
import { isValidConversationId, readJsonSafe, resolvePluginDataDir, resolveSafeTranscriptPath } from './paths.mjs';
import { classifyTriggerType } from './policy.mjs';
import { bridgeInfoPath } from './sidecar.mjs';
import { analyzeEntries, parseTranscriptEntries, resolveEffectiveModel } from './transcript.mjs';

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
    }
    const savings = computeSavingsSummary({ pluginDataDir, env });
    return { ok: true, command: 'status', locale, config, current, savings };
  }

  if (command === 'config') {
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(flags, 'enabled')) {
      patch.enabled = parseBoolFlag(flags.enabled);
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
    const config = Object.keys(patch).length > 0 ? saveConfig(pluginDataDir, patch) : loadConfig(pluginDataDir);
    return { ok: true, command: 'config', config };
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

    const markdown = buildHandoffMarkdown({
      conversationId,
      triggerType,
      contextTokens: metrics.contextTokens,
      idleMinutes: metrics.idleMinutes,
      entries,
      currentUserInput,
    });
    const handoffPath = writeHandoffFile({ pluginDataDir, conversationId, markdown });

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
            triggerType,
            contextTokens: metrics.contextTokens,
            idleMinutes: metrics.idleMinutes,
            model: effectiveModel,
            handoffPath,
            currentUserInput,
            locale,
          }),
          signal: AbortSignal.timeout(6000),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.ok && data?.newConversationId) {
          return {
            ok: true,
            command: 'handoff',
            via: 'sidecar',
            newConversationId: data.newConversationId,
            newTitle: data.newTitle,
            handoffPath,
          };
        }
      } catch {}
    }

    if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
      return {
        ok: false,
        command: 'handoff',
        error: 'Sidecar bridge and local ConversationService are unavailable',
        handoffPath,
      };
    }

    const client = lsClientFactory({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      fetchImpl,
    });
    let oldConv = null;
    try {
      oldConv = await client.getConversation(conversationId);
    } catch {}
    const projectId = typeof oldConv?.metadata?.projectId === 'string' ? oldConv.metadata.projectId : (env.ANTIGRAVITY_PROJECT_ID || '');
    const environmentId = typeof oldConv?.metadata?.environmentId === 'string' ? oldConv.metadata.environmentId : '';
    const oldTitle = typeof oldConv?.annotations?.title === 'string' ? oldConv.annotations.title.trim() : '';
    const newTitle = formatTitleCont(oldTitle, locale);
    const prompt = buildContinuationPrompt({
      handoffPath,
      oldConversationId: conversationId,
      oldTitle,
      currentUserInput,
    });
    const created = await client.createConversation({
      projectId,
      environmentId,
      title: newTitle,
      model: effectiveModel,
      tags: ['dynamic-context-handoff'],
      prompt,
    });
    const newConversationId = typeof created?.id === 'string' ? created.id : '';
    if (!newConversationId) {
      return { ok: false, command: 'handoff', error: 'CreateConversation returned no conversation id', handoffPath };
    }
    const nowMs = Date.now();
    appendLedgerEntry(pluginDataDir, {
      oldConversationId: conversationId,
      newConversationId,
      triggerType,
      oldContextTokens: metrics.contextTokens,
      idleMinutes: metrics.idleMinutes,
      oldTitle,
      newTitle,
      createdAt: nowMs,
    });
    recordHandoffState(pluginDataDir, { oldConversationId: conversationId, newConversationId, nowMs });

    return {
      ok: true,
      command: 'handoff',
      via: 'direct',
      newConversationId,
      newTitle,
      handoffPath,
    };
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
