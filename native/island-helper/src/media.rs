//! `media` topic and `media.control`: Windows' Global System Media Transport
//! Controls (SMTC), ported from `src/main/native-media-helper.ps1`.
//!
//! One worker thread owns every WinRT object. SMTC event handlers (which run
//! on WinRT thread-pool threads) only post a message to the worker's channel,
//! so attaching/detaching handlers can never deadlock against a handler that
//! is running, and bursts of events coalesce into one refresh. The 2 s
//! timeline re-read while playing and the 5 s manager retry are deadlines on
//! the channel's `recv_timeout`.

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session, GlobalSystemMediaTransportControlsSessionManager as Manager,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY,
};

use crate::hub::{hub, now_ms, Topic};
use crate::msgloop;
use crate::protocol::{dotnet_round, parse_position_seconds, result_line};

pub const SOURCE: &str = "windows-media-session";
pub const TRANSPORT: &str = "native-gsmtc-helper";
/// Re-read while playing: some apps never fire timeline events.
const TIMELINE_REFRESH: Duration = Duration::from_secs(2);
/// Re-read while a session exists but is not playing. A state change that
/// races the attachment of our handlers is otherwise never seen.
const IDLE_SESSION_REFRESH: Duration = Duration::from_secs(5);
/// One quick re-read after attaching to a new session, for the same race.
const SETTLE_REFRESH: Duration = Duration::from_millis(500);
const MANAGER_RETRY: Duration = Duration::from_secs(5);
const TICKS_PER_SECOND: f64 = 10_000_000.0;

pub enum MediaEvent {
    Subscribe,
    SessionChanged,
    Props,
    Playback,
    Timeline,
    Control { id: Value, action: String, position: Option<Value> },
}

static TX: OnceLock<Sender<MediaEvent>> = OnceLock::new();

pub fn send(event: MediaEvent) {
    if let Some(tx) = TX.get() {
        let _ = tx.send(event);
    }
}

pub fn start() {
    let (tx, rx) = channel();
    if TX.set(tx).is_err() {
        return;
    }
    let _ = std::thread::Builder::new().name("media".into()).spawn(move || Worker::default().run(rx));
}

// ------------------------------------------------------------------ pure logic

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Props {
    pub title: String,
    pub artist: String,
    pub album_artist: String,
    pub album_title: String,
    pub genres: Vec<String>,
}

/// `[string]$playback.PlaybackStatus` for GlobalSystemMediaTransportControlsSessionPlaybackStatus.
pub fn status_name(status: i32) -> String {
    match status {
        0 => "Closed".into(),
        1 => "Opened".into(),
        2 => "Changing".into(),
        3 => "Stopped".into(),
        4 => "Playing".into(),
        5 => "Paused".into(),
        other => other.to_string(),
    }
}

/// Whole seconds between two TimeSpan tick values, as `Get-MediaSnapshot`
/// computes them: `[Math]::Max(0, [Math]::Round((b - a).TotalSeconds))`.
pub fn span_seconds(from_ticks: i64, to_ticks: i64) -> i64 {
    dotnet_round((to_ticks as f64 - from_ticks as f64) / TICKS_PER_SECOND).max(0.0) as i64
}

pub struct Timeline {
    pub start: i64,
    pub end: i64,
    pub position: i64,
}

/// The `Get-MediaSnapshot` value for a live session.
pub fn session_value(props: &Props, status: i32, timeline: &Timeline, source_app: &str, updated_at: u64) -> Value {
    let status = status_name(status);
    let has_track = !props.title.trim().is_empty() || !props.artist.trim().is_empty();
    let active = has_track && matches!(status.as_str(), "Playing" | "Paused" | "Changing");
    json!({
        "available": true,
        "active": active,
        "playing": status == "Playing",
        "status": status,
        "title": props.title,
        "artist": props.artist,
        "albumArtist": props.album_artist,
        "albumTitle": props.album_title,
        "genres": props.genres,
        "sourceApp": source_app,
        "source": SOURCE,
        "transport": TRANSPORT,
        "controllable": true,
        "durationSeconds": span_seconds(timeline.start, timeline.end),
        "positionSeconds": span_seconds(timeline.start, timeline.position),
        "updatedAt": updated_at,
    })
}

/// No session (manager ready) or no manager at all.
pub fn no_session_value(manager_ready: bool, error: &str, updated_at: u64) -> Value {
    json!({
        "available": manager_ready,
        "active": false,
        "nativeUnavailable": !manager_ready,
        "source": SOURCE,
        "transport": TRANSPORT,
        "error": error,
        "updatedAt": updated_at,
    })
}

fn failure_value(error: &str, updated_at: u64) -> Value {
    json!({
        "available": false,
        "active": false,
        "nativeUnavailable": true,
        "source": SOURCE,
        "transport": TRANSPORT,
        "error": error,
        "updatedAt": updated_at,
    })
}

/// Seek target in ticks, copied from `Invoke-MediaCommand`.
pub fn seek_target_ticks(position_seconds: f64, start: i64, end: i64, min_seek: i64, max_seek: i64) -> i64 {
    let position_ticks = (dotnet_round(position_seconds).max(0.0) * TICKS_PER_SECOND) as i64;
    let (mut min, mut max) = (min_seek, max_seek);
    if min == 0 && max == 0 {
        min = start;
        max = end;
    } else if max < min {
        max = end;
    }
    let target = start.saturating_add(position_ticks);
    // [Math]::Max($min, [Math]::Min($max, $target)) — not clamp(), which
    // panics when max < min.
    min.max(max.min(target))
}

/// Virtual-key codes from `getMediaKeyControlScript`.
pub fn media_key_code(action: &str) -> Option<u16> {
    match action {
        "previous-track" => Some(0xB1),
        "next-track" => Some(0xB0),
        "toggle-play" => Some(0xB3),
        _ => None,
    }
}

// ------------------------------------------------------------------ Win32/WinRT

fn key_input(vk: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 },
        },
    }
}

/// Sends the media key for `action` and returns the result line, or `None`
/// when the action has no media key (`seek`). Blocks for ~36 ms (key down/up).
pub fn media_key_line(id: &Value, action: &str) -> Option<String> {
    let vk = media_key_code(action)?;
    let ok = send_media_key(vk);
    let mut extra = vec![
        ("action", json!(action)),
        ("available", json!(true)),
        ("active", json!(true)),
        ("transport", json!("media-key")),
        ("updatedAt", json!(now_ms())),
    ];
    if !ok {
        extra.push(("error", json!("SendInput failed")));
    }
    Some(result_line(id, ok, &extra))
}

fn send_media_key(vk: u16) -> bool {
    let size = std::mem::size_of::<INPUT>() as i32;
    let down = unsafe { SendInput(&[key_input(vk, KEYBD_EVENT_FLAGS(0))], size) };
    std::thread::sleep(Duration::from_millis(36));
    let up = unsafe { SendInput(&[key_input(vk, KEYEVENTF_KEYUP)], size) };
    down == 1 && up == 1
}

fn read_props(session: &Session) -> windows::core::Result<Props> {
    let p = session.TryGetMediaPropertiesAsync()?.get()?;
    let genres = match p.Genres() {
        Ok(list) => {
            let size = list.Size().unwrap_or(0);
            (0..size).filter_map(|i| list.GetAt(i).ok()).map(|h| h.to_string()).collect()
        }
        Err(_) => Vec::new(),
    };
    Ok(Props {
        title: p.Title()?.to_string(),
        artist: p.Artist()?.to_string(),
        album_artist: p.AlbumArtist()?.to_string(),
        album_title: p.AlbumTitle()?.to_string(),
        genres,
    })
}

fn registration_failed(event: &str, e: windows::core::Error) -> i64 {
    hub().warn("media", format!("{event} registration failed: {}", e.message()));
    0
}

/// A null WinRT return comes back as an `Err` whose code is S_OK.
fn is_null_result(e: &windows::core::Error) -> bool {
    e.code().is_ok()
}

#[derive(Default)]
struct Batch {
    subscribe: bool,
    session_changed: bool,
    props: bool,
    other: bool,
    tick: bool,
    controls: Vec<(Value, String, Option<Value>)>,
}

impl Batch {
    fn add(&mut self, event: MediaEvent) {
        match event {
            MediaEvent::Subscribe => self.subscribe = true,
            MediaEvent::SessionChanged => self.session_changed = true,
            MediaEvent::Props => self.props = true,
            MediaEvent::Playback | MediaEvent::Timeline => self.other = true,
            MediaEvent::Control { id, action, position } => self.controls.push((id, action, position)),
        }
    }
}

#[derive(Default)]
struct Worker {
    manager: Option<Manager>,
    manager_tokens: Option<(i64, i64)>,
    manager_error: String,
    manager_error_logged: bool,
    next_retry: Option<Instant>,
    session: Option<Session>,
    session_tokens: Option<(i64, i64, i64)>,
    props: Option<Props>,
    playing: bool,
    /// A session was just attached: schedule the quick settle re-read.
    settle: bool,
    next_tick: Option<Instant>,
    last_source_app: Option<String>,
}

impl Worker {
    fn run(mut self, rx: Receiver<MediaEvent>) {
        loop {
            let first = match self.deadline() {
                Some(deadline) => {
                    let now = Instant::now();
                    if deadline <= now {
                        Err(RecvTimeoutError::Timeout)
                    } else {
                        rx.recv_timeout(deadline - now)
                    }
                }
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            let mut batch = Batch::default();
            match first {
                Ok(event) => batch.add(event),
                Err(RecvTimeoutError::Timeout) => batch.tick = true,
                Err(RecvTimeoutError::Disconnected) => return,
            }
            while let Ok(event) = rx.try_recv() {
                batch.add(event);
            }
            self.process(batch);
        }
    }

    fn deadline(&self) -> Option<Instant> {
        if !hub().is_subscribed(Topic::Media) {
            return None;
        }
        if self.manager.is_none() {
            self.next_retry
        } else {
            self.next_tick
        }
    }

    fn process(&mut self, batch: Batch) {
        let media_on = hub().is_subscribed(Topic::Media);
        let retry_due = batch.tick && self.next_retry.is_some_and(|t| t <= Instant::now());
        let mut fetch_props = batch.props || batch.subscribe;

        if self.manager.is_none() && (batch.subscribe || retry_due || !batch.controls.is_empty()) {
            self.init_manager();
            fetch_props = true;
        } else if batch.session_changed || (batch.tick && self.session_moved()) {
            self.attach_current();
            fetch_props = true;
        }

        for (id, action, position) in batch.controls {
            self.control(id, &action, position.as_ref());
        }

        let wants_state = media_on || hub().is_subscribed(Topic::Process);
        if !wants_state {
            return;
        }
        let force = hub().take_initial(Topic::Media);
        let changed = batch.subscribe || batch.session_changed || batch.props || batch.other || retry_due;
        if changed || force || batch.tick {
            self.refresh(fetch_props, force);
        }
    }

    fn init_manager(&mut self) {
        self.next_retry = None;
        let result = Manager::RequestAsync().and_then(|op| op.get());
        match result {
            Ok(manager) => {
                let current = manager
                    .CurrentSessionChanged(&TypedEventHandler::new(|_, _| {
                        send(MediaEvent::SessionChanged);
                        Ok(())
                    }))
                    .unwrap_or_else(|e| registration_failed("CurrentSessionChanged", e));
                let sessions = manager
                    .SessionsChanged(&TypedEventHandler::new(|_, _| {
                        send(MediaEvent::SessionChanged);
                        Ok(())
                    }))
                    .unwrap_or_else(|e| registration_failed("SessionsChanged", e));
                self.manager_tokens = Some((current, sessions));
                self.manager = Some(manager);
                self.manager_error.clear();
                self.manager_error_logged = false;
                self.attach_current();
            }
            Err(e) => self.manager_failed(e.message()),
        }
    }

    fn manager_failed(&mut self, error: String) {
        self.detach();
        if let (Some(manager), Some((current, sessions))) = (self.manager.take(), self.manager_tokens.take()) {
            let _ = manager.RemoveCurrentSessionChanged(current);
            let _ = manager.RemoveSessionsChanged(sessions);
        }
        if !self.manager_error_logged {
            hub().warn("media", format!("media session manager unavailable: {error}"));
            self.manager_error_logged = true;
        }
        self.manager_error = error;
        self.next_retry = Some(Instant::now() + MANAGER_RETRY);
    }

    fn detach(&mut self) {
        if let (Some(session), Some((props, playback, timeline))) = (self.session.take(), self.session_tokens.take()) {
            let _ = session.RemoveMediaPropertiesChanged(props);
            let _ = session.RemovePlaybackInfoChanged(playback);
            let _ = session.RemoveTimelinePropertiesChanged(timeline);
        }
        self.session = None;
        self.props = None;
    }

    fn attach_current(&mut self) {
        self.detach();
        let Some(manager) = &self.manager else {
            return;
        };
        match manager.GetCurrentSession() {
            Ok(session) => {
                let props = session
                    .MediaPropertiesChanged(&TypedEventHandler::new(|_, _| {
                        send(MediaEvent::Props);
                        Ok(())
                    }))
                    .unwrap_or_else(|e| registration_failed("MediaPropertiesChanged", e));
                let playback = session
                    .PlaybackInfoChanged(&TypedEventHandler::new(|_, _| {
                        send(MediaEvent::Playback);
                        Ok(())
                    }))
                    .unwrap_or_else(|e| registration_failed("PlaybackInfoChanged", e));
                let timeline = session
                    .TimelinePropertiesChanged(&TypedEventHandler::new(|_, _| {
                        send(MediaEvent::Timeline);
                        Ok(())
                    }))
                    .unwrap_or_else(|e| registration_failed("TimelinePropertiesChanged", e));
                self.session_tokens = Some((props, playback, timeline));
                self.session = Some(session);
                self.settle = true;
            }
            Err(e) if is_null_result(&e) => {}
            Err(e) => self.manager_failed(e.message()),
        }
    }

    /// True when the manager's current session is no longer the one we hold
    /// (COM identity), e.g. after a missed CurrentSessionChanged.
    fn session_moved(&self) -> bool {
        let Some(manager) = &self.manager else {
            return false;
        };
        match (manager.GetCurrentSession(), &self.session) {
            (Ok(fresh), Some(held)) => fresh != *held,
            (Ok(_), None) => true,
            (Err(e), None) => !is_null_result(&e),
            (Err(_), Some(_)) => true,
        }
    }

    fn read_session(&mut self, session: &Session, fetch_props: bool) -> windows::core::Result<Value> {
        if fetch_props || self.props.is_none() {
            self.props = Some(read_props(session)?);
        }
        let status = session.GetPlaybackInfo()?.PlaybackStatus()?;
        let tl = session.GetTimelineProperties()?;
        let timeline = Timeline {
            start: tl.StartTime()?.Duration,
            end: tl.EndTime()?.Duration,
            position: tl.Position()?.Duration,
        };
        let source_app = session.SourceAppUserModelId()?.to_string();
        let props = self.props.clone().unwrap_or_default();
        Ok(session_value(&props, status.0, &timeline, &source_app, now_ms()))
    }

    fn snapshot(&mut self, fetch_props: bool) -> Value {
        if self.manager.is_none() {
            return no_session_value(false, &self.manager_error, now_ms());
        }
        let Some(session) = self.session.clone() else {
            return no_session_value(true, "", now_ms());
        };
        match self.read_session(&session, fetch_props) {
            Ok(value) => value,
            Err(e) => {
                self.props = None;
                failure_value(&e.message(), now_ms())
            }
        }
    }

    fn refresh(&mut self, fetch_props: bool, force: bool) {
        let value = self.snapshot(fetch_props);
        self.playing = value.get("playing").and_then(Value::as_bool).unwrap_or(false);
        let interval = if std::mem::take(&mut self.settle) {
            Some(SETTLE_REFRESH)
        } else if self.playing {
            Some(TIMELINE_REFRESH)
        } else if self.session.is_some() {
            Some(IDLE_SESSION_REFRESH)
        } else {
            None
        };
        self.next_tick = interval.map(|d| Instant::now() + d);

        let source_app = value.get("sourceApp").and_then(Value::as_str).unwrap_or("").to_string();
        if self.last_source_app.as_deref() != Some(source_app.as_str()) {
            self.last_source_app = Some(source_app);
            msgloop::post(msgloop::WM_APP_PROCESS_CHECK);
        }
        hub().publish(Topic::Media, value, force);
    }

    fn control(&mut self, id: Value, action: &str, position: Option<&Value>) {
        let session = self.manager.as_ref().and_then(|m| m.GetCurrentSession().ok());
        let Some(session) = session else {
            // No session: toggle/prev/next fall back to the media keys.
            let line = media_key_line(&id, action).unwrap_or_else(|| {
                result_line(
                    &id,
                    false,
                    &[
                        ("action", json!(action)),
                        ("available", json!(false)),
                        ("active", json!(false)),
                        ("transport", json!(TRANSPORT)),
                        ("error", json!("No active media session.")),
                        ("updatedAt", json!(now_ms())),
                    ],
                )
            });
            hub().send_line(line);
            return;
        };

        let line = match run_control(&session, action, position) {
            Ok((ok, ticks)) => result_line(
                &id,
                ok,
                &[
                    ("action", json!(action)),
                    ("available", json!(true)),
                    ("active", json!(true)),
                    ("transport", json!(TRANSPORT)),
                    ("requestedPositionTicks", json!(ticks)),
                    ("updatedAt", json!(now_ms())),
                ],
            ),
            Err(error) => result_line(
                &id,
                false,
                &[
                    ("action", json!(action)),
                    ("available", json!(true)),
                    ("active", json!(false)),
                    ("transport", json!(TRANSPORT)),
                    ("error", json!(error)),
                    ("updatedAt", json!(now_ms())),
                ],
            ),
        };
        hub().send_line(line);
    }
}

fn run_control(session: &Session, action: &str, position: Option<&Value>) -> Result<(bool, i64), String> {
    let err = |e: windows::core::Error| e.message();
    match action {
        "seek" => {
            let seconds = parse_position_seconds(position)?;
            let tl = session.GetTimelineProperties().map_err(err)?;
            let target = seek_target_ticks(
                seconds,
                tl.StartTime().map_err(err)?.Duration,
                tl.EndTime().map_err(err)?.Duration,
                tl.MinSeekTime().map_err(err)?.Duration,
                tl.MaxSeekTime().map_err(err)?.Duration,
            );
            let ok = session.TryChangePlaybackPositionAsync(target).and_then(|op| op.get()).map_err(err)?;
            Ok((ok, target))
        }
        "toggle-play" => Ok((session.TryTogglePlayPauseAsync().and_then(|op| op.get()).map_err(err)?, 0)),
        "previous-track" => Ok((session.TrySkipPreviousAsync().and_then(|op| op.get()).map_err(err)?, 0)),
        "next-track" => Ok((session.TrySkipNextAsync().and_then(|op| op.get()).map_err(err)?, 0)),
        _ => Err("Unsupported media command.".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: i64 = 10_000_000; // one second in ticks

    fn props(title: &str, artist: &str) -> Props {
        Props { title: title.into(), artist: artist.into(), ..Default::default() }
    }

    #[test]
    fn active_needs_a_track_and_a_live_status() {
        let tl = Timeline { start: 0, end: 200 * S, position: 30 * S };
        let v = session_value(&props("Song", ""), 4, &tl, "Spotify.exe", 1);
        assert_eq!(v["active"], true);
        assert_eq!(v["playing"], true);
        assert_eq!(v["status"], "Playing");
        assert_eq!(v["controllable"], true);
        assert_eq!(v["source"], SOURCE);
        assert_eq!(v["transport"], TRANSPORT);

        let v = session_value(&props("", "Artist"), 5, &tl, "x", 1);
        assert_eq!((v["active"].as_bool(), v["playing"].as_bool()), (Some(true), Some(false)));
        let v = session_value(&props("Song", ""), 2, &tl, "x", 1);
        assert_eq!(v["active"], true, "Changing still counts as active");
        let v = session_value(&props("Song", "A"), 3, &tl, "x", 1);
        assert_eq!(v["active"], false, "Stopped is inactive");
        let v = session_value(&props("  ", "\t"), 4, &tl, "x", 1);
        assert_eq!(v["active"], false, "whitespace-only metadata is no track");
    }

    #[test]
    fn timeline_seconds_round_like_dotnet_and_never_go_negative() {
        let tl = Timeline { start: 5 * S, end: 5 * S + 2_5 * S / 10, position: 0 };
        let v = session_value(&props("t", ""), 4, &tl, "x", 1);
        assert_eq!(v["durationSeconds"], 2, "2.5 s rounds to even");
        assert_eq!(v["positionSeconds"], 0, "position before start clamps to 0");
        assert_eq!(span_seconds(0, 35 * S / 10), 4);
    }

    #[test]
    fn status_names_match_the_enum() {
        let names: Vec<String> = (0..6).map(status_name).collect();
        assert_eq!(names, ["Closed", "Opened", "Changing", "Stopped", "Playing", "Paused"]);
        assert_eq!(status_name(9), "9");
    }

    #[test]
    fn no_session_and_unavailable_shapes() {
        let v = no_session_value(true, "", 1);
        assert_eq!(v["available"], true);
        assert_eq!(v["nativeUnavailable"], false);
        let v = no_session_value(false, "boom", 1);
        assert_eq!(v["available"], false);
        assert_eq!(v["nativeUnavailable"], true);
        assert_eq!(v["error"], "boom");
    }

    #[test]
    fn seek_uses_seek_range_or_falls_back_to_start_end() {
        // No seek range reported: clamp to [start, end].
        assert_eq!(seek_target_ticks(30.0, 0, 200 * S, 0, 0), 30 * S);
        assert_eq!(seek_target_ticks(500.0, 0, 200 * S, 0, 0), 200 * S);
        assert_eq!(seek_target_ticks(-4.0, 0, 200 * S, 0, 0), 0);
        // Start offset is added before clamping.
        assert_eq!(seek_target_ticks(10.0, 100 * S, 300 * S, 0, 0), 110 * S);
        // A real seek window wins.
        assert_eq!(seek_target_ticks(10.0, 0, 200 * S, 20 * S, 150 * S), 20 * S);
        assert_eq!(seek_target_ticks(180.0, 0, 200 * S, 20 * S, 150 * S), 150 * S);
        // Broken window (max < min): max falls back to end.
        assert_eq!(seek_target_ticks(180.0, 0, 200 * S, 20 * S, 5 * S), 180 * S);
        // Banker's rounding of the requested seconds.
        assert_eq!(seek_target_ticks(2.5, 0, 200 * S, 0, 0), 2 * S);
        // Inverted after fallback: Max(min, Min(max, t)) yields min, no panic.
        assert_eq!(seek_target_ticks(1.0, 0, 3 * S, 9 * S, S), 9 * S);
    }

    /// Live dump of the machine's SMTC sessions (run with `--ignored --nocapture`).
    #[test]
    #[ignore]
    fn live_list_sessions() {
        let manager = Manager::RequestAsync().and_then(|op| op.get()).expect("manager");
        let describe = |s: &Session| -> String {
            let status = s.GetPlaybackInfo().and_then(|p| p.PlaybackStatus()).map(|v| status_name(v.0));
            let title = read_props(s).map(|p| p.title);
            let end = s.GetTimelineProperties().and_then(|t| t.EndTime()).map(|t| t.Duration / 10_000_000);
            format!("{:?} status={status:?} title={title:?} end={end:?}", s.SourceAppUserModelId())
        };
        let sessions = manager.GetSessions().expect("sessions");
        for i in 0..sessions.Size().unwrap_or(0) {
            println!("session[{i}] {}", describe(&sessions.GetAt(i).unwrap()));
        }
        match manager.GetCurrentSession() {
            Ok(s) => println!("current {}", describe(&s)),
            Err(e) => println!("current: none ({:?})", e.code()),
        }
        let held = manager.GetCurrentSession().unwrap();
        for n in 0..3 {
            std::thread::sleep(Duration::from_millis(700));
            println!("held after {}ms: {}", (n + 1) * 700, describe(&held));
        }
    }

    #[test]
    fn media_keys_match_the_powershell_fallback() {
        assert_eq!(media_key_code("toggle-play"), Some(0xB3));
        assert_eq!(media_key_code("next-track"), Some(0xB0));
        assert_eq!(media_key_code("previous-track"), Some(0xB1));
        assert_eq!(media_key_code("seek"), None);
    }
}
