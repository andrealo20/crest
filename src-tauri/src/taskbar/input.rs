//! The bar's input language (Windows only): the keyboard layout of the window in front, as Windows' indicator by the tray
//! writes it, with the input method's name from Windows' text services (TSF). Read again when the front changes and on the
//! shell hook's `HSHELL_LANGUAGE` (tasks.rs), and by `watch`, as Windows sends no `HSHELL_LANGUAGE` for many apps' switches.
//! The button switches the app's layout itself (`next`): Win+Space went to the bar, which the click had brought to the front.

use std::sync::{Mutex, Once};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use windows::core::{Interface, PCWSTR};
use windows::Win32::Globalization::{GetLocaleInfoEx, LCIDToLocaleName, LOCALE_SISO3166CTRYNAME, LOCALE_SISO639LANGNAME2};
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyboardLayout, GetKeyboardLayoutList, HKL};
use windows::Win32::UI::TextServices::{
    CLSID_TF_InputProcessorProfiles, ITfInputProcessorProfileMgr, ITfInputProcessorProfiles, GUID_TFCAT_TIP_KEYBOARD, TF_INPUTPROCESSORPROFILE,
    TF_PROFILETYPE_INPUTPROCESSOR,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, PostMessageW, GUITHREADINFO, WM_INPUTLANGCHANGEREQUEST,
};

use super::{bar, tasks};

/// "ITA" over "IT", and the input method's name where it is more than a keyboard layout: Microsoft Pinyin, WeChat Input, Rime
/// and Sogou all share one zh-CN layout (#99).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct InputLang {
    lang: String,
    region: String,
    method: Option<String>,
}

/// The last one the bar has: sent by `changed`, or read by the page itself (`taskbar_input`).
static LAST: Mutex<Option<InputLang>> = Mutex::new(None);

/// The parts as the indicator writes them: upper case, without spaces around.
fn label(iso639_3: &str, iso3166: &str) -> InputLang {
    InputLang { lang: iso639_3.trim().to_uppercase(), region: iso3166.trim().to_uppercase(), method: None }
}

/// One field of locale `name` (NUL ended); empty when Windows has none.
fn info(name: &[u16], kind: u32) -> String {
    let mut buf = [0u16; 16];
    let n = unsafe { GetLocaleInfoEx(PCWSTR(name.as_ptr()), kind, Some(&mut buf)) };
    String::from_utf16_lossy(&buf[..(n.max(1) as usize - 1).min(buf.len())])
}

/// Whether Windows shows its indicator: with more than one keyboard layout, or with a Chinese, Japanese or Korean one, whose
/// input methods all share one layout (Microsoft Pinyin, WeChat and the rest are one zh-CN layout, #99).
fn shown(layouts: i32, langid: u32) -> bool {
    // The primary language: LANG_CHINESE, LANG_JAPANESE, LANG_KOREAN.
    layouts >= 2 || (layouts == 1 && matches!(langid & 0x3ff, 0x04 | 0x11 | 0x12))
}

/// Whether TSF's active profile names the input method of the window in front: an input processor, not a keyboard layout, of the
/// same language. TSF answers for the thread that asks, which follows the user's choice unless each app window keeps its own.
fn names_front(kind: u32, profile_lang: u16, front_lang: u32) -> bool {
    kind == TF_PROFILETYPE_INPUTPROCESSOR && u32::from(profile_lang) == front_lang
}

/// The active input method's name as Windows' switcher lists it ("Microsoft Pinyin", "微信输入法"); None for a plain keyboard
/// layout, or another language than `front_lang`. The thread needs COM, which the hook thread and the main thread have.
fn method(front_lang: u32) -> Option<String> {
    unsafe {
        let mgr: ITfInputProcessorProfileMgr = CoCreateInstance(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER).ok()?;
        let mut p = TF_INPUTPROCESSORPROFILE::default();
        mgr.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut p).ok()?;
        if !names_front(p.dwProfileType, p.langid, front_lang) {
            return None;
        }
        let name = mgr.cast::<ITfInputProcessorProfiles>().ok()?.GetLanguageProfileDescription(&p.clsid, p.langid, &p.guidProfile).ok()?;
        Some(name.to_string().trim().to_owned()).filter(|n| !n.is_empty())
    }
}

/// The app the bar's language is about: the window in front, or the app before the bar when a click on a bar took
/// the front (tasks.rs keeps it), so the button never shows or switches the bar's own layout.
fn front() -> HWND {
    let kept = tasks::front();
    if kept.is_invalid() { unsafe { GetForegroundWindow() } } else { kept }
}

/// The thread whose layout the user types with in `window`: the one with the keyboard focus, as a console's host or a browser
/// may have it on another thread than the top window's.
fn focus_thread(window: HWND) -> u32 {
    let tid = unsafe { GetWindowThreadProcessId(window, None) };
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    if tid != 0 && unsafe { GetGUIThreadInfo(tid, &mut info) }.is_ok() && !info.hwndFocus.is_invalid() {
        let focus = unsafe { GetWindowThreadProcessId(info.hwndFocus, None) };
        if focus != 0 {
            return focus;
        }
    }
    tid
}

fn layout(tid: u32) -> HKL {
    unsafe { GetKeyboardLayout(tid) }
}

/// The layout after `now` in Windows' list, round; None with fewer than two.
fn after(list: &[HKL], now: HKL) -> Option<HKL> {
    if list.len() < 2 {
        return None;
    }
    let at = list.iter().position(|h| *h == now).map_or(0, |i| i + 1);
    Some(list[at % list.len()])
}

/// The button: the app's next keyboard layout, asked of its focused window as the language bar asks, then the keyboard
/// back to the app (tasks.rs `release`). Win+Space went to the bar, which a click on it had brought to the front.
pub(crate) fn next() {
    let window = front();
    let tid = focus_thread(window);
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    let target = if unsafe { GetGUIThreadInfo(tid, &mut info) }.is_ok() && !info.hwndFocus.is_invalid() { info.hwndFocus } else { window };
    let n = unsafe { GetKeyboardLayoutList(None) }.max(0) as usize;
    let mut list = vec![HKL::default(); n];
    let got = unsafe { GetKeyboardLayoutList(Some(&mut list)) }.max(0) as usize;
    list.truncate(got);
    if let Some(hkl) = after(&list, layout(tid)) {
        let _ = unsafe { PostMessageW(Some(target), WM_INPUTLANGCHANGEREQUEST, WPARAM(0), LPARAM(hkl.0 as isize)) };
    }
    let _ = tasks::release();
    // The app switches as it reads the message; `watch`, started by the bar's page, sees it.
}

/// The layout of the app in front, read five times a second, and the bar told when it changed. Windows sends the shell
/// hook's `HSHELL_LANGUAGE` for few apps, so without this the button followed a switch only when the front changed. Cheap: one
/// layout read; TSF and the locale only on a change (`changed`).
pub(crate) fn watch(app: &AppHandle) {
    static STARTED: Once = Once::new();
    STARTED.call_once(|| {
        let app = app.clone();
        let _ = std::thread::Builder::new().name("crest-input-watch".into()).spawn(move || {
            // TSF (`method`) wants COM on the thread that asks.
            let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            let mut seen = (HWND::default(), HKL::default());
            loop {
                std::thread::sleep(Duration::from_millis(200));
                let window = front();
                let now = (window, layout(focus_thread(window)));
                if now != seen {
                    seen = now;
                    changed(&app);
                }
            }
        });
    });
}

/// The foreground window's keyboard layout as Windows' indicator writes it: "ITA" over "IT"; None where Windows shows no
/// indicator (`shown`), or when the layout has no locale.
pub(crate) fn current() -> Option<InputLang> {
    // The low word is the language id, which is the locale id with the default sort.
    let langid = layout(focus_thread(front())).0 as usize as u32 & 0xffff;
    if !shown(unsafe { GetKeyboardLayoutList(None) }, langid) {
        return None;
    }
    let mut name = [0u16; 85];
    if unsafe { LCIDToLocaleName(langid, Some(&mut name), 0) } == 0 {
        return None;
    }
    let lang = label(&info(&name, LOCALE_SISO639LANGNAME2), &info(&name, LOCALE_SISO3166CTRYNAME));
    (!lang.lang.is_empty()).then(|| InputLang { method: method(langid), ..lang })
}

/// The input language for the bar's page as it starts; it follows `taskbar://input` after.
#[tauri::command]
pub fn taskbar_input(app: AppHandle) -> Option<InputLang> {
    watch(&app);
    let now = current();
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = now.clone();
    now
}

/// The front or the layout changed (tasks.rs): the primary bar hears the input language when it is another. Only the primary
/// bar draws it, as Windows draws it by the main taskbar's tray.
pub(super) fn changed(app: &AppHandle) {
    let now = current();
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if *last != now {
        *last = now.clone();
        let _ = app.emit_to(bar::LABEL, "taskbar://input", now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_label_is_upper_case_and_trimmed() {
        assert_eq!(label("ita", "it"), InputLang { lang: "ITA".into(), region: "IT".into(), method: None });
        assert_eq!(label(" eng ", "gb"), InputLang { lang: "ENG".into(), region: "GB".into(), method: None });
    }

    #[test]
    fn shown_with_two_layouts_or_with_a_chinese_japanese_or_korean_one() {
        // Italian alone: Windows shows no indicator; with English as well, it does.
        assert!(!shown(1, 0x0410));
        assert!(shown(2, 0x0410));
        // Every Chinese input method shares one layout (#99): Windows still shows its indicator, as for Japanese and Korean.
        for langid in [0x0804, 0x0404, 0x0c04, 0x0411, 0x0412] {
            assert!(shown(1, langid), "{langid:#06x}");
        }
        assert!(!shown(0, 0x0409));
    }

    #[test]
    fn the_next_layout_goes_round_the_list() {
        let (ru, en, uk) = (HKL(0x0419_0419 as _), HKL(0x0409_0409 as _), HKL(0x0422_0422 as _));
        assert_eq!(after(&[ru, en, uk], ru), Some(en));
        assert_eq!(after(&[ru, en, uk], uk), Some(ru));
        // A layout not in the list (a console's) starts the list again; one layout has no other.
        assert_eq!(after(&[ru, en], HKL(0x0411_0411 as _)), Some(ru));
        assert_eq!(after(&[ru], ru), None);
    }

    #[test]
    fn empty_parts_give_empty_strings() {
        assert_eq!(label("", ""), InputLang { lang: String::new(), region: String::new(), method: None });
    }

    #[test]
    fn a_locale_gives_its_iso_names() {
        let name: Vec<u16> = "it-IT\0".encode_utf16().collect();
        assert_eq!(label(&info(&name, LOCALE_SISO639LANGNAME2), &info(&name, LOCALE_SISO3166CTRYNAME)), label("ita", "it"));
    }

    #[test]
    fn only_an_input_processor_of_the_front_language_is_named() {
        use windows::Win32::UI::TextServices::TF_PROFILETYPE_KEYBOARDLAYOUT;
        assert!(names_front(TF_PROFILETYPE_INPUTPROCESSOR, 0x0804, 0x0804));
        // A plain layout has no input method of its own; a Chinese one while the front types English belongs to another thread.
        assert!(!names_front(TF_PROFILETYPE_KEYBOARDLAYOUT, 0x0809, 0x0809));
        assert!(!names_front(TF_PROFILETYPE_INPUTPROCESSOR, 0x0804, 0x0409));
    }

    #[test]
    fn tsf_answers_on_this_pc() {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let langid = unsafe { GetKeyboardLayout(0) }.0 as usize as u32 & 0xffff;
        // Whatever this PC has: a keyboard layout gives None, an input method its name. It must not fail either way.
        let mut p = TF_INPUTPROCESSORPROFILE::default();
        let active = unsafe { CoCreateInstance::<_, ITfInputProcessorProfileMgr>(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER) }
            .and_then(|mgr| unsafe { mgr.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut p) });
        println!("langid {langid:#06x}: {active:?}, type {} lang {:#06x}, method {:?}", p.dwProfileType, p.langid, method(langid));
    }
}
