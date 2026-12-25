//! movie-editer-studio のアプリ側（Rust）。画面（src/）から頼まれること：
//!
//! - serve への HTTP（`http_request`・バイナリは `http_bytes`）：serve は CORS のヘッダーを返さないので、画面の fetch でなくここから呼ぶ
//! - 常駐（service.rs・tray）：メニューバーに常駐し、movie-editer のフォルダの `.venv` の python で `-m shorts serve --watch` を
//!   動かし続ける（`set_service`・`service_status`・`restart_serve`・`serve_log`）。画面を閉じても serve は止めず、
//!   止めるのはメニューバーの「終了」か ⌘Q（`quit_app`）。ログイン時に画面を出さずに起動する（`--hidden`、tauri-plugin-autostart）。
//!   常駐している間は Mac をスリープさせない（power.rs）。依頼が終わったら通知を出す。
//!   「つなぐだけ」にすると serve を起動せず、別に動いている本体（同じ Mac に常駐させたもの・ほかの Mac）を見張るだけになる
//! - 起動時の確かめと「準備」（setup.rs）：起動のたびに素早く確かめ（`shorts doctor --quick`）、必須が足りなければ serve を起動せずに
//!   「準備」の画面を出す（`env_check`・`env_last`・`run_fix`・`open_external`）。起動の少し後と 1 日 1 回、裏で詳しく確かめ
//!   （Firestore・git fetch）、movie-editer などに更新があればメニューバーと通知で知らせる
//! - 思わぬエラーの記録（`write_log`）：Mac は ~/Library/Logs/ME Studio.log、Windows は AppData の中
//! - self-check（`--self-check [動画]`）：書き出したアプリで動画を再生できるかを CI で確かめる（`self_check_target`・`self_check_done`）

mod appupdate;
mod power;
mod selfcheck;
mod serve;
mod service;
mod setup;

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_notification::NotificationExt;

use power::KeepAwake;
use selfcheck::SelfCheck;
use service::{Service, ServiceConfig, ServiceView, Status};

pub const APP_NAME: &str = "ME Studio";
/// この Mac に常駐させた本体の記録（movie-editer の shorts/launchd.py）
const BODY_LOG: &str = "~/Library/Logs/movie-editer/serve.log";

#[derive(Serialize)]
struct HttpResponse {
    status: u16,
    body: String,
}

/// serve の API を呼ぶ。つながらなければ Err（理由）。HTTP のエラー（404 など）は status で返す
#[tauri::command]
async fn http_request(url: String, method: String, body: Option<String>, timeout_ms: u64) -> Result<HttpResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.max(1)))
        .build()
        .map_err(|e| e.to_string())?;
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client.request(method, &url);
    if let Some(b) = body {
        req = req.header("Content-Type", "application/json").body(b);
    }
    let r = req.send().await.map_err(|e| e.to_string())?;
    let status = r.status().as_u16();
    let bytes = r.bytes().await.map_err(|e| e.to_string())?;
    Ok(HttpResponse { status, body: String::from_utf8_lossy(&bytes).into_owned() })
}

/// バイナリ（音声など）を GET で読む。画面には ArrayBuffer で渡す（JSON にしない）。HTTP のエラーは serve の理由を Err で返す。
///
/// range（[開始, 長さ]）を渡すと、そのバイトだけを Range で読む（WebCodecs で再生するときの元動画の一部）。
/// 206 で答えないとき（ファイルの終わりを越えたなど）は、全体（数 GB）を読まないように、長さの分まで読んで切る
#[tauri::command]
async fn http_bytes(url: String, timeout_ms: u64, range: Option<(u64, u64)>) -> Result<tauri::ipc::Response, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.max(1)))
        .build()
        .map_err(|e| e.to_string())?;
    if let Some((start, len)) = range {
        if len == 0 {
            return Ok(tauri::ipc::Response::new(Vec::new()));
        }
        let mut r = client
            .get(&url)
            .header("Range", format!("bytes={}-{}", start, start + len - 1))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = r.status().as_u16();
        if status >= 400 {
            let body = r.bytes().await.map_err(|e| e.to_string())?;
            return Err(error_text(status, &body));
        }
        if status != 206 {
            return Ok(tauri::ipc::Response::new(Vec::new())); // 範囲の外（serve は全体を返す）：読まずに切る
        }
        let mut out = Vec::with_capacity(len.min(64 << 20) as usize);
        while let Some(chunk) = r.chunk().await.map_err(|e| e.to_string())? {
            let left = len as usize - out.len();
            out.extend_from_slice(&chunk[..chunk.len().min(left)]);
            if out.len() >= len as usize {
                break;
            }
        }
        return Ok(tauri::ipc::Response::new(out));
    }
    let r = client.get(&url).send().await.map_err(|e| e.to_string())?;
    let status = r.status().as_u16();
    let bytes = r.bytes().await.map_err(|e| e.to_string())?;
    if status >= 400 {
        return Err(error_text(status, &bytes));
    }
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

/// serve のエラーの返事（{"error": "..."}）の理由。読めなければ HTTP の番号
fn error_text(status: u16, body: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
        .unwrap_or_else(|| format!("HTTP {status}"))
}

type Svc = Arc<Service>;

/// 環境の確かめの最後の結果（画面・メニューバーに出す）
#[derive(Default)]
struct Env {
    last: Mutex<Option<Value>>,
    /// 更新を知らせたか（同じ起動の中で何度も知らせない）
    update_noticed: AtomicBool,
}

impl Env {
    fn flags(&self) -> (bool, bool) {
        match self.last.lock().unwrap().as_ref() {
            Some(r) => (r.get("ok").and_then(Value::as_bool) == Some(false), setup::has_update(r)),
            None => (false, false),
        }
    }
}

/// 確かめて覚え、準備ができていなければ serve を起動させない。メニューバー・画面に知らせる
fn check_env(app: &AppHandle, quick: bool) -> Value {
    let svc = app.state::<Svc>();
    let cfg = svc.config();
    let mut res = if cfg.connect { setup::check_connect(&cfg.repo, &cfg.target(), cfg.body_here(), quick) } else { setup::check(&cfg.repo, quick) };
    // studio 自身の更新：詳しい確かめのときだけ latest.json を読む（素早い確かめは前の結果）
    let app_item = if quick { appupdate::last(app) } else { Some(appupdate::check(app)) };
    if let (Some(it), Some(items)) = (app_item, res.get_mut("items").and_then(Value::as_array_mut)) {
        items.push(it);
    }
    let env = app.state::<Env>();
    {
        let mut last = env.last.lock().unwrap();
        // 素早い確かめ（git fetch をしない）は更新が分からないので、前に詳しく確かめた更新の項目を残す
        let same_repo = last.as_ref().is_some_and(|p| p["repo"] == res["repo"]);
        if quick && same_repo {
            if let (Some(prev), Some(items)) = (last.as_ref(), res.get_mut("items").and_then(Value::as_array_mut)) {
                if setup::has_update(prev) {
                    if let Some(u) = prev["items"].as_array().and_then(|a| a.iter().find(|i| i["id"] == "update")) {
                        if let Some(slot) = items.iter_mut().find(|i| i["id"] == "update") {
                            *slot = u.clone();
                        }
                    }
                }
            }
        }
        *last = Some(res.clone());
    }
    let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(false);
    svc.set_hold(if ok { None } else { Some("準備が終わっていません（画面の「準備」で直す）".into()) });
    update_tray(app, &svc.status());
    if setup::has_update(&res) && !env.update_noticed.swap(true, Ordering::SeqCst) {
        let _ = app.notification().builder().title("更新があります").body("メニューバーの「準備・確認」から更新できます").show();
    }
    let _ = app.emit_to("main", "studio://env", &res);
    res
}

/// 確かめる（quick なら Firestore・git fetch を飛ばす）
#[tauri::command]
async fn env_check(app: AppHandle, quick: bool) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || check_env(&app, quick)).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn env_last(env: State<'_, Env>) -> Option<Value> {
    env.last.lock().unwrap().clone()
}

/// 直す。kind：brew（arg はパッケージ）・clone（arg は置き場所）・setup（arg は shorts setup の項目、extra はその引数）。
/// 出力は studio://setup-log で 1 行ずつ画面に送る
#[tauri::command]
async fn run_fix(app: AppHandle, kind: String, arg: String, extra: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let svc = app.state::<Svc>();
        let repo = svc.config().repo;
        if kind == "clone" && setup::is_repo(&serve::expand_home(&arg)) {
            // 前に入れたものがある：設定に書くだけ
        } else {
            let cmd = setup::fix_command(&kind, &repo, &arg, &extra)?;
            let h = app.clone();
            setup::run_streaming(cmd, move |line| {
                let _ = h.emit_to("main", "studio://setup-log", line);
            })?;
        }
        if kind == "clone" {
            svc.update_config(|c| c.repo = arg.clone())?;
        }
        // 新しいコード・仮想環境にしたら serve を起動し直す
        if kind == "setup" && matches!(arg.as_str(), "venv" | "update" | "voice" | "config") {
            if svc.config().connect {
                svc.restart_body().map_err(|e| format!("変えましたが、本体を起動し直せませんでした（起動し直すと反映されます）：{e}"))?;
            } else {
                svc.restart();
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 確かめた studio の新しい版を入れて、serve を止めてから起動し直す（処理中の依頼の確かめは画面の側）
#[tauri::command]
async fn app_update_install(app: AppHandle) -> Result<(), String> {
    appupdate::install(&app).await?;
    app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    let svc = Arc::clone(app.state::<Svc>().inner());
    tauri::async_runtime::spawn_blocking(move || svc.shutdown()).await.map_err(|e| e.to_string())?;
    app.restart();
}

#[tauri::command]
fn open_external(target: String) -> Result<(), String> {
    setup::open_external(&target)
}

/// 「準備」の画面を出す
fn show_prepare(app: &AppHandle) {
    show_main(app);
    let _ = app.emit_to("main", "studio://open-prepare", ());
}

/// 使う serve を決める（保存して、変わっていれば見張り直す）。connect なら起動せずに url の本体につなぐだけ。
/// connect でなければ repo の serve を port で起動する（repo が空なら起動しない）
#[tauri::command]
fn set_service(app: AppHandle, svc: State<'_, Svc>, repo: String, port: u16, connect: bool, url: String) -> Result<ServiceView, String> {
    let c = svc.update_config(|c| {
        c.repo = repo;
        c.port = port;
        c.connect = connect;
        c.url = if connect { url } else { String::new() };
    })?;
    apply_mode(&app, &c);
    Ok(c.into())
}

/// 本体を起動し直すための合言葉を覚える（空なら忘れる）
#[tauri::command]
fn set_update_key(svc: State<'_, Svc>, key: String) -> Result<ServiceView, String> {
    svc.update_config(|c| c.update_key = key.trim().to_string()).map(Into::into)
}

/// スリープさせないか・メニューの使える項目を、設定に合わせる
fn apply_mode(app: &AppHandle, c: &ServiceConfig) {
    app.state::<KeepAwake>().set(c.keep_awake());
    if let Some(t) = app.try_state::<Tray>() {
        let _ = t.awake.set_enabled(!c.connect);
        let _ = t.log.set_enabled(!c.connect || c.body_here());
    }
}

#[tauri::command]
fn service_config(svc: State<'_, Svc>) -> ServiceView {
    svc.config().into()
}

#[tauri::command]
fn service_status(svc: State<'_, Svc>) -> Status {
    svc.status()
}

/// serve を起動し直す（つなぐだけのときは本体の API に頼む。できなければその理由）
#[tauri::command]
async fn restart_serve(app: AppHandle) -> Result<(), String> {
    let svc = Arc::clone(app.state::<Svc>().inner());
    if !svc.config().connect {
        svc.restart();
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || svc.restart_body()).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn serve_log(svc: State<'_, Svc>) -> String {
    svc.proc.log()
}

/// 画面を隠す（serve は動かし続ける）
#[tauri::command]
fn hide_window(app: AppHandle) {
    hide_main(&app);
}

/// アプリを終わらせる（依頼が処理中なら聞く）。画面の「保存していない変更」は画面の側で先に聞く
#[tauri::command]
fn quit_app(app: AppHandle) {
    std::thread::spawn(move || confirm_quit(&app));
}

/// 終わらせてよいか聞き（依頼の処理中だけ）、よければ serve を止めて終わる
fn confirm_quit(app: &AppHandle) {
    let svc = app.state::<Svc>();
    // つなぐだけなら、アプリを終わらせても本体は動き続ける
    if !svc.config().connect && svc.status().busy() {
        let ok = app
            .dialog()
            .message("処理中・待ちの依頼があります。終了すると止まります（serve が止まるため）。終了しますか？")
            .title(APP_NAME)
            .buttons(MessageDialogButtons::OkCancelCustom("終了する".into(), "やめる".into()))
            .blocking_show();
        if !ok {
            return;
        }
    }
    app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    svc.shutdown();
    app.exit(0);
}

/// ⌘Q・メニューバーの「終了」から。画面が出ていれば、保存していない変更を画面に聞いてもらう
fn request_quit(app: &AppHandle) {
    let visible = app.get_webview_window("main").and_then(|w| w.is_visible().ok()).unwrap_or(false);
    if visible && app.emit_to("main", "studio://quit-requested", ()).is_ok() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || confirm_quit(&app));
}

struct Quitting(AtomicBool);

fn show_main(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn hide_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    // 画面を閉じている間は Dock にアイコンを出さない（メニューバーだけ）
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

/// serve の出力を書くファイル（Mac は ~/Library/Logs/ME Studio/serve.log）
fn serve_log_path(app: &AppHandle) -> PathBuf {
    if cfg!(target_os = "macos") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join("Library").join("Logs").join(APP_NAME).join("serve.log");
        }
    }
    app.path().app_local_data_dir().unwrap_or_else(|_| std::env::temp_dir()).join("serve.log")
}

/// メニューバーのメニューの項目（状態に合わせて文字を変える）
struct Tray {
    icon: TrayIcon<Wry>,
    serve: MenuItem<Wry>,
    watch: MenuItem<Wry>,
    job: MenuItem<Wry>,
    update: MenuItem<Wry>,
    autostart: CheckMenuItem<Wry>,
    awake: CheckMenuItem<Wry>,
    log: MenuItem<Wry>,
}

/// つなぐ本体の様子の 1 行（マシンの名前と、本体が外付けのドライブを待っているなどの理由）
fn body_text(s: &Status) -> String {
    let api = s.api.as_ref();
    let host = api.and_then(|a| a.get("host")).and_then(Value::as_str).filter(|h| !h.is_empty());
    let head = match host {
        Some(h) => format!("本体：{h} につながっています"),
        None => "本体：つながっています".to_string(),
    };
    let storage = api.and_then(|a| a.get("storage"));
    let missing: Vec<&str> = storage.and_then(|v| v.get("missing")).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let error = storage.and_then(|v| v.get("error")).and_then(Value::as_str).unwrap_or("");
    if !missing.is_empty() {
        format!("{head}（外付けのドライブ「{}」を待っています）", missing.join("・"))
    } else if !error.is_empty() {
        format!("{head}（外付けのドライブを読めません）")
    } else {
        head
    }
}

/// 状態からメニューバーの文（serve の行・ビューアの依頼の行・処理中の行・アイコンの横の短い文）
fn tray_texts(s: &Status) -> (String, String, String, Option<String>) {
    let serve = match s.mode.as_str() {
        "running" => "serve：動いています".to_string(),
        "external" => "serve：動いています（ほかで起動したもの）".to_string(),
        "starting" => "serve：起動しています…".to_string(),
        "setup" => "serve：準備が終わっていません".to_string(),
        "waiting" => format!("serve：{}", s.message),
        "stopped" => "serve：止まっています（エラー）".to_string(),
        "connected" => body_text(s),
        "disconnected" => "本体：つながりません".to_string(),
        _ => "serve：movie-editer のフォルダが未設定".to_string(),
    };
    let api = s.api.as_ref();
    let w = api.and_then(|a| a.get("watch"));
    let watch = match w {
        Some(w) if w.get("enabled").and_then(|x| x.as_bool()) == Some(true) => {
            let reason = w.get("reason").and_then(|x| x.as_str()).unwrap_or("");
            if !reason.is_empty() {
                format!("ビューアの依頼：受け付け中（{}）", reason.chars().take(40).collect::<String>())
            } else if w.get("connected").and_then(|x| x.as_bool()) == Some(true) {
                "ビューアの依頼：受け付け中".to_string()
            } else {
                "ビューアの依頼：つないでいます…".to_string()
            }
        }
        Some(w) => format!(
            "ビューアの依頼：無効（{}）",
            w.get("reason").and_then(|x| x.as_str()).unwrap_or("").chars().take(40).collect::<String>()
        ),
        None => "ビューアの依頼：—".to_string(),
    };
    let jobs = api.and_then(|a| a.get("jobs"));
    let running = jobs.and_then(|j| j.get("running")).filter(|r| !r.is_null());
    let queued = jobs.and_then(|j| j.get("queued")).and_then(|q| q.as_u64()).unwrap_or(0);
    let job = match running {
        Some(r) => {
            let (title, _) = service::job_message(&serde_json::json!({"video": r.get("video"), "action": r.get("action"), "topics": r.get("topics")}));
            let what = title.trim_end_matches("ができました");
            let step = r.get("step").and_then(|x| x.as_str()).unwrap_or("");
            format!("処理中：{what} {step}{}", if queued > 0 { format!("（ほかに {queued} 件）") } else { String::new() })
        }
        None if queued > 0 => format!("待っている依頼：{queued} 件"),
        None => "処理中の依頼はありません".to_string(),
    };
    let title = if s.mode == "stopped" {
        Some("停止".to_string())
    } else if s.mode == "disconnected" {
        Some("未接続".to_string())
    } else if s.outdated() {
        Some("要再起動".to_string())
    } else if running.is_some() {
        Some("処理中".to_string())
    } else {
        None
    };
    (serve, watch, job, title)
}

fn update_tray(app: &AppHandle, s: &Status) {
    let Some(t) = app.try_state::<Tray>() else { return };
    let (serve, watch, job, mut title) = tray_texts(s);
    let (not_ready, update) = app.try_state::<Env>().map(|e| e.flags()).unwrap_or((false, false));
    if title.is_none() {
        title = if not_ready {
            Some("要準備".to_string())
        } else if update {
            Some("更新あり".to_string())
        } else {
            None
        };
    }
    let _ = t.update.set_text(if update { "更新があります…" } else { "更新：最新です（または確かめていません）" });
    let _ = t.update.set_enabled(update);
    let _ = t.serve.set_text(serve.clone());
    let _ = t.watch.set_text(watch.clone());
    let _ = t.job.set_text(job);
    let _ = t.icon.set_tooltip(Some(format!("{APP_NAME}\n{serve}\n{watch}")));
    let _ = t.icon.set_title(title);
}

fn build_tray(app: &AppHandle) -> tauri::Result<Tray> {
    let serve = MenuItem::with_id(app, "st-serve", "serve：—", false, None::<&str>)?;
    let watch = MenuItem::with_id(app, "st-watch", "ビューアの依頼：—", false, None::<&str>)?;
    let job = MenuItem::with_id(app, "st-job", "処理中の依頼はありません", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "画面を開く", true, None::<&str>)?;
    let prepare = MenuItem::with_id(app, "prepare", "準備・確認…", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "更新：確かめていません", false, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "serve を再起動", true, None::<&str>)?;
    let log = MenuItem::with_id(app, "log", "serve の記録を開く", true, None::<&str>)?;
    let on_login = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(app, "autostart", "ログイン時に起動する", true, on_login, None::<&str>)?;
    let cfg = app.state::<Svc>().config();
    let awake = CheckMenuItem::with_id(app, "awake", "Mac をスリープさせない（画面は消える）", !cfg.connect, cfg.prevent_sleep, None::<&str>)?;
    log.set_enabled(!cfg.connect || cfg.body_here())?;
    let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    let sep = || PredefinedMenuItem::separator(app);
    let menu = Menu::with_items(app, &[&serve, &watch, &job, &sep()?, &open, &prepare, &update, &restart, &log, &sep()?, &autostart, &awake, &sep()?, &quit])?;
    let mut b = TrayIconBuilder::with_id("main").menu(&menu).tooltip(APP_NAME).show_menu_on_left_click(true);
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    let icon = b
        .on_menu_event(|app, e| match e.id.as_ref() {
            "open" => show_main(app),
            "prepare" | "update" => show_prepare(app),
            "restart" => {
                let app = app.clone();
                std::thread::spawn(move || {
                    let svc = app.state::<Svc>();
                    if svc.config().connect {
                        // 処理中かは本体が確かめる
                        if let Err(e) = svc.restart_body() {
                            app.dialog().message(e).title("本体を起動し直せませんでした").blocking_show();
                        }
                        return;
                    }
                    if svc.status().busy()
                        && !app
                            .dialog()
                            .message("処理中・待ちの依頼があります。serve を再起動すると止まります。再起動しますか？")
                            .title(APP_NAME)
                            .buttons(MessageDialogButtons::OkCancelCustom("再起動する".into(), "やめる".into()))
                            .blocking_show()
                    {
                        return;
                    }
                    svc.restart();
                });
            }
            "log" => {
                let p = if app.state::<Svc>().config().connect { serve::expand_home(BODY_LOG) } else { serve_log_path(app) };
                if cfg!(target_os = "macos") {
                    let _ = std::process::Command::new("open").arg("-a").arg("Console").arg(&p).spawn();
                }
            }
            "autostart" => {
                let al = app.autolaunch();
                let on = al.is_enabled().unwrap_or(false);
                let _ = if on { al.disable() } else { al.enable() };
                if let Some(t) = app.try_state::<Tray>() {
                    let _ = t.autostart.set_checked(al.is_enabled().unwrap_or(!on));
                }
            }
            "awake" => {
                let svc = app.state::<Svc>();
                if let Ok(c) = svc.update_config(|c| c.prevent_sleep = !c.prevent_sleep) {
                    app.state::<KeepAwake>().set(c.keep_awake());
                    if let Some(t) = app.try_state::<Tray>() {
                        let _ = t.awake.set_checked(c.prevent_sleep);
                    }
                }
            }
            "quit" => request_quit(app),
            _ => {}
        })
        .build(app)?;
    Ok(Tray { icon, serve, watch, job, update, autostart, awake, log })
}

/// 名前を「ME Studio」に変える前の名前。ログイン項目（~/Library/LaunchAgents/<名前>.plist）を移すのに使う
const OLD_APP_NAME: &str = "movie-editer studio";

/// ログイン時に起動する設定を、いまの名前とアプリの場所で書き直す（Mac だけ）
///
/// tauri-plugin-autostart は `~/Library/LaunchAgents/<アプリの名前>.plist` に、起動するファイルの場所を書く。
/// - 前の名前の plist があれば（オンだった）、消して新しい名前で作り直す。残すと、メニューの「ログイン時に起動する」が
///   オフに見えるのに前の plist で起動し続け、オンにすると 2 つになる
/// - オンなら毎回書き直す。Finder でアプリの名前を変えたり場所を移したりしても、次の起動から新しい場所で起動する
fn refresh_login_item(app: &AppHandle) {
    let Some(home) = std::env::var_os("HOME") else { return };
    let old = PathBuf::from(home).join("Library").join("LaunchAgents").join(format!("{OLD_APP_NAME}.plist"));
    let al = app.autolaunch();
    if old.exists() {
        let _ = std::fs::remove_file(&old);
        let _ = al.enable();
    } else if al.is_enabled().unwrap_or(false) {
        let _ = al.enable();
    }
}

/// 思わぬエラーを書く記録の場所
fn log_path(app: &AppHandle) -> PathBuf {
    let file = format!("{APP_NAME}.log");
    if cfg!(target_os = "macos") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join("Library").join("Logs").join(file);
        }
    }
    app.path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join(file)
}

/// 記録に書き、その場所を返す
#[tauri::command]
fn write_log(app: AppHandle, title: String, text: String) -> String {
    let path = log_path(&app);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "--- {} {}\n{}\n", now_text(), title, text);
    }
    path.display().to_string()
}

/// いまの時刻（UTC、記録用。日付のライブラリを入れないために秒から数える）
fn now_text() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (days, rest) = (secs / 86_400, secs % 86_400);
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// 1970-01-01 からの日数を年月日に（Howard Hinnant の方法）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[tauri::command]
fn self_check_target(state: State<'_, Option<SelfCheck>>) -> Option<selfcheck::Target> {
    state.as_ref().map(|s| s.target.clone())
}

#[tauri::command]
fn self_check_done(app: AppHandle, text: String, ok: bool) {
    selfcheck::finish(&text);
    app.exit(if ok { 0 } else { 1 });
}

pub fn run() {
    service::tls_init();
    let args: Vec<String> = std::env::args().collect();
    let check = selfcheck::from_args(&args);
    let hidden = args.iter().any(|a| a == "--hidden");
    let resident = check.is_none(); // self-check のときは常駐しない
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .manage(check)
        .manage(KeepAwake::default())
        .manage(Quitting(AtomicBool::new(false)))
        .manage(Env::default())
        .manage(appupdate::AppUpdate::default())
        .setup(move |app| {
            let h = app.handle().clone();
            let cfg_path = h.path().app_config_dir().unwrap_or_else(|_| std::env::temp_dir()).join("service.json");
            let svc = Service::new(cfg_path, serve_log_path(&h));
            app.manage(Arc::clone(&svc));
            if !resident {
                show_main(&h);
                return Ok(());
            }
            // 初めて起動したら「ログイン時に起動する」をオンにする（Mac だけ。あとはメニューで切り替える）
            if cfg!(target_os = "macos") && !svc.config().autostart_initialized {
                let _ = h.autolaunch().enable();
                let _ = svc.update_config(|c| c.autostart_initialized = true);
            }
            if cfg!(target_os = "macos") {
                refresh_login_item(&h);
            }
            h.state::<KeepAwake>().set(svc.config().keep_awake());
            match build_tray(&h) {
                Ok(t) => {
                    app.manage(t);
                }
                Err(e) => eprintln!("メニューバーに出せません：{e}"),
            }
            let h2 = h.clone();
            svc.on_status(move |s| {
                update_tray(&h2, s);
                let _ = h2.emit_to("main", "studio://status", s);
            });
            let h3 = h.clone();
            svc.on_job(move |job| {
                let (title, body) = service::job_message(job);
                let _ = h3.notification().builder().title(title).body(body).show();
            });
            let h4 = h.clone();
            svc.on_notice(move |title, body| {
                let _ = h4.notification().builder().title(title).body(body).show();
            });
            // 確かめ終わるまで serve を起動しない（.venv が無いのに起動して何度も落ちないように）
            svc.set_hold(Some("起動時の確認をしています".into()));
            svc.spawn();
            if !hidden {
                show_main(&h);
            } else {
                hide_main(&h);
            }
            let h5 = h.clone();
            std::thread::spawn(move || {
                let res = check_env(&h5, true);
                if res.get("ok").and_then(Value::as_bool) != Some(true) {
                    show_prepare(&h5); // ログイン時の起動でも、必須が足りなければ画面を出す
                }
                // 少し後と 1 日 1 回、裏で詳しく確かめる（Firestore・git fetch。更新があれば知らせる）
                std::thread::sleep(Duration::from_secs(20));
                loop {
                    check_env(&h5, false);
                    std::thread::sleep(Duration::from_secs(24 * 3600));
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            http_request,
            http_bytes,
            set_service,
            set_update_key,
            service_config,
            service_status,
            restart_serve,
            serve_log,
            hide_window,
            quit_app,
            write_log,
            env_check,
            env_last,
            run_fix,
            app_update_install,
            open_external,
            self_check_target,
            self_check_done
        ])
        .build(tauri::generate_context!())
        .expect("アプリを起動できません");
    app.run(|app, event| match event {
        // ⌘Q など：画面に保存していない変更を聞いてから終わる（app.exit からのときは code がある）
        RunEvent::ExitRequested { code: None, api, .. } if !app.state::<Quitting>().0.load(Ordering::SeqCst) => {
            api.prevent_exit();
            request_quit(app);
        }
        // 最後の画面を閉じても終わらない（画面は隠すだけ。閉じる前の確かめは画面の側）
        RunEvent::Exit => {
            if let Some(svc) = app.try_state::<Svc>() {
                svc.shutdown();
            }
            app.state::<KeepAwake>().set(false);
        }
        // すでに常駐しているときに、アプリケーションの一覧・Dock から開いた
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{body_text, civil_from_days, error_text, tray_texts, Status};
    use serde_json::json;

    #[test]
    fn tray_of_connected_body() {
        let s = |mode: &str, api: serde_json::Value| Status { mode: mode.into(), message: String::new(), api: Some(api) };
        assert_eq!(body_text(&s("connected", json!({}))), "本体：つながっています"); // 前の serve
        let ok = s("connected", json!({"host": "mac-mini", "storage": {"ok": true, "missing": [], "error": ""}}));
        assert_eq!(tray_texts(&ok).0, "本体：mac-mini につながっています");
        assert_eq!(tray_texts(&ok).3, None);
        let wait = s("connected", json!({"host": "mac-mini", "storage": {"ok": false, "missing": ["RAID"], "error": ""}}));
        assert!(body_text(&wait).contains("「RAID」"));
        let off = Status { mode: "disconnected".into(), ..Default::default() };
        assert_eq!((tray_texts(&off).0.as_str(), tray_texts(&off).3.as_deref()), ("本体：つながりません", Some("未接続")));
    }

    #[test]
    fn error_text_reads_serve_error() {
        assert_eq!(error_text(404, "{\"error\": \"ありません\"}".as_bytes()), "ありません");
        assert_eq!(error_text(500, b"oops"), "HTTP 500");
    }

    #[test]
    fn days_to_date() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_775), (2026, 11, 18));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }
}
