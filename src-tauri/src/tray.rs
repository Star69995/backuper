//! System tray icon and its menu.

use crate::core::Core;
use crate::model::RunStatus;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::image::Image;
use tauri::{AppHandle, Manager, Wry};

const TRAY_ID: &str = "main";

pub struct TrayItems {
    pause: CheckMenuItem<Wry>,
    /// The badge the tray icon shows now (a `Badge` as u8), so the icon is only replaced when it changes.
    badged: AtomicU8,
    /// The frames of the "backing up" badge (a turning arc), drawn once.
    running_frames: Vec<Image<'static>>,
}

/// The dot on the tray icon. A backup in progress wins (the tooltip still lists errors and
/// warnings); otherwise the worst status: it shows the most important thing that needs a look.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Badge {
    None = 0,
    /// Orange "!": a task's last run finished with warnings.
    Warning = 1,
    /// Red "!": a task's last run failed.
    Error = 2,
    /// Green dot with a turning white arc: a backup is running (animated by `animate`).
    Running = 3,
}

impl Badge {
    fn from_u8(n: u8) -> Badge {
        match n {
            1 => Badge::Warning,
            2 => Badge::Error,
            3 => Badge::Running,
            _ => Badge::None,
        }
    }
}

const RUNNING_FRAMES: usize = 12;
const FRAME_TIME: Duration = Duration::from_millis(110);

/// The app icon's pixels, to draw a badge on.
struct Canvas {
    px: Vec<u8>,
    w: i32,
    h: i32,
}

impl Canvas {
    fn of(base: &Image<'_>) -> Canvas {
        Canvas { px: base.rgba().to_vec(), w: base.width() as i32, h: base.height() as i32 }
    }

    fn size(&self) -> f32 {
        self.w.min(self.h) as f32
    }

    /// Paints color `c` with opacity `a` over the pixel (source-over).
    fn put(&mut self, x: i32, y: i32, c: [u8; 3], a: f32) {
        if x < 0 || y < 0 || x >= self.w || y >= self.h || a <= 0.0 {
            return;
        }
        let a = a.min(1.0);
        let i = ((y * self.w + x) * 4) as usize;
        let px = &mut self.px;
        let old_a = px[i + 3] as f32 / 255.0;
        let out_a = a + old_a * (1.0 - a);
        for k in 0..3 {
            let v = (c[k] as f32 * a + px[i + k] as f32 * old_a * (1.0 - a)) / out_a.max(0.001);
            px[i + k] = v.round() as u8;
        }
        px[i + 3] = (out_a * 255.0).round() as u8;
    }

    /// A filled dot of radius `r` with a white ring in the bottom-right corner; returns its center.
    fn dot(&mut self, r: f32, color: [u8; 3]) -> (f32, f32) {
        let size = self.size();
        let (cx, cy) = (self.w as f32 - r - size * 0.02, self.h as f32 - r - size * 0.02);
        for y in 0..self.h {
            for x in 0..self.w {
                let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
                // White ring, then the fill (1px soft edge).
                self.put(x, y, [255, 255, 255], (r + 1.0 - d).clamp(0.0, 1.0));
                self.put(x, y, color, (r - size * 0.05 + 1.0 - d).clamp(0.0, 1.0));
            }
        }
        (cx, cy)
    }

    fn image(self) -> Image<'static> {
        Image::new_owned(self.px, self.w as u32, self.h as u32)
    }
}

/// The app icon with a colored dot with a white "!" in its bottom-right corner.
fn badge_icon(base: &Image<'_>, badge: Badge) -> Image<'static> {
    let color = match badge {
        Badge::Error => [220, 38, 38],
        _ => [234, 138, 0],
    };
    let mut c = Canvas::of(base);
    let size = c.size();
    let r = size * 0.26;
    let (cx, cy) = c.dot(r, color);
    // The "!": a bar and a dot.
    let half = (size * 0.045).max(0.8);
    let bar = (cy - r * 0.60, cy + r * 0.0);
    let dot = (cy + r * 0.45, half * 1.0);
    for y in 0..c.h {
        for x in 0..c.w {
            let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
            let in_bar = (fx - cx).abs() <= half && fy >= bar.0 && fy <= bar.1;
            let in_dot = ((fx - cx).powi(2) + (fy - dot.0).powi(2)).sqrt() <= dot.1;
            if in_bar || in_dot {
                c.put(x, y, [255, 255, 255], 1.0);
            }
        }
    }
    c.image()
}

/// Frame `frame` of the "backing up" badge: a green dot (the app icon is blue) with a white 270° arc, turned clockwise
/// by `frame / RUNNING_FRAMES` of a full turn. Slightly bigger than the "!" dots, so the motion
/// can be seen at the tray's 16px.
fn running_icon(base: &Image<'_>, frame: usize) -> Image<'static> {
    let mut c = Canvas::of(base);
    let size = c.size();
    let r = size * 0.30;
    let (cx, cy) = c.dot(r, [22, 163, 74]);
    let mid = r * 0.52;
    let half = (r * 0.17).max(0.7);
    let turn = std::f32::consts::TAU * frame as f32 / RUNNING_FRAMES as f32;
    let gap = std::f32::consts::TAU / 4.0;
    // 4x4 samples per pixel: the arc is a few pixels wide, so it needs smooth edges.
    const S: i32 = 4;
    for y in 0..c.h {
        for x in 0..c.w {
            let mut hits = 0;
            for sy in 0..S {
                for sx in 0..S {
                    let fx = x as f32 + (sx as f32 + 0.5) / S as f32 - cx;
                    let fy = y as f32 + (sy as f32 + 0.5) / S as f32 - cy;
                    let d = (fx * fx + fy * fy).sqrt();
                    if (d - mid).abs() > half {
                        continue;
                    }
                    // Angle clockwise from the top (screen y points down).
                    let a = (fx.atan2(-fy) - turn).rem_euclid(std::f32::consts::TAU);
                    if a >= gap {
                        hits += 1;
                    }
                }
            }
            if hits > 0 {
                c.put(x, y, [255, 255, 255], hits as f32 / (S * S) as f32);
            }
        }
    }
    c.image()
}

/// Turns the "backing up" badge while it is shown.
fn animate(app: AppHandle) {
    let mut frame = 0;
    loop {
        std::thread::sleep(FRAME_TIME);
        let (Some(items), Some(tray)) = (app.try_state::<TrayItems>(), app.tray_by_id(TRAY_ID)) else {
            continue;
        };
        if Badge::from_u8(items.badged.load(Ordering::Relaxed)) != Badge::Running {
            continue;
        }
        frame = (frame + 1) % RUNNING_FRAMES;
        let _ = tray.set_icon(Some(items.running_frames[frame].clone()));
        // `refresh` may have taken the badge away while the frame was on its way to the main
        // thread (`set_icon` waits for it); put the right icon back until the badge holds still.
        // No lock for this: `refresh` runs on the main thread too (sync commands), so a lock held
        // across `set_icon` here would deadlock with it.
        loop {
            let now = Badge::from_u8(items.badged.load(Ordering::Relaxed));
            if now == Badge::Running {
                break;
            }
            let Some(base) = app.default_window_icon() else { break };
            let _ = tray.set_icon(Some(icon_for(&items, base, now)));
            if Badge::from_u8(items.badged.load(Ordering::Relaxed)) == now {
                break;
            }
        }
    }
}

/// The tray icon for `badge`.
fn icon_for(items: &TrayItems, base: &Image<'_>, badge: Badge) -> Image<'static> {
    match badge {
        Badge::None => base.clone().to_owned(),
        Badge::Running => items.running_frames[0].clone(),
        _ => badge_icon(base, badge),
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        // Windows won't let a background process take focus; briefly going always-on-top
        // brings the window in front of whatever is active (installer, Explorer).
        let _ = w.set_always_on_top(true);
        let _ = w.set_focus();
        let _ = w.set_always_on_top(false);
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "פתיחת Backuper", true, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, "pause", "השהיית הגיבוי האוטומטי", true, false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "יציאה", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &pause, &PredefinedMenuItem::separator(app)?, &quit])?;
    let base = app.default_window_icon().cloned().expect("app icon");
    app.manage(TrayItems {
        pause,
        badged: AtomicU8::new(0),
        running_frames: (0..RUNNING_FRAMES).map(|f| running_icon(&base, f)).collect(),
    });

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(app.default_window_icon().cloned().expect("app icon"))
        .tooltip("Backuper")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "pause" => {
                let core = app.state::<Arc<Core>>();
                {
                    let mut s = core.store.lock().unwrap();
                    s.settings.scheduler_paused = !s.settings.scheduler_paused;
                    s.save_settings();
                }
                core.changed();
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    let handle = app.clone();
    std::thread::spawn(move || animate(handle));
    refresh(app);
    Ok(())
}

pub fn set_visible(app: &AppHandle, visible: bool) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(visible);
    }
}

/// Syncs the tooltip and the pause checkbox with the current state.
pub fn refresh(app: &AppHandle) {
    let (Some(core), Some(items), Some(tray)) = (
        app.try_state::<Arc<Core>>(),
        app.try_state::<TrayItems>(),
        app.tray_by_id(TRAY_ID),
    ) else {
        return;
    };
    let (paused, failed, warned) = {
        let s = core.store.lock().unwrap();
        // The latest run of each enabled task; the next run replaces it. Warnings whose run
        // details were opened are done with; a failure stays until a run succeeds (nothing was backed up).
        let count = |status| {
            s.tasks
                .iter()
                .filter(|t| t.enabled)
                .filter_map(|t| s.states.get(&t.id))
                .filter(|st| st.last_status == Some(status))
                .filter(|st| status == RunStatus::Failed || !st.status_seen)
                .count()
        };
        (s.settings.scheduler_paused, count(RunStatus::Failed), count(RunStatus::Warning))
    };
    let running = core.current.lock().unwrap().as_ref().map(|p| p.task_name.clone());
    let busy = running.is_some();
    let mut tip = match (running, paused) {
        (Some(name), _) => format!("Backuper - מגבה: {name}"),
        (None, true) => "Backuper - הגיבוי האוטומטי מושהה".to_string(),
        (None, false) => "Backuper - פעיל".to_string(),
    };
    match failed {
        0 => {}
        1 => tip.push_str("\nשגיאה בגיבוי אחד"),
        n => tip.push_str(&format!("\nשגיאה ב-{n} גיבויים")),
    }
    match warned {
        0 => {}
        1 => tip.push_str("\nאזהרה בגיבוי אחד"),
        n => tip.push_str(&format!("\nאזהרה ב-{n} גיבויים")),
    }
    let badge = if busy {
        Badge::Running
    } else if failed > 0 {
        Badge::Error
    } else if warned > 0 {
        Badge::Warning
    } else {
        Badge::None
    };
    let was = Badge::from_u8(items.badged.swap(badge as u8, Ordering::Relaxed));
    if was != badge {
        if let Some(base) = app.default_window_icon() {
            let _ = tray.set_icon(Some(icon_for(&items, base, badge)));
        }
    }
    let _ = tray.set_tooltip(Some(tip));
    let _ = items.pause.set_checked(paused);
}
