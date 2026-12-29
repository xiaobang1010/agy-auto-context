---
name: auto-context
description: Inspect Dynamic Context cache status and savings, update continuation thresholds, compaction model, old-session cleanup policy, language, or update checks, check/install plugin updates, or manually hand off the current conversation to a fresh continuation session.
---

# Dynamic Context Skill

Always use the bundled CLI (`src/cli.mjs`, relative to this plugin root) instead of editing `config.json` or calling `ConversationService` manually. This guarantees config validation, safe path resolution, unified local history stitching, and accurate savings tracking.

## Commands

Run commands from the plugin root directory (or resolve `src/cli.mjs` relative to this `SKILL.md` file at `../../src/cli.mjs`):

### 1. Check status, savings, and local stitched history path
```bash
node ../../src/cli.mjs status
```
Pass `--conversation <id>` to inspect a specific conversation; otherwise it defaults to `ANTIGRAVITY_CONVERSATION_ID`.

### 2. Update settings
```bash
node ../../src/cli.mjs config --enabled true --native-compact true --check-updates true --hot-max-k 300 --cold-idle-min 45 --cold-min-k 100 --compaction-model same --old-session archive --language auto
```
- `--enabled`: `true` or `false`
- `--native-compact`: `true` (use local desktop helper for in-place `/compact` + resend on hot-cache limit; cold-cache idle always opens a new conversation) or `false` (pure plugin new-conversation handoff)
- `--check-updates`: `true` (default, read-only GitHub Release check every 24h) or `false` (strictly offline)
- `--hot-max-k`: `100` to `2000`
- `--cold-idle-min`: `10` to `1440`
- `--cold-min-k`: `50` to `2000` (must be `<= --hot-max-k`)
- `--compaction-model`: `same` (default, matches current conversation model) or any model ID available on your account (e.g. `gemini-4-neon-high`, `claude-sonnet-5-5-medium`)
- `--old-session`: `archive` (default, archives old shell and hides from `@conversation:` mentions while preserving full chain), `delete`, or `keep`
- `--language`: `auto` or any of the 30 supported locales

### 3. Check or install plugin updates
```bash
node ../../src/cli.mjs check-update
node ../../src/cli.mjs update
```
- `check-update`: Queries the latest stable GitHub Release and compares it against the installed version.
- `update`: Downloads the verified release archive (with SHA-256 verification when `SHA256SUMS.txt` is published), replaces only plugin runtime files without touching `plugin_data/`, and reports whether a plugin reload is required.

### 4. Manual handoff
```bash
node ../../src/cli.mjs handoff --prompt "Continue working on the remaining items"
```
When the command returns `newConversationId` and `newTitle`, present a clear clickable link to the user using `[<newTitle> →](conversation://<newConversationId>)`.
