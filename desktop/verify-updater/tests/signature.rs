//! Runs the checker the way a release does. The fixtures were signed with a
//! key made for this test and thrown away.

use std::{path::PathBuf, process::Command};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn check(package: PathBuf, signature: &str, config: &str) -> (bool, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_verify-updater"))
        .arg(package)
        .args([fixture(signature), fixture(config)])
        .output()
        .unwrap();
    (
        output.status.success(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn accepts_a_package_signed_with_the_configured_key() {
    let (ok, stderr) = check(fixture("package.bin"), "package.bin.sig", "tauri.conf.json");
    assert!(ok, "{stderr}");
}

#[test]
fn refuses_a_changed_package() {
    let mut bytes = std::fs::read(fixture("package.bin")).unwrap();
    bytes[0] ^= 1;
    let changed = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("changed.bin");
    std::fs::write(&changed, bytes).unwrap();
    let (ok, stderr) = check(changed, "package.bin.sig", "tauri.conf.json");
    assert!(!ok);
    assert!(stderr.contains("does not match compiled public key"), "{stderr}");
}

#[test]
fn refuses_another_key() {
    let (ok, stderr) = check(fixture("package.bin"), "package.bin.sig", "other-key.conf.json");
    assert!(!ok);
    assert!(stderr.contains("could not initialize updater verification"), "{stderr}");
}

#[test]
fn refuses_a_missing_signature() {
    let (ok, stderr) = check(fixture("package.bin"), "missing.sig", "tauri.conf.json");
    assert!(!ok);
    assert!(stderr.contains("could not read updater signature"), "{stderr}");
}
