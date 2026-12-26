# Dynamic Context Handoff Rule

When a new conversation starts with a Dynamic Context handoff prompt pointing to a local compaction summary (`handoffs/*.md`) and preserved conversation logs:
1. Read that compaction summary file (`handoffs/*.md`) first before inspecting the codebase or previous history.
2. If the prompt lists attached file(s) from the user's current request, inspect them with `read_file` before responding.
3. Only inspect the preserved raw conversation logs (`transcript.jsonl` / `transcript_full.jsonl`) or unified local history (`chains/*.md`) if specific verbatim details or earlier quotes are missing from the compaction summary.
4. Proceed directly to fulfilling the user's current request without repeating the handoff boilerplate.
