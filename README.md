# Dynamic Context

English | [简体中文](./README.zh-CN.md)

Stop burning hundreds of thousands of uncached tokens when returning to an idle conversation or dragging a 300K+ session forever. **Dynamic Context** is a zero-dependency plugin for Antigravity App that intercepts bloated or cold-cache turns before the model call, hands them off to a fresh session with a compact local summary, and tracks your real cache hit rate and net token savings.

![Dynamic Context Preview](./assets/preview-en.svg)

## When It Triggers

All thresholds are configurable in the panel or via chat.

| State | Default Condition | Action |
| :--- | :--- | :--- |
| Small / healthy | Context `< 100K`, or `100K–300K` with idle `< 45 min` | Pass through untouched |
| Cold cache | Idle `>= 45 min` and context `>= 100K` | Zero-token handoff to a fresh session (avoids full uncached recompute) |
| Hot cache limit | Context `>= 300K` | Zero-token handoff to a fresh session (caps recurring context overhead) |

## Why It Stays Out of Your Way

- **Zero-token local handoff**: Extracts recent goals, progress, and referenced files locally into `handoff.md`, starts a continuation session in the same project, environment, and model, and terminates the old turn before any model call (`0` tokens spent in the old window).
- **No duplicate handoffs**: Automatically hands off at most once per active phase. Ignore the link and keep typing in the old window to stay put with zero background overhead.
- **Honest savings metrics**: The toolbar-pinned side panel shows live context usage, real cache hit rate, idle timer, and net saved (or extra) tokens computed from actual continuation transcripts.
- **30 languages & zero dependencies**: Pure Node.js ESM (`>= 20`), no `node_modules`, fail-open on errors, skips subagents, mid-turn steps, slash commands, and turns with uploaded attachments.

## Quick Install

Requires Antigravity App and `Node.js >= 20`:

```bash
git clone https://github.com/xiaobang1010/agy-auto-context.git
cd agy-auto-context && node ./scripts/install-local.mjs
```

Installs to `~/.gemini/config/plugins/agy-auto-context/` without modifying `~/.gemini/config/config.json`. Restart Antigravity App (or refresh) to pin the **Dynamic Context** icon to the top-right toolbar.

## Usage & Tests

- **Side panel**: Click the toolbar icon to inspect live cache metrics, toggle auto-continue, or edit thresholds.
- **Chat skill**: Ask the assistant to check status, change thresholds/language, or run a manual handoff (`auto-context` skill).
- **Run tests**:

```bash
npm test
```
