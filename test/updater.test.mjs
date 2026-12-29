import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { syncPluginFiles } from '../src/installer.mjs';
import { startSidecar } from '../src/sidecar.mjs';
import {
  checkForUpdate,
  compareSemver,
  installReleaseUpdate,
  isAllowedReleaseUrl,
  parseSha256Sums,
  resolveUpdateTargetDir,
} from '../src/updater.mjs';

function makeFakeReleaseBundle(rootDir, version, extraMarker = 'v2') {
  const stage = join(rootDir, `stage-${version}`);
  mkdirSync(join(stage, 'src'), { recursive: true });
  writeFileSync(
    join(stage, 'plugin.json'),
    JSON.stringify({ name: 'dynamic-context', version }, null, 2),
    'utf-8',
  );
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: 'agy-auto-context', version }), 'utf-8');
  writeFileSync(join(stage, 'src', 'sidecar.mjs'), `export const marker = '${extraMarker}';\n`, 'utf-8');

  const archivePath = join(rootDir, `agy-auto-context-v${version}.tar.gz`);
  execFileSync('tar', ['-czf', archivePath, '-C', stage, '.'], { windowsHide: true, stdio: 'pipe' });
  const archiveBuf = readFileSync(archivePath);
  const sha256 = createHash('sha256').update(archiveBuf).digest('hex');
  return {
    archiveBuf,
    assetName: `agy-auto-context-v${version}.tar.gz`,
    sha256,
    sha256SumsText: `${sha256}  agy-auto-context-v${version}.tar.gz\n`,
  };
}

test('updater helpers: compares semver, enforces host allowlist, parses sha256sums, and protects .git dirs', () => {
  assert.ok(compareSemver('1.1.0', '1.0.0') > 0);
  assert.ok(compareSemver('v1.2.0', '1.1.9') > 0);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.ok(compareSemver('1.1.0', '1.1.0-beta.1') > 0);
  assert.ok(compareSemver('1.0.0', '2.0.0') < 0);

  assert.equal(isAllowedReleaseUrl('https://api.github.com/repos/xiaobang1010/agy-auto-context/releases/latest'), true);
  assert.equal(isAllowedReleaseUrl('https://github.com/xiaobang1010/agy-auto-context/releases/download/v1.1.0/agy-auto-context-v1.1.0.tar.gz'), true);
  assert.equal(isAllowedReleaseUrl('https://objects.githubusercontent.com/some/path'), true);
  assert.equal(isAllowedReleaseUrl('http://github.com/xiaobang1010/agy-auto-context/releases/latest'), false);
  assert.equal(isAllowedReleaseUrl('https://evil.example.com/agy-auto-context.tar.gz'), false);
  assert.equal(isAllowedReleaseUrl('https://github.com/other/repo/releases/download/v1.1.0/x.tar.gz'), false);

  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  assert.equal(
    parseSha256Sums(`${hashA}  other.tar.gz\n${hashB} *agy-auto-context-v1.1.0.tar.gz\n`, 'agy-auto-context-v1.1.0.tar.gz'),
    hashB,
  );
  assert.equal(parseSha256Sums(`${hashA}  other.tar.gz\n`, 'missing.tar.gz'), '');

  const tmp = mkdtempSync(join(tmpdir(), 'dynctx-git-guard-'));
  try {
    mkdirSync(join(tmp, '.git'));
    const target = resolveUpdateTargetDir({ pluginRoot: tmp });
    assert.notEqual(target, tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('updater: caches 24h checks, verifies SHA-256, rejects tampered archives, and preserves plugin_data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-updater-'));
  const installedDir = join(root, 'installed');
  const pluginDataDir = join(root, 'pdata');
  mkdirSync(join(installedDir, 'src'), { recursive: true });
  mkdirSync(pluginDataDir, { recursive: true });
  writeFileSync(join(installedDir, 'plugin.json'), JSON.stringify({ name: 'dynamic-context', version: '1.0.0' }), 'utf-8');
  writeFileSync(join(installedDir, 'src', 'sidecar.mjs'), "export const marker = 'v1';\n", 'utf-8');
  writeFileSync(join(installedDir, 'src', 'stale_old.mjs'), 'export const old = true;\n', 'utf-8');
  writeFileSync(join(pluginDataDir, 'ledger.json'), JSON.stringify({ entries: [{ id: 1 }] }), 'utf-8');

  const bundle = makeFakeReleaseBundle(root, '1.1.0', 'v1.1.0-fresh');
  const assetUrl = `https://github.com/xiaobang1010/agy-auto-context/releases/download/v1.1.0/${bundle.assetName}`;
  const shaUrl = 'https://github.com/xiaobang1010/agy-auto-context/releases/download/v1.1.0/SHA256SUMS.txt';
  const releaseJson = {
    tag_name: 'v1.1.0',
    html_url: 'https://github.com/xiaobang1010/agy-auto-context/releases/tag/v1.1.0',
    published_at: '2026-12-29T12:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      { name: bundle.assetName, browser_download_url: assetUrl },
      { name: 'SHA256SUMS.txt', browser_download_url: shaUrl },
    ],
  };

  let apiCalls = 0;
  let tamperHash = false;
  const mockFetch = async (url) => {
    if (url.includes('/releases/latest')) {
      apiCalls += 1;
      return new Response(JSON.stringify(releaseJson), { status: 200 });
    }
    if (url === assetUrl) {
      return new Response(bundle.archiveBuf, { status: 200 });
    }
    if (url === shaUrl) {
      const text = tamperHash ? `${'0'.repeat(64)}  ${bundle.assetName}\n` : bundle.sha256SumsText;
      return new Response(text, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const t0 = 1798500000000;
    const c1 = await checkForUpdate({ pluginDataDir, pluginRoot: installedDir, fetchImpl: mockFetch, nowMs: t0 });
    assert.equal(c1.ok, true);
    assert.equal(c1.cached, false);
    assert.equal(c1.currentVersion, '1.0.0');
    assert.equal(c1.latestVersion, '1.1.0');
    assert.equal(c1.updateAvailable, true);
    assert.equal(apiCalls, 1);

    const c2 = await checkForUpdate({ pluginDataDir, pluginRoot: installedDir, fetchImpl: mockFetch, nowMs: t0 + 60000 });
    assert.equal(c2.cached, true);
    assert.equal(c2.updateAvailable, true);
    assert.equal(apiCalls, 1);

    tamperHash = true;
    const badInstall = await installReleaseUpdate({
      pluginDataDir,
      pluginRoot: installedDir,
      targetDir: installedDir,
      fetchImpl: mockFetch,
      nowMs: t0 + 120000,
    });
    assert.equal(badInstall.ok, false);
    assert.equal(badInstall.code, 'CHECKSUM_MISMATCH');
    assert.equal(readFileSync(join(installedDir, 'src', 'sidecar.mjs'), 'utf-8'), "export const marker = 'v1';\n");

    tamperHash = false;
    const goodInstall = await installReleaseUpdate({
      pluginDataDir,
      pluginRoot: installedDir,
      targetDir: installedDir,
      fetchImpl: mockFetch,
      nowMs: t0 + 180000,
    });
    assert.equal(goodInstall.ok, true);
    assert.equal(goodInstall.updated, true);
    assert.equal(goodInstall.previousVersion, '1.0.0');
    assert.equal(goodInstall.updatedVersion, '1.1.0');
    assert.equal(goodInstall.verifiedSha256, true);
    assert.equal(goodInstall.reloadRequired, true);
    assert.equal(readFileSync(join(installedDir, 'src', 'sidecar.mjs'), 'utf-8'), "export const marker = 'v1.1.0-fresh';\n");
    assert.equal(existsSync(join(installedDir, 'src', 'stale_old.mjs')), false);
    assert.equal(JSON.parse(readFileSync(join(pluginDataDir, 'ledger.json'), 'utf-8')).entries.length, 1);

    const cliCheck = await runCli({
      argv: ['node', 'cli.mjs', 'check-update'],
      env: { PLUGIN_DATA: pluginDataDir },
      fetchImpl: mockFetch,
      updaterOptions: { pluginRoot: installedDir },
    });
    assert.equal(cliCheck.ok, true);
    assert.equal(cliCheck.updateAvailable, false);
    assert.equal(cliCheck.currentVersion, '1.1.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidecar update endpoints: enforce UI auth and run verified update flow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dynctx-sidecar-upd-'));
  const installedDir = join(root, 'installed');
  const pluginDataDir = join(root, 'pdata');
  mkdirSync(join(installedDir, 'src'), { recursive: true });
  writeFileSync(join(installedDir, 'plugin.json'), JSON.stringify({ name: 'dynamic-context', version: '1.0.0' }), 'utf-8');
  writeFileSync(join(installedDir, 'src', 'sidecar.mjs'), "export const marker = 'v1';\n", 'utf-8');

  const bundle = makeFakeReleaseBundle(root, '1.2.0', 'v1.2.0-sidecar');
  const assetUrl = `https://github.com/xiaobang1010/agy-auto-context/releases/download/v1.2.0/${bundle.assetName}`;
  const shaUrl = 'https://github.com/xiaobang1010/agy-auto-context/releases/download/v1.2.0/SHA256SUMS.txt';
  const mockFetch = async (url) => {
    if (url.includes('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v1.2.0',
        html_url: 'https://github.com/xiaobang1010/agy-auto-context/releases/tag/v1.2.0',
        assets: [
          { name: bundle.assetName, browser_download_url: assetUrl },
          { name: 'SHA256SUMS.txt', browser_download_url: shaUrl },
        ],
      }), { status: 200 });
    }
    if (url === assetUrl) return new Response(bundle.archiveBuf, { status: 200 });
    if (url === shaUrl) return new Response(bundle.sha256SumsText, { status: 200 });
    return new Response('missing', { status: 404 });
  };

  const uiToken = 'ui-update-tok';
  const handle = await startSidecar({
    port: 0,
    uiToken,
    pluginDataDir,
    env: { PLUGIN_DATA: pluginDataDir },
    updaterOptions: {
      pluginRoot: installedDir,
      targetDir: installedDir,
      fetchImpl: mockFetch,
      autoCheck: false,
    },
    registerSignals: false,
  });

  try {
    const base = `http://127.0.0.1:${handle.port}`;
    assert.equal((await fetch(`${base}/api/update-check`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/update`, { method: 'POST' })).status, 401);

    const checkRes = await fetch(`${base}/api/update-check`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(checkRes.status, 200);
    const checkData = await checkRes.json();
    assert.equal(checkData.updateAvailable, true);
    assert.equal(checkData.latestVersion, '1.2.0');

    const stateBefore = await (await fetch(`${base}/api/state`, {
      headers: { 'X-Sidecar-Token': uiToken },
    })).json();
    assert.equal(stateBefore.update.updateAvailable, true);
    assert.equal(stateBefore.update.latestVersion, '1.2.0');

    const updRes = await fetch(`${base}/api/update`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': uiToken },
    });
    assert.equal(updRes.status, 200);
    const updData = await updRes.json();
    assert.equal(updData.ok, true);
    assert.equal(updData.updatedVersion, '1.2.0');
    assert.equal(updData.verifiedSha256, true);
    assert.equal(readFileSync(join(installedDir, 'src', 'sidecar.mjs'), 'utf-8'), "export const marker = 'v1.2.0-sidecar';\n");

    assert.throws(() => syncPluginFiles({ sourceDir: root, targetDir: installedDir }), /Invalid plugin bundle/);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
