; 跳过“为哪位用户安装该应用”选择页，默认按当前用户（仅为我安装）执行，
; 免去管理员 UAC 提权弹窗，并保留后续自定义安装目录页面。
!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    StrCpy $isForceCurrentInstall "1"
  !endif
!macroend

; 自动升级时（--updated --force-run 且非 /S 静默）：
; 展示安装包真实安装进度条窗口（MUI_PAGE_INSTFILES），安装完成后自动拉起新版应用并跳过完成页，
; 手动双击安装时仍保留完整向导与“安装完成”页面。
!macro customFinishPage
  !ifndef BUILD_UNINSTALLER
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    Function skipFinishPageIfAutoUpdate
      ${if} ${isUpdated}
      ${andIf} ${isForceRun}
        Abort
      ${endif}
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
    !define MUI_PAGE_CUSTOMFUNCTION_PRE skipFinishPageIfAutoUpdate
    !insertmacro MUI_PAGE_FINISH
  !endif
!macroend

!macro customInstall
  !ifndef BUILD_UNINSTALLER
    ${if} ${isUpdated}
    ${andIf} ${isForceRun}
    ${andIfNot} ${Silent}
      HideWindow
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    ${endif}
  !endif
!macroend
