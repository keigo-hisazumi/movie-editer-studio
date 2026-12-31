//! 外のもの（作ったショートの Premiere のプロジェクト・https のリンク・ME Hub）を開く（Mac）。ほかのファイルは開かない。

use std::process::Command;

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
        t if t.starts_with("https://") => c.arg(t),
        // 作ったショートの Premiere のプロジェクト（studio の「ショートを開く」）
        t if is_project(t) => c.arg(t),
        t => return Err(format!("開けません：{t}")),
    };
    c.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// ME Hub の bundle identifier（movie-editer-hub の src-tauri/tauri.conf.json）
const HUB_ID: &str = "io.github.keigo-hisazumi.movie-editer-hub";

/// ME Hub を開く（入っていなければ、その理由）
pub fn open_hub() -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Mac だけで使えます".into());
    }
    let out = Command::new("open").args(["-b", HUB_ID]).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err("ME Hub が見つかりません。ME Hub を入れてください（https://github.com/keigo-hisazumi/movie-editer-hub/releases）".into())
    }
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
}
