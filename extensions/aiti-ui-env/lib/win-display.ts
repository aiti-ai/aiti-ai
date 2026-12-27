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
import { createHash, createCipheriv } from "node:crypto";
import { spawn } from "node:child_process";
import { findTightVnc, winExec, winPortListening, winPwsh, winPwshFile, winServiceState, winVncPassword } from "./win.js";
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

const HELPER_VERSION = "12";

/** Static PowerShell helper (C# via Add-Type). Written once to the cache dir;
 *  each action re-runs it (compile cost is per process, the file avoids
 *  re-quoting a large here-string on every call). */
const HELPER_PS = String.raw`param([string]$Action = "list", [string]$Mode = "", [string]$ProcIds = "", [string]$Spec = "", [int]$X = 0, [int]$Y = 0, [int]$W = 0, [int]$H = 0, [switch]$Maximize)
$ErrorActionPreference = "Stop"
# Compile the C# helper once into a DLL next to this script and load it from
# there afterwards: Add-Type compilation is the dominant cost of a cold call.
$dll = Join-Path $PSScriptRoot "AitiDisplay-v7.dll"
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
  [DllImport("user32.dll")] static extern int SetDisplayConfig(uint numPath, [In] PATH_INFO[] paths, uint numModes, [In] MODE_INFO[] modes, uint flags);

  [StructLayout(LayoutKind.Sequential)] public struct POINTL { public int x; public int y; }
  [StructLayout(LayoutKind.Sequential)] public struct SOURCE_MODE {
    public uint infoType; public uint id; public LUID adapterId;
    public uint width; public uint height; public uint pixelFormat; public POINTL position; }

  /** Move active display sources to the given positions (spec = "gdi,x,y;...").
   *  QueryDisplayConfig gives the live paths and their source modes; only the
   *  source mode positions change, resolution and target modes are preserved.
   *  Returns "rc=<win32> changed=<n>". */
  public static string ApplyLayout(string spec) {
    uint nPath, nMode;
    int rc = GetDisplayConfigBufferSizes(2, out nPath, out nMode);
    if (rc != 0) return "rc=" + rc + " changed=0";
    var paths = new PATH_INFO[nPath]; var modes = new MODE_INFO[nMode];
    rc = QueryDisplayConfig(2, ref nPath, paths, ref nMode, modes, IntPtr.Zero);
    if (rc != 0) return "rc=" + rc + " changed=0";
    var wanted = new Dictionary<string, POINTL>();
    foreach (var row in spec.Split(';')) {
      var p = row.Split(',');
      if (p.Length != 3) continue;
      int x, y;
      if (!int.TryParse(p[1], out x) || !int.TryParse(p[2], out y)) continue;
      wanted[p[0]] = new POINTL { x = x, y = y };
    }
    int modeSize = Marshal.SizeOf(typeof(MODE_INFO));
    IntPtr buf = Marshal.AllocHGlobal(modeSize * (int)nMode);
    try {
      for (int i = 0; i < nMode; i++) Marshal.StructureToPtr(modes[i], buf + i * modeSize, false);
      int changed = 0;
      for (int i = 0; i < nPath; i++) {
        var sn = new SOURCE_NAME(); sn.type = 1; sn.size = (uint)Marshal.SizeOf(typeof(SOURCE_NAME));
        sn.adapterId = paths[i].sourceInfo.adapterId; sn.id = paths[i].sourceInfo.id;
        DisplayConfigGetDeviceInfo(ref sn);
        POINTL pos;
        if (!wanted.TryGetValue(sn.gdiName, out pos)) continue;
        uint idx = paths[i].sourceInfo.modeInfoIdx;
        if (idx == 0xFFFFFFFF) continue;
        IntPtr at = buf + (int)idx * modeSize;
        var sm = (SOURCE_MODE)Marshal.PtrToStructure(at, typeof(SOURCE_MODE));
        if (sm.infoType != 1) continue;
        sm.position = pos;
        Marshal.StructureToPtr(sm, at, false);
        changed++;
      }
      for (int i = 0; i < nMode; i++) modes[i] = (MODE_INFO)Marshal.PtrToStructure(buf + i * modeSize, typeof(MODE_INFO));
      // SDC_USE_SUPPLIED_DISPLAY_CONFIG(0x20) | SDC_SAVE_TO_DATABASE(0x200) | SDC_APPLY(0x80) | SDC_ALLOW_CHANGES(0x400)
      int apply = SetDisplayConfig(nPath, paths, nMode, modes, 0x20 | 0x200 | 0x80 | 0x400);
      return "rc=" + apply + " changed=" + changed;
    } finally { Marshal.FreeHGlobal(buf); }
  }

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
  "layout" {
    $r = [AitiDisplay]::ApplyLayout($Spec)
    [pscustomobject]@{ ok = ($r -match 'rc=0 '); result = $r } | ConvertTo-Json -Compress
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
  const dll = path.join(cacheDir, "AitiDisplay-v7.dll");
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

// ─────────────────────────── screen layout ───────────────────────────

export type WinLayoutKind = "side-by-side-h" | "side-by-side-v" | "diagonal";

/** Pure layout math: the primary monitor stays at (0,0) and the others are
 *  packed from its top-left corner. `diagonal` walks a staircase so two
 *  neighbours touch in a single corner -- the pointer cannot slide from one
 *  screen to the next across a shared edge. */
export function computeMonitorLayout(
  monitors: { id: string; rect: WinRect; primary?: boolean }[],
  kind: WinLayoutKind,
): Record<string, { x: number; y: number }> {
  const primary = monitors.find((m) => m.primary) ?? monitors[0];
  const rest = monitors.filter((m) => m !== primary).sort((a, b) => a.id.localeCompare(b.id));
  const out: Record<string, { x: number; y: number }> = {};
  if (!primary) return out;
  let cursorX = 0;
  let cursorY = 0;
  for (const m of [primary, ...rest]) {
    if (kind === "side-by-side-h") {
      out[m.id] = { x: cursorX, y: 0 };
      cursorX += m.rect.w;
    } else if (kind === "side-by-side-v") {
      out[m.id] = { x: 0, y: cursorY };
      cursorY += m.rect.h;
    } else {
      out[m.id] = { x: cursorX, y: cursorY };
      cursorX += m.rect.w;
      cursorY += m.rect.h;
    }
  }
  return out;
}

/** `gdi,x,y;...` -- the spec consumed by the helper's layout action. */
export function winLayoutSpec(positions: Record<string, { x: number; y: number }>): string {
  return Object.entries(positions).map(([id, p]) => `${id},${p.x},${p.y}`).join(";");
}

interface LayoutBackup { savedAt: string; monitors: { id: string; rect: WinRect }[] }

function layoutBackupFile(cacheDir: string): string { return path.join(cacheDir, "win-layout-backup.json"); }

export function loadLayoutBackup(cacheDir: string): LayoutBackup | null {
  try {
    const raw = JSON.parse(fs.readFileSync(layoutBackupFile(cacheDir), "utf8")) as LayoutBackup;
    return Array.isArray(raw?.monitors) ? raw : null;
  } catch { return null; }
}

function saveLayoutBackup(cacheDir: string, monitors: WinMonitor[]): void {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const file = layoutBackupFile(cacheDir);
    const data: LayoutBackup = { savedAt: new Date().toISOString(), monitors: monitors.map((m) => ({ id: m.id, rect: m.rect })) };
    fs.writeFileSync(file + ".tmp", JSON.stringify(data, null, 2));
    fs.renameSync(file + ".tmp", file);
  } catch { /* best effort: the layout still applies */ }
}

/** Rearrange the live monitors (or restore the layout saved before the first
 *  change). Only source positions move: resolution, refresh and primary stay.
 *  No elevation: display configuration belongs to the interactive user. */
export async function winApplyLayout(cacheDir: string, kind: WinLayoutKind | "restore"): Promise<{
  ok: boolean; kind: string; applied?: Record<string, { x: number; y: number }>;
  skipped?: string[]; result?: string; error?: string;
}> {
  const monitors = await winMonitors(cacheDir, true);
  if (!monitors.length) return { ok: false, kind, error: "no monitors" };
  let applied: Record<string, { x: number; y: number }>;
  const skipped: string[] = [];
  if (kind === "restore") {
    const backup = loadLayoutBackup(cacheDir);
    if (!backup) return { ok: false, kind, error: "no saved layout to restore" };
    applied = {};
    for (const row of backup.monitors) {
      if (monitors.some((m) => m.id === row.id)) applied[row.id] = { x: row.rect.x, y: row.rect.y };
      else skipped.push(row.id);
    }
    if (!Object.keys(applied).length) return { ok: false, kind, error: "the saved monitors are gone", skipped };
  } else {
    if (!loadLayoutBackup(cacheDir)) saveLayoutBackup(cacheDir, monitors);
    applied = computeMonitorLayout(monitors, kind);
  }
  const script = ensureHelper(cacheDir);
  const out = await winPwshFile(script, ["-Action", "layout", "-Spec", winLayoutSpec(applied)], 20000);
  const data = parseJson<{ ok?: boolean; result?: string }>(out);
  invalidateWinDisplayCache();
  if (!data) return { ok: false, kind, error: out.trim().slice(-200) || "no output", applied, skipped };
  if (kind === "restore" && data.ok) {
    try { fs.rmSync(layoutBackupFile(cacheDir), { force: true }); } catch { /* ignore */ }
  }
  return { ok: data.ok === true, kind, applied, skipped, result: data.result };
}

/** Open the Windows display settings page (no elevation needed). */
export async function winOpenDisplaySettings(): Promise<{ ok: boolean; error?: string }> {
  const r = await winExec("cmd", ["/c", "start", "ms-settings:display"], 8000);
  return r.code === 0 ? { ok: true } : { ok: false, error: r.out.trim() || `cmd exited ${r.code}` };
}

// ─────────────────────────── TightVNC ExtraPorts (per-monitor ports) ───────────────────────────

/** First RFB port used for the per-monitor endpoints (5900 stays the console). */
export const VNC_EXTRA_PORT_BASE = Number(process.env.UI_ENV_VNC_EXTRA_BASE || 5901);
/** Main RFB port of the patched app-mode server this module manages. The
 *  TightVNC service keeps 5900, so the app instance must not fight it for it. */
export const VNC_MAIN_PORT = Number(process.env.UI_ENV_VNC_MAIN_PORT || 5960);

/** Patched TightVNC build: negative coordinates round-trip and an extra server
 *  keeps its fixed view port (no cropping by the main server's dynamic view
 *  port). Built and released by the fork; the extension downloads it on demand
 *  instead of bundling the exe. */
export const PATCHED_TVNSERVER = {
  version: "2.8.91-aiti.1",
  tag: "v2.8.91-aiti.1",
  ghRepo: "aiti-ai/tightvnc",
  giteeRepo: "aiti-ai/tightvnc",
} as const;

/** Release asset for this machine's architecture. */
export function patchedTvnAssetName(): string {
  return `tvnserver-${PATCHED_TVNSERVER.tag}-${process.arch === "arm64" ? "arm64" : "win64"}.exe`;
}

export interface VncPortMapping { port: number; index: number; id: string; rect: WinRect }

function sleepMs(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

function vncPortFile(cacheDir: string): string { return path.join(cacheDir, "win-vnc-ports.json"); }

/** Last written mapping (the registry is shared with every TightVNC instance). */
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

/** TightVNC's ExtraPorts string: `port:WxH+X+Y,...` (PortMapping::toString).
 *  Negative origins keep their sign (`1920x1080-1920+1440`): the stock parser
 *  only accepts `+`, the pinned build accepts either. */
export function vncExtraPortsString(entries: VncPortMapping[]): string {
  const signed = (n: number) => (n < 0 ? String(n) : "+" + n);
  return entries.map((e) => `${e.port}:${e.rect.w}x${e.rect.h}${signed(e.rect.x)}${signed(e.rect.y)}`).join(",");
}

/** Stable per-monitor assignment: a monitor keeps its previous port, ports held
 *  by something else are skipped. Pure so the mapping rules are testable. */
export function assignVncPorts(
  monitors: { index: number; id: string; rect: WinRect }[],
  previous: VncPortMapping[],
  opts: { base?: number; reserved?: Iterable<number> } = {},
): VncPortMapping[] {
  const base = opts.base ?? VNC_EXTRA_PORT_BASE;
  const used = new Set<number>([...opts.reserved ?? []].filter((n) => Number.isFinite(n) && n > 0));
  const byId = new Map(previous.map((e) => [e.id, e.port]));
  const out: VncPortMapping[] = monitors.map((m) => ({ port: 0, index: m.index, id: m.id, rect: m.rect }));
  for (const e of out) {
    const keep = byId.get(e.id);
    if (keep && !used.has(keep)) { e.port = keep; used.add(keep); }
  }
  let next = base;
  for (const e of out) {
    if (e.port) continue;
    while (used.has(next)) next++;
    e.port = next;
    used.add(next);
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Listening TCP ports in [from, to] (one netstat call, not one per port). */
export async function winListeningPorts(from: number, to: number): Promise<number[]> {
  const { out } = await winExec("netstat", ["-an"], 6000);
  const set = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const m = /:(\d+)\s+\S+\s+LISTENING/i.exec(line);
    if (!m) continue;
    const p = Number(m[1]);
    if (p >= from && p <= to) set.add(p);
  }
  return [...set].sort((a, b) => a - b);
}

/** One RFB port per monitor, mapped to its rectangle. Ports already served by
 *  the previous mapping are kept (they are ours), everything else listening in
 *  the range is skipped. */
export async function winBuildVncPortMap(cacheDir: string): Promise<VncPortMapping[]> {
  const monitors = await winMonitors(cacheDir, true);
  const previous = loadVncPortMap(cacheDir);
  const previousPorts = new Set(previous.map((e) => e.port));
  const span = Math.max(64, monitors.length * 4);
  const occupied = (await winListeningPorts(VNC_EXTRA_PORT_BASE, VNC_EXTRA_PORT_BASE + span))
    .filter((p) => !previousPorts.has(p));
  return assignVncPorts(monitors, previous, { reserved: [5900, VNC_MAIN_PORT, ...occupied] });
}

/** `id + rect + primary` digest: any layout change (move, resize, hotplug,
 *  primary flip) produces a new signature. */
export function monitorSignature(monitors: { id: string; rect: WinRect; primary?: boolean }[]): string {
  const rows = monitors
    .map((m) => `${m.id}|${m.rect.x},${m.rect.y},${m.rect.w},${m.rect.h}|${m.primary ? 1 : 0}`)
    .sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 16);
}

function signatureFile(cacheDir: string): string { return path.join(cacheDir, "win-monitor-signature"); }

export function loadMonitorSignature(cacheDir: string): string | null {
  try { return fs.readFileSync(signatureFile(cacheDir), "utf8").trim() || null; } catch { return null; }
}

export function saveMonitorSignature(cacheDir: string, sig: string): void {
  try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(signatureFile(cacheDir), sig); } catch { /* best effort */ }
}

// ── the patched server binary (downloaded on demand) ──

export interface PatchedTvn { path: string; source: "env" | "cache" }

function patchedRunPath(cacheDir: string): string { return path.join(cacheDir, "tightvnc-aiti", "tvnserver.exe"); }

/** Explicit override (`UI_ENV_TVNSERVER_EXE`) or an already downloaded copy.
 *  Nothing is bundled with the extension. */
export function findPatchedTvnServer(cacheDir: string): PatchedTvn | null {
  const envPath = (process.env.UI_ENV_TVNSERVER_EXE || "").trim();
  for (const [p, source] of [[envPath, "env"], [patchedRunPath(cacheDir), "cache"]] as const) {
    if (!p) continue;
    try { if (fs.existsSync(p)) return { path: p, source }; } catch { /* ignore */ }
  }
  return null;
}

/** Release asset URLs: GitHub primary, Gitee mirror (both serve the same file). */
export function patchedTvnUrls(): { primary: string; mirror: string } {
  const tag = (process.env.UI_ENV_TVNSERVER_TAG || PATCHED_TVNSERVER.tag).trim();
  const gh = (process.env.UI_ENV_TVNSERVER_GH_REPO || PATCHED_TVNSERVER.ghRepo).trim();
  const ge = (process.env.UI_ENV_TVNSERVER_GITEE_REPO || PATCHED_TVNSERVER.giteeRepo).trim();
  const asset = patchedTvnAssetName();
  const primary = (process.env.UI_ENV_TVNSERVER_URL || "").trim()
    || `https://github.com/${gh}/releases/download/${tag}/${asset}`;
  return { primary, mirror: `https://gitee.com/${ge}/releases/download/${tag}/${asset}` };
}

/** Locate the patched server, downloading it with justget when absent (GitHub
 *  primary, Gitee mirror; `UI_ENV_TVNSERVER_URL`/`_MIRRORS`/`_SHA256` override). */
export async function ensurePatchedTvnServer(cacheDir: string): Promise<{ ok: boolean; path?: string; downloaded?: boolean; error?: string }> {
  const found = findPatchedTvnServer(cacheDir);
  if (found) return { ok: true, path: found.path };
  const out = patchedRunPath(cacheDir);
  const { primary, mirror } = patchedTvnUrls();
  const extra = (process.env.UI_ENV_TVNSERVER_MIRRORS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const dl = await downloadArtifact({
    name: "tightvnc-patched",
    urls: [primary, mirror, ...extra],
    output: out,
    sha256: (process.env.UI_ENV_TVNSERVER_SHA256 || "").trim().toLowerCase() || undefined,
    minBytes: 500 * 1024,
    timeoutMs: Number(process.env.UI_ENV_DOWNLOAD_TIMEOUT_MS) || 180000,
  });
  if (!dl.ok) return { ok: false, error: `patched tvnserver download failed (${primary}): ${dl.error || "?"}` };
  return { ok: true, path: out, downloaded: true };
}

// ── app-mode instance (HKCU config, no elevation) ──

export interface WinTvnProcess { pid: number; session: number; exe: string; cmd: string; kind: "server" | "control" | "service" }

export async function winTvnProcesses(): Promise<WinTvnProcess[]> {
  const out = await winPwsh(
    `Get-CimInstance Win32_Process -Filter "Name='tvnserver.exe'" | ForEach-Object { "$($_.ProcessId)|$($_.SessionId)|$($_.ExecutablePath)|$($_.CommandLine)" }`,
    10000,
  );
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
    const [pid, session, exe, ...cmd] = line.split("|");
    const command = cmd.join("|");
    const kind: WinTvnProcess["kind"] = /-controlapp/i.test(command) ? "control"
      : /-service/i.test(command) || (!exe && Number(session) === 0) || Number(session) === 0 ? "service"
        : "server";
    return { pid: Number(pid), session: Number(session), exe: exe || "", cmd: command, kind };
  }).filter((p) => Number.isFinite(p.pid) && p.pid > 0);
}

export interface WinAppVncState {
  running: boolean;
  ours: boolean;
  pid?: number;
  exe?: string;
  foreign: { pid: number; exe: string }[];
  mainPort: number;
  mainListening: boolean;
}

export async function winAppVncState(cacheDir: string): Promise<WinAppVncState> {
  const oursPath = patchedRunPath(cacheDir);
  const servers = (await winTvnProcesses()).filter((p) => p.kind === "server");
  const same = (a: string, b: string) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const mine = servers.find((p) => same(p.exe, oursPath));
  const foreign = servers.filter((p) => p !== mine && p.exe).map((p) => ({ pid: p.pid, exe: p.exe }));
  const first = mine ?? servers[0];
  // The main port lives in the managed INI (it may have shifted from the default
  // when another process held it), so report the configured one, not the constant.
  const mainPort = Number(readVncIni(cacheDir).RfbPort) || VNC_MAIN_PORT;
  return {
    running: servers.length > 0,
    ours: !!mine,
    pid: first?.pid,
    exe: first?.exe,
    foreign,
    mainPort,
    mainListening: await winPortListening(mainPort),
  };
}

function vncIniPath(cacheDir: string): string { return path.join(cacheDir, "tightvnc-aiti", "tvnserver.ini"); }

/** Read the [server] section of the managed INI (key=value lines). */
export function readVncIni(cacheDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of fs.readFileSync(vncIniPath(cacheDir), "utf8").split(/\r?\n/)) {
      if (/^\s*[;#]/.test(line)) continue;
      const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) out[m[1]] = m[2];
    }
  } catch { /* missing file: defaults apply */ }
  return out;
}

/** Merge values into the managed INI (atomic replace). This is the controlled
 *  configuration of the app-mode server: no registry is touched. */
export function writeVncIni(cacheDir: string, values: Record<string, string>): { ok: boolean; path: string; error?: string } {
  const file = vncIniPath(cacheDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const merged = { ...readVncIni(cacheDir), ...values };
    const body = "[server]\n" + Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
    fs.writeFileSync(file + ".tmp", body, "utf8");
    fs.renameSync(file + ".tmp", file);
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, path: file, error: String((e as Error).message) };
  }
}

/** TightVNC password blob as hex: DES-ECB of the zero-padded password with the
 *  fixed VNC key (the `Password` value the config expects; the same scheme as
 *  the UltraVNC ini and the TightVNC registry, so this is obfuscation, not a
 *  strong protection - the password itself is what authenticates). */
export function vncPasswordHex(pw: string): string {
  const data = Buffer.alloc(8);
  Buffer.from(pw, "ascii").copy(data, 0, 0, 8);
  const key = Buffer.from("E84AD660C4721AE0", "hex");
  // des-ede3 with three identical keys == plain DES (OpenSSL 3 drops single DES).
  const cipher = createCipheriv("des-ede3", Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString("hex").toUpperCase();
}

export interface AppVncEnsure { ok: boolean; started?: boolean; pid?: number; exe?: string; error?: string; hint?: string }

/** Make sure the pinned patched server runs in app mode. A TightVNC server
 *  refuses to start twice (single-instance mutex), so a foreign app instance
 *  is reported, never killed. */
export async function winEnsureAppVnc(cacheDir: string, configDir: string): Promise<AppVncEnsure> {
  const state = await winAppVncState(cacheDir);
  if (state.ours) return { ok: true, started: false, pid: state.pid, exe: state.exe };
  if (state.running) {
    return {
      ok: false, pid: state.pid, exe: state.exe,
      error: "another TightVNC app instance is running",
      hint: "stop it first (tvnserver -controlapp -shutdown) or let this extension manage it",
    };
  }
  const mat = await ensurePatchedTvnServer(cacheDir);
  if (!mat.ok || !mat.path) return { ok: false, error: mat.error || "patched tvnserver unavailable" };
  const pw = winVncPassword(configDir);
  // The service owns 5900; the app instance gets its own main port, kept
  // across restarts unless something else took it.
  const ini = readVncIni(cacheDir);
  let mainPort = Number(ini.RfbPort) > 0 ? Number(ini.RfbPort) : VNC_MAIN_PORT;
  while (await winPortListening(mainPort)) mainPort++;
  const w = writeVncIni(cacheDir, {
    RfbPort: String(mainPort),
    LoopbackOnly: "1",
    AllowLoopback: "1",
    AcceptRfbConnections: "1",
    ...(pw ? { UseVncAuthentication: "1", Password: vncPasswordHex(pw) } : {}),
  });
  if (!w.ok) return { ok: false, error: "cannot write " + w.path + ": " + w.error };
  try {
    const child = spawn(mat.path, ["-run", "-ini-file", w.path], { cwd: path.dirname(mat.path), detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    for (let i = 0; i < 24; i++) {
      await sleepMs(500);
      if (await winPortListening(mainPort)) return { ok: true, started: true, pid: child.pid, exe: mat.path };
    }
    return { ok: false, started: true, pid: child.pid, exe: mat.path, error: `the patched server did not listen on ${mainPort}` };
  } catch (e) {
    return { ok: false, error: "cannot start " + mat.path + ": " + String((e as Error).message) };
  }
}

// ── apply + state ──

export interface VncPortsApply {
  ok: boolean;
  skipped?: boolean;
  entries: VncPortMapping[];
  raw: string;
  signature: string;
  error?: string;
  hint?: string;
  pid?: number;
  app?: WinAppVncState;
}

/** Compute the mapping for the live layout, (re)write the managed INI's
 *  ExtraPorts and ask the app instance to reload its extra RFB servers. No-op
 *  when the layout and mapping are unchanged (unless forced). */
export async function winApplyVncPorts(cacheDir: string, opts: { elevate?: boolean; force?: boolean } = {}): Promise<VncPortsApply> {
  const monitors = await winMonitors(cacheDir, true);
  const entries = await winBuildVncPortMap(cacheDir);
  const raw = vncExtraPortsString(entries);
  const signature = monitorSignature(monitors);
  const savedRaw = vncExtraPortsString(loadVncPortMap(cacheDir));
  if (!opts.force && loadMonitorSignature(cacheDir) === signature && savedRaw === raw) {
    return { ok: true, skipped: true, entries, raw, signature };
  }
  const configDir = path.join(path.dirname(cacheDir), "config");
  const app = await winEnsureAppVnc(cacheDir, configDir);
  if (!app.ok) {
    return { ok: false, entries, raw, signature, error: app.error, hint: app.hint, pid: app.pid, app: await winAppVncState(cacheDir) };
  }
  const pw = winVncPassword(configDir);
  const w = writeVncIni(cacheDir, { ExtraPorts: raw, ...(pw ? { UseVncAuthentication: "1", Password: vncPasswordHex(pw) } : {}) });
  if (!w.ok) return { ok: false, entries, raw, signature, error: "cannot write ExtraPorts: " + w.error };
  const exe = patchedRunPath(cacheDir);
  const reload = await winExec(exe, ["-controlapp", "-reload"], 20000);
  if (reload.code !== 0) {
    return { ok: false, entries, raw, signature, error: reload.out.trim() || `tvnserver -controlapp -reload exited ${reload.code}` };
  }
  saveVncPortMap(cacheDir, entries);
  saveMonitorSignature(cacheDir, signature);
  return { ok: true, entries, raw, signature, pid: app.pid, app: await winAppVncState(cacheDir) };
}

/** Read-only view for the panel: current layout vs the last applied mapping. */
export async function winVncPortsState(cacheDir: string): Promise<{
  entries: VncPortMapping[];
  savedEntries: VncPortMapping[];
  raw: string;
  savedRaw: string;
  signature: string;
  savedSignature: string | null;
  inSync: boolean;
  app: WinAppVncState;
  patched: PatchedTvn | null;
}> {
  const monitors = await winMonitors(cacheDir, true);
  const entries = await winBuildVncPortMap(cacheDir);
  const savedEntries = loadVncPortMap(cacheDir);
  const raw = vncExtraPortsString(entries);
  const savedRaw = vncExtraPortsString(savedEntries);
  const signature = monitorSignature(monitors);
  const savedSignature = loadMonitorSignature(cacheDir);
  return {
    entries, savedEntries, raw, savedRaw, signature, savedSignature,
    inSync: savedSignature === signature && savedRaw === raw,
    app: await winAppVncState(cacheDir),
    patched: findPatchedTvnServer(cacheDir),
  };
}

/** Auto-sync entry for read paths (/monitors, VNC start): applies only when the
 *  layout signature or the mapping changed, and at most once per 15 s so a
 *  repeatedly failing server (foreign instance) cannot make every refresh pay
 *  for a spawn attempt. Returns null when throttled. */
export async function winAutoSyncVncPorts(cacheDir: string): Promise<VncPortsApply | null> {
  const stamp = path.join(cacheDir, "win-vnc-autosync");
  try { if (Date.now() - fs.statSync(stamp).mtimeMs < 15000) return null; } catch { /* no stamp yet */ }
  try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(stamp, String(Date.now())); } catch { /* best effort */ }
  return winApplyVncPorts(cacheDir);
}
