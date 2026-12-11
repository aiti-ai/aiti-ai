# asr-gpu · ASR service GPU acceleration guide

Move aiti-ai-input's ASR (8767/8766) from CPU to **GPU** (Linux/Windows AMD ROCm · NVIDIA CUDA · macOS MPS); when support is not confirmed, fall back to CPU.
**This manual contains public, generic information only**: identify hardware with public commands, match versions against official information sources, follow the upgrade/rollback flow.
**Do not hardcode any specific machine model or override value** — every machine's GPU and driver differ; probe live with commands and read the official docs.

## 1. Identify the GPU (public commands, work on any machine)

```bash
# 1) Hardware model (PCI vendor device name: AMD / NVIDIA / Intel)
lspci | grep -iE 'vga|display|3d'
#   Windows: wmic path win32_VideoController get name  or  Get-CimInstance Win32_VideoController
#   macOS:   system_profiler SPDisplaysDataType | grep -iE 'chipset|metal'

# 2) Pick the probe tool by vendor:
#   NVIDIA (after the driver is installed)
nvidia-smi                                  # model/driver/CUDA version/memory usage
#   AMD Linux (after ROCm is installed)
rocminfo | grep -E 'Marketing Name|Compute Unit|gfx'   # gfxXXXX = the LLVM target name, the key value
/opt/rocm/bin/rocm-smi | head -20                      # temperature/usage/VRAM
#   AMD Windows: check the GPU model/driver on the AMD Software (Adrenalin) settings page
#   macOS: system_profiler shows Metal support (all Apple Silicon supports it)

# 3) Device nodes (Linux, both vendors)
ls /dev/kfd 2>/dev/null && echo 'kfd (AMD ROCm) present'   # no kfd = the kernel module is not loaded
ls -la /dev/dri/                                        # renderD128 etc.
```

**Read it → pick a path**:
- **NVIDIA** → §2-N CUDA path (the most complete official support; usually install directly)
- **AMD** → determine the gfx name (Linux rocminfo / the official support matrix on Windows):
  - `gfx90a/gfx942` (CDNA data center) · `gfx1100/gfx1101/gfx1201` (RDNA3/RDNA4 discrete GPUs) → **fully supported officially, install directly** (Linux §2-A / Windows §2-W)
  - `gfx1103` (RDNA3 APU integrated GPU, 780M class)/`gfx1150` (RDNA3.5) → Linux needs a special index (§2-A); on Windows go through the official wheels in §2-W
  - Unknown gfx / no information → unsupported → fall back to CPU (§4)
- **Intel** (Arc/integrated) → neither official ROCm nor CUDA supports it; Intel goes the oneAPI/IPEX route instead, **this service falls back to CPU by default** (§4)
- **macOS** (Apple Silicon / Intel) → §2-M: ROCm/CUDA are not supported, only the MPS backend counts; funasr has poor mps compatibility → most likely a CPU fallback

## 2-N. NVIDIA CUDA path (the most complete official support)

| Topic | Official URL |
|---|---|
| Driver download | https://www.nvidia.com/Download/index.aspx |
| CUDA toolkit / install | https://docs.nvidia.com/cuda/cuda-installation-guide-linux/ |
| PyTorch install selector | https://pytorch.org/get-started/locally/ |

```bash
# 2-N.1 NVIDIA driver (nvidia-driver or runfile; once nvidia-smi lists devices the driver is OK)
# 2-N.2 PyTorch CUDA build (use the --index-url the pytorch.org selector gives for the version)
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu<version>
# 2-N.3 Real test (the same false-positive checks as the §3 GPU real test)
```

## 2-W. Windows · AMD ROCm path (officially supported, mind the version limits)

| Topic | Official URL |
|---|---|
| ROCm on Radeon & Ryzen (Windows/Linux entry point) | https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/index.html |
| Windows PyTorch install (PIP) | **https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/install/installrad/windows/install-pytorch.html** |
| Windows llama.cpp prebuilt (verified by AMD) | **https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/advanced/advancedrad/windows/llm/llamacpp.html** |
| TheRock (official PyTorch ROCm build project, usable on Windows) | https://github.com/ROCm/TheRock |

**Key points (stated officially; check the docs for the latest)**:
- Windows PyTorch ROCm targets the **Radeon 9000/7000 series + Ryzen APU (gfx110X/gfx115X/gfx120X)**; ROCm 7.2.1 requires **Python 3.12 + the specified Adrenalin driver version** (a mismatch fails silently)
- **Install the rocm SDK packages before PyTorch** (the official `repo.radeon.com` `rocm_sdk_core/devel/libraries_custom` wheels + tar.gz), otherwise `is_available()` is False after torch is installed
- **The CPU torch build being overwritten by pip's dependency resolver is a real pitfall** (official issue #5733) → install straight from an explicit URL with `--no-cache-dir` and verify `torch.cuda.is_available()` right after install
- **WSL2 alternative**: on Windows an AMD GPU can also use WSL2 + ROCDXG (Strix/Strix Halo supported since official Adrenalin 26.2.2 + ROCm 7.2.1) — performance is closer to Linux and the ecosystem is fuller
- llama.cpp goes through the official AMD prebuilt binaries (gfx110X/gfx115X/gfx120X with `-ngl 99` to offload everything to the GPU)

## 2-M. macOS · GPU acceleration path (no ROCm; use Metal/MPS or CPU)

| Topic | Official URL |
|---|---|
| PyTorch MPS backend (Apple official) | https://developer.apple.com/metal/pytorch/ |
| MPS backend notes (PyTorch official) | https://docs.pytorch.org/docs/stable/notes/mps.html |

**Key points**:
- **ROCm/CUDA do not support macOS** — only Apple GPUs (Apple Silicon) have the PyTorch **MPS backend** (Metal Performance Shaders), with device **`mps`** (`torch.device("mps")`, provided `torch.backends.mps.is_available()` is True)
- Install: the standard `pip install torch` (macOS ships MPS by default); no special index needed
- Service side: `AITI_ASR_DEVICE=mps` (**funasr has poor mps support, so CPU is usually still used** — test first, then decide)
- Verify: a real mps test + watch for **Fallback warnings** (once they appear, some operators run on the CPU and the speedup may be nominal)

## 2-A. AMD ROCm path (Linux)

| Topic | Official URL |
|---|---|
| GPU compatibility spec table (gfx name/architecture/support list) | https://rocm.docs.amd.com/en/latest/reference/gpu-specs.html |
| ROCm compatibility matrix (version × GPU) | https://rocm.docs.amd.com/en/latest/compatibility/compatibility-matrix.html |
| ROCm install (amdgpu-install / runfile) | https://rocm.docs.amd.com/en/latest/how-to/installation/ |
| PyTorch ROCm install page | https://docs.amd.com/zh-CN/rocm/latest/how-to/ai-frameworks/pytorch |
| AMD official nightly index (includes APU kernels) | https://docs.amd.com/en-US/rocm/latest/ai-frameworks/pytorch/#extra-install-notes |
| TheRock (official PyTorch ROCm build project) | https://github.com/ROCm/TheRock |

```bash
# 2-A.1 Install the full official ROCm (or confirm it is already there)
sudo apt install amdgpu-install && amdgpu-install --usecase=rocm   # Ubuntu
# or use the runfile for the distribution listed on the spec page
# 2-A.2 Confirm the driver layer is OK (without torch)
rocminfo | grep -E 'gfx|Compute Unit'      # seeing the target gfx = the driver is fine
# 2-A.3 Install PyTorch (decide by gfx):
#   a) officially supported gfx (discrete/data center) → stable release
pip install torch torchaudio --index-url https://download.pytorch.org/whl/rocm6.x
#   b) APU/part of RDNA3 → AMD official nightly gfx index (--pre; version strings carry the a0+rocm prefix)
pip install --pre torch torchvision torchaudio --index-url <the official nightly index from the table above>
#   c) TheRock route (ROCm 7.x): follow the pip command in TheRock's README (versions strictly per the repo table)
```

**How to derive HSA_OVERRIDE_GFX_VERSION (AMD only, never hardcode)**:
- target gfx name → the matching `11.0.M` (gfx1101→11.0.1, gfx1102→11.0.2, gfx1103→11.0.2 or 11.0.3; **try the actually working values one by one on the machine** — different ROCm versions accept different values)
- how to check: `ls /opt/rocm/lib/rocblas/library/` (or `find / -name 'librocblas*'`) to see which `11.0.x` have compiled libraries, **pick a value that exists as a library file**
- symptoms of a wrong value: `invalid device function` / `GPU Hang` / segfault / the desktop flashes black → change the value or roll back

## 3. GPU real test (false-positive detection — is_available() being True does not mean the kernel runs)

```bash
python -c "
import torch
print('torch', torch.__version__, '| cuda', torch.cuda.is_available())
a = torch.randn(1024,1024,device='cuda'); b = torch.randn(1024,1024,device='cuda')
c = a @ b; torch.cuda.synchronize()
print('GPU matmul OK:', float(c[0,0]))   # an error/crash here = the kernel does not match → change version/driver/index
"
# AMD Linux needs export HSA_OVERRIDE_GFX_VERSION=<the value found in §2-A> first (not needed for NVIDIA/Windows AMD)
# macOS: change device to 'mps' and confirm torch.backends.mps.is_available() first
```

## 4. Upgrade the ASR service to the GPU build (the code already supports it)

The service reads the `env` object of `~/.pi/web/data/aiti-ai-input/asr-config.json` and injects all of it into the process environment at startup
(precedence config.env > process env > code default `"cpu"`). **Production shortcut: change the config + restart, do not touch the code.**

```bash
# 4.1 Through the management dialog's "⚙️ Environment variables" (or edit the json directly)
#   env may contain (standard key names, no aliases needed):
#     AITI_ASR_DEVICE          = cuda:0            # common to NVIDIA/AMD; macOS can use mps (needs a real test)
#     AITI_ASR_COMPUTE_DTYPE   = float16
#     HSA_OVERRIDE_GFX_VERSION = <the value found in §2-A>   # needed for AMD Linux only; do not set it for NVIDIA / Windows AMD / mps
# 4.2 If asr-venv's torch is the CPU build → rebuild (`pip uninstall -y torch torchaudio`, then reinstall per §2-N/§2-W/§2-A)
# ⚠ Pitfall (hit in practice): **do not put torch/torchaudio lines in requirements.txt** —
#   if the service start script runs `pip install -r requirements.txt`, `torchaudio>=X.Y` pulls the **CUDA build** from PyPI over the ROCm build
#   (an a0 prerelease version string does not satisfy the >= check) → `libcudart.so.13: cannot open shared object file`, a crash on the missing library.
#   Correct approach: pin torch/torchaudio manually in the venv (TheRock wheel or the official index) and keep requirements to business dependencies only;
#   or simply make the start script **not run pip install automatically** (the venv is locked by the deployment).
# 4.3 Restart the service (the dialog's ⟳ or /asr/control {action:"restart"})
# 4.4 Verify (in order):
curl -s http://127.0.0.1:8767/health          # stream_loaded/offline_loaded/quick_loaded all true
# real audio transcription (server/test_asr_stream.py or POST /voice/transcribe) + utilization sampling:
#   NVIDIA: watch nvidia-smi --query-gpu=utilization.gpu --format=csv repeatedly
#   AMD:    watch rocm-smi --showuse repeatedly; a GPU% rise = really on the GPU; stuck at 0% = silently falling back to CPU
#   macOS:  torch.backends.mps.is_available() + no Fallback warnings
```

## 5. Cannot adapt / tests fail → fall back to CPU (recommended path)

```bash
# 5.1 Clear the GPU entries from the config (empty the env, or delete AITI_ASR_DEVICE/HSA_OVERRIDE)
#     delete the rows in the ⚙️ management dialog and save, or edit the json directly: "env": {}
# 5.2 If asr-venv already switched to GPU torch → install the CPU build again
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu
# 5.3 Restart the service → /health confirms all three models loaded → real transcription in normal ms with no GPU usage
# 5.4 Fallback of last resort: if asr-venv is broken, delete and rebuild it (start-stream.sh runs pip install requirements.txt automatically)
```

**Rollback criteria (any one met means roll back)**:
- GPU utilization stays at 0% (it is not really used)
- Real inference reports `Memory access fault` / `GPU Hang` / `invalid device function` / segfault
- macOS MPS emits many Fallback warnings (the speedup is nominal)
- The desktop/display stutters or flashes black (when an iGPU also drives the display, a GPU hang drags the desktop down) → **roll back to CPU immediately**

## 6. Key reminders

- **iGPU risk**: an integrated GPU also drives the desktop display, so a GPU hang takes the desktop down with it; run the §3 unit test before using GPU inference, and only put it on the service once it is stable
- **Kernel regressions**: amdgpu driver GPU hangs are sometimes a **kernel version regression** (switching kernels fixes it); on an unexplained hang, first check whether the kernel version and amdgpu-dkms match
- **CTranslate2 exception**: `voice-asr.py` (8765 faster-whisper) is built on CTranslate2 — it **has the NVIDIA CUDA backend only; AMD/macOS are not supported**; on an AMD machine keep that service on CPU (do not set `AITI_ASR_DEVICE=cuda`)
- **Windows constraints**: the PyTorch ROCm wheels require Python 3.12 + a matching Adrenalin driver, and the rocm SDK must be installed first — the version chain is strict, read the official page before acting
- **Do not poll in a loop**: to verify load state use `/health` polling at most 30 times × 2s, or wait for events; never a setInterval loop
- **Nothing on this machine is uploaded anywhere**: diagnostics stay in the local log
