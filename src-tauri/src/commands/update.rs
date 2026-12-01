//! Portable sürüm için kendi kendini güncelleme (GitHub Releases).
//!
//! Akış: `update_check` son yayını sorar ve sürümü karşılaştırır → kullanıcı sağ üstteki düğmeye basınca
//! `update_download` yeni exe'yi çalışan exe'nin yanına `.new` olarak indirir ve doğrular → `update_apply`
//! çalışan exe'yi `.old` yapar (Windows çalışan exe'nin yeniden adlandırılmasına izin verir), yenisini yerine
//! koyar, bu süreç kapanınca yenisini başlatacak küçük bir yardımcı başlatır ve uygulamadan çıkar.
//! Bir sonraki açılışta `.old` dosyası silinir.
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::PathBuf,
};
use tauri::{AppHandle, Emitter};

const REPO: &str = "ruwiss/myvdscript";
const CURRENT: &str = env!("CARGO_PKG_VERSION");

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    current: String,
    latest: String,
    available: bool,
    notes: String,
    page: String,
    url: String,
    size: u64,
    digest: String,
}

#[derive(Serialize, Clone)]
struct Progress {
    received: u64,
    total: u64,
}

/// "v1.2.3" / "1.2.3-beta" → [1, 2, 3]; sayı olmayan parçalar 0 sayılır.
fn parse_version(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split(['-', '+'])
        .next()
        .unwrap_or("")
        .split('.')
        .map(|p| p.parse().unwrap_or(0))
        .collect()
}

fn newer(latest: &str, current: &str) -> bool {
    let (a, b) = (parse_version(latest), parse_version(current));
    let n = a.len().max(b.len());
    for i in 0..n {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

fn exe_path() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| format!("Uygulama yolu bulunamadı: {e}"))
}

fn with_suffix(p: &PathBuf, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Önceki güncellemeden kalan `.old` / yarım `.new` dosyalarını temizler (açılışta çağrılır).
pub fn cleanup() {
    if let Ok(exe) = exe_path() {
        let _ = fs::remove_file(with_suffix(&exe, ".old"));
        let _ = fs::remove_file(with_suffix(&exe, ".new"));
    }
}

/// GitHub'daki son yayını sorar; daha yeni bir sürüm ve indirilebilir exe varsa `available` true döner.
#[tauri::command]
pub async fn update_check() -> Result<UpdateInfo, String> {
    let res = crate::http::client()
        .get(format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .header("User-Agent", "script-atolyesi-updater")
        .header("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Sürüm bilgisi alınamadı: {e}"))?;
    if res.status().as_u16() == 404 {
        // Henüz yayın yok.
        return Ok(UpdateInfo {
            current: CURRENT.into(),
            latest: CURRENT.into(),
            available: false,
            notes: String::new(),
            page: String::new(),
            url: String::new(),
            size: 0,
            digest: String::new(),
        });
    }
    if !res.status().is_success() {
        return Err(format!("Sürüm bilgisi alınamadı (HTTP {})", res.status().as_u16()));
    }
    let rel: Release = res.json().await.map_err(|e| format!("Sürüm bilgisi okunamadı: {e}"))?;
    let asset = rel
        .assets
        .iter()
        .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"));
    let latest = rel.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let available = !rel.draft && !rel.prerelease && asset.is_some() && newer(&latest, CURRENT);
    Ok(UpdateInfo {
        current: CURRENT.into(),
        latest,
        available,
        notes: rel.body.unwrap_or_default(),
        page: rel.html_url,
        url: asset.map(|a| a.browser_download_url.clone()).unwrap_or_default(),
        size: asset.map(|a| a.size).unwrap_or(0),
        digest: asset.and_then(|a| a.digest.clone()).unwrap_or_default(),
    })
}

/// Yeni exe'yi çalışan exe'nin yanına `.new` olarak indirir; boyut, exe imzası ve (varsa) SHA-256 doğrulanır.
/// İlerleme `update://progress` olayıyla bildirilir.
#[tauri::command]
pub async fn update_download(app: AppHandle, url: String, size: u64, digest: String) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Geliştirme sürümünde güncelleme kurulmaz".into());
    }
    if !url.starts_with(&format!("https://github.com/{REPO}/releases/download/")) {
        return Err("Geçersiz indirme bağlantısı".into());
    }
    let exe = exe_path()?;
    let tmp = with_suffix(&exe, ".new");
    let res = crate::http::client()
        .get(&url)
        .header("User-Agent", "script-atolyesi-updater")
        .send()
        .await
        .map_err(|e| format!("İndirme başlatılamadı: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("İndirme başarısız (HTTP {})", res.status().as_u16()));
    }
    let total = res.content_length().unwrap_or(size);
    let mut file = fs::File::create(&tmp).map_err(|e| format!("Güncelleme dosyası yazılamadı (klasör yazılabilir mi?): {e}"))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit: u64 = 0;
    let mut stream = res.bytes_stream();
    let result = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("İndirme kesildi: {e}"))?;
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            hasher.update(&chunk);
            received += chunk.len() as u64;
            if received - last_emit > 256 * 1024 || received == total {
                last_emit = received;
                let _ = app.emit("update://progress", Progress { received, total });
            }
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);
        if size > 0 && received != size {
            return Err(format!("İndirilen dosya eksik ({received}/{size} bayt)"));
        }
        let head = fs::read(&tmp).map_err(|e| e.to_string())?;
        if head.len() < 2 || &head[..2] != b"MZ" {
            return Err("İndirilen dosya geçerli bir uygulama değil".into());
        }
        if let Some(want) = digest.strip_prefix("sha256:") {
            let got: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
            if !got.eq_ignore_ascii_case(want.trim()) {
                return Err("İndirilen dosyanın doğrulaması tutmadı (SHA-256)".into());
            }
        }
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// İndirilen sürümü yerine koyar, bu süreç kapanınca yenisini başlatır ve uygulamadan çıkar.
#[tauri::command]
pub fn update_apply(app: AppHandle) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Geliştirme sürümünde güncelleme kurulmaz".into());
    }
    let exe = exe_path()?;
    let new = with_suffix(&exe, ".new");
    let old = with_suffix(&exe, ".old");
    if !new.is_file() {
        return Err("İndirilen güncelleme bulunamadı".into());
    }
    let _ = fs::remove_file(&old);
    fs::rename(&exe, &old).map_err(|e| format!("Mevcut sürüm kenara alınamadı: {e}"))?;
    if let Err(e) = fs::rename(&new, &exe) {
        // Geri al: uygulama çalışır durumda kalsın.
        let _ = fs::rename(&old, &exe);
        return Err(format!("Yeni sürüm yerleştirilemedi: {e}"));
    }
    relaunch_after_exit(&exe)?;
    app.exit(0);
    Ok(())
}

/// Tek örnek kilidi yüzünden yeni süreç hemen açılamaz; bu süreç bitince başlatan gizli bir yardımcı çalıştırır.
fn relaunch_after_exit(exe: &PathBuf) -> Result<(), String> {
    let pid = std::process::id();
    let path = exe.to_string_lossy().replace('\'', "''");
    let script = format!(
        "Wait-Process -Id {pid} -Timeout 30 -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 300; Start-Process -FilePath '{path}'"
    );
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", &script]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn().map(|_| ()).map_err(|e| format!("Yeniden başlatıcı çalıştırılamadı: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare() {
        assert!(newer("0.2.0", "0.1.0"));
        assert!(newer("v1.0.0", "0.9.9"));
        assert!(newer("0.1.10", "0.1.9"));
        assert!(!newer("0.1.0", "0.1.0"));
        assert!(!newer("v0.1", "0.1.0"));
        assert!(!newer("0.0.9", "0.1.0"));
    }
}
