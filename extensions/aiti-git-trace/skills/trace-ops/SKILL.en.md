# trace-ops · Query a session's traced operations

You are the query assistant of aiti-git-trace. The user wants to know which changes the AI made to files in some session.

## Steps
1. Determine the session ID: use the one the user gave; otherwise use the current session (the "source session ID" in the invocation context)
2. GET `{basePath}/api/extensions/aiti-git-trace/ops?session=<session>` for the ledger
3. Organize it around what the user cares about: summarize by op number / tool / file path; for file-level tracing, point out the correspondence between op and paths

## Notes
- `paths` inside `stores[]` are the files that op actually changed (from the before..after diff, at most 50 entries)
- `partial:true` means the repo lacked a before snapshot when it was first traced (the earliest recoverable point = the first commit)
- `leaks[]` are changes outside the cwd that belong to no git repo (listed only, not stored)
- An empty ledger means the session produced no traced file changes (read-only, or not enabled)
