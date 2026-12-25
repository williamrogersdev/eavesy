//! Which of Eavesy's floating panels may take the keyboard.
//!
//! tauri-nspanel's panels always may. So when one that had it goes away, macOS
//! gives it to the next one, like the bar, and the app you were in gets no keys
//! until you click it. The panels guarded here refuse it while Eavesy is handing
//! the keyboard back.

// tauri-nspanel hands out the deprecated cocoa types.
#![allow(deprecated)]

use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri_nspanel::{
    cocoa::base::{id, BOOL, NO, YES},
    objc::{
        declare::ClassDecl,
        runtime::{Class, Object, Sel},
        sel, sel_impl,
    },
    raw_nspanel::{object_setClass, RawNSPanel},
};

/// Longer than macOS takes to pick another window, and shorter than it takes
/// you to reach for one.
const HAND_BACK: Duration = Duration::from_millis(500);
static HANDED_BACK: Mutex<Option<Instant>> = Mutex::new(None);

/// The keyboard is going back to the app you were in.
pub fn hand_back() {
    *HANDED_BACK.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
}

/// You asked for one of Eavesy's own windows after all.
pub fn take() {
    *HANDED_BACK.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn handing_back() -> bool {
    HANDED_BACK.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|at| at.elapsed() < HAND_BACK)
}

extern "C" fn unless_handing_back(_: &Object, _: Sel) -> BOOL {
    if handing_back() { NO } else { YES }
}

extern "C" fn while_typing(_: &Object, _: Sel) -> BOOL {
    if crate::agents::card::has_keys() { YES } else { NO }
}

/// Keeps the keyboard from landing on this panel during a hand-back.
pub fn guard(panel: &RawNSPanel) {
    set_rule(panel, "EavesyPanel", unless_handing_back);
}

/// Lets the reply card have the keyboard only while you type in it. Otherwise a
/// click on one of its buttons takes it from the app you're in.
pub fn guard_card(panel: &RawNSPanel) {
    set_rule(panel, "EavesyReplyCard", while_typing);
}

#[allow(unexpected_cfgs)]
fn set_rule(panel: &RawNSPanel, name: &str, rule: extern "C" fn(&Object, Sel) -> BOOL) {
    let class = Class::get(name).or_else(|| {
        let mut class = ClassDecl::new(name, Class::get("RawNSPanel")?)?;
        unsafe { class.add_method(sel!(canBecomeKeyWindow), rule) };
        Some(class.register())
    });
    let Some(class) = class else { return };
    // The same swap tauri-nspanel makes to turn the window into its panel; the
    // new class adds no storage.
    unsafe { object_setClass(std::ptr::from_ref(panel) as id, std::ptr::from_ref(class) as id) };
}
