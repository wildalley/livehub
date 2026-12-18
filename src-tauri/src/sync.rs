//! 多设备收藏同步：局域网扫码配对，不经过任何云端。
//!
//! - 收藏本身保存在页面 localStorage；这里保存一份可合并的同步文档
//!   （收藏条目 + 删除记录）和已配对设备，落盘到应用数据目录 `sync.json`。
//! - 本地接口 `/sync/*` 挂在回环服务上，只接受本机页面（校验 Host 与 Origin，
//!   不带 CORS 头），网页无法跨站调用。
//! - 局域网接口单独监听（首选 8096），只有 `/peer/pair` 与 `/peer/sync` 两个路由，
//!   绝不暴露本地代理。
//! - 配对码只出现在二维码 / 屏幕上，从不在网络上传输：加入方用配对码对请求做 HMAC，
//!   双方各自由配对码派生共享密钥；之后每次同步都用该密钥签名请求与响应。
//! - 合并规则：同一房间按时间戳“后写者胜”；删除记录同样带时间，旧设备无法把已删的收藏加回来。

use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

pub const LAN_PORT: u16 = 8096;
const PAIR_TTL_MS: u64 = 5 * 60 * 1000;
const MAX_SKEW_MS: u64 = 5 * 60 * 1000;
const TOMBSTONE_TTL_MS: u64 = 180 * 24 * 3600 * 1000;
const MAX_ITEMS: usize = 500;
const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LEN: usize = 10;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::getrandom(&mut buf).expect("系统随机数不可用");
    buf
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn hmac_hex(key: &[u8], msg: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC 接受任意长度密钥");
    mac.update(msg.as_bytes());
    hex(&mac.finalize().into_bytes())
}

/// 常量时间校验 HMAC。
fn hmac_verify(key: &[u8], msg: &str, sig_hex: &str) -> bool {
    let Some(sig) = unhex(sig_hex) else { return false };
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC 接受任意长度密钥");
    mac.update(msg.as_bytes());
    mac.verify_slice(&sig).is_ok()
}

pub fn new_code() -> String {
    random_bytes::<CODE_LEN>()
        .iter()
        .map(|b| CODE_ALPHABET[(*b as usize) % CODE_ALPHABET.len()] as char)
        .collect()
}

/// 手动输入的配对码：忽略大小写、空格与连字符。
pub fn normalize_code(input: &str) -> String {
    input
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

pub fn display_code(code: &str) -> String {
    if code.len() == CODE_LEN {
        format!("{}-{}", &code[..5], &code[5..])
    } else {
        code.to_string()
    }
}

/* ---------------- 可合并的收藏文档 ---------------- */

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct FavDoc {
    #[serde(default)]
    pub items: BTreeMap<String, Value>,
    #[serde(default)]
    pub removed: BTreeMap<String, u64>,
}

fn item_time(item: &Value) -> u64 {
    ["updatedAt", "addedAt"]
        .iter()
        .find_map(|k| item.get(*k).and_then(Value::as_f64))
        .map(|v| v.max(0.0) as u64)
        .unwrap_or(0)
}

fn valid_key(key: &str) -> bool {
    key.len() <= 96
        && key
            .split_once(':')
            .map(|(p, r)| !p.is_empty() && !r.is_empty() && p.chars().all(|c| c.is_ascii_lowercase()))
            .unwrap_or(false)
}

impl FavDoc {
    /// 丢弃格式不对的条目，限制条目数，防止对端塞入异常数据。
    pub fn sanitized(mut self) -> FavDoc {
        self.items.retain(|k, v| valid_key(k) && v.is_object());
        self.removed.retain(|k, _| valid_key(k));
        while self.items.len() > MAX_ITEMS {
            let oldest = self
                .items
                .iter()
                .min_by_key(|(_, v)| item_time(v))
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    self.items.remove(&k);
                }
                None => break,
            }
        }
        self
    }

    /// 合并对端文档，返回本地是否发生变化。
    pub fn merge(&mut self, other: &FavDoc) -> bool {
        let mut changed = false;
        for (key, &ts) in &other.removed {
            if self.removed.get(key).is_none_or(|&cur| cur < ts) {
                self.removed.insert(key.clone(), ts);
                changed = true;
            }
        }
        for (key, item) in &other.items {
            let incoming = item_time(item);
            let newer = match self.items.get(key) {
                Some(cur) => item_time(cur) < incoming,
                None => true,
            };
            let deleted_after = self.removed.get(key).is_some_and(|&r| r >= incoming);
            if newer && !deleted_after {
                self.items.insert(key.clone(), item.clone());
                changed = true;
            }
        }
        let removed = &self.removed;
        let before = self.items.len();
        self.items
            .retain(|k, v| !removed.get(k).is_some_and(|&r| r >= item_time(v)));
        changed |= self.items.len() != before;
        changed
    }

    fn prune(&mut self, now: u64) {
        let items = &self.items;
        self.removed.retain(|k, &mut ts| {
            now.saturating_sub(ts) < TOMBSTONE_TTL_MS && !items.get(k).is_some_and(|v| item_time(v) > ts)
        });
    }
}

/* ---------------- 持久化状态 ---------------- */

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct HostAddr {
    pub addrs: Vec<String>,
    pub port: u16,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Peer {
    pub id: String,
    pub name: String,
    pub secret: String,
    /// 对方是主机（我们扫了它的码）时记录它的地址；为空表示对方连接我们。
    #[serde(default)]
    pub host: Option<HostAddr>,
    #[serde(default)]
    pub paired_at: u64,
    #[serde(default)]
    pub last_sync: u64,
    #[serde(default)]
    pub last_error: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Store {
    device_id: String,
    device_name: String,
    #[serde(default)]
    doc: FavDoc,
    #[serde(default)]
    rev: u64,
    #[serde(default)]
    peers: Vec<Peer>,
}

struct Pairing {
    code: String,
    expires: u64,
}

struct Inner {
    store: Store,
    path: Option<PathBuf>,
    pairing: Option<Pairing>,
    lan_port: Option<u16>,
    lan_error: String,
}

#[derive(Clone)]
pub struct SyncHub {
    inner: Arc<Mutex<Inner>>,
    preferred_lan_port: u16,
}

fn default_device_name() -> String {
    if cfg!(feature = "tv") {
        return "LiveHub 电视".into();
    }
    if cfg!(target_os = "android") {
        return "LiveHub 手机".into();
    }
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 40);
    host.unwrap_or_else(|| "LiveHub 电脑".into())
}

fn clean_name(name: &str) -> String {
    let name: String = name.chars().filter(|c| !c.is_control()).take(32).collect();
    let name = name.trim().to_string();
    if name.is_empty() {
        "未命名设备".into()
    } else {
        name
    }
}

impl SyncHub {
    /// 从 `dir/sync.json` 载入；`dir` 为 None 时只在内存中运行（测试用）。
    pub fn load(dir: Option<PathBuf>, preferred_lan_port: u16) -> SyncHub {
        let path = dir.map(|d| d.join("sync.json"));
        let store = path
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice::<Store>(&bytes).ok())
            .unwrap_or_else(|| Store {
                device_id: hex(&random_bytes::<8>()),
                device_name: default_device_name(),
                doc: FavDoc::default(),
                rev: 0,
                peers: Vec::new(),
            });
        let hub = SyncHub {
            inner: Arc::new(Mutex::new(Inner {
                store,
                path,
                pairing: None,
                lan_port: None,
                lan_error: String::new(),
            })),
            preferred_lan_port,
        };
        hub.save();
        hub
    }

    fn save(&self) {
        let inner = self.inner.lock().unwrap();
        let Some(path) = inner.path.clone() else { return };
        let Ok(bytes) = serde_json::to_vec_pretty(&inner.store) else { return };
        drop(inner);
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    pub fn device_id(&self) -> String {
        self.inner.lock().unwrap().store.device_id.clone()
    }

    /// 合并文档；有变化时递增版本并落盘。返回 (rev, doc)。
    pub fn merge_doc(&self, incoming: &FavDoc) -> (u64, FavDoc) {
        let incoming = incoming.clone().sanitized();
        let mut inner = self.inner.lock().unwrap();
        let changed = inner.store.doc.merge(&incoming);
        inner.store.doc.prune(now_ms());
        if changed {
            inner.store.rev += 1;
        }
        let out = (inner.store.rev, inner.store.doc.clone());
        drop(inner);
        if changed {
            self.save();
        }
        out
    }

    pub fn doc(&self) -> (u64, FavDoc) {
        let inner = self.inner.lock().unwrap();
        (inner.store.rev, inner.store.doc.clone())
    }

    fn has_guests(&self) -> bool {
        self.inner.lock().unwrap().store.peers.iter().any(|p| p.host.is_none())
    }

    pub fn state_json(&self) -> Value {
        let inner = self.inner.lock().unwrap();
        let now = now_ms();
        let peers: Vec<Value> = inner
            .store
            .peers
            .iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "role": if p.host.is_some() { "host" } else { "guest" },
                    "address": p.host.as_ref().map(|h| format!("{}:{}", h.addrs.first().cloned().unwrap_or_default(), h.port)),
                    "pairedAt": p.paired_at,
                    "lastSync": p.last_sync,
                    "lastError": p.last_error,
                })
            })
            .collect();
        let pairing = inner.pairing.as_ref().filter(|p| p.expires > now).map(|p| p.expires);
        json!({
            "device": { "id": inner.store.device_id, "name": inner.store.device_name },
            "rev": inner.store.rev,
            "count": inner.store.doc.items.len(),
            "peers": peers,
            "lan": { "port": inner.lan_port, "addrs": lan_addrs(), "error": inner.lan_error },
            "pairingUntil": pairing,
        })
    }

    pub fn rename(&self, name: &str) {
        self.inner.lock().unwrap().store.device_name = clean_name(name);
        self.save();
    }

    pub fn remove_peer(&self, id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let before = inner.store.peers.len();
        inner.store.peers.retain(|p| p.id != id);
        let changed = inner.store.peers.len() != before;
        drop(inner);
        if changed {
            self.save();
        }
        changed
    }

    fn upsert_peer(&self, peer: Peer) {
        let mut inner = self.inner.lock().unwrap();
        inner.store.peers.retain(|p| p.id != peer.id);
        inner.store.peers.push(peer);
        drop(inner);
        self.save();
    }

    fn update_peer(&self, id: &str, f: impl FnOnce(&mut Peer)) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(peer) = inner.store.peers.iter_mut().find(|p| p.id == id) {
            f(peer);
        }
        drop(inner);
        self.save();
    }

    /* ---------- 局域网监听 ---------- */

    /// 有设备连接我们（或正在配对）时才监听局域网端口。
    pub async fn ensure_lan(&self) -> Result<u16, String> {
        if let Some(port) = self.inner.lock().unwrap().lan_port {
            return Ok(port);
        }
        let bind = |port: u16| tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port)));
        let listener = match bind(self.preferred_lan_port).await {
            Ok(l) => l,
            Err(_) => bind(0).await.map_err(|e| {
                let msg = format!("无法监听局域网端口：{e}");
                self.inner.lock().unwrap().lan_error = msg.clone();
                msg
            })?,
        };
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(existing) = inner.lan_port {
                return Ok(existing);
            }
            inner.lan_port = Some(port);
            inner.lan_error.clear();
        }
        let router = self.lan_router();
        let hub = self.clone();
        tokio::spawn(async move {
            if let Err(err) = axum::serve(listener, router).await {
                eprintln!("[livehub] 局域网同步服务退出：{err}");
            }
            hub.inner.lock().unwrap().lan_port = None;
        });
        Ok(port)
    }

    pub async fn start_if_needed(&self) {
        if self.has_guests() {
            if let Err(err) = self.ensure_lan().await {
                eprintln!("[livehub] {err}");
            }
        }
    }

    pub fn lan_router(&self) -> Router {
        Router::new()
            .route("/peer/pair", post(peer_pair))
            .route("/peer/sync", post(peer_sync))
            .with_state(self.clone())
    }

    /* ---------- 主机：发起配对 ---------- */

    pub async fn start_pairing(&self) -> Result<Value, String> {
        let port = self.ensure_lan().await?;
        let addrs = lan_addrs();
        if addrs.is_empty() {
            return Err("没有检测到局域网连接，请先连上 Wi-Fi 或网线".into());
        }
        let code = new_code();
        let expires = now_ms() + PAIR_TTL_MS;
        // 二维码最多 213 字节：链接里只放地址、端口和配对码，设备名在配对时交换
        self.inner.lock().unwrap().pairing = Some(Pairing { code: code.clone(), expires });
        let mut link = url::Url::parse("livehub://pair").expect("固定地址");
        link.query_pairs_mut()
            .append_pair("h", &addrs.join(","))
            .append_pair("p", &port.to_string())
            .append_pair("c", &code);
        Ok(json!({
            "link": link.to_string(),
            "code": display_code(&code),
            "address": format!("{}:{port}", addrs[0]),
            "addrs": addrs,
            "port": port,
            "expiresAt": expires,
        }))
    }

    pub fn cancel_pairing(&self) {
        self.inner.lock().unwrap().pairing = None;
    }

    /* ---------- 加入方：扫码后配对 ---------- */

    pub async fn join(&self, target: &JoinTarget) -> Result<Value, String> {
        let client = lan_client()?;
        let (my_id, my_name) = {
            let inner = self.inner.lock().unwrap();
            (inner.store.device_id.clone(), inner.store.device_name.clone())
        };
        let nonce = hex(&random_bytes::<16>());
        let ts = now_ms();
        let proof = hmac_hex(target.code.as_bytes(), &format!("pair|{my_id}|{ts}|{nonce}"));
        let body = json!({ "peerId": my_id, "peerName": my_name, "ts": ts, "nonce": nonce, "proof": proof });
        let mut last_err = String::from("没有可用的地址");
        for addr in &target.addrs {
            let url = format!("http://{}/peer/pair", join_host_port(addr, target.port));
            let res = client
                .post(&url)
                .header(header::CONTENT_TYPE, "application/json")
                .body(body.to_string())
                .send()
                .await;
            let res = match res {
                Ok(res) => res,
                Err(err) => {
                    last_err = format!("连接 {addr} 失败：{}", short_err(&err));
                    continue;
                }
            };
            let status = res.status();
            let text = res.text().await.unwrap_or_default();
            let reply: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if !status.is_success() {
                return Err(reply["error"].as_str().unwrap_or("对方拒绝配对").to_string());
            }
            let host_id = reply["hostId"].as_str().unwrap_or_default().to_string();
            let host_name = clean_name(reply["hostName"].as_str().unwrap_or_default());
            if host_id.is_empty() || host_id == my_id {
                return Err("对方返回的设备信息无效".into());
            }
            let secret = hmac_hex(target.code.as_bytes(), &format!("secret|{host_id}|{my_id}|{nonce}"));
            let expect = format!("paired|{host_id}|{my_id}");
            if !hmac_verify(secret.as_bytes(), &expect, reply["proof"].as_str().unwrap_or_default()) {
                return Err("对方未能证明配对码，已中止".into());
            }
            self.upsert_peer(Peer {
                id: host_id.clone(),
                name: host_name,
                secret,
                host: Some(HostAddr { addrs: vec![addr.clone()], port: target.port }),
                paired_at: now_ms(),
                last_sync: 0,
                last_error: String::new(),
            });
            let _ = self.sync_peer(&host_id).await;
            return Ok(self.state_json());
        }
        Err(last_err)
    }

    /* ---------- 加入方：与主机交换文档 ---------- */

    pub async fn sync_peer(&self, peer_id: &str) -> Result<(), String> {
        let result = self.sync_peer_inner(peer_id).await;
        let now = now_ms();
        self.update_peer(peer_id, |p| match &result {
            Ok(()) => {
                p.last_sync = now;
                p.last_error.clear();
            }
            Err(err) => p.last_error = err.clone(),
        });
        result
    }

    async fn sync_peer_inner(&self, peer_id: &str) -> Result<(), String> {
        let (peer, my_id, my_name) = {
            let inner = self.inner.lock().unwrap();
            let peer = inner.store.peers.iter().find(|p| p.id == peer_id).cloned();
            (peer, inner.store.device_id.clone(), inner.store.device_name.clone())
        };
        let peer = peer.ok_or("设备已解除配对")?;
        let host = peer.host.clone().ok_or("该设备会主动连接本机，无需从这里同步")?;
        let (_, doc) = self.doc();
        let body = serde_json::to_string(&json!({ "doc": doc, "name": my_name })).map_err(|e| e.to_string())?;
        let ts = now_ms().to_string();
        let sig = hmac_hex(peer.secret.as_bytes(), &format!("sync|{my_id}|{ts}|{body}"));
        let client = lan_client()?;
        let mut last_err = String::from("没有可用的地址");
        for addr in &host.addrs {
            let url = format!("http://{}/peer/sync", join_host_port(addr, host.port));
            let res = client
                .post(&url)
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-livehub-peer", &my_id)
                .header("x-livehub-ts", &ts)
                .header("x-livehub-sig", &sig)
                .body(body.clone())
                .send()
                .await;
            let res = match res {
                Ok(res) => res,
                Err(err) => {
                    last_err = format!("{} 不在线（{}）", peer.name, short_err(&err));
                    continue;
                }
            };
            let status = res.status();
            let resp_sig = res
                .headers()
                .get("x-livehub-sig")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_string();
            let text = res.text().await.map_err(|e| short_err(&e))?;
            if !status.is_success() {
                let reply: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                return Err(reply["error"].as_str().unwrap_or("对方拒绝同步").to_string());
            }
            if !hmac_verify(peer.secret.as_bytes(), &format!("resp|{peer_id}|{ts}|{text}"), &resp_sig) {
                return Err("对方响应签名无效".into());
            }
            let reply: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            let remote: FavDoc = serde_json::from_value(reply["doc"].clone()).map_err(|e| e.to_string())?;
            self.merge_doc(&remote);
            if let Some(name) = reply["name"].as_str() {
                let name = clean_name(name);
                self.update_peer(peer_id, |p| p.name = name);
            }
            return Ok(());
        }
        Err(last_err)
    }

    /// 与所有“主机”设备同步。返回每台设备的结果。
    pub async fn sync_all(&self) -> Vec<Value> {
        let hosts: Vec<String> = {
            let inner = self.inner.lock().unwrap();
            inner.store.peers.iter().filter(|p| p.host.is_some()).map(|p| p.id.clone()).collect()
        };
        let mut out = Vec::new();
        for id in hosts {
            let res = self.sync_peer(&id).await;
            out.push(json!({ "id": id, "ok": res.is_ok(), "error": res.err() }));
        }
        out
    }
}

pub struct JoinTarget {
    pub addrs: Vec<String>,
    pub port: u16,
    pub code: String,
}

/// 解析二维码链接 `livehub://pair?h=..&p=..&c=..`，或手动输入的“地址 + 配对码”。
pub fn parse_join(link: Option<&str>, address: Option<&str>, code: Option<&str>) -> Result<JoinTarget, String> {
    let mut addrs = Vec::new();
    let mut port = LAN_PORT;
    let mut raw_code = code.unwrap_or_default().to_string();
    if let Some(link) = link.filter(|s| !s.trim().is_empty()) {
        let url = url::Url::parse(link.trim()).map_err(|_| "无法识别的二维码")?;
        if url.scheme() != "livehub" || url.host_str() != Some("pair") {
            return Err("这不是 LiveHub 配对二维码".into());
        }
        for (k, v) in url.query_pairs() {
            match k.as_ref() {
                "h" => addrs.extend(v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty())),
                "p" => port = v.parse().map_err(|_| "二维码中的端口无效")?,
                "c" => raw_code = v.to_string(),
                _ => {}
            }
        }
    } else if let Some(address) = address {
        let address = address.trim();
        match address.rsplit_once(':') {
            Some((host, p)) if !host.contains(':') || host.starts_with('[') => {
                addrs.push(host.trim_matches(|c| c == '[' || c == ']').to_string());
                port = p.parse().map_err(|_| "端口无效")?;
            }
            _ => addrs.push(address.to_string()),
        }
    }
    addrs.retain(|a| a.parse::<IpAddr>().is_ok());
    if addrs.is_empty() {
        return Err("缺少对方的局域网地址".into());
    }
    let code = normalize_code(&raw_code);
    if code.len() != CODE_LEN {
        return Err("配对码应为 10 位".into());
    }
    Ok(JoinTarget { addrs, port, code })
}

fn join_host_port(addr: &str, port: u16) -> String {
    match addr.parse::<IpAddr>() {
        Ok(IpAddr::V6(v6)) => format!("[{v6}]:{port}"),
        _ => format!("{addr}:{port}"),
    }
}

fn short_err(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "超时".into()
    } else if err.is_connect() {
        "无法连接".into()
    } else {
        "网络错误".into()
    }
}

fn lan_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())
}

/// 本机局域网地址：通过“连接”公网地址的 UDP 套接字取出口网卡地址（不发送任何数据）。
pub fn lan_addrs() -> Vec<String> {
    let mut out = Vec::new();
    for probe in ["8.8.8.8:80", "223.5.5.5:80", "192.168.1.1:80", "10.0.0.1:80"] {
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else { continue };
        if sock.connect(probe).is_err() {
            continue;
        }
        if let Ok(addr) = sock.local_addr() {
            let ip = addr.ip();
            if !ip.is_loopback() && !ip.is_unspecified() {
                let s = ip.to_string();
                if !out.contains(&s) {
                    out.push(s);
                }
            }
        }
        if !out.is_empty() {
            break;
        }
    }
    out
}

/* ---------------- 局域网路由（对端调用） ---------------- */

fn plain_json(status: StatusCode, body: &Value) -> Response {
    let mut res = (status, body.to_string()).into_response();
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn error(status: StatusCode, msg: &str) -> Response {
    plain_json(status, &json!({ "error": msg }))
}

fn fresh(ts: u64) -> bool {
    now_ms().abs_diff(ts) <= MAX_SKEW_MS
}

async fn peer_pair(State(hub): State<SyncHub>, body: Bytes) -> Response {
    let Ok(req) = serde_json::from_slice::<Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "请求格式错误");
    };
    let peer_id = req["peerId"].as_str().unwrap_or_default().to_string();
    let nonce = req["nonce"].as_str().unwrap_or_default().to_string();
    let ts = req["ts"].as_u64().unwrap_or(0);
    if peer_id.is_empty() || peer_id.len() > 64 || nonce.len() != 32 || !fresh(ts) {
        return error(StatusCode::BAD_REQUEST, "请求无效或两台设备时间相差太大");
    }
    let (code, host_id, host_name) = {
        let mut inner = hub.inner.lock().unwrap();
        let active = inner.pairing.as_ref().filter(|p| p.expires > now_ms()).map(|p| p.code.clone());
        let Some(code) = active else {
            inner.pairing = None;
            return error(StatusCode::GONE, "对方的配对码已失效，请重新生成");
        };
        if peer_id == inner.store.device_id {
            return error(StatusCode::BAD_REQUEST, "不能和自己配对");
        }
        if !hmac_verify(
            code.as_bytes(),
            &format!("pair|{peer_id}|{ts}|{nonce}"),
            req["proof"].as_str().unwrap_or_default(),
        ) {
            return error(StatusCode::FORBIDDEN, "配对码不正确");
        }
        // 一次性：用过即失效
        inner.pairing = None;
        (code, inner.store.device_id.clone(), inner.store.device_name.clone())
    };
    let secret = hmac_hex(code.as_bytes(), &format!("secret|{host_id}|{peer_id}|{nonce}"));
    let proof = hmac_hex(secret.as_bytes(), &format!("paired|{host_id}|{peer_id}"));
    hub.upsert_peer(Peer {
        id: peer_id,
        name: clean_name(req["peerName"].as_str().unwrap_or_default()),
        secret,
        host: None,
        paired_at: now_ms(),
        last_sync: 0,
        last_error: String::new(),
    });
    plain_json(StatusCode::OK, &json!({ "hostId": host_id, "hostName": host_name, "proof": proof }))
}

async fn peer_sync(State(hub): State<SyncHub>, headers: HeaderMap, body: Bytes) -> Response {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let peer_id = get("x-livehub-peer");
    let ts_raw = get("x-livehub-ts");
    let ts: u64 = ts_raw.parse().unwrap_or(0);
    if !fresh(ts) {
        return error(StatusCode::BAD_REQUEST, "两台设备的时间相差太大");
    }
    let peer = {
        let inner = hub.inner.lock().unwrap();
        inner.store.peers.iter().find(|p| p.id == peer_id).cloned()
    };
    let Some(peer) = peer else {
        return error(StatusCode::FORBIDDEN, "本机已解除与该设备的配对，请重新扫码");
    };
    let Ok(text) = std::str::from_utf8(&body) else {
        return error(StatusCode::BAD_REQUEST, "请求格式错误");
    };
    if !hmac_verify(peer.secret.as_bytes(), &format!("sync|{peer_id}|{ts_raw}|{text}"), &get("x-livehub-sig")) {
        return error(StatusCode::FORBIDDEN, "签名无效");
    }
    let Ok(req) = serde_json::from_str::<Value>(text) else {
        return error(StatusCode::BAD_REQUEST, "请求格式错误");
    };
    let Ok(remote) = serde_json::from_value::<FavDoc>(req["doc"].clone()) else {
        return error(StatusCode::BAD_REQUEST, "收藏数据格式错误");
    };
    let (_, merged) = hub.merge_doc(&remote);
    let name = req["name"].as_str().map(clean_name);
    hub.update_peer(&peer_id, |p| {
        p.last_sync = now_ms();
        p.last_error.clear();
        if let Some(name) = name {
            p.name = name;
        }
    });
    let my_id = hub.device_id();
    let my_name = hub.inner.lock().unwrap().store.device_name.clone();
    let reply = json!({ "doc": merged, "name": my_name }).to_string();
    let sig = hmac_hex(peer.secret.as_bytes(), &format!("resp|{my_id}|{ts_raw}|{reply}"));
    let mut res = (StatusCode::OK, reply).into_response();
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    if let Ok(v) = HeaderValue::from_str(&sig) {
        res.headers_mut().insert("x-livehub-sig", v);
    }
    res
}

/* ---------------- 本地路由（本机页面调用） ---------------- */

/// 只接受本机页面：Host 必须是回环地址（防 DNS 重绑定），有 Origin 时也必须是回环地址。
fn is_local_page(headers: &HeaderMap) -> bool {
    fn loopback(hostport: &str) -> bool {
        let host = hostport.rsplit_once(':').map(|(h, _)| h).unwrap_or(hostport);
        host == "127.0.0.1" || host == "localhost"
    }
    let host_ok = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(loopback);
    let origin_ok = match headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        None => true,
        Some(origin) => origin
            .strip_prefix("http://")
            .is_some_and(loopback),
    };
    host_ok && origin_ok
}

pub(crate) async fn local_guard(req: Request, next: axum::middleware::Next) -> Response {
    if !is_local_page(req.headers()) {
        return error(StatusCode::FORBIDDEN, "同步接口只接受本机页面");
    }
    next.run(req).await
}

pub fn local_router(hub: SyncHub) -> Router {
    Router::new()
        .route("/sync/state", get(local_state))
        .route("/sync/doc", get(local_doc_get).put(local_doc_put))
        .route("/sync/pair/start", post(local_pair_start))
        .route("/sync/pair/cancel", post(local_pair_cancel))
        .route("/sync/pair/join", post(local_pair_join))
        .route("/sync/now", post(local_sync_now))
        .route("/sync/peer/remove", post(local_peer_remove))
        .route("/sync/device", post(local_device))
        .layer(axum::middleware::from_fn(local_guard))
        .with_state(hub)
}

fn doc_reply(rev: u64, doc: FavDoc) -> Response {
    plain_json(StatusCode::OK, &json!({ "rev": rev, "doc": doc }))
}

async fn local_state(State(hub): State<SyncHub>) -> Response {
    plain_json(StatusCode::OK, &hub.state_json())
}

async fn local_doc_get(State(hub): State<SyncHub>) -> Response {
    let (rev, doc) = hub.doc();
    doc_reply(rev, doc)
}

async fn local_doc_put(State(hub): State<SyncHub>, body: Bytes) -> Response {
    let Ok(doc) = serde_json::from_slice::<FavDoc>(&body) else {
        return error(StatusCode::BAD_REQUEST, "收藏数据格式错误");
    };
    let (rev, doc) = hub.merge_doc(&doc);
    doc_reply(rev, doc)
}

async fn local_pair_start(State(hub): State<SyncHub>) -> Response {
    match hub.start_pairing().await {
        Ok(v) => plain_json(StatusCode::OK, &v),
        Err(e) => error(StatusCode::SERVICE_UNAVAILABLE, &e),
    }
}

async fn local_pair_cancel(State(hub): State<SyncHub>) -> Response {
    hub.cancel_pairing();
    plain_json(StatusCode::OK, &json!({ "ok": true }))
}

async fn local_pair_join(State(hub): State<SyncHub>, body: Bytes) -> Response {
    let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let target = match parse_join(req["link"].as_str(), req["address"].as_str(), req["code"].as_str()) {
        Ok(t) => t,
        Err(e) => return error(StatusCode::BAD_REQUEST, &e),
    };
    match hub.join(&target).await {
        Ok(state) => {
            let (rev, doc) = hub.doc();
            plain_json(StatusCode::OK, &json!({ "state": state, "rev": rev, "doc": doc }))
        }
        Err(e) => error(StatusCode::BAD_GATEWAY, &e),
    }
}

async fn local_sync_now(State(hub): State<SyncHub>) -> Response {
    let results = hub.sync_all().await;
    let (rev, doc) = hub.doc();
    plain_json(StatusCode::OK, &json!({ "results": results, "rev": rev, "doc": doc, "state": hub.state_json() }))
}

async fn local_peer_remove(State(hub): State<SyncHub>, body: Bytes) -> Response {
    let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let ok = hub.remove_peer(req["id"].as_str().unwrap_or_default());
    plain_json(StatusCode::OK, &json!({ "ok": ok, "state": hub.state_json() }))
}

async fn local_device(State(hub): State<SyncHub>, body: Bytes) -> Response {
    let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if let Some(name) = req["name"].as_str() {
        hub.rename(name);
    }
    plain_json(StatusCode::OK, &hub.state_json())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fav(key: &str, t: u64) -> (String, Value) {
        let (p, r) = key.split_once(':').unwrap();
        (key.to_string(), json!({ "platform": p, "roomId": r, "updatedAt": t }))
    }

    #[test]
    fn merge_is_last_writer_wins_with_tombstones() {
        let mut a = FavDoc::default();
        a.items.extend([fav("bilibili:1", 10), fav("huya:2", 10)]);
        let mut b = FavDoc::default();
        b.items.extend([fav("bilibili:1", 20), fav("douyu:3", 5)]);
        b.removed.insert("huya:2".into(), 15);
        assert!(a.merge(&b));
        assert_eq!(item_time(&a.items["bilibili:1"]), 20);
        assert!(a.items.contains_key("douyu:3"));
        assert!(!a.items.contains_key("huya:2"), "newer delete wins");

        // 删除之前的旧副本不会把收藏加回来；删除之后重新收藏则保留
        let mut stale = FavDoc::default();
        stale.items.extend([fav("huya:2", 12)]);
        assert!(!a.merge(&stale));
        let mut readd = FavDoc::default();
        readd.items.extend([fav("huya:2", 30)]);
        assert!(a.merge(&readd));
        assert!(a.items.contains_key("huya:2"));
        // 幂等
        let copy = a.clone();
        assert!(!a.merge(&copy));
    }

    #[test]
    fn sanitizes_untrusted_docs() {
        let mut doc = FavDoc::default();
        doc.items.insert("bad".into(), json!({}));
        doc.items.insert("Bili:1".into(), json!({}));
        doc.items.insert("bilibili:1".into(), json!("not an object"));
        doc.items.extend([fav("bilibili:2", 1)]);
        let doc = doc.sanitized();
        assert_eq!(doc.items.keys().collect::<Vec<_>>(), vec!["bilibili:2"]);
    }

    #[test]
    fn parses_links_and_manual_codes() {
        let t = parse_join(Some("livehub://pair?h=192.168.1.5,10.0.0.2&p=8097&c=abcde-fghjk"), None, None).unwrap();
        assert_eq!(t.addrs, vec!["192.168.1.5", "10.0.0.2"]);
        assert_eq!(t.port, 8097);
        assert_eq!(t.code, "ABCDEFGHJK");
        let t = parse_join(None, Some("192.168.1.9"), Some("ABCDE FGHJK")).unwrap();
        assert_eq!((t.addrs[0].as_str(), t.port), ("192.168.1.9", LAN_PORT));
        assert!(parse_join(Some("https://evil.example/pair"), None, None).is_err());
        assert!(parse_join(None, Some("example.com:8096"), Some("ABCDEFGHJK")).is_err());
        assert!(parse_join(None, Some("192.168.1.9"), Some("SHORT")).is_err());
        assert_eq!(new_code().len(), CODE_LEN);
    }

    #[test]
    fn local_guard_rejects_other_origins_and_rebinding() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8095"));
        assert!(is_local_page(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("http://127.0.0.1:8095"));
        assert!(is_local_page(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("https://evil.example"));
        assert!(!is_local_page(&h));
        let mut rebound = HeaderMap::new();
        rebound.insert(header::HOST, HeaderValue::from_static("evil.example:8095"));
        assert!(!is_local_page(&rebound));
    }

    /// 手动联调：起两个“设备”（Web UI + 同步接口），供浏览器端到端测试。
    /// `LIVEHUB_WEB_ROOT=.. LIVEHUB_SYNC_DEMO_DIR=/tmp/x cargo test --lib sync_demo -- --ignored --nocapture`
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn sync_demo_two_devices() {
        let base = PathBuf::from(std::env::var("LIVEHUB_SYNC_DEMO_DIR").expect("LIVEHUB_SYNC_DEMO_DIR"));
        for (name, web, lan) in [("a", 18095u16, 18096u16), ("b", 18195, 18196)] {
            let hub = SyncHub::load(Some(base.join(name)), lan);
            hub.rename(&format!("设备{}", name.to_uppercase()));
            hub.start_if_needed().await;
            let router = crate::server::router().merge(local_router(hub));
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", web)).await.unwrap();
            tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        }
        println!("ready");
        tokio::time::sleep(Duration::from_secs(
            std::env::var("LIVEHUB_SYNC_DEMO_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(300),
        ))
        .await;
    }

    /// 两个实例在回环地址上完成“扫码配对 → 双向同步 → 删除传播 → 解除配对”。
    #[tokio::test(flavor = "multi_thread")]
    async fn pairs_and_syncs_over_http() {
        let host = SyncHub::load(None, 0);
        let guest = SyncHub::load(None, 0);
        let port = host.ensure_lan().await.unwrap();

        let mut host_doc = FavDoc::default();
        host_doc.items.extend([fav("bilibili:1", 10)]);
        host.merge_doc(&host_doc);
        let mut guest_doc = FavDoc::default();
        guest_doc.items.extend([fav("douyu:2", 11)]);
        guest.merge_doc(&guest_doc);

        // 错误配对码被拒绝，且不消耗主机的配对码
        host.start_pairing().await.ok();
        let code = host.inner.lock().unwrap().pairing.as_ref().map(|p| p.code.clone());
        let code = match code {
            Some(c) => c,
            None => {
                // 没有局域网的环境里 start_pairing 会失败；直接手动开启配对
                let c = new_code();
                host.inner.lock().unwrap().pairing = Some(Pairing { code: c.clone(), expires: now_ms() + PAIR_TTL_MS });
                c
            }
        };
        let wrong = JoinTarget { addrs: vec!["127.0.0.1".into()], port, code: "ZZZZZZZZZZ".into() };
        assert!(guest.join(&wrong).await.is_err());
        let target = JoinTarget { addrs: vec!["127.0.0.1".into()], port, code: code.clone() };
        guest.join(&target).await.expect("pairing succeeds");

        let keys = |hub: &SyncHub| hub.doc().1.items.keys().cloned().collect::<Vec<_>>();
        assert_eq!(keys(&guest), vec!["bilibili:1", "douyu:2"]);
        assert_eq!(keys(&host), vec!["bilibili:1", "douyu:2"]);

        // 配对码一次性
        let third = SyncHub::load(None, 0);
        assert!(third.join(&target).await.is_err());

        // 主机删除，访客同步后也删除
        let mut del = FavDoc::default();
        del.removed.insert("bilibili:1".into(), now_ms());
        host.merge_doc(&del);
        let results = guest.sync_all().await;
        assert_eq!(results[0]["ok"], true);
        assert_eq!(keys(&guest), vec!["douyu:2"]);

        // 主机解除配对后访客无法再同步
        let guest_id = guest.device_id();
        assert!(host.remove_peer(&guest_id));
        let results = guest.sync_all().await;
        assert_eq!(results[0]["ok"], false);
    }
}
