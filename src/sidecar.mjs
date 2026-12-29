import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { buildCacheScopeKey, resolveAccount, resolveAccountIdleMinutes } from './account.mjs';
import {
  appendSegmentToChain,
  backupConversationAssets,
  enrichSegmentMetadata,
  extractTimelineItems,
  readChainSegments,
  readPriorHandoffSummary,
  stripContinuationTitle,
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
  clearInPlaceCompactPending,
  clearInPlaceCompacting,
  clearPendingCleanup,
  computeSavingsSummary,
  freezeConversationLedgerMetrics,
  loadState,
  markArchivedChapterRenamed,
  markArchivedMentionsHidden,
  markInPlaceCompactPending,
  markInPlaceCompacting,
  markInternalHelper,
  markPendingCompactNotice,
  recordHandoffState,
  resolveCacheReadWeight,
  resolveOutputWeight,
  saveDetectedLocale,
  unmarkInternalHelper,
} from './ledger.mjs';
import { createConversationClient, extractAvailableModels, HIDDEN_MENTION_TAG } from './ls_client.mjs';
import { sampleQuotaBestEffort } from './quota.mjs';
import {
  isValidConversationId,
  readJsonSafe,
  resolveChainAssetsDir,
  resolveChainMarkdownPath,
  resolvePluginDataDir,
  resolveSafeTranscriptPath,
  writeJsonAtomic,
} from './paths.mjs';
import { hasPendingSentCompact } from './policy.mjs';
import { analyzeEntries, analyzeTranscript, parseTranscriptEntries } from './transcript.mjs';
import { renderAuxPaneHtml } from './ui.mjs';
import { checkForUpdate, installReleaseUpdate, readCachedUpdateStatus } from './updater.mjs';

const BIND_HOST = '127.0.0.1';
const MAX_CONFIG_BODY_BYTES = 16 * 1024;
const MAX_HANDOFF_BODY_BYTES = 256 * 1024;
const PENDING_COMPACT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_PENDING_POLL_MS = 4000;
const QUEUEABLE_PREFLIGHT_REASONS = new Set(['conversation_mismatch', 'window_minimized', 'composer_not_empty']);

export async function hasActiveDescendantConversation(lsClient, rootConversationId, { maxDepth = 4, maxChecks = 24 } = {}) {
  if (!rootConversationId || typeof lsClient?.listConversations !== 'function') return false;
  const visited = new Set([rootConversationId]);
  const queue = [{ id: rootConversationId, depth: 0 }];
  let checks = 0;

  while (queue.length > 0 && checks < maxChecks) {
    const { id, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    let pageToken = '';
    for (let page = 0; page < 3 && checks < maxChecks; page += 1) {
      checks += 1;
      let resp = null;
      try {
        resp = await lsClient.listConversations({
          parentConversationId: id,
          pageSize: 50,
          pageToken: pageToken || undefined,
        });
      } catch {
        return false;
      }
      const list = Array.isArray(resp?.conversations) ? resp.conversations : [];
      for (const child of list) {
        const runState = typeof child?.state?.runState === 'string' ? child.state.runState : '';
        if (runState && runState !== 'RUN_STATE_IDLE') {
          return true;
        }
        const childId = typeof child?.id === 'string' ? child.id : '';
        if (childId && !visited.has(childId) && depth + 1 < maxDepth) {
          visited.add(childId);
          queue.push({ id: childId, depth: depth + 1 });
        }
      }
      pageToken = typeof resp?.nextPageToken === 'string' ? resp.nextPageToken : '';
      if (!pageToken) break;
    }
  }
  return false;
}

function normalizeWindowTitle(text) {
  return String(text || '')
    .trim()
    .replace(/^[^:：]{1,32}[:：]\s*/, '')
    .replace(/\.{2,}$|…+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function titleMatchesAnyWindow(expectedTitle, titles) {
  const exp = normalizeWindowTitle(expectedTitle);
  if (!exp) return true;
  if (!Array.isArray(titles) || titles.length === 0) return false;
  for (const raw of titles) {
    const cand = normalizeWindowTitle(raw);
    if (!cand) return true;
    if (cand === exp) return true;
    if (cand.length >= 4 && (exp.startsWith(cand) || cand.startsWith(exp))) return true;
    if (cand.length >= 6 && (exp.includes(cand) || cand.includes(exp))) return true;
  }
  return false;
}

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
  const newTitle = formatTitleCont(stripContinuationTitle(oldTitle) || oldTitle, resolvedLocale);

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
    if (entries.length > 0) {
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
        const uOut = Number(compacted.usage?.outputTokens) || 0;
        compactionCostTokens = Math.round(
          uIn
          + resolveCacheReadWeight(compacted.model) * uCache
          + resolveOutputWeight(compacted.model) * uOut,
        );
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

  const inheritedAnnotations = {};
  if (oldConv?.annotations?.pinned === true) {
    inheritedAnnotations.pinned = true;
  }
  if (oldConv?.annotations?.starred === true) {
    inheritedAnnotations.starred = true;
  }
  if (typeof oldConv?.annotations?.conversationGroupId === 'string' && oldConv.annotations.conversationGroupId.trim()) {
    inheritedAnnotations.conversationGroupId = oldConv.annotations.conversationGroupId.trim();
  }
  if (Object.keys(inheritedAnnotations).length > 0 && typeof lsClient.updateConversationAnnotations === 'function') {
    try {
      await lsClient.updateConversationAnnotations(newConversationId, inheritedAnnotations);
    } catch {}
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
  let chapterTitle = '';
  if (txPath) {
    const entries = parseTranscriptEntries(txPath);
    if (entries.length > 0) {
      const metrics = analyzeEntries(entries);
      freezeConversationLedgerMetrics(pluginDataDir, oldId, metrics);
      try {
        const segInfo = appendSegmentToChain({
          pluginDataDir,
          chainId,
          conversationId: oldId,
          contextTokens: metrics.contextTokens,
          entries,
          preservedAssets: assetBackup.files,
          nowIso: new Date().toISOString(),
        });
        if (typeof segInfo?.chapterTitle === 'string') {
          chapterTitle = segInfo.chapterTitle;
        }
      } catch {}
    }
  }
  if (!chapterTitle) {
    const segs = readChainSegments(pluginDataDir, chainId);
    const idx = segs.findIndex((s) => s?.conversationId === oldId);
    if (idx >= 0) {
      const fallbackBase = segs.map((s) => stripContinuationTitle(s?.title || '')).find(Boolean) || '';
      chapterTitle = enrichSegmentMetadata(segs[idx], idx + 1, fallbackBase).chapterTitle;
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
    if (chapterTitle) {
      await lsClient.archiveConversation(oldId, { title: chapterTitle });
    } else {
      await lsClient.archiveConversation(oldId);
    }
  }

  clearPendingCleanup(pluginDataDir, conversationId, {
    oldConversationId: oldId,
    action,
    chainId,
    mentionsHidden: action === 'archive',
    chapterRenamed: action === 'archive' && Boolean(chapterTitle),
  });

  return { ok: true, cleaned: true, oldConversationId: oldId, action, chainId, chapterTitle };
}

function isNotFoundError(err) {
  if (!err) return false;
  if (Number(err.status) === 404) return true;
  if (typeof err.code === 'string' && err.code.toLowerCase() === 'not_found') return true;
  return /not[_ ]?found/i.test(String(err.message || ''));
}

export async function backfillArchivedMentionTags({ pluginDataDir, lsClient } = {}) {
  if (!pluginDataDir || typeof lsClient?.getConversation !== 'function' || typeof lsClient?.archiveConversation !== 'function') {
    return { checked: 0, updated: 0 };
  }
  const state = loadState(pluginDataDir);
  const candidates = [];
  const seen = new Set();
  for (const [id, entry] of Object.entries(state.cleanedUp || {})) {
    if (!isValidConversationId(id) || seen.has(id)) continue;
    if (entry?.action === 'archive' && entry?.mentionsHidden !== true) {
      seen.add(id);
      candidates.push(id);
    }
  }
  for (const [id, entry] of Object.entries(state.handedOff || {})) {
    if (!isValidConversationId(id) || seen.has(id)) continue;
    if (state.cleanedUp?.[id] || entry?.mentionsHidden === true) continue;
    seen.add(id);
    candidates.push(id);
  }
  if (candidates.length === 0) {
    return { checked: 0, updated: 0 };
  }

  let updated = 0;
  const doneIds = [];
  for (const id of candidates) {
    let conv = null;
    try {
      conv = await lsClient.getConversation(id);
    } catch (err) {
      if (isNotFoundError(err)) {
        doneIds.push(id);
      }
      continue;
    }
    if (!conv || !conv.id) {
      doneIds.push(id);
      continue;
    }
    if (conv.annotations?.archived === true) {
      const tags = Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : [];
      if (!tags.includes(HIDDEN_MENTION_TAG)) {
        try {
          await lsClient.archiveConversation(id);
          updated += 1;
        } catch {
          continue;
        }
      }
    }
    doneIds.push(id);
  }

  markArchivedMentionsHidden(pluginDataDir, doneIds);
  return { checked: candidates.length, updated };
}

export async function backfillArchivedChapterTitles({ pluginDataDir, lsClient } = {}) {
  if (!pluginDataDir || typeof lsClient?.getConversation !== 'function' || typeof lsClient?.archiveConversation !== 'function') {
    return { checked: 0, updated: 0 };
  }
  const state = loadState(pluginDataDir);
  const candidates = [];
  for (const [id, entry] of Object.entries(state.cleanedUp || {})) {
    if (!isValidConversationId(id)) continue;
    if (entry?.action === 'archive' && entry?.chapterRenamed !== true) {
      candidates.push({ id, chainId: entry.chainId || state.chains?.[id]?.chainId || id });
    }
  }
  if (candidates.length === 0) {
    return { checked: 0, updated: 0 };
  }

  const chainCache = new Map();
  const getChain = (chainId) => {
    if (!chainCache.has(chainId)) {
      const segs = readChainSegments(pluginDataDir, chainId);
      const fallbackBase = segs.map((s) => stripContinuationTitle(s?.title || '')).find(Boolean) || '';
      chainCache.set(chainId, { segs, fallbackBase });
    }
    return chainCache.get(chainId);
  };

  let updated = 0;
  const doneIds = [];
  for (const { id, chainId } of candidates) {
    let conv = null;
    try {
      conv = await lsClient.getConversation(id);
    } catch (err) {
      if (isNotFoundError(err)) {
        doneIds.push(id);
      }
      continue;
    }
    if (!conv || !conv.id) {
      doneIds.push(id);
      continue;
    }
    if (conv.annotations?.archived === true) {
      const { segs, fallbackBase } = getChain(chainId);
      const idx = segs.findIndex((s) => s?.conversationId === id);
      const convTitle = deriveOldTitle(conv);
      const seg = idx >= 0 ? segs[idx] : { conversationId: id, title: convTitle, items: [] };
      const segNum = idx >= 0 ? idx + 1 : (Number(state.chains?.[id]?.segmentIndex) || 1);
      const meta = enrichSegmentMetadata(seg, segNum, fallbackBase || convTitle);
      const nextTitle = meta.chapterTitle;
      if (nextTitle && conv.annotations?.title !== nextTitle) {
        try {
          await lsClient.archiveConversation(id, { title: nextTitle });
          updated += 1;
        } catch {
          continue;
        }
      }
    }
    doneIds.push(id);
  }

  markArchivedChapterRenamed(pluginDataDir, doneIds);
  return { checked: candidates.length, updated };
}

export function createSidecarServer({
  uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  bridgeToken = randomBytes(32).toString('hex'),
  pluginDataDir = resolvePluginDataDir(process.env),
  lsClient = createConversationClient(),
  env = process.env,
  readMetricsFn = null,
  compactorOptions = {},
  updaterOptions = {},
  desktopCompact = createDesktopCompactDriver(),
  pendingPollIntervalMs = DEFAULT_PENDING_POLL_MS,
} = {}) {
  const cleanupInFlight = new Set();
  const inPlaceCompactInFlight = new Set();
  const pendingTurnEndCompacts = new Map();
  let pendingWatchTimer = null;
  let pendingFlushInFlight = false;
  let updateInFlight = false;
  let modelCache = { accountKey: '', models: [], fetchedAt: 0 };

  async function resolveAvailableModels(accountKey = '') {
    const now = Date.now();
    const key = typeof accountKey === 'string' ? accountKey : '';
    const ttl = modelCache.models.length > 0 ? 60000 : 10000;
    if (modelCache.fetchedAt > 0 && modelCache.accountKey === key && (now - modelCache.fetchedAt) < ttl) {
      return modelCache.models;
    }
    try {
      let models = [];
      if (typeof lsClient?.listAvailableModels === 'function') {
        const res = await lsClient.listAvailableModels();
        if (Array.isArray(res)) models = res;
      } else if (typeof lsClient?.getUserStatus === 'function') {
        const status = await lsClient.getUserStatus();
        models = extractAvailableModels(status);
      }
      modelCache = { accountKey: key, models, fetchedAt: now };
      return models;
    } catch {
      const keep = modelCache.accountKey === key ? modelCache.models : [];
      modelCache = { accountKey: key, models: keep, fetchedAt: now };
      return keep;
    }
  }

  function stopPendingWatch() {
    if (pendingWatchTimer) {
      clearInterval(pendingWatchTimer);
      pendingWatchTimer = null;
    }
  }

  function ensurePendingWatch() {
    if (pendingWatchTimer || pendingTurnEndCompacts.size === 0 || pendingPollIntervalMs <= 0) return;
    pendingWatchTimer = setInterval(() => {
      tryFlushPendingCompacts('').catch(() => {});
    }, pendingPollIntervalMs);
    if (typeof pendingWatchTimer.unref === 'function') {
      pendingWatchTimer.unref();
    }
  }

  function queuePendingTurnEndCompact(entry) {
    if (!entry?.conversationId) return;
    pendingTurnEndCompacts.set(entry.conversationId, entry);
    ensurePendingWatch();
  }

  async function tryFlushPendingCompacts(targetConvId = '') {
    if (pendingFlushInFlight || pendingTurnEndCompacts.size === 0) return;
    pendingFlushInFlight = true;
    try {
      const now = Date.now();
      for (const [id, item] of pendingTurnEndCompacts.entries()) {
        if ((now - item.queuedAt) > PENDING_COMPACT_TTL_MS) {
          pendingTurnEndCompacts.delete(id);
        }
      }
      if (pendingTurnEndCompacts.size === 0) return;

      const config = loadConfig(pluginDataDir);
      if (!config.enabled || !config.nativeCompact || !desktopCompact?.isSupported?.()) {
        pendingTurnEndCompacts.clear();
        return;
      }

      const candidates = targetConvId
        ? (pendingTurnEndCompacts.has(targetConvId) ? [pendingTurnEndCompacts.get(targetConvId)] : [])
        : Array.from(pendingTurnEndCompacts.values());
      if (candidates.length === 0) return;

      let titleRes = null;
      if (!targetConvId && typeof desktopCompact.listActiveTitles === 'function') {
        try {
          titleRes = await desktopCompact.listActiveTitles();
        } catch {
          titleRes = null;
        }
        if (titleRes && !titleRes.ok) return;
      }

      const state = loadState(pluginDataDir);
      const hotLimitTokens = Number(config.hotMaxContextK) * 1000;
      const account = await resolveAccount({ pluginDataDir, env, client: lsClient });
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : 0;

      for (const item of candidates) {
        if (titleRes?.ok && !titleMatchesAnyWindow(item.expectedTitle, titleRes.titles)) {
          continue;
        }

        if (inPlaceCompactInFlight.has(item.conversationId)) {
          continue;
        }
        const compactingAt = Number(state.inPlaceCompacting?.[item.conversationId]) || 0;
        if (compactingAt > 0 && (now - compactingAt) < 180000) {
          continue;
        }

        const safeTxPath = resolveSafeTranscriptPath({
          conversationId: item.conversationId,
          explicitPath: item.transcriptPath || '',
          env,
        });
        const entries = safeTxPath ? parseTranscriptEntries(safeTxPath) : [];
        const metrics = entries.length > 0 ? analyzeEntries(entries, { nowMs: now }) : null;
        if (!metrics || metrics.hasFreshCheckpoint || entries.length > item.baselineEntries) {
          pendingTurnEndCompacts.delete(item.conversationId);
          continue;
        }
        if (hasPendingSentCompact({ state, conversationId: item.conversationId, checkpointCount: metrics.checkpointCount, nowMs: now })) {
          pendingTurnEndCompacts.delete(item.conversationId);
          continue;
        }
        const idleMinutes = resolveAccountIdleMinutes({
          state,
          conversationId: item.conversationId,
          accountKey: account.known ? buildCacheScopeKey(account.key, metrics.lastModel || '') : '',
          transcriptAnchorMs: metrics.lastAssistantTimestampMs,
          coldIdleMinutes: Number(config.coldIdleMinutes),
          nowMs: now,
        });
        if (idleMinutes >= Number(config.coldIdleMinutes) || metrics.contextTokens < hotLimitTokens) {
          pendingTurnEndCompacts.delete(item.conversationId);
          continue;
        }

        let conv = null;
        try {
          conv = await lsClient.getConversation(item.conversationId);
        } catch {}
        if (conv?.state?.runState && conv.state.runState !== 'RUN_STATE_IDLE') {
          continue;
        }
        if (await hasActiveDescendantConversation(lsClient, item.conversationId)) {
          continue;
        }
        const expectedTitle = deriveRawTitle(conv) || item.expectedTitle;

        const pre = await desktopCompact.preflight(expectedTitle);
        if (!pre?.ok || pre.composerEmpty === false) {
          continue;
        }

        pendingTurnEndCompacts.delete(item.conversationId);
        markInPlaceCompacting(pluginDataDir, item.conversationId);
        const launched = desktopCompact.launch({
          conversationId: item.conversationId,
          expectedTitle,
          transcriptPath: safeTxPath || '',
          lsAddress: env.ANTIGRAVITY_LS_ADDRESS || '',
          csrfToken: env.ANTIGRAVITY_CSRF_TOKEN || '',
          currentUserInput: '',
          attachmentPaths: [],
          baselineCheckpointCount: metrics.checkpointCount,
          triggerType: 'hot',
          origin: 'pending_turn_end',
          contextTokens: metrics.contextTokens,
          idleMinutes,
          logPath: join(pluginDataDir, 'desktop-compact.log'),
          bridgeUrl: boundPort > 0 ? `http://${BIND_HOST}:${boundPort}/_internal/in-place-compact-complete` : '',
          bridgeToken,
        }, {
          onExit: () => {
            clearInPlaceCompacting(pluginDataDir, item.conversationId);
          },
        });

        if (!launched?.ok) {
          clearInPlaceCompacting(pluginDataDir, item.conversationId);
          pendingTurnEndCompacts.set(item.conversationId, { ...item, expectedTitle });
          continue;
        }
        break;
      }
    } finally {
      pendingFlushInFlight = false;
      if (pendingTurnEndCompacts.size === 0) {
        stopPendingWatch();
      }
    }
  }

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
        if (pendingTurnEndCompacts.has(convId)) {
          tryFlushPendingCompacts(convId).catch(() => {});
        }
      }

      const config = loadConfig(pluginDataDir);
      const state = loadState(pluginDataDir);
      const locale = detectLocale({
        configLanguage: config.language,
        detectedLocale: state.detectedLocale,
        acceptLanguage: req.headers['accept-language'] || '',
        env,
      });

      let current = {
        hasSession: false,
        contextTokens: 0,
        cacheHitRate: null,
        latestCacheHitRate: null,
        cacheReset: false,
        idleMinutes: 0,
      };
      const account = await resolveAccount({ pluginDataDir, env, client: lsClient });
      let lastModel = '';
      if (convId) {
        const metrics = typeof readMetricsFn === 'function'
          ? readMetricsFn(convId)
          : (() => {
            const p = resolveSafeTranscriptPath({ conversationId: convId, env });
            return p ? analyzeTranscript(p) : null;
          })();
        if (metrics && metrics.plannerStepCount > 0) {
          lastModel = metrics.lastModel || '';
          current = {
            hasSession: true,
            contextTokens: metrics.contextTokens,
            cacheHitRate: metrics.cacheHitRate,
            latestCacheHitRate: metrics.latestCacheHitRate,
            cacheReset: Boolean(metrics.latestCacheReset),
            idleMinutes: resolveAccountIdleMinutes({
              state,
              conversationId: convId,
              accountKey: account.known ? buildCacheScopeKey(account.key, lastModel) : '',
              transcriptAnchorMs: metrics.lastAssistantTimestampMs,
              coldIdleMinutes: Number(config.coldIdleMinutes),
            }),
          };
        }
      }

      const nowMs = Date.now();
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
      const savings = computeSavingsSummary({ pluginDataDir, env, readMetricsFn });
      const compactingAt = convId ? Number(state.inPlaceCompacting?.[convId]) || 0 : 0;
      const inPlaceCompacting = compactingAt > 0 && (nowMs - compactingAt) < 180000;
      const update = readCachedUpdateStatus({
        pluginDataDir,
        ...(updaterOptions.pluginRoot ? { pluginRoot: updaterOptions.pluginRoot } : {}),
      });
      const availableModels = await resolveAvailableModels(account.known ? account.key : '');
      sendJson(res, 200, {
        locale,
        config,
        availableModels,
        current,
        savings,
        update,
        chainPath: chainPath && existsSync(chainPath) ? chainPath : '',
        chainSummary,
        nativeCompactSupported: Boolean(desktopCompact?.isSupported?.()),
        inPlaceCompacting,
        pendingCompact: Boolean(convId && pendingTurnEndCompacts.has(convId)),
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

      const resolveSegTranscript = (segId) => {
        const assetsDir = resolveChainAssetsDir(pluginDataDir, chainId, segId);
        if (assetsDir) {
          const backedUp = join(assetsDir, 'logs', 'transcript.jsonl');
          if (existsSync(backedUp)) return backedUp.replace(/\\/g, '/');
        }
        const live = resolveSafeTranscriptPath({ conversationId: segId, env });
        return live ? live.replace(/\\/g, '/') : '';
      };

      const rawChainSegs = readChainSegments(pluginDataDir, chainId);
      const fallbackBaseTitle = rawChainSegs.map((s) => stripContinuationTitle(s?.title || '')).find(Boolean) || '';

      const priorSegments = rawChainSegs
        .filter((s) => s?.conversationId && s.conversationId !== convId)
        .map((s, idx) => {
          const cleanupAction = state.cleanedUp?.[s.conversationId]?.action || '';
          const status = cleanupAction === 'delete'
            ? 'deleted'
            : (cleanupAction === 'archive' ? 'archived' : 'kept');
          const meta = enrichSegmentMetadata(s, idx + 1, fallbackBaseTitle);
          return {
            index: idx + 1,
            conversationId: s.conversationId,
            title: s.title || '',
            topic: meta.topic,
            chapterTitle: meta.chapterTitle,
            dateKey: meta.dateKey,
            shortDate: meta.shortDate,
            turnCount: meta.turnCount,
            transcriptPath: resolveSegTranscript(s.conversationId),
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
        const curTimeline = extractTimelineItems(curEntries);
        const curMeta = enrichSegmentMetadata(
          {
            segmentIndex: segments.length + 1,
            title: fallbackBaseTitle,
            recordedAt: new Date().toISOString(),
            items: curTimeline,
          },
          segments.length + 1,
          fallbackBaseTitle,
        );
        segments.push({
          index: segments.length + 1,
          conversationId: convId,
          title: fallbackBaseTitle,
          topic: curMeta.topic,
          chapterTitle: curMeta.chapterTitle,
          dateKey: curMeta.dateKey,
          shortDate: curMeta.shortDate,
          turnCount: curMeta.turnCount,
          transcriptPath: curTxPath.replace(/\\/g, '/'),
          triggerType: 'current',
          contextTokens: curMetrics.contextTokens,
          recordedAt: curMeta.endedAt || '',
          isCurrent: true,
          status: 'current',
          items: formatItems(curTimeline),
        });
      }

      const chainMdPath = resolveChainMarkdownPath(pluginDataDir, chainId);
      sendJson(res, 200, {
        ok: true,
        chainId,
        baseTitle: fallbackBaseTitle,
        chainPath: chainMdPath && existsSync(chainMdPath) ? chainMdPath.replace(/\\/g, '/') : '',
        segments,
      });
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

    if (req.method === 'POST' && url.pathname === '/api/update-check') {
      if (!safeTokenEqual(uiToken, extractUiToken(req, url))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const result = await checkForUpdate({
          pluginDataDir,
          force: true,
          ...updaterOptions,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err?.message || 'update check failed' });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/update') {
      if (!safeTokenEqual(uiToken, extractUiToken(req, url))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      if (updateInFlight) {
        sendJson(res, 409, { ok: false, code: 'UPDATE_IN_PROGRESS', error: 'Update already in progress' });
        return;
      }
      updateInFlight = true;
      try {
        const result = await installReleaseUpdate({
          pluginDataDir,
          ...updaterOptions,
        });
        sendJson(res, result.ok ? 200 : 502, result);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err?.message || 'update failed' });
      } finally {
        updateInFlight = false;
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
        if (inPlaceCompactInFlight.has(conversationId)) {
          sendJson(res, 200, { ok: false, fallback: false, queued: false, reason: 'in_place_compacting' });
          return;
        }
        const compactingAt = Number(state.inPlaceCompacting?.[conversationId]) || 0;
        if (compactingAt > 0 && (Date.now() - compactingAt) < 180000) {
          sendJson(res, 200, { ok: false, fallback: false, queued: false, reason: 'in_place_compacting' });
          return;
        }

        const resolvedLocale = detectLocale({
          configLanguage: config.language,
          detectedLocale: normalizeLocale(typeof body.locale === 'string' ? body.locale : '') || state.detectedLocale,
          env,
          textSample: typeof body.currentUserInput === 'string' ? body.currentUserInput : '',
        });

        inPlaceCompactInFlight.add(conversationId);
        try {
          const safeTxPath = resolveSafeTranscriptPath({
            conversationId,
            explicitPath: typeof body.transcriptPath === 'string' ? body.transcriptPath : '',
            env,
          });
          const txEntries = safeTxPath ? parseTranscriptEntries(safeTxPath) : [];
          const baselineCheckpointCount = txEntries.length > 0
            ? analyzeEntries(txEntries).checkpointCount
            : 0;

          if (hasPendingSentCompact({
            state,
            conversationId,
            checkpointCount: baselineCheckpointCount,
            nowMs: Date.now(),
          })) {
            sendJson(res, 200, { ok: false, fallback: false, queued: false, reason: 'compact_already_sent' });
            return;
          }

          if (await hasActiveDescendantConversation(lsClient, conversationId)) {
            sendJson(res, 200, { ok: false, fallback: false, queued: false, reason: 'active_subagent' });
            return;
          }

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
            const queued = Boolean(isTurnEnd && QUEUEABLE_PREFLIGHT_REASONS.has(pre?.reason || ''));
            if (queued) {
              queuePendingTurnEndCompact({
                conversationId,
                expectedTitle,
                transcriptPath: safeTxPath || '',
                contextTokens: Number(body.contextTokens) || 0,
                idleMinutes: Number(body.idleMinutes) || 0,
                locale: resolvedLocale,
                baselineEntries: txEntries.length,
                queuedAt: Date.now(),
              });
            }
            sendJson(res, 200, { ok: false, fallback: true, queued, reason: detail });
            return;
          }
          if (isTurnEnd && pre.composerEmpty === false) {
            queuePendingTurnEndCompact({
              conversationId,
              expectedTitle,
              transcriptPath: safeTxPath || '',
              contextTokens: Number(body.contextTokens) || 0,
              idleMinutes: Number(body.idleMinutes) || 0,
              locale: resolvedLocale,
              baselineEntries: txEntries.length,
              queuedAt: Date.now(),
            });
            sendJson(res, 200, { ok: false, fallback: true, queued: true, reason: 'composer_not_empty' });
            return;
          }

          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : 0;

          pendingTurnEndCompacts.delete(conversationId);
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
              pendingTurnEndCompacts.delete(conversationId);
            },
          });

          if (!launched?.ok) {
            clearInPlaceCompacting(pluginDataDir, conversationId);
            pendingTurnEndCompacts.delete(conversationId);
            sendJson(res, 200, { ok: false, fallback: true, reason: launched?.reason || 'launch_failed' });
            return;
          }

          sendJson(res, 200, {
            ok: true,
            mode: 'in_place',
            pid: launched.pid || 0,
            locale: resolvedLocale,
          });
        } finally {
          inPlaceCompactInFlight.delete(conversationId);
        }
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
        pendingTurnEndCompacts.delete(conversationId);
        if (body.ok === true) {
          clearInPlaceCompactPending(pluginDataDir, conversationId);
          const title = typeof body.title === 'string' ? body.title : '';
          const cpStepIndex = Number.isFinite(Number(body.checkpointStepIndex)) ? Number(body.checkpointStepIndex) : 0;
          let cpCost = 0;
          const cpTxPath = resolveSafeTranscriptPath({ conversationId, env });
          if (cpTxPath) {
            const cpMetrics = analyzeEntries(parseTranscriptEntries(cpTxPath));
            const cp = cpMetrics.checkpoints.find((c) => Number(c.stepIndex) === cpStepIndex);
            if (cp) {
              cpCost = Math.round(
                (Number(cp.inputTokens) || 0)
                + resolveCacheReadWeight(cpMetrics.lastModel) * (Number(cp.cacheReadTokens) || 0)
                + resolveOutputWeight(cpMetrics.lastModel) * (Number(cp.outputTokens) || 0),
              );
            }
          }
          const state = loadState(pluginDataDir);
          const chainId = state.chains?.[conversationId]?.chainId || state.handoffTargets?.[conversationId]?.chainId || '';
          appendLedgerEntry(pluginDataDir, {
            oldConversationId: conversationId,
            newConversationId: conversationId,
            chainId,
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
          if (body.origin !== 'post_invocation') {
            markPendingCompactNotice(pluginDataDir, conversationId, {
              triggerType: body.triggerType === 'cold' ? 'cold' : 'hot',
              contextTokens: Number(body.oldContextTokens) || 0,
              idleMinutes: Number(body.idleMinutes) || 0,
            });
          }
        } else if (body.reason === 'compact_not_started' || body.reason === 'compact_timeout') {
          markInPlaceCompactPending(pluginDataDir, conversationId, {
            baselineCheckpointCount: Number(body.baselineCheckpointCount) || 0,
          });
        }
        sendJson(res, 200, { ok: true });
      } catch (err) {
        const status = err.statusCode || 502;
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/_internal/account') {
      if (!safeTokenEqual(bridgeToken, extractBridgeToken(req))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const account = await resolveAccount({ pluginDataDir, env, client: lsClient });
      sendJson(res, 200, account);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/_internal/quota-sample') {
      if (!safeTokenEqual(bridgeToken, extractBridgeToken(req))) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const body = await readBodyJson(req, MAX_CONFIG_BODY_BYTES);
        const account = await resolveAccount({ pluginDataDir, env, client: lsClient });
        if (!account.known) {
          sendJson(res, 200, { recorded: false, flushedCount: 0 });
          return;
        }
        const out = await sampleQuotaBestEffort({
          pluginDataDir,
          accountKey: account.key,
          client: lsClient,
          conversationId: typeof body.conversationId === 'string' ? body.conversationId.trim() : '',
          model: typeof body.model === 'string' ? body.model.trim() : '',
          totals: body.totals && typeof body.totals === 'object' ? body.totals : null,
          modelTotals: body.modelTotals && typeof body.modelTotals === 'object' ? body.modelTotals : null,
          firstUsageTimestampMs: Number(body.firstUsageTimestampMs) || 0,
        });
        sendJson(res, 200, out);
      } catch {
        sendJson(res, 200, { recorded: false, flushedCount: 0 });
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

  server.on('close', stopPendingWatch);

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
  updaterOptions = {},
  desktopCompact = createDesktopCompactDriver(),
  pendingPollIntervalMs = DEFAULT_PENDING_POLL_MS,
  registerSignals = true,
} = {}) {
  const { server, bridgeToken } = createSidecarServer({
    uiToken,
    pluginDataDir,
    lsClient,
    env,
    readMetricsFn,
    compactorOptions,
    updaterOptions,
    desktopCompact,
    pendingPollIntervalMs,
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

      backfillArchivedMentionTags({ pluginDataDir, lsClient })
        .then(() => backfillArchivedChapterTitles({ pluginDataDir, lsClient }))
        .catch(() => {});

      const shouldAutoCheck = updaterOptions.autoCheck !== undefined
        ? Boolean(updaterOptions.autoCheck)
        : Boolean(registerSignals);
      if (shouldAutoCheck && loadConfig(pluginDataDir).checkUpdates) {
        checkForUpdate({ pluginDataDir, force: false, ...updaterOptions }).catch(() => {});
      }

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
