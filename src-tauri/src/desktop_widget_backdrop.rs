//! Wallpaper textures for the desktop cards. Windows supplies the current picture, desktop
//! colour and placement. Cache one rendered background per screen; dragging only changes the
//! area the card samples from that background.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{interpolate_bilinear, resize, FilterType};
use image::{ImageReader, Limits, Rgb, RgbImage, RgbaImage};
use serde::Serialize;
use tauri::WebviewWindow;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::{GetSysColor, COLOR_DESKTOP};
use windows::Win32::UI::Shell::{
    DESKTOP_WALLPAPER_POSITION, DWPOS_CENTER, DWPOS_FILL, DWPOS_FIT, DWPOS_SPAN, DWPOS_STRETCH,
    DWPOS_TILE,
};

const CHECK_EVERY: Duration = Duration::from_secs(3);
const MAX_TEXTURE_EDGE: u32 = 1280;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Bounds {
    fn from_rect(rect: RECT) -> Option<Self> {
        let width = rect.right.checked_sub(rect.left)?;
        let height = rect.bottom.checked_sub(rect.top)?;
        (width > 0 && height > 0).then_some(Self {
            x: rect.left,
            y: rect.top,
            width: width as u32,
            height: height as u32,
        })
    }

    fn union(self, other: Self) -> Self {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let right = (i64::from(self.x) + i64::from(self.width))
            .max(i64::from(other.x) + i64::from(other.width));
        let bottom = (i64::from(self.y) + i64::from(self.height))
            .max(i64::from(other.y) + i64::from(other.height));
        Self {
            x,
            y,
            width: (right - i64::from(x)) as u32,
            height: (bottom - i64::from(y)) as u32,
        }
    }
}

#[derive(Serialize)]
struct Origin {
    x: i32,
    y: i32,
}

#[derive(Serialize)]
pub struct Backdrop {
    key: String,
    image: Option<String>,
    monitor: Bounds,
    window: Origin,
}

#[derive(Clone, PartialEq, Eq)]
struct Picture {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
}

impl Picture {
    fn local(path: PathBuf) -> Option<Self> {
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.len() > MAX_FILE_BYTES || crate::wallpaper::cloud_only(&meta) {
            return None;
        }
        Some(Self {
            path,
            len: meta.len(),
            modified: meta.modified().ok(),
        })
    }
}

#[derive(PartialEq, Eq)]
struct Input {
    placement: DESKTOP_WALLPAPER_POSITION,
    canvas: Bounds,
    colour: [u8; 3],
    picture: Option<Picture>,
}

struct Frame {
    input: Input,
    key: String,
    image: String,
}

#[derive(Default)]
struct Cache {
    checked_at: Option<Instant>,
    sources: HashMap<Bounds, Input>,
    frames: HashMap<Bounds, Frame>,
    sequence: u64,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache::default()));

impl Cache {
    fn update_sources(&mut self, monitor: Bounds) {
        // A just-attached screen is read after the current interval, alongside slideshow or
        // wallpaper changes. Several cards polling together still only query Windows once.
        if self.checked_at.is_some_and(|at| at.elapsed() < CHECK_EVERY) {
            return;
        }
        self.checked_at = Some(Instant::now());
        let Ok(source) = crate::wallpaper::backdrop_sources() else {
            // A shell restart can make the COM call fail briefly. Keep the last good textures.
            return;
        };
        let monitors = source
            .monitors
            .into_iter()
            .filter_map(|(rect, path)| Some((Bounds::from_rect(rect)?, path)))
            .collect::<Vec<_>>();
        let span = monitors
            .iter()
            .map(|(bounds, _)| *bounds)
            .reduce(Bounds::union)
            .unwrap_or(monitor);
        self.sources = monitors
            .into_iter()
            .map(|(bounds, path)| {
                (
                    bounds,
                    Input {
                        placement: source.placement,
                        canvas: if source.placement == DWPOS_SPAN {
                            span
                        } else {
                            bounds
                        },
                        colour: source.colour,
                        picture: Picture::local(path),
                    },
                )
            })
            .collect();
        self.frames
            .retain(|bounds, _| *bounds == monitor || self.sources.contains_key(bounds));
    }

    fn frame(
        &mut self,
        bounds: Bounds,
        known: Option<&str>,
    ) -> Result<(String, Option<String>), String> {
        self.update_sources(bounds);
        let fallback = Input {
            placement: DWPOS_FILL,
            canvas: bounds,
            colour: system_desktop_colour(),
            picture: None,
        };
        let input = self.sources.get(&bounds).unwrap_or(&fallback);
        if let Some(frame) = self
            .frames
            .get(&bounds)
            .filter(|frame| &frame.input == input)
        {
            return Ok((
                frame.key.clone(),
                (known != Some(&frame.key)).then(|| frame.image.clone()),
            ));
        }

        let image = data_url(input, bounds)?;
        self.sequence += 1;
        let key = self.sequence.to_string();
        self.frames.insert(
            bounds,
            Frame {
                input: Input {
                    placement: input.placement,
                    canvas: input.canvas,
                    colour: input.colour,
                    picture: input.picture.clone(),
                },
                image: image.clone(),
                key: key.clone(),
            },
        );
        Ok((key, Some(image)))
    }
}

fn system_desktop_colour() -> [u8; 3] {
    // COLORREF is 0x00BBGGRR.
    let colour = unsafe { GetSysColor(COLOR_DESKTOP) };
    [colour as u8, (colour >> 8) as u8, (colour >> 16) as u8]
}

/// The only picture a card can request is the wallpaper currently behind that native window.
#[tauri::command]
pub async fn desktop_widget_backdrop(
    window: WebviewWindow,
    known: Option<String>,
) -> Result<Backdrop, String> {
    if !window.label().starts_with("desktop-widget-") {
        return Err("not-allowed".to_owned());
    }
    let screen = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("widget-monitor-missing")?;
    let position = screen.position();
    let size = screen.size();
    let monitor = Bounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    };
    if monitor.width == 0 || monitor.height == 0 {
        return Err("widget-monitor-empty".to_owned());
    }
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut cache = CACHE.lock().map_err(|_| "widget-backdrop-cache")?;
        let (key, image) = cache.frame(monitor, known.as_deref())?;
        Ok(Backdrop {
            key,
            image,
            monitor,
            window: Origin { x: pos.x, y: pos.y },
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Image placement in the virtual desktop's physical coordinates.
struct Projection {
    left: f64,
    top: f64,
    width: f64,
    height: f64,
    tiled: bool,
}

impl Projection {
    fn new(canvas: Bounds, image_size: (u32, u32), placement: DESKTOP_WALLPAPER_POSITION) -> Self {
        let (w, h) = (f64::from(canvas.width), f64::from(canvas.height));
        let (iw, ih) = (f64::from(image_size.0), f64::from(image_size.1));
        let (width, height) = match placement {
            DWPOS_CENTER | DWPOS_TILE => (iw, ih),
            DWPOS_STRETCH => (w, h),
            _ => {
                let scale = if placement == DWPOS_FIT {
                    (w / iw).min(h / ih)
                } else {
                    // Fill and Span both fill their canvas. Span's canvas covers all the monitors.
                    (w / iw).max(h / ih)
                };
                (iw * scale, ih * scale)
            }
        };
        let tiled = placement == DWPOS_TILE;
        let (offset_x, offset_y) = if tiled {
            (0.0, 0.0)
        } else {
            ((w - width) * 0.5, (h - height) * 0.5)
        };
        Self {
            left: f64::from(canvas.x) + offset_x,
            top: f64::from(canvas.y) + offset_y,
            width,
            height,
            tiled,
        }
    }

    fn sample_at(&self, x: f64, y: f64) -> Option<(f64, f64)> {
        let (u, v) = ((x - self.left) / self.width, (y - self.top) / self.height);
        if self.tiled {
            Some((u.rem_euclid(1.0), v.rem_euclid(1.0)))
        } else {
            ((0.0..1.0).contains(&u) && (0.0..1.0).contains(&v)).then_some((u, v))
        }
    }
}

fn load(path: &Path) -> Option<RgbaImage> {
    let mut reader = ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?.into_rgba8();
    (image.width() > 0 && image.height() > 0).then_some(image)
}

fn compose(input: &Input, screen: Bounds, source: RgbaImage) -> RgbImage {
    let projection = Projection::new(input.canvas, source.dimensions(), input.placement);
    let scale = f64::from(MAX_TEXTURE_EDGE)
        / f64::from(screen.width.max(screen.height)).max(f64::from(MAX_TEXTURE_EDGE));
    let (width, height) = (
        (f64::from(screen.width) * scale).round().max(1.0) as u32,
        (f64::from(screen.height) * scale).round().max(1.0) as u32,
    );

    // Prefilter large pictures to the resolution at which they are sampled. The projection
    // stays based on the original image dimensions, including for Centre and Tile.
    let sample_w = (projection.width * scale).ceil().max(1.0) as u32;
    let sample_h = (projection.height * scale).ceil().max(1.0) as u32;
    let source = if sample_w < source.width() && sample_h < source.height() {
        resize(&source, sample_w, sample_h, FilterType::Triangle)
    } else {
        source
    };
    let (step_x, step_y) = (
        f64::from(screen.width) / f64::from(width),
        f64::from(screen.height) / f64::from(height),
    );
    RgbImage::from_fn(width, height, |x, y| {
        let world_x = f64::from(screen.x) + (f64::from(x) + 0.5) * step_x;
        let world_y = f64::from(screen.y) + (f64::from(y) + 0.5) * step_y;
        let Some((u, v)) = projection.sample_at(world_x, world_y) else {
            return Rgb(input.colour);
        };
        let tx = (u * f64::from(source.width()) - 0.5).clamp(0.0, f64::from(source.width() - 1));
        let ty = (v * f64::from(source.height()) - 0.5).clamp(0.0, f64::from(source.height() - 1));
        let [r, g, b, a] = interpolate_bilinear(&source, tx as f32, ty as f32)
            .unwrap_or(image::Rgba([0, 0, 0, 0]))
            .0;
        if a == 255 {
            return Rgb([r, g, b]);
        }
        let opacity = u16::from(a);
        let blend = |component: u8, background: u8| {
            ((u16::from(component) * opacity + u16::from(background) * (255 - opacity)) / 255) as u8
        };
        Rgb([
            blend(r, input.colour[0]),
            blend(g, input.colour[1]),
            blend(b, input.colour[2]),
        ])
    })
}

fn data_url(input: &Input, screen: Bounds) -> Result<String, String> {
    let image = input
        .picture
        .as_ref()
        .and_then(|pic| load(&pic.path))
        .map_or_else(
            || RgbImage::from_pixel(1, 1, Rgb(input.colour)),
            |source| compose(input, screen, source),
        );
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 83)
        .encode_image(&image)
        .map_err(|_| "widget-backdrop-encode".to_owned())?;
    Ok(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(jpeg)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_uses_the_desktop_colour_outside_the_centered_wallpaper() {
        let screen = Bounds {
            x: -100,
            y: 50,
            width: 100,
            height: 100,
        };
        let input = Input {
            placement: DWPOS_FIT,
            canvas: screen,
            colour: [10, 20, 30],
            picture: None,
        };
        let source = RgbaImage::from_pixel(200, 100, image::Rgba([100, 110, 120, 255]));
        let backdrop = compose(&input, screen, source);
        assert_eq!(backdrop.get_pixel(50, 15).0, [10, 20, 30]);
        assert_eq!(backdrop.get_pixel(50, 50).0, [100, 110, 120]);
        assert_eq!(backdrop.get_pixel(50, 80).0, [10, 20, 30]);
    }

    #[test]
    fn span_projects_both_monitors_into_one_wallpaper() {
        let left = Bounds {
            x: -100,
            y: 0,
            width: 100,
            height: 100,
        };
        let right = Bounds {
            x: 0,
            y: 0,
            width: 100,
            height: 100,
        };
        let canvas = left.union(right);
        let projection = Projection::new(canvas, (200, 100), DWPOS_SPAN);
        assert_eq!(projection.sample_at(-50.0, 50.0), Some((0.25, 0.5)));
        assert_eq!(projection.sample_at(50.0, 50.0), Some((0.75, 0.5)));
    }
}
