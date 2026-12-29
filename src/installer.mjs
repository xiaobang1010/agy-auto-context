import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const RUNTIME_ITEMS = Object.freeze([
  'plugin.json',
  'hooks.json',
  'package.json',
  'README.md',
  'assets',
  'native',
  'rules',
  'skills',
  'sidecars',
  'src',
]);

export function resolveInstallTarget(customTarget = '') {
  if (customTarget && customTarget.trim()) return resolve(customTarget.trim());
  return resolve(homedir(), '.gemini', 'config', 'plugins', 'agy-auto-context');
}

function pruneStaleEntries(srcDir, dstDir) {
  if (!existsSync(dstDir)) return;
  const srcNames = new Set(readdirSync(srcDir));
  for (const entry of readdirSync(dstDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (!srcNames.has(entry.name)) {
      try {
        rmSync(dstPath, { recursive: true, force: true });
      } catch {}
      continue;
    }
    if (entry.isDirectory() && lstatSync(srcPath).isDirectory()) {
      pruneStaleEntries(srcPath, dstPath);
    }
  }
}

export function validatePluginSourceDir(sourceDir) {
  const manifestPath = join(sourceDir, 'plugin.json');
  const sidecarEntry = join(sourceDir, 'src', 'sidecar.mjs');
  if (!existsSync(manifestPath) || !existsSync(sidecarEntry)) {
    throw new Error('Invalid plugin bundle: missing plugin.json or src/sidecar.mjs');
  }
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch {
    throw new Error('Invalid plugin bundle: malformed plugin.json');
  }
  if (!manifest || manifest.name !== 'dynamic-context') {
    throw new Error('Invalid plugin bundle: unexpected plugin name');
  }
  return manifest;
}

export function syncPluginFiles({ sourceDir, targetDir = resolveInstallTarget() } = {}) {
  const resolvedSrc = resolve(sourceDir);
  const resolvedDst = resolve(targetDir);
  const manifest = validatePluginSourceDir(resolvedSrc);
  mkdirSync(resolvedDst, { recursive: true });
  for (const item of RUNTIME_ITEMS) {
    const src = join(resolvedSrc, item);
    const dst = join(resolvedDst, item);
    if (!existsSync(src)) continue;
    cpSync(src, dst, { recursive: true, force: true });
    if (lstatSync(src).isDirectory()) {
      pruneStaleEntries(src, dst);
    }
  }
  return { targetDir: resolvedDst, manifest };
}
