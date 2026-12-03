; electron-builder includes this file from buildResources in the Windows installer.

!macro customUnInstall
  ; Pages installed as apps start HT-Group itself, so their shortcuts and data go with it. An
  ; update also runs the uninstaller first; it keeps them.
  ${ifNot} ${isUpdated}
    RMDir /r "$APPDATA\Microsoft\Windows\Start Menu\Programs\HT-Group Apps"
    RMDir /r "$APPDATA\HT-Group Apps"
  ${endIf}
!macroend
