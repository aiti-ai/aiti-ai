/**
 * aiti-ui-env · Windows virtual display support.
 *
 * Windows has no user-space display server like Xvfb: the display stack is the
 * kernel WDDM stack. The equivalent of "add a screen" is an IddCx indirect
 * display driver, which makes Windows see a real monitor on the current
 * interactive session. This module owns:
 *
 *   - monitor enumeration (EnumDisplayMonitors/GetMonitorInfo, DPI-aware so the
 *     rectangles are physical pixels, matching ffmpeg/gdigrab),
 *   - mapping a GDI screen (`\\.\DISPLAY1`) to its monitor PnP device and parent
 *     display adapter (QueryDisplayConfig + DEVPKEY_Device_Parent), which is how
 *     a virtual monitor is told apart from a physical one,
 *   - management of the official signed Virtual Display Driver (install,
 *     settings XML, device restart) behind an elevation boundary,
 *   - window placement on a monitor (the Windows form of "session bound to a
 *     display": there is no per-process display selection),
 *   - capture rectangles for screenshots and video recording.
 *
 * Everything PowerShell-based is cached: each call compiles the C# helper in a
 * fresh process (~1s), so probes must not be repeated per keystroke.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { findTightVnc, winExec, winPwsh, winPwshFile, winServiceState } from "./win.js";
import { downloadArtifact } from "./artifact-download.js";

// ─────────────────────────── types ───────────────────────────

export interface WinRect { x: number; y: number; w: number; h: number }

export type WinAdapterVendor = "vdd" | "oray" | "other-idd" | "physical";

export interface WinAdapter {
  instanceId: string;
  name: string;
  status: string;
  virtual: boolean;
  vendor: WinAdapterVendor;
  hardwareIds: string[];
}

export interface WinMonitor {
  /** 1-based index in GDI order (`\\.\DISPLAY1` → 1). */
  index: number;
  /** GDI device name, e.g. `\\.\DISPLAY1`. */
  id: string;
  /** Monitor PnP friendly name (may be empty for generic monitors). */
  name: string;
  /** Monitor PnP instance id, e.g. `DISPLAY\BOE0893\4&...`. */
  instance: string | null;
  /** Parent display adapter instance id. */
  parent: string | null;
  /** True when the parent adapter is an indirect/virtual display driver. */
  virtual: boolean;
  vendor: WinAdapterVendor;
  primary: boolean;
  rect: WinRect;
  resolution: string;
  refresh: number;
}

const MONITOR_CACHE_MS = 4000;
let listCache: { at: number; monitors: WinMonitor[]; adapters: WinAdapter[] } | null = null;

export function invalidateWinDisplayCache(): void { listCache = null; }

// ─────────────────────────── C# helper script ───────────────────────────

const HELPER_VERSION = "11";

/** Static PowerShell helper (C# via Add-Type). Written once to the cache dir;
 *  each action re-runs it (compile cost is per process, the file avoids
 *  re-quoting a large here-string on every call). */
const HELPER_PS = String.raw`param([string]$Action = "list", [string]$Mode = "", [string]$ProcIds = "", [int]$X = 0, [int]$Y = 0, [int]$W = 0, [int]$H = 0, [switch]$Maximize)
$ErrorActionPreference = "Stop"
# Compile the C# helper once into a DLL next to this script and load it from
# there afterwards: Add-Type compilation is the dominant cost of a cold call.
$dll = Join-Path $PSScriptRoot "AitiDisplay-v6.dll"
$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class AitiDisplay {
  // ---- monitor enumeration (DPI-aware: physical pixels) ----
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct MONITORINFOEX {
    public uint cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr h, ref MONITORINFOEX mi);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  // ---- display config (screen <-> monitor device mapping) ----
  [StructLayout(LayoutKind.Sequential)] public struct LUID { public uint LowPart; public int HighPart; }
  [StructLayout(LayoutKind.Sequential)] public struct RATIONAL { public uint Numerator; public uint Denominator; }
  [StructLayout(LayoutKind.Sequential)] public struct PATH_SOURCE_INFO { public LUID adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct PATH_TARGET_INFO {
    public LUID adapterId; public uint id; public uint modeInfoIdx; public uint outputTechnology;
    public uint rotation; public uint scaling; public RATIONAL refreshRate; public uint scanLineOrdering;
    [MarshalAs(UnmanagedType.Bool)] public bool targetAvailable; public uint statusFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct PATH_INFO { public PATH_SOURCE_INFO sourceInfo; public PATH_TARGET_INFO targetInfo; public uint flags; }
  [StructLayout(LayoutKind.Sequential, Size = 64)] public struct MODE_INFO { public uint infoType; public uint id; public LUID adapterId; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SOURCE_NAME {
    public uint type; public uint size; public LUID adapterId; public uint id;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string gdiName; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct TARGET_NAME {
    public uint type; public uint size; public LUID adapterId; public uint id; public uint flags;
    public uint outputTechnology; public ushort edidManufactureId; public ushort edidProductCodeId; public uint connectorInstance;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string friendly;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string monitorPath; }
  [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPath, out uint numMode);
  [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint numPath, [Out] PATH_INFO[] paths, ref uint numMode, [Out] MODE_INFO[] modes, IntPtr topo);
  [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref SOURCE_NAME req);
  [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref TARGET_NAME req);

  // ---- window placement ----
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);

  // ---- device tree (SetupAPI): instance ids, parent adapter, hardware ids ----
  [StructLayout(LayoutKind.Sequential)] public struct SP_DEVINFO_DATA {
    public uint cbSize; public Guid ClassGuid; public uint DevInst; public IntPtr Reserved; }
  [StructLayout(LayoutKind.Sequential)] public struct DEVPROPKEY { public Guid fmtid; public uint pid; }
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "SetupDiGetClassDevsW")]
  static extern IntPtr SetupDiGetClassDevsGuid(ref Guid classGuid, IntPtr enumerator, IntPtr hwndParent, uint flags);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "SetupDiGetClassDevsW")]
  static extern IntPtr SetupDiGetClassDevsAll(IntPtr classGuid, IntPtr enumerator, IntPtr hwndParent, uint flags);
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiEnumDeviceInfo(IntPtr set, uint index, ref SP_DEVINFO_DATA data);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetupDiGetDeviceInstanceId(IntPtr set, ref SP_DEVINFO_DATA data, System.Text.StringBuilder id, uint size, out uint required);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetupDiOpenDeviceInfo(IntPtr set, string instanceId, IntPtr parent, uint flags, ref SP_DEVINFO_DATA data);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetupDiGetDeviceProperty(IntPtr set, ref SP_DEVINFO_DATA data, ref DEVPROPKEY key, out uint type, byte[] buffer, uint size, out uint required, uint flags);
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);

  static readonly DEVPROPKEY PK_Parent = new DEVPROPKEY { fmtid = new Guid("4340a6c5-93fa-4706-972c-7b648008a5a7"), pid = 8 };
  static readonly DEVPROPKEY PK_HardwareIds = new DEVPROPKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 3 };
  static readonly DEVPROPKEY PK_DeviceDesc = new DEVPROPKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 2 };
  static readonly DEVPROPKEY PK_FriendlyName = new DEVPROPKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };

  static byte[] GetPropRaw(IntPtr set, ref SP_DEVINFO_DATA data, DEVPROPKEY key, out uint type) {
    uint size; type = 0;
    SetupDiGetDeviceProperty(set, ref data, ref key, out type, null, 0, out size, 0);
    if (size == 0) return null;
    var buf = new byte[size];
    if (!SetupDiGetDeviceProperty(set, ref data, ref key, out type, buf, size, out size, 0)) return null;
    return buf;
  }
  static string GetStringProp(IntPtr set, ref SP_DEVINFO_DATA data, DEVPROPKEY key) {
    uint type; var raw = GetPropRaw(set, ref data, key, out type);
    if (raw == null) return "";
    return System.Text.Encoding.Unicode.GetString(raw).TrimEnd('\0');
  }
  static string[] GetListProp(IntPtr set, ref SP_DEVINFO_DATA data, DEVPROPKEY key) {
    uint type; var raw = GetPropRaw(set, ref data, key, out type);
    if (raw == null) return new string[0];
    return System.Text.Encoding.Unicode.GetString(raw).Split(new char[]{'\0'}, StringSplitOptions.RemoveEmptyEntries);
  }

  /** "instance|deviceDesc|hardwareIds(csv)" for every present device of a class. */
  public static string[] Devices(string classGuid) {
    var guid = new Guid(classGuid);
    IntPtr set = SetupDiGetClassDevsGuid(ref guid, IntPtr.Zero, IntPtr.Zero, 0x2 /*DIGCF_PRESENT*/);
    var list = new List<string>();
    if (set == IntPtr.Zero) return list.ToArray();
    try {
      var data = new SP_DEVINFO_DATA(); data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
      for (uint i = 0; SetupDiEnumDeviceInfo(set, i, ref data); i++) {
        var sb = new System.Text.StringBuilder(1024); uint need;
        SetupDiGetDeviceInstanceId(set, ref data, sb, 1024, out need);
        var hw = GetListProp(set, ref data, PK_HardwareIds);
        list.Add(sb + "|" + GetStringProp(set, ref data, PK_DeviceDesc) + "|" + string.Join(",", hw));
        data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
      }
    } finally { SetupDiDestroyDeviceInfoList(set); }
    return list.ToArray();
  }

  static SP_DEVINFO_DATA OpenInstance(string instanceId) {
    IntPtr set = SetupDiGetClassDevsAll(IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0x4 /*DIGCF_ALLCLASSES*/);
    var data = new SP_DEVINFO_DATA(); data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
    try { if (!SetupDiOpenDeviceInfo(set, instanceId, IntPtr.Zero, 0, ref data)) return new SP_DEVINFO_DATA(); }
    finally { SetupDiDestroyDeviceInfoList(set); }
    return data;
  }

  /** Parent device instance of a PnP device (e.g. the display adapter of a monitor). */
  public static string Parent(string instanceId) {
    IntPtr set = SetupDiGetClassDevsAll(IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0x4);
    if (set == IntPtr.Zero) return "";
    try {
      var data = new SP_DEVINFO_DATA(); data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
      if (!SetupDiOpenDeviceInfo(set, instanceId, IntPtr.Zero, 0, ref data)) return "";
      return GetStringProp(set, ref data, PK_Parent);
    } finally { SetupDiDestroyDeviceInfoList(set); }
  }

  /** Friendly name (fallback: device description) of a PnP device. */
  public static string DeviceName(string instanceId) {
    IntPtr set = SetupDiGetClassDevsAll(IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0x4);
    if (set == IntPtr.Zero) return "";
    try {
      var data = new SP_DEVINFO_DATA(); data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
      if (!SetupDiOpenDeviceInfo(set, instanceId, IntPtr.Zero, 0, ref data)) return "";
      var name = GetStringProp(set, ref data, PK_FriendlyName);
      return name != "" ? name : GetStringProp(set, ref data, PK_DeviceDesc);
    } finally { SetupDiDestroyDeviceInfoList(set); }
  }

  // ---- driver install: root-enumerated device (devcon install equivalent) ----
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr SetupDiCreateDeviceInfoList(IntPtr classGuid, IntPtr hwndParent);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetupDiCreateDeviceInfo(IntPtr set, string deviceName, ref Guid classGuid, string deviceDesc, IntPtr hwndParent, uint flags, ref SP_DEVINFO_DATA data);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool SetupDiSetDeviceRegistryProperty(IntPtr set, ref SP_DEVINFO_DATA data, uint property, byte[] buffer, uint size);
  [DllImport("setupapi.dll", SetLastError = true)]
  static extern bool SetupDiCallClassInstaller(uint function, IntPtr set, ref SP_DEVINFO_DATA data);
  [DllImport("newdev.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool UpdateDriverForPlugAndPlayDevices(IntPtr hwndParent, string hardwareId, string infPath, uint flags, out bool rebootRequired);

  /** Create the root device node for an IddCx driver and bind the INF to it.
   *  pnputil only stages the package; a root-enumerated device needs this
   *  (what devcon install does). Must run elevated. */
  public static string InstallRootDevice(string hardwareId, string infPath, string classGuid, string deviceDesc) {
    var guid = new Guid(classGuid);
    // devcon passes a NULL class to the list and the real class to CreateDeviceInfo.
    IntPtr set = SetupDiCreateDeviceInfoList(IntPtr.Zero, IntPtr.Zero);
    if (set == IntPtr.Zero || set == (IntPtr)(-1)) return "create-list failed: " + Marshal.GetLastWin32Error() + " handle=" + set;
    try {
      var data = new SP_DEVINFO_DATA(); data.cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
      // With DICD_GENERATE_ID, DeviceName is a device ID (no backslash): the
      // class name is what neflib/devcon pass. The hardware id is set next.
      if (!SetupDiCreateDeviceInfo(set, "Display", ref guid, deviceDesc, IntPtr.Zero, 0x1 /*DICD_GENERATE_ID*/, ref data))
        return "create-device failed: " + Marshal.GetLastWin32Error();
      var hw = System.Text.Encoding.Unicode.GetBytes(hardwareId + "\0\0");
      if (!SetupDiSetDeviceRegistryProperty(set, ref data, 0x1 /*SPDRP_HARDWAREID*/, hw, (uint)hw.Length))
        return "set-hardwareid failed: " + Marshal.GetLastWin32Error();
      if (!SetupDiCallClassInstaller(0x19 /*DIF_REGISTERDEVICE*/, set, ref data))
        return "register-device failed: " + Marshal.GetLastWin32Error();
    } finally { SetupDiDestroyDeviceInfoList(set); }
    bool reboot = false;
    if (!UpdateDriverForPlugAndPlayDevices(IntPtr.Zero, hardwareId, infPath, 0x1 /*INSTALLFLAG_FORCE*/, out reboot))
      return "update-driver failed: " + Marshal.GetLastWin32Error();
    return "OK reboot=" + reboot;
  }

  public static string[] Monitors() {
    SetProcessDpiAwarenessContext((IntPtr)(-4)); // PER_MONITOR_AWARE_V2
    var list = new List<string>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr h, IntPtr hdc, ref RECT r, IntPtr d) => {
      var mi = new MONITORINFOEX(); mi.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFOEX));
      if (GetMonitorInfo(h, ref mi)) {
        list.Add(mi.szDevice + "|" + mi.rcMonitor.left + "," + mi.rcMonitor.top + "," + (mi.rcMonitor.right - mi.rcMonitor.left) + "," + (mi.rcMonitor.bottom - mi.rcMonitor.top) + "|" + ((mi.dwFlags & 1) != 0 ? "1" : "0"));
      }
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  /** One row per active display path: gdi|refresh|monitorPath. */
  public static string[] Paths() {
    uint nPath, nMode;
    int rc = GetDisplayConfigBufferSizes(2, out nPath, out nMode); // QDC_ONLY_ACTIVE_PATHS
    if (rc != 0) return new string[0];
    var paths = new PATH_INFO[nPath]; var modes = new MODE_INFO[nMode];
    rc = QueryDisplayConfig(2, ref nPath, paths, ref nMode, modes, IntPtr.Zero);
    if (rc != 0) return new string[0];
    var result = new List<string>();
    for (int i = 0; i < nPath; i++) {
      var sn = new SOURCE_NAME(); sn.type = 1; sn.size = (uint)Marshal.SizeOf(typeof(SOURCE_NAME));
      sn.adapterId = paths[i].sourceInfo.adapterId; sn.id = paths[i].sourceInfo.id;
      DisplayConfigGetDeviceInfo(ref sn);
      var tn = new TARGET_NAME(); tn.type = 2; tn.size = (uint)Marshal.SizeOf(typeof(TARGET_NAME));
      tn.adapterId = paths[i].targetInfo.adapterId; tn.id = paths[i].targetInfo.id;
      DisplayConfigGetDeviceInfo(ref tn);
      uint num = paths[i].targetInfo.refreshRate.Numerator, den = paths[i].targetInfo.refreshRate.Denominator;
      int hz = den == 0 ? 0 : (int)Math.Round((double)num / den);
      result.Add(sn.gdiName + "|" + hz + "|" + tn.monitorPath);
    }
    return result.ToArray();
  }

  // ---- desktop topology (extend/clone/...) ----
  [DllImport("user32.dll")] static extern int SetDisplayConfig(uint numPath, IntPtr paths, uint numModes, IntPtr modes, uint flags);

  /** Apply a standard topology: extend=4, clone=2, internal=1, external=8 (+SDC_APPLY). */
  public static int SetTopology(string mode) {
    uint topo = mode == "extend" ? 4u : mode == "clone" ? 2u : mode == "external" ? 8u : 1u;
    return SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, topo | 0x80u);
  }

  /** Move every visible top-level window of the given pids into the rectangle. */
  public static int PlaceWindow(string pidList, int x, int y, int w, int h, bool maximize) {
    var wanted = new HashSet<uint>();
    foreach (var part in pidList.Split(',')) { uint v; if (uint.TryParse(part.Trim(), out v)) wanted.Add(v); }
    int moved = 0;
    EnumWindows((IntPtr hWnd, IntPtr l) => {
      uint wpid;
      GetWindowThreadProcessId(hWnd, out wpid);
      if (!wanted.Contains(wpid)) return true;
      if (!IsWindowVisible(hWnd)) return true;
      if (GetWindowTextLength(hWnd) == 0) return true;
      if (GetWindow(hWnd, 4) != IntPtr.Zero) return true; // GW_OWNER: skip owned popups
      SetWindowPos(hWnd, IntPtr.Zero, x, y, w, h, 0x0004 /*SWP_NOZORDER*/ | 0x0010 /*SWP_NOACTIVATE*/);
      if (maximize) ShowWindow(hWnd, 3 /*SW_MAXIMIZE*/);
      moved++;
      return true;
    }, IntPtr.Zero);
    return moved;
  }
}
'@
if (-not (Test-Path $dll)) {
  try { Add-Type -TypeDefinition $src -OutputAssembly $dll -ErrorAction Stop } catch { }
}
try { Add-Type -Path $dll -ErrorAction Stop } catch { Add-Type -TypeDefinition $src }
switch ($Action) {
  "list" {
    $monitors = @()
    foreach ($row in [AitiDisplay]::Monitors()) {
      $p = $row -split '\|'
      $rect = $p[1] -split ','
      $monitors += [pscustomobject]@{ id = $p[0]; x = [int]$rect[0]; y = [int]$rect[1]; w = [int]$rect[2]; h = [int]$rect[3]; primary = ($p[2] -eq "1") }
    }
    $paths = @()
    foreach ($row in [AitiDisplay]::Paths()) {
      $p = $row -split '\|'
      $paths += [pscustomobject]@{ id = $p[0]; refresh = [int]$p[1]; monitorPath = $p[2] }
    }
    $adapters = @([AitiDisplay]::Devices('{4d36e968-e325-11ce-bfc1-08002be10318}') | ForEach-Object {
      $p = $_ -split '\|', 3
      [pscustomobject]@{ instanceId = $p[0]; name = $p[1]; status = "OK"; hardwareIds = @($p[2] -split ',') }
    })
    $monitorDevices = @()
    foreach ($p in ($paths | Where-Object { $_.monitorPath })) {
      $inst = $null
      if ($p.monitorPath -match 'DISPLAY#([^#]+)#([^#]+)#') { $inst = "DISPLAY\$($Matches[1])\$($Matches[2])" }
      if (-not $inst) { continue }
      $monitorDevices += [pscustomobject]@{ instance = $inst; name = [AitiDisplay]::DeviceName($inst); parent = [AitiDisplay]::Parent($inst) }
    }
    [pscustomobject]@{ monitors = $monitors; paths = $paths; adapters = $adapters; monitorDevices = $monitorDevices } | ConvertTo-Json -Depth 5 -Compress
  }
  "topology" {
    $rc = [AitiDisplay]::SetTopology($Mode)
    [pscustomobject]@{ ok = ($rc -eq 0); mode = $Mode; result = $rc } | ConvertTo-Json -Compress
  }
  "place" {
    # Include child processes: a shell (cmd.exe) spawns the real GUI app, and
    # it may already have exited by the time we look for windows.
    $queue = @($ProcIds -split ',' | Where-Object { $_ } | ForEach-Object { [int]$_ })
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId)
    for ($i = 0; $i -lt $queue.Count; $i++) {
      foreach ($p in $all) {
        if ($p.ParentProcessId -eq $queue[$i] -and $queue -notcontains $p.ProcessId) { $queue += $p.ProcessId }
      }
    }
    $n = [AitiDisplay]::PlaceWindow(($queue -join ','), $X, $Y, $W, $H, [bool]$Maximize)
    [pscustomobject]@{ moved = $n; pids = ($queue -join ',') } | ConvertTo-Json -Compress
  }
  default { Write-Error "unknown action: $Action" }
}`;

function ensureHelper(cacheDir: string): string {
  const file = path.join(cacheDir, `win-display-helper-v${HELPER_VERSION}.ps1`);
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
      fs.mkdirSync(cacheDir, { recursive: true });
      // UTF-8 BOM: Windows PowerShell 5.1 decodes BOM-less files as ANSI and
      // would mangle the C# here-string.
      fs.writeFileSync(file, "\uFEFF" + HELPER_PS);
    }
  } catch { /* the run below reports the error */ }
  return file;
}

function parseJson<T>(out: string): T | null {
  const text = String(out || "").trim();
  if (!text) return null;
  try { return JSON.parse(text.split(/\r?\n/).filter(Boolean).pop() || text) as T; } catch { return null; }
}

// ─────────────────────────── adapter classification ───────────────────────────

function classifyAdapter(a: { instanceId: string; name: string; hardwareIds?: string[] }): { virtual: boolean; vendor: WinAdapterVendor } {
  const id = String(a.instanceId || "").toUpperCase();
  const name = String(a.name || "");
  const hw = (a.hardwareIds || []).join(" ").toUpperCase();
  // IddCx software adapters are root-enumerated; a monitor adapter on a
  // PCI/USB bus is real hardware.
  const virtual = id.startsWith("ROOT\\") || /IDD|INDIRECT|VIRTUAL|间接/i.test(name) || /VIRTUAL/i.test(hw);
  if (!virtual) return { virtual: false, vendor: "physical" };
  if (/ORAY/i.test(id + " " + name + " " + hw)) return { virtual: true, vendor: "oray" };
  if (/VIRTUAL ?DISPLAY ?DRIVER|MTTVIDD|VDD/i.test(id + " " + name + " " + hw)) return { virtual: true, vendor: "vdd" };
  return { virtual: true, vendor: "other-idd" };
}

// ─────────────────────────── list monitors / adapters ───────────────────────────

interface HelperListResult {
  monitors?: { id: string; x: number; y: number; w: number; h: number; primary: boolean }[];
  paths?: { id: string; refresh: number; monitorPath: string }[];
  adapters?: { instanceId: string; name: string; status: string; hardwareIds?: string[] }[];
  monitorDevices?: { instance: string; name: string; parent: string | null }[];
}

async function winDisplayList(cacheDir: string, refresh = false): Promise<{ monitors: WinMonitor[]; adapters: WinAdapter[] }> {
  if (!refresh && listCache && Date.now() - listCache.at < MONITOR_CACHE_MS) return listCache;
  const script = ensureHelper(cacheDir);
  const out = await winPwshFile(script, ["-Action", "list"], 25000);
  const data = parseJson<HelperListResult>(out);
  if (!data) return listCache ?? { monitors: [], adapters: [] };
  const adapters: WinAdapter[] = (data.adapters || []).map((a) => {
    const c = classifyAdapter(a);
    return { instanceId: a.instanceId, name: a.name, status: String(a.status || ""), hardwareIds: a.hardwareIds || [], ...c };
  });
  const byAdapter = new Map(adapters.map((a) => [a.instanceId.toUpperCase(), a]));
  const devices = new Map((data.monitorDevices || []).map((m) => [m.instance.toUpperCase(), m]));
  // One GDI screen can have several targets (duplicate/clone mode): a virtual
  // monitor mirrored onto a physical panel must not be reported as virtual.
  const pathMap = new Map<string, { refresh: number; monitorPath: string }[]>();
  for (const p of data.paths || []) {
    const list = pathMap.get(p.id) || [];
    list.push({ refresh: p.refresh, monitorPath: p.monitorPath });
    pathMap.set(p.id, list);
  }
  const monitors: WinMonitor[] = (data.monitors || []).map((m) => {
    const index = Number(/DISPLAY(\d+)$/i.exec(m.id)?.[1] || 0);
    const paths = pathMap.get(m.id) || [];
    const devs = paths
      .map((p) => (p.monitorPath ? devices.get((monitorInstanceFromPath(p.monitorPath) || "").toUpperCase()) : undefined))
      .filter((d): d is NonNullable<typeof d> => !!d);
    const adapters = devs.map((d) => (d.parent ? byAdapter.get(String(d.parent).toUpperCase()) : undefined));
    // All targets virtual → virtual; any physical target → treat as physical
    // (the desktop is also on real hardware, so there is nothing to isolate).
    const allVirtual = adapters.length > 0 && adapters.every((a) => a?.virtual);
    const adapter = allVirtual ? adapters.find((a) => a?.virtual) : adapters.find((a) => a && !a.virtual);
    return {
      index,
      id: m.id,
      name: devs.map((d) => d.name).filter(Boolean).join(" + ") || `Display ${index}`,
      instance: devs[0]?.instance ?? null,
      parent: devs[0]?.parent ?? null,
      virtual: allVirtual,
      vendor: adapter?.vendor ?? "physical",
      primary: !!m.primary,
      rect: { x: m.x, y: m.y, w: m.w, h: m.h },
      resolution: `${m.w}x${m.h}`,
      refresh: paths[0]?.refresh ?? 0,
    };
  }).sort((a, b) => a.index - b.index);
  listCache = { at: Date.now(), monitors, adapters };
  return listCache;
}

/** `\\?\DISPLAY#BOE0893#4&28921e4f&0&UID8388688#{guid}` → `DISPLAY\BOE0893\4&28921e4f&0&UID8388688`. */
export function monitorInstanceFromPath(monitorPath: string): string | null {
  const m = /DISPLAY#([^#]+)#([^#]+)#/i.exec(monitorPath || "");
  return m ? `DISPLAY\\${m[1]}\\${m[2]}` : null;
}

export async function winMonitors(cacheDir: string, refresh = false): Promise<WinMonitor[]> {
  return (await winDisplayList(cacheDir, refresh)).monitors;
}

export async function winAdapters(cacheDir: string, refresh = false): Promise<WinAdapter[]> {
  return (await winDisplayList(cacheDir, refresh)).adapters;
}

/** Monitors whose adapter is virtual (IddCx), sorted by index. */
export async function winVirtualMonitors(cacheDir: string, refresh = false): Promise<WinMonitor[]> {
  return (await winMonitors(cacheDir, refresh)).filter((m) => m.virtual);
}

/** The managed Virtual Display Driver adapter, if installed. */
export async function winVddAdapter(cacheDir: string, refresh = false): Promise<WinAdapter | null> {
  return (await winAdapters(cacheDir, refresh)).find((a) => a.vendor === "vdd") ?? null;
}

/** Monitor by 1-based GDI index (the "display number" on Windows). */
export async function winMonitorByIndex(cacheDir: string, index: number, refresh = false): Promise<WinMonitor | null> {
  // GDI device numbers can have gaps, but nothing sane goes past a few dozen;
  // reject absurd values before paying for a PowerShell enumeration.
  if (!Number.isFinite(index) || index <= 0 || index > 64) return null;
  return (await winMonitors(cacheDir, refresh)).find((m) => m.index === index) ?? null;
}

export function winMonitorSummary(m: WinMonitor): string {
  return `${m.id} ${m.resolution}${m.primary ? " primary" : ""}${m.virtual ? " virtual" : ""}`;
}

// ─────────────────────────── window placement ───────────────────────────

/** Move every top-level window of `pid` onto `rect`. Returns the window count. */
export async function winPlaceWindow(cacheDir: string, pids: number[], rect: WinRect, opts: { maximize?: boolean } = {}): Promise<{ ok: boolean; moved: number; pids?: string; error?: string }> {
  const list = pids.filter((p) => Number.isFinite(p) && p > 0);
  if (!list.length) return { ok: false, moved: 0, error: "invalid pid" };
  const script = ensureHelper(cacheDir);
  const out = await winPwshFile(script, ["-Action", "place", "-ProcIds", list.join(","), "-X", String(rect.x), "-Y", String(rect.y), "-W", String(rect.w), "-H", String(rect.h), ...(opts.maximize ? ["-Maximize"] : [])], 25000);
  const data = parseJson<{ moved?: number; pids?: string }>(out);
  if (!data) return { ok: false, moved: 0, error: out.trim().slice(-200) || "no output" };
  return { ok: true, moved: Number(data.moved || 0), pids: data.pids };
}

// ─────────────────────────── Virtual Display Driver (managed) ───────────────────────────

/** Official signed IddCx driver. Release assets are pinned by version; the
 *  driver-only zip is small (~0.2 MB) and contains the INF + sys. */
export const VDD_RELEASE = "26.12.3";
const VDD_ZIP_URL = `https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/download/${VDD_RELEASE}/VirtualDisplayDriver-x64.Driver.Only.zip`;
const VDD_ZIP_URL_ARM64 = `https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/download/${VDD_RELEASE}/VirtualDisplayDriver-ARM64.Driver.Only.zip`;

/** Settings file read by the driver (README: `C:\VirtualDisplayDriver\vdd_settings.xml`). */
export function vddSettingsPath(): string {
  return process.env.UI_ENV_VDD_SETTINGS || "C:\\VirtualDisplayDriver\\vdd_settings.xml";
}

/** VDD adapter instance id (may differ between driver versions). */
export async function winVddInstance(cacheDir: string): Promise<string | null> {
  const a = await winVddAdapter(cacheDir, true);
  return a?.instanceId ?? null;
}

export interface VddInfo {
  installed: boolean;
  instance: string | null;
  name: string | null;
  monitors: number;
  settingsPath: string;
  settingsExists: boolean;
}

export async function winVddInfo(cacheDir: string): Promise<VddInfo> {
  const [adapters, monitors] = await Promise.all([winAdapters(cacheDir, true), winMonitors(cacheDir, true)]);
  const vdd = adapters.find((a) => a.vendor === "vdd") ?? null;
  const settings = vddSettingsPath();
  let exists = false;
  try { exists = fs.existsSync(settings); } catch { exists = false; }
  return {
    installed: !!vdd,
    instance: vdd?.instanceId ?? null,
    name: vdd?.name ?? null,
    monitors: monitors.filter((m) => m.vendor === "vdd").length,
    settingsPath: settings,
    settingsExists: exists,
  };
}

/** Minimal settings XML matching the driver's parser (see vdd_settings.xml in the repo). */
function vddSettingsXml(count: number, resolution: string, refresh: number): string {
  const m = /^(\d+)x(\d+)$/.exec(resolution || "") || [];
  const w = Number(m[1]) || 1920;
  const h = Number(m[2]) || 1080;
  return `<?xml version='1.0' encoding='utf-8'?>
<vdd_settings>
  <monitors><count>${count}</count></monitors>
  <gpu><friendlyname>default</friendlyname></gpu>
  <global><g_refresh_rate>${refresh}</g_refresh_rate></global>
  <resolutions>
    <resolution><width>${w}</width><height>${h}</height><refresh_rate>${refresh}</refresh_rate></resolution>
  </resolutions>
  <logging><SendLogsThroughPipe>true</SendLogsThroughPipe><logging>false</logging><debuglogging>false</debuglogging></logging>
  <colour><SDR10bit>false</SDR10bit><HDRPlus>false</HDRPlus><ColourFormat>RGB</ColourFormat></colour>
  <cursor><HardwareCursor>true</HardwareCursor><CursorMaxX>128</CursorMaxX><CursorMaxY>128</CursorMaxY><AlphaCursorSupport>true</AlphaCursorSupport><XorCursorSupportLevel>2</XorCursorSupportLevel></cursor>
  <edid><CustomEdid>false</CustomEdid><CustomDisplayId>false</CustomDisplayId><PreventSpoof>false</PreventSpoof><EdidCeaOverride>false</EdidCeaOverride></edid>
  <iddcx><D3D12SwapChain>true</D3D12SwapChain><VirtualI2c>false</VirtualI2c><StaticDesktopReencodeFrameCount>0</StaticDesktopReencodeFrameCount></iddcx>
  <auto_resolutions><enabled>false</enabled><source_priority>manual</source_priority></auto_resolutions>
</vdd_settings>
`;
}

/** Update only the monitor count (and ensure the resolution exists) in an
 *  existing settings file, preserving every other setting. */
export function patchVddSettings(xml: string, count: number, resolution?: string, refresh?: number): string {
  let out = String(xml || "");
  if (!/<monitors>[\s\S]*?<\/monitors>/i.test(out)) {
    out = out.replace(/<vdd_settings[^>]*>/i, (m) => `${m}\n  <monitors><count>${count}</count></monitors>`);
  } else {
    out = out.replace(/(<monitors>[\s\S]*?<count>)\s*\d+\s*(<\/count>)/i, `$1${count}$2`);
  }
  const m = /^(\d+)x(\d+)$/.exec(resolution || "");
  if (m && !out.includes(`<width>${m[1]}</width>`)) {
    const entry = `    <resolution><width>${m[1]}</width><height>${m[2]}</height><refresh_rate>${refresh || 60}</refresh_rate></resolution>\n`;
    out = /<\/resolutions>/i.test(out)
      ? out.replace(/<\/resolutions>/i, `${entry}  </resolutions>`)
      : out.replace(/<\/vdd_settings>/i, `  <resolutions>\n${entry}  </resolutions>\n</vdd_settings>`);
  }
  return out;
}

/** Write the settings file (requires permission to `C:\VirtualDisplayDriver`). */
export function writeVddSettings(opts: { count: number; resolution?: string; refresh?: number; settingsPath?: string }): { ok: boolean; path: string; error?: string } {
  const file = opts.settingsPath || vddSettingsPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let xml = "";
    try { xml = fs.readFileSync(file, "utf8"); } catch { xml = ""; }
    const next = xml
      ? patchVddSettings(xml, opts.count, opts.resolution, opts.refresh)
      : vddSettingsXml(opts.count, opts.resolution || "1920x1080", opts.refresh || 60);
    fs.writeFileSync(file, next, "utf8");
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, path: file, error: String((e as Error).message) };
  }
}

function isAdmin(): Promise<boolean> {
  return new Promise((resolve) => {
    const ps = "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
    winExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], 8000).then((r) => resolve(r.out.trim().toLowerCase() === "true"));
  });
}

/**
 * Run a PowerShell body elevated (UAC). The elevated process writes its output
 * to a result file that we read back; Start-Process -Verb RunAs cannot redirect
 * reliably. Returns the elevated output.
 */
export async function winRunElevated(script: string, cacheDir: string, timeoutMs = 300000): Promise<{ ok: boolean; out: string; error?: string }> {
  if (await isAdmin()) {
    const file = path.join(cacheDir, "elevated.ps1");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, "\uFEFF" + script);
    const out = await winPwshFile(file, [], timeoutMs);
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    return { ok: true, out };
  }
  const dir = path.join(cacheDir, "elevated");
  fs.mkdirSync(dir, { recursive: true });
  const scriptFile = path.join(dir, "run.ps1");
  const resultFile = path.join(dir, "result.txt");
  try { fs.rmSync(resultFile, { force: true }); } catch { /* ignore */ }
  const wrapped = `$ErrorActionPreference = "Stop"
$output = try {
${script}
} catch { "ERROR: " + $_.Exception.Message }
$output | Out-File -FilePath '${resultFile.replace(/'/g, "''")}' -Encoding utf8
`;
  fs.writeFileSync(scriptFile, "\uFEFF" + wrapped);
  const ps = `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptFile.replace(/'/g, "''")}'); Write-Output ('EXIT:' + $p.ExitCode)`;
  const r = await winExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], timeoutMs);
  let out = "";
  let hasResult = false;
  try { out = fs.readFileSync(resultFile, "utf8").trim(); hasResult = true; } catch { /* no output */ }
  const denied = /canceled by the user|操作已被用户取消|拒绝访问|Access is denied/i.test(r.out);
  if (denied) return { ok: false, out: "", error: "elevation-cancelled" };
  // No result file means the elevated process never ran (typically an
  // unanswered UAC prompt, e.g. the user is not looking at that desktop).
  // Never report that as success just because the launcher exited 0.
  if (!hasResult) return { ok: false, out: "", error: "elevation produced no result (UAC prompt not answered?)" };
  if (out.startsWith("ERROR:")) return { ok: false, out, error: out.slice(6).trim() };
  return { ok: true, out };
}

export interface VddInstallResult {
  ok: boolean;
  needsAdmin?: boolean;
  log?: string;
  error?: string;
  rebootRequired?: boolean;
}

/**
 * Download + install the official signed VDD driver. Requires elevation: the
 * caller can request it (UAC prompt) or just report `needsAdmin`.
 */
export async function winInstallVdd(opts: { cacheDir: string; elevate?: boolean; resolution?: string; count?: number }): Promise<VddInstallResult> {
  const { cacheDir } = opts;
  const arm64 = /ARM64/i.test(process.env.PROCESSOR_ARCHITECTURE || "") || /ARM64/i.test(process.env.PROCESSOR_IDENTIFIER || "");
  const zip = path.join(cacheDir, `vdd-${VDD_RELEASE}-${arm64 ? "arm64" : "x64"}.zip`);
  const dl = await downloadArtifact({
    name: "virtual-display-driver",
    urls: [process.env.UI_ENV_VDD_URL || (arm64 ? VDD_ZIP_URL_ARM64 : VDD_ZIP_URL), ...(process.env.UI_ENV_VDD_MIRRORS || "").split(",").map((s) => s.trim()).filter(Boolean)],
    output: zip,
    minBytes: 40 * 1024,
  });
  if (!dl.ok) return { ok: false, error: `download failed: ${dl.error || "?"}` };
  const extract = path.join(cacheDir, `vdd-${VDD_RELEASE}`);
  // Extraction and signature verification need no admin: do them first so a bad
  // package is rejected before any UAC prompt.
  const prep = await winPwsh(`$ErrorActionPreference = "Stop"
Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${extract.replace(/'/g, "''")}' -Force
$inf = Get-ChildItem -Path '${extract.replace(/'/g, "''")}' -Filter *.inf -Recurse | Select-Object -First 1
if (-not $inf) { throw "no INF in package" }
# Driver packages are signed through the catalog (.cat), not the INF itself:
# checking the INF alone always reports UnknownError.
$cat = Get-ChildItem -Path $inf.DirectoryName -Filter *.cat -Recurse | Select-Object -First 1
$sig = Get-AuthenticodeSignature -FilePath ($(if ($cat) { $cat.FullName } else { $inf.FullName }))
Write-Output ("INF=" + $inf.FullName)
Write-Output ("SIG=" + $sig.Status + " " + $sig.SignerCertificate.Subject)`, 60000);
  const infPath = /INF=(.+)/.exec(prep)?.[1]?.trim();
  const sigLine = /SIG=(.+)/.exec(prep)?.[1]?.trim() || "unknown";
  if (!infPath) return { ok: false, error: "driver package has no INF: " + prep.trim().slice(-200) };
  if (!/^Valid/i.test(sigLine)) return { ok: false, error: `driver signature is not valid (${sigLine})` };
  if (!opts.elevate) {
    return { ok: false, needsAdmin: true, log: `driver verified (${sigLine}); installation needs administrator rights — approve the UAC prompt` };
  }
  // Materialize the helper DLL first: the elevated script loads it and would
  // otherwise fail on a cold cache (nothing else may have run a list yet).
  await winMonitors(cacheDir, true);
  const dll = path.join(cacheDir, "AitiDisplay-v6.dll");
  const script = `$ErrorActionPreference = "Stop"
pnputil /add-driver '${infPath.replace(/'/g, "''")}' /install
Write-Output ("PNPUTIL:" + $LASTEXITCODE)
Add-Type -Path '${dll.replace(/'/g, "''")}' -ErrorAction Stop
$hw = (Select-String -Path '${infPath.replace(/'/g, "''")}' -Pattern 'Root\\\\[A-Za-z0-9_]+' | Select-Object -First 1).Matches[0].Value
$existing = Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.HardwareID -contains $hw }
if ($existing) {
  Write-Output ("DEVICE:already " + $existing.InstanceId)
} else {
  Write-Output ("DEVICE:" + [AitiDisplay]::InstallRootDevice($hw, '${infPath.replace(/'/g, "''")}', '{4d36e968-e325-11ce-bfc1-08002be10318}', 'Virtual Display Driver'))
}`;
  const r = await winRunElevated(script, cacheDir);
  // The elevated process can exit 0 while its script reported an error; the
  // ERROR line is authoritative.
  const errLine = r.out.split(/\r?\n/).find((l) => l.startsWith("ERROR:"));
  if (errLine) return { ok: false, error: errLine.slice(6).trim(), log: r.out.slice(-800) };
  const m = /PNPUTIL:(\d+)/.exec(r.out);
  const code = m ? Number(m[1]) : NaN;
  const dev = /DEVICE:(.+)/.exec(r.out)?.[1]?.trim() || "";
  const rebootRequired = code === 3010 || /reboot=True/i.test(dev);
  invalidateWinDisplayCache();
  if (!r.ok && !m) return { ok: false, error: r.error || r.out.slice(-400) };
  if (Number.isFinite(code) && code !== 0 && !rebootRequired) {
    return { ok: false, error: `pnputil exited ${code}`, log: r.out.slice(-800) };
  }
  if (dev && !dev.startsWith("OK") && !dev.startsWith("already")) {
    return { ok: false, error: `device install failed: ${dev}`, log: r.out.slice(-800) };
  }
  // Apply monitor count/resolution to the settings file when requested.
  if (opts.count) {
    const w = writeVddSettings({ count: opts.count, resolution: opts.resolution });
    if (!w.ok) return { ok: true, log: r.out.slice(-400), error: `settings not written (${w.error})` };
  }
  return { ok: true, log: r.out.slice(-600), rebootRequired };
}

/** Restart the VDD device so settings changes take effect (elevated). */
export async function winRestartVdd(cacheDir: string, elevate = true): Promise<{ ok: boolean; needsAdmin?: boolean; error?: string; log?: string }> {
  const inst = await winVddInstance(cacheDir);
  if (!inst) return { ok: false, error: "virtual display driver is not installed" };
  const script = `pnputil /restart-device '${inst}'; Write-Output ("EXITCODE:" + $LASTEXITCODE)`;
  if (!elevate) return { ok: false, needsAdmin: true, log: `would run: ${script}` };
  const before = await winMonitors(cacheDir, true).catch(() => []);
  const r = await winRunElevated(script, cacheDir, 120000);
  invalidateWinDisplayCache();
  const m = /EXITCODE:(\d+)/.exec(r.out);
  if (m && Number(m[1]) === 0) {
    // A driver restart makes Windows fall back to a clone topology; restore
    // the extended desktop when several monitors were in use.
    if (before.length > 1) await winSetTopology(cacheDir, "extend").catch(() => undefined);
    return { ok: true, log: r.out.slice(-300) };
  }
  return { ok: false, error: r.error || r.out.slice(-300) || "pnputil restart failed" };
}

/** Remove the managed VDD driver package (elevated). */
export async function winUninstallVdd(cacheDir: string, elevate = true): Promise<{ ok: boolean; needsAdmin?: boolean; error?: string; log?: string }> {
  const adapter = await winVddAdapter(cacheDir, true);
  if (!adapter) return { ok: false, error: "virtual display driver is not installed" };
  const script = `$d = Get-PnpDevice -InstanceId '${adapter.instanceId}' -ErrorAction SilentlyContinue
if ($d) { pnputil /remove-device '${adapter.instanceId}' | Out-Null }
$oem = (Get-WindowsDriver -Online -All | Where-Object { $_.OriginalFileName -match 'vdd|virtualdisplay' } | Select-Object -First 1)
if ($oem) { pnputil /delete-driver $oem.Driver -uninstall /force | Out-Null }
Write-Output "DONE"`;
  if (!elevate) return { ok: false, needsAdmin: true, log: `would run: ${script}` };
  const r = await winRunElevated(script, cacheDir, 180000);
  invalidateWinDisplayCache();
  if (r.out.includes("DONE") || r.ok) return { ok: true, log: r.out.slice(-400) };
  return { ok: false, error: r.error || r.out.slice(-300) };
}

/** True when this process runs in the interactive session (GUI can land on a
 *  desktop). Reuses the SessionId comparison used by winProbeDesktop. */
export async function winInteractiveSession(): Promise<{ interactive: boolean; mySession: number; shellSession: number | null }> {
  const ps = `$my=[System.Diagnostics.Process]::GetCurrentProcess().SessionId
$e=(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1)
if ($e) { "$my $($e.SessionId)" } else { "$my none" }`;
  const r = await winExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], 10000);
  const [mine, shell] = r.out.trim().split(/\s+/);
  const mySession = Number(mine) || 0;
  const shellSession = shell && shell !== "none" ? Number(shell) : null;
  return { interactive: shellSession !== null && shellSession === mySession, mySession, shellSession };
}

/**
 * Make sure a virtual monitor with the given GDI index exists. Requires the
 * managed VDD (or another virtual adapter that already provides it) and, to
 * change the monitor count, administrator rights (the caller decides whether a
 * UAC prompt is acceptable: explicit user actions may elevate, automatic
 * arbitration must not).
 */
export async function winEnsureVirtualMonitor(
  cacheDir: string,
  index: number,
  opts: { resolution?: string; elevate?: boolean } = {},
): Promise<{ ok: boolean; needsAdmin?: boolean; error?: string; created?: boolean }> {
  const before = await winMonitors(cacheDir, true);
  if (before.some((m) => m.index === index && m.virtual)) return { ok: true, created: false };
  const vdd = await winVddAdapter(cacheDir, true);
  if (!vdd) return { ok: false, error: "virtual display driver is not installed" };
  const virtualCount = Math.max(1, before.filter((m) => m.vendor === "vdd").length);
  const count = Math.max(virtualCount, index);
  const resolution = opts.resolution || before.find((m) => m.vendor === "vdd")?.resolution || "1920x1080";
  const w = writeVddSettings({ count, resolution });
  if (!w.ok) return { ok: false, error: `cannot write ${w.path}: ${w.error}` };
  const r = await winRestartVdd(cacheDir, opts.elevate === true);
  if (!r.ok) return { ok: false, needsAdmin: r.needsAdmin, error: r.error };
  // Bounded wait for the monitor to appear (driver restart is asynchronous);
  // not a polling loop, just a few re-enumerations.
  for (let i = 0; i < 10; i++) {
    const after = await winMonitors(cacheDir, true);
    if (after.some((m) => m.index === index && m.virtual)) return { ok: true, created: true };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { ok: false, error: "virtual monitor did not appear after the driver restart" };
}

/** Disable a virtual monitor by lowering the VDD monitor count. Physical
 *  monitors are never touched. */
export async function winDisableMonitor(
  cacheDir: string,
  index: number,
  opts: { elevate?: boolean } = {},
): Promise<{ ok: boolean; needsAdmin?: boolean; error?: string }> {
  const monitors = await winMonitors(cacheDir, true);
  const monitor = monitors.find((m) => m.index === index);
  if (!monitor) return { ok: false, error: `monitor ${index} not found` };
  if (!monitor.virtual) return { ok: false, error: "refusing to disable a physical monitor" };
  if (monitor.vendor !== "vdd") return { ok: false, error: `monitor ${index} belongs to ${monitor.vendor}; only the managed VDD is configurable` };
  const virtualCount = monitors.filter((m) => m.vendor === "vdd").length;
  if (virtualCount <= 1) return { ok: false, error: "at least one virtual monitor must stay" };
  const w = writeVddSettings({ count: virtualCount - 1 });
  if (!w.ok) return { ok: false, error: `cannot write ${w.path}: ${w.error}` };
  const r = await winRestartVdd(cacheDir, opts.elevate === true);
  if (!r.ok) return { ok: false, needsAdmin: r.needsAdmin, error: r.error };
  return { ok: true };
}

/** The environment keys that tell a spawned process which monitor to use.
 *  There is no per-process display selection on Windows: these are consumed by
 *  the window-placement path (ui_env_run / ui_env_place) and by capture. */
export function winMonitorEnv(m: WinMonitor): Record<string, string> {
  return {
    UI_ENV_MONITOR: String(m.index),
    UI_ENV_MONITOR_ID: m.id,
    UI_ENV_MONITOR_RECT: `${m.rect.x},${m.rect.y},${m.rect.w},${m.rect.h}`,
    UI_ENV_MONITOR_RESOLUTION: m.resolution,
    UI_ENV_DISPLAY_NUM: String(m.index),
    UI_ENV_VIRTUAL_DISPLAY: m.virtual ? "1" : "0",
  };
}

// ─────────────────────────── TightVNC per-screen sharing ───────────────────────────

/**
 * TightVNC's control channel can scope the single console VNC server to one
 * monitor, a rectangle, a window or a process:
 *   tvnserver.exe { -controlservice | -controlapp } -sharedisplay N | -sharefull
 *     | -shareprimary | -sharerect WxH+X+Y | -sharewindow CAPTION | -shareapp PID
 * The display number is the 1-based ordinal in the monitor list (verified on a
 * two-screen setup: `-sharedisplay 2` served the second monitor).
 */
const TIGHTVNC_SERVICE_NAME = "tvnserver";

async function tightVncControl(extra: string[]): Promise<{ ok: boolean; args?: string[]; error?: string }> {
  const exe = findTightVnc();
  if (!exe) return { ok: false, error: "TightVNC server is not installed" };
  const service = (await winServiceState(TIGHTVNC_SERVICE_NAME)) === "running";
  const args = [service ? "-controlservice" : "-controlapp", ...extra];
  const r = await winExec(exe, args, 20000);
  if (r.code !== 0) return { ok: false, args, error: r.out.trim() || `tvnserver exited ${r.code}` };
  return { ok: true, args };
}

/** Scope VNC to one monitor: explicit rectangle when its origin is non-negative,
 *  otherwise the display ordinal (TightVNC rejects negative rectangle origins). */
export async function winShareMonitor(cacheDir: string, monitorIndex: number): Promise<{ ok: boolean; how?: string; ordinal?: number; monitor?: WinMonitor; error?: string }> {
  const monitors = await winMonitors(cacheDir, true);
  const pos = monitors.findIndex((m) => m.index === monitorIndex);
  if (pos < 0) return { ok: false, error: `monitor ${monitorIndex} not found` };
  const mon = monitors[pos];
  const ordinal = pos + 1;
  const rectOk = mon.rect.x >= 0 && mon.rect.y >= 0;
  const how = rectOk ? `${mon.rect.w}x${mon.rect.h}+${mon.rect.x}+${mon.rect.y}` : `display ${ordinal}`;
  const r = await tightVncControl(rectOk ? ["-sharerect", how] : ["-sharedisplay", String(ordinal)]);
  return { ...r, how, ordinal, monitor: mon };
}

export function winShareAll(): Promise<{ ok: boolean; args?: string[]; error?: string }> {
  return tightVncControl(["-sharefull"]);
}

export function winSharePrimary(): Promise<{ ok: boolean; args?: string[]; error?: string }> {
  return tightVncControl(["-shareprimary"]);
}

/** Apply a standard desktop topology (extend/clone/internal/external).
 *  Windows resets to clone when the display driver restarts, so the driver
 *  management paths re-apply "extend" when several monitors were in use. */
export async function winSetTopology(cacheDir: string, mode: "extend" | "clone" | "internal" | "external"): Promise<{ ok: boolean; result?: number; error?: string }> {
  const script = ensureHelper(cacheDir);
  const out = await winPwshFile(script, ["-Action", "topology", "-Mode", mode], 20000);
  const data = parseJson<{ ok?: boolean; result?: number }>(out);
  if (!data) return { ok: false, error: out.trim().slice(-200) || "no output" };
  invalidateWinDisplayCache();
  return { ok: data.ok === true, result: data.result };
}

// ─────────────────────────── TightVNC ExtraPorts (per-monitor ports) ───────────────────────────

/** First RFB port used for per-monitor endpoints (5900 stays the console). */
export const VNC_EXTRA_PORT_BASE = Number(process.env.UI_ENV_VNC_EXTRA_BASE || 5901);

export interface VncPortMapping { port: number; index: number; id: string; rect: WinRect }

function vncPortFile(cacheDir: string): string { return path.join(cacheDir, "win-vnc-ports.json"); }

/** Last written mapping (the registry itself is admin-only to read). */
export function loadVncPortMap(cacheDir: string): VncPortMapping[] {
  try {
    const raw = JSON.parse(fs.readFileSync(vncPortFile(cacheDir), "utf8")) as { entries?: VncPortMapping[] };
    return Array.isArray(raw.entries) ? raw.entries.filter((e) => e && Number.isFinite(e.port) && e.rect) : [];
  } catch { return []; }
}

export function saveVncPortMap(cacheDir: string, entries: VncPortMapping[]): void {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const file = vncPortFile(cacheDir);
    fs.writeFileSync(file + ".tmp", JSON.stringify({ version: 1, entries }, null, 2));
    fs.renameSync(file + ".tmp", file);
  } catch { /* best effort: regenerable state */ }
}

/** One RFB port per monitor, mapped to its rectangle. */
export async function winBuildVncPortMap(cacheDir: string): Promise<VncPortMapping[]> {
  const monitors = await winMonitors(cacheDir, true);
  return monitors.map((m, i) => ({ port: VNC_EXTRA_PORT_BASE + i, index: m.index, id: m.id, rect: m.rect }));
}

/** TightVNC's ExtraPorts string: `port:WxH+X+Y,...` (PortMapping::toString). */
export function vncExtraPortsString(entries: VncPortMapping[]): string {
  return entries.map((e) => `${e.port}:${e.rect.w}x${e.rect.h}+${e.rect.x}+${e.rect.y}`).join(",");
}

/** Persist the mapping, then (elevated) write HKLM TightVNC ExtraPorts and ask the
 *  service to reload its extra RFB servers. */
export async function winApplyVncPorts(
  cacheDir: string,
  opts: { elevate?: boolean } = {},
): Promise<{ ok: boolean; raw: string; entries: VncPortMapping[]; needsAdmin?: boolean; error?: string; log?: string }> {
  const entries = await winBuildVncPortMap(cacheDir);
  saveVncPortMap(cacheDir, entries);
  const raw = vncExtraPortsString(entries);
  const exe = findTightVnc();
  if (!exe) return { ok: false, entries, raw, error: "TightVNC server is not installed" };
  if (!opts.elevate) return { ok: false, entries, raw, needsAdmin: true, log: `would set ExtraPorts=${raw}` };
  const script = `$ErrorActionPreference = "Stop"
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\TightVNC\\Server' -Name 'ExtraPorts' -Value '${raw.replace(/'/g, "''")}' -Type String
& '${exe.replace(/'/g, "''")}' -controlservice -reload
Write-Output ("EXTRAPORTS=" + (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\TightVNC\\Server').ExtraPorts)
Write-Output "DONE"`;
  const r = await winRunElevated(script, cacheDir, 150000);
  if (!r.ok) return { ok: false, entries, raw, error: r.error, log: r.out };
  const applied = /EXTRAPORTS=(.*)/.exec(r.out)?.[1]?.trim();
  return { ok: r.out.includes("DONE"), entries, raw: applied || raw, log: r.out.slice(-400) };
}
