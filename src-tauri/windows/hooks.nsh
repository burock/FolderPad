; Remove the Explorer "Open with FolderPad" entries that the app writes at startup (see src/shell.rs).
!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\FolderPad"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\FolderPad"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\FolderPad"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\FolderPad"
  ; The default-app registration (see src/default_app.rs). Kept during an update, so that FolderPad
  ; stays the default if the user chose it.
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\RegisteredApplications" "FolderPad"
    DeleteRegKey HKCU "Software\FolderPad\Capabilities"
    DeleteRegKey /ifempty HKCU "Software\FolderPad"
    DeleteRegKey HKCU "Software\Classes\FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.txt\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.log\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.csv\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.tsv\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.json\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.xml\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.yaml\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.yml\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.ini\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.conf\OpenWithProgids" "FolderPad.Text"
    DeleteRegValue HKCU "Software\Classes\.sql\OpenWithProgids" "FolderPad.Text"
  ${EndIf}
!macroend
