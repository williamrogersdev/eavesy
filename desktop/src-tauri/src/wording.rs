//! Words that differ between the Mac and Linux apps. The pages' own words are
//! changed as they are built (`launcher-ui/platform-words.ts`).

pub const fn per_os(mac: &'static str, linux: &'static str) -> &'static str {
    if cfg!(target_os = "linux") {
        linux
    } else {
        mac
    }
}
