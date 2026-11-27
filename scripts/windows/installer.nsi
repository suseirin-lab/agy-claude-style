Unicode true
!include "LogicLib.nsh"
!include "x64.nsh"

!define APP "AGY Claude Codex Studio"
!define MENU "$SMPROGRAMS\${APP}"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AGY-Claude-Codex-Studio"

Name "${APP}"
OutFile "AGY-Claude-Codex-Studio-Windows-x64.exe"
InstallDir "$LOCALAPPDATA\AGY-Claude-Codex-Studio"
RequestExecutionLevel user
SetCompressor /SOLID lzma
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "This installer requires 64-bit Windows."
    Abort
  ${EndIf}
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\AGY-Claude-Codex-Studio"
FunctionEnd

Section "Install"
  IfFileExists "$INSTDIR\Studio.exe" 0 install
  ClearErrors
  ExecWait '"$INSTDIR\Studio.exe" /stop' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    Abort "Could not stop the previous Studio installation."
  ${EndIf}

  install:
  SetOutPath "$INSTDIR"
  File /r "payload\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "${MENU}"
  CreateShortCut "$DESKTOP\${APP}.lnk" "$INSTDIR\Studio.exe"
  CreateShortCut "${MENU}\${APP}.lnk" "$INSTDIR\Studio.exe"
  CreateShortCut "${MENU}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  SetOutPath "$TEMP"
  ClearErrors
  ExecWait '"$INSTDIR\Studio.exe" /restore' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    Abort "Could not restore Antigravity. Retry with Antigravity open."
  ${EndIf}
  Delete "$DESKTOP\${APP}.lnk"
  Delete "${MENU}\${APP}.lnk"
  Delete "${MENU}\Uninstall.lnk"
  RMDir "${MENU}"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  RMDir /r "$INSTDIR\src"
  RMDir /r "$INSTDIR\vendor"
  Delete "$INSTDIR\Studio.exe"
  Delete "$INSTDIR\node.exe"
  Delete "$INSTDIR\node-LICENSE.txt"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\watcher.stop"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
