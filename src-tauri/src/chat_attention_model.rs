use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum ChatApp {
    Wechat,
    Qq,
}

impl ChatApp {
    pub(super) const ALL: [Self; 2] = [Self::Wechat, Self::Qq];

    pub(super) fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|app| app.key() == key)
    }

    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Wechat => "wechat",
            Self::Qq => "qq",
        }
    }

    pub(super) fn from_exe(name: &str) -> Option<Self> {
        if name.eq_ignore_ascii_case("weixin.exe") || name.eq_ignore_ascii_case("wechat.exe") {
            Some(Self::Wechat)
        } else if name.eq_ignore_ascii_case("qq.exe") {
            Some(Self::Qq)
        } else {
            None
        }
    }

    pub(super) fn matches_product(self, name: &str) -> bool {
        let name = name.trim();
        match self {
            Self::Wechat => {
                name.eq_ignore_ascii_case("weixin")
                    || name.eq_ignore_ascii_case("wechat")
                    || name == "微信"
            }
            Self::Qq => {
                name.eq_ignore_ascii_case("qq")
                    || name.eq_ignore_ascii_case("tencent qq")
                    || name == "腾讯QQ"
            }
        }
    }
}

pub(super) fn wechat_main(class: &str, title: &str, width: i32, height: i32) -> bool {
    if matches!(
        class,
        "WeChatMainWndForPC" | "WeixinMainWndForPC" | "mmui::MainWindow"
    ) {
        return true;
    }
    // Current Weixin uses the same Qt class for its main window and the much smaller sign-in window.
    let qt = class
        .strip_prefix("Qt")
        .and_then(|part| part.strip_suffix("QWindowIcon"));
    qt.is_some_and(|version| !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()))
        && ChatApp::Wechat.matches_product(title)
        && width >= 500
        && height >= 350
}

#[derive(Default)]
pub(super) struct FlashBursts([Option<Instant>; 2]);

impl FlashBursts {
    /// The shell can deliver more flashes during the same request for attention. A quiet period starts a new burst.
    pub(super) fn first(&mut self, app: ChatApp, now: Instant) -> bool {
        let at = self.0[app as usize].replace(now);
        at.is_none_or(|last| now.saturating_duration_since(last) >= Duration::from_millis(2500))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_flash_burst_belongs_to_one_client_and_ends_after_a_quiet_gap() {
        let mut bursts = FlashBursts::default();
        let at = Instant::now();
        assert!(bursts.first(ChatApp::Wechat, at));
        assert!(bursts.first(ChatApp::Qq, at));
        assert!(!bursts.first(ChatApp::Wechat, at + Duration::from_secs(1)));
        assert!(!bursts.first(ChatApp::Wechat, at + Duration::from_secs(3)));
        assert!(bursts.first(ChatApp::Wechat, at + Duration::from_secs(6)));
    }

    #[test]
    fn ignore_lookalike_apps_and_do_not_restore_a_small_sign_in_window() {
        assert_eq!(ChatApp::from_exe("Weixin.EXE"), Some(ChatApp::Wechat));
        assert_eq!(ChatApp::from_exe("QQMusic.exe"), None);
        assert!(!ChatApp::Qq.matches_product("QQ Music"));
        assert!(!wechat_main("Qt6QWindowIcon", "WeChat", 310, 400));
        assert!(!wechat_main("Qt6QWindowIcon", "Other", 900, 620));
        assert!(wechat_main("Qt6QWindowIcon", "微信", 900, 620));
    }
}
