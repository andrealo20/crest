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
    Note { expected: String, value: String },
    ToggleTodo { id: String, done: bool },
    AddTodo { project: String, value: String, due: Option<i64>, color: Option<TodoColor>, starred: bool },
    RenameTodo { id: String, value: String },
    StarTodo { id: String, starred: bool },
    ColorTodo { id: String, color: Option<TodoColor> },
    ScheduleTodo { id: String, due: Option<i64> },
    SnoozeTodo { id: String },
    MoveTodo { id: String, project: String },
    RemoveTodo { id: String },
    ClearDone { project: String },
    SelectProject { project: String },
    AddProject { value: String },
    RenameProject { project: String, value: String },
    RemoveProject { project: String },
    Media { action: MediaAction },
    Seek { position: f64, #[serde(rename = "appId")] app_id: String, title: String },
    OpenTool { tool: String },
    Settings,
    Remove,
    Resize { size: String },
    Rename { title: String },
    Collect { paths: Vec<String> },
    Reorder { paths: Vec<String> },
    ReleaseItem { path: String },
    OpenItem { path: String },
    DropItem { path: String },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TodoColor {
    Red,
    Orange,
    Yellow,
    Green,
    Blue,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaAction {
    Previous,
    Toggle,
    Next,
}

impl WidgetAction {
    fn allowed(&self, widget: &str) -> bool {
        let can_edit = matches!(widget, "reminders" | "calendar");
        let valid_id = |id: &str| !id.is_empty() && id.len() <= 128;
        let valid_text = |s: &str| !s.trim().is_empty() && s.len() <= 16384;
        let valid_due = |due: &Option<i64>| due.is_none_or(|t| (0..=8_640_000_000_000_000).contains(&t));
        match self {
            Self::Note { .. } => widget == "notes",
            Self::ToggleTodo { id, .. } | Self::StarTodo { id, .. } | Self::ColorTodo { id, .. }
            | Self::SnoozeTodo { id } | Self::RemoveTodo { id } => can_edit && valid_id(id),
            Self::MoveTodo { id, project } => widget == "reminders" && valid_id(id) && valid_id(project),
            Self::ScheduleTodo { id, due } => can_edit && valid_id(id) && valid_due(due),
            Self::RenameTodo { id, value } => can_edit && valid_id(id) && valid_text(value),
            Self::AddTodo { project, value, due, .. } =>
                widget == "reminders" && valid_id(project) && valid_text(value) && valid_due(due),
            Self::ClearDone { project } | Self::SelectProject { project } | Self::RemoveProject { project } =>
                widget == "reminders" && valid_id(project),
            Self::AddProject { value } => widget == "reminders" && valid_text(value),
            Self::RenameProject { project, value } => widget == "reminders" && valid_id(project) && valid_text(value),
            Self::Media { .. } => widget == "music",
            Self::Seek { position, .. } => widget == "music" && position.is_finite(),
            Self::Settings | Self::Remove => true,
            Self::Resize { size } => match widget {
                "folder" | "calendar" | "weather" => matches!(size.as_str(), "s" | "m" | "l"),
                "clock" => matches!(size.as_str(), "s" | "m"),
                "system" | "notes" | "photos" | "reminders" => matches!(size.as_str(), "m" | "l"),
                _ => false,
            },
            Self::OpenItem { .. } | Self::DropItem { .. } | Self::ReleaseItem { .. } => widget == "folder",
            Self::Rename { title } => widget == "folder" && title.chars().count() <= 64,
            Self::Collect { paths } | Self::Reorder { paths } => widget == "folder" && paths.iter().all(|p| std::path::Path::new(p).is_absolute() && !p.contains('\0')),
            Self::OpenTool { tool } => matches!(
                (widget, tool.as_str()),
                ("clock", "clocks") | ("calendar", "calendar") | ("weather", "weather")
                    | ("music", "media") | ("system", "system") | ("notes", "notes")
                    | ("photos", "wallpapers") | ("reminders", "todos")
            ),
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
