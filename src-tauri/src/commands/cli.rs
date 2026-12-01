//! Yapay zekâ isteklerini bilgisayardaki bir CLI aracıyla (Claude Code, Codex, OpenCode, Gemini CLI
//! ya da kullanıcının tanımladığı herhangi bir komut) çalıştırır; böylece mevcut abonelik kullanılır.
//!
//! Komut şablonu seçilen kabukta çalışır: "system" (Windows'ta cmd, macOS/Linux'ta /bin/sh) ya da
//! "profile" (Windows'ta PowerShell profiliyle, macOS/Linux'ta kullanıcının $SHELL'i; takma ad ve işlevler
//! de çalışır). Şablondaki yer tutucular:
//! - `{model}`: seçili model (boşsa araç kendi varsayılanını kullanır)
//! - `{system_file}`: sistem istemini içeren dosya (şablonda yoksa sistem istemi ana metne eklenir)
//! - `{prompt_file}`: istem dosyası (şablonda yoksa istem standart girdiden verilir)
//!
//! Köşeli parantez içindeki bölüm, içindeki yer tutuculardan biri boşsa tümüyle atlanır:
//! `claude -p [--model {model}]` → model seçilmediyse `claude -p`.

use base64::Engine;
use serde::Deserialize;
use serde_json::Value;
use std::{path::PathBuf, process::Stdio, time::Duration};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use super::ai::{AiEvent, AiState, ChatMsg};

/// CLI araçları (özellikle akıl yürüten modeller) uzun süre çıktı üretmeden düşünebilir.
const CLI_IDLE_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CliSpec {
    pub command: String,
    /// "system" ya da "profile" (eski adları "cmd" / "powershell" de kabul edilir)
    pub shell: String,
    /// Çıktı biçimi: text | claude | codex | opencode | gemini
    pub output: String,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn cli_stream(
    app: AppHandle,
    state: State<'_, AiState>,
    request_id: String,
    spec: CliSpec,
    model: String,
    system: String,
    user: String,
    history: Option<Vec<ChatMsg>>,
) {
    let event = format!("ai://{request_id}");
    let rid = request_id.clone();
    let handle = tauri::async_runtime::spawn(async move {
        let emit = |ev: Out| {
            let (kind, text) = match ev {
                Out::Delta(t) => ("delta", t),
                Out::Reset(t) => ("reset", t),
            };
            let _ = app.emit(&event, AiEvent { kind, text });
        };
        let res = run_cli(emit, &rid, &spec, &model, &system, history.as_deref().unwrap_or(&[]), &user).await;
        let ev = match res {
            Ok(()) => AiEvent { kind: "done", text: String::new() },
            Err(e) => AiEvent { kind: "error", text: e },
        };
        let _ = app.emit(&event, ev);
        if let Some(st) = app.try_state::<AiState>() {
            st.0.lock().unwrap().remove(&rid);
        }
    });
    state.0.lock().unwrap().insert(request_id, handle);
}

/// PATH'te bulunan bilinen CLI araçları (ayarlarda "yüklü" rozeti için).
#[tauri::command]
pub async fn cli_detect() -> Vec<String> {
    let path = tokio::task::spawn_blocking(tool_path).await.unwrap_or_default();
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ".ps1"] } else { &[""] };
    let sep = if cfg!(windows) { ';' } else { ':' };
    ["claude", "codex", "opencode", "gemini"]
        .into_iter()
        .filter(|n| path.split(sep).filter(|d| !d.is_empty()).any(|d| exts.iter().any(|e| std::path::Path::new(d).join(format!("{n}{e}")).is_file())))
        .map(String::from)
        .collect()
}

#[allow(clippy::too_many_arguments)]
async fn run_cli(
    emit: impl Fn(Out),
    request_id: &str,
    spec: &CliSpec,
    model: &str,
    system: &str,
    history: &[ChatMsg],
    user: &str,
) -> Result<(), String> {
    if spec.command.trim().is_empty() {
        return Err("CLI komutu boş. Ayarlar → Yapay zekâ bölümünden bir komut girin.".into());
    }
    let model = model.trim();
    if !model.chars().all(|c| c.is_ascii_alphanumeric() || "._-:/@+=,#[]".contains(c)) {
        return Err(format!("Model adında izin verilmeyen karakter var: {model}"));
    }

    // Her istek boş bir geçici klasörde çalışır: araç proje dosyalarına dokunmaz.
    let dir = std::env::temp_dir().join("script-atolyesi-ai").join(request_id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Geçici klasör oluşturulamadı: {e}"))?;
    let _cleanup = RemoveDir(dir.clone());

    let uses_system_file = spec.command.contains("{system_file}");
    let uses_prompt_file = spec.command.contains("{prompt_file}");
    let system_path = dir.join("system.md");
    let prompt_path = dir.join("prompt.md");
    let prompt = compose_prompt(if uses_system_file { None } else { Some(system) }, history, user);
    if uses_system_file {
        std::fs::write(&system_path, system).map_err(|e| e.to_string())?;
    }
    let shell = Shell::from_spec(&spec.shell);
    let powershell = shell == Shell::Pwsh;
    // PowerShell'de standart girdi yerel komutlara güvenilir aktarılmaz; istem dosyadan borulanır.
    if uses_prompt_file || powershell {
        std::fs::write(&prompt_path, &prompt).map_err(|e| e.to_string())?;
    }

    let line = expand_template(
        &spec.command,
        &[
            ("model", model.to_string()),
            ("system_file", path_str(&system_path)),
            ("prompt_file", path_str(&prompt_path)),
        ],
        shell,
    );

    let mut cmd = match shell {
        Shell::Pwsh => {
            let script = if uses_prompt_file {
                format!("{PS_PRELUDE}\n{line}")
            } else {
                format!("{PS_PRELUDE}\nGet-Content -LiteralPath {} -Raw -Encoding UTF8 | {line}", ps_quote(&path_str(&prompt_path)))
            };
            let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
            let mut c = tokio::process::Command::new(powershell_exe());
            c.args(["-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"])
                .arg(base64::engine::general_purpose::STANDARD.encode(utf16));
            c
        }
        Shell::Cmd => {
            let mut c = tokio::process::Command::new("cmd.exe");
            #[cfg(windows)]
            c.raw_arg(format!("/D /S /C \"{line}\""));
            #[cfg(not(windows))]
            c.arg("/C").arg(&line);
            c
        }
        Shell::Sh => {
            let mut c = tokio::process::Command::new("/bin/sh");
            c.arg("-c").arg(&line);
            c
        }
        Shell::Login => {
            // Etkileşimli giriş kabuğu: .zshrc/.bashrc'deki takma ad ve işlevler de yüklenir.
            let sh = std::env::var("SHELL").ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| "/bin/sh".into());
            let mut c = tokio::process::Command::new(sh);
            c.args(["-l", "-i", "-c"]).arg(&line);
            c
        }
    };
    // macOS'te Finder'dan açılan uygulamalar kısıtlı bir PATH ile başlar; araçlar giriş kabuğunun PATH'inde aranır.
    #[cfg(unix)]
    {
        let path = tokio::task::spawn_blocking(tool_path).await.unwrap_or_default();
        if !path.is_empty() {
            cmd.env("PATH", path);
        }
        cmd.process_group(0); // iptalde tüm süreç grubu kapatılabilsin
    }
    let feed_stdin = !uses_prompt_file && !powershell;
    cmd.current_dir(&dir)
        .stdin(if feed_stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NO_COLOR", "1")
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let mut child = cmd.spawn().map_err(|e| format!("Komut başlatılamadı: {e}"))?;
    // İstek iptal edilirse (görev durdurulur) kabukla birlikte alt süreçler de kapatılır.
    let mut tree = KillTree(child.id());

    if feed_stdin {
        let mut stdin = child.stdin.take().ok_or("Standart girdi açılamadı")?;
        let bytes = prompt.into_bytes();
        tokio::spawn(async move {
            let _ = stdin.write_all(&bytes).await;
            let _ = stdin.shutdown().await;
        });
    }

    let mut stderr = child.stderr.take().ok_or("Hata çıktısı okunamadı")?;
    let err_task = tokio::spawn(async move {
        let mut buf = vec![];
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });

    let stdout = child.stdout.take().ok_or("Çıktı okunamadı")?;
    let mut lines = BufReader::new(stdout).lines();
    let mut parser = OutParser::new(&spec.output);
    loop {
        let next = tokio::time::timeout(CLI_IDLE_TIMEOUT, lines.next_line())
            .await
            .map_err(|_| format!("CLI yanıt vermiyor ({} sn çıktı gelmedi)", CLI_IDLE_TIMEOUT.as_secs()))?
            .map_err(|e| format!("Çıktı okunamadı: {e}"))?;
        let Some(line) = next else { break };
        if let Some(ev) = parser.line(&line)? {
            emit(ev);
        }
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    tree.0 = None;
    let stderr = err_task.await.unwrap_or_default();
    let tail = tail_text(&stderr, &parser.noise);

    if !status.success() {
        let code = status.code().map(|c| c.to_string()).unwrap_or_else(|| "?".into());
        return Err(match tail {
            Some(t) => format!("CLI hata verdi (çıkış kodu {code}): {t}"),
            None => format!("CLI hata verdi (çıkış kodu {code})"),
        });
    }
    if !parser.got_text {
        return Err(match tail {
            Some(t) => format!("CLI boş yanıt döndürdü: {t}"),
            None => "CLI boş yanıt döndürdü. Çıktı biçimi ayarını kontrol edin.".into(),
        });
    }
    Ok(())
}

const PS_PRELUDE: &str = "$ErrorActionPreference='Continue'; $OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false";

/// Komutun çalışacağı kabuk.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Shell {
    Cmd,
    Pwsh,
    Sh,
    Login,
}

impl Shell {
    fn from_spec(s: &str) -> Shell {
        let profile = matches!(s, "profile" | "powershell");
        match (cfg!(windows), profile) {
            (true, false) => Shell::Cmd,
            (true, true) => Shell::Pwsh,
            (false, false) => Shell::Sh,
            (false, true) => Shell::Login,
        }
    }

    /// Dosya yolunu kabuğa uygun tırnaklar.
    fn quote(self, v: &str) -> String {
        match self {
            Shell::Cmd => format!("\"{v}\""),
            Shell::Pwsh => ps_quote(v),
            Shell::Sh | Shell::Login => format!("'{}'", v.replace('\'', "'\\''")),
        }
    }
}

/// Araçların aranacağı PATH. Windows'ta süreçinki; macOS/Linux'ta giriş kabuğunun PATH'i ve yaygın kurulum
/// klasörleri eklenir (GUI'den açılan uygulamalar ~/.local/bin, Homebrew, npm gibi klasörleri görmez).
fn tool_path() -> String {
    use std::sync::OnceLock;
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let current = std::env::var("PATH").unwrap_or_default();
        if cfg!(windows) {
            return current;
        }
        let mut parts: Vec<String> = vec![];
        let shell = std::env::var("SHELL").ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| "/bin/sh".into());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let out = std::process::Command::new(shell)
                .args(["-l", "-i", "-c", "printf '__SA_PATH__%s__SA_PATH__' \"$PATH\""])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output();
            let _ = tx.send(out);
        });
        if let Ok(Ok(o)) = rx.recv_timeout(Duration::from_secs(5)) {
            let text = String::from_utf8_lossy(&o.stdout).into_owned();
            if let Some(p) = text.split("__SA_PATH__").nth(1) {
                parts.extend(p.split(':').map(String::from));
            }
        }
        parts.extend(current.split(':').map(String::from));
        if let Ok(home) = std::env::var("HOME") {
            for d in [".local/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin", ".volta/bin", ".opencode/bin"] {
                parts.push(format!("{home}/{d}"));
            }
        }
        for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            parts.push(d.into());
        }
        let mut seen = std::collections::HashSet::new();
        parts.retain(|p| !p.is_empty() && seen.insert(p.clone()));
        parts.join(":")
    })
    .clone()
}

/// PowerShell 7 (pwsh) varsa o, yoksa Windows PowerShell. Kullanıcı profili yüklenir (işlev/takma adlar çalışsın).
fn powershell_exe() -> &'static str {
    use std::sync::OnceLock;
    static EXE: OnceLock<&'static str> = OnceLock::new();
    EXE.get_or_init(|| {
        let mut c = std::process::Command::new("where.exe");
        c.arg("pwsh").stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        if matches!(c.status(), Ok(s) if s.success()) { "pwsh.exe" } else { "powershell.exe" }
    })
}

fn path_str(p: &std::path::Path) -> String {
    p.to_string_lossy().into_owned()
}

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Sistem istemi (verildiyse), önceki sohbet ve son mesajı tek bir metinde birleştirir.
fn compose_prompt(system: Option<&str>, history: &[ChatMsg], user: &str) -> String {
    let mut out = String::new();
    if let Some(sys) = system.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str("<instructions>\n");
        out.push_str(sys);
        out.push_str("\n</instructions>\n\n");
    }
    let past: Vec<&ChatMsg> = history.iter().filter(|m| !m.content.trim().is_empty()).collect();
    if !past.is_empty() {
        out.push_str("<conversation>\n");
        for m in past {
            let tag = if m.role == "assistant" { "assistant" } else { "user" };
            out.push_str(&format!("<{tag}>\n{}\n</{tag}>\n", m.content.trim()));
        }
        out.push_str("</conversation>\n\n");
    }
    if out.is_empty() {
        return user.to_string();
    }
    out.push_str("<message>\n");
    out.push_str(user);
    out.push_str("\n</message>\n\nYalnızca yanıtı yaz; dosya okuma, komut çalıştırma ya da araç kullanma.");
    out
}

/// Yer tutucuları doldurur. `[ … ]` içindeki bölüm, içindeki yer tutuculardan biri boşsa atlanır.
/// Dosya yolları kabuğa uygun tırnaklanır; model adı önceden doğrulanmıştır.
fn expand_template(template: &str, vars: &[(&str, String)], shell: Shell) -> String {
    let value = |name: &str| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| v.as_str());
    let render = |name: &str, v: &str| -> String {
        if name.ends_with("_file") {
            shell.quote(v)
        } else {
            v.to_string()
        }
    };
    // Basit yer tutucu doldurma; bilinmeyen {..} olduğu gibi kalır. Dönen bool: boş yer tutucu var mı.
    let fill = |s: &str| -> (String, bool) {
        let mut out = String::new();
        let mut empty = false;
        let mut rest = s;
        while let Some(start) = rest.find('{') {
            out.push_str(&rest[..start]);
            let after = &rest[start + 1..];
            match after.find('}') {
                Some(end) if value(&after[..end]).is_some() => {
                    let name = &after[..end];
                    let v = value(name).unwrap();
                    if v.is_empty() {
                        empty = true;
                    } else {
                        out.push_str(&render(name, v));
                    }
                    rest = &after[end + 1..];
                }
                _ => {
                    out.push('{');
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        (out, empty)
    };

    let mut out = String::new();
    let mut rest = template;
    while let Some(open) = rest.find('[') {
        let Some(close_rel) = rest[open + 1..].find(']') else { break };
        let inner = &rest[open + 1..open + 1 + close_rel];
        let has_placeholder = vars.iter().any(|(k, _)| inner.contains(&format!("{{{k}}}")));
        out.push_str(&fill(&rest[..open]).0);
        if has_placeholder && !inner.contains('[') {
            let (filled, empty) = fill(inner);
            if !empty {
                out.push_str(&filled);
            }
        } else {
            // Yer tutucusuz köşeli parantez komutun parçasıdır (ör. PowerShell türleri).
            out.push('[');
            out.push_str(&fill(inner).0);
            out.push(']');
        }
        rest = &rest[open + 1 + close_rel + 1..];
    }
    out.push_str(&fill(rest).0);
    // Atlanan bölümlerden kalan fazla boşlukları sadeleştir. cmd tek satır çalıştırır; diğer kabuklarda satırlar korunur.
    let lines: Vec<String> = out.lines().map(|l| l.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|l| !l.is_empty()).collect();
    lines.join(if shell == Shell::Cmd { " " } else { "\n" })
}

/// Ön uca giden çıktı: Delta metne eklenir, Reset tüm metni değiştirir (son yanıt kesinleşince).
#[derive(Debug, PartialEq)]
enum Out {
    Delta(String),
    Reset(String),
}

struct OutParser {
    kind: String,
    got_text: bool,
    /// Tanınmayan çıktı satırları (hata iletisinde kullanılır).
    noise: Vec<String>,
    buf: String,
    /// Gemini: araç kullanımından sonra gelen yanıt öncekinin yerine geçer.
    new_turn: bool,
}

impl OutParser {
    fn new(kind: &str) -> Self {
        Self { kind: kind.to_string(), got_text: false, noise: vec![], buf: String::new(), new_turn: false }
    }

    fn note(&mut self, line: &str) {
        let t = line.trim();
        if !t.is_empty() {
            self.noise.push(t.chars().take(300).collect());
            if self.noise.len() > 6 {
                self.noise.remove(0);
            }
        }
    }

    fn reset(&mut self, text: String) -> Option<Out> {
        if !text.trim().is_empty() {
            self.got_text = true;
        }
        Some(Out::Reset(text))
    }

    fn line(&mut self, raw: &str) -> Result<Option<Out>, String> {
        let line = strip_ansi(raw);
        if self.kind == "text" {
            if !line.trim().is_empty() {
                self.got_text = true;
            }
            return Ok(Some(Out::Delta(format!("{line}\n"))));
        }
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            self.note(&line);
            return Ok(None);
        };
        let ty = v["type"].as_str().unwrap_or("");
        match self.kind.as_str() {
            "claude" => match ty {
                "stream_event" if v["parent_tool_use_id"].is_null() => {
                    let ev = &v["event"];
                    if ev["type"] == "content_block_delta" && ev["delta"]["type"] == "text_delta" {
                        if let Some(t) = ev["delta"]["text"].as_str() {
                            if !t.is_empty() {
                                self.got_text = true;
                            }
                            return Ok(Some(Out::Delta(t.to_string())));
                        }
                    }
                    Ok(None)
                }
                "result" => {
                    let text = v["result"].as_str().unwrap_or("").to_string();
                    if v["is_error"].as_bool().unwrap_or(false) || v["subtype"].as_str().is_some_and(|s| s.starts_with("error")) {
                        let msg = if text.is_empty() { v["errors"].to_string() } else { text };
                        return Err(format!("Claude: {msg}"));
                    }
                    // Son yanıt kesinleşti: araç kullanımı sırasında akan ara metinler atılır.
                    if text.trim().is_empty() { Ok(None) } else { Ok(self.reset(text)) }
                }
                _ => Ok(None),
            },
            "codex" => match ty {
                "item.completed" if v["item"]["type"] == "agent_message" => {
                    let text = v["item"]["text"].as_str().unwrap_or("").to_string();
                    Ok(self.reset(text))
                }
                "turn.failed" => Err(format!("Codex: {}", v["error"]["message"].as_str().unwrap_or("istek başarısız"))),
                "error" => Err(format!("Codex: {}", v["message"].as_str().unwrap_or("bilinmeyen hata"))),
                _ => Ok(None),
            },
            "opencode" => match ty {
                "step_start" => {
                    self.new_turn = true;
                    Ok(None)
                }
                "text" => {
                    let t = v["part"]["text"].as_str().unwrap_or("");
                    if self.new_turn {
                        self.buf.clear();
                        self.new_turn = false;
                    }
                    self.buf.push_str(t);
                    let full = self.buf.clone();
                    Ok(self.reset(full))
                }
                "error" => {
                    let e = &v["error"];
                    let msg = e["data"]["message"].as_str().or(e["message"].as_str()).or(e["name"].as_str()).map(String::from).unwrap_or_else(|| e.to_string());
                    Err(format!("OpenCode: {msg}"))
                }
                _ => Ok(None),
            },
            "gemini" => match ty {
                "message" if v["role"] == "assistant" => {
                    let t = v["content"].as_str().unwrap_or("");
                    if self.new_turn {
                        self.buf.clear();
                        self.new_turn = false;
                    }
                    self.buf.push_str(t);
                    let full = self.buf.clone();
                    Ok(self.reset(full))
                }
                "tool_use" | "tool_result" => {
                    self.new_turn = true;
                    Ok(None)
                }
                "error" if v["severity"] == "error" => {
                    self.note(v["message"].as_str().unwrap_or(""));
                    Ok(None)
                }
                "result" if v["status"] == "error" => {
                    Err(format!("Gemini: {}", v["error"]["message"].as_str().unwrap_or("istek başarısız")))
                }
                _ => Ok(None),
            },
            _ => Ok(None),
        }
    }
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// Hata iletisi için hata çıktısının (yoksa tanınmayan çıktının) son satırları.
fn tail_text(stderr: &str, noise: &[String]) -> Option<String> {
    let lines: Vec<String> = strip_ansi(stderr).lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect();
    let src = if lines.is_empty() { noise.to_vec() } else { lines };
    let tail = src[src.len().saturating_sub(4)..].join(" · ");
    let tail: String = tail.chars().take(500).collect();
    (!tail.is_empty()).then_some(tail)
}

/// İstek bitince geçici klasörü siler.
struct RemoveDir(PathBuf);
impl Drop for RemoveDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Görev iptal edilirse kabuk ve başlattığı tüm alt süreçleri kapatır.
struct KillTree(Option<u32>);
impl Drop for KillTree {
    fn drop(&mut self) {
        let Some(pid) = self.0 else { return };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000)
                .spawn();
        }
        #[cfg(unix)]
        {
            // Süreç kendi grubunun lideri olarak başlatıldı (process_group(0)); grup kimliği = pid.
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &format!("-{pid}")])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Gerçek araçlarla uçtan uca deneme: `CLI_LIVE="<komut>|<shell>|<output>" cargo test cli_live -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn cli_live() {
        let spec = std::env::var("CLI_LIVE").expect("CLI_LIVE");
        let mut it = spec.split('|');
        let spec = CliSpec { command: it.next().unwrap().into(), shell: it.next().unwrap().into(), output: it.next().unwrap().into() };
        let model = std::env::var("CLI_MODEL").unwrap_or_default();
        let out = std::sync::Mutex::new(String::new());
        let res = run_cli(
            |ev| match ev {
                Out::Delta(t) => out.lock().unwrap().push_str(&t),
                Out::Reset(t) => *out.lock().unwrap() = t,
            },
            &uuid::Uuid::new_v4().to_string(),
            &spec,
            &model,
            "Kısa yanıt ver. Türkçe karakterleri koru.",
            &[ChatMsg { role: "user".into(), content: "Adım Deniz.".into() }, ChatMsg { role: "assistant".into(), content: "Merhaba Deniz!".into() }],
            "Adımı ve 'çğışöü' kelimesini aynen yaz.",
        )
        .await;
        println!("RESULT: {res:?}
TEXT: {}", out.lock().unwrap());
        res.unwrap();
    }

    fn vars(model: &str) -> Vec<(&'static str, String)> {
        vec![("model", model.into()), ("system_file", "C:\\t\\system.md".into()), ("prompt_file", "C:\\t\\prompt.md".into())]
    }

    #[test]
    fn optional_group_dropped_when_model_empty() {
        let t = "claude -p [--model {model}] --tools \"\"";
        assert_eq!(expand_template(t, &vars(""), Shell::Cmd), "claude -p --tools \"\"");
        assert_eq!(expand_template(t, &vars("opus"), Shell::Sh), "claude -p --model opus --tools \"\"");
    }

    #[test]
    fn files_are_quoted_per_shell() {
        assert_eq!(expand_template("x --sp {system_file}", &vars(""), Shell::Cmd), "x --sp \"C:\\t\\system.md\"");
        assert_eq!(expand_template("x --sp {system_file}", &vars(""), Shell::Pwsh), "x --sp 'C:\\t\\system.md'");
        let v = vec![("system_file", "/tmp/a'b/system.md".to_string())];
        assert_eq!(expand_template("x {system_file}", &v, Shell::Sh), "x '/tmp/a'\\''b/system.md'");
    }

    #[test]
    fn brackets_without_placeholders_kept() {
        assert_eq!(expand_template("[Console]::Out {model}", &vars("m"), Shell::Pwsh), "[Console]::Out m");
        assert_eq!(expand_template("echo {unknown}", &vars("m"), Shell::Cmd), "echo {unknown}");
    }

    #[test]
    fn multiline_kept_except_cmd() {
        assert_eq!(expand_template("a  [-m {model}]\nb", &vars(""), Shell::Login), "a\nb");
        assert_eq!(expand_template("a\nb", &vars(""), Shell::Cmd), "a b");
    }

    #[test]
    fn shell_from_spec() {
        let (sys, prof) = (Shell::from_spec("system"), Shell::from_spec("profile"));
        if cfg!(windows) {
            assert_eq!((sys, prof), (Shell::Cmd, Shell::Pwsh));
        } else {
            assert_eq!((sys, prof), (Shell::Sh, Shell::Login));
        }
        assert_eq!(Shell::from_spec("powershell"), prof);
    }

    #[test]
    fn prompt_embeds_system_and_history() {
        let h = [ChatMsg { role: "user".into(), content: "a".into() }, ChatMsg { role: "assistant".into(), content: "b".into() }];
        let p = compose_prompt(Some("sys"), &h, "soru");
        assert!(p.starts_with("<instructions>\nsys\n</instructions>"));
        assert!(p.contains("<user>\na\n</user>\n<assistant>\nb\n</assistant>"));
        assert!(p.contains("<message>\nsoru\n</message>"));
        assert_eq!(compose_prompt(None, &[], "yalın"), "yalın");
    }

    #[test]
    fn parses_claude_stream() {
        let mut p = OutParser::new("claude");
        let d = r#"{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}}"#;
        assert_eq!(p.line(d).unwrap(), Some(Out::Delta("OK".into())));
        let r = r#"{"type":"result","subtype":"success","is_error":false,"result":"OK!"}"#;
        assert_eq!(p.line(r).unwrap(), Some(Out::Reset("OK!".into())));
        assert!(p.got_text);
        let e = r#"{"type":"result","subtype":"success","is_error":true,"result":"limit"}"#;
        assert!(OutParser::new("claude").line(e).is_err());
    }

    #[test]
    fn parses_codex_events() {
        let mut p = OutParser::new("codex");
        assert_eq!(p.line(r#"{"type":"item.completed","item":{"type":"error","message":"uyarı"}}"#).unwrap(), None);
        assert_eq!(p.line(r#"{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}"#).unwrap(), Some(Out::Reset("OK".into())));
        assert!(p.line(r#"{"type":"turn.failed","error":{"message":"kota"}}"#).is_err());
        assert_eq!(p.line("bir uyarı satırı").unwrap(), None);
        assert_eq!(p.noise, ["bir uyarı satırı"]);
    }

    #[test]
    fn parses_opencode_and_gemini() {
        let mut o = OutParser::new("opencode");
        o.line(r#"{"type":"step_start"}"#).unwrap();
        assert_eq!(o.line(r#"{"type":"text","part":{"text":"Merhaba"}}"#).unwrap(), Some(Out::Reset("Merhaba".into())));
        let mut g = OutParser::new("gemini");
        g.line(r#"{"type":"message","role":"assistant","content":"Mer","delta":true}"#).unwrap();
        assert_eq!(g.line(r#"{"type":"message","role":"assistant","content":"haba","delta":true}"#).unwrap(), Some(Out::Reset("Merhaba".into())));
        assert!(g.line(r#"{"type":"result","status":"error","error":{"message":"x"}}"#).is_err());
    }

    #[test]
    fn text_mode_streams_lines() {
        let mut p = OutParser::new("text");
        assert_eq!(p.line("\u{1b}[32mOK\u{1b}[0m\r").unwrap(), Some(Out::Delta("OK\n".into())));
        assert!(p.got_text);
    }
}
