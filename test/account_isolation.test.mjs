import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveAccount, resolveAccountAnchor } from '../src/account.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { loadState, recordAccountTurn, saveAccountIdentity } from '../src/ledger.mjs';
import { evaluateHandoff, evaluateStopCompact } from '../src/policy.mjs';

const CONV = '11111111-2222-3333-4444-555555555555';
const A = 'a@example.com';
const B = 'b@example.com';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'agy-account-'));
}

function fakeClient({ auth, users, authError = null, userError = null }) {
  const calls = { auth: 0, user: 0 };
  return {
    calls,
    async getAuthStatus() {
      calls.auth += 1;
      if (authError) throw authError;
      return auth;
    },
    async getUserStatus() {
      calls.user += 1;
      if (userError) throw userError;
      return users.shift();
    },
  };
}

test('account: resolves email once per session generation and re-resolves on switch', async () => {
  const dir = makeTempDir();
  try {
    const client = fakeClient({
      auth: { hasValidAuth: true, sessionGeneration: '1' },
      users: [{ email: 'A@Example.com' }, { email: B }],
    });

    const first = await resolveAccount({ pluginDataDir: dir, client });
    assert.equal(first.key, A);
    assert.equal(first.known, true);
    assert.equal(client.calls.user, 1);

    const again = await resolveAccount({ pluginDataDir: dir, client });
    assert.equal(again.key, A);
    assert.equal(client.calls.user, 1);
    assert.equal(client.calls.auth, 2);

    client.getAuthStatus = async () => {
      client.calls.auth += 1;
      return { hasValidAuth: true, sessionGeneration: '2' };
    };
    const switched = await resolveAccount({ pluginDataDir: dir, client });
    assert.equal(switched.key, B);
    assert.equal(client.calls.user, 2);
    assert.equal(loadState(dir).account.email, B);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('account: re-resolves email after LS restart even when sessionGeneration resets to 1', async () => {
  const dir = makeTempDir();
  try {
    const client = fakeClient({
      auth: { hasValidAuth: true, sessionGeneration: '1' },
      users: [{ email: A }, { email: B }],
    });

    const beforeRestart = await resolveAccount({
      pluginDataDir: dir,
      client,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41001', ANTIGRAVITY_CSRF_TOKEN: 'tok-1' },
    });
    assert.equal(beforeRestart.key, A);
    assert.equal(client.calls.user, 1);

    const sameInstance = await resolveAccount({
      pluginDataDir: dir,
      client,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41001', ANTIGRAVITY_CSRF_TOKEN: 'tok-1' },
    });
    assert.equal(sameInstance.key, A);
    assert.equal(client.calls.user, 1);

    const afterRestart = await resolveAccount({
      pluginDataDir: dir,
      client,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42002', ANTIGRAVITY_CSRF_TOKEN: 'tok-2' },
    });
    assert.equal(afterRestart.key, B);
    assert.equal(afterRestart.known, true);
    assert.equal(client.calls.user, 2);
    assert.equal(loadState(dir).account.email, B);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('account: signed out yields no key, and transport failure keeps the last known account', async () => {
  const dir = makeTempDir();
  try {
    saveAccountIdentity(dir, { email: A, sessionGeneration: '1' });

    const signedOut = await resolveAccount({
      pluginDataDir: dir,
      client: fakeClient({ auth: { hasValidAuth: false }, users: [] }),
    });
    assert.equal(signedOut.key, '');
    assert.equal(signedOut.known, false);

    const broken = await resolveAccount({
      pluginDataDir: dir,
      client: fakeClient({ auth: null, users: [], authError: new Error('econnrefused') }),
    });
    assert.equal(broken.key, A);
    assert.equal(broken.known, false);

    const noCreds = await resolveAccount({ pluginDataDir: dir, env: {} });
    assert.equal(noCreds.key, A);
    assert.equal(noCreds.known, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('account: anchor falls back to transcript before any turn is observed', () => {
  const dir = makeTempDir();
  try {
    const transcriptAnchorMs = 1000;
    const bootstrap = resolveAccountAnchor({
      state: loadState(dir),
      conversationId: CONV,
      accountKey: A,
      transcriptAnchorMs,
    });
    assert.deepEqual(bootstrap, { anchorMs: transcriptAnchorMs, cacheCold: false });

    const unknownAccount = resolveAccountAnchor({
      state: { accountTurns: { [CONV]: { [A]: 5000 } } },
      conversationId: CONV,
      accountKey: '',
      transcriptAnchorMs,
    });
    assert.deepEqual(unknownAccount, { anchorMs: transcriptAnchorMs, cacheCold: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('account: A -> B -> A keeps each account on its own clock', () => {
  const dir = makeTempDir();
  try {
    const aTurn = Date.parse('2026-12-27T10:00:00Z');
    const bTurn = Date.parse('2026-12-27T10:58:00Z');

    recordAccountTurn(dir, { conversationId: CONV, accountKey: A, timestampMs: aTurn });
    let state = loadState(dir);
    assert.deepEqual(
      resolveAccountAnchor({ state, conversationId: CONV, accountKey: A, transcriptAnchorMs: bTurn }),
      { anchorMs: aTurn, cacheCold: false },
    );

    const freshB = resolveAccountAnchor({ state, conversationId: CONV, accountKey: B, transcriptAnchorMs: bTurn });
    assert.equal(freshB.cacheCold, true);
    assert.equal(freshB.anchorMs, 0);

    recordAccountTurn(dir, { conversationId: CONV, accountKey: B, timestampMs: bTurn });
    state = loadState(dir);
    assert.deepEqual(
      resolveAccountAnchor({ state, conversationId: CONV, accountKey: A, transcriptAnchorMs: bTurn }),
      { anchorMs: aTurn, cacheCold: false },
    );
    assert.deepEqual(
      resolveAccountAnchor({ state, conversationId: CONV, accountKey: B, transcriptAnchorMs: bTurn }),
      { anchorMs: bTurn, cacheCold: false },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('account: turn recording is monotonic per account and ignores empty keys', () => {
  const dir = makeTempDir();
  try {
    recordAccountTurn(dir, { conversationId: CONV, accountKey: A, timestampMs: 5000 });
    recordAccountTurn(dir, { conversationId: CONV, accountKey: A, timestampMs: 3000 });
    recordAccountTurn(dir, { conversationId: CONV, accountKey: '', timestampMs: 9000 });
    recordAccountTurn(dir, { conversationId: CONV, accountKey: B, timestampMs: 0 });
    const turns = loadState(dir).accountTurns[CONV];
    assert.deepEqual(turns, { [A]: 5000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('policy: switching to a fresh account is cold even when the transcript looks hot', () => {
  const nowMs = Date.parse('2026-12-27T11:00:00Z');
  const recentTranscriptMs = nowMs - 2 * 60000;
  const base = {
    conversationId: CONV,
    invocationNum: 0,
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 5, contextTokens: 200000, lastAssistantTimestampMs: recentTranscriptMs },
    state: {},
    nowMs,
  };

  const legacy = evaluateHandoff(base);
  assert.equal(legacy.shouldHandoff, false);
  assert.equal(legacy.reason, 'below_threshold');

  const switched = evaluateHandoff({ ...base, accountAnchorMs: 0, accountCacheCold: true });
  assert.equal(switched.shouldHandoff, true);
  assert.equal(switched.triggerType, 'cold');
  assert.ok(switched.idleMinutes >= DEFAULT_CONFIG.coldIdleMinutes);

  const hotContext = evaluateHandoff({
    ...base,
    metrics: { ...base.metrics, contextTokens: 350000 },
    accountAnchorMs: 0,
    accountCacheCold: true,
  });
  assert.equal(hotContext.triggerType, 'cold');
});

test('policy: returning to an account past its own TTL is cold despite a recent foreign reply', () => {
  const nowMs = Date.parse('2026-12-27T11:00:00Z');
  const base = {
    conversationId: CONV,
    invocationNum: 0,
    config: DEFAULT_CONFIG,
    metrics: { plannerStepCount: 5, contextTokens: 200000, lastAssistantTimestampMs: nowMs - 2 * 60000 },
    state: {},
    nowMs,
  };

  assert.equal(evaluateHandoff(base).shouldHandoff, false);

  const backToA = evaluateHandoff({ ...base, accountAnchorMs: nowMs - 60 * 60000 });
  assert.equal(backToA.shouldHandoff, true);
  assert.equal(backToA.triggerType, 'cold');
  assert.ok(Math.round(backToA.idleMinutes) === 60);

  const stillWarm = evaluateHandoff({ ...base, accountAnchorMs: nowMs - 10 * 60000 });
  assert.equal(stillWarm.shouldHandoff, false);
  assert.equal(stillWarm.reason, 'below_threshold');
  assert.ok(Math.round(stillWarm.idleMinutes) === 10);
});

test('policy: stop compact refuses in-place work when the active account has no cache', () => {
  const nowMs = Date.parse('2026-12-27T11:00:00Z');
  const base = {
    conversationId: CONV,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    config: DEFAULT_CONFIG,
    metrics: {
      plannerStepCount: 4,
      contextTokens: 350000,
      lastAssistantTimestampMs: nowMs - 2 * 60000,
      hasFreshCheckpoint: false,
    },
    state: {},
    nowMs,
  };

  assert.equal(evaluateStopCompact(base).shouldCompact, true);

  const switched = evaluateStopCompact({ ...base, accountAnchorMs: 0, accountCacheCold: true });
  assert.equal(switched.shouldCompact, false);
  assert.equal(switched.reason, 'cold_cache');

  const ownWarm = evaluateStopCompact({ ...base, accountAnchorMs: nowMs - 5 * 60000 });
  assert.equal(ownWarm.shouldCompact, true);
});