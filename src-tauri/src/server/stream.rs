//! /stream?url=&referer=&ua=：媒体流转发。
//! 浏览器无法自定义 Referer，而虎牙等 CDN 会校验来源；这里补齐后转发。
//! HLS 播放列表会改写其中的子列表 / 分片 / 密钥 URI，让后续请求继续经过本代理。

use std::collections::HashMap;
use std::io::Read;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Query, Request};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::Response;
use futures_util::StreamExt;
use regex::Regex;
use serde_json::json;

use super::{
    copy_upstream_headers, encode_uri_component, header_str, sanitize_header_value,
    set_stream_cors, DEFAULT_UA,
};

pub const DEFAULT_REFERER: &str = "https://www.huya.com/";
const MAX_PLAYLIST_BYTES: usize = 8 * 1024 * 1024;

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(20))
            .http1_only()
            .build()
            .expect("build stream http client")
    })
}

pub fn default_proxy_url(target: &str, referer: &str, user_agent: &str) -> String {
    let referer = if referer.is_empty() { DEFAULT_REFERER } else { referer };
    let mut out = format!(
        "/stream?url={}&referer={}",
        encode_uri_component(target),
        encode_uri_component(referer)
    );
    if !user_agent.is_empty() {
        out.push_str("&ua=");
        out.push_str(&encode_uri_component(user_agent));
    }
    out
}

pub fn is_hls_url(value: &str) -> bool {
    url::Url::parse(value)
        .map(|url| url.path().to_ascii_lowercase().ends_with(".m3u8"))
        .unwrap_or(false)
}

pub fn is_hls_content_type(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("mpegurl") || lower.contains("m3u8")
}

fn resolve_playlist_uri(value: &str, base: &url::Url) -> Option<String> {
    let uri = value.trim();
    let lower = uri.to_ascii_lowercase();
    if uri.is_empty() || lower.starts_with("data:") || lower.starts_with("blob:") || lower.starts_with("about:") {
        return None;
    }
    base.join(uri).ok().map(|url| url.to_string())
}

/// 改写 HLS 播放列表：非注释行与 #EXT 标签中的 URI="..." 都指向本地 /stream。
pub fn rewrite_hls_playlist(
    text: &str,
    base_url: &str,
    referer: &str,
    build: &dyn Fn(&str, &str) -> String,
) -> String {
    static URI_ATTR: OnceLock<Regex> = OnceLock::new();
    let uri_attr = URI_ATTR.get_or_init(|| Regex::new(r#"(?i)URI="([^"]*)""#).expect("regex"));
    let Ok(base) = url::Url::parse(base_url) else {
        return text.to_string();
    };
    text.split('\n')
        .map(|raw| raw.strip_suffix('\r').unwrap_or(raw))
        .map(|line| {
            if line.is_empty() {
                return line.to_string();
            }
            if line.trim_start().starts_with('#') {
                return uri_attr
                    .replace_all(line, |caps: &regex::Captures<'_>| {
                        let uri = &caps[1];
                        match resolve_playlist_uri(uri, &base) {
                            Some(absolute) => format!("URI=\"{}\"", build(&absolute, referer)),
                            None => format!("URI=\"{uri}\""),
                        }
                    })
                    .into_owned();
            }
            if line.trim().is_empty() {
                return line.to_string();
            }
            match resolve_playlist_uri(line, &base) {
                Some(absolute) => build(&absolute, referer),
                None => line.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn decode_playlist(bytes: &[u8], content_encoding: &str) -> String {
    let enc = content_encoding.trim().to_ascii_lowercase();
    let mut out = Vec::new();
    let decoded = if enc.contains("gzip") {
        flate2::read::GzDecoder::new(bytes).read_to_end(&mut out).is_ok()
    } else if enc.contains("deflate") {
        flate2::read::ZlibDecoder::new(bytes).read_to_end(&mut out).is_ok()
    } else {
        false
    };
    if decoded {
        String::from_utf8_lossy(&out).into_owned()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

fn error(status: StatusCode, message: &str) -> Response {
    let mut res = Response::new(Body::from(json!({ "error": message }).to_string()));
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    set_stream_cors(headers);
    res
}

// 部分虎牙 FLV 声明只有视频 (01)，后面却包含 AAC 标签。Media3 依据头部建轨。
// 只检查开头五字节，允许 TCP 分片，后续媒体块原样透传。
fn huya_flv_prefix(chunk: bytes::Bytes, offset: &mut usize) -> bytes::Bytes {
    const PREFIX: &[u8] = b"FLV\x01\x01";
    for (i, byte) in chunk.iter().take(PREFIX.len() - *offset).enumerate() {
        if *byte != PREFIX[*offset] {
            *offset = PREFIX.len();
            break;
        }
        *offset += 1;
        if *offset == PREFIX.len() {
            let mut data = chunk.to_vec();
            data[i] = 0x05;
            return data.into();
        }
    }
    chunk
}

fn bili_cdn(target: &str) -> Option<url::Url> {
    let url = url::Url::parse(target).ok()?;
    let host = url.host_str()?;
    (matches!(url.scheme(), "https" | "http")
        && url.username().is_empty() && url.password().is_none()
        && [".bilivideo.com", ".bilivideo.cn", ".bilibili.com"].iter().any(|d| host.ends_with(d))
        && url.path().ends_with(".flv")).then_some(url)
}

// 同一房间同画质并行等首个有效 FLV 头。直接转发优胜连接，丢弃其余 future 取消慢请求。
async fn fastest_bili(urls: Vec<(usize, url::Url)>, ua: &str) -> Response {
    use futures_util::stream::{self, FuturesUnordered};
    let mut pending = FuturesUnordered::new();
    for (index, url) in urls {
        pending.push(async move {
            let mut res = client().get(url)
                .header("User-Agent", ua)
                .header("Referer", "https://live.bilibili.com/")
                .header("Origin", "https://live.bilibili.com")
                .header("Accept-Encoding", "identity").send().await.ok()?;
            if !res.status().is_success() { return None; }
            let mut prefix = bytes::BytesMut::new();
            while prefix.len() < 13 {
                prefix.extend_from_slice(&res.chunk().await.ok()??);
            }
            if !prefix.starts_with(b"FLV\x01") || prefix[4] & 1 == 0 { return None; }
            Some((index, prefix.freeze(), res))
        });
    }
    while let Some(result) = pending.next().await {
        if let Some((index, prefix, res)) = result {
            let data = stream::once(async move { Ok(prefix) }).chain(res.bytes_stream());
            let mut out = Response::new(Body::from_stream(data));
            set_stream_cors(out.headers_mut());
            out.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("video/x-flv"));
            out.headers_mut().insert("x-livehub-line", HeaderValue::from(index as u32));
            return out;
        }
    }
    error(StatusCode::BAD_GATEWAY, "no playable FLV candidate")
}

pub async fn handle(Query(query): Query<HashMap<String, String>>, req: Request) -> Response {
    let Some(target) = query.get("url").filter(|value| !value.is_empty()).cloned() else {
        return error(StatusCode::BAD_REQUEST, "missing url param");
    };
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return error(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }
    match url::Url::parse(&target) {
        Ok(url) if url.scheme() == "http" || url.scheme() == "https" => {}
        _ => return error(StatusCode::BAD_REQUEST, "invalid stream url"),
    }

    let referer = query
        .get("referer")
        .filter(|value| !value.is_empty())
        .cloned()
        .unwrap_or_else(|| DEFAULT_REFERER.to_string());
    let referer = sanitize_header_value(&referer);
    let custom_ua = sanitize_header_value(
        query
            .get("ua")
            .map(String::as_str)
            .unwrap_or(&header_str(req.headers(), "x-livehub-ua")),
    );
    let user_agent = if !custom_ua.is_empty() {
        custom_ua.clone()
    } else {
        let browser = sanitize_header_value(&header_str(req.headers(), "user-agent"));
        if browser.is_empty() { DEFAULT_UA.to_string() } else { browser }
    };

    if req.method() == Method::GET && query.contains_key("bili_alt1")
        && query.get("native_flv").is_some_and(|v| v == "1")
        && !req.headers().contains_key(header::RANGE) {
        if let Some(first) = bili_cdn(&target) {
            let mut urls = vec![(0, first)];
            for (i, key) in ["bili_alt1", "bili_alt2"].iter().enumerate() {
                if let Some(alt) = query.get(*key).and_then(|v| bili_cdn(v)) {
                    if alt.path() == urls[0].1.path() && !urls.iter().any(|(_, u)| u == &alt) {
                        urls.push((i+1, alt));
                    }
                }
            }
            if urls.len() > 1 { return fastest_bili(urls, &user_agent).await; }
        }
    }

    let is_head = req.method() == Method::HEAD;
    let method = if is_head { reqwest::Method::HEAD } else { reqwest::Method::GET };
    let accept = header_str(req.headers(), "accept");
    let mut upstream = client()
        .request(method, &target)
        .header("Referer", &referer)
        .header("User-Agent", &user_agent)
        .header("Accept", if accept.is_empty() { "*/*" } else { accept.as_str() })
        .header("Accept-Encoding", "identity");
    if let Ok(origin) = url::Url::parse(&referer) {
        upstream = upstream.header("Origin", origin.origin().ascii_serialization());
    }
    for name in ["range", "if-range"] {
        let value = header_str(req.headers(), name);
        if !value.is_empty() {
            upstream = upstream.header(name, value);
        }
    }
    let cookie = header_str(req.headers(), "x-livehub-cookie");
    if !cookie.is_empty() {
        upstream = upstream.header("Cookie", super::sanitize_cookie(&cookie));
    }

    let up = match upstream.send().await {
        Ok(up) => up,
        Err(err) => {
            return error(
                StatusCode::BAD_GATEWAY,
                &format!("upstream error: {}", super::describe_reqwest_error(&err)),
            )
        }
    };

    let final_url = up.url().to_string();
    let status = up.status();
    let content_type = up
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let playlist = is_hls_url(&final_url) || is_hls_content_type(&content_type);

    if playlist && status.is_success() && !is_head {
        let encoding = up
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let mut buf = Vec::new();
        let mut body = up.bytes_stream();
        while let Some(chunk) = body.next().await {
            match chunk {
                Ok(chunk) => {
                    if buf.len() + chunk.len() > MAX_PLAYLIST_BYTES {
                        return error(StatusCode::BAD_GATEWAY, "upstream playlist too large");
                    }
                    buf.extend_from_slice(&chunk);
                }
                Err(err) => {
                    return error(
                        StatusCode::BAD_GATEWAY,
                        &format!("upstream error: {}", super::describe_reqwest_error(&err)),
                    )
                }
            }
        }
        let text = decode_playlist(&buf, &encoding);
        let ua_for_children = custom_ua.clone();
        let rewritten = rewrite_hls_playlist(&text, &final_url, &referer, &|target, target_referer| {
            default_proxy_url(target, target_referer, &ua_for_children)
        });
        let mut res = Response::new(Body::from(rewritten));
        let headers = res.headers_mut();
        let ct = if content_type.is_empty() {
            "application/vnd.apple.mpegurl; charset=utf-8".to_string()
        } else {
            content_type
        };
        if let Ok(value) = HeaderValue::from_str(&ct) {
            headers.insert(header::CONTENT_TYPE, value);
        }
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        set_stream_cors(headers);
        return res;
    }

    let mut headers = copy_upstream_headers(up.headers());
    set_stream_cors(&mut headers);
    let body = if is_head {
        Body::empty()
    } else if query.get("native_flv").is_some_and(|v| v == "1")
        && up.url().host_str().is_some_and(|host| host.ends_with(".huya.com"))
        && (status == StatusCode::OK || (status == StatusCode::PARTIAL_CONTENT
            && header_str(up.headers(), "content-range").starts_with("bytes 0-")))
    {
        let mut offset = 0;
        Body::from_stream(up.bytes_stream().map(move |result| {
            result.map(|chunk| huya_flv_prefix(chunk, &mut offset))
        }))
    } else {
        Body::from_stream(up.bytes_stream())
    };
    let mut res = Response::new(body);
    *res.status_mut() = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    *res.headers_mut() = headers;
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bili_race_skips_invalid_and_slow_and_reuses_winner() {
        use axum::{routing::get, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        const VIDEO: &str = "FLV\x01\x05\0\0\0\x09\0\0\0\0winner";
        let app = Router::new()
            .route("/bad", get(|| async { "not a live stream" }))
            .route("/fast", get(|| async { VIDEO }))
            .route("/slow", get(|| async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                VIDEO
            }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let urls = ["bad", "fast", "slow"].iter().enumerate()
            .map(|(i, path)| (i, format!("{base}/{path}").parse().unwrap()))
            .collect();
        let res = fastest_bili(urls, DEFAULT_UA).await;
        assert_eq!(res.headers()["x-livehub-line"], "1");
        let body = axum::body::to_bytes(res.into_body(), 100).await.unwrap();
        assert_eq!(body.as_ref(), VIDEO.as_bytes());
        server.abort();
    }

    #[test]
    fn huya_audio_flag_is_repaired_only_in_the_first_header() {
        for data in [b"FLV\x01\x01FLV\x01\x01", b"FLV\x01\x05FLV\x01\x01", b"raw\x01\x01FLV\x01\x01"] {
            for split in 0..=data.len() {
                let mut offset = 0;
                let mut out = Vec::new();
                for chunk in [&data[..split], &data[split..]] {
                    out.extend_from_slice(&huya_flv_prefix(bytes::Bytes::copy_from_slice(chunk), &mut offset));
                }
                let mut expected = *data;
                if data.starts_with(b"FLV") { expected[4] = 5; }
                assert_eq!(out, expected);
            }
        }
    }

    fn build(target: &str, referer: &str) -> String {
        default_proxy_url(target, referer, "")
    }

    #[test]
    fn rewrites_segments_keys_and_variants() {
        let text = "#EXTM3U\r\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\r\nseg-1.ts?x=1\r\n\r\nhttps://cdn.example/abs.ts\r\n#EXT-X-MAP:uri=\"data:abc\"";
        let out = rewrite_hls_playlist(text, "https://h.example/live/index.m3u8", "https://www.huya.com/1", &build);
        let lines: Vec<&str> = out.split('\n').collect();
        assert_eq!(lines[0], "#EXTM3U");
        assert_eq!(
            lines[1],
            "#EXT-X-KEY:METHOD=AES-128,URI=\"/stream?url=https%3A%2F%2Fh.example%2Flive%2Fkey.bin&referer=https%3A%2F%2Fwww.huya.com%2F1\""
        );
        assert_eq!(
            lines[2],
            "/stream?url=https%3A%2F%2Fh.example%2Flive%2Fseg-1.ts%3Fx%3D1&referer=https%3A%2F%2Fwww.huya.com%2F1"
        );
        assert_eq!(lines[3], "");
        assert!(lines[4].starts_with("/stream?url=https%3A%2F%2Fcdn.example%2Fabs.ts"));
        assert_eq!(lines[5], "#EXT-X-MAP:URI=\"data:abc\"");
    }

    #[test]
    fn proxy_url_carries_user_agent() {
        assert_eq!(
            default_proxy_url("https://a/b.ts", "", "UA 1"),
            "/stream?url=https%3A%2F%2Fa%2Fb.ts&referer=https%3A%2F%2Fwww.huya.com%2F&ua=UA%201"
        );
    }

    #[test]
    fn detects_hls() {
        assert!(is_hls_url("https://a/live/x.M3U8?t=1"));
        assert!(!is_hls_url("https://a/live/x.flv"));
        assert!(is_hls_content_type("application/vnd.apple.mpegurl"));
        assert!(is_hls_content_type("audio/x-mpegURL"));
    }

    #[test]
    fn decodes_gzip_playlists() {
        use std::io::Write;
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(b"#EXTM3U\nseg.ts").unwrap();
        let bytes = enc.finish().unwrap();
        assert_eq!(decode_playlist(&bytes, "gzip"), "#EXTM3U\nseg.ts");
        assert_eq!(decode_playlist(b"plain", ""), "plain");
    }
}
