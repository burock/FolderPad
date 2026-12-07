//! "Open with FolderPad" in the Windows Explorer right-click menu.
//!
//! The entries live under HKEY_CURRENT_USER\Software\Classes, so no admin rights are needed and they
//! work for both the .msi and the setup .exe (and a portable copy). On Windows 11 they appear under
//! "Show more options" (or Shift+F10): the new top-level menu only accepts packaged (MSIX) apps.

#[cfg(windows)]
mod imp {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    /// (key under Software\Classes, argument Explorer passes)
    const KEYS: [(&str, &str); 4] = [
        (r"*\shell\FolderPad", "%1"),                    // any file
        (r"Directory\shell\FolderPad", "%1"),            // a folder
        (r"Directory\Background\shell\FolderPad", "%V"), // empty space inside a folder
        (r"Drive\shell\FolderPad", "%1"),                // a drive
    ];

    pub fn register() -> Result<(), String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe = exe.to_string_lossy();
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        for (key, arg) in KEYS {
            let (k, _) = hkcu.create_subkey(format!(r"Software\Classes\{key}")).map_err(|e| e.to_string())?;
            k.set_value("", &"Open with FolderPad").map_err(|e| e.to_string())?;
            k.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
            let (cmd, _) = k.create_subkey("command").map_err(|e| e.to_string())?;
            cmd.set_value("", &format!("\"{exe}\" \"{arg}\"")).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn unregister() -> Result<(), String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        for (key, _) in KEYS {
            let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\{key}"));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn register() -> Result<(), String> { Ok(()) }
    pub fn unregister() -> Result<(), String> { Ok(()) }
}

pub use imp::{register, unregister};
