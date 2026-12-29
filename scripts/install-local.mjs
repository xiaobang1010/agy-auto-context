import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveInstallTarget, syncPluginFiles } from '../src/installer.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export { resolveInstallTarget };

export function installLocalPlugin({ targetDir = resolveInstallTarget() } = {}) {
  return syncPluginFiles({ sourceDir: REPO_ROOT, targetDir }).targetDir;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const idx = process.argv.indexOf('--target');
  const customTarget = idx >= 0 ? (process.argv[idx + 1] || '') : '';
  const installed = installLocalPlugin({ targetDir: resolveInstallTarget(customTarget) });
  process.stdout.write(`Installed Dynamic Context plugin to ${installed}\n`);
}
