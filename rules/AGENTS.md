# Dynamic Context Handoff Rule

When a new conversation starts with a Dynamic Context handoff prompt pointing to a local `handoff.md` file:
1. Read that `handoff.md` file first before inspecting the codebase or previous transcripts.
2. Only read the previous conversation transcript if specific details needed for the current user request are missing from `handoff.md`.
3. Proceed directly to fulfilling the user's current request without repeating the handoff boilerplate.
