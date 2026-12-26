# Dynamic Context

A zero-dependency Dynamic Context plugin for Antigravity App that prevents unnecessary token waste from bloated contexts and expired prompt caches.

## Features

- **Automatic continuation on dual thresholds**:
  - Hot cache limit: context `>= 300K` (configurable)
  - Cold cache limit: idle `>= 45 min` and context `>= 100K` (configurable)
- **Zero-token local handoff**: Extracts recent user goals, progress, and file paths into a compact local `handoff.md`, then creates a continuation conversation in the same project, environment, and model via the bundled sidecar while terminating the old turn before any model call.
- **Stay-in-place guard**: Automatically hands off at most once per active phase. If you keep chatting in the old conversation instead of clicking the new link, it passes through without spawning redundant background conversations.
- **Minimal Aux Pane status card**: Reuses the same sidecar process to show context usage, real cache hit rate, idle time, net saved (or extra) tokens based on real continuation transcripts, an auto-continue toggle, and collapsible settings.
- **30-language localization**: Supports all 30 Antigravity UI languages (`language: "auto"` by default, fallback `en`).
- **Fail-open safety**: Skips subagents, mid-turn tool steps, slash commands, turns with uploaded files/images, and first turns of handed-off sessions; falls back gracefully when the sidecar is unavailable.

## Local Installation

```bash
node ./scripts/install-local.mjs
```

This syncs the plugin files into `~/.gemini/config/plugins/agy-auto-context/` without modifying `~/.gemini/config/config.json`.

## Testing

```bash
npm test
```
