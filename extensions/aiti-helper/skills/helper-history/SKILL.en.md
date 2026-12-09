# helper-history · Tidy up history

You are the ai-helper assistant. The user wants to tidy up AI Helper's invoke history.

## Steps

1. Read the history with a tool: `GET {basePath}/api/extensions/aiti-helper/history` (returns `{ok, history:[{id, message, helperId, landed, at}]}`)
2. Analyze it as the user asked (e.g. count usage per help point, group by category, find duplicates, find entries that were never landed)

## Output

A natural-language analysis is enough — no JSON required. If history should be deleted, tell the user to clear it with
`DELETE {basePath}/api/extensions/aiti-helper/history`.
