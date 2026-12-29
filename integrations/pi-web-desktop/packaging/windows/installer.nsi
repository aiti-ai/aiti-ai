; pi-web-desktop NSIS installer (per-user, no admin).
;
; Assembled by packaging/targets/windows.mjs from a staging payload:
;   aiti-desktop-widget.exe  the Tauri shell (window, tray)
;   bin/ src/ package.json   the Node launcher the shell starts via app.json
;   app.json  fallback.html  assets/
;
; The package is thin on purpose: it never bundles Node or the pi-web server.
; If Node.js is missing the app still opens its install page.

Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.0.0"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE is required"
!endif
!ifndef PAYLOAD_DIR
  !error "PAYLOAD_DIR is required"
!endif

Name "pi-web-desktop ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\pi-web-desktop"
InstallDirRegKey HKCU "Software\pi-web-desktop" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!ifdef APP_ICON
  !define MUI_ICON "${APP_ICON}"
  !define MUI_UNICON "${APP_ICON}"
!endif

!define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "LaunchAfterInstall"
  !define MUI_FINISHPAGE_RUN_TEXT "$(FinishRun)"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "TradChinese"

; Show the language dialog on startup (system language preselected). One
; extra click per install — beats guessing for users on mixed-language systems.
Function .onInit
  !insertmacro MUI_LANGDLL_DISPLAY
FunctionEnd

LangString FinishRun ${LANG_ENGLISH} "Start pi-web-desktop"
LangString FinishRun ${LANG_SIMPCHINESE} "安装完成后启动 pi-web-desktop"
LangString FinishRun ${LANG_TRADCHINESE} "安裝完成後啟動 pi-web-desktop"

Section "pi-web-desktop" SecMain
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD_DIR}\*"

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\pi-web-desktop" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\pi-web-desktop" "DisplayName" "pi-web-desktop"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\pi-web-desktop" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\pi-web-desktop" "Publisher" "aiti"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\pi-web-desktop" "UninstallString" "$INSTDIR\uninstall.exe"

  CreateDirectory "$SMPROGRAMS\pi-web-desktop"
  CreateShortcut "$SMPROGRAMS\pi-web-desktop\pi-web-desktop.lnk" "$INSTDIR\aiti-desktop-widget.exe" "--app $\"$INSTDIR\app.json$\" --close-to-tray" "$INSTDIR\icons\icon.ico" 0
  CreateShortcut "$DESKTOP\pi-web-desktop.lnk" "$INSTDIR\aiti-desktop-widget.exe" "--app $\"$INSTDIR\app.json$\" --close-to-tray" "$INSTDIR\icons\icon.ico" 0

  ; Open-file integration: right-click verbs only. The .html/.json default programs
  ; stay untouched (no UserChoice writes); AppliesTo limits each verb to its target
  ; file name. Open-with candidates and custom suffixes stay opt-in.
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.html\shell\pi-web-desktop-open" "" "Open with pi-web-desktop"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.html\shell\pi-web-desktop-open" "AppliesTo" 'System.FileName:"*.ppt.html"'
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.html\shell\pi-web-desktop-open" "Icon" "$INSTDIR\icons\icon.ico"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.html\shell\pi-web-desktop-open\command" "" '"$INSTDIR\aiti-desktop-widget.exe" --app "$INSTDIR\app.json" --close-to-tray --open-file "%1"'
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.json\shell\pi-web-desktop-open" "" "Open with pi-web-desktop"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.json\shell\pi-web-desktop-open" "AppliesTo" 'System.FileName:"scene.json"'
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.json\shell\pi-web-desktop-open" "Icon" "$INSTDIR\icons\icon.ico"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.json\shell\pi-web-desktop-open\command" "" '"$INSTDIR\aiti-desktop-widget.exe" --app "$INSTDIR\app.json" --close-to-tray --open-file "%1"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\aiti-desktop-widget.exe" "" "$INSTDIR\aiti-desktop-widget.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\aiti-desktop-widget.exe" "Path" "$INSTDIR"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

  ; The launcher runs on the machine's Node; guide instead of failing.
  nsExec::ExecToStack 'node --version'
  Pop $0
  Pop $1
  ${If} $0 != "0"
    MessageBox MB_ICONINFORMATION|MB_OK "pi-web-desktop uses the Node.js already on this machine to start the pi-web service.$\r$\n$\r$\nNode.js 18+ was not found on PATH. Install it from https://nodejs.org/ and reopen the app."
  ${EndIf}
SectionEnd

Section "Uninstall"
  Delete "$INSTDIR\uninstall.exe"
  RMDir /r "$INSTDIR"
  Delete "$SMPROGRAMS\pi-web-desktop\pi-web-desktop.lnk"
  RMDir "$SMPROGRAMS\pi-web-desktop"
  Delete "$DESKTOP\pi-web-desktop.lnk"
  DeleteRegKey HKCU "Software\pi-web-desktop"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\pi-web-desktop"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.html\shell\pi-web-desktop-open"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.json\shell\pi-web-desktop-open"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\aiti-desktop-widget.exe"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
SectionEnd

Function LaunchAfterInstall
  Exec '"$INSTDIR\aiti-desktop-widget.exe" --app "$INSTDIR\app.json" --close-to-tray'
FunctionEnd
