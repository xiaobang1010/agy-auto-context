import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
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
    return {
      ok: false,
      reason: res?.reason || 'preflight_failed',
      windowTitle: res?.windowTitle || '',
      conversationLabel: res?.conversationLabel || '',
    };
  }
  if (res.composerEmpty === false) {
    return { ok: false, reason: 'composer_not_empty', ...res };
  }
  return res;
}

function appendHelperLog(logPath, message) {
  if (!logPath || typeof logPath !== 'string') return;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${new Date().toISOString()} [launcher] ${message}\n`, 'utf-8');
  } catch {}
}

export function launchNativeCompact({
  job,
  platform = process.platform,
  scriptPath = '',
  spawnImpl = spawn,
  onExit = null,
} = {}) {
  if (!isNativeCompactSupported({ platform, scriptPath })) {
    return { ok: false, reason: 'unsupported_platform' };
  }
  const resolvedScript = resolveNativeCompactScript(scriptPath);
  const logPath = typeof job?.logPath === 'string' ? job.logPath : '';
  try {
    const child = spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', resolvedScript, '-Action', 'compact'],
      {
        detached: false,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    const errChunks = [];
    child.stderr?.on('data', (c) => errChunks.push(c));
    child.on?.('error', (err) => {
      appendHelperLog(logPath, `spawn error: ${err?.message || err}`);
      if (typeof onExit === 'function') {
        try { onExit({ code: -1, error: err?.message || String(err) }); } catch {}
      }
    });
    child.on?.('close', (code) => {
      const stderrText = Buffer.concat(errChunks).toString('utf-8').trim();
      if (code !== 0 || stderrText) {
        appendHelperLog(logPath, `helper exited code=${code}${stderrText ? ` stderr=${stderrText}` : ''}`);
      }
      if (typeof onExit === 'function') {
        try { onExit({ code, stderr: stderrText }); } catch {}
      }
    });
    child.stdin?.write(JSON.stringify(job || {}), 'utf-8');
    child.stdin?.end();
    if (typeof child.unref === 'function') {
      child.unref();
    }
    return { ok: true, pid: child.pid || 0 };
  } catch (err) {
    appendHelperLog(logPath, `launch failed: ${err?.message || err}`);
    return { ok: false, reason: `launch_failed:${err?.message || err}` };
  }
}

export async function listActiveWindowTitles({
  platform = process.platform,
  scriptPath = '',
  timeoutMs = 2000,
  spawnImpl = spawn,
} = {}) {
  if (!isNativeCompactSupported({ platform, scriptPath })) {
    return { ok: false, reason: 'unsupported_platform', titles: [] };
  }
  const res = await runWindowsHelper({
    action: 'titles',
    payload: {},
    scriptPath,
    timeoutMs,
    spawnImpl,
  });
  if (!res?.ok) {
    return { ok: false, reason: res?.reason || 'titles_failed', titles: [] };
  }
  const titles = Array.isArray(res.titles)
    ? res.titles.filter((t) => typeof t === 'string')
    : (typeof res.titles === 'string' && res.titles ? [res.titles] : []);
  return { ok: true, titles };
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
    listActiveTitles() {
      return listActiveWindowTitles({ platform, scriptPath, spawnImpl });
    },
    preflight(expectedTitle = '') {
      return preflightNativeCompact({ expectedTitle, platform, scriptPath, spawnImpl });
    },
    launch(job, options = {}) {
      return launchNativeCompact({ job, platform, scriptPath, spawnImpl, ...options });
    },
  };
}
