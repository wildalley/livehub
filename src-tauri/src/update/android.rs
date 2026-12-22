//! Android 手机和电视共用包名，必须根据构建时的 tv 特性精确选择发布附件。
use super::Progress;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;
#[cfg(target_os = "android")]
use std::time::Duration;
use tokio::{fs, io::AsyncWriteExt};

#[derive(Clone)]
pub(super) struct Apk {
    url: String,
    pub(super) size: u64,
    sha256: String,
}

impl Apk {
    pub(super) fn from_release(release: &Value, tv: bool) -> Result<Self, String> {
        let tag = release["tag_name"].as_str().unwrap_or_default();
        if tag.is_empty()
            || !tag
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
        {
            return Err("发布版本号无效".into());
        }
        let variant = if tv { "android-tv" } else { "android" };
        let name = format!("livehub-{tag}-{variant}.apk");
        let asset = release["assets"]
            .as_array()
            .and_then(|assets| assets.iter().find(|a| a["name"] == name))
            .ok_or_else(|| format!("该版本暂未提供 {name}，请稍后重试"))?;
        let size = asset["size"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or("安装包大小无效")?;
        let sha256 = asset["digest"]
            .as_str()
            .and_then(|s| s.strip_prefix("sha256:"))
            .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
            .ok_or("安装包缺少有效的 SHA-256 校验值")?;
        Ok(Self {
            url: format!("https://github.com/wildalley/livehub/releases/download/{tag}/{name}"),
            size,
            sha256: sha256.to_ascii_lowercase(),
        })
    }

    #[cfg(target_os = "android")]
    pub(super) async fn download(
        &self,
        cache: &Path,
        progress: &Mutex<Progress>,
    ) -> Result<(), String> {
        let response = reqwest::Client::builder()
            .user_agent("LiveHub-update")
            .https_only(true)
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?
            .get(&self.url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| e.without_url().to_string())?;
        self.save(response, cache, progress).await
    }

    async fn save(
        &self,
        mut response: reqwest::Response,
        cache: &Path,
        progress: &Mutex<Progress>,
    ) -> Result<(), String> {
        let partial = cache.join("livehub-update.part");
        let result = async {
            let mut file = fs::File::create(&partial)
                .await
                .map_err(|e| e.to_string())?;
            let mut digest = Sha256::new();
            let mut downloaded = 0;
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|e| e.without_url().to_string())?
            {
                downloaded += chunk.len() as u64;
                if downloaded > self.size {
                    return Err("安装包大小超出预期".to_string());
                }
                file.write_all(&chunk).await.map_err(|e| e.to_string())?;
                digest.update(&chunk);
                progress.lock().unwrap().downloaded = downloaded;
            }
            if downloaded != self.size || format!("{:x}", digest.finalize()) != self.sha256 {
                return Err("安装包不完整或校验失败，请重试".to_string());
            }
            file.flush().await.map_err(|e| e.to_string())?;
            drop(file);
            fs::rename(&partial, cache.join("livehub-update.apk"))
                .await
                .map_err(|e| e.to_string())
        }
        .await;
        if result.is_err() {
            let _ = fs::remove_file(partial).await;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn release() -> Value {
        let digest = format!("sha256:{:x}", Sha256::digest(b"apk"));
        json!({"tag_name":"v1.2.3", "assets":[
            {"name":"livehub-v1.2.3-android-tv.apk", "size":4, "digest":digest},
            {"name":"livehub-v1.2.3-android.apk", "size":3, "digest":digest}
        ]})
    }

    #[test]
    fn selects_only_the_matching_build() {
        let mut metadata = release();
        let phone = Apk::from_release(&metadata, false).unwrap();
        assert_eq!(phone.url, "https://github.com/wildalley/livehub/releases/download/v1.2.3/livehub-v1.2.3-android.apk");
        let tv = Apk::from_release(&metadata, true).unwrap();
        assert!(tv.url.ends_with("-android-tv.apk"));
        metadata["assets"][0]["name"] = json!("old-android-tv.apk");
        assert!(Apk::from_release(&metadata, true).is_err());
        metadata["assets"][1]["digest"] = Value::Null;
        assert!(Apk::from_release(&metadata, false).is_err());
    }

    #[tokio::test]
    async fn only_verified_downloads_reach_the_installer() {
        let dir = std::env::temp_dir().join(format!("livehub-apk-{}", std::process::id()));
        fs::create_dir(&dir).await.unwrap();
        let apk = Apk::from_release(&release(), false).unwrap();
        let progress = Mutex::new(Progress::default());
        let response =
            |body: &'static str| reqwest::Response::from(axum::http::Response::new(body));
        let target = dir.join("livehub-update.apk");
        for body in ["ap", "bad", "extra"] {
            assert!(apk.save(response(body), &dir, &progress).await.is_err());
            assert!(!target.exists() && !dir.join("livehub-update.part").exists());
        }
        apk.save(response("apk"), &dir, &progress).await.unwrap();
        assert_eq!(progress.lock().unwrap().downloaded, 3);
        assert_eq!(fs::read(&target).await.unwrap(), b"apk");
        fs::remove_file(target).await.unwrap();
        fs::remove_dir(dir).await.unwrap();
    }
}
