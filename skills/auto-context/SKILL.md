---
name: auto-context
description: Inspect Dynamic Context cache status and savings, update continuation thresholds, compaction model, old-session cleanup policy, or language, or manually hand off the current conversation to a fresh continuation session.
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

### 1b. Inspect real quota sampling (`remainingFraction` vs tokens)
```bash
node ../../src/cli.mjs quota --window weekly --samples true
```
Optional flags: `--account <email>`, `--window weekly|5h`, `--samples true`.

### 2. Update settings
```bash
node ../../src/cli.mjs config --enabled true --native-compact true --hot-max-k 300 --cold-idle-min 45 --cold-min-k 100 --compaction-model same --old-session delete --language auto
```
- `--enabled`: `true` or `false`
- `--native-compact`: `true` (use local desktop helper for in-place `/compact` + resend on hot-cache limit; cold-cache idle always opens a new conversation) or `false` (pure plugin new-conversation handoff)
- `--hot-max-k`: `100` to `2000`
- `--cold-idle-min`: `10` to `1440`
- `--cold-min-k`: `50` to `2000` (must be `<= --hot-max-k`)
- `--compaction-model`: `same` (default, matches current conversation model), `flash`, `pro`, `flash_lite`, or `local`
- `--old-session`: `delete` (default, stitches full history locally then removes old shell), `archive`, or `keep`
- `--language`: `auto` or any of the 30 supported locales

### 3. Manual handoff
```bash
node ../../src/cli.mjs handoff --prompt "Continue working on the remaining items"
```
When the command returns `newConversationId` and `newTitle`, present a clear clickable link to the user using `[<newTitle> →](conversation://<newConversationId>)`.
