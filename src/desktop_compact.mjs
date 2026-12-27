import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT_PATH = resolve(__dirname, '..', 'native', 'win-compact.ps1');
const PREFLIGHT_TIMEOUT_MS = 4500;

export function resolveNativeCompactScript(scriptPath = '') {
  if (scriptPath && typeof scriptPath === 'string') return scriptPath;
  return DEFAULT_SCRIPT_PATH;
}

export function isNativeCompactSupported({
  platform = process.platform,
  scriptPath = '',
} = {}) {
  if (platform !== 'win32') return false;
  return existsSync(resolveNativeCompactScript(scriptPath));
}

export function runWindowsHelper({
  action,
  payload,
  scriptPath = '',
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const resolvedScript = resolveNativeCompactScript(scriptPath);
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolvePromise(val);
    };

    let child;
    try {
      child = spawnImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', resolvedScript, '-Action', action],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
    } catch (err) {
      finish({ ok: false, reason: `spawn_failed:${err?.message || err}` });
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, reason: 'preflight_timeout' });
    }, timeoutMs);

    const outChunks = [];
    const errChunks = [];
    child.stdout?.on('data', (c) => outChunks.push(c));
    child.stderr?.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, reason: `spawn_error:${err?.message || err}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const rawOut = Buffer.concat(outChunks).toString('utf-8').trim();
      if (!rawOut) {
        const rawErr = Buffer.concat(errChunks).toString('utf-8').trim();
        finish({ ok: false, reason: rawErr || `exit_${code}` });
        return;
      }
      const lastLine = rawOut.split(/\r?\n/).filter(Boolean).pop() || rawOut;
      try {
        const parsed = JSON.parse(lastLine);
        finish(parsed && typeof parsed === 'object' ? parsed : { ok: false, reason: 'invalid_json' });
      } catch {
        finish({ ok: false, reason: 'parse_failed' });
      }
    });

    try {
      child.stdin?.write(JSON.stringify(payload || {}), 'utf-8');
      child.stdin?.end();
    } catch {
      clearTimeout(timer);
      finish({ ok: false, reason: 'stdin_write_failed' });
    }
  });
}

export async function preflightNativeCompact({
  expectedTitle = '',
  platform = process.platform,
  scriptPath = '',
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  if (!isNativeCompactSupported({ platform, scriptPath })) {
    return { ok: false, reason: 'unsupported_platform' };
  }
  const res = await runWindowsHelper({
    action: 'preflight',
    payload: { expectedTitle },
    scriptPath,
    timeoutMs,
    spawnImpl,
  });
  if (!res?.ok) {
    return { ok: false, reason: res?.reason || 'preflight_failed' };
  }
  if (res.composerEmpty === false) {
    return { ok: false, reason: 'composer_not_empty', ...res };
  }
  return res;
}

export function launchNativeCompact({
  job,
  platform = process.platform,
  scriptPath = '',
  spawnImpl = spawn,
} = {}) {
  if (!isNativeCompactSupported({ platform, scriptPath })) {
    return { ok: false, reason: 'unsupported_platform' };
  }
  const resolvedScript = resolveNativeCompactScript(scriptPath);
  try {
    const child = spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', resolvedScript, '-Action', 'compact'],
      {
        detached: true,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    child.stdin?.write(JSON.stringify(job || {}), 'utf-8');
    child.stdin?.end();
    if (typeof child.unref === 'function') {
      child.unref();
    }
    return { ok: true, pid: child.pid || 0 };
  } catch (err) {
    return { ok: false, reason: `launch_failed:${err?.message || err}` };
  }
}

export function createDesktopCompactDriver({
  platform = process.platform,
  scriptPath = '',
  spawnImpl = spawn,
} = {}) {
  return {
    isSupported() {
      return isNativeCompactSupported({ platform, scriptPath });
    },
    preflight(expectedTitle = '') {
      return preflightNativeCompact({ expectedTitle, platform, scriptPath, spawnImpl });
    },
    launch(job) {
      return launchNativeCompact({ job, platform, scriptPath, spawnImpl });
    },
  };
}
