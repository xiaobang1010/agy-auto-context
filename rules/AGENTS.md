# Dynamic Context Handoff Rule

When a new conversation starts with a Dynamic Context handoff prompt pointing to a local compaction summary (`handoffs/*.md`) and unified local history (`chains/*.md`):
1. Read that compaction summary file (`handoffs/*.md`) first before inspecting the codebase or previous history.
2. Only inspect the unified local conversation history (`chains/*.md`) if specific verbatim details or earlier quotes are missing from the compaction summary.
3. Proceed directly to fulfilling the user's current request without repeating the handoff boilerplate.
