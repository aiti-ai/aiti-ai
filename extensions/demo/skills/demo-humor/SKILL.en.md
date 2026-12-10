# demo-humor · The demo humor easter egg

The demo extension ships a humor-line easter egg (`server/humor*.ts`, which pulls lines from the corpus source
asynchronously at startup). The AI can help the user:

- **Read one random humor line**: `GET {basePath}/api/extensions/demo/humor/random` → returns one humor entry
- **View the corpus and the switch**: `GET {basePath}/api/extensions/demo/humor` → `{ items: [...], enabled }`
- **Toggle the easter egg switch**: `POST {basePath}/api/extensions/demo/humor/toggle` body `{ "on": true|false }` → returns the new state

## Output

- Reading a line: show the humor text to the user **as is** (do not rewrite it)
- Toggling: report the switch state after the operation (enabled: true/false)
