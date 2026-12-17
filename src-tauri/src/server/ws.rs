//! /ws?target=wss://...：弹幕 WebSocket 转发。
//! 先完成上游连接与握手，再升级浏览器连接，避免页面过早发送认证帧导致丢包。
//! 上游只收到与目标站匹配的 Origin，并复用浏览器 UA（同 tools/ws-headers.js）。

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::ws::{CloseFrame as AxumCloseFrame, Message as AxumMessage, WebSocket, WebSocketUpgrade};
use axum::extract::Query;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame as UpCloseFrame;
use tokio_tungstenite::tungstenite::Message as UpMessage;

use super::{header_str, sanitize_header_value, DEFAULT_UA};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);

const WS_ORIGINS: [(&str, &str); 5] = [
    ("bilibili.com", "https://live.bilibili.com"),
    ("hdslb.com", "https://live.bilibili.com"),
    ("douyu.com", "https://www.douyu.com"),
    ("huya.com", "https://www.huya.com"),
    ("douyin.com", "https://live.douyin.com"),
];

fn host_matches(hostname: &str, domain: &str) -> bool {
    hostname == domain || hostname.ends_with(&format!(".{domain}"))
}

pub fn resolve_ws_origin(target: &url::Url, request_origin: &str) -> String {
    let hostname = target.host_str().unwrap_or("").to_ascii_lowercase();
    for (domain, origin) in WS_ORIGINS {
        if host_matches(&hostname, domain) {
            return origin.to_string();
        }
    }
    let browser = sanitize_header_value(request_origin);
    if !browser.is_empty() {
        return browser;
    }
    let scheme = if target.scheme() == "wss" { "https" } else { "http" };
    match (target.host_str(), target.port()) {
        (Some(host), Some(port)) => format!("{scheme}://{host}:{port}"),
        (Some(host), None) => format!("{scheme}://{host}"),
        _ => String::new(),
    }
}

fn plain_error(status: StatusCode, message: String) -> Response {
    let mut res = (status, message).into_response();
    res.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res
}

pub async fn handle(
    ws: WebSocketUpgrade,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let Some(target) = query.get("target").filter(|value| !value.is_empty()) else {
        return plain_error(StatusCode::BAD_REQUEST, "missing target".to_string());
    };
    let target_url = match url::Url::parse(target) {
        Ok(url) if url.scheme() == "ws" || url.scheme() == "wss" => url,
        _ => return plain_error(StatusCode::BAD_REQUEST, "invalid target".to_string()),
    };

    let mut request = match target.as_str().into_client_request() {
        Ok(request) => request,
        Err(err) => return plain_error(StatusCode::BAD_REQUEST, format!("invalid target: {err}")),
    };
    let user_agent = {
        let ua = sanitize_header_value(&header_str(&headers, "user-agent"));
        if ua.is_empty() { DEFAULT_UA.to_string() } else { ua }
    };
    let origin = resolve_ws_origin(&target_url, &header_str(&headers, "origin"));
    if let Ok(value) = user_agent.parse() {
        request.headers_mut().insert("User-Agent", value);
    }
    if !origin.is_empty() {
        if let Ok(value) = origin.parse() {
            request.headers_mut().insert("Origin", value);
        }
    }

    let upstream = match tokio::time::timeout(
        CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(request),
    )
    .await
    {
        Ok(Ok((stream, _response))) => stream,
        Ok(Err(err)) => {
            eprintln!("[livehub] WS 上游连接失败：{err} -> {target}");
            return plain_error(
                StatusCode::BAD_GATEWAY,
                format!("WebSocket upstream failed: {err}"),
            );
        }
        Err(_) => {
            eprintln!("[livehub] WS 上游连接超时 -> {target}");
            return plain_error(
                StatusCode::BAD_GATEWAY,
                "WebSocket upstream failed: 连接上游超时".to_string(),
            );
        }
    };

    ws.on_upgrade(move |socket| relay(socket, upstream))
}

async fn relay(
    socket: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    let (mut client_tx, mut client_rx) = socket.split();
    let (mut up_tx, mut up_rx) = upstream.split();

    let to_upstream = async {
        while let Some(Ok(message)) = client_rx.next().await {
            let forward = match message {
                AxumMessage::Text(text) => UpMessage::Text(text.as_str().into()),
                AxumMessage::Binary(data) => UpMessage::Binary(data),
                AxumMessage::Ping(_) | AxumMessage::Pong(_) => continue,
                AxumMessage::Close(frame) => {
                    let frame = frame.map(|f| UpCloseFrame {
                        code: CloseCode::from(f.code),
                        reason: f.reason.as_str().into(),
                    });
                    let _ = up_tx.send(UpMessage::Close(frame)).await;
                    break;
                }
            };
            if up_tx.send(forward).await.is_err() {
                break;
            }
        }
        let _ = up_tx.close().await;
    };

    let to_client = async {
        while let Some(Ok(message)) = up_rx.next().await {
            let forward = match message {
                UpMessage::Text(text) => AxumMessage::Text(text.as_str().into()),
                UpMessage::Binary(data) => AxumMessage::Binary(data),
                UpMessage::Ping(_) | UpMessage::Pong(_) | UpMessage::Frame(_) => continue,
                UpMessage::Close(frame) => {
                    let frame = frame.map(|f| AxumCloseFrame {
                        code: u16::from(f.code),
                        reason: f.reason.as_str().into(),
                    });
                    let _ = client_tx.send(AxumMessage::Close(frame)).await;
                    break;
                }
            };
            if client_tx.send(forward).await.is_err() {
                break;
            }
        }
        let _ = client_tx.close().await;
    };

    // 任一方向结束即整体收口
    tokio::select! {
        _ = to_upstream => {}
        _ = to_client => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> url::Url {
        url::Url::parse(value).unwrap()
    }

    #[test]
    fn maps_known_platform_origins() {
        assert_eq!(
            resolve_ws_origin(&url("wss://broadcastlv.chat.bilibili.com/sub"), "http://127.0.0.1:8095"),
            "https://live.bilibili.com"
        );
        assert_eq!(
            resolve_ws_origin(&url("wss://danmuproxy.douyu.com:8506/"), ""),
            "https://www.douyu.com"
        );
        assert_eq!(
            resolve_ws_origin(&url("wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/"), ""),
            "https://live.douyin.com"
        );
    }

    #[test]
    fn falls_back_to_browser_origin_then_target() {
        assert_eq!(resolve_ws_origin(&url("wss://example.org/x"), "https://page.test"), "https://page.test");
        assert_eq!(resolve_ws_origin(&url("ws://example.org:9000/x"), ""), "http://example.org:9000");
        assert!(!host_matches("evilbilibili.com", "bilibili.com"));
    }
}
