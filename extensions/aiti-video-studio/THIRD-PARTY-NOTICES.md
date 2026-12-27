# Third-party notices

## Cinetic Studio (`pace` / `verify`)

`server/pace.ts`, `server/verify.ts` and `server/beat.ts` in this extension are TypeScript ports of the editorial
pace review (`tempo.py`), export verification (`review.py`) and beat/attack detection (`rhythm.py`) tools from
[Leonxlnx/cinetic](https://github.com/Leonxlnx/cinetic) (Cinetic Studio), adapted for the
ati-video-studio compose/report/CLI pipeline. The original project is distributed under the
MIT License:

```
MIT License

Copyright (c) 2026 Leonxlnx

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Code2Video workflow references (documentation only)

`skills/video-authoring/references/code2video.md` adapts workflow ideas (spec-first
authoring, pure `frame(t)` rendering, cold-read contact-sheet review, verification
checklists) from two public projects:

- [NVlabs/nanolize](https://github.com/NVlabs/nanolize) — Nano Code2Video skill,
  Apache License 2.0, Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES.
- [OpenSenseNova/SenseNova-6.8-Code2Video](https://github.com/OpenSenseNova/SenseNova-6.8-Code2Video) —
  `code-video` skill (the repository ships no explicit license file; referenced as a
  method source only).

The guide text was written anew for this extension's `surface: "film"`, `vs still`
and compose pipeline; no upstream code or prose was copied verbatim.

## three.js (demo asset)

`demos/threejs-film/film/vendor/three.module.min.js` is three.js 0.170.0
(Copyright 2010-2024 Three.js Authors, MIT License — the SPDX header is retained
at the top of the file). Source: <https://github.com/mrdoob/three.js>.
