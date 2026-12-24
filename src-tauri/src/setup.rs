//! 起動時の環境の確かめと「準備」の画面の直し（Mac）。
//!
//! - studio 自身が確かめる（movie-editer がまだ無くても確かめられるもの）：Homebrew・git・python3.12・Node.js・
//!   movie-editer のフォルダ（無ければ GitHub から clone できるか）
//! - movie-editer があれば、その `shorts doctor --json`（.venv が無ければ python3.12 で）の項目を足す
//! - 項目の形は doctor と同じ（`{id, title, status, required, detail, fix}`）。studio が直せるものは fix の kind を
//!   `brew`（Homebrew で入れる）・`clone`（movie-editer を clone する）にする
//! - 直す（`run_fix`）ときは、コマンドの出力を 1 行ずつ画面に知らせる（`shorts setup --json` の行は読んで文にする）

use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::serve::{expand_home, path_with_extras, venv_python};

pub const REPO_URL: &str = "https://github.com/keigo-hisazumi/movie-editer.git";
/// movie-editer を置く既定の場所（外付けの RAID には置かない：ログインしたときにまだつながっていないことがある）
pub const DEFAULT_REPO: &str = "~/Developer/movie-editer";

fn command(program: &str) -> Command {
    let mut c = Command::new(program);
    c.env("PATH", path_with_extras())
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("GIT_TERMINAL_PROMPT", "0") // ログインしていなければパスワードを聞かずに失敗させる
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .stdin(Stdio::null());
    c
}

/// PATH（Homebrew などを足したもの）から実行ファイルを探す
pub fn which(name: &str) -> Option<PathBuf> {
    path_with_extras().split(':').map(|d| Path::new(d).join(name)).find(|p| p.is_file())
}

/// コマンドを実行し、終わるまで（timeout まで）待って（成功したか, 出力）を返す
pub fn run_capture(mut cmd: Command, timeout: Duration) -> (bool, String) {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (false, e.to_string()),
    };
    let mut readers = Vec::new();
    for out in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)]
        .into_iter()
        .flatten()
    {
        readers.push(std::thread::spawn(move || {
            let mut out = out;
            let mut s = Vec::new();
            let _ = out.read_to_end(&mut s);
            String::from_utf8_lossy(&s).into_owned()
        }));
    }
    let end = Instant::now() + timeout;
    let ok = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.success(),
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let text = readers.into_iter().filter_map(|r| r.join().ok()).collect::<Vec<_>>().join("");
    (ok, text)
}

fn item(id: &str, title: &str, status: &str, required: bool, detail: &str, fix: Value) -> Value {
    json!({"id": id, "title": title, "status": status, "required": required, "detail": detail, "fix": fix})
}

fn brew_fix(packages: &[&str]) -> Value {
    json!({"kind": "brew", "packages": packages, "help": format!("brew install {}", packages.join(" "))})
}

/// movie-editer のフォルダらしいか（shorts/ がある）
pub fn is_repo(p: &Path) -> bool {
    p.join("shorts").join("__init__.py").is_file()
}

/// Homebrew・git・python3.12・Node.js（studio 自身が確かめるもの）
pub fn host_items() -> Vec<Value> {
    let mut items = Vec::new();
    let brew = which("brew");
    if brew.is_some() {
        items.push(item("brew", "Homebrew", "ok", true, "", Value::Null));
    } else {
        let cmd = r#"/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)""#;
        items.push(item(
            "brew",
            "Homebrew",
            "missing",
            true,
            "ほかのものを入れるのに使います",
            json!({"kind": "manual", "help": "ターミナルを開いて、下のコマンドを貼り付けて実行する（Mac のパスワードを聞かれます）。終わったら「確かめ直す」", "command": cmd, "url": "https://brew.sh/ja/", "open": "terminal"}),
        ));
    }
    for (id, title, bin, pkg, required, why) in [
        ("git", "git", "git", "git", true, "movie-editer などを GitHub から入れる・新しくするのに使います"),
        ("python", "Python 3.12", "python3.12", "python@3.12", true, "movie-editer を動かします"),
        ("node", "Node.js", "node", "node", false, "Premiere のパネルを入れるのに使います"),
    ] {
        if which(bin).is_some() {
            items.push(item(id, title, "ok", required, "", Value::Null));
        } else {
            let fix = if brew.is_some() { brew_fix(&[pkg]) } else { json!({"kind": "manual", "help": "先に Homebrew を入れる"}) };
            items.push(item(id, title, "missing", required, why, fix));
        }
    }
    items
}

/// GitHub の movie-editer を読めるか（private なのでログインが要る）
pub fn can_read_github() -> Result<(), String> {
    let mut c = command("git");
    c.args(["ls-remote", "--heads", REPO_URL, "main"]);
    let (ok, out) = run_capture(c, Duration::from_secs(20));
    if ok {
        Ok(())
    } else {
        Err(out.lines().last().unwrap_or("").to_string())
    }
}

/// movie-editer のフォルダの項目（無ければ clone の直し）
pub fn repo_item(repo: &str, git_ok: bool) -> Value {
    let title = "movie-editer のフォルダ";
    let p = expand_home(repo.trim());
    if !repo.trim().is_empty() && is_repo(&p) {
        return item("repo", title, "ok", true, &p.display().to_string(), Value::Null);
    }
    let dest = expand_home(DEFAULT_REPO);
    if is_repo(&dest) {
        // 前に入れたものがある：設定に書くだけ
        return item("repo", title, "missing", true, "設定されていません", json!({"kind": "clone", "dest": DEFAULT_REPO, "label": "使う"}));
    }
    let detail = if repo.trim().is_empty() { "まだ入っていません".to_string() } else { format!("{} に movie-editer がありません", p.display()) };
    if !git_ok {
        return item("repo", title, "missing", true, &detail, json!({"kind": "manual", "help": "先に git を入れる"}));
    }
    match can_read_github() {
        Ok(()) => item("repo", title, "missing", true, &detail, json!({"kind": "clone", "dest": DEFAULT_REPO, "label": "入れる"})),
        Err(e) => item(
            "repo",
            title,
            "missing",
            true,
            &format!("{detail}。GitHub から読めません（{e}）"),
            json!({"kind": "manual", "help": "GitHub にログインする：ターミナルで下のコマンドを実行し、案内に従う（gh が無ければ先に brew install gh）。終わったら「確かめ直す」", "command": "gh auth login --web --git-protocol https && gh auth setup-git", "open": "terminal", "url": "https://github.com/login"}),
        ),
    }
}

/// movie-editer で shorts を動かす python（.venv が無ければ python3.12）
fn shorts_python(repo: &Path) -> PathBuf {
    let v = venv_python(repo);
    if v.exists() {
        v
    } else {
        which("python3.12").unwrap_or_else(|| PathBuf::from("python3.12"))
    }
}

/// `shorts doctor --json` の項目。動かなければその理由の項目 1 つ
pub fn doctor_items(repo: &Path, quick: bool) -> Vec<Value> {
    let mut c = command(&shorts_python(repo).display().to_string());
    c.args(["-m", "shorts", "doctor", "--json"]).current_dir(repo);
    if quick {
        c.arg("--quick");
    }
    let (_, out) = run_capture(c, Duration::from_secs(if quick { 60 } else { 180 }));
    parse_doctor(&out)
}

/// doctor の出力（最後の JSON の行）から項目を読む。ffmpeg は studio が Homebrew で入れられるようにする
pub fn parse_doctor(out: &str) -> Vec<Value> {
    let res = out.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok().filter(|v| v.get("items").is_some()));
    let Some(res) = res else {
        let tail: String = out.lines().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        return vec![item("doctor", "movie-editer の確認（shorts doctor）", "error", true, &format!("確かめられませんでした：\n{tail}"), json!({"kind": "manual", "help": "movie-editer を新しくする（git pull）か、下の出力を Claude に見せる"}))];
    };
    let mut items: Vec<Value> = res.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    for i in items.iter_mut() {
        if i.get("id").and_then(Value::as_str) == Some("ffmpeg") && i.get("status").and_then(Value::as_str) == Some("missing") && which("brew").is_some() {
            i["fix"] = brew_fix(&["ffmpeg"]);
        }
    }
    items
}

/// 全部の確かめ（必須がすべて ok なら ok）
pub fn check(repo: &str, quick: bool) -> Value {
    let mut items = host_items();
    let git_ok = items.iter().any(|i| i["id"] == "git" && i["status"] == "ok");
    let r = repo_item(repo, git_ok);
    let repo_ok = r["status"] == "ok";
    items.push(r);
    if repo_ok {
        let r = expand_home(repo);
        items.extend(doctor_items(&r, quick));
        mark_waiting(&mut items, missing_volume(&r));
        add_rust(&mut items, which("cargo").is_some(), which("brew").is_some());
    }
    let ok = items.iter().filter(|i| i["required"] == true).all(|i| i["status"] == "ok" || i["waiting"] == true);
    json!({"ok": ok, "repo": repo, "quick": quick, "items": items})
}

/// つなぐだけのときの確かめ。本体は別に動いているので、この Mac に足りないものがあっても止めない（ok はいつも true）。
/// 本体がこの Mac にあれば（here）、movie-editer の確かめも任意の項目として出す
pub fn check_connect(repo: &str, url: &str, here: bool, quick: bool) -> Value {
    let detail = if here { format!("{url}（この Mac に常駐している本体）") } else { format!("{url}（この Mac では本体を動かしません）") };
    let mut items = vec![item("connect", "つなぐ本体", "ok", false, &detail, Value::Null)];
    let r = expand_home(repo.trim());
    if here && !repo.trim().is_empty() && is_repo(&r) {
        items.extend(host_items());
        items.extend(doctor_items(&r, quick));
        mark_waiting(&mut items, missing_volume(&r));
        add_rust(&mut items, which("cargo").is_some(), which("brew").is_some());
        for i in items.iter_mut() {
            i["required"] = json!(false);
        }
    }
    json!({"ok": true, "repo": repo, "quick": quick, "connect": true, "items": items})
}

/// 声の処理がまだ入っていなくて Rust（cargo）が無ければ、声の処理の前に Rust の項目を足す
/// （ノイズ除去の deepfilterlib は Mac 向けの出来上がったものが無く、入れるときに Rust でビルドする）
pub fn add_rust(items: &mut Vec<Value>, has_cargo: bool, has_brew: bool) {
    if has_cargo {
        return;
    }
    let Some(at) = items.iter().position(|i| i["id"] == "voice" && !matches!(i["status"].as_str(), Some("ok") | Some("skip"))) else { return };
    let fix = if has_brew { brew_fix(&["rust"]) } else { json!({"kind": "manual", "help": "先に Homebrew を入れる"}) };
    items.insert(at, item("rust", "Rust（声の処理を入れるのに使う）", "missing", false, "ノイズ除去（DeepFilterNet）をビルドするのに使います", fix));
}

/// 外付けのドライブがまだつながっていない（ログイン直後など）なら、元動画・出力の項目は「待っている」にする
/// （準備が足りないことにはしない。serve は常駐がつながるまで待ってから起動する）
pub fn mark_waiting(items: &mut [Value], volume: Option<String>) {
    let Some(vol) = volume else { return };
    for i in items.iter_mut().filter(|i| matches!(i["id"].as_str(), Some("video_dir") | Some("output")) && i["status"] != "ok") {
        i["status"] = json!("warn");
        i["waiting"] = json!(true);
        i["detail"] = json!(format!("外付けのドライブ「{vol}」がつながっていません（つながったら serve を起動します）"));
    }
}

/// 更新がある（doctor の update の項目が warn で直し方が setup update か、studio 自身の更新（app-update）が warn）
pub fn has_update(res: &Value) -> bool {
    res.get("items").and_then(Value::as_array).is_some_and(|items| {
        items.iter().any(|i| {
            (i["id"] == "update" && i["status"] == "warn" && i["fix"]["setup"] == "update")
                || (i["id"] == "app-update" && i["status"] == "warn")
        })
    })
}

/// `shorts setup --json` の 1 行を人向けの文にする（done なら Some(ok)）
pub fn setup_line(line: &str) -> (String, Option<bool>) {
    let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { return (line.to_string(), None) };
    let msg = v.get("message").or_else(|| v.get("line")).and_then(Value::as_str).unwrap_or("").to_string();
    match v.get("event").and_then(Value::as_str) {
        Some("done") => (msg, Some(v.get("ok").and_then(Value::as_bool).unwrap_or(false))),
        Some("step") => (format!("▶ {msg}"), None),
        _ => (msg, None),
    }
}

/// 直すコマンドを組み立てる
pub fn fix_command(kind: &str, repo: &str, arg: &str, extra: &[String]) -> Result<Command, String> {
    match kind {
        "brew" => {
            let brew = which("brew").ok_or("Homebrew が見つかりません")?;
            let mut c = command(&brew.display().to_string());
            c.arg("install").args(arg.split_whitespace());
            Ok(c)
        }
        "clone" => {
            let dest = expand_home(arg);
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{} を作れません：{e}", parent.display()))?;
            }
            let mut c = command("git");
            c.args(["clone", "--progress", REPO_URL]).arg(&dest);
            Ok(c)
        }
        "setup" => {
            let r = expand_home(repo);
            if !is_repo(&r) {
                return Err("movie-editer のフォルダがありません".into());
            }
            let mut c = command(&shorts_python(&r).display().to_string());
            c.args(["-m", "shorts", "setup", arg, "--json"]).args(extra).current_dir(&r);
            Ok(c)
        }
        _ => Err(format!("知らない直し方です：{kind}")),
    }
}

/// コマンドを実行し、出力の行を 1 行ずつ on_line に渡す。`shorts setup` の done の行があればその ok、無ければ終了コード
pub fn run_streaming(mut cmd: Command, on_line: impl Fn(&str) + Send + Sync + 'static) -> Result<(), String> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("起動できません：{e}"))?;
    let on_line = std::sync::Arc::new(on_line);
    let done: std::sync::Arc<std::sync::Mutex<Option<(bool, String)>>> = Default::default();
    let mut threads = Vec::new();
    for out in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)]
        .into_iter()
        .flatten()
    {
        let f = std::sync::Arc::clone(&on_line);
        let done = std::sync::Arc::clone(&done);
        threads.push(std::thread::spawn(move || {
            // git clone の進み具合は \r で書き直すので、\r でも区切る
            let mut r = BufReader::new(out);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                let mut byte = [0u8; 1];
                let mut got = false;
                while r.read(&mut byte).map(|n| n > 0).unwrap_or(false) {
                    got = true;
                    if byte[0] == b'\n' || byte[0] == b'\r' {
                        break;
                    }
                    buf.push(byte[0]);
                }
                if !got {
                    break;
                }
                let line = String::from_utf8_lossy(&buf).into_owned();
                if line.trim().is_empty() {
                    continue;
                }
                let (text, ok) = setup_line(&line);
                if let Some(ok) = ok {
                    *done.lock().unwrap() = Some((ok, text.clone()));
                }
                f(&text);
            }
        }));
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    for t in threads {
        let _ = t.join();
    }
    let result = done.lock().unwrap().take();
    match result {
        Some((true, _)) => Ok(()),
        Some((false, msg)) => Err(msg),
        None if status.success() => Ok(()),
        None => Err(format!("失敗しました（終了コード {:?}）", status.code())),
    }
}

/// config.local.yaml（無ければ config.yaml）の先頭の段のキーの値（video_dir・output_root。読めなければ None）
pub fn top_level_value(repo: &Path, key: &str) -> Option<String> {
    for name in ["config.local.yaml", "config.yaml"] {
        let Ok(text) = std::fs::read_to_string(repo.join(name)) else { continue };
        for line in text.lines() {
            let Some(rest) = line.strip_prefix(key).and_then(|r| r.strip_prefix(':')) else { continue };
            let v = rest.split(" #").next().unwrap_or("").trim().trim_matches(['"', '\'']).to_string();
            if !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

/// 元動画・出力のフォルダのうち、つながっていない外付けのドライブ（/Volumes/名前）の名前
pub fn missing_volume(repo: &Path) -> Option<String> {
    ["video_dir", "output_root"].iter().filter_map(|k| top_level_value(repo, k)).find_map(|v| {
        let p = expand_home(&v);
        let name = p.strip_prefix("/Volumes").ok()?.components().next()?;
        let root = Path::new("/Volumes").join(name.as_os_str());
        (!root.exists()).then(|| name.as_os_str().to_string_lossy().into_owned())
    })
}

/// 外部のもの（ターミナル・フルディスクアクセスの設定・URL）を開く
/// 開いてよい Premiere のプロジェクトか（絶対パスで、.prproj のファイルがある）
fn is_project(t: &str) -> bool {
    let p = std::path::Path::new(t);
    p.is_absolute() && p.extension().is_some_and(|e| e == "prproj") && p.is_file()
}

pub fn open_external(target: &str) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Mac だけで使えます".into());
    }
    let mut c = Command::new("open");
    match target {
        "terminal" => c.args(["-a", "Terminal"]),
        "fda" => c.arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"),
        t if t.starts_with("https://") => c.arg(t),
        // 作ったショートの Premiere のプロジェクト（studio の「ショートを開く」）。ほかのファイルは開かない
        t if is_project(t) => c.arg(t),
        t => return Err(format!("開けません：{t}")),
    };
    c.spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn opens_only_existing_projects() {
        let d = std::env::temp_dir().join("me-studio-open-test");
        std::fs::create_dir_all(&d).unwrap();
        let prproj = d.join("a_topic_02_short_r0001.prproj");
        std::fs::write(&prproj, "x").unwrap();
        std::fs::write(d.join("a.sh"), "x").unwrap();
        assert!(super::is_project(prproj.to_str().unwrap()));
        assert!(!super::is_project(d.join("a.sh").to_str().unwrap()));
        assert!(!super::is_project(d.join("none.prproj").to_str().unwrap()));
        assert!(!super::is_project("a_topic_02_short_r0001.prproj"));
    }

    use super::*;

    #[test]
    fn reads_doctor_json() {
        let out = "前置き\n{\"ok\": false, \"items\": [{\"id\": \"venv\", \"title\": \"Python\", \"status\": \"missing\", \"required\": true, \"detail\": \"\", \"fix\": {\"kind\": \"auto\", \"setup\": \"venv\"}}]}\n";
        let items = parse_doctor(out);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["fix"]["setup"], "venv");
        let bad = parse_doctor("Traceback\nImportError: x");
        assert_eq!(bad[0]["status"], "error");
        assert!(bad[0]["detail"].as_str().unwrap().contains("ImportError"));
    }

    #[test]
    fn waiting_for_volume() {
        let mut items = vec![json!({"id": "video_dir", "status": "missing", "required": true}), json!({"id": "venv", "status": "missing", "required": true})];
        mark_waiting(&mut items, None);
        assert_eq!(items[0]["status"], "missing");
        mark_waiting(&mut items, Some("RAID".into()));
        assert_eq!((items[0]["status"].as_str(), items[0]["waiting"].as_bool()), (Some("warn"), Some(true)));
        assert_eq!(items[1]["status"], "missing");
    }

    #[test]
    fn connect_only_needs_nothing_here() {
        // movie-editer・Homebrew などが無い Mac でも ok（「準備」で止めない）
        let r = check_connect("", "http://mac-mini.local:8765", false, true);
        assert_eq!((r["ok"].as_bool(), r["items"].as_array().unwrap().len()), (Some(true), 1));
        assert!(r["items"][0]["detail"].as_str().unwrap().contains("mac-mini.local"));
        // 前の movie-editer のフォルダが設定に残っていても、ほかの Mac の本体につなぐときは見ない
        let r = check_connect("/no/such", "http://mac-mini.local:8765", false, true);
        assert_eq!(r["items"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn rust_before_voice() {
        let mut items = vec![json!({"id": "venv", "status": "ok"}), json!({"id": "voice", "status": "missing"})];
        add_rust(&mut items, true, true);
        assert_eq!(items.len(), 2);
        add_rust(&mut items, false, true);
        assert_eq!((items[1]["id"].as_str(), items[1]["fix"]["kind"].as_str()), (Some("rust"), Some("brew")));
        let mut ok = vec![json!({"id": "voice", "status": "ok"})];
        add_rust(&mut ok, false, true);
        assert_eq!(ok.len(), 1);
    }

    #[test]
    fn setup_lines() {
        assert_eq!(setup_line(r#"{"event": "step", "message": "入れます"}"#), ("▶ 入れます".into(), None));
        assert_eq!(setup_line(r#"{"event": "log", "line": "ok"}"#), ("ok".into(), None));
        assert_eq!(setup_line(r#"{"event": "done", "ok": false, "message": "失敗"}"#), ("失敗".into(), Some(false)));
        assert_eq!(setup_line("Cloning into"), ("Cloning into".into(), None));
    }

    #[test]
    fn update_notice() {
        let r = json!({"items": [
            {"id": "venv", "status": "ok", "required": true, "fix": null},
            {"id": "voice", "status": "missing", "required": false, "fix": {"kind": "auto", "setup": "voice"}},
            {"id": "update", "status": "warn", "required": false, "fix": {"kind": "auto", "setup": "update"}}
        ]});
        assert!(has_update(&r));
        let r = json!({"items": [{"id": "update", "status": "warn", "required": false, "fix": null}]});
        assert!(!has_update(&r));
        let r = json!({"items": [{"id": "app-update", "status": "warn", "required": false, "fix": {"kind": "app"}}]});
        assert!(has_update(&r));
        let r = json!({"items": [{"id": "app-update", "status": "skip", "required": false, "fix": null}]});
        assert!(!has_update(&r));
    }

    #[test]
    fn config_values_and_volumes() {
        let dir = std::env::temp_dir().join(format!("studio-setup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.yaml"), "video_dir: \"\"\noutput_root: output\n").unwrap();
        std::fs::write(dir.join("config.local.yaml"), "# 個人\nvideo_dir: \"/Volumes/NoSuchRaid_x/録画\"  # RAID\nvoice:\n  video_dir: no\n").unwrap();
        assert_eq!(top_level_value(&dir, "video_dir").as_deref(), Some("/Volumes/NoSuchRaid_x/録画"));
        assert_eq!(top_level_value(&dir, "output_root").as_deref(), Some("output"));
        assert_eq!(missing_volume(&dir).as_deref(), Some("NoSuchRaid_x"));
        std::fs::write(dir.join("config.local.yaml"), "video_dir: /tmp\n").unwrap();
        assert_eq!(missing_volume(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn streams_and_reads_done() {
        let mut c = Command::new("sh");
        c.args(["-c", r#"echo '{"event": "step", "message": "a"}'; printf 'x\ry\n'; echo '{"event": "done", "ok": true, "message": "ok"}'"#]);
        let lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let l2 = std::sync::Arc::clone(&lines);
        assert!(run_streaming(c, move |s| l2.lock().unwrap().push(s.to_string())).is_ok());
        assert_eq!(*lines.lock().unwrap(), vec!["▶ a", "x", "y", "ok"]);
        let mut c = Command::new("sh");
        c.args(["-c", "exit 3"]);
        assert!(run_streaming(c, |_| {}).is_err());
    }
}
