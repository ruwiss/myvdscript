use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Emitter, Manager, State};

use super::settings::api_key;

/// Akış sırasında bu süre boyunca hiç veri gelmezse istek başarısız sayılır.
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Akış desteklemeyen sunucudan tek parça yanıt için üst sınır.
const NON_STREAM_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct AiState(pub(crate) Mutex<HashMap<String, JoinHandle<()>>>);

#[derive(Serialize, Clone)]
pub(crate) struct AiEvent {
    pub kind: &'static str, // delta | reset | done | error
    pub text: String,
}

/// Sohbet geçmişindeki tek bir mesaj (yalnızca "user" ya da "assistant").
#[derive(Deserialize, Clone)]
pub struct ChatMsg {
    pub role: String,
    pub content: String,
}

/// Sistem istemi, (varsa) önceki sohbet ve son kullanıcı mesajından istek gövdesindeki mesaj listesini kurar.
fn build_messages(system: &str, history: &[ChatMsg], user: &str) -> Vec<Value> {
    let mut out = vec![json!({ "role": "system", "content": system })];
    for m in history {
        let role = if m.role == "assistant" { "assistant" } else { "user" };
        if !m.content.trim().is_empty() {
            out.push(json!({ "role": role, "content": m.content }));
        }
    }
    out.push(json!({ "role": "user", "content": user }));
    out
}

fn endpoint(base: &str, path: &str) -> String {
    format!("{}/{}", base.trim().trim_end_matches('/'), path)
}

fn with_auth(rb: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    match api_key() {
        Some(k) => rb.bearer_auth(k),
        None => rb,
    }
}

#[tauri::command]
pub async fn list_models(base_url: String) -> Result<Vec<String>, String> {
    let resp = with_auth(crate::http::client().get(endpoint(&base_url, "models")))
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Bağlanılamadı: {e}"))?;
    let status = resp.status();
    let v: Value = resp.json().await.map_err(|e| format!("Yanıt okunamadı: {e}"))?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", v["error"]["message"].as_str().unwrap_or("hata")));
    }
    let mut ids: Vec<String> = v["data"]
        .as_array()
        .or_else(|| v.as_array())
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str().or_else(|| m.as_str()).map(String::from))
        .collect();
    ids.sort();
    Ok(ids)
}

/// Çıktıyı `ai://<request_id>` olayı olarak akıtır.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn ai_stream(
    app: AppHandle,
    state: State<'_, AiState>,
    request_id: String,
    base_url: String,
    model: String,
    system: String,
    user: String,
    temperature: f64,
    history: Option<Vec<ChatMsg>>,
) {
    let messages = build_messages(&system, history.as_deref().unwrap_or(&[]), &user);
    let event = format!("ai://{request_id}");
    let rid = request_id.clone();
    let handle = tauri::async_runtime::spawn(async move {
        match run_stream(&app, &event, &base_url, &model, messages, temperature).await {
            Ok(()) => {
                let _ = app.emit(&event, AiEvent { kind: "done", text: String::new() });
            }
            Err(e) => {
                let _ = app.emit(&event, AiEvent { kind: "error", text: e });
            }
        }
        if let Some(st) = app.try_state::<AiState>() {
            st.0.lock().unwrap().remove(&rid);
        }
    });
    state.0.lock().unwrap().insert(request_id, handle);
}

async fn run_stream(
    app: &AppHandle,
    event: &str,
    base_url: &str,
    model: &str,
    messages: Vec<Value>,
    temperature: f64,
) -> Result<(), String> {
    let body = json!({
        "model": model,
        "stream": true,
        "temperature": temperature,
        "messages": messages,
    });
    let resp = with_auth(crate::http::client().post(endpoint(base_url, "chat/completions")))
        .json(&body)
        .send();
    // Başlıklar gelene kadar da sonsuza dek beklenmez.
    let resp = tokio::time::timeout(NON_STREAM_TIMEOUT, resp)
        .await
        .map_err(|_| format!("Sunucu yanıt vermiyor ({} sn içinde yanıt gelmedi)", NON_STREAM_TIMEOUT.as_secs()))?
        .map_err(|e| {
            if e.is_timeout() { "Sunucuya bağlanılamadı (zaman aşımı)".to_string() } else { format!("Bağlanılamadı: {e}") }
        })?;
    let status = resp.status();
    if !status.is_success() {
        let t = resp.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<Value>(&t)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(String::from))
            .unwrap_or(t);
        return Err(format!("HTTP {status}: {}", msg.chars().take(300).collect::<String>()));
    }
    let is_sse = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(|c| c.contains("event-stream"))
        .unwrap_or(false);

    let emit = |text: String| {
        let _ = app.emit(event, AiEvent { kind: "delta", text });
    };

    if !is_sse {
        // Akış desteklemeyen sunucu: tek parça yanıt.
        let v: Value = tokio::time::timeout(NON_STREAM_TIMEOUT, resp.json())
            .await
            .map_err(|_| format!("Sunucu yanıt vermiyor ({} sn içinde yanıt gelmedi)", NON_STREAM_TIMEOUT.as_secs()))?
            .map_err(|e| e.to_string())?;
        emit(v["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string());
        return Ok(());
    }

    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = vec![];
    loop {
        let next = tokio::time::timeout(STREAM_IDLE_TIMEOUT, stream.next())
            .await
            .map_err(|_| format!("Sunucu yanıt vermiyor ({} sn veri gelmedi)", STREAM_IDLE_TIMEOUT.as_secs()))?;
        let Some(chunk) = next else { break };
        buf.extend_from_slice(&chunk.map_err(|e| format!("Akış kesildi: {e}"))?);
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim().strip_prefix("data:") else { continue };
            let data = data.trim();
            if data == "[DONE]" {
                return Ok(());
            }
            let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
            if let Some(err) = v["error"]["message"].as_str() {
                return Err(err.to_string());
            }
            if let Some(t) = v["choices"][0]["delta"]["content"].as_str() {
                if !t.is_empty() {
                    emit(t.to_string());
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, request_id: String) {
    if let Some(h) = state.0.lock().unwrap().remove(&request_id) {
        h.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(role: &str, content: &str) -> ChatMsg {
        ChatMsg { role: role.into(), content: content.into() }
    }

    #[test]
    fn messages_without_history() {
        let v = build_messages("sys", &[], "soru");
        assert_eq!(v.len(), 2);
        assert_eq!(v[0]["role"], "system");
        assert_eq!(v[1]["content"], "soru");
    }

    #[test]
    fn messages_with_history_sanitized() {
        let h = [m("user", "a"), m("assistant", "b"), m("system", "c"), m("assistant", "  ")];
        let v = build_messages("sys", &h, "d");
        let roles: Vec<&str> = v.iter().map(|x| x["role"].as_str().unwrap()).collect();
        // "system" rolü kullanıcı mesajına indirgenir, boş mesaj atlanır.
        assert_eq!(roles, ["system", "user", "assistant", "user", "user"]);
        assert_eq!(v[4]["content"], "d");
    }
}
