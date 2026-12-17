//! /bili-qr/{generate,poll,nav}：B站官方扫码登录（Passport QR），同 tools/proxy.js。

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use axum::extract::{Path, Query};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};

use super::{header_str, json_response};

const BILI_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/126.0 Safari/537.36";

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .expect("build bili http client")
    })
}

struct Upstream {
    json: Value,
    set_cookies: Vec<String>,
}

async fn fetch_json(url: &str, cookie: Option<&str>) -> Result<Upstream, String> {
    let mut req = client()
        .get(url)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .header("User-Agent", BILI_UA)
        .header("Accept", "application/json, text/plain, */*");
    if let Some(cookie) = cookie {
        req = req.header("Cookie", super::sanitize_cookie(cookie));
    }
    let res = req.send().await.map_err(|err| {
        if err.is_timeout() {
            "请求 B站超时".to_string()
        } else {
            super::describe_reqwest_error(&err)
        }
    })?;
    let status = res.status().as_u16();
    let set_cookies = res
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok().map(str::to_string))
        .collect();
    let text = res.text().await.map_err(|err| super::describe_reqwest_error(&err))?;
    let json = serde_json::from_str(&text)
        .map_err(|_| format!("B站返回非 JSON 响应（HTTP {status}）"))?;
    Ok(Upstream { json, set_cookies })
}

#[derive(Debug, Default, PartialEq)]
pub struct BiliCookies {
    pub sessdata: String,
    pub bili_jct: String,
    pub dede_user_id: String,
}

pub fn extract_bili_cookies(set_cookies: &[String], redirect_url: &str) -> BiliCookies {
    let mut map: HashMap<String, String> = HashMap::new();
    for raw in set_cookies {
        let first = raw.split(';').next().unwrap_or("");
        if let Some((key, value)) = first.split_once('=') {
            let (key, value) = (key.trim(), value.trim());
            if !key.is_empty() && !value.is_empty() {
                map.insert(key.to_string(), value.to_string());
            }
        }
    }
    if let Ok(url) = url::Url::parse(redirect_url) {
        for (key, value) in url.query_pairs() {
            if matches!(key.as_ref(), "SESSDATA" | "bili_jct" | "DedeUserID")
                && !value.is_empty()
                && !map.contains_key(key.as_ref())
            {
                map.insert(key.into_owned(), value.into_owned());
            }
        }
    }
    BiliCookies {
        sessdata: map.remove("SESSDATA").unwrap_or_default(),
        bili_jct: map.remove("bili_jct").unwrap_or_default(),
        dede_user_id: map.remove("DedeUserID").unwrap_or_default(),
    }
}

fn valid_qrcode_key(key: &str) -> bool {
    (8..=128).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub async fn handle(
    Path(action): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    match action.as_str() {
        "generate" => match fetch_json(
            "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
            None,
        )
        .await
        {
            Ok(up) => {
                let data = &up.json["data"];
                let url = data["url"].as_str().unwrap_or("");
                let key = data["qrcode_key"].as_str().unwrap_or("");
                if up.json["code"].as_i64() != Some(0) || url.is_empty() || key.is_empty() {
                    let message = up.json["message"].as_str().unwrap_or("生成 B站二维码失败");
                    return json_response(StatusCode::BAD_GATEWAY, json!({ "ok": false, "error": message }));
                }
                json_response(StatusCode::OK, json!({ "ok": true, "url": url, "qrcodeKey": key }))
            }
            Err(err) => json_response(StatusCode::BAD_GATEWAY, json!({ "ok": false, "error": err })),
        },
        "poll" => {
            let key = query.get("qrcode_key").map(|v| v.trim()).unwrap_or("");
            if !valid_qrcode_key(key) {
                return json_response(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "无效的 qrcode_key" }));
            }
            let url = format!(
                "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key={}",
                super::encode_uri_component(key)
            );
            match fetch_json(&url, None).await {
                Ok(up) => {
                    let data = &up.json["data"];
                    let code = data["code"].as_i64().unwrap_or(-1);
                    let cookies = if code == 0 {
                        extract_bili_cookies(&up.set_cookies, data["url"].as_str().unwrap_or(""))
                    } else {
                        BiliCookies::default()
                    };
                    json_response(
                        StatusCode::OK,
                        json!({
                            "ok": true,
                            "code": code,
                            "message": data["message"].as_str().unwrap_or(""),
                            "sessdata": cookies.sessdata,
                            "biliJct": cookies.bili_jct,
                            "dedeUserId": cookies.dede_user_id,
                        }),
                    )
                }
                Err(err) => json_response(StatusCode::BAD_GATEWAY, json!({ "ok": false, "error": err })),
            }
        }
        "nav" => {
            let cookie = header_str(&headers, "x-livehub-cookie");
            let cookie = cookie.trim();
            if cookie.is_empty() {
                return json_response(StatusCode::OK, json!({ "ok": true, "isLogin": false }));
            }
            match fetch_json("https://api.bilibili.com/x/web-interface/nav", Some(cookie)).await {
                Ok(up) => {
                    let data = &up.json["data"];
                    json_response(
                        StatusCode::OK,
                        json!({
                            "ok": true,
                            "isLogin": data["isLogin"].as_bool().unwrap_or(false),
                            "uname": data["uname"].as_str().unwrap_or(""),
                            "face": data["face"].as_str().unwrap_or(""),
                            "mid": data["mid"].as_i64().unwrap_or(0),
                            "vipStatus": data["vipStatus"].as_i64().unwrap_or(0),
                        }),
                    )
                }
                Err(err) => json_response(StatusCode::BAD_GATEWAY, json!({ "ok": false, "error": err })),
            }
        }
        _ => json_response(StatusCode::NOT_FOUND, json!({ "error": "not found" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_cookies_from_set_cookie_and_redirect() {
        let set = vec![
            "SESSDATA=abc%2C123; Path=/; HttpOnly".to_string(),
            "bili_jct=; Path=/".to_string(),
        ];
        let got = extract_bili_cookies(
            &set,
            "https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=42&bili_jct=jct&SESSDATA=ignored",
        );
        assert_eq!(
            got,
            BiliCookies {
                sessdata: "abc%2C123".to_string(),
                bili_jct: "jct".to_string(),
                dede_user_id: "42".to_string(),
            }
        );
    }

    #[test]
    fn validates_qrcode_keys() {
        assert!(valid_qrcode_key("abcdEFGH_1234-xyz"));
        assert!(!valid_qrcode_key("short"));
        assert!(!valid_qrcode_key("abcdefgh/../x"));
    }
}
