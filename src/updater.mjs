import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveInstallTarget, syncPluginFiles, validatePluginSourceDir } from './installer.mjs';
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';

export const DEFAULT_UPDATE_REPO = 'xiaobang1010/agy-auto-context';
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const UPDATE_ERROR_RETRY_MS = 60 * 60 * 1000;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const ALLOWED_RELEASE_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
]);

const __dirname = dirname(fileURLToPath(import.meta.url));

export function resolvePluginRoot() {
  return resolve(__dirname, '..');
}

export function updateCachePath(pluginDataDir) {
  return join(pluginDataDir, 'update-check.json');
}

export function readInstalledVersion(pluginRoot = resolvePluginRoot()) {
  const manifest = readJsonSafe(join(pluginRoot, 'plugin.json'), null);
  const v = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  return v || '0.0.0';
}

export function normalizeVersion(raw) {
  const s = typeof raw === 'string' ? raw.trim().replace(/^v/i, '') : '';
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(s) ? s : '';
}

export function parseSemver(raw) {
  const norm = normalizeVersion(raw);
  if (!norm) return null;
  const [core, prerelease = ''] = norm.split('-', 2);
  const parts = core.split('.').map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return { major: parts[0], minor: parts[1], patch: parts[2], prerelease };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export function isAllowedReleaseUrl(rawUrl, repo = DEFAULT_UPDATE_REPO) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_RELEASE_HOSTS.has(host)) return false;
  if (host === 'api.github.com') {
    return parsed.pathname.toLowerCase().startsWith(`/repos/${repo.toLowerCase()}/`);
  }
  if (host === 'github.com') {
    return parsed.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/`);
  }
  return true;
}

export function parseSha256Sums(content, assetName = '') {
  if (typeof content !== 'string' || !content.trim()) return '';
  const target = basename(String(assetName || '').trim());
  const entries = [];
  for (const line of content.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    entries.push({ hash: m[1].toLowerCase(), file: basename(m[2].trim()) });
  }
  if (entries.length === 0) return '';
  if (target) {
    const hit = entries.find((e) => e.file === target);
    return hit ? hit.hash : '';
  }
  return entries.length === 1 ? entries[0].hash : '';
}

export function resolveUpdateTargetDir({ pluginRoot = resolvePluginRoot(), targetDir = '' } = {}) {
  if (typeof targetDir === 'string' && targetDir.trim()) {
    return resolve(targetDir.trim());
  }
  const resolvedRoot = resolve(pluginRoot);
  if (existsSync(join(resolvedRoot, '.git'))) {
    return resolveInstallTarget();
  }
  return resolvedRoot;
}

function selectReleaseAssets(release, repo = DEFAULT_UPDATE_REPO) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const bundle = assets.find((a) => typeof a?.name === 'string' && /^agy-auto-context-.*\.tar\.gz$/i.test(a.name) && isAllowedReleaseUrl(a.browser_download_url, repo));
  const checksum = assets.find((a) => typeof a?.name === 'string' && /^sha256sums\.txt$/i.test(a.name) && isAllowedReleaseUrl(a.browser_download_url, repo));
  if (bundle) {
    return {
      assetName: bundle.name,
      assetUrl: bundle.browser_download_url,
      sha256Url: checksum ? checksum.browser_download_url : '',
    };
  }
  const tarballUrl = typeof release?.tarball_url === 'string' && isAllowedReleaseUrl(release.tarball_url, repo)
    ? release.tarball_url
    : '';
  return {
    assetName: '',
    assetUrl: tarballUrl,
    sha256Url: '',
  };
}

function summarizeCache(cache, currentVersion) {
  const latestVersion = normalizeVersion(cache?.latestVersion || '');
  const installedVersion = normalizeVersion(cache?.installedVersion || '');
  const effectiveInstalled = installedVersion && compareSemver(installedVersion, currentVersion) > 0
    ? installedVersion
    : currentVersion;
  const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, effectiveInstalled) > 0);
  const reloadRequired = Boolean(installedVersion && compareSemver(installedVersion, currentVersion) > 0);
  return {
    currentVersion,
    latestVersion: latestVersion || currentVersion,
    updateAvailable,
    reloadRequired,
    updatedToVersion: reloadRequired ? installedVersion : '',
    tagName: typeof cache?.tagName === 'string' ? cache.tagName : '',
    releaseUrl: typeof cache?.releaseUrl === 'string' ? cache.releaseUrl : '',
    assetName: typeof cache?.assetName === 'string' ? cache.assetName : '',
    assetUrl: typeof cache?.assetUrl === 'string' ? cache.assetUrl : '',
    sha256Url: typeof cache?.sha256Url === 'string' ? cache.sha256Url : '',
    publishedAt: typeof cache?.publishedAt === 'string' ? cache.publishedAt : '',
    checkedAt: Number(cache?.checkedAt) || 0,
  };
}

export function readCachedUpdateStatus({ pluginDataDir, pluginRoot = resolvePluginRoot() } = {}) {
  const currentVersion = readInstalledVersion(pluginRoot);
  const cache = pluginDataDir ? readJsonSafe(updateCachePath(pluginDataDir), null) : null;
  return summarizeCache(cache, currentVersion);
}

export async function checkForUpdate({
  pluginDataDir,
  pluginRoot = resolvePluginRoot(),
  fetchImpl = globalThis.fetch,
  force = false,
  nowMs = Date.now(),
  repo = DEFAULT_UPDATE_REPO,
  tag = '',
  timeoutMs = 6000,
} = {}) {
  const currentVersion = readInstalledVersion(pluginRoot);
  const existing = pluginDataDir ? readJsonSafe(updateCachePath(pluginDataDir), null) : null;
  const cleanTag = typeof tag === 'string' ? tag.trim() : '';

  if (!force && !cleanTag && existing && Number(existing.checkedAt) > 0) {
    const ageMs = nowMs - Number(existing.checkedAt);
    const ttl = existing.lastError ? UPDATE_ERROR_RETRY_MS : UPDATE_CHECK_TTL_MS;
    if (ageMs >= 0 && ageMs < ttl) {
      return { ok: !existing.lastError, cached: true, ...summarizeCache(existing, currentVersion) };
    }
  }

  const endpoint = cleanTag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(cleanTag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`;
  if (!isAllowedReleaseUrl(endpoint, repo)) {
    return { ok: false, error: 'Invalid release URL', ...summarizeCache(existing, currentVersion) };
  }

  try {
    const res = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `agy-auto-context/${currentVersion}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const nextCache = {
        ...(existing && typeof existing === 'object' ? existing : {}),
        checkedAt: nowMs,
        lastError: `HTTP ${res.status}`,
      };
      if (pluginDataDir && !cleanTag) {
        writeJsonAtomic(updateCachePath(pluginDataDir), nextCache);
      }
      return { ok: false, status: res.status, error: `HTTP ${res.status}`, ...summarizeCache(nextCache, currentVersion) };
    }

    const release = await res.json();
    if (!release || release.draft === true || (!cleanTag && release.prerelease === true)) {
      const nextCache = {
        ...(existing && typeof existing === 'object' ? existing : {}),
        checkedAt: nowMs,
        lastError: '',
      };
      if (pluginDataDir && !cleanTag) {
        writeJsonAtomic(updateCachePath(pluginDataDir), nextCache);
      }
      return { ok: true, cached: false, ...summarizeCache(nextCache, currentVersion) };
    }

    const tagName = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
    const latestVersion = normalizeVersion(tagName);
    const releaseUrl = typeof release.html_url === 'string' && isAllowedReleaseUrl(release.html_url, repo)
      ? release.html_url
      : `https://github.com/${repo}/releases`;
    const { assetName, assetUrl, sha256Url } = selectReleaseAssets(release, repo);

    const nextCache = {
      ...(existing && typeof existing === 'object' ? existing : {}),
      checkedAt: nowMs,
      lastError: '',
      tagName,
      latestVersion,
      releaseUrl,
      assetName,
      assetUrl,
      sha256Url,
      publishedAt: typeof release.published_at === 'string' ? release.published_at : '',
    };
    if (pluginDataDir && !cleanTag) {
      writeJsonAtomic(updateCachePath(pluginDataDir), nextCache);
    }

    return { ok: true, cached: false, ...summarizeCache(nextCache, currentVersion) };
  } catch (err) {
    const nextCache = {
      ...(existing && typeof existing === 'object' ? existing : {}),
      checkedAt: nowMs,
      lastError: err?.message || 'network_error',
    };
    if (pluginDataDir && !cleanTag) {
      writeJsonAtomic(updateCachePath(pluginDataDir), nextCache);
    }
    return { ok: false, error: err?.message || 'network_error', ...summarizeCache(nextCache, currentVersion) };
  }
}

function defaultExtractTarGz({ archivePath, destDir }) {
  execFileSync('tar', ['-xzf', archivePath, '-C', destDir], {
    windowsHide: true,
    timeout: 30000,
    stdio: 'pipe',
  });
}

function locateExtractedPluginRoot(destDir) {
  if (existsSync(join(destDir, 'plugin.json'))) {
    return destDir;
  }
  const entries = readdirSync(destDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const entry of entries) {
    const candidate = join(destDir, entry.name);
    if (existsSync(join(candidate, 'plugin.json'))) {
      return candidate;
    }
  }
  throw new Error('Extracted archive does not contain plugin.json');
}

export async function installReleaseUpdate({
  pluginDataDir,
  pluginRoot = resolvePluginRoot(),
  targetDir = '',
  version = '',
  fetchImpl = globalThis.fetch,
  extractFn = defaultExtractTarGz,
  repo = DEFAULT_UPDATE_REPO,
  nowMs = Date.now(),
  timeoutMs = 30000,
} = {}) {
  const previousVersion = readInstalledVersion(pluginRoot);
  const tag = typeof version === 'string' && version.trim()
    ? (version.trim().startsWith('v') ? version.trim() : `v${version.trim()}`)
    : '';
  const check = await checkForUpdate({
    pluginDataDir,
    pluginRoot,
    fetchImpl,
    force: true,
    nowMs,
    repo,
    tag,
    timeoutMs: Math.min(timeoutMs, 10000),
  });
  if (!check.ok) {
    return { ok: false, code: 'CHECK_FAILED', error: check.error || 'Failed to query latest release', previousVersion };
  }
  if (!check.latestVersion || !check.assetUrl) {
    return { ok: false, code: 'NO_RELEASE_ASSET', error: 'No downloadable release archive found', previousVersion };
  }
  if (!tag && !check.updateAvailable) {
    return {
      ok: true,
      updated: false,
      alreadyLatest: true,
      previousVersion,
      updatedVersion: check.latestVersion,
      releaseUrl: check.releaseUrl,
      reloadRequired: check.reloadRequired,
    };
  }
  if (!isAllowedReleaseUrl(check.assetUrl, repo)) {
    return { ok: false, code: 'UNTRUSTED_URL', error: 'Release download URL is not allowed', previousVersion };
  }

  const archiveRes = await fetchImpl(check.assetUrl, {
    method: 'GET',
    headers: { 'User-Agent': `agy-auto-context/${previousVersion}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!archiveRes.ok) {
    return { ok: false, code: 'DOWNLOAD_FAILED', error: `Download failed: HTTP ${archiveRes.status}`, previousVersion };
  }
  const archiveBuf = Buffer.from(await archiveRes.arrayBuffer());
  if (archiveBuf.length === 0 || archiveBuf.length > MAX_ARCHIVE_BYTES) {
    return { ok: false, code: 'INVALID_ARCHIVE_SIZE', error: 'Downloaded archive size is invalid', previousVersion };
  }

  let verifiedSha256 = false;
  if (check.sha256Url) {
    if (!isAllowedReleaseUrl(check.sha256Url, repo)) {
      return { ok: false, code: 'UNTRUSTED_CHECKSUM_URL', error: 'Checksum URL is not allowed', previousVersion };
    }
    const sumRes = await fetchImpl(check.sha256Url, {
      method: 'GET',
      headers: { 'User-Agent': `agy-auto-context/${previousVersion}` },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 10000)),
    });
    if (!sumRes.ok) {
      return { ok: false, code: 'CHECKSUM_DOWNLOAD_FAILED', error: `Checksum download failed: HTTP ${sumRes.status}`, previousVersion };
    }
    const sumText = await sumRes.text();
    const expectedHash = parseSha256Sums(sumText, check.assetName);
    if (!expectedHash) {
      return { ok: false, code: 'CHECKSUM_MISSING', error: 'SHA-256 entry missing for release archive', previousVersion };
    }
    const actualHash = createHash('sha256').update(archiveBuf).digest('hex');
    if (actualHash !== expectedHash) {
      return { ok: false, code: 'CHECKSUM_MISMATCH', error: 'SHA-256 verification failed', previousVersion };
    }
    verifiedSha256 = true;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'dynctx-update-'));
  const archivePath = join(workDir, 'release.tar.gz');
  const extractDir = join(workDir, 'extracted');
  try {
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, archiveBuf);
    await extractFn({ archivePath, destDir: extractDir, buffer: archiveBuf });
    const extractedRoot = locateExtractedPluginRoot(extractDir);
    const manifest = validatePluginSourceDir(extractedRoot);
    const manifestVersion = normalizeVersion(manifest.version || '');
    if (manifestVersion && check.latestVersion && compareSemver(manifestVersion, check.latestVersion) !== 0) {
      return {
        ok: false,
        code: 'VERSION_MISMATCH',
        error: `Archive version (${manifestVersion}) does not match release (${check.latestVersion})`,
        previousVersion,
      };
    }

    const resolvedTarget = resolveUpdateTargetDir({ pluginRoot, targetDir });
    syncPluginFiles({ sourceDir: extractedRoot, targetDir: resolvedTarget });

    if (pluginDataDir) {
      const existing = readJsonSafe(updateCachePath(pluginDataDir), {}) || {};
      writeJsonAtomic(updateCachePath(pluginDataDir), {
        ...existing,
        checkedAt: nowMs,
        lastError: '',
        latestVersion: manifestVersion || check.latestVersion,
        installedVersion: manifestVersion || check.latestVersion,
        tagName: check.tagName,
        releaseUrl: check.releaseUrl,
      });
    }

    return {
      ok: true,
      updated: true,
      previousVersion,
      updatedVersion: manifestVersion || check.latestVersion,
      targetDir: resolvedTarget,
      verifiedSha256,
      releaseUrl: check.releaseUrl,
      reloadRequired: true,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'INSTALL_FAILED',
      error: err?.message || 'Failed to install update',
      previousVersion,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
