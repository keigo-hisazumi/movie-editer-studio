//! movie-editer-studio のアプリ側（Rust）。画面（src/）から頼まれること：
//!
//! studio は本体（movie-editer の serve）を動かさず、つなぐだけ（2026-12-30 に分けた。本体は Mac に単体で常駐し、
//! スリープを止める・環境を確かめる・準備をするのも本体が自分でする）。メニューバーにも常駐しない（画面を閉じたら終わる）。
//!
//! - serve への HTTP（`http_request`・バイナリは `http_bytes`）：serve は CORS のヘッダーを返さないので、画面の fetch でなくここから呼ぶ
//! - 本体の見張り（service.rs）：つなぐ本体の URL と合言葉（`set_service`・`set_update_key`・`service_config`）、
//!   つながっているか（`service_status`、変わると `studio://status`）。依頼が終わった通知は ME Hub が出す（studio は出さない）。
//!   本体を動かす API（起動し直す `restart_serve`・準備 `body_call`）は合言葉を付けて呼ぶ
//! - studio 自身の更新（appupdate.rs。`app_update_check`・`app_update_install`）
//! - ME Hub からのリンク（mestudio://open?video=&topic=&serve=）：画面を前に出す。開くのは画面（src/main.ts の openLink）
//! - 作ったショートを Premiere で開く（`open_external`、open.rs）
//! - 思わぬエラーの記録（`write_log`）：Mac は ~/Library/Logs/ME Studio.log
//! - self-check（`--self-check [動画]`）：書き出したアプリで動画を再生できるかを CI で確かめる（`self_check_target`・`self_check_done`）

mod appupdate;
mod open;
mod selfcheck;
mod service;

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;

use selfcheck::SelfCheck;
use service::{Service, ServiceView, Status};

pub const APP_NAME: &str = "ME Studio";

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

/// つなぐ本体の URL を決める（保存して、見張る先を変える）。空なら同じ Mac の本体（http://127.0.0.1:8765）
#[tauri::command]
fn set_service(svc: State<'_, Svc>, url: String) -> Result<ServiceView, String> {
    svc.update_config(|c| c.url = url.trim().trim_end_matches('/').to_string()).map(Into::into)
}

/// 本体を動かす API の合言葉を覚える（空なら忘れる）
#[tauri::command]
fn set_update_key(svc: State<'_, Svc>, key: String) -> Result<ServiceView, String> {
    svc.update_config(|c| c.update_key = key.trim().to_string()).map(Into::into)
}

#[tauri::command]
fn service_config(svc: State<'_, Svc>) -> ServiceView {
    svc.config().into()
}

#[tauri::command]
fn service_status(svc: State<'_, Svc>) -> Status {
    svc.status()
}

/// 本体に起動し直してもらう（処理中・合言葉が違うなどなら、その理由）
#[tauri::command]
async fn restart_serve(app: AppHandle) -> Result<(), String> {
    let svc = Arc::clone(app.state::<Svc>().inner());
    tauri::async_runtime::spawn_blocking(move || svc.restart_body()).await.map_err(|e| e.to_string())?
}

/// 本体の API（/api/service/... など）を合言葉付きで呼ぶ（準備を頼むとき）。HTTP のエラーは status で返す
#[tauri::command]
async fn body_call(app: AppHandle, method: String, path: String, body: Option<String>) -> Result<HttpResponse, String> {
    let svc = Arc::clone(app.state::<Svc>().inner());
    let (status, body) = tauri::async_runtime::spawn_blocking(move || svc.body_call(&method, &path, body)).await.map_err(|e| e.to_string())??;
    Ok(HttpResponse { status, body })
}

/// studio 自身の新しい版を確かめる（Releases の latest.json）。「準備」の項目の形で返す
#[tauri::command]
async fn app_update_check(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || appupdate::check(&app)).await.map_err(|e| e.to_string())
}

/// 確かめた studio の新しい版を入れて、起動し直す（本体は別に動いているので止まらない）
#[tauri::command]
async fn app_update_install(app: AppHandle) -> Result<(), String> {
    appupdate::install(&app).await?;
    app.restart();
}

#[tauri::command]
fn open_external(target: String) -> Result<(), String> {
    open::open_external(&target)
}

/// 画面が確かめ終えてから終わる（⌘Q で、保存していない変更を聞いたあと）
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// 前の版（メニューバーに常駐していた）が作ったログイン時の起動（~/Library/LaunchAgents/<名前>.plist）を外す（Mac だけ）
fn remove_login_items() {
    let Some(home) = std::env::var_os("HOME") else { return };
    for name in [APP_NAME, "movie-editer studio"] {
        let _ = std::fs::remove_file(PathBuf::from(&home).join("Library").join("LaunchAgents").join(format!("{name}.plist")));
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
    if cfg!(target_os = "macos") && check.is_none() {
        remove_login_items();
        // 前の版のログイン時の起動（--hidden）で起動された：画面を出さずに終わる（次のログインからは起動されない）
        if args.iter().any(|a| a == "--hidden") {
            return;
        }
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(check)
        .manage(appupdate::AppUpdate::default())
        .setup(move |app| {
            let h = app.handle().clone();
            let cfg_path = h.path().app_config_dir().unwrap_or_else(|_| std::env::temp_dir()).join("service.json");
            let svc = Service::new(cfg_path);
            app.manage(Arc::clone(&svc));
            show_main(&h);
            // ME Hub からのリンク（mestudio://open?...）：画面を前に出す（どのカットを開くかは画面が読む）
            let h1 = h.clone();
            app.deep_link().on_open_url(move |_| show_main(&h1));
            if h.state::<Option<SelfCheck>>().is_some() {
                return Ok(()); // self-check のときは本体を見ない
            }
            let h2 = h.clone();
            svc.on_status(move |s| {
                let _ = h2.emit_to("main", "studio://status", s);
            });
            svc.spawn();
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
            body_call,
            quit_app,
            write_log,
            app_update_check,
            app_update_install,
            open_external,
            self_check_target,
            self_check_done
        ])
        .build(tauri::generate_context!())
        .expect("アプリを起動できません");
    app.run(|app, event| match event {
        // ⌘Q：画面が開いていれば、保存していない変更を画面に聞いてもらう（画面が quit_app で終わらせる）。
        // 最後の画面を閉じたとき（画面はもう無い）と app.exit（code がある）は、そのまま終わる
        tauri::RunEvent::ExitRequested { code: None, api, .. } => {
            if app.get_webview_window("main").is_some() && app.emit_to("main", "studio://quit-requested", ()).is_ok() {
                api.prevent_exit();
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(svc) = app.try_state::<Svc>() {
                svc.shutdown();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{civil_from_days, error_text};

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
