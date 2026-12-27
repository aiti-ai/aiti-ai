#!/usr/bin/env python3
"""
Local ASR for video-studio (offline): fsmn-vad segmentation + SenseVoiceSmall.

Usage: <asr-venv>/bin/python asr-local.py --audio <wav> [--context <text>] [--min-seg-ms 300]
Output (stdout, single line JSON):
  {"engine":"sensevoice+fsmn-vad","durationMs":2448,"segments":[{"id":"s1","startMs":110,"endMs":2430,"text":"..."}]}

Time anchors come from fsmn-vad ([start_ms, end_ms] per segment); SenseVoice only
transcribes text — it never invents timestamps. `context` seeds nothing today
(SenseVoiceSmall has no model-level hotwords); it is reserved for a future
contextual engine and is echoed in the result for transparency.
"""
import argparse
import json
import re
import sys

import numpy as np

TAG_RE = re.compile(r"<\|[^|]+\|>")


def strip_tags(text: str) -> str:
    return TAG_RE.sub("", text or "").strip()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--context", default="")
    ap.add_argument("--min-seg-ms", type=int, default=300)
    args = ap.parse_args()

    from funasr import AutoModel

    vad = AutoModel(model="iic/speech_fsmn_vad_zh-cn-16k-common-pytorch", disable_update=True, device="cpu")
    asr = AutoModel(model="iic/SenseVoiceSmall", disable_update=True, device="cpu")

    import soundfile as sf

    audio, sr = sf.read(args.audio, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    duration_ms = int(round(len(audio) / sr * 1000))

    vres = vad.generate(input=args.audio)
    raw = vres[0].get("value", []) if vres else []
    segments = []
    for i, (s_ms, e_ms) in enumerate(raw):
        s_ms, e_ms = int(s_ms), int(e_ms)
        if e_ms - s_ms < max(150, args.min_seg_ms):
            continue
        seg = audio[int(s_ms * sr / 1000): int(e_ms * sr / 1000)]
        if seg.size == 0:
            continue
        try:
            r = asr.generate(input=seg, fs=sr)
            text = strip_tags((r or [{}])[0].get("text", ""))
        except Exception as exc:  # one bad segment must not sink the run
            text = ""
            print(f"[asr-local] segment {i} failed: {exc}", file=sys.stderr)
        if text:
            segments.append({"id": f"s{len(segments) + 1}", "startMs": s_ms, "endMs": e_ms, "text": text})

    out = {
        "engine": "sensevoice+fsmn-vad",
        "durationMs": duration_ms,
        "segments": segments,
        "context": args.context,
        "mock": False,
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
