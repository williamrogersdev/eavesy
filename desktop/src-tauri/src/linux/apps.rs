//! Installed apps, from their desktop entries.

use std::path::{Path, PathBuf};

use gio_unix::DesktopAppInfo;
use gtk::gio::{self, AppInfo};
use gtk::prelude::{AppInfoExt, Cast, FileExt, IconExt};

pub struct App {
    pub name: String,
    /// The desktop entry, which is what opens it.
    pub path: String,
    pub id: String,
    pub icon: Option<PathBuf>,
}

/// Every app the desktop would show in its own app list.
pub fn installed() -> Vec<App> {
    let mut apps: Vec<App> = AppInfo::all()
        .into_iter()
        .filter(|app| app.should_show())
        .filter_map(|app| {
            let entry = app.downcast_ref::<DesktopAppInfo>()?;
            Some(App {
                name: app.display_name().to_string(),
                path: entry.filename()?.to_string_lossy().into_owned(),
                id: app.id()?.trim_end_matches(".desktop").to_string(),
                icon: app.icon().and_then(|icon| icon_file(&icon)),
            })
        })
        .collect();
    apps.sort_by_key(|app| app.name.to_lowercase());
    apps
}

/// Looked up by hand: GTK's icon theme may only be used on the main thread,
/// and reading a few hundred icons there would freeze the window.
fn icon_file(icon: &gio::Icon) -> Option<PathBuf> {
    if let Some(file) = icon.downcast_ref::<gio::FileIcon>() {
        return file.file().path();
    }
    let name = IconExt::to_string(icon)?;
    let name = name.split_whitespace().next_back()?;
    if Path::new(name).is_absolute() {
        return Some(PathBuf::from(name)).filter(|path| path.is_file());
    }
    let mut roots: Vec<PathBuf> = dirs::data_dir().into_iter().collect();
    let shared = std::env::var("XDG_DATA_DIRS").ok().filter(|dirs| !dirs.is_empty()).unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    roots.extend(shared.split(':').map(PathBuf::from));
    const SIZES: [&str; 6] = ["128x128", "scalable", "256x256", "64x64", "48x48", "512x512"];
    for root in &roots {
        for theme in ["hicolor", "Yaru", "Adwaita", "breeze"] {
            for size in SIZES {
                // Breeze puts the kind before the size.
                for folder in [root.join("icons").join(theme).join(size).join("apps"), root.join("icons").join(theme).join("apps").join(size)] {
                    for kind in ["png", "svg"] {
                        let file = folder.join(format!("{name}.{kind}"));
                        if file.is_file() {
                            return Some(file);
                        }
                    }
                }
            }
        }
        for kind in ["png", "svg"] {
            let file = root.join("pixmaps").join(format!("{name}.{kind}"));
            if file.is_file() {
                return Some(file);
            }
        }
    }
    None
}

/// Copies an app's icon where the launcher may read it from.
pub fn cache_icon(app: &App, folder: &Path) -> Option<String> {
    let from = app.icon.as_ref()?;
    let to = folder.join(format!("{}.{}", app.id.replace('/', "_"), from.extension()?.to_str()?));
    if !to.is_file() {
        std::fs::copy(from, &to).ok()?;
    }
    Some(to.to_string_lossy().into_owned())
}

/// Opens the app whose desktop entry is at `path`.
pub fn open(path: &str) -> Result<(), String> {
    if DesktopAppInfo::from_filename(path).is_none() {
        return Err(format!("'{path}' is not an installed app."));
    }
    // Started by the desktop's own launcher, so it isn't Eavesy's child.
    let mut command = std::process::Command::new("gio");
    super::outside_the_bundle(&mut command);
    match command.args(["launch", path]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            Ok(())
        }
        Err(error) => Err(format!("Could not open the app: {error}")),
    }
}
