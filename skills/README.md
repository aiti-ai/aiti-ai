# Agent skills

Agent skills published from this repository to the [skills.sh](https://skills.sh) ecosystem —
usable by any agent that reads `SKILL.md` skills (Claude Code, Cursor, Codex, pi, …).

```bash
# install everything published from this repo (interactive picker)
npx skills add aiti-ai/aiti-ai

# install one skill for one agent
npx skills add aiti-ai/aiti-ai --skill ppt-deck -a claude-code
```

Repository page: <https://skills.sh/aiti-ai/aiti-ai> · requires Node.js 22.20+ for the `skills` CLI.

## Skills in this directory

Standalone skills live here as `skills/<name>/SKILL.md` together with their bundled examples,
references and scripts.

| Skill | What it does | Examples | Docs |
|---|---|---|---|
| [`ppt-deck`](./ppt-deck) | Author a 16:9 HTML slide deck and export it to editable or image PPTX; import PPTX back to HTML; embedded narration, MP4 export and static-site publishing | [`demo/slides.html`](./ppt-deck/demo/README.md) + [`demo/screenshots/`](./ppt-deck/demo/screenshots) (PNG previews) | [extension page](https://aiti.pw/extensions/aiti-ppt.html) · [npm package](https://www.npmjs.com/package/@aiti-ai/ppt-deck) |
| [`chinese-tts-spoken-text`](./chinese-tts-spoken-text) | Rewrite Chinese copy into TTS-friendly spoken text (polyphone disambiguation) before speech synthesis | [`examples/`](./chinese-tts-spoken-text/examples/README.md): `input.txt` → `spoken.txt`, `custom-rules.json`, before/after table | [extension page](https://aiti.pw/extensions/tts-polyphone.html) · [npm package](https://www.npmjs.com/package/@aiti-ai/tts-polyphone) |

## Extension skills published from this repo

Extensions keep their AI help-point skills next to the extension
(`extensions/<ext>/skills/<name>/SKILL.md`): the extension loads them from its own directory at
runtime (help points, `@ ask`, CLI prompts). They are referenced from `skills.sh.json` `paths`
so the `skills` CLI publishes them too — no copy is needed.

| Skills | Extension | Docs |
|---|---|---|
| `video-authoring` · `extension-ui` · `media-transcribe` | [`aiti-video-studio`](../extensions/aiti-video-studio/README.md) | [extension page](https://aiti.pw/extensions/aiti-video-studio.html) |
| `containers-ops` | [`aiti-containers`](../extensions/aiti-containers/README.md) | [extension page](https://aiti.pw/extensions/aiti-containers.html) |
| `pre-review` | [`aiti-git-review`](../extensions/aiti-git-review/README.md) | [extension page](https://aiti.pw/extensions/aiti-git-review.html) |
| `model-wizard` · `model-params-fill` | [`aiti-model-wizard`](../extensions/aiti-model-wizard/README.md) | [extension page](https://aiti.pw/extensions/aiti-model-wizard.html) |
| `ui-env-setup` · `windows-virtual-display` | [`aiti-ui-env`](../extensions/aiti-ui-env/README.md) | [extension page](https://aiti.pw/extensions/aiti-ui-env.html) |

## npm

The root package ships `skills/` (see `package.json` `files`), so after installing
`@aiti-ai/pi-web` as a dependency you can link the standalone skills with `npx skills sync`.

## Adding or publishing a skill

1. **Frontmatter** — every `SKILL.md` starts with YAML frontmatter holding at least `name`
   (lowercase, hyphens) and `description` (what it does and when to use it). Quote the
   description when it contains a colon (`description: "…"`), or YAML parsing drops the skill.
   Extension help points also carry `title` / `summary` (+ `.en` variants) and a `SKILL.en.md`.
2. **Location**
   - standalone skill → `skills/<name>/SKILL.md` (optional `examples/`, `references/`, `scripts/`);
   - extension help point → `extensions/<ext>/skills/<name>/SKILL.md`, listed in
     `extensions/<ext>/skills/index.json`, and add `./extensions/<ext>/skills` to the
     `paths` array in [`../skills.sh.json`](../skills.sh.json).
3. **Verify discovery** — `npx skills add aiti-ai/aiti-ai --list` (from GitHub) or
   `npx skills add ./skills --list` (this directory) must list the skill.
4. **Publish** — push to GitHub. skills.sh has no upload/submit API: the `skills` CLI reports
   anonymous install telemetry and skills.sh indexes the repository from it, so one
   `npx skills add aiti-ai/aiti-ai --skill <name>` triggers the repository and skill pages.
5. **Repo page layout** — `skills.sh.json` at the repository root controls `paths`, `groupings`,
   `hidden` and `redirects`; schema: <https://skills.sh/schemas/skills.sh.schema.json>,
   docs: <https://skills.sh/docs/customize>.
