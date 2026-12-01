; 跳过“为哪位用户安装该应用”选择页，默认按当前用户（仅为我安装）执行，
; 免去管理员 UAC 提权弹窗，并保留后续自定义安装目录页面。
!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    StrCpy $isForceCurrentInstall "1"
  !endif
!macroend
