!include "LogicLib.nsh"
!include "StrFunc.nsh"
!include "WinMessages.nsh"
!include "x64.nsh"

# Taskboard downloads and verifies a full installer for each update.
!define TASKBOARD_FULL_INSTALLER_UPDATES

!macro preInit
  !ifndef TASKBOARD_EARLY_PREINIT
    !error "Run node scripts/prepare-nsis.mjs before building the Windows installer."
  !endif
  !ifndef BUILD_UNINSTALLER
    !ifdef APP_ARM64
      !ifndef APP_64
        !ifndef APP_32
          ${IfNot} ${IsNativeARM64}
            MessageBox MB_OK|MB_ICONSTOP "This installer requires Windows ARM64. On Windows x64, download the Windows x64 installer (windows-x64.exe) from AI Taskboard Releases." /SD IDOK
            SetErrorLevel 1
            Quit
          ${EndIf}
        !endif
      !endif
    !endif
  !endif
!macroend

!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
!else
  ${StrStr}
!endif

!define TASKBOARD_ENV_KEY "Environment"
!define TASKBOARD_OWNED_PATH_KEY "Software\AI Taskboard"
!define TASKBOARD_LOGIN_ITEM "org.aitaskboard.desktop"
!define TASKBOARD_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define TASKBOARD_STARTUP_APPROVED_KEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

# Updates must never use electron-builder's default process-killing path.
!include "getProcessInfo.nsh"
Var pid
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  ${If} ${isUpdated}
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 == 0
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${Else}
    !insertmacro _CHECK_APP_RUNNING
  ${EndIf}
!macroend

!macro ReadTaskboardUserPath
  StrCpy $3 1
  ClearErrors
  ReadRegStr $0 HKCU "${TASKBOARD_ENV_KEY}" "Path"
  ${If} ${Errors}
    # A missing Path is safe to create. An existing unreadable value is not safe to replace.
    StrCpy $0 ""
    StrCpy $1 0
    ${Do}
      EnumRegValue $2 HKCU "${TASKBOARD_ENV_KEY}" $1
      ${If} $2 == ""
        ${ExitDo}
      ${EndIf}
      ${If} $2 == "Path"
        StrCpy $3 0
        ${ExitDo}
      ${EndIf}
      IntOp $1 $1 + 1
    ${Loop}
  ${EndIf}
!macroend

!macro RepairTaskboardShortcuts
  ${If} ${isUpdated}
  ${AndIf} $keepShortcuts == "true"
    File /oname=$PLUGINSDIR\repair-shortcuts.ps1 "${BUILD_RESOURCES_DIR}\repair-shortcuts.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\repair-shortcuts.ps1" "$appExe" "$newStartMenuLink" "$newDesktopLink" "${APP_ID}"'
    Pop $0
    ${If} $0 != 0
      DetailPrint "Shortcut repair failed ($0)"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  Push $0
  !insertmacro RepairTaskboardShortcuts
  Push $1
  Push $2
  Push $3
  !insertmacro ReadTaskboardUserPath
  ${If} $3 == 1
    StrLen $1 $0
    StrLen $2 "$INSTDIR\resources\bin"
    IntOp $1 $1 + $2
    IntOp $1 $1 + 3
    ${If} $1 < ${NSIS_MAX_STRLEN}
      StrCpy $1 ";$0;"
      ${StrStr} $2 $1 ";$INSTDIR\resources\bin;"
      ${If} $2 == ""
        ${If} $0 == ""
          StrCpy $0 "$INSTDIR\resources\bin"
        ${Else}
          StrCpy $0 "$0;$INSTDIR\resources\bin"
        ${EndIf}
        ClearErrors
        WriteRegExpandStr HKCU "${TASKBOARD_ENV_KEY}" "Path" $0
        ${IfNot} ${Errors}
          WriteRegStr HKCU "${TASKBOARD_OWNED_PATH_KEY}" "CliPath" "$INSTDIR\resources\bin"
          SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=1000
        ${EndIf}
      ${EndIf}
    ${Else}
      DetailPrint "The existing user PATH is too long to update safely."
    ${EndIf}
  ${Else}
    DetailPrint "The existing user PATH could not be read safely."
  ${EndIf}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro customUnInstall
  Push $0
  Push $1
  Push $2
  Push $3
  ${IfNot} ${isUpdated}
    ReadRegStr $0 HKCU "${TASKBOARD_RUN_KEY}" "${TASKBOARD_LOGIN_ITEM}"
    ${If} $0 == '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\"'
    ${OrIf} $0 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ClearErrors
      DeleteRegValue HKCU "${TASKBOARD_RUN_KEY}" "${TASKBOARD_LOGIN_ITEM}"
      ${IfNot} ${Errors}
        DeleteRegValue HKCU "${TASKBOARD_STARTUP_APPROVED_KEY}" "${TASKBOARD_LOGIN_ITEM}"
      ${EndIf}
      ClearErrors
    ${EndIf}
  ${EndIf}
  ReadRegStr $2 HKCU "${TASKBOARD_OWNED_PATH_KEY}" "CliPath"
  ${If} $2 == "$INSTDIR\resources\bin"
    !insertmacro ReadTaskboardUserPath
    StrLen $1 $0
    IntOp $1 $1 + 3
    ${If} $3 == 1
    ${AndIf} $1 < ${NSIS_MAX_STRLEN}
      StrCpy $1 ";$0;"
      ${UnStrRep} $2 $1 ";$INSTDIR\resources\bin;" ";"
      ${If} $2 != $1
        StrCpy $0 $2 -1 1
        ClearErrors
        WriteRegExpandStr HKCU "${TASKBOARD_ENV_KEY}" "Path" $0
        ${IfNot} ${Errors}
          DeleteRegValue HKCU "${TASKBOARD_OWNED_PATH_KEY}" "CliPath"
          DeleteRegKey /ifempty HKCU "${TASKBOARD_OWNED_PATH_KEY}"
          SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=1000
        ${EndIf}
      ${Else}
        DeleteRegValue HKCU "${TASKBOARD_OWNED_PATH_KEY}" "CliPath"
        DeleteRegKey /ifempty HKCU "${TASKBOARD_OWNED_PATH_KEY}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend
