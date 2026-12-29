import { MESSAGES, getMessages } from './i18n.mjs';

export function renderAuxPaneHtml({ initialLocale = 'en' } = {}) {
  const initialMsg = getMessages(initialLocale);
  const safeDictJson = JSON.stringify(MESSAGES).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="${initialLocale}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${initialMsg.productName}</title>
<style>
  :root {
    color-scheme: light dark;
    --background: #fafafa;
    --foreground: #18181b;
    --card: #ffffff;
    --border: #e4e4e7;
    --muted-foreground: #71717a;
    --primary: #2563eb;
    --success: #16a34a;
    --warning: #d97706;
    --error: #dc2626;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --background: #09090b;
      --foreground: #f4f4f5;
      --card: #111114;
      --border: #242429;
      --muted-foreground: #8e8e98;
      --primary: #3b82f6;
      --success: #22c55e;
      --warning: #f59e0b;
      --error: #ef4444;
    }
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    min-height: 100%;
    background: var(--background);
    color: var(--foreground);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    max-width: 520px;
    width: 100%;
    margin: 0 auto;
    padding: 28px 20px 40px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 4px;
  }
  .title {
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--foreground);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--muted-foreground);
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--card);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--success);
    flex-shrink: 0;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
  }
  .hero {
    display: flex;
    align-items: center;
    gap: 28px;
    padding: 24px;
  }
  .ring-box {
    position: relative;
    width: 124px;
    height: 124px;
    flex-shrink: 0;
  }
  .ring-svg {
    display: block;
    transform: rotate(-90deg);
  }
  .ring-track {
    fill: none;
    stroke: var(--border);
    stroke-width: 9;
  }
  .ring-arc {
    fill: none;
    stroke: var(--primary);
    stroke-width: 9;
    stroke-linecap: round;
    stroke-dasharray: 301.59;
    stroke-dashoffset: 301.59;
    transition: stroke-dashoffset 220ms ease, stroke 180ms ease;
  }
  .ring-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
  }
  .ring-pct {
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  .ring-sub {
    font-size: 11px;
    color: var(--muted-foreground);
    margin-top: 3px;
  }
  .metrics {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .metric-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  .metric-divider {
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }
  .muted { color: var(--muted-foreground); }
  .nums { font-variant-numeric: tabular-nums; }
  .hit-val { font-size: 15px; font-weight: 600; }
  .savings-val { font-weight: 600; }
  .list-card {
    overflow: hidden;
  }
  .list-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 20px;
    border-bottom: 1px solid var(--border);
  }
  .list-row:last-child { border-bottom: 0; }
  .row-meta { min-width: 0; }
  .row-title {
    font-size: 13px;
    font-weight: 500;
    color: var(--foreground);
  }
  .row-desc {
    font-size: 11px;
    color: var(--muted-foreground);
    margin-top: 2px;
  }
  .toggle {
    position: relative;
    width: 36px;
    height: 20px;
    border-radius: 999px;
    background: var(--primary);
    border: 0;
    cursor: pointer;
    transition: background-color 160ms ease;
    flex-shrink: 0;
  }
  .toggle::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 18px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    transition: left 160ms ease;
  }
  .toggle[aria-checked="false"] {
    background: var(--border);
  }
  .toggle[aria-checked="false"]::after {
    left: 2px;
  }
  .list-row.disabled-row {
    opacity: 0.45;
  }
  .list-row.disabled-row .toggle {
    cursor: not-allowed;
  }
  .input-wrap {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .num-input {
    width: 68px;
    padding: 5px 8px;
    text-align: right;
    font: inherit;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--foreground);
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 7px;
  }
  .sel-input {
    min-width: 150px;
    max-width: 220px;
    padding: 5px 8px;
    font: inherit;
    font-size: 12px;
    color: var(--foreground);
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 7px;
    cursor: pointer;
  }
  .unit {
    width: 30px;
    font-size: 12px;
    color: var(--muted-foreground);
  }
  .err-msg {
    padding: 0 4px;
    color: var(--error);
    font-size: 12px;
  }
  .btn-subtle {
    padding: 5px 11px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--background);
    color: var(--foreground);
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    flex-shrink: 0;
    transition: border-color 140ms ease;
  }
  .btn-subtle:hover { border-color: var(--primary); color: var(--primary); }
  .hist-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .hist-toolbar-left {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .hist-toolbar-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .hist-count {
    font-size: 11px;
    color: var(--muted-foreground);
    font-variant-numeric: tabular-nums;
  }
  .hist-search-wrap {
    position: relative;
  }
  .hist-search {
    width: 100%;
    padding: 7px 78px 7px 10px;
    font: inherit;
    font-size: 12px;
    color: var(--foreground);
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  .hist-search:focus {
    outline: none;
    border-color: var(--primary);
  }
  .hist-match-badge {
    position: absolute;
    right: 10px;
    top: 50%;
    transform: translateY(-50%);
    font-size: 11px;
    color: var(--primary);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }
  .hist-date-group {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .hist-date-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 2px;
    font-size: 11px;
    color: var(--muted-foreground);
    font-variant-numeric: tabular-nums;
  }
  .hist-date-line {
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .hist-seg {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
  }
  .hist-seg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 12px;
    font-size: 12px;
    cursor: pointer;
    user-select: none;
    transition: background 120ms ease;
  }
  .hist-seg-head:hover {
    background: rgba(127, 127, 140, 0.06);
  }
  .hist-seg.open .hist-seg-head {
    border-bottom: 1px solid var(--border);
  }
  .hist-seg-left {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex: 1;
  }
  .hist-chevron {
    width: 12px;
    height: 12px;
    color: var(--muted-foreground);
    flex-shrink: 0;
    transition: transform 140ms ease;
  }
  .hist-seg.open .hist-chevron {
    transform: rotate(90deg);
  }
  .hist-num {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    font-weight: 600;
    color: var(--primary);
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .hist-seg-title { font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hist-seg-meta { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; font-size: 11px; color: var(--muted-foreground); }
  .hist-tag {
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--background);
    font-size: 10.5px;
  }
  .hist-tag.current { border-color: var(--success); color: var(--success); }
  .btn-copy-ref {
    padding: 2px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--background);
    color: var(--foreground);
    font: inherit;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    flex-shrink: 0;
    transition: border-color 120ms ease, color 120ms ease;
  }
  .btn-copy-ref:hover { border-color: var(--primary); color: var(--primary); }
  .btn-copy-ref.copied { border-color: var(--success); color: var(--success); }
  .hist-items { padding: 12px 14px; display: flex; flex-direction: column; gap: 12px; }
  .hist-msg {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--border);
  }
  .hist-msg:last-child { padding-bottom: 0; border-bottom: 0; }
  .hist-msg.user {
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 9px 12px;
  }
  .hist-role { font-size: 11px; font-weight: 600; color: var(--muted-foreground); }
  .hist-role.user { color: var(--primary); }
  .hist-body { font-size: 12.5px; line-height: 1.6; word-break: break-word; color: var(--foreground); display: flex; flex-direction: column; gap: 6px; }
  .hist-tools { font-size: 11px; color: var(--muted-foreground); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .hist-empty { padding: 18px; text-align: center; font-size: 12px; color: var(--muted-foreground); }
  .md-p { margin: 0; }
  .md-h { font-weight: 650; color: var(--foreground); margin-top: 4px; line-height: 1.4; }
  .md-h1 { font-size: 14px; }
  .md-h2 { font-size: 13.5px; }
  .md-h3, .md-h4 { font-size: 12.5px; }
  .md-ul, .md-ol { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 3px; }
  .md-quote {
    margin: 0;
    padding: 4px 10px;
    border-left: 2px solid var(--primary);
    background: var(--background);
    border-radius: 0 6px 6px 0;
    color: var(--muted-foreground);
  }
  .md-hr { border: 0; border-top: 1px solid var(--border); margin: 4px 0; }
  .md-pre {
    margin: 0;
    padding: 8px 10px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--background);
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre;
  }
  .md-code {
    padding: 1px 5px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--background);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
  }
  .md-link { color: var(--primary); text-decoration: underline; text-underline-offset: 2px; }
  .md-ref {
    padding: 0 4px;
    border-radius: 4px;
    background: var(--background);
    border: 1px solid var(--border);
    color: var(--primary);
    font-size: 11.5px;
  }
  .md-hl {
    background: rgba(245, 158, 11, 0.32);
    color: var(--foreground);
    padding: 0 2px;
    border-radius: 3px;
  }
  .update-dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--primary);
    margin-left: 6px;
    vertical-align: middle;
  }
  .update-link {
    font-size: 11.5px;
    color: var(--muted-foreground);
    text-decoration: none;
    white-space: nowrap;
  }
  .update-link:hover { color: var(--primary); text-decoration: underline; }
  .desc-ok { color: var(--success) !important; }
  .desc-err { color: var(--error) !important; }
  .check-row-controls {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .hidden { display: none !important; }
  @media (max-width: 400px) {
    .wrap { padding: 16px 12px 28px; }
    .hero { flex-direction: column; gap: 18px; padding: 20px 16px; }
    .metrics { width: 100%; }
    .list-row { padding: 12px 14px; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div id="title" class="title">${initialMsg.productName}</div>
    <span class="badge"><span id="status-dot" class="dot" style="background:var(--muted-foreground)"></span><span id="status-text">${initialMsg.noActiveSession}</span></span>
  </div>

  <div id="main-view" style="display:flex;flex-direction:column;gap:14px;">
  <div id="hero-card" class="card hero hidden">
    <div class="ring-box">
      <svg class="ring-svg" viewBox="0 0 120 120" width="124" height="124" aria-hidden="true">
        <circle class="ring-track" cx="60" cy="60" r="48"></circle>
        <circle id="ring-arc" class="ring-arc" cx="60" cy="60" r="48"></circle>
      </svg>
      <div class="ring-center">
        <span id="ring-pct" class="ring-pct nums">0%</span>
        <span id="ring-sub" class="ring-sub nums">0K / 300K</span>
      </div>
    </div>

    <div class="metrics">
      <div class="metric-row">
        <span id="lbl-hit" class="muted">${initialMsg.cacheHitRate}</span>
        <span style="display:flex;flex-direction:column;align-items:flex-end;gap:1px;">
          <span id="val-hit" class="hit-val nums">--</span>
          <span id="val-hit-sub" class="muted nums hidden" style="font-size:10.5px;line-height:1.2;"></span>
        </span>
      </div>
      <div class="metric-row">
        <span id="lbl-idle" class="muted">${initialMsg.idleTime}</span>
        <span id="val-idle" class="nums">0m / 45m</span>
      </div>
      <div id="savings-row" class="metric-row metric-divider hidden">
        <span id="lbl-savings" class="muted">${initialMsg.totalSaved}</span>
        <span id="val-savings" class="savings-val nums">--</span>
      </div>
      <div id="quota-row" class="metric-row hidden">
        <span id="lbl-quota" class="muted">${initialMsg.quotaMultiplierLabel}</span>
        <span id="val-quota" class="savings-val nums">--</span>
      </div>
    </div>
  </div>

  <div id="history-card" class="card list-card hidden">
    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-history-title" class="row-title">${initialMsg.historyCardTitle}</div>
        <div id="desc-history" class="row-desc"></div>
      </div>
      <button id="btn-view-history" class="btn-subtle" type="button">${initialMsg.historyViewBtn}</button>
    </div>
  </div>

  <div class="card list-card">
    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-enabled" class="row-title">${initialMsg.autoContinue}</div>
        <div id="desc-enabled" class="row-desc">${initialMsg.autoContinueDesc}</div>
      </div>
      <button id="btn-enabled" class="toggle" type="button" role="switch" aria-checked="true" aria-label="${initialMsg.autoContinue}"></button>
    </div>

    <div id="row-native-compact" class="list-row">
      <div class="row-meta">
        <div id="lbl-native-compact" class="row-title">${initialMsg.nativeCompact}</div>
        <div id="desc-native-compact" class="row-desc">${initialMsg.nativeCompactDesc}</div>
      </div>
      <button id="btn-native-compact" class="toggle" type="button" role="switch" aria-checked="true" aria-label="${initialMsg.nativeCompact}"></button>
    </div>

    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-max" class="row-title">${initialMsg.maxContext}</div>
        <div id="desc-max" class="row-desc">${initialMsg.maxContextDesc}</div>
      </div>
      <span class="input-wrap">
        <input id="in-max" class="num-input" type="number" min="100" max="2000" step="10" value="300" />
        <span class="unit">K</span>
      </span>
    </div>

    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-idle-lim" class="row-title">${initialMsg.idleDuration}</div>
        <div id="desc-idle-lim" class="row-desc">${initialMsg.idleDurationDesc}</div>
      </div>
      <span class="input-wrap">
        <input id="in-idle" class="num-input" type="number" min="10" max="1440" step="5" value="45" />
        <span id="unit-min" class="unit">${initialMsg.unitMin}</span>
      </span>
    </div>

    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-min" class="row-title">${initialMsg.minTrigger}</div>
        <div id="desc-min" class="row-desc">${initialMsg.minTriggerDesc}</div>
      </div>
      <span class="input-wrap">
        <input id="in-min" class="num-input" type="number" min="50" max="2000" step="10" value="100" />
        <span class="unit">K</span>
      </span>
    </div>

    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-compaction-model" class="row-title">${initialMsg.compactionModel}</div>
        <div id="desc-compaction-model" class="row-desc">${initialMsg.compactionModelDesc}</div>
      </div>
      <select id="sel-compaction-model" class="sel-input" aria-label="${initialMsg.compactionModel}">
        <option value="same">${initialMsg.optModelSame}</option>
      </select>
    </div>

    <div class="list-row">
      <div class="row-meta">
        <div id="lbl-old-action" class="row-title">${initialMsg.oldSessionAction}</div>
        <div id="desc-old-action" class="row-desc">${initialMsg.oldSessionActionDesc}</div>
      </div>
      <select id="sel-old-action" class="sel-input" aria-label="${initialMsg.oldSessionAction}">
        <option value="archive">${initialMsg.optOldArchive}</option>
        <option value="keep">${initialMsg.optOldKeep}</option>
        <option value="delete">${initialMsg.optOldDelete}</option>
      </select>
    </div>

    <div class="list-row">
      <div class="row-meta">
        <div class="row-title"><span id="lbl-check-updates">${initialMsg.checkUpdates}</span><span id="update-dot" class="update-dot hidden"></span></div>
        <div id="desc-check-updates" class="row-desc"></div>
      </div>
      <div class="check-row-controls">
        <a id="link-update-notes" class="update-link hidden" target="_blank" rel="noopener noreferrer">${initialMsg.updateNotesLink}</a>
        <button id="btn-install-update" class="btn-subtle hidden" type="button">${initialMsg.updateInstallBtn}</button>
        <button id="btn-check-update" class="btn-subtle" type="button">${initialMsg.updateCheckBtn}</button>
      </div>
    </div>
  </div>

  <div id="cfg-err" class="err-msg hidden"></div>
  </div>

  <div id="history-view" class="hidden" style="display:flex;flex-direction:column;gap:12px;">
    <div class="hist-toolbar">
      <div class="hist-toolbar-left">
        <button id="btn-history-back" class="btn-subtle" type="button">${initialMsg.historyBack}</button>
        <span id="hist-heading" class="title">${initialMsg.historyCardTitle}</span>
        <span id="hist-count" class="hist-count"></span>
      </div>
      <div class="hist-toolbar-right">
        <button id="btn-hist-sort" class="btn-subtle" type="button">${initialMsg.historySortNewest}</button>
        <button id="btn-hist-expand" class="btn-subtle" type="button">${initialMsg.historyExpandAll}</button>
      </div>
    </div>
    <div class="hist-search-wrap">
      <input id="hist-search" class="hist-search" type="search" placeholder="${initialMsg.historySearchPlaceholder}" />
      <span id="hist-match-badge" class="hist-match-badge hidden"></span>
    </div>
    <div id="hist-list" style="display:flex;flex-direction:column;gap:12px;"></div>
  </div>
</div>

<script>
(() => {
  const DICT = ${safeDictJson};
  const RING_CIRCUMFERENCE = 2 * Math.PI * 48;
  const POLL_MS = 3000;
  const $ = (id) => document.getElementById(id);

  function readHostConfig() {
    const injected = typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__ !== null
      ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
      : null;
    const rawSearch = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : (window.location.search || '');
    const search = rawSearch && !rawSearch.startsWith('?') ? '?' + rawSearch : rawSearch;
    const params = new URLSearchParams(search);
    const token = (injected && typeof injected.token === 'string' ? injected.token : null) || params.get('token') || '';
    const conversationId = (injected && typeof injected.conversationId === 'string' ? injected.conversationId : null) || params.get('conversationId') || '';
    const view = params.get('view') || '';
    return { token, conversationId, view };
  }

  const host = readHostConfig();
  let timerId = null;
  let saveTimerId = null;
  let activeController = null;
  let editing = false;
  let latestMsg = DICT.en;
  let lastConfig = {
    enabled: true,
    nativeCompact: true,
    checkUpdates: true,
    hotMaxContextK: 300,
    coldIdleMinutes: 45,
    coldMinContextK: 100,
    compactionModel: 'same',
    oldSessionAction: 'archive',
  };
  let lastUpdateInfo = null;
  let lastAvailableModels = [];
  let lastCompactionOptionsSig = '';
  let updateInstalling = false;
  let updateChecking = false;
  let updateErrorMsg = '';
  let updateStatusHint = '';
  let historyOpen = false;
  let autoOpenedHistory = false;
  let historySegments = [];
  let historyChainPath = '';
  let historySortDesc = true;
  let historyExpanded = new Set();
  let historyCopiedId = '';
  let historyCopyTimer = null;
  let lastChainSummary = { chainId: '', segmentCount: 0, hasHistory: false };

  function applyTheme(vars) {
    if (!vars || typeof vars !== 'object') return;
    for (const [k, v] of Object.entries(vars)) {
      document.documentElement.style.setProperty(k, v);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'theme-change' && event.data.payload && event.data.payload.cssVariables) {
      applyTheme(event.data.payload.cssVariables);
    }
  });

  function fmtUnit(value, unit) {
    if (value >= 100) return Math.round(value) + unit;
    if (value >= 10) return value.toFixed(1).replace(/\\.0$/, '') + unit;
    return value.toFixed(2).replace(/\\.?0+$/, '') + unit;
  }

  function fmtTokens(tokens) {
    const n = Math.max(0, Number(tokens) || 0);
    if (n >= 999500000) return fmtUnit(n / 1000000000, 'B');
    if (n >= 999500) return fmtUnit(n / 1000000, 'M');
    const k = n / 1000;
    if (k >= 100) return Math.round(k) + 'K';
    return k.toFixed(1) + 'K';
  }

  function applyLocale(locale) {
    const msg = DICT[locale] || DICT.en;
    latestMsg = msg;
    document.title = msg.productName;
    $('title').textContent = msg.productName;
    $('lbl-hit').textContent = msg.cacheHitRate;
    $('lbl-idle').textContent = msg.idleTime;
    $('lbl-quota').textContent = msg.quotaMultiplierLabel;
    $('lbl-enabled').textContent = msg.autoContinue;
    $('desc-enabled').textContent = msg.autoContinueDesc;
    $('btn-enabled').setAttribute('aria-label', msg.autoContinue);
    $('lbl-native-compact').textContent = msg.nativeCompact;
    $('desc-native-compact').textContent = msg.nativeCompactDesc;
    $('btn-native-compact').setAttribute('aria-label', msg.nativeCompact);
    $('lbl-max').textContent = msg.maxContext;
    $('desc-max').textContent = msg.maxContextDesc;
    $('lbl-idle-lim').textContent = msg.idleDuration;
    $('desc-idle-lim').textContent = msg.idleDurationDesc;
    $('lbl-min').textContent = msg.minTrigger;
    $('desc-min').textContent = msg.minTriggerDesc;
    $('unit-min').textContent = msg.unitMin;
    $('lbl-compaction-model').textContent = msg.compactionModel;
    $('desc-compaction-model').textContent = msg.compactionModelDesc;
    const cmSel = $('sel-compaction-model');
    cmSel.setAttribute('aria-label', msg.compactionModel);
    renderCompactionModelOptions(lastAvailableModels, lastConfig.compactionModel || 'same');
    $('lbl-old-action').textContent = msg.oldSessionAction;
    $('desc-old-action').textContent = msg.oldSessionActionDesc;
    $('lbl-check-updates').textContent = msg.checkUpdates;
    $('link-update-notes').textContent = msg.updateNotesLink;
    renderUpdateRow(lastUpdateInfo);
    const oaSel = $('sel-old-action');
    oaSel.setAttribute('aria-label', msg.oldSessionAction);
    oaSel.options[0].textContent = msg.optOldArchive;
    oaSel.options[1].textContent = msg.optOldKeep;
    oaSel.options[2].textContent = msg.optOldDelete;
    $('lbl-history-title').textContent = msg.historyCardTitle;
    $('btn-view-history').textContent = msg.historyViewBtn;
    $('btn-history-back').textContent = msg.historyBack;
    $('hist-heading').textContent = msg.historyCardTitle;
    $('hist-search').placeholder = msg.historySearchPlaceholder;
    $('btn-hist-sort').textContent = historySortDesc ? msg.historySortNewest : msg.historySortOldest;
    if (historyOpen) renderHistoryView();
    if (lastChainSummary.hasHistory) {
      $('desc-history').textContent = msg.historyCardDesc.replace('{count}', String(lastChainSummary.segmentCount));
    }
  }

  function updateStatusBadge(cfg, cur, pct, inPlaceCompacting) {
    const dot = $('status-dot');
    const txt = $('status-text');
    if (inPlaceCompacting) {
      dot.style.background = 'var(--primary)';
      txt.textContent = latestMsg.statusCompacting;
      return;
    }
    if (!cfg.enabled) {
      dot.style.background = 'var(--muted-foreground)';
      txt.textContent = latestMsg.statusPaused;
      return;
    }
    if (!cur || !cur.hasSession) {
      dot.style.background = 'var(--muted-foreground)';
      txt.textContent = latestMsg.noActiveSession;
      return;
    }
    if ((cur.idleMinutes || 0) >= cfg.coldIdleMinutes) {
      dot.style.background = 'var(--warning)';
      txt.textContent = latestMsg.statusCold;
      return;
    }
    if (pct >= 90) {
      dot.style.background = 'var(--warning)';
      txt.textContent = latestMsg.statusNearLimit;
      return;
    }
    dot.style.background = 'var(--success)';
    txt.textContent = latestMsg.statusHot;
  }

  function renderUpdateRow(info) {
    lastUpdateInfo = info || lastUpdateInfo;
    const dot = $('update-dot');
    const desc = $('desc-check-updates');
    const notesLink = $('link-update-notes');
    const installBtn = $('btn-install-update');
    const checkBtn = $('btn-check-update');

    desc.classList.remove('desc-ok', 'desc-err');

    if (updateErrorMsg) {
      desc.textContent = latestMsg.updateFailedPrefix + ' ' + updateErrorMsg;
      desc.classList.add('desc-err');
    } else if (lastUpdateInfo && lastUpdateInfo.reloadRequired && lastUpdateInfo.updatedToVersion) {
      desc.textContent = latestMsg.updateInstalledInline.replace('{version}', String(lastUpdateInfo.updatedToVersion));
      desc.classList.add('desc-ok');
    } else if (lastUpdateInfo && lastUpdateInfo.updateAvailable && lastUpdateInfo.latestVersion) {
      desc.textContent = latestMsg.updateAvailableInline
        .replace('{current}', String(lastUpdateInfo.currentVersion || '0.0.0'))
        .replace('{latest}', String(lastUpdateInfo.latestVersion));
    } else if (updateStatusHint) {
      desc.textContent = updateStatusHint;
    } else {
      const curVer = (lastUpdateInfo && lastUpdateInfo.currentVersion) ? String(lastUpdateInfo.currentVersion) : '1.0.0';
      desc.textContent = latestMsg.checkUpdatesDesc.replace('{version}', curVer);
    }

    const hasPendingUpdate = Boolean(
      lastUpdateInfo
      && lastUpdateInfo.updateAvailable
      && lastUpdateInfo.latestVersion
      && !lastUpdateInfo.reloadRequired
    );

    dot.classList.toggle('hidden', !hasPendingUpdate);
    if (hasPendingUpdate && lastUpdateInfo.releaseUrl) {
      notesLink.href = lastUpdateInfo.releaseUrl;
      notesLink.classList.remove('hidden');
    } else {
      notesLink.classList.add('hidden');
    }

    if (hasPendingUpdate) {
      installBtn.classList.remove('hidden');
      installBtn.disabled = updateInstalling;
      installBtn.textContent = updateInstalling ? latestMsg.updateInstallingBtn : latestMsg.updateInstallBtn;
      checkBtn.classList.add('hidden');
    } else {
      installBtn.classList.add('hidden');
      checkBtn.classList.remove('hidden');
      checkBtn.disabled = updateChecking;
      checkBtn.textContent = updateChecking ? latestMsg.updateCheckingBtn : latestMsg.updateCheckBtn;
    }
  }

  function renderCompactionModelOptions(models, selectedValue) {
    const cmSel = $('sel-compaction-model');
    const selected = typeof selectedValue === 'string' && selectedValue.trim() ? selectedValue.trim() : 'same';
    const items = [{ value: 'same', label: latestMsg.optModelSame }];
    const seen = new Set(['same']);
    if (Array.isArray(models)) {
      for (const m of models) {
        const id = typeof m?.id === 'string' ? m.id.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        items.push({ value: id, label: (typeof m?.label === 'string' && m.label.trim()) ? m.label.trim() : id });
      }
    }
    if (!seen.has(selected)) {
      items.push({ value: selected, label: selected });
    }
    const sig = items.map((it) => it.value + '\\t' + it.label).join('\\n');
    if (sig !== lastCompactionOptionsSig) {
      lastCompactionOptionsSig = sig;
      cmSel.textContent = '';
      for (const it of items) {
        const opt = document.createElement('option');
        opt.value = it.value;
        opt.textContent = it.label;
        cmSel.appendChild(opt);
      }
    }
    if (!editing) {
      cmSel.value = selected;
    }
  }

  function renderState(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.availableModels)) {
      lastAvailableModels = data.availableModels;
    }
    const cfg = data.config || lastConfig;
    lastConfig = cfg;
    applyLocale(data.locale || 'en');

    $('btn-enabled').setAttribute('aria-checked', cfg.enabled ? 'true' : 'false');
    $('btn-native-compact').setAttribute('aria-checked', cfg.nativeCompact !== false ? 'true' : 'false');
    if (data.update) renderUpdateRow(data.update);
    const subDisabled = !cfg.enabled;
    $('row-native-compact').classList.toggle('disabled-row', subDisabled);
    $('btn-native-compact').disabled = subDisabled;
    $('btn-native-compact').setAttribute('aria-disabled', subDisabled ? 'true' : 'false');
    renderCompactionModelOptions(lastAvailableModels, cfg.compactionModel || 'same');
    if (!editing) {
      $('in-max').value = String(cfg.hotMaxContextK);
      $('in-idle').value = String(cfg.coldIdleMinutes);
      $('in-min').value = String(cfg.coldMinContextK);
      $('sel-old-action').value = String(cfg.oldSessionAction || 'archive');
    }

    const cs = data.chainSummary || { chainId: '', segmentCount: 0, hasHistory: false };
    lastChainSummary = cs;
    if (cs.hasHistory) {
      $('history-card').classList.remove('hidden');
      $('desc-history').textContent = latestMsg.historyCardDesc.replace('{count}', String(cs.segmentCount));
      if (host.view === 'history' && !autoOpenedHistory && !historyOpen) {
        autoOpenedHistory = true;
        openHistoryView();
      }
    } else {
      $('history-card').classList.add('hidden');
    }

    const cur = data.current || null;
    const maxTokens = (Number(cfg.hotMaxContextK) || 300) * 1000;
    const arc = $('ring-arc');
    let pct = 0;

    if (cur && cur.hasSession) {
      $('hero-card').classList.remove('hidden');
      pct = Math.min(100, Math.round(((cur.contextTokens || 0) / maxTokens) * 100));
      const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
      arc.style.strokeDashoffset = offset.toFixed(2);
      arc.style.stroke = pct >= 90 ? 'var(--warning)' : 'var(--primary)';
      $('ring-pct').textContent = pct + '%';
      $('ring-sub').textContent = fmtTokens(cur.contextTokens || 0) + ' / ' + fmtTokens(maxTokens);
      $('val-hit').textContent = typeof cur.cacheHitRate === 'number'
        ? (cur.cacheHitRate * 100).toFixed(1) + '%'
        : '--';
      const hitSub = $('val-hit-sub');
      const hasLatest = typeof cur.latestCacheHitRate === 'number';
      const diffBig = hasLatest && typeof cur.cacheHitRate === 'number'
        && Math.abs(cur.latestCacheHitRate - cur.cacheHitRate) >= 0.15;
      if (cur.cacheReset || diffBig) {
        const parts = [];
        if (cur.cacheReset) parts.push(latestMsg.cacheResetHint);
        if (hasLatest) parts.push(latestMsg.cacheLatestHint.replace('{pct}', (cur.latestCacheHitRate * 100).toFixed(1)));
        hitSub.textContent = parts.join(' · ');
        hitSub.style.color = (cur.cacheReset || cur.latestCacheHitRate < 0.5) ? 'var(--warning)' : 'var(--muted-foreground)';
        hitSub.classList.remove('hidden');
      } else {
        hitSub.textContent = '';
        hitSub.classList.add('hidden');
      }
      $('val-idle').textContent = Math.round(cur.idleMinutes || 0) + latestMsg.unitMinShort + ' / ' + cfg.coldIdleMinutes + latestMsg.unitMinShort;
    } else {
      $('hero-card').classList.add('hidden');
      arc.style.strokeDashoffset = RING_CIRCUMFERENCE.toFixed(2);
      arc.style.stroke = 'var(--primary)';
      $('ring-pct').textContent = '0%';
      $('ring-sub').textContent = '0K / ' + fmtTokens(maxTokens);
      $('val-hit').textContent = '--';
      $('val-hit-sub').textContent = '';
      $('val-hit-sub').classList.add('hidden');
      $('val-idle').textContent = '0' + latestMsg.unitMinShort + ' / ' + cfg.coldIdleMinutes + latestMsg.unitMinShort;
    }

    updateStatusBadge(cfg, cur, pct, Boolean(data.inPlaceCompacting));

    const s = data.savings;
    const row = $('savings-row');
    if (s && s.hasData) {
      row.classList.remove('hidden');
      const isSaved = s.savedTokens >= 0;
      $('lbl-savings').textContent = isSaved ? latestMsg.totalSaved : latestMsg.totalExtra;
      const absFormatted = fmtTokens(Math.abs(s.savedTokens));
      const absPct = Math.abs(s.savedPct).toFixed(1) + '%';
      const valEl = $('val-savings');
      valEl.textContent = isSaved ? (absFormatted + ' (' + absPct + ')') : ('+' + absFormatted + ' (+' + absPct + ')');
      valEl.style.color = isSaved ? 'var(--success)' : 'var(--error)';
    } else {
      row.classList.add('hidden');
    }

    const qRow = $('quota-row');
    const mult = s && s.hasData && typeof s.quotaMultiplier === 'number' && s.quotaMultiplier > 0
      ? s.quotaMultiplier
      : (s && s.hasData && s.totalActual > 0 && s.totalBaseline > 0 ? s.totalBaseline / s.totalActual : 0);
    if (s && s.hasData && mult > 0) {
      qRow.classList.remove('hidden');
      $('lbl-quota').textContent = latestMsg.quotaMultiplierLabel;
      const qValEl = $('val-quota');
      qValEl.textContent = mult.toFixed(2) + '×';
      qValEl.style.color = mult >= 1 ? 'var(--success)' : 'var(--error)';
    } else {
      qRow.classList.add('hidden');
    }
  }

  function authHeaders() {
    const h = { 'Accept': 'application/json' };
    if (host.token) h['X-Sidecar-Token'] = host.token;
    return h;
  }

  function clearPoll() {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  function schedulePoll() {
    if (document.hidden) return;
    timerId = setTimeout(fetchState, POLL_MS);
  }

  async function fetchState() {
    if (document.hidden) return;
    if (activeController) activeController.abort();
    activeController = new AbortController();
    const q = new URLSearchParams();
    if (host.conversationId) q.set('conversationId', host.conversationId);
    if (navigator.language) q.set('locale', navigator.language);
    try {
      const res = await fetch('/api/state?' + q.toString(), {
        method: 'GET',
        headers: authHeaders(),
        signal: activeController.signal,
      });
      if (res.ok) {
        const data = await res.json();
        renderState(data);
      }
    } catch {}
    activeController = null;
    schedulePoll();
  }

  async function pushConfig(patch) {
    const errEl = $('cfg-err');
    errEl.classList.add('hidden');
    errEl.textContent = '';
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        errEl.textContent = body.code === 'INVALID_RANGE' ? latestMsg.invalidRange : (body.error || 'Invalid value');
        errEl.classList.remove('hidden');
        if (lastConfig) {
          $('in-max').value = String(lastConfig.hotMaxContextK);
          $('in-idle').value = String(lastConfig.coldIdleMinutes);
          $('in-min').value = String(lastConfig.coldMinContextK);
        }
        return;
      }
      editing = false;
      clearPoll();
      fetchState();
    } catch {}
  }

  function scheduleNumberSave() {
    editing = true;
    if (saveTimerId !== null) clearTimeout(saveTimerId);
    saveTimerId = setTimeout(() => {
      saveTimerId = null;
      pushConfig({
        hotMaxContextK: Number($('in-max').value),
        coldIdleMinutes: Number($('in-idle').value),
        coldMinContextK: Number($('in-min').value),
      });
    }, 350);
  }

  $('btn-enabled').addEventListener('click', () => {
    const next = $('btn-enabled').getAttribute('aria-checked') !== 'true';
    $('btn-enabled').setAttribute('aria-checked', next ? 'true' : 'false');
    $('row-native-compact').classList.toggle('disabled-row', !next);
    $('btn-native-compact').disabled = !next;
    $('btn-native-compact').setAttribute('aria-disabled', !next ? 'true' : 'false');
    pushConfig({ enabled: next });
  });

  $('btn-native-compact').addEventListener('click', () => {
    if ($('btn-native-compact').disabled) return;
    const next = $('btn-native-compact').getAttribute('aria-checked') !== 'true';
    $('btn-native-compact').setAttribute('aria-checked', next ? 'true' : 'false');
    pushConfig({ nativeCompact: next });
  });

  for (const id of ['in-max', 'in-idle', 'in-min']) {
    $(id).addEventListener('change', scheduleNumberSave);
  }

  $('sel-compaction-model').addEventListener('change', () => {
    pushConfig({ compactionModel: $('sel-compaction-model').value });
  });

  const BT = String.fromCharCode(96);
  const FENCE = BT + BT + BT;

  function appendHighlightedText(parent, text, query) {
    const str = String(text || '');
    if (!str) return;
    if (!query) {
      parent.appendChild(document.createTextNode(str));
      return;
    }
    const lower = str.toLowerCase();
    let pos = 0;
    while (pos < str.length) {
      const idx = lower.indexOf(query, pos);
      if (idx < 0) {
        parent.appendChild(document.createTextNode(str.slice(pos)));
        break;
      }
      if (idx > pos) {
        parent.appendChild(document.createTextNode(str.slice(pos, idx)));
      }
      const mark = document.createElement('mark');
      mark.className = 'md-hl';
      mark.textContent = str.slice(idx, idx + query.length);
      parent.appendChild(mark);
      pos = idx + query.length;
    }
  }

  function renderInline(parent, text, query) {
    const str = String(text || '');
    let i = 0;
    let buf = '';
    const flush = () => {
      if (buf) {
        appendHighlightedText(parent, buf, query);
        buf = '';
      }
    };
    while (i < str.length) {
      if (str[i] === BT) {
        const end = str.indexOf(BT, i + 1);
        if (end > i + 1) {
          flush();
          const code = document.createElement('code');
          code.className = 'md-code';
          appendHighlightedText(code, str.slice(i + 1, end), query);
          parent.appendChild(code);
          i = end + 1;
          continue;
        }
      }
      if (str[i] === '*' && str[i + 1] === '*') {
        const end = str.indexOf('**', i + 2);
        if (end > i + 2) {
          flush();
          const strong = document.createElement('strong');
          renderInline(strong, str.slice(i + 2, end), query);
          parent.appendChild(strong);
          i = end + 2;
          continue;
        }
      }
      if (str[i] === '[') {
        const closeBracket = str.indexOf(']', i + 1);
        if (closeBracket > i + 1 && str[closeBracket + 1] === '(') {
          const closeParen = str.indexOf(')', closeBracket + 2);
          if (closeParen > closeBracket + 2) {
            const label = str.slice(i + 1, closeBracket);
            const href = str.slice(closeBracket + 2, closeParen).trim();
            flush();
            if (/^https?:\\/\\//i.test(href)) {
              const a = document.createElement('a');
              a.className = 'md-link';
              a.href = href;
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
              appendHighlightedText(a, label, query);
              parent.appendChild(a);
            } else {
              const ref = document.createElement('span');
              ref.className = 'md-ref';
              ref.title = href;
              appendHighlightedText(ref, label, query);
              parent.appendChild(ref);
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
      buf += str[i];
      i += 1;
    }
    flush();
  }

  function renderMarkdown(container, rawText, query) {
    const lines = String(rawText || '').replace(/\\r\\n/g, '\\n').split('\\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        i += 1;
        continue;
      }
      if (trimmed.startsWith(FENCE)) {
        const codeLines = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith(FENCE)) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const pre = document.createElement('pre');
        pre.className = 'md-pre';
        const code = document.createElement('code');
        appendHighlightedText(code, codeLines.join('\\n'), query);
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }
      const hMatch = /^(#{1,4})\\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        const h = document.createElement('div');
        h.className = 'md-h md-h' + hMatch[1].length;
        renderInline(h, hMatch[2].trim(), query);
        container.appendChild(h);
        i += 1;
        continue;
      }
      if (/^(?:-{3,}|\\*{3,}|_{3,})$/.test(trimmed)) {
        const hr = document.createElement('hr');
        hr.className = 'md-hr';
        container.appendChild(hr);
        i += 1;
        continue;
      }
      if (/^>\\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\\s?/, ''));
          i += 1;
        }
        const bq = document.createElement('blockquote');
        bq.className = 'md-quote';
        qLines.forEach((ql, idx) => {
          if (idx > 0) bq.appendChild(document.createElement('br'));
          renderInline(bq, ql, query);
        });
        container.appendChild(bq);
        continue;
      }
      if (/^\\s*[-*•]\\s+/.test(line)) {
        const ul = document.createElement('ul');
        ul.className = 'md-ul';
        while (i < lines.length && /^\\s*[-*•]\\s+/.test(lines[i])) {
          const li = document.createElement('li');
          renderInline(li, lines[i].replace(/^\\s*[-*•]\\s+/, ''), query);
          ul.appendChild(li);
          i += 1;
        }
        container.appendChild(ul);
        continue;
      }
      if (/^\\s*\\d+\\.\\s+/.test(line)) {
        const ol = document.createElement('ol');
        ol.className = 'md-ol';
        while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
          const li = document.createElement('li');
          renderInline(li, lines[i].replace(/^\\s*\\d+\\.\\s+/, ''), query);
          ol.appendChild(li);
          i += 1;
        }
        container.appendChild(ol);
        continue;
      }
      const pLines = [];
      while (
        i < lines.length
        && lines[i].trim()
        && !lines[i].trim().startsWith(FENCE)
        && !/^(#{1,4})\\s+/.test(lines[i].trim())
        && !/^>\\s?/.test(lines[i].trim())
        && !/^\\s*[-*•]\\s+/.test(lines[i])
        && !/^\\s*\\d+\\.\\s+/.test(lines[i])
        && !/^(?:-{3,}|\\*{3,}|_{3,})$/.test(lines[i].trim())
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      const p = document.createElement('p');
      p.className = 'md-p';
      pLines.forEach((pl, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        renderInline(p, pl, query);
      });
      container.appendChild(p);
    }
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text));
    }
    return Promise.resolve(fallbackCopyText(text));
  }

  function fallbackCopyText(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch {}
  }

  function buildSegmentCitation(seg) {
    const num = String(seg.index || 1).padStart(2, '0');
    const title = seg.chapterTitle || seg.topic || seg.title || latestMsg.historySegmentLabel.replace('{num}', String(seg.index || 1));
    const header = latestMsg.historyCopyPromptHeader
      .replace('{num}', num)
      .replace('{title}', title);
    const lines = [header, '- Conversation ID: ' + (seg.conversationId || '')];
    if (seg.transcriptPath) {
      lines.push('- Transcript: ' + seg.transcriptPath);
    } else if (historyChainPath) {
      lines.push('- History chain: ' + historyChainPath);
    }
    return lines.join('\\n');
  }

  function makeChevronSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('class', 'hist-chevron');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', '6 4 10 8 6 12');
    poly.setAttribute('stroke', 'currentColor');
    poly.setAttribute('stroke-width', '1.8');
    poly.setAttribute('stroke-linecap', 'round');
    poly.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(poly);
    return svg;
  }

  function renderHistoryView() {
    const qRaw = ($('hist-search').value || '').trim();
    const q = qRaw.toLowerCase();
    const countEl = $('hist-count');
    countEl.textContent = historySegments.length > 0
      ? latestMsg.historySegmentsCount.replace('{count}', String(historySegments.length))
      : '';
    $('btn-hist-sort').textContent = historySortDesc ? latestMsg.historySortNewest : latestMsg.historySortOldest;

    const ordered = historySegments.slice().sort((a, b) => (historySortDesc ? b.index - a.index : a.index - b.index));
    const filtered = [];
    for (const seg of ordered) {
      const titleHay = ((seg.topic || '') + ' ' + (seg.chapterTitle || '') + ' ' + (seg.title || '')).toLowerCase();
      const titleHit = Boolean(q && titleHay.includes(q));
      const allItems = Array.isArray(seg.items) ? seg.items : [];
      const matchedItems = q
        ? allItems.filter((it) => (((it.text || '') + ' ' + (it.tools || []).join(' ')).toLowerCase().includes(q)))
        : allItems;
      if (q && !titleHit && matchedItems.length === 0) continue;
      filtered.push({ seg, items: q && matchedItems.length > 0 ? matchedItems : allItems });
    }

    const badge = $('hist-match-badge');
    if (q) {
      badge.textContent = latestMsg.historyMatchedSegments.replace('{count}', String(filtered.length));
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    const allOpen = historySegments.length > 0 && historySegments.every((s) => historyExpanded.has(s.index));
    $('btn-hist-expand').textContent = allOpen ? latestMsg.historyCollapseAll : latestMsg.historyExpandAll;

    const listEl = $('hist-list');
    listEl.textContent = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'hist-empty';
      empty.textContent = latestMsg.historyEmptySearch;
      listEl.appendChild(empty);
      return;
    }

    const groups = [];
    const groupMap = new Map();
    for (const entry of filtered) {
      const key = entry.seg.dateKey || '';
      if (!groupMap.has(key)) {
        const g = { dateKey: key, entries: [] };
        groupMap.set(key, g);
        groups.push(g);
      }
      groupMap.get(key).entries.push(entry);
    }

    for (const group of groups) {
      const groupWrap = document.createElement('div');
      groupWrap.className = 'hist-date-group';

      if (group.dateKey) {
        const dHead = document.createElement('div');
        dHead.className = 'hist-date-head';
        const dLabel = document.createElement('span');
        dLabel.textContent = group.dateKey;
        const dLine = document.createElement('span');
        dLine.className = 'hist-date-line';
        const dCount = document.createElement('span');
        dCount.textContent = latestMsg.historySegmentsCount.replace('{count}', String(group.entries.length));
        dHead.appendChild(dLabel);
        dHead.appendChild(dLine);
        dHead.appendChild(dCount);
        groupWrap.appendChild(dHead);
      }

      for (const { seg, items } of group.entries) {
        const isOpen = q ? true : historyExpanded.has(seg.index);
        const card = document.createElement('div');
        card.className = 'hist-seg' + (isOpen ? ' open' : '');

        const head = document.createElement('div');
        head.className = 'hist-seg-head';

        const left = document.createElement('div');
        left.className = 'hist-seg-left';
        left.appendChild(makeChevronSvg());

        const numEl = document.createElement('span');
        numEl.className = 'hist-num';
        numEl.textContent = '#' + String(seg.index).padStart(2, '0');
        left.appendChild(numEl);

        const titleEl = document.createElement('span');
        titleEl.className = 'hist-seg-title';
        const displayTitle = seg.topic || seg.title || latestMsg.historySegmentLabel.replace('{num}', String(seg.index));
        if (q) {
          appendHighlightedText(titleEl, displayTitle, q);
        } else {
          titleEl.textContent = displayTitle;
        }
        titleEl.title = seg.chapterTitle || displayTitle;
        left.appendChild(titleEl);

        const metaEl = document.createElement('span');
        metaEl.className = 'hist-seg-meta nums';
        const metaParts = [];
        if (Number(seg.turnCount) > 0) {
          metaParts.push(latestMsg.historyTurnsCount.replace('{count}', String(seg.turnCount)));
        }
        if (seg.contextTokens > 0) {
          metaParts.push(fmtTokens(seg.contextTokens));
        }
        if (metaParts.length > 0) {
          const statSpan = document.createElement('span');
          statSpan.textContent = metaParts.join(' · ');
          metaEl.appendChild(statSpan);
        }

        const tagEl = document.createElement('span');
        tagEl.className = 'hist-tag' + (seg.isCurrent ? ' current' : '');
        tagEl.textContent = seg.status === 'current'
          ? latestMsg.historyCurrentTag
          : (seg.status === 'archived'
            ? latestMsg.historyArchivedTag
            : (seg.status === 'deleted' ? latestMsg.historyDeletedTag : latestMsg.historyKeptTag));
        metaEl.appendChild(tagEl);

        if (!seg.isCurrent) {
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          const isCopied = historyCopiedId === seg.conversationId;
          copyBtn.className = 'btn-copy-ref' + (isCopied ? ' copied' : '');
          copyBtn.textContent = isCopied ? latestMsg.historyCopied : latestMsg.historyCopyRef;
          copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const citation = buildSegmentCitation(seg);
            copyTextToClipboard(citation);
            historyCopiedId = seg.conversationId;
            if (historyCopyTimer) clearTimeout(historyCopyTimer);
            renderHistoryView();
            historyCopyTimer = setTimeout(() => {
              historyCopiedId = '';
              if (historyOpen) renderHistoryView();
            }, 1600);
          });
          metaEl.appendChild(copyBtn);
        }

        head.appendChild(left);
        head.appendChild(metaEl);
        head.addEventListener('click', () => {
          if (q) return;
          if (historyExpanded.has(seg.index)) {
            historyExpanded.delete(seg.index);
          } else {
            historyExpanded.add(seg.index);
          }
          renderHistoryView();
        });
        card.appendChild(head);

        if (isOpen) {
          const itemsWrap = document.createElement('div');
          itemsWrap.className = 'hist-items';
          items.forEach((it) => {
            const row = document.createElement('div');
            row.className = 'hist-msg ' + (it.role === 'user' ? 'user' : 'assistant');
            const roleEl = document.createElement('div');
            roleEl.className = 'hist-role' + (it.role === 'user' ? ' user' : '');
            roleEl.textContent = it.role === 'user'
              ? latestMsg.historyRoleUser
              : (it.role === 'assistant' ? latestMsg.historyRoleAssistant : it.role);
            row.appendChild(roleEl);
            if (it.tools && it.tools.length > 0) {
              const toolEl = document.createElement('div');
              toolEl.className = 'hist-tools';
              appendHighlightedText(toolEl, it.tools.join(', '), q);
              row.appendChild(toolEl);
            }
            if (it.text) {
              const bodyEl = document.createElement('div');
              bodyEl.className = 'hist-body';
              renderMarkdown(bodyEl, it.text, q);
              row.appendChild(bodyEl);
            }
            itemsWrap.appendChild(row);
          });
          card.appendChild(itemsWrap);
        }
        groupWrap.appendChild(card);
      }
      listEl.appendChild(groupWrap);
    }
  }

  async function openHistoryView() {
    historyOpen = true;
    historyExpanded = new Set();
    $('main-view').classList.add('hidden');
    $('history-view').classList.remove('hidden');
    const listEl = $('hist-list');
    listEl.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'hist-empty';
    loading.textContent = latestMsg.historyLoading;
    listEl.appendChild(loading);
    try {
      const q = new URLSearchParams();
      if (host.conversationId) q.set('conversationId', host.conversationId);
      const res = await fetch('/api/chain?' + q.toString(), {
        method: 'GET',
        headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        historySegments = Array.isArray(data.segments) ? data.segments : [];
        historyChainPath = typeof data.chainPath === 'string' ? data.chainPath : '';
        renderHistoryView();
      }
    } catch {}
  }

  $('btn-view-history').addEventListener('click', openHistoryView);
  $('btn-history-back').addEventListener('click', () => {
    historyOpen = false;
    $('history-view').classList.add('hidden');
    $('main-view').classList.remove('hidden');
  });
  $('hist-search').addEventListener('input', () => {
    if (historyOpen) renderHistoryView();
  });
  $('btn-hist-sort').addEventListener('click', () => {
    historySortDesc = !historySortDesc;
    if (historyOpen) renderHistoryView();
  });
  $('btn-hist-expand').addEventListener('click', () => {
    if (!historyOpen || historySegments.length === 0) return;
    const allOpen = historySegments.every((s) => historyExpanded.has(s.index));
    if (allOpen) {
      historyExpanded = new Set();
    } else {
      historyExpanded = new Set(historySegments.map((s) => s.index));
    }
    renderHistoryView();
  });

  $('sel-old-action').addEventListener('change', () => {
    pushConfig({ oldSessionAction: $('sel-old-action').value });
  });

  $('btn-check-update').addEventListener('click', async () => {
    if (updateChecking) return;
    updateChecking = true;
    updateErrorMsg = '';
    updateStatusHint = '';
    renderUpdateRow(lastUpdateInfo);
    try {
      const res = await fetch('/api/update-check', {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => null);
      if (data) {
        if (data.ok && !data.updateAvailable && !data.reloadRequired) {
          updateStatusHint = latestMsg.updateUpToDate.replace('{version}', String(data.currentVersion || '0.0.0'));
        } else if (!data.ok && data.error) {
          updateErrorMsg = data.error;
        }
        renderUpdateRow(data);
      }
    } catch {
      updateErrorMsg = 'network';
      renderUpdateRow(lastUpdateInfo);
    } finally {
      updateChecking = false;
      renderUpdateRow(lastUpdateInfo);
    }
  });

  $('btn-install-update').addEventListener('click', async () => {
    if (updateInstalling) return;
    updateInstalling = true;
    updateErrorMsg = '';
    renderUpdateRow(lastUpdateInfo);
    try {
      const res = await fetch('/api/update', {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        renderUpdateRow({
          ...(lastUpdateInfo || {}),
          updateAvailable: false,
          reloadRequired: Boolean(data.reloadRequired),
          updatedToVersion: data.updatedVersion || (lastUpdateInfo && lastUpdateInfo.latestVersion) || '',
        });
      } else {
        updateErrorMsg = (data && data.error) ? data.error : ('HTTP ' + res.status);
        renderUpdateRow(lastUpdateInfo);
      }
    } catch (err) {
      updateErrorMsg = (err && err.message) ? err.message : 'network';
      renderUpdateRow(lastUpdateInfo);
    } finally {
      updateInstalling = false;
      renderUpdateRow(lastUpdateInfo);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearPoll();
    } else {
      fetchState();
    }
  });

  window.addEventListener('beforeunload', () => {
    clearPoll();
    if (saveTimerId !== null) {
      clearTimeout(saveTimerId);
      saveTimerId = null;
    }
  });

  fetchState();
})();
</script>
</body>
</html>`;
}
