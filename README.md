# Dynamic Context

English | [简体中文](./README.zh-CN.md)

Stop burning hundreds of thousands of uncached tokens when returning to an idle conversation or dragging a 300K+ session forever. **Dynamic Context** is a zero-dependency tool for Antigravity App that keeps context lean across both hot and cold cache states—running native in-place `/compact` at turn end when hot context hits the limit, handing off cold-cache sessions via native `@conversation` references, and tracking real cache hit rate and net token savings in the toolbar panel.

![Dynamic Context Preview](./assets/preview-en.svg)

## When It Triggers

All thresholds and toggles are configurable in the panel or via chat.

| State | Default Condition | Action |
| :--- | :--- | :--- |
| Small / healthy | Context `< 100K`, or `100K–300K` with idle `< 45 min` | Pass through untouched |
| Cold cache | Idle `>= 45 min` and context `>= 100K` | Zero-token new-session handoff with native `@conversation` log references (avoids cold recompute) |
| Hot cache limit | Context `>= 300K` | Native in-place `/compact` at turn end via optional Windows desktop helper (or plugin handoff when off) |

## Core Features

- **Hot-cache in-place `/compact` (toggleable)**: On Windows, a local UI Automation helper triggers native `/compact` right after a turn finishes above the hot limit—keeping the same window, live background tasks, and zero clipboard noise (yields automatically if you are typing, with pre-send fallback; turn off anytime for pure plugin mode).
- **Cold-cache `@conversation` handoff & clean sidebar**: Intercepts expired-cache turns with `0` old-window tokens and `0` extra summarizer calls, backs up raw `transcript.jsonl`, `transcript_full.jsonl`, artifacts, and uploads locally, and cleans up the old shell once you switch to the new session.
- **Honest savings panel**: Toolbar-pinned side panel displays live context usage, real cache hit rate, idle timer, and net saved (or extra) tokens computed from actual post-compaction and continuation transcripts.
- **30 languages & zero dependencies**: Pure Node.js ESM (`>= 20`), no `node_modules`, fail-open on errors, and automatically skips subagents, mid-turn steps, and slash commands.

## Quick Install

Requires Antigravity App and `Node.js >= 20`:

```bash
git clone https://github.com/xiaobang1010/agy-auto-context.git
cd agy-auto-context && node ./scripts/install-local.mjs
```

Installs to `~/.gemini/config/plugins/agy-auto-context/` without modifying `~/.gemini/config/config.json`. Restart or reload plugins in Antigravity App to pin the **Dynamic Context** icon to the top-right toolbar.

## Usage & Tests

- **Side panel**: Click the toolbar icon to inspect live cache metrics, toggle Dynamic Context or In-place `/compact`, and adjust thresholds.
- **Chat skill**: Ask the assistant to check status, update thresholds/toggles/language, or run a manual handoff (`auto-context` skill).
- **Run tests**:

```bash
npm test
```
