Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "shortcut-test.exe"
!addplugindir /x86-unicode "${PLUGINS}"
!addincludedir "${TEMPLATES}\include"
!include "FileFunc.nsh"
!include "${BUILD_RESOURCES_DIR}\installer.nsh"
!include "${TEMPLATES}\include\installer.nsh"
!define APP_DESCRIPTION "AI Taskboard"
!define isUpdated '$keepShortcuts == "true"'
!define isNoDesktopShortcut '$0 == "disabled"'
Var appExe
Var keepShortcuts
Var oldMenuDirectory
Var oldStartMenuLink
Var newStartMenuLink
Var oldDesktopLink
Var newDesktopLink

Section
  InitPluginsDir
  SetOutPath "$EXEDIR\Installed client"
  StrCpy $appExe "$OUTDIR\AI Taskboard.exe"
  StrCpy $newStartMenuLink "$EXEDIR\Programs\AI Taskboard.lnk"
  StrCpy $newDesktopLink "$EXEDIR\Desktop\AI Taskboard.lnk"
  StrCpy $oldStartMenuLink $newStartMenuLink
  StrCpy $oldDesktopLink $newDesktopLink
  StrCpy $keepShortcuts "false"
  ${GetParameters} $0
  ${GetOptions} $0 "--updated" $1
  ${IfNot} ${Errors}
    StrCpy $keepShortcuts "true"
  ${EndIf}
  !insertmacro addStartMenuLink $keepShortcuts
  !insertmacro addDesktopLink $keepShortcuts
  ${GetParameters} $0
  ${GetOptions} $0 "--baseline" $1
  ${If} ${Errors}
    !insertmacro RepairTaskboardShortcuts
  ${EndIf}
SectionEnd
