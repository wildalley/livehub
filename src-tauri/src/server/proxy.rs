//! /proxy?url=<encoded>：带 Referer / UA / Cookie 的通用 HTTP 转发（规避 CORS）。
//! 行为与 tools/proxy.js handleProxy 一致：不跟随重定向、原样透传响应体。

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::{Query, Request};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use serde_json::json;

use super::{copy_upstream_headers, header_str, json_response, set_cors, DEFAULT_UA};

const MAX_REQUEST_BODY: usize = 4 * 1024 * 1024;

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(15))
            .http1_only()
            .build()
            .expect("build proxy http client")
    })
}

pub struct ProxyHeaders {
    pub referer: String,
    pub origin: String,
    pub user_agent: String,
}

/// referer / origin / ua 既支持 X-LiveHub-* 请求头，也支持同名 query 参数。
pub fn resolve_proxy_headers(
    target: &url::Url,
    request_headers: &axum::http::HeaderMap,
    query: &HashMap<String, String>,
) -> ProxyHeaders {
    let pick = |header: &str, key: &str| -> String {
        let from_header = header_str(request_headers, header);
        if !from_header.is_empty() {
            return from_header;
        }
        query.get(key).cloned().unwrap_or_default()
    };
    let mut referer = pick("x-livehub-referer", "referer");
    if referer.is_empty() {
        referer = format!("{}/", target.origin().ascii_serialization());
    }
    let origin = pick("x-livehub-origin", "origin");
    let custom_ua = super::sanitize_header_value(&pick("x-livehub-ua", "ua"));
    let user_agent = if !custom_ua.is_empty() {
        custom_ua
    } else {
        let browser = header_str(request_headers, "user-agent");
        if browser.is_empty() {
            DEFAULT_UA.to_string()
        } else {
            browser
        }
    };
    ProxyHeaders {
        referer: super::sanitize_header_value(&referer),
        origin: super::sanitize_header_value(&origin),
        user_agent,
    }
}

pub async fn handle(Query(query): Query<HashMap<String, String>>, req: Request) -> Response {
    let Some(target) = query.get("url").filter(|value| !value.is_empty()) else {
        return json_response(StatusCode::BAD_REQUEST, json!({ "error": "missing url param" }));
    };
    let target = match url::Url::parse(target) {
        Ok(url) if url.scheme() == "http" || url.scheme() == "https" => url,
        _ => return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid url" })),
    };

    let (parts, body) = req.into_parts();
    let headers = resolve_proxy_headers(&target, &parts.headers, &query);
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);

    let mut upstream = client()
        .request(method, target.clone())
        .header("Referer", &headers.referer)
        .header("User-Agent", &headers.user_agent);
    for name in ["content-type", "accept", "accept-language"] {
        let value = header_str(&parts.headers, name);
        if !value.is_empty() {
            upstream = upstream.header(name, value);
        }
    }
    if !headers.origin.is_empty() {
        upstream = upstream.header("Origin", &headers.origin);
    }
    let cookie = header_str(&parts.headers, "x-livehub-cookie");
    if !cookie.is_empty() {
        upstream = upstream.header("Cookie", super::sanitize_cookie(&cookie));
    }
    if parts.method != Method::GET && parts.method != Method::HEAD {
        match to_bytes(body, MAX_REQUEST_BODY).await {
            Ok(bytes) => upstream = upstream.body(bytes),
            Err(_) => {
                return json_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    json!({ "error": "request body too large" }),
                )
            }
        }
    }

    match upstream.send().await {
        Ok(up) => {
            let status = StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out_headers = copy_upstream_headers(up.headers());
            set_cors(&mut out_headers);
            let body = if parts.method == Method::HEAD {
                Body::empty()
            } else {
                Body::from_stream(up.bytes_stream())
            };
            let mut res = Response::new(body);
            *res.status_mut() = status;
            *res.headers_mut() = out_headers;
            res
        }
        Err(err) => json_response(
            StatusCode::BAD_GATEWAY,
            json!({ "error": format!("upstream error: {}", super::describe_reqwest_error(&err)) }),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderMap;

    #[test]
    fn referer_defaults_to_target_origin() {
        let target = url::Url::parse("https://m.douyu.com/api/room?id=1").unwrap();
        let resolved = resolve_proxy_headers(&target, &HeaderMap::new(), &HashMap::new());
        assert_eq!(resolved.referer, "https://m.douyu.com/");
        assert_eq!(resolved.origin, "");
        assert_eq!(resolved.user_agent, DEFAULT_UA);
    }

    #[test]
    fn header_overrides_query_and_strips_newlines() {
        let target = url::Url::parse("https://a.example/").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-livehub-referer", "https://live.bilibili.com/".parse().unwrap());
        let mut query = HashMap::new();
        query.insert("referer".to_string(), "https://ignored/".to_string());
        query.insert("ua".to_string(), "UA\r\nX-Evil: 1".to_string());
        let resolved = resolve_proxy_headers(&target, &headers, &query);
        assert_eq!(resolved.referer, "https://live.bilibili.com/");
        assert_eq!(resolved.user_agent, "UA X-Evil: 1");
    }
}
