//! Device-token storage in the OS keychain (Windows Credential Manager, macOS Keychain,
//! Linux Secret Service). Values are never written to disk or logged by the shell.

use keyring::{Entry, Error};

const SERVICE: &str = "dev.craftops.desktop";

/// `^[a-z0-9._-]{1,64}$`
fn is_valid_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

/// Runs a keychain call off the main thread: the OS may show an unlock prompt, and a panic
/// inside a platform store comes back as an error instead of taking the app down.
async fn with_entry<T: Send + 'static>(
    key: String,
    op: impl FnOnce(Entry) -> Result<T, Error> + Send + 'static,
) -> Result<T, String> {
    if !is_valid_key(&key) {
        return Err("invalid secret key".into());
    }
    tauri::async_runtime::spawn_blocking(move || Entry::new(SERVICE, &key).and_then(op))
        .await
        .map_err(|_| "keychain access failed".to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn secret_get(key: String) -> Result<Option<String>, String> {
    with_entry(key, |entry| match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(e),
    })
    .await
}

#[tauri::command]
pub async fn secret_set(key: String, value: String) -> Result<(), String> {
    with_entry(key, move |entry| entry.set_password(&value)).await
}

#[tauri::command]
pub async fn secret_delete(key: String) -> Result<(), String> {
    with_entry(key, |entry| match entry.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(e) => Err(e),
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::is_valid_key;

    #[test]
    fn key_allowlist() {
        for ok in [
            "device-token",
            "server.url",
            "a",
            "a_b-c.0",
            &"x".repeat(64),
        ] {
            assert!(is_valid_key(ok), "{ok}");
        }
        for bad in [
            "",
            "Device",
            "a b",
            "a/b",
            "a\\b",
            "tok:en",
            "é",
            &"x".repeat(65),
        ] {
            assert!(!is_valid_key(bad), "{bad}");
        }
    }
}
