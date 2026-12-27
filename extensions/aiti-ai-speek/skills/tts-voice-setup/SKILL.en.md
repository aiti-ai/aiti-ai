# tts-voice-setup · Local voices

> Voices live in the extension's state directory (`voices.json` + reference audio) and are **reused across providers**; built-in voices are served
> directly by the provider and cannot be deleted. Everything happens in the panel's "Voice management", so the user never touches files.

## 0. Conclusion first (pick the path for the effect the user wants)

| What the user wants | How to do it |
|---|---|
| Just change the voice | engine=**Local** + provider=**Hojo 40M** → pick one in the voice dropdown (4 Chinese voices: Female 1/2, Male 1/2) |
| Use my own voice | provider=**Hojo 80M** (or Qwen3) → **Voice management → + New cloned voice** → upload or record 3-30 seconds → enter the **verbatim transcript** of that audio → Save → select it in the voice dropdown |
| Manage/delete in bulk | In voice management every row has "▶ Preview" and "🗑" (built-in voices have no 🗑) |

Panel path: **Read-aloud settings → Local TTS service → Voice management**.

## 1. Built-in voices (Hojo 40M only, 17)

| Language | Count | Voice id looks like | Panel shows |
|---|---|---|---|
| Chinese | 4 | `hojo_zh_f_01` / `hojo_zh_f_02` / `hojo_zh_m_01` / `hojo_zh_m_02` | Chinese · Female 1 / Chinese · Male 1 … |
| English | 13 | `hojo_en_f_01..08` / `hojo_en_m_01..05` | English · Female 1 … |

- 40M **cannot** clone; 80M / Qwen3 **have no built-in voices** (the voice list goes empty after switching to them — normal, not broken).
- Pronunciation fixes (polyphones): the released 40M/80M ONNX vocab for HoJo **has no pinyin tokens** (measured: 16140 tokens, 0 `<zh_*>`); writing a token such as `<zh_tian1>` only gets read out letter by letter as English letters — **not usable**. Pronunciation is corrected automatically by polyphone disambiguation in the read-aloud preprocessing layer (the `@aiti-ai/tts-polyphone` default table; "Polyphone fix" in the panel can be turned off for comparison); when a proper noun is read wrong, just rewrite the text with characters of the same sound and tone.

## 2. Cloned voices (80M / Qwen3)

**Requirements**: 3-30 seconds of single-speaker speech, quiet, with no obvious background noise; upload wav/mp3/webm (webm needs ffmpeg on the server);
≤10MB; **the transcript must match the audio word for word** (a hard requirement of ICL cloning).

Steps (panel):
1. select provider `Hojo 80M` (voice management opens automatically; with no voices the service cannot read aloud);
2. "+ New cloned voice" → voice name (a stable id is generated);
3. reference audio: upload a file or 🎙 record (stops automatically after at most 15 seconds);
4. **reference text**: type out exactly what the audio says (punctuation optional, characters must not be wrong);
5. language: Chinese / English / Auto (Qwen3 also offers "Speaker vector only" = no transcript needed, slightly lower voice similarity);
6. Save → the new voice appears in the list (marked "clone") → ▶ Preview → select it in the voice dropdown.

**AI can create one for the user** (the same backend API, multipart):

```bash
curl -X POST http://127.0.0.1:30142/dev/api/extensions/aiti-ai-speek/tts/voices \
  -F "name=My voice" -F "refText=<verbatim transcript>" -F "language=Chinese" \
  -F "provider=hojo-80m" -F "audio=@/path/to/ref.wav;type=audio/wav"
# delete (built-in voices are rejected with 409): DELETE .../tts/voices/<id>
# list: GET .../tts/voices
```

## 3. Preview and switching

- Selecting a voice in the dropdown previews one sentence (the local engine goes through `/tts?engine=local`, answered from cache instantly).
- Audio is cached on the server (key = provider|model|voice|text), so switching back to the same voice and sentence does not synthesize again.
- After deleting a cloned voice, if it was the current selection the UI falls back to the default (the frontend clears stale ids when the list changes).

## 4. Troubleshooting

| Symptom | Cause/fix |
|---|---|
| No sound after switching to 80M | 80M has no built-in voices. The panel shows "No voices yet (create a cloned voice)" and opens voice management automatically → create one |
| Preview returns 400 / says the voice does not exist | The voice id belongs to another provider (e.g. a 40M built-in voice is unusable under 80M), or it was deleted → pick again |
| The clone does not sound like the person | Reference audio has heavy noise / is too short / contains several speakers; a transcript that does not match the audio is the most common cause |
| Uploading webm fails | No ffmpeg on the server (`sudo apt install ffmpeg`), or use wav instead |
| The record button is not clickable | A non-https/loopback page gets no microphone (the panel says so); upload a file instead |
| Duration rejected | The server allows 3-30 seconds (measured: under 2.5s or over 35s is rejected with a message) |

## 5. Verification

```bash
curl -s .../tts/voices           # { provider, supportsClone, voices:[{id,label,builtin}] }
curl -s .../voices               # merged view: edge voices + engines.local + localVoices
```
