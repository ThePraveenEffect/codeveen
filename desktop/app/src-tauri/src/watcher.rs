// Bridge watcher — emits "bridge-changed" (debounced) whenever the
// inbox, outbox or processed folders change, so the UI updates live
// instead of polling. A slow poll in the UI remains as a fallback.
use crate::paths;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// Bumped on every start/stop. A debounce worker whose captured epoch no longer
/// matches this value exits, so re-enabling the watcher cannot leave two
/// workers emitting duplicate events.
static WATCH_EPOCH: AtomicU64 = AtomicU64::new(0);

pub struct WatcherState {
    pub watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

pub fn start_watcher(app: &tauri::AppHandle) -> bool {
    let dir = paths::bridge_dir();
    let handle = app.clone();
    let epoch = WATCH_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;

    // Trailing debounce, not a leading-edge drop. The previous version returned
    // early when an event arrived within 300 ms of the last emit, so every event
    // in a burst but the first was discarded and never re-emitted — the UI could
    // settle on stale state. Now each event bumps a generation counter and one
    // worker emits only after 300 ms of quiet, always for the latest state.
    let generation = std::sync::Arc::new(AtomicU64::new(0));
    let gen_seen = generation.clone();
    let watcher = notify::recommended_watcher(move |res: Result<notify::Event, _>| {
        if res.is_ok() {
            gen_seen.fetch_add(1, Ordering::SeqCst);
        }
    });

    let gen_worker = generation.clone();
    std::thread::spawn(move || {
        let mut emitted = 0u64;
        loop {
            if WATCH_EPOCH.load(Ordering::SeqCst) != epoch {
                return;
            }
            let g = gen_worker.load(Ordering::SeqCst);
            if g != emitted {
                std::thread::sleep(std::time::Duration::from_millis(300));
                // If anything moved during the quiet window, wait again.
                if gen_worker.load(Ordering::SeqCst) != g {
                    continue;
                }
                emitted = g;
                let _ = handle.emit("bridge-changed", ());
            } else {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    });

    if let Ok(mut w) = watcher {
        use notify::Watcher;
        let _ = w.watch(&dir.join("inbox"), notify::RecursiveMode::NonRecursive);
        let _ = w.watch(&dir.join("outbox"), notify::RecursiveMode::NonRecursive);
        let _ = w.watch(&dir.join("processed"), notify::RecursiveMode::NonRecursive);
        if let Ok(mut slot) = app.state::<WatcherState>().watcher.lock() {
            *slot = Some(w);
            return true;
        }
    }
    // Failed to install: cancel the worker we just started.
    WATCH_EPOCH.fetch_add(1, Ordering::SeqCst);
    false
}

#[tauri::command]
pub fn set_watcher(
    app: tauri::AppHandle,
    state: tauri::State<'_, WatcherState>,
    enabled: bool,
) -> bool {
    let watching = if enabled {
        start_watcher(&app)
    } else {
        // Cancel the debounce worker as well as dropping the OS watcher.
        WATCH_EPOCH.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut slot) = state.watcher.lock() {
            *slot = None;
        }
        false
    };
    let _ = app.emit("bridge-status", watching);
    watching
}
