import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildCacheScopeKey, resolveAccountAnchor, resolveScopeModel } from '../src/account.mjs';
import { saveConfig } from '../src/config.mjs';
import { runPreInvocationHook } from '../src/hook.mjs';
import { loadState, recordAccountTurn, saveAccountIdentity } from '../src/ledger.mjs';
import { runPostInvocationHook } from '../src/post_hook.mjs';
import { startSidecar } from '../src/sidecar.mjs';
import { runStopHook } from '../src/stop_hook.mjs';

const CONV = 'aaaaaaaa-1111-2222-3333-444444444444';
const SUB = 'bbbbbbbb-1111-2222-3333-444444444444';
const A = 'a@example.com';
const B = 'b@example.com';
const MODEL_NEON = 'gemini-4-neon-high';
const MODEL_HELIUM = 'gemini-helium-high';
const A_NEON = `${A}::${MODEL_NEON}`;
const B_NEON = `${B}::${MODEL_NEON}`;
const LS_SERVICE = '/exa.language_server_pb.LanguageServerService/';

function setup({ nativeCompact = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-wiring-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  mkdirSync(appData, { recursive: true });
  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
    ANTIGRAVITY_CSRF_TOKEN: 'test-token',
  };
  saveConfig(pluginData, { nativeCompact, compactionModel: 'local', oldSessionAction: 'keep' });
  return { root, appData, pluginData, env };
}

function writeTranscript(appData, convId, tsMs) {
  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript.jsonl');
  const tsIso = new Date(tsMs).toISOString();
  writeFileSync(filePath, `${[
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: tsIso,
      content: '<USER_REQUEST>\nRefactor layout\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: tsIso,
      model: 'gemini-4-neon-high',
      input_tokens: 12000,
      cache_read_tokens: 315000,
      output_tokens: 300,
    }),
  ].join('\n')}\n`, 'utf-8');
  return filePath;
}

function lsFetch(session) {
  return async (url, opts) => {
    const u = String(url);
    if (u.includes(`${LS_SERVICE}GetAuthStatus`)) {
      if (session.authFails) throw new Error('econnrefused');
      return new Response(JSON.stringify({
        authResult: { hasValidAuth: true, sessionGeneration: session.generation },
      }), { status: 200 });
    }
    if (u.includes(`${LS_SERVICE}GetUserStatus`)) {
      return new Response(JSON.stringify({ userStatus: { email: session.email } }), { status: 200 });
    }
    return globalThis.fetch(url, opts);
  };
}

function postPayload(convId, transcriptPath, rootConversationId = convId) {
  return { conversationId: convId, rootConversationId, transcriptPath };
}

test('wiring: LS failure must not attribute a reply to the stale cached account', async () => {
  const { root, appData, pluginData, env } = setup();
  try {
    const t1 = Date.parse('2026-12-27T10:00:00Z');
    const t2 = Date.parse('2026-12-27T10:30:00Z');
    saveAccountIdentity(pluginData, { email: A, sessionGeneration: '1' });
    recordAccountTurn(pluginData, { conversationId: CONV, accountKey: A_NEON, timestampMs: t1 });
    const txPath = writeTranscript(appData, CONV, t2);

    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, txPath),
      env,
      fetchImpl: lsFetch({ authFails: true }),
      nowMs: t2,
    });

    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: a turn with no new reply must not warm up the freshly switched account', async () => {
  const { root, appData, pluginData, env } = setup();
  try {
    const t1 = Date.parse('2026-12-27T10:00:00Z');
    saveAccountIdentity(pluginData, { email: A, sessionGeneration: '1' });
    recordAccountTurn(pluginData, { conversationId: CONV, accountKey: A_NEON, timestampMs: t1 });
    const txPath = writeTranscript(appData, CONV, t1);

    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, txPath),
      env,
      fetchImpl: lsFetch({ generation: '2', email: B }),
      nowMs: t1 + 60000,
    });

    const state = loadState(pluginData);
    assert.deepEqual(state.accountTurns[CONV], { [A_NEON]: t1 });
    assert.deepEqual(
      resolveAccountAnchor({ state, conversationId: CONV, accountKey: B_NEON, transcriptAnchorMs: t1 }),
      { anchorMs: 0, cacheCold: true },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: subagent turns are never recorded against the account', async () => {
  const { root, appData, pluginData, env } = setup();
  try {
    const t1 = Date.parse('2026-12-27T10:00:00Z');
    const subTx = writeTranscript(appData, SUB, t1);
    const fetchImpl = lsFetch({ generation: '1', email: A });

    await runPostInvocationHook({
      stdinPayload: postPayload(SUB, subTx, CONV),
      env,
      fetchImpl,
      nowMs: t1,
    });
    await runStopHook({
      stdinPayload: { ...postPayload(SUB, subTx, CONV), terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      env,
      fetchImpl,
      nowMs: t1,
    });

    assert.equal(loadState(pluginData).accountTurns[SUB], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: A -> B -> A records each advancing reply to the account that produced it', async () => {
  const { root, appData, pluginData, env } = setup();
  try {
    const t1 = Date.parse('2026-12-27T10:00:00Z');
    const t2 = Date.parse('2026-12-27T10:20:00Z');
    const t3 = Date.parse('2026-12-27T10:40:00Z');

    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, writeTranscript(appData, CONV, t1)),
      env,
      fetchImpl: lsFetch({ generation: '1', email: A }),
      nowMs: t1,
    });
    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t1 });

    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, writeTranscript(appData, CONV, t2)),
      env,
      fetchImpl: lsFetch({ generation: '2', email: B }),
      nowMs: t2,
    });
    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t1, [B_NEON]: t2 });

    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, writeTranscript(appData, CONV, t3)),
      env,
      fetchImpl: lsFetch({ generation: '3', email: A }),
      nowMs: t3,
    });
    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t3, [B_NEON]: t2 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: recording still happens when native compact is disabled', async () => {
  const { root, appData, pluginData, env } = setup({ nativeCompact: false });
  try {
    const t1 = Date.parse('2026-12-27T10:00:00Z');
    const out = await runPostInvocationHook({
      stdinPayload: postPayload(CONV, writeTranscript(appData, CONV, t1)),
      env,
      fetchImpl: lsFetch({ generation: '1', email: A }),
      nowMs: t1,
    });
    assert.deepEqual(out, {});
    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: queued turn-end compact is dropped after switching to an account with no cache', async () => {
  const { root, appData, pluginData, env } = setup({ nativeCompact: true });
  const launched = [];
  let titles = { ok: true, titles: ['Other Conversation'] };
  let preflight = { ok: false, reason: 'conversation_mismatch', windowTitle: 'Other Conversation' };
  const session = { generation: '1', email: A };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-wiring-tok',
    pluginDataDir: pluginData,
    env,
    lsClient: {
      async getAuthStatus() {
        return { hasValidAuth: true, sessionGeneration: session.generation };
      },
      async getUserStatus() {
        return { email: session.email };
      },
      async getConversation(id) {
        return { id, annotations: { title: 'Live Task' }, state: { runState: 'RUN_STATE_IDLE' } };
      },
    },
    desktopCompact: {
      isSupported: () => true,
      listActiveTitles: async () => titles,
      preflight: async () => preflight,
      launch: (job) => {
        launched.push(job);
        return { ok: true, pid: 1 };
      },
    },
    pendingPollIntervalMs: 30,
    registerSignals: false,
  });

  try {
    const t1 = Date.now() - 10000;
    const txPath = writeTranscript(appData, CONV, t1);

    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, txPath),
      env,
      fetchImpl: lsFetch(session),
      nowMs: Date.now(),
    });
    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t1 });
    assert.equal(launched.length, 0);

    session.generation = '2';
    session.email = B;
    titles = { ok: true, titles: ['Live Task'] };
    preflight = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(launched.length, 0);
    assert.deepEqual(loadState(pluginData).accountTurns[CONV], { [A_NEON]: t1 });
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: LS failure falls back to transcript global clock on read paths', async () => {
  const { root, appData, pluginData, env } = setup({ nativeCompact: false });
  const tOld = Date.now() - 60 * 60000;
  const tRecent = Date.now() - 2 * 60000;
  saveAccountIdentity(pluginData, { email: A, sessionGeneration: '1' });
  recordAccountTurn(pluginData, { conversationId: CONV, accountKey: A_NEON, timestampMs: tOld });

  const logsDir = join(appData, 'brain', CONV, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const txPath = join(logsDir, 'transcript.jsonl');
  const tsIso = new Date(tRecent).toISOString();
  writeFileSync(txPath, `${[
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: tsIso,
      content: '<USER_REQUEST>\nCheck fallback\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: tsIso,
      model: 'gemini-4-neon-high',
      input_tokens: 10000,
      cache_read_tokens: 190000,
      output_tokens: 200,
    }),
  ].join('\n')}\n`, 'utf-8');

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-fallback-tok',
    pluginDataDir: pluginData,
    env,
    lsClient: {
      async getAuthStatus() {
        throw new Error('econnrefused');
      },
      async getUserStatus() {
        throw new Error('econnrefused');
      },
    },
    pendingPollIntervalMs: 0,
    registerSignals: false,
  });

  try {
    const hookOut = await runPreInvocationHook({
      stdinPayload: {
        conversationId: CONV,
        rootConversationId: CONV,
        invocationNum: 0,
        lastUserInput: 'continue',
        transcriptPath: txPath,
      },
      env,
      fetchImpl: lsFetch({ authFails: true }),
      nowMs: Date.now(),
      nativeCompactSupported: false,
    });
    assert.deepEqual(hookOut, {});

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/state?conversationId=${CONV}`, {
      headers: { 'X-Sidecar-Token': 'ui-fallback-tok' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.current.idleMinutes < 10);
    assert.equal(typeof body.current.latestCacheHitRate, 'number');
    assert.equal(body.current.cacheReset, false);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('wiring: hook without LS env resolves account through sidecar bridge and isolates model scopes', async () => {
  const { root, appData, pluginData, env } = setup({ nativeCompact: false });
  const hookEnv = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
  };
  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-bridge-tok',
    pluginDataDir: pluginData,
    env,
    lsClient: {
      async getAuthStatus() {
        return { hasValidAuth: true, sessionGeneration: '' };
      },
      async getUserStatus() {
        return { email: A };
      },
    },
    pendingPollIntervalMs: 0,
    registerSignals: false,
  });

  try {
    const t1 = Date.parse('2026-12-27T10:00:00Z');
    await runPostInvocationHook({
      stdinPayload: postPayload(CONV, writeTranscript(appData, CONV, t1)),
      env: hookEnv,
      nowMs: t1,
    });
    const state = loadState(pluginData);
    assert.deepEqual(state.accountTurns[CONV], { [A_NEON]: t1 });

    assert.equal(
      resolveScopeModel({ stdinModelName: 'Gemini Neon (High)', lastTranscriptModel: MODEL_NEON }),
      MODEL_NEON,
    );
    assert.equal(
      resolveScopeModel({ stdinModelName: MODEL_HELIUM, lastTranscriptModel: MODEL_NEON }),
      MODEL_HELIUM,
    );
    assert.deepEqual(
      resolveAccountAnchor({
        state,
        conversationId: CONV,
        accountKey: buildCacheScopeKey(A, MODEL_HELIUM),
        transcriptAnchorMs: t1,
      }),
      { anchorMs: 0, cacheCold: true },
    );
    assert.deepEqual(
      resolveAccountAnchor({
        state,
        conversationId: CONV,
        accountKey: buildCacheScopeKey(A, MODEL_NEON),
        transcriptAnchorMs: t1,
      }),
      { anchorMs: t1, cacheCold: false },
    );
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});