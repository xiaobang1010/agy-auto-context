import { join } from 'node:path';
import { SUPPORTED_LOCALES, normalizeLocale } from './i18n.mjs';
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';

export const CONFIG_LIMITS = Object.freeze({
  hotMaxContextK: { min: 100, max: 2000 },
  coldIdleMinutes: { min: 10, max: 1440 },
  coldMinContextK: { min: 50, max: 2000 },
});

const COMPACTION_MODEL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

export function normalizeCompactionModel(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'same') return 'same';
  if (lower === 'local' || lower === 'auto') return '';
  if (!COMPACTION_MODEL_RE.test(trimmed)) return '';
  return trimmed;
}

export const OLD_SESSION_ACTIONS = Object.freeze(['archive', 'keep', 'delete']);

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  nativeCompact: true,
  checkUpdates: true,
  hotMaxContextK: 300,
  coldIdleMinutes: 45,
  coldMinContextK: 100,
  language: 'auto',
  compactionModel: 'same',
  oldSessionAction: 'archive',
});

function parseFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}

export function validateConfig(input, { partial = false, base = DEFAULT_CONFIG } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_TYPE', error: 'Config must be an object' };
  }
  const merged = partial ? { ...DEFAULT_CONFIG, ...base } : { ...DEFAULT_CONFIG };

  if (Object.prototype.hasOwnProperty.call(input, 'enabled')) {
    if (typeof input.enabled !== 'boolean') {
      return { ok: false, code: 'INVALID_ENABLED', error: 'enabled must be a boolean' };
    }
    merged.enabled = input.enabled;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'nativeCompact')) {
    if (typeof input.nativeCompact !== 'boolean') {
      return { ok: false, code: 'INVALID_NATIVE_COMPACT', error: 'nativeCompact must be a boolean' };
    }
    merged.nativeCompact = input.nativeCompact;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'checkUpdates')) {
    if (typeof input.checkUpdates !== 'boolean') {
      return { ok: false, code: 'INVALID_CHECK_UPDATES', error: 'checkUpdates must be a boolean' };
    }
    merged.checkUpdates = input.checkUpdates;
  }

  for (const field of ['hotMaxContextK', 'coldIdleMinutes', 'coldMinContextK']) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      const n = parseFiniteNumber(input[field]);
      const lim = CONFIG_LIMITS[field];
      if (!Number.isFinite(n) || n < lim.min || n > lim.max) {
        return {
          ok: false,
          code: 'OUT_OF_RANGE',
          error: `${field} must be between ${lim.min} and ${lim.max}`,
        };
      }
      merged[field] = Math.round(n);
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'language')) {
    const rawLang = typeof input.language === 'string' ? input.language.trim() : '';
    if (rawLang === 'auto') {
      merged.language = 'auto';
    } else {
      const norm = normalizeLocale(rawLang);
      if (!norm || !SUPPORTED_LOCALES.includes(norm)) {
        return { ok: false, code: 'INVALID_LANGUAGE', error: `Unsupported language: ${rawLang}` };
      }
      merged.language = norm;
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, 'compactionModel')) {
    const normModel = normalizeCompactionModel(input.compactionModel);
    if (!normModel) {
      return {
        ok: false,
        code: 'INVALID_COMPACTION_MODEL',
        error: 'compactionModel must be "same" or a valid model ID',
      };
    }
    merged.compactionModel = normModel;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'oldSessionAction')) {
    const rawAction = typeof input.oldSessionAction === 'string' ? input.oldSessionAction.trim().toLowerCase() : '';
    if (!OLD_SESSION_ACTIONS.includes(rawAction)) {
      return {
        ok: false,
        code: 'INVALID_OLD_SESSION_ACTION',
        error: `oldSessionAction must be one of: ${OLD_SESSION_ACTIONS.join(', ')}`,
      };
    }
    merged.oldSessionAction = rawAction;
  }

  if (merged.coldMinContextK > merged.hotMaxContextK) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      error: 'coldMinContextK cannot exceed hotMaxContextK',
    };
  }

  return { ok: true, config: merged };
}

export function configFilePath(pluginDataDir) {
  return join(pluginDataDir, 'config.json');
}

export function loadConfig(pluginDataDir) {
  const raw = readJsonSafe(configFilePath(pluginDataDir), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_CONFIG };
  }
  const checked = validateConfig(raw, { partial: true, base: DEFAULT_CONFIG });
  if (checked.ok) return checked.config;

  const safe = { ...DEFAULT_CONFIG };
  if (typeof raw.enabled === 'boolean') safe.enabled = raw.enabled;
  if (typeof raw.nativeCompact === 'boolean') safe.nativeCompact = raw.nativeCompact;
  if (typeof raw.checkUpdates === 'boolean') safe.checkUpdates = raw.checkUpdates;
  for (const field of ['hotMaxContextK', 'coldIdleMinutes', 'coldMinContextK']) {
    const n = parseFiniteNumber(raw[field]);
    const lim = CONFIG_LIMITS[field];
    if (Number.isFinite(n)) {
      safe[field] = Math.min(lim.max, Math.max(lim.min, Math.round(n)));
    }
  }
  if (safe.coldMinContextK > safe.hotMaxContextK) {
    safe.coldMinContextK = Math.min(DEFAULT_CONFIG.coldMinContextK, safe.hotMaxContextK);
  }
  if (typeof raw.language === 'string') {
    const t = raw.language.trim();
    safe.language = t === 'auto' ? 'auto' : (normalizeLocale(t) || 'auto');
  }
  if (typeof raw.compactionModel === 'string') {
    const m = normalizeCompactionModel(raw.compactionModel);
    if (m) safe.compactionModel = m;
  }
  if (typeof raw.oldSessionAction === 'string') {
    const a = raw.oldSessionAction.trim().toLowerCase();
    if (OLD_SESSION_ACTIONS.includes(a)) safe.oldSessionAction = a;
  }
  return safe;
}

export function saveConfig(pluginDataDir, patch) {
  const current = loadConfig(pluginDataDir);
  const checked = validateConfig(patch, { partial: true, base: current });
  if (!checked.ok) {
    const err = new Error(checked.error);
    err.code = checked.code;
    throw err;
  }
  writeJsonAtomic(configFilePath(pluginDataDir), checked.config);
  return checked.config;
}
