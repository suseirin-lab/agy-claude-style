Unicode true
Name "AGY Claude Codex Studio"
OutFile "Studio.exe"
RequestExecutionLevel user
SilentInstall silent
!include "FileFunc.nsh"
!include "LogicLib.nsh"

Section
  ${GetParameters} $1
  StrCpy $2 "$EXEDIR\watcher.stop"
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\AGY-Claude-Codex-Studio") p.r0'
  ${If} $0 == 0
    SetErrorLevel 1
    Quit
  ${EndIf}
  ${If} $1 == "/stop"
  ${OrIf} $1 == "/restore"
    ClearErrors
    FileOpen $3 "$2" w
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "Could not signal the Studio watcher."
      SetErrorLevel 1
      Quit
    ${EndIf}
    FileClose $3
    System::Call 'kernel32::WaitForSingleObject(p r0, i 10000) i.r4'
  ${Else}
    System::Call 'kernel32::WaitForSingleObject(p r0, i 0) i.r4'
  ${EndIf}

  ${If} $4 != 0
  ${AndIf} $4 != 128
    ${If} $1 != ""
      MessageBox MB_OK|MB_ICONSTOP "Could not stop the Studio watcher. Close Studio and try again."
      SetErrorLevel 1
    ${EndIf}
    Quit
  ${EndIf}

  Delete "$2"
  SetOutPath "$EXEDIR"
  StrCpy $5 0
  ${If} $1 == "/restore"
    System::Call 'kernel32::SetEnvironmentVariableW(w "AGY_STUDIO_UNINSTALL", w "1")'
    nsExec::ExecToStack '"$EXEDIR\node.exe" "$EXEDIR\src\studio-launcher.mjs" --restore'
    Pop $5
    Pop $6
  ${ElseIf} $1 != "/stop"
    System::Call 'kernel32::SetEnvironmentVariableW(w "AGY_STUDIO_STOP_FILE", w r2)'
    nsExec::ExecToStack '"$EXEDIR\node.exe" "$EXEDIR\src\studio-launcher.mjs" --launch'
    Pop $5
    Pop $6
  ${EndIf}
  System::Call 'kernel32::ReleaseMutex(p r0)'
  System::Call 'kernel32::CloseHandle(p r0)'
  ${If} $5 != 0
    MessageBox MB_OK|MB_ICONSTOP "Studio failed to run (exit $5).$\r$\n$6"
    SetErrorLevel 1
  ${EndIf}
SectionEnd
