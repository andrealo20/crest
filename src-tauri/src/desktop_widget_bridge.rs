use serde::{Deserialize, Serialize};
use tauri::{Emitter, EventTarget, WebviewWindow};

const ACTION: &str = "desktop-widget://action";
const RESULT: &str = "desktop-widget://result";

fn widget_id(label: &str) -> Option<&str> {
    let id = label.strip_prefix("desktop-widget-")?;
    crate::desktop_widgets::widget_kind(id).map(|_| id)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WidgetAction {
    OpenTool { tool: String },
    Settings,
    Remove,
    Resize { size: String },
}

impl WidgetAction {
    fn allowed(&self, widget: &str) -> bool {
        match self {
            Self::Settings | Self::Remove => true,
            Self::Resize { size } => widget == "clock" && matches!(size.as_str(), "s" | "m"),
            Self::OpenTool { tool } => widget == "clock" && tool == "clocks",
        }
    }
}

#[derive(Clone, Serialize)]
struct Work<'a> {
    from: &'a str,
    request: &'a str,
    action: WidgetAction,
}

#[derive(Clone, Serialize)]
struct Reply<'a> {
    request: &'a str,
    error: Option<String>,
}

#[tauri::command]
pub async fn desktop_widget_hello(window: WebviewWindow) -> Result<(), String> {
    let id = widget_id(window.label()).ok_or("not-allowed")?;
    crate::desktop_widgets::visibility_seed(id).await;
    window.emit_to(EventTarget::webview_window("notch"), &format!("desktop-widget://hello-{id}"), ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn desktop_widget_action(window: WebviewWindow, request: String, action: WidgetAction) -> Result<(), String> {
    let from = window.label();
    let id = widget_id(from).ok_or("not-allowed")?;
    let kind = crate::desktop_widgets::widget_kind(id).ok_or("not-allowed")?;
    if request.len() != 36 || !action.allowed(kind) {
        return Err("not-allowed".into());
    }
    window.emit_to(EventTarget::webview_window("notch"), ACTION, Work { from, request: &request, action })
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn desktop_widget_reply(window: WebviewWindow, to: String, request: String, error: Option<String>) -> Result<(), String> {
    if window.label() != "notch" || widget_id(&to).is_none() {
        return Err("not-allowed".into());
    }
    window.emit_to(EventTarget::webview_window(to), RESULT, Reply { request: &request, error })
        .map_err(|error| error.to_string())
}
