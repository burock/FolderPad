; Remove the Explorer "Open with FolderPad" entries that the app writes at startup (see src/shell.rs).
!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\FolderPad"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\FolderPad"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\FolderPad"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\FolderPad"
!macroend
