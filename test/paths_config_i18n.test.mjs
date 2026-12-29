import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installLocalPlugin } from '../scripts/install-local.mjs';
import { DEFAULT_CONFIG, loadConfig, saveConfig, validateConfig } from '../src/config.mjs';
import {
  MESSAGES,
  SUPPORTED_LOCALES,
  detectLocale,
  formatFallbackNoticeMarkdown,
  formatHistoryNavMarkdown,
  formatInPlaceCompletedNoticeMarkdown,
  formatInPlaceNoticeMarkdown,
  formatInPlaceTurnEndNoticeMarkdown,
  formatNoticeMarkdown,
  formatTitleCont,
  formatTokensK,
  normalizeLocale,
} from '../src/i18n.mjs';
import {
  isValidConversationId,
  readJsonSafe,
  resolveChainJsonlPath,
  resolveChainMarkdownPath,
  resolveHandoffPath,
  resolvePluginDataDir,
  resolveSafeTranscriptPath,
  writeJsonAtomic,
} from '../src/paths.mjs';

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

test('paths: rejects traversal and resolves transcripts dynamically under brain root', () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-paths-'));
  try {
    const appData = join(root, 'appdata');
    const pluginData = join(root, 'pdata');
    const convId = 'a826b480-7744-42b5-b952-46f42c2e8fb5';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    writeFileSync(transcriptFile, '{}\n', 'utf-8');

    const outsideFile = join(root, 'secret.jsonl');
    writeFileSync(outsideFile, '{}\n', 'utf-8');

    const env = { ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData };
    assert.equal(resolvePluginDataDir(env), pluginData);
    assert.equal(isValidConversationId(convId), true);
    assert.equal(isValidConversationId('../escape'), false);
    assert.equal(isValidConversationId('..\\escape'), false);
    assert.equal(isValidConversationId('v1/realm/actor/leaf-1'), true);

    assert.equal(resolveSafeTranscriptPath({ conversationId: convId, env }), transcriptFile);
    assert.equal(resolveSafeTranscriptPath({ explicitPath: transcriptFile, env }), transcriptFile);
    assert.equal(resolveSafeTranscriptPath({ explicitPath: outsideFile, env }), null);
    assert.equal(resolveSafeTranscriptPath({ conversationId: '../escape', env }), null);
    assert.equal(resolveHandoffPath(pluginData, '../escape'), null);
    assert.ok(resolveHandoffPath(pluginData, convId)?.endsWith(`${convId}.md`));
    assert.equal(resolveChainMarkdownPath(pluginData, '../escape'), null);
    assert.equal(resolveChainJsonlPath(pluginData, '../escape'), null);
    assert.ok(resolveChainMarkdownPath(pluginData, convId)?.endsWith(`${convId}.md`));
    assert.ok(resolveChainJsonlPath(pluginData, convId)?.endsWith(`${convId}.jsonl`));

    const atomicFile = join(pluginData, 'sample.json');
    writeJsonAtomic(atomicFile, { ok: true, count: 2 });
    assert.deepEqual(readJsonSafe(atomicFile, null), { ok: true, count: 2 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config: validates ranges, cross-field bounds, and atomic persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dynctx-cfg-'));
  try {
    assert.equal(DEFAULT_CONFIG.oldSessionAction, 'archive');
    assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG);

    const saved = saveConfig(dir, {
      hotMaxContextK: 260,
      coldIdleMinutes: 30,
      coldMinContextK: 120,
      enabled: false,
      nativeCompact: false,
      checkUpdates: false,
      compactionModel: 'claude-sonnet-5-5-medium',
      oldSessionAction: 'archive',
    });
    assert.equal(saved.hotMaxContextK, 260);
    assert.equal(saved.coldIdleMinutes, 30);
    assert.equal(saved.coldMinContextK, 120);
    assert.equal(saved.enabled, false);
    assert.equal(saved.nativeCompact, false);
    assert.equal(saved.checkUpdates, false);
    assert.equal(saved.compactionModel, 'claude-sonnet-5-5-medium');
    assert.equal(saved.oldSessionAction, 'archive');
    assert.deepEqual(loadConfig(dir), saved);

    const badNative = validateConfig({ nativeCompact: 'yes' }, { partial: true });
    assert.equal(badNative.ok, false);
    assert.equal(badNative.code, 'INVALID_NATIVE_COMPACT');

    const badCheckUpdates = validateConfig({ checkUpdates: 'yes' }, { partial: true });
    assert.equal(badCheckUpdates.ok, false);
    assert.equal(badCheckUpdates.code, 'INVALID_CHECK_UPDATES');

    const localModel = validateConfig({ compactionModel: 'local' }, { partial: true });
    assert.equal(localModel.ok, false);
    assert.equal(localModel.code, 'INVALID_COMPACTION_MODEL');

    const badModel = validateConfig({ compactionModel: 'bad model with spaces' }, { partial: true });
    assert.equal(badModel.ok, false);
    assert.equal(badModel.code, 'INVALID_COMPACTION_MODEL');

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ compactionModel: 'local', hotMaxContextK: 300 }), 'utf-8');
    assert.equal(loadConfig(dir).compactionModel, 'same');
    saveConfig(dir, saved);

    const badAction = validateConfig({ oldSessionAction: 'purge' }, { partial: true });
    assert.equal(badAction.ok, false);
    assert.equal(badAction.code, 'INVALID_OLD_SESSION_ACTION');

    const lowHot = validateConfig({ hotMaxContextK: 80 }, { partial: true });
    assert.equal(lowHot.ok, false);
    assert.equal(lowHot.code, 'OUT_OF_RANGE');

    const lowIdle = validateConfig({ coldIdleMinutes: 5 }, { partial: true });
    assert.equal(lowIdle.ok, false);

    const lowMin = validateConfig({ coldMinContextK: 30 }, { partial: true });
    assert.equal(lowMin.ok, false);

    const inverted = validateConfig({ hotMaxContextK: 150, coldMinContextK: 180 }, { partial: true });
    assert.equal(inverted.ok, false);
    assert.equal(inverted.code, 'INVALID_RANGE');

    assert.throws(() => saveConfig(dir, { hotMaxContextK: 110, coldMinContextK: 120 }), /cannot exceed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('i18n: covers all 30 locales with zero emoji, clean product copy, and conversation links', () => {
  assert.equal(SUPPORTED_LOCALES.length, 30);
  const requiredKeys = Object.keys(MESSAGES.en);

  for (const locale of SUPPORTED_LOCALES) {
    const dict = MESSAGES[locale];
    assert.ok(dict, `Missing locale dictionary for ${locale}`);
    for (const key of requiredKeys) {
      const val = dict[key];
      assert.equal(typeof val, 'string', `Missing key ${key} in ${locale}`);
      assert.ok(val.length > 0, `Empty key ${key} in ${locale}`);
      assert.equal(EMOJI_RE.test(val), false, `Emoji found in ${locale}.${key}`);
      assert.equal(val.includes('agy-auto-context'), false, `Slug exposed in ${locale}.${key}`);
      assert.equal(val.includes('上下文省流'), false, `Rejected name in ${locale}.${key}`);
      assert.equal(val.includes('阈值设置'), false, `Rejected settings label in ${locale}.${key}`);
    }
  }

  assert.equal(normalizeLocale('zh_Hans_CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh-Hant-HK'), 'zh-TW');
  assert.equal(normalizeLocale('es-MX'), 'es-419');
  assert.equal(normalizeLocale('pt'), 'pt-BR');
  assert.equal(normalizeLocale('tl-PH'), 'fil');
  assert.equal(normalizeLocale('xx-UNKNOWN'), null);

  assert.equal(detectLocale({ configLanguage: 'auto', detectedLocale: 'ja' }), 'ja');
  assert.equal(detectLocale({ configLanguage: 'fr', detectedLocale: 'ja' }), 'fr');
  assert.equal(detectLocale({ configLanguage: 'xx-BAD', detectedLocale: 'ja' }), 'en');

  assert.equal(formatTitleCont('DarwinADE 桌面壳', 'zh-CN'), 'DarwinADE 桌面壳（续）');
  assert.equal(formatTitleCont('DarwinADE 桌面壳（续）', 'zh-CN'), 'DarwinADE 桌面壳（续）');
  assert.equal(formatTitleCont('', 'zh-CN'), '新会话');
  assert.equal(formatTitleCont('', 'en'), 'New conversation');

  assert.equal(formatTokensK(75000), '75K');
  assert.equal(formatTokensK(312000), '312K');
  assert.equal(formatTokensK(999600), '1M');
  assert.equal(formatTokensK(1170000), '1.17M');
  assert.equal(formatTokensK(12500000), '12.5M');
  assert.equal(formatTokensK(150000000), '150M');
  assert.equal(formatTokensK(999600000), '1B');
  assert.equal(formatTokensK(1250000000), '1.25B');
  assert.equal(formatTokensK(15600000000), '15.6B');

  const md = formatNoticeMarkdown({
    locale: 'zh-CN',
    triggerType: 'hot',
    contextTokens: 312000,
    idleMinutes: 5,
    newTitle: 'DarwinADE 桌面壳（续）',
    newConversationId: '11111111-2222-3333-4444-555555555555',
  });
  assert.equal(
    md,
    '> [!TIP]  \n> **动态上下文 · 已自动续接至新会话**（上下文已达 312K）  \n> [**DarwinADE 桌面壳（续） →**](conversation://11111111-2222-3333-4444-555555555555)',
  );
  assert.equal(EMOJI_RE.test(md), false);

  const turnEndMd = formatInPlaceTurnEndNoticeMarkdown({
    locale: 'zh-CN',
    triggerType: 'hot',
    contextTokens: 301000,
    idleMinutes: 1,
  });
  assert.equal(
    turnEndMd,
    '---\n\n> [!NOTE]  \n> **动态上下文 · 正在执行原地压缩**（上下文已达 301K）  \n> 正在自动执行原生 `/compact`，请稍候片刻再输入。',
  );

  const inPlaceMd = formatInPlaceNoticeMarkdown({
    locale: 'zh-CN',
    triggerType: 'hot',
    contextTokens: 301000,
    idleMinutes: 1,
  });
  assert.ok(inPlaceMd.startsWith('> [!NOTE]  \n> **动态上下文 · 正在执行原地压缩**（上下文已达 301K）  \n> '));

  const fallbackMd = formatFallbackNoticeMarkdown({
    locale: 'zh-CN',
    triggerType: 'hot',
    contextTokens: 301000,
    idleMinutes: 1,
  });
  assert.equal(
    fallbackMd,
    '> [!WARNING]  \n> **动态上下文 · 暂不支持自动续接**（上下文已达 301K）  \n> 当前环境暂无法自动续接，建议手动新建会话继续。',
  );

  const navArchive = formatHistoryNavMarkdown({
    locale: 'zh-CN',
    segments: [
      { conversationId: '11111111-2222-3333-4444-555555555555', title: 'Clone Git Repository', deleted: false },
    ],
    oldSessionAction: 'archive',
  });
  assert.ok(navArchive.startsWith('> [!NOTE]  \n> **动态上下文 · 已接续前序会话**（原会话已自动归档保留，不占侧边栏）  \n> '));
  assert.ok(navArchive.includes('[第 1 段 · Clone Git Repository](conversation://11111111-2222-3333-4444-555555555555)'));
  assert.ok(navArchive.includes('sidecar://dynamic-context/bridge/?view=history'));
  assert.equal(navArchive.includes('file://'), false);
  assert.equal(EMOJI_RE.test(navArchive), false);

  const navDeleted = formatHistoryNavMarkdown({
    locale: 'zh-CN',
    segments: [
      { conversationId: '11111111-2222-3333-4444-555555555555', title: 'Old Deleted', deleted: true },
    ],
    oldSessionAction: 'delete',
  });
  assert.ok(navDeleted.startsWith('> [!NOTE]  \n> **动态上下文 · 已接续前序会话**（原会话完整记录已备份至本地）  \n> '));
  assert.equal(navDeleted.includes('conversation://'), false);
  assert.ok(navDeleted.includes('sidecar://dynamic-context/bridge/?view=history'));
  assert.equal(navDeleted.includes('file://'), false);

  const longChainSegments = Array.from({ length: 7 }, (_, i) => ({
    index: i + 1,
    conversationId: `11111111-2222-3333-4444-55555555550${i + 1}`,
    title: '动态上下文插件开发（续）',
    topic: `阶段任务主题${i + 1}`,
    deleted: false,
  }));
  const navCompact = formatHistoryNavMarkdown({
    locale: 'zh-CN',
    segments: longChainSegments,
    totalSegments: 8,
    oldSessionAction: 'archive',
  });
  assert.ok(navCompact.includes('最近分段：'));
  assert.equal(navCompact.includes('#01 阶段任务主题1'), false);
  assert.equal(navCompact.includes('#04 阶段任务主题4'), false);
  assert.ok(navCompact.includes('[#05 阶段任务主题5](conversation://11111111-2222-3333-4444-555555555505)'));
  assert.ok(navCompact.includes('[#07 阶段任务主题7](conversation://11111111-2222-3333-4444-555555555507)'));
  assert.ok(navCompact.includes('[查看全部 8 段历史](sidecar://dynamic-context/bridge/?view=history)'));
  assert.equal(EMOJI_RE.test(navCompact), false);

  const jaNotice = formatNoticeMarkdown({
    locale: 'ja',
    triggerType: 'hot',
    contextTokens: 300000,
    idleMinutes: 2,
    newTitle: '続',
    newConversationId: '11111111-2222-3333-4444-555555555555',
  });
  assert.ok(jaNotice.startsWith('> [!TIP]  \n> '));
  assert.ok(jaNotice.includes('[**続 →**](conversation://11111111-2222-3333-4444-555555555555)'));

  const completedZh = formatInPlaceCompletedNoticeMarkdown({
    locale: 'zh-CN',
    triggerType: 'hot',
    contextTokens: 337000,
    idleMinutes: 0,
  });
  assert.equal(
    completedZh,
    '> [!NOTE]  \n> **动态上下文 · 已完成原地压缩**（上下文已达 337K）  \n> 已于上一轮结束后自动执行原生 `/compact`，当前在精简上下文中继续。',
  );
  assert.equal(EMOJI_RE.test(completedZh), false);

  const completedEn = formatInPlaceCompletedNoticeMarkdown({
    locale: 'en',
    triggerType: 'hot',
    contextTokens: 337000,
    idleMinutes: 0,
  });
  assert.ok(completedEn.startsWith('> [!NOTE]  \n> **Dynamic Context · In-place compaction completed** (Context reached 337K)'));
});

test('install-local: syncs runtime files cleanly and removes stale files from prior installs', () => {
  const target = mkdtempSync(join(tmpdir(), 'dynctx-install-'));
  try {
    mkdirSync(join(target, 'src'), { recursive: true });
    const staleFile = join(target, 'src', 'stale_removed_module.mjs');
    writeFileSync(staleFile, 'export const stale = true;\n', 'utf-8');

    const installed = installLocalPlugin({ targetDir: target });
    assert.equal(installed, target);
    assert.equal(existsSync(staleFile), false);
    assert.equal(existsSync(join(target, 'plugin.json')), true);
    assert.equal(existsSync(join(target, 'src', 'ledger.mjs')), true);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});
