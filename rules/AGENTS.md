# Dynamic Context Handoff Rule

When a new conversation starts with a Dynamic Context continuation prompt:
1. If it references a previous conversation via `@[conversation:"..."]` with `Transcript (compact)` / `Transcript (full)` paths, follow standard conversation-mention behavior: start with `transcript.jsonl` (compact) when prior context is needed, and read only the specific corresponding lines in `transcript_full.jsonl` when `truncated_fields` is present.
2. If it points to a local compaction summary (`handoffs/*.md`), read that summary first before inspecting preserved logs.
3. If the prompt lists attached file(s) from the user's current request, inspect them with `read_file` before responding.
4. Proceed directly to fulfilling the user's current request without repeating the handoff boilerplate.
