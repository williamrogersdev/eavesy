//! Secrets in the desktop's keyring (GNOME Keyring, KWallet, KeePassXC).

use std::collections::HashMap;

use secret_service::{blocking::SecretService, EncryptionType, Error};

/// Runs on a thread of its own: callers may be inside an async runtime,
/// where the blocking D-Bus calls below would panic.
fn with<T: Send>(work: impl FnOnce(&SecretService) -> Result<T, Error> + Send) -> Result<T, String> {
    std::thread::scope(|scope| {
        scope.spawn(|| SecretService::connect(EncryptionType::Dh).and_then(|service| work(&service))).join()
    })
    .map_err(|_| "the keyring did not answer".to_string())?
    .map_err(|error| match error {
        Error::Unavailable => "No keyring is running. Install gnome-keyring or KWallet, then sign in to your computer again.".to_string(),
        Error::Locked | Error::Prompt => "Your keyring is locked. Unlock it and try again.".to_string(),
        other => format!("the keyring could not answer: {other}"),
    })
}

pub fn read(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
    with(|secrets| {
        let found = secrets.search_items(HashMap::from([("service", service), ("account", account)]))?;
        let Some(item) = found.unlocked.first().or(found.locked.first()) else { return Ok(None) };
        item.unlock()?;
        item.get_secret().map(Some)
    })
}

pub fn write(service: &str, account: &str, label: &str, secret: &[u8]) -> Result<(), String> {
    with(|secrets| {
        let collection = secrets.get_default_collection()?;
        collection.unlock()?;
        collection.create_item(label, HashMap::from([("service", service), ("account", account)]), secret, true, "text/plain").map(drop)
    })
}

/// Succeeds when there is nothing to delete.
pub fn delete(service: &str, account: &str) -> Result<(), String> {
    with(|secrets| {
        let found = secrets.search_items(HashMap::from([("service", service), ("account", account)]))?;
        for item in found.unlocked.iter().chain(&found.locked) {
            item.unlock()?;
            item.delete()?;
        }
        Ok(())
    })
}

pub fn accounts(service: &str) -> Result<Vec<String>, String> {
    with(|secrets| {
        let found = secrets.search_items(HashMap::from([("service", service)]))?;
        found.unlocked.iter().chain(&found.locked).map(|item| Ok(item.get_attributes()?.remove("account").unwrap_or_default())).filter(|account| !matches!(account, Ok(name) if name.is_empty())).collect()
    })
}
