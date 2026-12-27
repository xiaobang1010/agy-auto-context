import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { loadConfig, saveConfig } from '../src/config.mjs';
import { launchNativeCompact } from '../src/desktop_compact.mjs';
import { runPreInvocationHook } from '../src/hook.mjs';
import { loadState } from '../src/ledger.mjs';
import { runPostInvocationHook } from '../src/post_hook.mjs';
import { bridgeInfoPath, startSidecar } from '../src/sidecar.mjs';
import { runStopHook } from '../src/stop_hook.mjs';

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function writeSampleTranscript(appDataDir, convId, { contextInput = 312000, cacheRead = 0, tsIso, model = 'gemini-4-neon-high' }) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript.jsonl');
  const lines = [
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
      model,
      input_tokens: contextInput,
      cache_read_tokens: cacheRead,
      output_tokens: 300,
      response: 'Updated layout components.',
    }),
  ];
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf-8');
  return filePath;
}

test('sidecar: enforces dual-token auth, SafeContentFrame HTML, locale sync, and clean shutdown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-sidecar-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '11111111-1111-1111-1111-111111111111';
  const uiToken = 'ui-secret-token-123456';
  const tsIso = new Date(Date.now() - 8 * 60000).toISOString();
  writeSampleTranscript(appData, convId, { contextInput: 12000, cacheRead: 180000, tsIso });

  const createCalls = [];
  const archiveCalls = [];
  const deleteCalls = [];
  const mockLsClient = {
    async getConversation(id) {
      if (id === '99999999-9999-9999-9999-999999999999') {
        return { id, state: { runState: 'RUN_STATE_IDLE' } };
      }
      return {
        id,
        metadata: { projectId: 'proj-1', environmentId: 'env-1' },
        annotations: { title: 'DarwinADE 桌面壳' },
      };
    },
    async createConversation(payload) {
      createCalls.push(payload);
      if (Array.isArray(payload.tags) && payload.tags.includes('dynamic-context-summarizer')) {
        return { id: '99999999-9999-9999-9999-999999999999' };
      }
      return { id: '22222222-2222-2222-2222-222222222222' };
    },
    async archiveConversation(id) {
      archiveCalls.push(id);
      return {};
    },
    async deleteConversation(id) {
      deleteCalls.push(id);
      return {};
    },
  };

  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
  const handle = await startSidecar({
    port: 0,
    uiToken,
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    compactorOptions: {
      pollIntervalMs: 10,
      timeoutMs: 2000,
      readHelperReplyFn: () => ({
        text: '## 1. Core Goal & User Requirements\nRefactor layout components cleanly with full context preserved across sessions.',
        usage: { inputTokens: 8000 },
      }),
    },
    registerSignals: false,
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;
    assert.equal(existsSync(bridgeInfoPath(pluginData)), true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.equal(html.includes('tailwindcss'), false);
    assert.equal(html.includes('cdn.'), false);
    assert.equal(html.includes('__ANTIGRAVITY_SIDECAR_CONFIG__'), true);
    assert.equal(html.includes('__ANTIGRAVITY_SIDECAR_SEARCH__'), true);
    assert.equal(html.includes('visibilitychange'), true);
    assert.equal(html.includes('beforeunload'), true);
    assert.equal(html.includes('agy-auto-context'), false);
    assert.equal(html.includes('上下文省流'), false);
    assert.equal(html.includes('阈值设置'), false);
    assert.equal(EMOJI_RE.test(html), false);

    assert.equal((await fetch(`${base}/api/state?conversationId=${convId}`)).status, 401);
    assert.equal((await fetch(`${base}/api/state?conversationId=${convId}`, {
      headers: { 'X-Sidecar-Token': handle.bridgeToken },
    })).status, 401);

    const stateRes = await fetch(`${base}/api/state?conversationId=${convId}&locale=zh-CN`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.locale, 'zh-CN');
    assert.equal(stateJson.current.hasSession, true);
    assert.equal(stateJson.current.contextTokens, 192000);
    assert.equal(stateJson.savings.hasData, false);
    assert.equal(loadState(pluginData).detectedLocale, 'zh-CN');
    assert.equal(loadConfig(pluginData).language, 'auto');

    assert.equal((await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': handle.bridgeToken },
      body: JSON.stringify({ hotMaxContextK: 250 }),
    })).status, 401);

    const badCfg = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': uiToken },
      body: JSON.stringify({ hotMaxContextK: 120, coldMinContextK: 150 }),
    });
    assert.equal(badCfg.status, 400);
    assert.equal((await badCfg.json()).code, 'INVALID_RANGE');

    const okCfg = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': uiToken },
      body: JSON.stringify({ hotMaxContextK: 280, coldIdleMinutes: 40, coldMinContextK: 110 }),
    });
    assert.equal(okCfg.status, 200);
    assert.equal(loadConfig(pluginData).hotMaxContextK, 280);

    assert.equal((await fetch(`${base}/_internal/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': uiToken },
      body: JSON.stringify({ oldConversationId: convId }),
    })).status, 401);

    const handoffRes = await fetch(`${base}/_internal/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': handle.bridgeToken },
      body: JSON.stringify({
        oldConversationId: convId,
        triggerType: 'hot',
        contextTokens: 312000,
        idleMinutes: 5,
        model: 'gemini-4-neon-high',
        handoffPath: join(pluginData, 'handoffs', `${convId}.md`),
        currentUserInput: 'Continue refactoring',
        locale: 'zh-CN',
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffData = await handoffRes.json();
    assert.equal(handoffData.newConversationId, '22222222-2222-2222-2222-222222222222');
    assert.equal(handoffData.newTitle, 'DarwinADE 桌面壳（续）');
    assert.equal(handoffData.summaryMode, 'llm:gemini-4-neon-high');
    assert.equal(existsSync(handoffData.chainPath), true);
    const handoffText = readFileSync(handoffData.handoffPath, 'utf-8');
    assert.ok(handoffText.includes('# Resuming from a compaction'));
    assert.ok(handoffText.includes('# User Requests'));
    assert.ok(handoffText.includes('# Conversation Logs'));
    assert.ok(handoffText.includes('Refactor layout components cleanly'));
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0].projectId, undefined);
    assert.equal(createCalls[0].model, 'gemini-4-neon-high');
    assert.equal(createCalls[1].projectId, 'proj-1');
    assert.equal(createCalls[1].environmentId, 'env-1');
    assert.equal(createCalls[1].model, 'gemini-4-neon-high');
    assert.deepEqual(deleteCalls, ['99999999-9999-9999-9999-999999999999']);

    const newStateRes = await fetch(`${base}/api/state?conversationId=22222222-2222-2222-2222-222222222222`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(newStateRes.status, 200);
    const newStateJson = await newStateRes.json();
    assert.equal(newStateJson.chainPath, handoffData.chainPath);
    assert.equal(newStateJson.chainSummary.hasHistory, true);
    assert.equal(newStateJson.chainSummary.segmentCount, 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(archiveCalls, [convId]);
    assert.deepEqual(deleteCalls, ['99999999-9999-9999-9999-999999999999']);
    assert.equal(existsSync(handoffData.chainPath), true);
    assert.equal(loadState(pluginData).pendingCleanup['22222222-2222-2222-2222-222222222222'], undefined);

    assert.equal((await fetch(`${base}/api/chain?conversationId=22222222-2222-2222-2222-222222222222`)).status, 401);
    const chainRes = await fetch(`${base}/api/chain?conversationId=22222222-2222-2222-2222-222222222222`, {
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(chainRes.status, 200);
    const chainJson = await chainRes.json();
    assert.equal(chainJson.ok, true);
    assert.equal(chainJson.segments.length, 1);
    assert.equal(chainJson.segments[0].conversationId, convId);
    assert.equal(chainJson.segments[0].status, 'archived');

    const navFirst = await runPreInvocationHook({
      stdinPayload: {
        conversationId: '22222222-2222-2222-2222-222222222222',
        rootConversationId: '22222222-2222-2222-2222-222222222222',
        invocationNum: 0,
        lastUserInput: `@[conversation:"DarwinADE 桌面壳"]\nConversation ID: ${convId}, Title: DarwinADE 桌面壳`,
      },
      env,
    });
    assert.equal(navFirst.terminationBehavior, undefined);
    assert.equal(navFirst.injectSteps?.length, 1);
    assert.equal(navFirst.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(navFirst.injectSteps[0].systemMessage.metadata.user_markdown.includes(`conversation://${convId}`));

    const navRepeat = await runPreInvocationHook({
      stdinPayload: {
        conversationId: '22222222-2222-2222-2222-222222222222',
        rootConversationId: '22222222-2222-2222-2222-222222222222',
        invocationNum: 0,
        lastUserInput: 'Second prompt',
      },
      env,
    });
    assert.deepEqual(navRepeat, {});
  } finally {
    await handle.close();
    assert.equal(existsSync(bridgeInfoPath(pluginData)), false);
    rmSync(root, { recursive: true, force: true });
  }
});

test('hook and cli: terminates on threshold, stays on repeat message, and fails open without spam', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-hook-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '33333333-3333-3333-3333-333333333333';
  const nowMs = Date.parse('2026-12-26T14:00:00Z');
  const tsIso = new Date(nowMs - 60 * 60000).toISOString();
  const transcriptPath = writeSampleTranscript(appData, convId, {
    contextInput: 20000,
    cacheRead: 130000,
    tsIso,
    model: 'gemini-4-neon-high',
  });

  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_CONVERSATION_ID: convId,
  };

  saveConfig(pluginData, { compactionModel: 'local', oldSessionAction: 'delete', nativeCompact: false });

  let createdCount = 0;
  const deletedConvs = [];
  const mockLsClient = {
    async getConversation(id) {
      return { id, metadata: { projectId: '' }, annotations: { title: 'Cold Session' } };
    },
    async createConversation(payload) {
      createdCount += 1;
      assert.equal(payload.environmentId, '');
      assert.equal(payload.model, 'gemini-4-neon-high');
      return { id: `44444444-4444-4444-4444-44444444444${createdCount}` };
    },
    async deleteConversation(id) {
      deletedConvs.push(id);
      return {};
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-tok-xyz',
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    registerSignals: false,
  });

  try {
    const first = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Continue the work',
        modelName: 'auto',
        transcriptPath,
      },
      env,
      nowMs,
    });
    assert.equal(first.terminationBehavior, 'terminate');
    const md = first.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
    assert.ok(md.includes('conversation://44444444-4444-4444-4444-444444444441'));
    assert.equal(EMOJI_RE.test(md), false);
    assert.equal(createdCount, 1);

    const stay = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Actually keep going here',
        modelName: 'auto',
        transcriptPath,
      },
      env,
      nowMs: nowMs + 60000,
    });
    assert.deepEqual(stay, {});
    assert.equal(createdCount, 1);
    assert.deepEqual(deletedConvs, []);

    const newConvId = '44444444-4444-4444-4444-444444444441';
    const newTxPath = writeSampleTranscript(appData, newConvId, {
      contextInput: 15000,
      cacheRead: 0,
      tsIso: new Date(nowMs + 10000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    const followUpInNew = await runPreInvocationHook({
      stdinPayload: {
        conversationId: newConvId,
        rootConversationId: newConvId,
        invocationNum: 0,
        lastUserInput: 'Follow up in new window',
        modelName: 'auto',
        transcriptPath: newTxPath,
      },
      env,
      nowMs: nowMs + 90000,
    });
    assert.deepEqual(followUpInNew, {});
    assert.deepEqual(deletedConvs, [convId]);

    const cliStatus = await runCli({ argv: ['node', 'cli.mjs', 'status'], env });
    assert.equal(cliStatus.ok, true);
    assert.equal(cliStatus.current.contextTokens, 150000);

    const cliCfg = await runCli({
      argv: ['node', 'cli.mjs', 'config', '--hot-max-k', '280', '--compaction-model', 'local', '--old-session', 'delete', '--native-compact', 'true'],
      env,
    });
    assert.equal(cliCfg.ok, true);
    assert.equal(cliCfg.config.hotMaxContextK, 280);
    assert.equal(cliCfg.config.compactionModel, 'local');
    assert.equal(cliCfg.config.oldSessionAction, 'delete');
    assert.equal(cliCfg.config.nativeCompact, true);

    const cliHandoff = await runCli({ argv: ['node', 'cli.mjs', 'handoff', '--prompt', 'Manual next'], env });
    assert.equal(cliHandoff.ok, true);
    assert.equal(cliHandoff.via, 'sidecar');
    assert.equal(existsSync(cliHandoff.chainPath), true);
    assert.equal(createdCount, 2);
  } finally {
    await handle.close();
  }

  const convFailOpen = '55555555-5555-5555-5555-555555555555';
  const failTranscript = writeSampleTranscript(appData, convFailOpen, {
    contextInput: 320000,
    cacheRead: 0,
    tsIso: new Date(nowMs - 2 * 60000).toISOString(),
  });

  const fallback1 = await runPreInvocationHook({
    stdinPayload: {
      conversationId: convFailOpen,
      rootConversationId: convFailOpen,
      invocationNum: 0,
      lastUserInput: 'Bridge is down',
      transcriptPath: failTranscript,
    },
    env,
    nowMs,
  });
  assert.equal(fallback1.terminationBehavior, undefined);
  assert.equal(fallback1.injectSteps?.length, 1);

  const fallback2 = await runPreInvocationHook({
    stdinPayload: {
      conversationId: convFailOpen,
      rootConversationId: convFailOpen,
      invocationNum: 0,
      lastUserInput: 'Second message while bridge is down',
      transcriptPath: failTranscript,
    },
    env,
    nowMs: nowMs + 60000,
  });
  assert.deepEqual(fallback2, {});

  rmSync(root, { recursive: true, force: true });
});

test('in-place native compact: runs desktop helper when enabled, completes with ledger, and falls back when unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-inplace-'));
  const appData = join(root, 'appdata');
  const pluginData = join(root, 'pdata');
  const convId = '66666666-6666-6666-6666-666666666666';
  const nowMs = Date.parse('2026-12-27T02:00:00Z');
  const tsIso = new Date(nowMs - 2 * 60000).toISOString();

  const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const txPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(
    txPath,
    `${[
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: tsIso,
        model: 'gemini-4-neon-high',
        input_tokens: 15000,
        cache_read_tokens: 300000,
        output_tokens: 200,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: new Date(nowMs).toISOString(),
        content: '<USER_REQUEST>\nInspect this screenshot\n</USER_REQUEST>',
        media: [{ mime_type: 'image/png', uri: 'C:/brain/conv/.user_uploaded/shot.png' }],
      }),
    ].join('\n')}\n`,
    'utf-8',
  );

  const env = {
    ANTIGRAVITY_APP_DATA_DIR: appData,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_CONVERSATION_ID: convId,
  };
  saveConfig(pluginData, { nativeCompact: true, compactionModel: 'local', oldSessionAction: 'keep' });

  let preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
  const launchedJobs = [];
  let createdFallbackCount = 0;

  const mockDriver = {
    isSupported: () => true,
    preflight: async () => preflightResult,
    launch: (job) => {
      launchedJobs.push(job);
      return { ok: true, pid: 43210 };
    },
  };

  const mockLsClient = {
    async getConversation(id) {
      return { id, metadata: { projectId: 'p1' }, annotations: { title: 'Live Task' } };
    },
    async createConversation() {
      createdFallbackCount += 1;
      return { id: '77777777-7777-7777-7777-777777777777' };
    },
  };

  const handle = await startSidecar({
    port: 0,
    uiToken: 'ui-inplace-tok',
    pluginDataDir: pluginData,
    lsClient: mockLsClient,
    env,
    desktopCompact: mockDriver,
    registerSignals: false,
  });

  try {
    const first = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Inspect this screenshot',
        modelName: 'auto',
        transcriptPath: txPath,
      },
      env,
      nowMs,
    });
    assert.equal(first.terminationBehavior, 'terminate');
    assert.equal(createdFallbackCount, 0);
    assert.equal(launchedJobs.length, 1);
    assert.equal(launchedJobs[0].conversationId, convId);
    assert.equal(launchedJobs[0].expectedTitle, 'Live Task');
    assert.deepEqual(launchedJobs[0].attachmentPaths, ['C:/brain/conv/.user_uploaded/shot.png']);
    assert.equal(launchedJobs[0].currentUserInput, 'Inspect this screenshot');
    assert.ok(loadState(pluginData).inPlaceCompacting[convId] > 0);

    const duringCompact = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Should not retrigger while compacting',
        modelName: 'auto',
        transcriptPath: txPath,
      },
      env,
      nowMs: nowMs + 2000,
    });
    assert.deepEqual(duringCompact, {});

    const completeRes = await fetch(launchedJobs[0].bridgeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': launchedJobs[0].bridgeToken,
      },
      body: JSON.stringify({
        conversationId: convId,
        ok: true,
        reason: 'compacted',
        triggerType: 'hot',
        oldContextTokens: 315000,
        idleMinutes: 2,
        title: 'Live Task',
        checkpointStepIndex: 3,
      }),
    });
    assert.equal(completeRes.status, 200);
    assert.equal(loadState(pluginData).inPlaceCompacting[convId], undefined);

    preflightResult = { ok: false, reason: 'conversation_mismatch' };
    const fallbackOut = await runPreInvocationHook({
      stdinPayload: {
        conversationId: convId,
        rootConversationId: convId,
        invocationNum: 0,
        lastUserInput: 'Fallback when window mismatched',
        modelName: 'auto',
        transcriptPath: txPath,
      },
      env,
      nowMs: nowMs + 5000,
    });
    assert.equal(fallbackOut.terminationBehavior, 'terminate');
    assert.equal(createdFallbackCount, 1);
    assert.equal(launchedJobs.length, 1);

    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Cold Task' };
    const coldConvId = '88888888-8888-8888-8888-888888888888';
    const coldTxPath = writeSampleTranscript(appData, coldConvId, {
      contextInput: 20000,
      cacheRead: 130000,
      tsIso: new Date(nowMs - 60 * 60000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    const coldCreatedPayloads = [];
    const origCreate = mockLsClient.createConversation;
    mockLsClient.createConversation = async (payload) => {
      coldCreatedPayloads.push(payload);
      return origCreate(payload);
    };
    saveConfig(pluginData, { nativeCompact: true, compactionModel: 'same', oldSessionAction: 'keep' });

    const coldOut = await runPreInvocationHook({
      stdinPayload: {
        conversationId: coldConvId,
        rootConversationId: coldConvId,
        invocationNum: 0,
        lastUserInput: 'Cold cache must open new session',
        modelName: 'auto',
        transcriptPath: coldTxPath,
      },
      env,
      nowMs,
    });
    assert.equal(coldOut.terminationBehavior, 'terminate');
    assert.equal(createdFallbackCount, 2);
    assert.equal(launchedJobs.length, 1);
    assert.equal(coldCreatedPayloads.length, 1);
    assert.ok(coldCreatedPayloads[0].prompt.includes('@[conversation:'));
    assert.ok(coldCreatedPayloads[0].prompt.includes('transcript.jsonl'));
    assert.equal(coldCreatedPayloads[0].prompt.includes('handoffs'), false);

    const stopConvId = '99999999-1111-2222-3333-444444444444';
    const stopTxPath = writeSampleTranscript(appData, stopConvId, {
      contextInput: 10000,
      cacheRead: 310000,
      tsIso: new Date(nowMs - 30000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    const stopOut = await runStopHook({
      stdinPayload: {
        conversationId: stopConvId,
        rootConversationId: stopConvId,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: stopTxPath,
      },
      env,
      nowMs,
    });
    assert.deepEqual(stopOut, {});
    assert.equal(launchedJobs.length, 2);
    assert.equal(launchedJobs[1].conversationId, stopConvId);
    assert.equal(launchedJobs[1].origin, 'stop');
    assert.equal(launchedJobs[1].currentUserInput, '');
    assert.deepEqual(launchedJobs[1].attachmentPaths, []);
    assert.ok(loadState(pluginData).inPlaceCompacting[stopConvId] > 0);

    const postConvId = '77777777-1111-2222-3333-444444444444';
    const postTxPath = writeSampleTranscript(appData, postConvId, {
      contextInput: 12000,
      cacheRead: 315000,
      tsIso: new Date(nowMs - 15000).toISOString(),
      model: 'gemini-4-neon-high',
    });
    preflightResult = { ok: true, composerEmpty: false, windowTitle: 'Live Task' };
    const postSkippedDirty = await runPostInvocationHook({
      stdinPayload: {
        conversationId: postConvId,
        rootConversationId: postConvId,
        transcriptPath: postTxPath,
      },
      env,
      nowMs,
    });
    assert.deepEqual(postSkippedDirty, {});
    assert.equal(launchedJobs.length, 2);

    preflightResult = { ok: true, composerEmpty: true, windowTitle: 'Live Task' };
    const postOut = await runPostInvocationHook({
      stdinPayload: {
        conversationId: postConvId,
        rootConversationId: postConvId,
        transcriptPath: postTxPath,
      },
      env,
      nowMs,
    });
    assert.equal(postOut.injectSteps?.length, 1);
    assert.equal(postOut.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(postOut.injectSteps[0].systemMessage.metadata.user_markdown.includes('/compact'));
    assert.equal(launchedJobs.length, 3);
    assert.equal(launchedJobs[2].conversationId, postConvId);
    assert.equal(launchedJobs[2].origin, 'post_invocation');
    assert.equal(launchedJobs[2].currentUserInput, '');
    assert.deepEqual(launchedJobs[2].attachmentPaths, []);

    const stopAfterPost = await runStopHook({
      stdinPayload: {
        conversationId: postConvId,
        rootConversationId: postConvId,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: postTxPath,
      },
      env,
      nowMs: nowMs + 500,
    });
    assert.deepEqual(stopAfterPost, {});
    assert.equal(launchedJobs.length, 3);

    let capturedSpawnOpts = null;
    let exitedCode = null;
    const launchRes = launchNativeCompact({
      job: { conversationId: stopConvId },
      platform: 'win32',
      scriptPath: txPath,
      spawnImpl: (_cmd, _args, opts) => {
        capturedSpawnOpts = opts;
        const handlers = {};
        return {
          pid: 12345,
          stdin: { write() {}, end() {} },
          stderr: { on() {} },
          on(ev, fn) {
            handlers[ev] = fn;
            if (ev === 'close') setImmediate(() => fn(0));
          },
          unref() {},
        };
      },
      onExit: ({ code }) => { exitedCode = code; },
    });
    assert.equal(launchRes.ok, true);
    assert.equal(capturedSpawnOpts.detached, false);
    assert.equal(capturedSpawnOpts.windowsHide, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(exitedCode, 0);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
