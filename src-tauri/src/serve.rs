//! movie-editer の serve の子プロセス（起動・停止・終わったかの確かめ・出力の記録）。
//!
//! 見張って起動し直すのは service.rs。ここは 1 回分の起動と停止だけを受け持つ。
//! 出力は画面に出す分（最後の LOG_MAX 文字ほど）と、ファイル（serve.log。LOG_FILE_MAX を超えたら 1 世代残して切り替える）に書く。

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LOG_MAX: usize = 4000;
pub const LOG_FILE_MAX: u64 = 10 * 1024 * 1024;

/// movie-editer の仮想環境の python（Windows は .venv\Scripts\python.exe）
pub fn venv_python(repo: &Path) -> PathBuf {
    if cfg!(windows) {
        repo.join(".venv").join("Scripts").join("python.exe")
    } else {
        repo.join(".venv").join("bin").join("python")
    }
}

/// 先頭の ~ をホームのフォルダにする
pub fn expand_home(p: &str) -> PathBuf {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    match (p.strip_prefix('~'), home) {
        (Some(rest), Some(h)) if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') => {
            PathBuf::from(h).join(rest.trim_start_matches(['/', '\\']))
        }
        _ => PathBuf::from(p),
    }
}

/// GUI のアプリはターミナルの PATH を持たないので、Homebrew などのよくある入れ場所を足す（ffmpeg・claude・git を見つけるため）
pub fn path_with_extras() -> String {
    let mut dirs: Vec<String> = std::env::var("PATH").unwrap_or_default().split(':').filter(|s| !s.is_empty()).map(String::from).collect();
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin", "~/.claude/local", "~/.npm-global/bin", "~/.volta/bin", "~/.bun/bin", "~/.cargo/bin"] {
        let p = expand_home(d).display().to_string();
        if !dirs.contains(&p) && Path::new(&p).is_dir() {
            dirs.push(p);
        }
    }
    dirs.join(":")
}

/// 出力の最後の LOG_MAX 文字ほどを残す
fn push_log(log: &Mutex<String>, chunk: &str) {
    let mut s = log.lock().unwrap();
    s.push_str(chunk);
    if s.len() > LOG_MAX * 2 {
        let mut cut = s.len() - LOG_MAX;
        while !s.is_char_boundary(cut) {
            cut += 1;
        }
        s.drain(..cut);
    }
}

/// 出力を書くファイル。大きくなったら serve.log.1 に名前を変えて新しく始める
pub struct LogFile {
    path: PathBuf,
    file: Option<File>,
}

impl LogFile {
    pub fn new(path: PathBuf) -> Self {
        Self { path, file: None }
    }

    pub fn write(&mut self, text: &str) {
        if self.file.is_none() {
            if let Some(dir) = self.path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            self.file = OpenOptions::new().create(true).append(true).open(&self.path).ok();
        }
        let Some(f) = self.file.as_mut() else { return };
        let _ = f.write_all(text.as_bytes());
        if f.metadata().map(|m| m.len() > LOG_FILE_MAX).unwrap_or(false) {
            self.file = None;
            let _ = std::fs::rename(&self.path, self.path.with_extension("log.1"));
        }
    }
}

#[derive(Default)]
pub struct ServeProcess {
    child: Mutex<Option<Child>>,
    log: Arc<Mutex<String>>,
    file: Arc<Mutex<Option<LogFile>>>,
}

/// 子プロセスの様子
#[derive(Debug, PartialEq, Eq)]
pub enum ChildState {
    /// 起動していない（または止めた）
    None,
    Running,
    /// 終わった（終了コード。シグナルで終わったなどで無ければ None）
    Exited(Option<i32>),
}

impl ServeProcess {
    pub fn set_log_file(&self, path: PathBuf) {
        *self.file.lock().unwrap() = Some(LogFile::new(path));
    }

    /// いまの様子。終わっていたら子を片付ける（次の呼び出しからは None）
    pub fn state(&self) -> ChildState {
        let mut c = self.child.lock().unwrap();
        let Some(ch) = c.as_mut() else { return ChildState::None };
        match ch.try_wait() {
            Ok(None) => ChildState::Running,
            Ok(Some(st)) => {
                *c = None;
                ChildState::Exited(st.code())
            }
            Err(_) => {
                *c = None;
                ChildState::Exited(None)
            }
        }
    }

    pub fn log(&self) -> String {
        self.log.lock().unwrap().clone()
    }

    /// 記録に 1 行書く（起動・停止などアプリ側のできごと）
    pub fn note(&self, text: &str) {
        let line = format!("[studio] {text}\n");
        push_log(&self.log, &line);
        if let Some(f) = self.file.lock().unwrap().as_mut() {
            f.write(&line);
        }
    }

    /// `shorts serve --port <port> <extra>` を起動する。起動できなければその理由
    pub fn start(&self, repo: &Path, port: u16, extra: &[&str], service: bool) -> Result<(), String> {
        let py = venv_python(repo);
        if !py.exists() {
            return Err(format!("{} がありません（movie-editer のフォルダを確かめてください）", py.display()));
        }
        self.stop();
        let mut cmd = Command::new(&py);
        cmd.args(["-m", "shorts", "serve", "--port", &port.to_string()])
            .args(extra)
            .current_dir(repo)
            .env("PYTHONUNBUFFERED", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if cfg!(unix) {
            cmd.env("PATH", path_with_extras());
        }
        if service {
            cmd.env("SHORTS_SERVICE", "1");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：コンソールの窓を出さない
        }
        let mut child = cmd.spawn().map_err(|e| format!("serve を起動できません：{e}"))?;
        for out in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)]
            .into_iter()
            .flatten()
        {
            let log = Arc::clone(&self.log);
            let file = Arc::clone(&self.file);
            std::thread::spawn(move || {
                let mut out = out;
                let mut buf = [0u8; 4096];
                while let Ok(n) = out.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let text = String::from_utf8_lossy(&buf[..n]);
                    push_log(&log, &text);
                    if let Some(f) = file.lock().unwrap().as_mut() {
                        f.write(&text);
                    }
                }
            });
        }
        *self.child.lock().unwrap() = Some(child);
        Ok(())
    }

    /// 止める（3 秒待っても止まらなければ強制終了。std は優しく止める方法を持たないので kill だけ）
    pub fn stop(&self) {
        let Some(mut child) = self.child.lock().unwrap().take() else { return };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        let _ = child.kill();
        let end = Instant::now() + Duration::from_secs(3);
        while Instant::now() < end {
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for ServeProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_in_venv() {
        let p = venv_python(Path::new("/x/movie-editer"));
        assert!(p.starts_with("/x/movie-editer/.venv"));
    }

    #[test]
    fn home() {
        std::env::set_var("HOME", "/home/k");
        assert_eq!(expand_home("~/movie-editer"), PathBuf::from("/home/k/movie-editer"));
        assert_eq!(expand_home("/abs"), PathBuf::from("/abs"));
        assert_eq!(expand_home("~other"), PathBuf::from("~other"));
    }

    #[test]
    fn log_keeps_tail() {
        let log = Mutex::new(String::new());
        for _ in 0..3000 {
            push_log(&log, "あいう\n");
        }
        let s = log.lock().unwrap();
        assert!(s.len() <= LOG_MAX * 2 && s.ends_with("あいう\n"));
    }

    #[test]
    fn missing_python() {
        let s = ServeProcess::default();
        let err = s.start(Path::new("/nonexistent/movie-editer"), 8765, &[], false).unwrap_err();
        assert!(err.contains("がありません"));
        assert_eq!(s.state(), ChildState::None);
    }

    #[test]
    fn log_file_rotates() {
        let dir = std::env::temp_dir().join(format!("studio-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("serve.log");
        let mut f = LogFile::new(path.clone());
        let chunk = "x".repeat(1024 * 1024);
        for _ in 0..11 {
            f.write(&chunk);
        }
        f.write("後\n");
        assert!(path.with_extension("log.1").exists());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "後\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn exit_code_is_reported() {
        let dir = std::env::temp_dir().join(format!("studio-serve-{}", std::process::id()));
        let bin = dir.join(".venv").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let py = bin.join("python");
        std::fs::write(&py, "#!/bin/sh\necho started\nexit 75\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&py, std::fs::Permissions::from_mode(0o755)).unwrap();
        let s = ServeProcess::default();
        s.start(&dir, 8765, &["--watch"], true).unwrap();
        let end = Instant::now() + Duration::from_secs(5);
        let mut st = s.state();
        while st == ChildState::Running && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
            st = s.state();
        }
        assert_eq!(st, ChildState::Exited(Some(75)));
        assert_eq!(s.state(), ChildState::None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
