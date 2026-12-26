# Dynamic Context

English | [简体中文](./README.zh-CN.md)

A zero-dependency Dynamic Context plugin for Antigravity App that helps avoid unnecessary token waste caused by oversized contexts and expired prompt caches.

## Key Features

- **Dual-threshold automatic continuation**:
  - **Hot cache limit**: triggers when context reaches `>= 300K` (configurable)
  - **Cold cache limit**: triggers when idle for `>= 45 min` and context is `>= 100K` (configurable)
- **Zero-token local handoff**: Extracts recent user goals, key progress, and referenced file paths locally into a compact `handoff.md`, then delegates to the bundled sidecar to create a continuation conversation in the same project, environment, and model while terminating the old turn before any model call.
- **Stay-in-place guard**: Creates at most one automatic continuation per active phase. If you ignore the link and keep chatting in the original conversation, subsequent turns pass through without spawning redundant background conversations or repeating notices.
- **Toolbar-pinned status panel**: Reuses the same sidecar process to provide a centered ring-gauge status panel in the side pane (pinned to the top toolbar), displaying real-time context usage, actual cache hit rate, idle duration, net saved (or extra) tokens based on real continuation transcripts, an auto-continue toggle, and threshold settings.
- **30-language localization**: Covers all 30 Antigravity UI languages (`language: "auto"` by default, fallback to `en`).
- **Fail-open safety**: Skips subagents, mid-turn tool invocations, slash commands, turns carrying uploaded files/images, and first turns of handed-off conversations; fails open without blocking or losing user input when the sidecar is unavailable.

## Local Installation

```bash
node ./scripts/install-local.mjs
```

This copies the plugin runtime files into `~/.gemini/config/plugins/agy-auto-context/` without touching `~/.gemini/config/config.json`.

## Usage

- **Status panel**: Click the Dynamic Context icon on the top-right toolbar (or open it from the Overview plugin menu) to inspect live cache metrics, toggle auto-continue, or adjust thresholds.
- **Chat skill**: Ask the assistant to check Dynamic Context status, update thresholds/language, or manually hand off the current conversation via the bundled `auto-context` skill (`src/cli.mjs`).

## Testing

```bash
npm test
```
