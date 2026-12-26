import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { loadConfig, saveConfig } from './config.mjs';
import { buildContinuationPrompt } from './handoff.mjs';
import { detectLocale, formatTitleCont, normalizeLocale } from './i18n.mjs';
import { appendLedgerEntry, computeSavingsSummary, loadState, recordHandoffState, saveDetectedLocale } from './ledger.mjs';
import { createConversationClient } from './ls_client.mjs';
import { isValidConversationId, readJsonSafe, resolvePluginDataDir, resolveSafeTranscriptPath, writeJsonAtomic } from './paths.mjs';
import { analyzeTranscript } from './transcript.mjs';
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

function deriveOldTitle(conv) {
  const explicit = typeof conv?.annotations?.title === 'string' ? conv.annotations.title.trim() : '';
  if (explicit) return explicit;
  const summary = typeof conv?.state?.summary === 'string' ? conv.state.summary.replace(/\s+/g, ' ').trim() : '';
  if (!summary) return '';
  return summary.length > 48 ? `${summary.slice(0, 48).trim()}...` : summary;
}

export function createSidecarServer({
  uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  bridgeToken = randomBytes(32).toString('hex'),
  pluginDataDir = resolvePluginDataDir(process.env),
  lsClient = createConversationClient(),
  env = process.env,
  readMetricsFn = null,
} = {}) {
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

      const savings = computeSavingsSummary({ pluginDataDir, env, readMetricsFn });
      sendJson(res, 200, { locale, config, current, savings });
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
        const config = loadConfig(pluginDataDir);
        const state = loadState(pluginDataDir);
        const locale = detectLocale({
          configLanguage: config.language,
          detectedLocale: normalizeLocale(body.locale) || state.detectedLocale,
          env,
          textSample: body.currentUserInput || '',
        });

        let oldConv = null;
        try {
          oldConv = await lsClient.getConversation(oldConversationId);
        } catch {}

        const projectId = typeof oldConv?.metadata?.projectId === 'string' ? oldConv.metadata.projectId : '';
        const environmentId = typeof oldConv?.metadata?.environmentId === 'string' ? oldConv.metadata.environmentId : '';
        const oldTitle = deriveOldTitle(oldConv);
        const newTitle = formatTitleCont(oldTitle, locale);
        const prompt = buildContinuationPrompt({
          handoffPath: body.handoffPath || '',
          oldConversationId,
          oldTitle,
          currentUserInput: body.currentUserInput || '',
        });

        const created = await lsClient.createConversation({
          projectId,
          environmentId,
          title: newTitle,
          model: typeof body.model === 'string' ? body.model : '',
          tags: ['dynamic-context-handoff'],
          prompt,
        });
        const newConversationId = typeof created?.id === 'string' ? created.id : '';
        if (!newConversationId) {
          sendJson(res, 502, { error: 'CreateConversation returned no conversation id' });
          return;
        }

        const nowMs = Date.now();
        appendLedgerEntry(pluginDataDir, {
          oldConversationId,
          newConversationId,
          triggerType: body.triggerType === 'cold' ? 'cold' : 'hot',
          oldContextTokens: Number(body.contextTokens) || 0,
          idleMinutes: Number(body.idleMinutes) || 0,
          oldTitle,
          newTitle,
          createdAt: nowMs,
        });
        recordHandoffState(pluginDataDir, { oldConversationId, newConversationId, nowMs });

        sendJson(res, 200, { ok: true, newConversationId, oldTitle, newTitle, locale });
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
  registerSignals = true,
} = {}) {
  const { server, bridgeToken } = createSidecarServer({
    uiToken,
    pluginDataDir,
    lsClient,
    env,
    readMetricsFn,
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
