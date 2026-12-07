//! studio（このアプリ）自身の更新（tauri-plugin-updater）。
//!
//! main にマージするたびに、書き出しの CI が Releases の「最新版」（タグ latest）に、署名した Mac の更新ファイル
//! （movie-editer-studio-mac.app.tar.gz）と latest.json を置く。アプリは 1 日 1 回の詳しい確かめのときに latest.json を読み、
//! 新しい版があれば「準備」の画面に項目（id: app-update）を出す。入れるのは人がボタンを押したときだけ（勝手に入れない）。
//! 署名の公開鍵は tauri.conf.json の plugins.updater.pubkey（秘密鍵は GitHub の Secrets だけにある）。

use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// 最後に確かめた結果
#[derive(Default)]
pub struct AppUpdate {
    pending: Mutex<Option<Update>>,
    item: Mutex<Option<Value>>,
}

/// 「準備」の画面の項目。new が Some なら更新がある。err は確かめられなかった理由
pub fn item(current: &str, new: Option<&str>, err: Option<&str>) -> Value {
    let (status, detail, fix) = match (new, err) {
        (Some(v), _) => (
            "warn",
            format!(
                "新しい版 {v} があります（いまは {current}）。更新するとアプリが起動し直します"
            ),
            json!({"kind": "app"}),
        ),
        (None, Some(e)) => (
            "skip",
            format!("いまは {current}。更新を確かめられませんでした：{e}"),
            Value::Null,
        ),
        (None, None) => ("ok", format!("{current}（最新）"), Value::Null),
    };
    json!({"id": "app-update", "title": "studio（このアプリ）", "status": status, "required": false, "detail": detail, "fix": fix})
}

/// latest.json を読んで確かめ、結果の項目を覚えて返す
pub fn check(app: &AppHandle) -> Value {
    let current = app.package_info().version.to_string();
    let res = tauri::async_runtime::block_on(async {
        let updater = app.updater().map_err(|e| e.to_string())?;
        updater.check().await.map_err(|e| e.to_string())
    });
    let state = app.state::<AppUpdate>();
    let v = match res {
        Ok(Some(u)) => {
            let v = item(&current, Some(&u.version), None);
            *state.pending.lock().unwrap() = Some(u);
            v
        }
        Ok(None) => {
            *state.pending.lock().unwrap() = None;
            item(&current, None, None)
        }
        Err(e) => item(&current, None, Some(&e)),
    };
    *state.item.lock().unwrap() = Some(v.clone());
    v
}

/// 最後に確かめた項目（まだなら None）
pub fn last(app: &AppHandle) -> Option<Value> {
    app.state::<AppUpdate>().item.lock().unwrap().clone()
}

/// 確かめた新しい版を落として入れる（起動し直すのは呼んだ側）
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let u = app.state::<AppUpdate>().pending.lock().unwrap().clone();
    let Some(u) = u else {
        return Err("入れる更新がありません（確かめ直してください）".into());
    };
    u.download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::item;

    #[test]
    fn item_states() {
        let v = item("0.2.10", Some("0.2.12"), None);
        assert_eq!(v["status"], "warn");
        assert_eq!(v["fix"]["kind"], "app");
        assert!(v["detail"].as_str().unwrap().contains("0.2.12"));
        assert_eq!(item("0.2.10", None, None)["status"], "ok");
        let e = item("0.2.10", None, Some("つながりません"));
        assert_eq!(e["status"], "skip");
        assert!(e["fix"].is_null());
    }
}
