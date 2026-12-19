//! 读取公开直播页预载的房间数据。访客 cookie 仅在同一站点的两次请求之间使用。
use axum::extract::Path;
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{json, Value};

use super::{json_response, DEFAULT_UA};

const HOME: &str = "https://live.douyin.com/";

fn room_from_page(page: &str, id: &str) -> Option<Value> {
    for chunk in page.split("self.__pace_f.push(").skip(1) {
        let Some((raw, _)) = chunk.split_once("</script>") else {
            continue;
        };
        if !raw.contains("roomStore") {
            continue;
        }
        let Some(end) = raw.rfind(')') else { continue };
        let Ok(packet) = serde_json::from_str::<Value>(&raw[..end]) else {
            continue;
        };
        let Some((_, state)) = packet[1].as_str().and_then(|s| s.split_once(':')) else {
            continue;
        };
        let Ok(tree) = serde_json::from_str::<Value>(state) else {
            continue;
        };
        let info = &tree[3]["state"]["roomStore"]["roomInfo"];
        let room = &info["room"];
        // 未开播的房间可能只有状态，没有任何播放地址。
        let offline = matches!(room["status"].as_i64(), Some(0 | 4))
            || matches!(room["status"].as_str(), Some("0" | "4"));
        if info["web_rid"] == id && (room["stream_url"].is_object() || offline) {
            return Some(json!({
                "id_str": room["id_str"], "title": room["title"], "status": room["status"],
                "stream_url": room["stream_url"], "user_count_str": room["user_count_str"],
                "owner": {"nickname": room["owner"]["nickname"], "avatar_thumb": room["owner"]["avatar_thumb"]}
            }));
        }
    }
    None
}

async fn public_room(id: &str) -> Option<Value> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .ok()?;
    let home = client
        .get(HOME)
        .header("User-Agent", DEFAULT_UA)
        .send()
        .await
        .ok()?;
    let cookies = home
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok()?.split(';').next())
        .filter(|v| v.starts_with("ttwid=") || v.starts_with("UIFID_TEMP="))
        .collect::<Vec<_>>()
        .join("; ");
    drop(home);
    let mut res = client
        .get(format!("{HOME}{id}"))
        .header("Referer", HOME)
        .header("User-Agent", DEFAULT_UA)
        .header("Cookie", cookies)
        .send()
        .await
        .ok()?;
    let mut page = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if page.len() + chunk.len() > 6 * 1024 * 1024 {
            return None;
        }
        page.extend_from_slice(&chunk);
    }
    room_from_page(std::str::from_utf8(&page).ok()?, id)
}

pub async fn handle(Path(id): Path<String>) -> Response {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return json_response(StatusCode::BAD_REQUEST, json!({"error":"invalid room"}));
    }
    match public_room(&id).await {
        Some(room) => json_response(StatusCode::OK, json!({"room":room})),
        None => json_response(StatusCode::NOT_FOUND, json!({"error":"no public stream"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_matches_requested_room_and_ignores_script_code() {
        let info = json!({"web_rid":"42","room":{"stream_url":{"flv_pull_url":"test"},"status":2}});
        let tree = json!([null,null,null,{"state":{"roomStore":{"roomInfo":info}}}]);
        let packet = json!([1, format!("d:{tree}")]);
        let page = format!(
            "self.__pace_f.push(bad)</script><script>self.__pace_f.push({packet})</script>"
        );
        assert!(room_from_page(&page, "41").is_none());
        assert_eq!(room_from_page(&page, "42").unwrap()["status"], 2);
    }

    #[test]
    fn offline_room_does_not_require_a_stream() {
        let info = json!({"web_rid":"42","room":{"status":4}});
        let tree = json!([null,null,null,{"state":{"roomStore":{"roomInfo":info}}}]);
        let packet = json!([1, format!("d:{tree}")]);
        let page = format!("self.__pace_f.push({packet})</script>");
        assert_eq!(room_from_page(&page, "42").unwrap()["status"], 4);
    }
}
