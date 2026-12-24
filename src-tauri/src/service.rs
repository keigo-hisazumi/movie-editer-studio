//! 常駐（メニューバー）で serve を動かし続ける見張り。
//!
//! - 設定（movie-editer のフォルダ・ポート・スリープさせないか）はアプリの設定フォルダの service.json に置く。
//!   画面（WebView）が開いていなくても、ログイン時の起動からすぐ serve を動かせるように
//! - 2 秒ごとに、子の serve（`shorts serve --watch`、環境変数 SHORTS_SERVICE=1）が動いているかと `/api/status` を見る
//!   - 落ちたら 5 秒置いて起動し直す。1 分に 3 回を超えたら止めて知らせる（設定を変える・「再起動」でやり直す）
//!   - 終了コード 75（serve の `POST /api/service/restart`）なら待たずに起動し直す
//!   - ターミナルで起動した serve がすでにそのポートで動いていたら、それを使い、自分では起動しない
//! - 準備ができていない（起動時の確かめで必須が足りない）間は起動しない（mode: setup。`set_hold`）
//! - 元動画・出力のある外付けのドライブ（/Volumes/…）がまだつながっていなければ、つながるまで待つ（mode: waiting）。
//!   5 分たってもつながらなければ一度知らせる
//! - 「つなぐだけ」（connect）のときは serve を起動しない。別に動いている本体（同じ Mac に常駐させたもの・ほかの Mac）の
//!   `/api/status` を見て、つながっているか（mode: connected・disconnected）を知らせる。起動し直しは本体の API に頼む（`restart_body`）
//! - 状態が変わるたび、依頼が終わるたびに呼び出し側（lib.rs：メニューバー・画面・通知）に知らせる

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::serve::{expand_home, ChildState, ServeProcess};
use crate::setup::missing_volume;

pub const RESTART_CODE: i32 = 75;
const TICK: Duration = Duration::from_secs(2);
const RETRY_AFTER: Duration = Duration::from_secs(5);
const CRASH_WINDOW: Duration = Duration::from_secs(60);
const CRASH_LIMIT: usize = 3;
const VOLUME_NOTICE_AFTER: Duration = Duration::from_secs(300);
/// 同じ Mac の serve の返事を待つ時間と、つなぐだけのとき（ほかの Mac。名前を引くのに時間がかかることがある）の時間
const LOCAL_TIMEOUT: Duration = Duration::from_millis(1500);
const BODY_TIMEOUT: Duration = Duration::from_secs(5);
/// つながらないと知らせるまでに続けて失敗する回数（Wi-Fi の一瞬の途切れでは知らせない）
const MISS_LIMIT: u32 = 3;
/// 本体を起動し直す API の合言葉（movie-editer の shorts/update_key.py と同じ）
const KEY_HEADER: &str = "X-Shorts-Key";
const KEY_FILE: &str = "~/.config/shorts/update-key";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct ServiceConfig {
    /// movie-editer のフォルダ。空なら serve を起動しない（ほかの PC の serve につなぐときなど）
    pub repo: String,
    pub port: u16,
    /// 常駐している間、Mac をスリープさせない（画面は消える）
    pub prevent_sleep: bool,
    /// 初めて起動したときに「ログイン時に起動する」をオンにしたか
    pub autostart_initialized: bool,
    /// つなぐだけ（serve を起動せず、url の本体を使う）
    pub connect: bool,
    /// つなぐ本体の URL（connect のとき）
    pub url: String,
    /// 本体を起動し直すための合言葉（ほかの Mac の本体のとき。同じ Mac なら本体のファイルを読むので空でよい）
    pub update_key: String,
}

/// 画面に渡す設定（合言葉そのものは渡さない）
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ServiceView {
    pub repo: String,
    pub port: u16,
    pub prevent_sleep: bool,
    pub connect: bool,
    pub url: String,
    pub has_key: bool,
}

impl From<ServiceConfig> for ServiceView {
    fn from(c: ServiceConfig) -> Self {
        Self { has_key: !c.update_key.is_empty(), repo: c.repo, port: c.port, prevent_sleep: c.prevent_sleep, connect: c.connect, url: c.url }
    }
}

impl Default for ServiceConfig {
    fn default() -> Self {
        Self {
            repo: String::new(),
            port: 8765,
            prevent_sleep: true,
            autostart_initialized: false,
            connect: false,
            url: String::new(),
            update_key: String::new(),
        }
    }
}

impl ServiceConfig {
    pub fn load(path: &Path) -> Self {
        std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        write_private(path, &text).map_err(|e| e.to_string())
    }

    /// 使う serve の URL（つなぐだけなら設定した本体、そうでなければこの Mac）
    pub fn target(&self) -> String {
        let url = self.url.trim().trim_end_matches('/');
        if self.connect && !url.is_empty() {
            url.to_string()
        } else {
            format!("http://127.0.0.1:{}", self.port)
        }
    }

    /// 使う本体がこの Mac で動いているか
    pub fn body_here(&self) -> bool {
        is_loopback(&self.target())
    }

    /// Mac をスリープさせないようにするか（つなぐだけなら、この Mac が眠っても本体は止まらないので、しない）
    pub fn keep_awake(&self) -> bool {
        self.prevent_sleep && !self.connect
    }
}

/// 自分だけが読めるファイルに書く（合言葉が入るため）
fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?; // 前の版が作ったファイル
        f.write_all(text.as_bytes())
    }
    #[cfg(not(unix))]
    std::fs::write(path, text)
}

/// URL がこの PC（localhost・127.0.0.1・::1）か
pub fn is_loopback(url: &str) -> bool {
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| matches!(h, "localhost" | "127.0.0.1" | "[::1]"))).unwrap_or(false)
}

/// 常駐の様子（画面・メニューバーに出す）
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Status {
    /// off（フォルダ未設定）・setup（準備が終わっていない）・waiting（外付けのドライブを待っている）・starting・
    /// running（自分が起動した serve）・external（ほかで起動した serve）・stopped（落ちて止めた）・
    /// connected・disconnected（つなぐだけのとき、本体につながっている・つながらない）
    pub mode: String,
    pub message: String,
    /// serve の `/api/status`（つながらなければ null）
    pub api: Option<Value>,
}

impl Status {
    pub fn busy(&self) -> bool {
        let jobs = self.api.as_ref().and_then(|a| a.get("jobs"));
        let running = jobs.and_then(|j| j.get("running")).is_some_and(|r| !r.is_null());
        let queued = jobs.and_then(|j| j.get("queued")).and_then(Value::as_u64).unwrap_or(0);
        running || queued > 0
    }

    pub fn outdated(&self) -> bool {
        self.api.as_ref().and_then(|a| a.get("outdated")).and_then(Value::as_bool).unwrap_or(false)
    }
}

/// 落ちたときにどうするか
#[derive(Debug, PartialEq)]
pub enum Next {
    Now,
    After(Duration),
    GiveUp,
}

/// 落ちた時刻の記録（crashes）から、次にどうするかを決める
pub fn after_exit(crashes: &mut Vec<Instant>, now: Instant, code: Option<i32>) -> Next {
    if code == Some(RESTART_CODE) {
        return Next::Now;
    }
    crashes.retain(|t| now.duration_since(*t) < CRASH_WINDOW);
    crashes.push(now);
    if crashes.len() > CRASH_LIMIT {
        Next::GiveUp
    } else {
        Next::After(RETRY_AFTER)
    }
}

/// 最後に終わった依頼（`jobs.last`）が前と変わっていれば、それ
pub fn newly_finished(prev: &Option<String>, api: &Value) -> Option<Value> {
    let last = api.get("jobs")?.get("last")?;
    let id = last.get("id")?.as_str()?;
    let key = format!("{id}:{}", last.get("finished").and_then(Value::as_str).unwrap_or(""));
    if prev.as_deref() == Some(key.as_str()) {
        return None;
    }
    Some(last.clone())
}

/// serve（movie-editer の shorts/notify.py）がこの依頼の通知を自分で出すか（`GET /api/status` の `notify`）。
/// 前の serve は `notify` を返さないので、そのときは studio が出す
pub fn serve_notifies(api: &Value, job: &Value) -> bool {
    let key = if job.get("status").and_then(Value::as_str) == Some("error") { "error" } else { "done" };
    api.get("notify").and_then(|n| n.get(key)).and_then(Value::as_bool).unwrap_or(false)
}

pub fn job_key(job: &Value) -> String {
    format!(
        "{}:{}",
        job.get("id").and_then(Value::as_str).unwrap_or(""),
        job.get("finished").and_then(Value::as_str).unwrap_or("")
    )
}

/// 終わった依頼の知らせの文（題, 本文）
pub fn job_message(job: &Value) -> (String, String) {
    let name = job.get("video").and_then(Value::as_str).unwrap_or("");
    let name = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let what = match job.get("action").and_then(Value::as_str).unwrap_or("") {
        "topics" => "トピック".to_string(),
        "cut" => "カット".to_string(),
        "learn" => "学習".to_string(),
        "short" => "ショート".to_string(),
        "scan" => "一覧の更新".to_string(),
        a => a.to_string(),
    };
    let topics = job
        .get("topics")
        .and_then(Value::as_array)
        .map(|t| t.iter().filter_map(Value::as_i64).map(|n| n.to_string()).collect::<Vec<_>>().join("・"))
        .filter(|s| !s.is_empty())
        .map(|s| format!("（{s}）"))
        .unwrap_or_default();
    if job.get("status").and_then(Value::as_str) == Some("error") {
        let err = job.get("error").and_then(Value::as_str).unwrap_or("").lines().next().unwrap_or("").to_string();
        (format!("{name} の{what}{topics}が失敗しました"), err)
    } else {
        (format!("{name} の{what}{topics}ができました"), String::new())
    }
}

type Listener = Box<dyn Fn(&Status) + Send + Sync>;
type JobListener = Box<dyn Fn(&Value) + Send + Sync>;
type NoticeListener = Box<dyn Fn(&str, &str) + Send + Sync>;

pub struct Service {
    pub proc: ServeProcess,
    config_path: PathBuf,
    config: Mutex<ServiceConfig>,
    status: Mutex<Status>,
    restart: AtomicBool,
    changed: AtomicBool,
    stopping: AtomicBool,
    on_status: Mutex<Option<Listener>>,
    on_job: Mutex<Option<JobListener>>,
    on_notice: Mutex<Option<NoticeListener>>,
    hold: Mutex<Option<String>>,
}

impl Service {
    pub fn new(config_path: PathBuf, log_path: PathBuf) -> Arc<Self> {
        let config = ServiceConfig::load(&config_path);
        let proc = ServeProcess::default();
        proc.set_log_file(log_path);
        Arc::new(Self {
            proc,
            config_path,
            config: Mutex::new(config),
            status: Mutex::new(Status { mode: "off".into(), ..Default::default() }),
            restart: AtomicBool::new(false),
            changed: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
            on_status: Mutex::new(None),
            on_job: Mutex::new(None),
            on_notice: Mutex::new(None),
            hold: Mutex::new(None),
        })
    }

    pub fn on_status(&self, f: impl Fn(&Status) + Send + Sync + 'static) {
        *self.on_status.lock().unwrap() = Some(Box::new(f));
    }

    pub fn on_job(&self, f: impl Fn(&Value) + Send + Sync + 'static) {
        *self.on_job.lock().unwrap() = Some(Box::new(f));
    }

    /// 知らせ（題, 本文）。外付けのドライブがつながらないときなど
    pub fn on_notice(&self, f: impl Fn(&str, &str) + Send + Sync + 'static) {
        *self.on_notice.lock().unwrap() = Some(Box::new(f));
    }

    fn notice(&self, title: &str, body: &str) {
        if let Some(f) = self.on_notice.lock().unwrap().as_ref() {
            f(title, body);
        }
    }

    /// 準備ができていない理由（Some の間は serve を起動しない。動いているものは止めない）
    pub fn set_hold(&self, why: Option<String>) {
        *self.hold.lock().unwrap() = why;
    }

    pub fn config(&self) -> ServiceConfig {
        self.config.lock().unwrap().clone()
    }

    pub fn update_config(&self, f: impl FnOnce(&mut ServiceConfig)) -> Result<ServiceConfig, String> {
        let mut c = self.config.lock().unwrap();
        let before = c.clone();
        f(&mut c);
        c.save(&self.config_path)?;
        if c.repo != before.repo || c.port != before.port || c.connect != before.connect || c.url != before.url {
            self.changed.store(true, Ordering::SeqCst);
        }
        Ok(c.clone())
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// 子の serve を止めて起動し直す（ほかで起動した serve は止められない）
    pub fn restart(&self) {
        self.restart.store(true, Ordering::SeqCst);
    }

    /// 見張りをやめて serve を止める（アプリを終わらせるとき）
    pub fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.proc.note("アプリを終わらせるので serve を止めます");
        self.proc.stop();
    }

    fn set_status(&self, s: Status) {
        let changed = {
            let mut cur = self.status.lock().unwrap();
            let changed = *cur != s;
            *cur = s.clone();
            changed
        };
        if changed {
            if let Some(f) = self.on_status.lock().unwrap().as_ref() {
                f(&s);
            }
        }
    }

    /// つなぐだけのとき、本体の API で起動し直してもらう（依頼の処理中・合言葉が違うなどなら、その理由）
    pub fn restart_body(&self) -> Result<(), String> {
        tls_init();
        let cfg = self.config();
        let mut key = cfg.update_key.trim().to_string();
        if key.is_empty() && cfg.body_here() {
            key = std::fs::read_to_string(expand_home(KEY_FILE)).unwrap_or_default().trim().to_string();
        }
        if key.is_empty() {
            return Err("合言葉がまだありません。「設定」の「合言葉」に、本体のある Mac の合言葉を入れてください".into());
        }
        let url = format!("{}/api/service/restart", cfg.target());
        tauri::async_runtime::block_on(async move {
            let client = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().map_err(|e| e.to_string())?;
            let r = client
                .post(&url)
                .header("Content-Type", "application/json")
                .header(KEY_HEADER, key)
                .body("{}")
                .send()
                .await
                .map_err(|_| "本体につながりません".to_string())?;
            let status = r.status().as_u16();
            let body = r.bytes().await.unwrap_or_default();
            if status < 400 {
                Ok(())
            } else {
                Err(crate::error_text(status, &body))
            }
        })
    }

    fn fetch(base: &str, timeout: Duration) -> Option<Value> {
        tls_init();
        let url = format!("{base}/api/status");
        tauri::async_runtime::block_on(async move {
            let client = reqwest::Client::builder().timeout(timeout).build().ok()?;
            let r = client.get(&url).send().await.ok()?;
            if !r.status().is_success() {
                // 前の serve（/api/status が無い）でも、動いてはいる
                return Some(Value::Null);
            }
            let bytes = r.bytes().await.ok()?;
            Some(serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
        })
    }

    /// 見張りを始める（別のスレッド）
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        std::thread::Builder::new().name("serve-watch".into()).spawn(move || me.run()).expect("見張りを始められません");
    }

    fn start_child(&self, cfg: &ServiceConfig) -> Result<(), String> {
        let repo = expand_home(&cfg.repo);
        self.proc.note(&format!("serve を起動します（{}）", repo.display()));
        self.proc.start(&repo, cfg.port, &["--watch"], true)
    }

    /// 終わった依頼があれば知らせる。here は、本体がこの Mac で動いているか（本体が自分で出す通知は、本体のある Mac にしか出ない）
    fn notice_job(&self, api: &Value, here: bool, last_job: &mut Option<String>, first_api: &mut bool) {
        if let Some(job) = newly_finished(last_job, api) {
            let key = job_key(&job);
            // 起動して最初に見たものは前の依頼なので知らせない。同じ Mac の serve が自分で通知を出すものも出さない
            if !*first_api && !(here && serve_notifies(api, &job)) {
                if let Some(f) = self.on_job.lock().unwrap().as_ref() {
                    f(&job);
                }
            }
            *last_job = Some(key);
        }
        *first_api = false;
    }

    fn run(&self) {
        let mut target = String::new();
        let mut misses = 0u32;
        let mut crashes: Vec<Instant> = Vec::new();
        let mut wait_until: Option<Instant> = None;
        let mut gave_up: Option<String> = None;
        let mut last_job: Option<String> = None;
        let mut first_api = true;
        let mut volume_since: Option<Instant> = None;
        let mut volume_noticed = false;
        while !self.stopping.load(Ordering::SeqCst) {
            let cfg = self.config();
            if self.changed.swap(false, Ordering::SeqCst) {
                self.proc.stop();
                gave_up = None;
                crashes.clear();
                wait_until = None;
            }
            if self.restart.swap(false, Ordering::SeqCst) {
                self.proc.note("serve を再起動します");
                self.proc.stop();
                gave_up = None;
                crashes.clear();
                wait_until = None;
            }
            let base = cfg.target();
            if base != target {
                // 別の本体にした：前の本体の最後の依頼と比べない
                target = base.clone();
                last_job = None;
                first_api = true;
                misses = 0;
            }
            if cfg.connect {
                self.proc.stop();
                let api = Self::fetch(&base, BODY_TIMEOUT);
                misses = if api.is_some() { 0 } else { misses + 1 };
                if self.config() != cfg {
                    continue; // 待っている間に設定が変わった
                }
                if api.is_some() || misses >= MISS_LIMIT || self.status().mode != "connected" {
                    let (mode, message) = if api.is_some() { ("connected", String::new()) } else { ("disconnected", format!("{base} の本体につながりません")) };
                    let api = api.filter(|a| !a.is_null());
                    if let Some(a) = &api {
                        self.notice_job(a, cfg.body_here(), &mut last_job, &mut first_api);
                    }
                    self.set_status(Status { mode: mode.into(), message, api });
                }
                std::thread::sleep(TICK);
                continue;
            }
            if cfg.repo.trim().is_empty() {
                self.proc.stop();
                let api = Self::fetch(&base, LOCAL_TIMEOUT);
                let mode = if api.is_some() { "external" } else { "off" };
                self.set_status(Status { mode: mode.into(), message: "movie-editer のフォルダが設定されていません".into(), api });
                std::thread::sleep(TICK);
                continue;
            }
            let mut mode = "running";
            let mut message = String::new();
            match self.proc.state() {
                ChildState::Running => {}
                ChildState::Exited(code) => {
                    self.proc.note(&format!("serve が終わりました（終了コード {code:?}）"));
                    match after_exit(&mut crashes, Instant::now(), code) {
                        Next::Now => wait_until = None,
                        Next::After(d) => wait_until = Some(Instant::now() + d),
                        Next::GiveUp => {
                            let tail: String = self.proc.log().lines().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                            gave_up = Some(format!("serve が 1 分に {} 回以上落ちたので止めました。\n{tail}", CRASH_LIMIT + 1));
                            self.proc.note("serve が何度も落ちるので、起動し直すのをやめました");
                        }
                    }
                    mode = "starting";
                }
                ChildState::None => mode = "starting",
            }
            let api = Self::fetch(&base, LOCAL_TIMEOUT);
            if mode == "starting" {
                if let Some(why) = &gave_up {
                    mode = "stopped";
                    message = why.clone();
                } else if api.is_some() {
                    mode = "external"; // ターミナルなどで起動した serve
                } else if let Some(why) = self.hold.lock().unwrap().clone() {
                    mode = "setup";
                    message = why;
                } else if let Some(vol) = missing_volume(&expand_home(&cfg.repo)) {
                    mode = "waiting";
                    message = format!("外付けのドライブ「{vol}」がつながるのを待っています");
                    let since = *volume_since.get_or_insert_with(Instant::now);
                    if !volume_noticed && since.elapsed() >= VOLUME_NOTICE_AFTER {
                        volume_noticed = true;
                        self.notice("外付けのドライブがつながりません", &format!("「{vol}」がつながると serve を起動します"));
                    }
                } else if wait_until.is_none_or(|t| Instant::now() >= t) {
                    volume_since = None;
                    volume_noticed = false;
                    wait_until = None;
                    if let Err(e) = self.start_child(&cfg) {
                        self.proc.note(&e);
                        gave_up = Some(e.clone());
                        mode = "stopped";
                        message = e;
                    }
                }
            } else if api.is_none() {
                mode = "starting"; // 起動中（まだ答えない）
            }
            if let Some(a) = api.as_ref().filter(|a| !a.is_null()) {
                self.notice_job(a, true, &mut last_job, &mut first_api);
            }
            self.set_status(Status { mode: mode.into(), message, api: api.filter(|a| !a.is_null()) });
            std::thread::sleep(TICK);
        }
    }
}

/// reqwest の Client を作る前に、rustls の暗号の実装（ring）を登録する（何度呼んでもよい）。
/// tauri-plugin-updater が reqwest の rustls-no-provider を有効にするので、登録しないと Client を作るときに落ちる
pub fn tls_init() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    // ring の版は耐量子の鍵交換が無いので deprecated だが、updater がもう ring を使っている（aws-lc-rs は C のビルドが要る）
    #[allow(deprecated)]
    ONCE.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn fetch_without_serve_does_not_panic() {
        // 何も待ち受けていないポート：落ちずに None（前は暗号の実装が無くて panic し、見張りが止まっていた）
        assert!(super::Service::fetch("http://127.0.0.1:1", super::LOCAL_TIMEOUT).is_none());
    }

    use super::*;
    use serde_json::json;

    #[test]
    fn restart_code_restarts_now() {
        let mut c = Vec::new();
        assert_eq!(after_exit(&mut c, Instant::now(), Some(RESTART_CODE)), Next::Now);
        assert!(c.is_empty());
    }

    #[test]
    fn gives_up_after_many_crashes() {
        let mut c = Vec::new();
        let t = Instant::now();
        for i in 0..CRASH_LIMIT {
            assert_eq!(after_exit(&mut c, t + Duration::from_secs(i as u64), Some(1)), Next::After(RETRY_AFTER));
        }
        assert_eq!(after_exit(&mut c, t + Duration::from_secs(10), Some(1)), Next::GiveUp);
        // 1 分たてば数え直す
        let mut c2 = vec![t, t, t];
        assert_eq!(after_exit(&mut c2, t + Duration::from_secs(120), None), Next::After(RETRY_AFTER));
        assert_eq!(c2.len(), 1);
    }

    #[test]
    fn config_roundtrip_and_defaults() {
        let dir = std::env::temp_dir().join(format!("studio-svc-{}", std::process::id()));
        let p = dir.join("service.json");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(ServiceConfig::load(&p), ServiceConfig::default());
        let c = ServiceConfig { repo: "~/Developer/movie-editer".into(), ..Default::default() };
        c.save(&p).unwrap();
        assert_eq!(ServiceConfig::load(&p), c);
        std::fs::write(&p, r#"{"repo": "/x"}"#).unwrap();
        let l = ServiceConfig::load(&p);
        assert_eq!((l.repo.as_str(), l.port, l.prevent_sleep), ("/x", 8765, true));
        // 前の版の service.json では、今までどおり studio が serve を起動する
        assert!(!l.connect && l.keep_awake() && l.body_here());
        assert_eq!(l.target(), "http://127.0.0.1:8765");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn config_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("studio-svc-key-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("service.json");
        std::fs::write(&p, "{}").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        let c = ServiceConfig { update_key: "himitsu".into(), ..Default::default() };
        c.save(&p).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(ServiceConfig::load(&p).update_key, "himitsu");
        // 画面には合言葉そのものを渡さない
        let v = serde_json::to_string(&ServiceView::from(c)).unwrap();
        assert!(v.contains("\"has_key\":true") && !v.contains("himitsu"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn connect_only_target() {
        let c = ServiceConfig { repo: "/x".into(), connect: true, url: "http://mac-mini.local:8765/".into(), ..Default::default() };
        assert_eq!(c.target(), "http://mac-mini.local:8765");
        assert!(!c.body_here() && !c.keep_awake());
        let c = ServiceConfig { connect: true, url: "http://localhost:8765".into(), ..Default::default() };
        assert!(c.body_here() && !c.keep_awake());
        assert!(!is_loopback("http://192.168.1.5:8765") && !is_loopback("x"));
        assert!(is_loopback("http://[::1]:8765"));
    }

    /// 1 回ごとに決めた返事をする小さな HTTP サーバー。来たリクエストを返す
    fn fake_body(replies: Vec<(u16, String)>) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for (code, body) in replies {
                let Ok((mut s, _)) = l.accept() else { return };
                let mut buf = vec![0u8; 8192];
                let n = s.read(&mut buf).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buf[..n]).into_owned());
                let _ = write!(s, "HTTP/1.1 {code} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        (url, rx)
    }

    fn service_with(name: &str, c: &ServiceConfig) -> (Arc<Service>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("studio-svc-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        c.save(&dir.join("service.json")).unwrap();
        (Service::new(dir.join("service.json"), dir.join("serve.log")), dir)
    }

    fn wait(cond: impl Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(20);
        while Instant::now() < end {
            if cond() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[test]
    fn connect_only_watches_body_without_child() {
        let status = |id: &str| {
            json!({"host": "mac-mini", "notify": {"done": true, "error": true}, "jobs": {"running": null, "queued": 0, "last": {"id": id, "finished": id, "action": "cut", "video": "a.mp4", "status": "done"}}}).to_string()
        };
        let (url, _rx) = fake_body(vec![(200, status("a")), (200, status("b"))]);
        // 前に使っていた movie-editer のフォルダが残っていても、つなぐだけなら起動しない
        let c = ServiceConfig { repo: "/no/such/movie-editer".into(), connect: true, url, ..Default::default() };
        let (svc, dir) = service_with("connect", &c);
        let modes = Arc::new(Mutex::new(Vec::new()));
        let m = Arc::clone(&modes);
        svc.on_status(move |s| m.lock().unwrap().push(s.mode.clone()));
        svc.spawn();
        assert!(wait(|| svc.status().mode == "connected"));
        assert_eq!(svc.status().api.unwrap()["host"], "mac-mini");
        assert!(wait(|| svc.status().mode == "disconnected")); // 2 回答えたあと、つながらなくなる
        assert_eq!(*modes.lock().unwrap(), vec!["connected", "connected", "disconnected"]);
        assert_eq!(svc.proc.state(), ChildState::None);
        assert!(!svc.proc.log().contains("起動します"));
        svc.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn jobs_of_body_on_other_mac_are_always_noticed() {
        let (svc, dir) = service_with("notice", &ServiceConfig::default());
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = Arc::clone(&got);
        svc.on_job(move |j| g.lock().unwrap().push(j["id"].as_str().unwrap().to_string()));
        let api = |id: &str| json!({"notify": {"done": true, "error": true}, "jobs": {"last": {"id": id, "status": "done"}}});
        let (mut last, mut first) = (None, true);
        svc.notice_job(&api("a"), false, &mut last, &mut first); // 最初に見たものは知らせない
        svc.notice_job(&api("b"), false, &mut last, &mut first); // 本体の通知は本体のある Mac に出るので、こちらでも出す
        svc.notice_job(&api("b"), false, &mut last, &mut first);
        svc.notice_job(&api("c"), true, &mut last, &mut first); // 同じ Mac なら本体が出す
        assert_eq!(*got.lock().unwrap(), vec!["b"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_body_sends_key() {
        let (url, rx) = fake_body(vec![(202, "{}".into()), (409, r#"{"error": "処理中です"}"#.into())]);
        let c = ServiceConfig { connect: true, url, update_key: " abcde-fghij ".into(), ..Default::default() };
        let (svc, dir) = service_with("restart", &c);
        assert_eq!(svc.restart_body(), Ok(()));
        let req = rx.recv().unwrap().to_lowercase();
        assert!(req.starts_with("post /api/service/restart") && req.contains("x-shorts-key: abcde-fghij") && req.contains("content-type: application/json"));
        assert_eq!(svc.restart_body(), Err("処理中です".into()));
        svc.update_config(|c| {
            c.url = "http://mac-mini.local:8765".into();
            c.update_key = String::new();
        })
        .unwrap();
        assert!(svc.restart_body().unwrap_err().contains("合言葉")); // つなぐ前に知らせる
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn busy_and_outdated() {
        let s = Status { mode: "running".into(), message: String::new(), api: Some(json!({"jobs": {"running": null, "queued": 2}, "outdated": true})) };
        assert!(s.busy() && s.outdated());
        let s = Status { api: Some(json!({"jobs": {"running": null, "queued": 0}})), ..Default::default() };
        assert!(!s.busy() && !s.outdated());
    }

    #[test]
    fn finished_job_is_noticed_once() {
        let api = json!({"jobs": {"last": {"id": "a", "finished": "t1", "action": "cut", "video": "m/20261017.mp4", "topics": [3, 5], "status": "done"}}});
        let job = newly_finished(&None, &api).unwrap();
        assert!(newly_finished(&Some(job_key(&job)), &api).is_none());
        assert_eq!(job_message(&job).0, "20261017 のカット（3・5）ができました");
        let err = json!({"id": "b", "action": "topics", "video": "x.mp4", "status": "error", "error": "失敗した\n詳しく"});
        assert!(!serve_notifies(&json!({}), &err));
        assert!(serve_notifies(&json!({"notify": {"done": false, "error": true}}), &err));
        assert!(!serve_notifies(&json!({"notify": {"done": false, "error": true}}), &api["jobs"]["last"]));
        assert_eq!(job_message(&err), ("x のトピックが失敗しました".to_string(), "失敗した".to_string()));
    }
}

