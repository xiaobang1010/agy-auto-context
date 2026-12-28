import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const RUNTIME_ITEMS = [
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
];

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

export function installLocalPlugin({ targetDir = resolveInstallTarget() } = {}) {
  mkdirSync(targetDir, { recursive: true });
  for (const item of RUNTIME_ITEMS) {
    const src = join(REPO_ROOT, item);
    const dst = join(targetDir, item);
    if (!existsSync(src)) continue;
    cpSync(src, dst, { recursive: true, force: true });
    if (lstatSync(src).isDirectory()) {
      pruneStaleEntries(src, dst);
    }
  }
  return targetDir;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const idx = process.argv.indexOf('--target');
  const customTarget = idx >= 0 ? (process.argv[idx + 1] || '') : '';
  const installed = installLocalPlugin({ targetDir: resolveInstallTarget(customTarget) });
  process.stdout.write(`Installed Dynamic Context plugin to ${installed}\n`);
}
