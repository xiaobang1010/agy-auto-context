# Dynamic Context

[![CI](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml/badge.svg)](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-2563eb)](#quick-install)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

English | [简体中文](./README.zh-CN.md)

Stop watching your 5-hour and weekly Antigravity quota evaporate from cold-cache spikes and 300K+ bloated threads. **Dynamic Context** is a zero-dependency plugin for Antigravity App that keeps context lean across both hot and cold cache states—running native in-place `/compact` at turn end on hot limits, handing off cold-cache sessions via native `@conversation` references, and tracking real transcript-verified cache hit rates in the toolbar panel.

![Dynamic Context Preview](./assets/preview-en.svg)

## Real 7-Day Before / After

Measured directly from raw local `transcript.jsonl` logs across **7 days / 41 sessions / 2,375 steps** (Gemini 4 Neon & Helium):

| Metric | Before (839 steps) | After (1,536 steps) | Change |
| :--- | :---: | :---: | :--- |
| **Real cache hit rate** | `90.5%` | **`95.0%`** (`95.5%` on managed chains) | Miss rate cut nearly in half |
| **Uncached input / step** | `21.5K` | **`7.8K`** | **`-63.7%`** |
| **100K+ cold-cache spikes** | `51` (`13.25M` uncached) | **`12`** (`1.87M` uncached) | **`-87%`** per step |
| **Avg / peak context** | `224.9K` (`512K` peak) | **`154.6K`** (`338K` cap) | No runaway 500K bloat |
| **Same 5h / weekly quota capacity** | `839` steps | **`~1,470` steps** | **`~1.75×` quota stretch** |

In plain terms (weighted by Gemini 4 token ratios): a weekly quota that previously ran dry after ~`300M` tokens of heavy development now stretches to **`520M+` worth of continuous work** (on `Gemini Helium (High)` alone, same-model before/after reached **`2.1×`**).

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
- **Real cache hit rate & account/model isolation**: Computed straight from raw `cache_read_tokens / (input_tokens + cache_read_tokens)` with instant cache-reset detection, per-`(account, model)` idle timers, and model-aware savings tracking.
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
