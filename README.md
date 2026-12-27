# Dynamic Context

[![CI](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml/badge.svg)](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-2563eb)](#quick-install)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

English | [简体中文](./README.zh-CN.md)

Stop burning hundreds of thousands of uncached tokens when returning to an idle conversation or dragging a 300K+ session forever. **Dynamic Context** is a zero-dependency plugin for Antigravity App that keeps context lean across both hot and cold cache states—running native in-place `/compact` at turn end when hot context hits the limit, handing off cold-cache sessions via native `@conversation` references, and tracking real cache hit rate and net token savings in the toolbar panel.

![Dynamic Context Preview](./assets/preview-en.svg)

## Real-World Results

Audited across **17 real triggers** (6 in-place `/compact` + 11 handoffs) and **907 planner steps** of daily development:

- **95.5%** weighted cache hit rate (`145.5M / 152.3M` input tokens)
- **25.0M** equivalent uncached input tokens saved (**53.7%**, `21.6M` actual vs `46.6M` baseline)

<details>
<summary>How token savings are measured</summary>

- **Cost unit**: `1.0×` uncached input + `0.1×` cached read (aligned with Gemini 2.5 / 3 and Claude's 90% prompt-cache read discount; output tokens excluded).
- **Net formula**: For each post-compaction or continuation segment, actual cost includes all follow-up steps plus the full `/compact` checkpoint cost. Baseline compares against continuing those same steps on top of the pre-trigger context size (`oldContextTokens`), anchored per segment and truncated at any subsequent checkpoint.

</details>

## When It Triggers

All thresholds and toggles are configurable in the panel or via chat.

| State | Default Condition | Action |
| :--- | :--- | :--- |
| Small / healthy | Context `< 100K`, or `100K–300K` with idle `< 45 min` | Pass through untouched |
| Cold cache | Idle `>= 45 min` and context `>= 100K` | Zero-token new-session handoff with native `@conversation` references |
| Hot cache limit | Context `>= 300K` | Native in-place `/compact` at turn end via optional Windows helper (falls back to handoff when off/unavailable) |

## Core Features

- **Hot-cache in-place `/compact` (toggleable)**: On Windows, a local UI Automation helper triggers native `/compact` right after a turn finishes above the hot limit—keeping the same window, live background tasks, and zero clipboard touch (yields automatically if you are typing).
- **Cold-cache `@conversation` handoff & clean sidebar**: Intercepts expired-cache turns with `0` old-window tokens and `0` extra summarizer calls, archives or cleans up old shells after backing up raw transcripts and artifacts, and lets you browse/search the full stitched history chain in the side panel.
- **Honest savings & account/model isolation**: Tracks cache timers per `(account, model)`, shows live context usage, cache hit rate, idle time, and net saved (or extra) tokens calculated from real transcripts.
- **30 languages, zero dependencies, fail-open**: Pure Node.js ESM (`>= 20`), no `node_modules`, 100% local, skips subagents/mid-turn steps/slash commands, and fails open on errors.

## Platform Support

| Platform | Cold `@conversation` Handoff, Side Panel & Stitched History | Hot-Cache Native In-Place `/compact` |
| :--- | :--- | :--- |
| Windows | Supported | Supported (optional toggle) |
| macOS / Linux | Supported | Automatic fallback to plugin handoff |

## Quick Install

Requires Antigravity App and `Node.js >= 20`:

```bash
git clone https://github.com/xiaobang1010/agy-auto-context.git
cd agy-auto-context && node ./scripts/install-local.mjs
```

Installs to `~/.gemini/config/plugins/agy-auto-context/` without touching `~/.gemini/config/config.json`. Restart or reload plugins in Antigravity App to pin the **Dynamic Context** icon to the top-right toolbar.

- **Update**: `git pull && node ./scripts/install-local.mjs`, then reload plugins.
- **Uninstall**: Remove `~/.gemini/config/plugins/agy-auto-context` and reload plugins.

## Usage & Tests

- **Side panel**: Click the toolbar ring icon to inspect live cache metrics, browse stitched history, toggle Dynamic Context or In-place `/compact`, and adjust thresholds.
- **Chat skill**: Ask the assistant to inspect status, update thresholds/toggles/language, or run a manual handoff (`auto-context` skill).
- **Tests**: `npm test`
