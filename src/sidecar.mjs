import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  appendSegmentToChain,
  backupConversationAssets,
  extractTimelineItems,
  readChainSegments,
  readPriorHandoffSummary,
} from './chain.mjs';
import { compactConversationWithModel } from './compactor.mjs';
import { loadConfig, saveConfig } from './config.mjs';
import { createDesktopCompactDriver } from './desktop_compact.mjs';
import {
  buildContinuationPrompt,
  buildHandoffMarkdown,
  buildMentionPrompt,
  formatCompactedHandoffMarkdown,
  writeHandoffFile,
} from './handoff.mjs';
import { detectLocale, formatTitleCont, normalizeLocale } from './i18n.mjs';
import {
  appendLedgerEntry,
  clearInPlaceCompacting,
  clearPendingCleanup,
  computeSavingsSummary,
  freezeConversationLedgerMetrics,
  loadState,
  markInPlaceCompacting,
  markInternalHelper,
  recordHandoffState,
  saveDetectedLocale,
  unmarkInternalHelper,
} from './ledger.mjs';
import { createConversationClient } from './ls_client.mjs';
import {
  isValidConversationId,
  readJsonSafe,
  resolveChainMarkdownPath,
  resolvePluginDataDir,
  resolveSafeTranscriptPath,
  writeJsonAtomic,
} from './paths.mjs';
import { analyzeEntries, analyzeTranscript, parseTranscriptEntries } from './transcript.mjs';
import { renderAuxPaneHtml } from './ui.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_CONFIG_BODY_BYTES = 16 * 1024;
const MAX_HANDOFF_BODY_BYTES = 256 * 1024;

export function bridgeInfoPath(pluginDataDir) {
  return join(pluginDataDir, 'bridge.json');
}

export function safeTokenEqual(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string' || !expected || !provided) {
    return false;
  }
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(provided, 'utf-8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readBodyJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function extractUiToken(req, url) {
  const fromHeader = req.headers['x-sidecar-token'];
  if (typeof fromHeader === 'string' && fromHeader) return fromHeader;
  return url.searchParams.get('token') || '';
}

function extractBridgeToken(req) {
  const fromHeader = req.headers['x-bridge-token'];
  return typeof fromHeader === 'string' ? fromHeader : '';
}

export function deriveRawTitle(conv) {
  const explicit = typeof conv?.annotations?.title === 'string' ? conv.annotations.title.trim() : '';
  if (explicit) return explicit;
  return typeof conv?.state?.summary === 'string' ? conv.state.summary.replace(/\s+/g, ' ').trim() : '';
}

export function deriveOldTitle(conv) {
  const summary = deriveRawTitle(conv);
  if (!summary) return '';
  return summary.length > 48 ? `${summary.slice(0, 48).trim()}...` : summary;
}

function mapAttachedMediaToBackup(mediaPaths = [], assetBackup = null) {
  if (!Array.isArray(mediaPaths) || mediaPaths.length === 0) return [];
  const backed = Array.isArray(assetBackup?.files) ? assetBackup.files : [];
  const out = [];
  for (const raw of mediaPaths) {
    const norm = String(raw || '').replace(/\\/g, '/');
    const marker = '/.user_uploaded/';
    const idx = norm.lastIndexOf(marker);
    if (idx >= 0) {
      const rel = `.user_uploaded/${norm.slice(idx + marker.length)}`;
      const matched = backed.find((f) => f.relativePath === rel);
      if (matched?.fullPath) {
        out.push(matched.fullPath);
        continue;
      }
    }
    if (raw && existsSync(raw)) out.push(raw);
  }
  return [...new Set(out)];
}

export async function executeCompactedHandoff({
  pluginDataDir,
  lsClient,
  env = process.env,
  oldConversationId,
  transcriptPath = '',
  triggerType = 'hot',
  contextTokens = 0,
  idleMinutes = 0,
  model = '',
  currentUserInput = '',
  locale = '',
  projectIdFallback = '',
  compactorOptions = {},
} = {}) {
  const config = loadConfig(pluginDataDir);
  const state = loadState(pluginDataDir);
  const resolvedLocale = detectLocale({
    configLanguage: config.language,
    detectedLocale: normalizeLocale(locale) || state.detectedLocale,
    env,
    textSample: currentUserInput,
  });

  let oldConv = null;
  try {
    oldConv = await lsClient.getConversation(oldConversationId);
  } catch {}

  const projectId = typeof oldConv?.metadata?.projectId === 'string'
    ? oldConv.metadata.projectId
    : projectIdFallback;
  const environmentId = typeof oldConv?.metadata?.environmentId === 'string' ? oldConv.metadata.environmentId : '';
  const oldTitle = deriveOldTitle(oldConv);
  const newTitle = formatTitleCont(oldTitle, resolvedLocale);

  const safeTxPath = resolveSafeTranscriptPath({
    conversationId: oldConversationId,
    explicitPath: transcriptPath,
    env,
  });
  const entries = safeTxPath ? parseTranscriptEntries(safeTxPath) : [];
  const parsedMetrics = entries.length > 0 ? analyzeEntries(entries) : null;
  const effectiveContextTokens = Number(contextTokens) || parsedMetrics?.contextTokens || 0;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const chainId = state.chains[oldConversationId]?.chainId || oldConversationId;
  const assetBackup = backupConversationAssets({
    pluginDataDir,
    chainId,
    conversationId: oldConversationId,
    env,
  });
  const chainInfo = appendSegmentToChain({
    pluginDataDir,
    chainId,
    conversationId: oldConversationId,
    title: oldTitle,
    triggerType,
    contextTokens: effectiveContextTokens,
    entries,
    preservedAssets: assetBackup.files,
    nowIso,
  });

  const isColdMention = triggerType === 'cold';
  let summaryMode = isColdMention ? 'mention:@conversation' : 'local';
  let compactionCostTokens = 0;
  let handoffPath = '';
  let prompt = '';

  const attachedFiles = mapAttachedMediaToBackup(parsedMetrics?.latestUserInput?.mediaPaths || [], assetBackup);

  if (isColdMention) {
    prompt = buildMentionPrompt({
      oldConversationId,
      oldTitle,
      rawTranscriptPath: assetBackup.transcriptPath || safeTxPath || '',
      rawTranscriptFullPath: assetBackup.transcriptFullPath || '',
      preservedAssets: chainInfo.preservedAssets,
      attachedFiles,
      currentUserInput,
    });
  } else {
    const priorSummary = readPriorHandoffSummary({
      pluginDataDir,
      conversationId: oldConversationId,
      state,
    });

    let handoffMarkdown = '';
    if (config.compactionModel !== 'local' && entries.length > 0) {
      const compacted = await compactConversationWithModel({
        lsClient,
        env,
        entries,
        priorSummary,
        preservedAssets: chainInfo.preservedAssets,
        oldTitle,
        currentUserInput,
        locale: resolvedLocale,
        configuredModel: config.compactionModel,
        conversationModel: model || parsedMetrics?.lastModel || '',
        onHelperCreated: (helperId) => markInternalHelper(pluginDataDir, helperId),
        onHelperDeleted: (helperId) => unmarkInternalHelper(pluginDataDir, helperId),
        ...compactorOptions,
      });
      if (compacted.ok && compacted.summary) {
        summaryMode = `llm:${compacted.model}`;
        const uIn = Number(compacted.usage?.inputTokens) || 0;
        const uCache = Number(compacted.usage?.cacheReadTokens) || 0;
        compactionCostTokens = Math.round(uIn + 0.1 * uCache);
        handoffMarkdown = formatCompactedHandoffMarkdown({
          conversationId: oldConversationId,
          chainId,
          chainPath: chainInfo.markdownPath,
          rawTranscriptPath: assetBackup.transcriptPath,
          rawTranscriptFullPath: assetBackup.transcriptFullPath,
          preservedAssets: chainInfo.preservedAssets,
          entries,
          oldTitle,
          triggerType,
          contextTokens: effectiveContextTokens,
          idleMinutes,
          summaryModel: compacted.model,
          summaryBody: compacted.summary,
          currentUserInput,
          nowIso,
        });
      }
    }

    if (!handoffMarkdown) {
      handoffMarkdown = buildHandoffMarkdown({
        conversationId: oldConversationId,
        chainId,
        chainPath: chainInfo.markdownPath,
        preservedAssets: chainInfo.preservedAssets,
        priorSummary,
        oldTitle,
        triggerType,
        contextTokens: effectiveContextTokens,
        idleMinutes,
        entries,
        currentUserInput,
        nowIso,
      });
    }

    handoffPath = writeHandoffFile({
      pluginDataDir,
      conversationId: oldConversationId,
      markdown: handoffMarkdown,
    });

    prompt = buildContinuationPrompt({
      handoffPath,
      chainPath: chainInfo.markdownPath,
      rawTranscriptPath: assetBackup.transcriptPath,
      attachedFiles,
      oldConversationId,
      oldTitle,
      currentUserInput,
    });
  }

  if (parsedMetrics) {
    freezeConversationLedgerMetrics(pluginDataDir, oldConversationId, parsedMetrics);
  }

  const created = await lsClient.createConversation({
    projectId,
    environmentId,
    title: newTitle,
    model: typeof model === 'string' ? model : '',
    tags: ['dynamic-context-handoff'],
    prompt,
  });
  const newConversationId = typeof created?.id === 'string' ? created.id : '';
  if (!newConversationId) {
    throw new Error('CreateConversation returned no conversation id');
  }

  appendLedgerEntry(pluginDataDir, {
    oldConversationId,
    newConversationId,
    chainId,
    summaryMode,
    compactionCostTokens,
    triggerType: triggerType === 'cold' ? 'cold' : 'hot',
    oldContextTokens: effectiveContextTokens,
    idleMinutes,
    oldTitle,
    newTitle,
    createdAt: nowMs,
  });
  recordHandoffState(pluginDataDir, {
    oldConversationId,
    newConversationId,
    chainId,
    segmentCount: chainInfo.segmentCount,
    oldSessionAction: config.oldSessionAction,
    nowMs,
  });

  return {
    ok: true,
    newConversationId,
    oldTitle,
    newTitle,
    locale: resolvedLocale,
    handoffPath,
    chainId,
    chainPath: chainInfo.markdownPath,
    summaryMode,
  };
}

export async function executePendingCleanup({
  pluginDataDir,
  lsClient,
  env = process.env,
  conversationId,
} = {}) {
  if (!conversationId || !isValidConversationId(conversationId)) {
    return { ok: true, cleaned: false, reason: 'invalid_id' };
  }
  const state = loadState(pluginDataDir);
  const pending = state.pendingCleanup[conversationId];
  if (!pending || !pending.oldConversationId) {
    return { ok: true, cleaned: false, reason: 'none_pending' };
  }

  const oldId = pending.oldConversationId;
  const chainId = pending.chainId || oldId;
  const action = pending.action === 'archive' ? 'archive' : 'delete';

  const assetBackup = backupConversationAssets({
    pluginDataDir,
    chainId,
    conversationId: oldId,
    env,
  });

  const txPath = resolveSafeTranscriptPath({ conversationId: oldId, env });
  if (txPath) {
    const entries = parseTranscriptEntries(txPath);
    if (entries.length > 0) {
      const metrics = analyzeEntries(entries);
      freezeConversationLedgerMetrics(pluginDataDir, oldId, metrics);
      try {
        appendSegmentToChain({
          pluginDataDir,
          chainId,
          conversationId: oldId,
          contextTokens: metrics.contextTokens,
          entries,
          preservedAssets: assetBackup.files,
          nowIso: new Date().toISOString(),
        });
      } catch {}
    }
  }

  if (action === 'delete') {
    const chainMdPath = resolveChainMarkdownPath(pluginDataDir, chainId);
    if (!chainMdPath || !existsSync(chainMdPath)) {
      return { ok: false, cleaned: false, reason: 'chain_missing' };
    }
    if (typeof lsClient?.deleteConversation !== 'function') {
      return { ok: false, cleaned: false, reason: 'delete_unsupported' };
    }
    await lsClient.deleteConversation(oldId);
  } else if (action === 'archive') {
    if (typeof lsClient?.archiveConversation !== 'function') {
      return { ok: false, cleaned: false, reason: 'archive_unsupported' };
    }
    await lsClient.archiveConversation(oldId);
  }

  clearPendingCleanup(pluginDataDir, conversationId, {
    oldConversationId: oldId,
    action,
    chainId,
  });

  return { ok: true, cleaned: true, oldConversationId: oldId, action, chainId };
}

export function createSidecarServer({
  uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  bridgeToken = randomBytes(32).toString('hex'),
  pluginDataDir = resolvePluginDataDir(process.env),
  lsClient = createConversationClient(),
  env = process.env,
  readMetricsFn = null,
  compactorOptions = {},
  desktopCompact = createDesktopCompactDriver(),
} = {}) {
  const cleanupInFlight = new Set();

  function triggerDeferredCleanup(convId) {
    if (!convId || cleanupInFlight.has(convId)) return;
    const state = loadState(pluginDataDir);
    if (!state.pendingCleanup[convId]) return;
    cleanupInFlight.add(convId);
    executePendingCleanup({ pluginDataDir, lsClient, env, conversationId: convId })
      .catch(() => {})
      .finally(() => cleanupInFlight.delete(convId));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${BIND_HOST}`);

    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const config = loadConfig(pluginDataDir);
      const state = loadState(pluginDataDir);
      const locale = detectLocale({
        configLanguage: config.language,
        detectedLocale: state.detectedLocale,
        acceptLanguage: req.headers['accept-language'] || '',
        env,
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderAuxPaneHtml({ initialLocale: locale }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      if (!safeTokenEqual(uiToken, extractUiToken(req, url))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const convId = url.searchParams.get('conversationId') || '';
      if (convId && !isValidConversationId(convId)) {
        sendJson(res, 400, { error: 'invalid conversationId' });
        return;
      }
      const reportedLocale = url.searchParams.get('locale') || '';
      const normReported = normalizeLocale(reportedLocale);
      if (normReported) {
        saveDetectedLocale(pluginDataDir, normReported);
      }

      if (convId) {
        triggerDeferredCleanup(convId);
      }

      const config = loadConfig(pluginDataDir);
      const state = loadState(pluginDataDir);
      const locale = detectLocale({
        configLanguage: config.language,
        detectedLocale: state.detectedLocale,
        acceptLanguage: req.headers['accept-language'] || '',
        env,
      });

      let current = { hasSession: false, contextTokens: 0, cacheHitRate: null, idleMinutes: 0 };
      if (convId) {
        const metrics = typeof readMetricsFn === 'function'
          ? readMetricsFn(convId)
          : (() => {
            const p = resolveSafeTranscriptPath({ conversationId: convId, env });
            return p ? analyzeTranscript(p) : null;
          })();
        if (metrics && metrics.plannerStepCount > 0) {
          current = {
            hasSession: true,
            contextTokens: metrics.contextTokens,
            cacheHitRate: metrics.cacheHitRate,
            idleMinutes: metrics.idleMinutes,
          };
        }
      }

      const chainId = convId ? (state.chains[convId]?.chainId || state.handoffTargets[convId]?.chainId || '') : '';
      const chainPath = chainId ? resolveChainMarkdownPath(pluginDataDir, chainId) : '';
      let chainSummary = { chainId: '', segmentCount: 0, hasHistory: false };
      if (chainId) {
        const priorSegs = readChainSegments(pluginDataDir, chainId)
          .filter((s) => s?.conversationId && s.conversationId !== convId);
        chainSummary = {
          chainId,
          segmentCount: priorSegs.length + (convId ? 1 : 0),
          hasHistory: priorSegs.length > 0,
        };
      }
      const savings = convId
        ? computeSavingsSummary({ pluginDataDir, conversationId: convId, env, readMetricsFn })
        : { hasData: false, countedHandoffs: 0, savedTokens: 0, savedPct: 0, totalActual: 0, totalBaseline: 0 };
      const compactingAt = convId ? Number(state.inPlaceCompacting?.[convId]) || 0 : 0;
      const inPlaceCompacting = compactingAt > 0 && (Date.now() - compactingAt) < 180000;
      sendJson(res, 200, {
        locale,
        config,
        current,
        savings,
        chainPath: chainPath && existsSync(chainPath) ? chainPath : '',
        chainSummary,
        nativeCompactSupported: Boolean(desktopCompact?.isSupported?.()),
        inPlaceCompacting,
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/chain') {
      if (!safeTokenEqual(uiToken, extractUiToken(req, url))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const convId = url.searchParams.get('conversationId') || '';
      if (!convId || !isValidConversationId(convId)) {
        sendJson(res, 400, { error: 'invalid conversationId' });
        return;
      }
      const state = loadState(pluginDataDir);
      const chainId = state.chains[convId]?.chainId || state.handoffTargets[convId]?.chainId || '';
      if (!chainId) {
        sendJson(res, 200, { ok: true, chainId: '', segments: [] });
        return;
      }

      const formatItems = (rawItems) => (Array.isArray(rawItems) ? rawItems : [])
        .filter((it) => {
          if (!it) return false;
          if (it.role === 'user') return Boolean((it.text && it.text.trim()) || Number(it.mediaCount) > 0);
          if (it.role === 'assistant') return Boolean(it.text && it.text.trim());
          if (it.role === 'checkpoint') return Boolean(it.text && it.text.trim());
          return false;
        })
        .map((it) => ({
          role: it.role,
          timestamp: typeof it.timestamp === 'string' ? it.timestamp : '',
          text: typeof it.text === 'string' && it.text.length > 4000 ? `${it.text.slice(0, 4000).trimEnd()}\n...` : (it.text || ''),
          tools: Array.isArray(it.tools) ? it.tools.slice(0, 6) : [],
          mediaCount: Number(it.mediaCount) || 0,
        }));

      const priorSegments = readChainSegments(pluginDataDir, chainId)
        .filter((s) => s?.conversationId && s.conversationId !== convId)
        .map((s, idx) => {
          const cleanupAction = state.cleanedUp?.[s.conversationId]?.action || '';
          const status = cleanupAction === 'delete'
            ? 'deleted'
            : (cleanupAction === 'archive' ? 'archived' : 'kept');
          return {
            index: idx + 1,
            conversationId: s.conversationId,
            title: s.title || '',
            triggerType: s.triggerType || 'cold',
            contextTokens: Number(s.contextTokens) || 0,
            recordedAt: s.recordedAt || '',
            isCurrent: false,
            status,
            items: formatItems(s.items),
          };
        });

      const segments = [...priorSegments];
      const curTxPath = resolveSafeTranscriptPath({ conversationId: convId, env });
      if (curTxPath) {
        const curEntries = parseTranscriptEntries(curTxPath);
        const curMetrics = analyzeEntries(curEntries);
        segments.push({
          index: segments.length + 1,
          conversationId: convId,
          title: '',
          triggerType: 'current',
          contextTokens: curMetrics.contextTokens,
          recordedAt: '',
          isCurrent: true,
          status: 'current',
          items: formatItems(extractTimelineItems(curEntries)),
        });
      }

      sendJson(res, 200, { ok: true, chainId, segments });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      if (!safeTokenEqual(uiToken, extractUiToken(req, url))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const patch = await readBodyJson(req, MAX_CONFIG_BODY_BYTES);
        const config = saveConfig(pluginDataDir, patch);
        sendJson(res, 200, { ok: true, config });
      } catch (err) {
        const status = err.statusCode || (err.code ? 400 : 500);
        sendJson(res, status, { error: err.message, code: err.code || 'ERROR' });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/_internal/cleanup') {
      if (!safeTokenEqual(bridgeToken, extractBridgeToken(req))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const body = await readBodyJson(req, MAX_CONFIG_BODY_BYTES);
        const convId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!isValidConversationId(convId)) {
          sendJson(res, 400, { error: 'invalid conversationId' });
          return;
        }
        if (cleanupInFlight.has(convId)) {
          sendJson(res, 200, { ok: true, cleaned: false, reason: 'in_flight' });
          return;
        }
        cleanupInFlight.add(convId);
        try {
          const result = await executePendingCleanup({
            pluginDataDir,
            lsClient,
            env,
            conversationId: convId,
          });
          sendJson(res, 200, result);
        } finally {
          cleanupInFlight.delete(convId);
        }
      } catch (err) {
        const status = err.statusCode || 502;
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/_internal/in-place-compact') {
      if (!safeTokenEqual(bridgeToken, extractBridgeToken(req))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const body = await readBodyJson(req, MAX_HANDOFF_BODY_BYTES);
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!isValidConversationId(conversationId)) {
          sendJson(res, 400, { error: 'invalid conversationId' });
          return;
        }
        const config = loadConfig(pluginDataDir);
        if (!config.nativeCompact) {
          sendJson(res, 200, { ok: false, fallback: true, reason: 'disabled_by_config' });
          return;
        }
        const triggerType = body.triggerType === 'cold' ? 'cold' : 'hot';
        if (triggerType !== 'hot') {
          sendJson(res, 200, { ok: false, fallback: true, reason: 'cold_requires_new_session' });
          return;
        }
        if (!desktopCompact || typeof desktopCompact.isSupported !== 'function' || !desktopCompact.isSupported()) {
          sendJson(res, 200, { ok: false, fallback: true, reason: 'unsupported_platform' });
          return;
        }

        const state = loadState(pluginDataDir);
        const resolvedLocale = detectLocale({
          configLanguage: config.language,
          detectedLocale: normalizeLocale(typeof body.locale === 'string' ? body.locale : '') || state.detectedLocale,
          env,
          textSample: typeof body.currentUserInput === 'string' ? body.currentUserInput : '',
        });

        let conv = null;
        try {
          conv = await lsClient.getConversation(conversationId);
        } catch {}
        const expectedTitle = deriveRawTitle(conv);

        const origin = body.origin === 'stop' || body.origin === 'post_invocation'
          ? body.origin
          : 'pre_invocation';
        const isTurnEnd = origin === 'stop' || origin === 'post_invocation';

        const pre = await desktopCompact.preflight(expectedTitle);
        if (!pre?.ok) {
          const detail = pre?.reason === 'conversation_mismatch'
            ? `conversation_mismatch (expected="${expectedTitle}", label="${pre?.conversationLabel || ''}", win="${pre?.windowTitle || ''}")`
            : (pre?.reason || 'preflight_failed');
          sendJson(res, 200, { ok: false, fallback: true, reason: detail });
          return;
        }
        if (isTurnEnd && pre.composerEmpty === false) {
          sendJson(res, 200, { ok: false, fallback: true, reason: 'composer_not_empty' });
          return;
        }

        const safeTxPath = resolveSafeTranscriptPath({
          conversationId,
          explicitPath: typeof body.transcriptPath === 'string' ? body.transcriptPath : '',
          env,
        });
        const baselineCheckpointCount = safeTxPath
          ? analyzeEntries(parseTranscriptEntries(safeTxPath)).checkpointCount
          : 0;
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : 0;

        markInPlaceCompacting(pluginDataDir, conversationId);
        const launched = desktopCompact.launch({
          conversationId,
          expectedTitle,
          transcriptPath: safeTxPath || '',
          lsAddress: env.ANTIGRAVITY_LS_ADDRESS || '',
          csrfToken: env.ANTIGRAVITY_CSRF_TOKEN || '',
          currentUserInput: isTurnEnd ? '' : (typeof body.currentUserInput === 'string' ? body.currentUserInput : ''),
          attachmentPaths: isTurnEnd
            ? []
            : (Array.isArray(body.attachmentPaths)
              ? body.attachmentPaths.filter((p) => typeof p === 'string' && p.trim())
              : []),
          baselineCheckpointCount,
          triggerType: body.triggerType === 'cold' ? 'cold' : 'hot',
          origin,
          contextTokens: Number(body.contextTokens) || 0,
          idleMinutes: Number(body.idleMinutes) || 0,
          logPath: join(pluginDataDir, 'desktop-compact.log'),
          bridgeUrl: boundPort > 0 ? `http://${BIND_HOST}:${boundPort}/_internal/in-place-compact-complete` : '',
          bridgeToken,
        }, {
          onExit: () => {
            clearInPlaceCompacting(pluginDataDir, conversationId);
          },
        });

        if (!launched?.ok) {
          clearInPlaceCompacting(pluginDataDir, conversationId);
          sendJson(res, 200, { ok: false, fallback: true, reason: launched?.reason || 'launch_failed' });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          mode: 'in_place',
          pid: launched.pid || 0,
          locale: resolvedLocale,
        });
      } catch (err) {
        const status = err.statusCode || 502;
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/_internal/in-place-compact-complete') {
      if (!safeTokenEqual(bridgeToken, extractBridgeToken(req))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const body = await readBodyJson(req, MAX_CONFIG_BODY_BYTES);
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!isValidConversationId(conversationId)) {
          sendJson(res, 400, { error: 'invalid conversationId' });
          return;
        }
        clearInPlaceCompacting(pluginDataDir, conversationId);
        if (body.ok === true) {
          const title = typeof body.title === 'string' ? body.title : '';
          const cpStepIndex = Number.isFinite(Number(body.checkpointStepIndex)) ? Number(body.checkpointStepIndex) : 0;
          let cpCost = 0;
          const cpTxPath = resolveSafeTranscriptPath({ conversationId, env });
          if (cpTxPath) {
            const cpMetrics = analyzeEntries(parseTranscriptEntries(cpTxPath));
            const cp = cpMetrics.checkpoints.find((c) => Number(c.stepIndex) === cpStepIndex);
            if (cp) {
              cpCost = Math.round((Number(cp.inputTokens) || 0) + 0.1 * (Number(cp.cacheReadTokens) || 0));
            }
          }
          appendLedgerEntry(pluginDataDir, {
            oldConversationId: conversationId,
            newConversationId: conversationId,
            mode: 'in_place',
            afterStepIndex: cpStepIndex,
            compactionCostTokens: cpCost,
            summaryMode: 'native:/compact',
            triggerType: body.triggerType === 'cold' ? 'cold' : 'hot',
            oldContextTokens: Number(body.oldContextTokens) || 0,
            idleMinutes: Number(body.idleMinutes) || 0,
            oldTitle: title,
            newTitle: title,
            createdAt: Date.now(),
          });
        }
        sendJson(res, 200, { ok: true });
      } catch (err) {
        const status = err.statusCode || 502;
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/_internal/handoff') {
      if (!safeTokenEqual(bridgeToken, extractBridgeToken(req))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const body = await readBodyJson(req, MAX_HANDOFF_BODY_BYTES);
        const oldConversationId = typeof body.oldConversationId === 'string' ? body.oldConversationId.trim() : '';
        if (!isValidConversationId(oldConversationId)) {
          sendJson(res, 400, { error: 'invalid oldConversationId' });
          return;
        }
        const result = await executeCompactedHandoff({
          pluginDataDir,
          lsClient,
          env,
          oldConversationId,
          transcriptPath: typeof body.transcriptPath === 'string' ? body.transcriptPath : '',
          triggerType: body.triggerType === 'cold' ? 'cold' : 'hot',
          contextTokens: Number(body.contextTokens) || 0,
          idleMinutes: Number(body.idleMinutes) || 0,
          model: typeof body.model === 'string' ? body.model : '',
          currentUserInput: typeof body.currentUserInput === 'string' ? body.currentUserInput : '',
          locale: typeof body.locale === 'string' ? body.locale : '',
          compactorOptions,
        });
        sendJson(res, 200, result);
      } catch (err) {
        const status = err.statusCode || 502;
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  });

  return { server, bridgeToken };
}

export function startSidecar({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  pluginDataDir = resolvePluginDataDir(process.env),
  lsClient = createConversationClient(),
  env = process.env,
  readMetricsFn = null,
  compactorOptions = {},
  desktopCompact = createDesktopCompactDriver(),
  registerSignals = true,
} = {}) {
  const { server, bridgeToken } = createSidecarServer({
    uiToken,
    pluginDataDir,
    lsClient,
    env,
    readMetricsFn,
    compactorOptions,
    desktopCompact,
  });

  const infoFile = bridgeInfoPath(pluginDataDir);

  function cleanupBridgeFile() {
    try {
      const current = readJsonSafe(infoFile, null);
      if (current && current.pid === process.pid && existsSync(infoFile)) {
        unlinkSync(infoFile);
      }
    } catch {}
  }

  function close() {
    cleanupBridgeFile();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.off('error', reject);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      writeJsonAtomic(infoFile, {
        port: boundPort,
        token: bridgeToken,
        pid: process.pid,
        startedAt: Date.now(),
      });

      if (registerSignals) {
        const shutdown = () => {
          close().finally(() => process.exit(0));
        };
        process.once('SIGTERM', shutdown);
        process.once('SIGINT', shutdown);
      }

      resolve({ server, port: boundPort, bridgeToken, close });
    });
  });
}
