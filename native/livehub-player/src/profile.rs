use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::PathBuf;

pub const DEFAULT_PROFILE: &str = "balanced";

pub const PROFILE_ORDER: [&str; 6] = [
    "low", "balanced", "quality", "smooth", "anime", "ultra",
];

pub const FSRCNNX_FAST: &str = "FSRCNNX_x2_8-0-4-1.glsl";
pub const FSRCNNX_HQ: &str = "FSRCNNX_x2_16-0-4-1.glsl";
pub const ANIME4K_CLAMP: &str = "Anime4K_Clamp_Highlights.glsl";
pub const ANIME4K_RESTORE_VL: &str = "Anime4K_Restore_CNN_VL.glsl";
pub const ANIME4K_RESTORE_M: &str = "Anime4K_Restore_CNN_M.glsl";
pub const ANIME4K_UPSCALE_VL: &str = "Anime4K_Upscale_CNN_x2_VL.glsl";
pub const ANIME4K_UPSCALE_M: &str = "Anime4K_Upscale_CNN_x2_M.glsl";
pub const ANIME4K_AUTO_X2: &str = "Anime4K_AutoDownscalePre_x2.glsl";
pub const ANIME4K_AUTO_X4: &str = "Anime4K_AutoDownscalePre_x4.glsl";

const ANIME4K_CHAIN: [&str; 7] = [
    ANIME4K_CLAMP,
    ANIME4K_RESTORE_VL,
    ANIME4K_RESTORE_M,
    ANIME4K_UPSCALE_VL,
    ANIME4K_UPSCALE_M,
    ANIME4K_AUTO_X2,
    ANIME4K_AUTO_X4,
];

pub struct ProfileBase {
    pub name: &'static str,
    pub label: &'static str,
    pub scale: &'static str,
    pub cscale: &'static str,
    pub dscale: &'static str,
    pub deband: bool,
    pub sharpen: f64,
    pub interpolation: bool,
    pub video_sync: &'static str,
    pub cache_secs: f64,
    pub readahead_secs: f64,
    pub shader_keys: &'static [&'static str],
}

pub const PROFILES: [ProfileBase; 6] = [
    ProfileBase {
        name: "low",
        label: "低延迟",
        scale: "bilinear",
        cscale: "bilinear",
        dscale: "bilinear",
        deband: false,
        sharpen: 0.0,
        interpolation: false,
        video_sync: "audio",
        cache_secs: 0.8,
        readahead_secs: 0.25,
        shader_keys: &[],
    },
    ProfileBase {
        name: "balanced",
        label: "均衡",
        scale: "ewa_lanczossharp",
        cscale: "ewa_lanczossharp",
        dscale: "mitchell",
        deband: true,
        sharpen: 0.18,
        interpolation: false,
        video_sync: "audio",
        cache_secs: 1.5,
        readahead_secs: 0.4,
        shader_keys: &[],
    },
    ProfileBase {
        name: "quality",
        label: "高质量超分",
        scale: "ewa_lanczossharp",
        cscale: "ewa_lanczossharp",
        dscale: "mitchell",
        deband: true,
        sharpen: 0.25,
        interpolation: false,
        video_sync: "audio",
        cache_secs: 1.5,
        readahead_secs: 0.4,
        shader_keys: &["fsrcnnx_fast"],
    },
    ProfileBase {
        name: "smooth",
        label: "平滑补帧",
        scale: "ewa_lanczossharp",
        cscale: "ewa_lanczossharp",
        dscale: "mitchell",
        deband: true,
        sharpen: 0.18,
        interpolation: true,
        video_sync: "display-resample",
        cache_secs: 2.0,
        readahead_secs: 0.5,
        shader_keys: &[],
    },
    ProfileBase {
        name: "anime",
        label: "动画优化",
        scale: "ewa_lanczossharp",
        cscale: "ewa_lanczossharp",
        dscale: "mitchell",
        deband: true,
        sharpen: 0.15,
        interpolation: false,
        video_sync: "audio",
        cache_secs: 1.5,
        readahead_secs: 0.4,
        shader_keys: &["anime4k"],
    },
    ProfileBase {
        name: "ultra",
        label: "极致（超分+补帧）",
        scale: "ewa_lanczossharp",
        cscale: "ewa_lanczossharp",
        dscale: "mitchell",
        deband: true,
        sharpen: 0.3,
        interpolation: true,
        video_sync: "display-resample",
        cache_secs: 2.0,
        readahead_secs: 0.5,
        shader_keys: &["fsrcnnx_hq"],
    },
];

#[derive(Debug, Clone)]
pub struct ResolvedProfile {
    pub name: String,
    pub label: String,
    pub args: Vec<String>,
    pub cache_secs: f64,
    pub readahead_secs: f64,
    pub shader_paths: Vec<PathBuf>,
    pub shader_names: Vec<String>,
    pub missing_shaders: Vec<String>,
}

impl ResolvedProfile {
    pub fn property_pairs(&self) -> Vec<(&str, &str)> {
        let mut pairs = Vec::new();
        for arg in &self.args {
            if let Some(rest) = arg.strip_prefix("--") {
                if let Some((key, value)) = rest.split_once('=') {
                    pairs.push((key, value));
                }
            }
        }
        pairs
    }
}

pub fn find_profile(name: &str) -> Option<&'static ProfileBase> {
    PROFILES.iter().find(|profile| profile.name == name)
}

pub fn normalize_profile(name: &str) -> &'static ProfileBase {
    find_profile(name).unwrap_or_else(|| {
        find_profile(DEFAULT_PROFILE).expect("default profile must exist")
    })
}

pub fn is_valid_profile(name: &str) -> bool {
    find_profile(name).is_some()
}

pub fn downgrade_profile(name: &str) -> Option<&'static str> {
    match name {
        "ultra" => Some("quality"),
        "quality" => Some("balanced"),
        "smooth" => Some("balanced"),
        "anime" => Some("balanced"),
        "balanced" => Some("low"),
        _ => None,
    }
}

pub fn next_profile(name: &str) -> &'static str {
    let index = PROFILE_ORDER
        .iter()
        .position(|item| *item == name)
        .unwrap_or(1);
    PROFILE_ORDER[(index + 1) % PROFILE_ORDER.len()]
}

pub fn default_shader_dirs(extra: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if !path.as_os_str().is_empty() && !dirs.contains(&path) {
            dirs.push(path);
        }
    };

    for path in extra {
        push_unique(path.clone());
    }

    if let Ok(value) = env::var("LIVEHUB_SHADER_DIR") {
        for path in env::split_paths(&value) {
            push_unique(path);
        }
    }

    if let Ok(cwd) = env::current_dir() {
        push_unique(cwd.join("tools").join("shaders"));
        push_unique(cwd.join("shaders"));
    }

    if let Ok(exe) = env::current_exe() {
        for ancestor in exe.ancestors() {
            push_unique(ancestor.join("tools").join("shaders"));
        }
    }

    if let Ok(home) = env::var("HOME") {
        push_unique(PathBuf::from(home).join(".config").join("mpv").join("shaders"));
    }

    dirs
}

pub fn scan_shader_dirs(dirs: &[PathBuf]) -> BTreeMap<String, PathBuf> {
    let mut result = BTreeMap::new();
    for dir in dirs {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if !name.to_ascii_lowercase().ends_with(".glsl") {
                continue;
            }
            result.entry(name.to_string()).or_insert(path);
        }
    }
    result
}

fn resolve_shader_list(
    shader_keys: &[&str],
    shader_map: &BTreeMap<String, PathBuf>,
) -> (Vec<PathBuf>, Vec<String>, Vec<String>) {
    let mut paths = Vec::new();
    let mut names = Vec::new();
    let mut missing = Vec::new();

    let add_by_name = |name: &str,
                           paths: &mut Vec<PathBuf>,
                           names: &mut Vec<String>,
                           missing: &mut Vec<String>|
     -> bool {
        match shader_map.get(name) {
            Some(path) => {
                paths.push(path.clone());
                names.push(name.to_string());
                true
            }
            None => {
                if !missing.iter().any(|item| item == name) {
                    missing.push(name.to_string());
                }
                false
            }
        }
    };

    for key in shader_keys {
        match *key {
            "fsrcnnx_fast" => {
                add_by_name(FSRCNNX_FAST, &mut paths, &mut names, &mut missing);
            }
            "fsrcnnx_hq" => {
                if !add_by_name(FSRCNNX_HQ, &mut paths, &mut names, &mut missing) {
                    missing.retain(|item| item != FSRCNNX_HQ);
                    add_by_name(FSRCNNX_FAST, &mut paths, &mut names, &mut missing);
                }
            }
            "anime4k" => {
                let mut added = 0usize;
                add_by_name(ANIME4K_CLAMP, &mut paths, &mut names, &mut missing);

                for name in [ANIME4K_RESTORE_VL, ANIME4K_RESTORE_M] {
                    if shader_map.contains_key(name) {
                        add_by_name(name, &mut paths, &mut names, &mut missing);
                        added += 1;
                        break;
                    }
                }
                for name in [ANIME4K_UPSCALE_VL, ANIME4K_UPSCALE_M] {
                    if shader_map.contains_key(name) {
                        add_by_name(name, &mut paths, &mut names, &mut missing);
                        added += 1;
                        break;
                    }
                }

                add_by_name(ANIME4K_AUTO_X2, &mut paths, &mut names, &mut missing);
                add_by_name(ANIME4K_AUTO_X4, &mut paths, &mut names, &mut missing);

                if added == 0 {
                    for name in ANIME4K_CHAIN {
                        if !shader_map.contains_key(name)
                            && !missing.iter().any(|item| item == name)
                        {
                            missing.push(name.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }

    (paths, names, missing)
}

pub fn resolve_profile(
    name: &str,
    shader_map: &BTreeMap<String, PathBuf>,
) -> ResolvedProfile {
    let base = normalize_profile(name);
    let (shader_paths, shader_names, missing_shaders) =
        resolve_shader_list(base.shader_keys, shader_map);
    let mut args = vec![
        format!("--scale={}", base.scale),
        format!("--cscale={}", base.cscale),
        format!("--dscale={}", base.dscale),
        format!("--deband={}", if base.deband { "yes" } else { "no" }),
        format!("--sharpen={}", base.sharpen),
        format!("--interpolation={}", if base.interpolation { "yes" } else { "no" }),
        format!("--video-sync={}", base.video_sync),
    ];
    if base.deband {
        args.push("--deband-iterations=2".to_string());
    }
    if base.interpolation {
        args.push("--tscale=linear".to_string());
        args.push("--interpolation-threshold=-1".to_string());
    }

    ResolvedProfile {
        name: base.name.to_string(),
        label: base.label.to_string(),
        args,
        cache_secs: base.cache_secs,
        readahead_secs: base.readahead_secs,
        shader_paths,
        shader_names,
        missing_shaders,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shader_map(names: &[&str]) -> BTreeMap<String, PathBuf> {
        names
            .iter()
            .map(|name| (name.to_string(), PathBuf::from(format!("/tmp/{name}"))))
            .collect()
    }

    #[test]
    fn profiles_match_expected_contract() {
        assert_eq!(PROFILES.len(), 6);
        assert_eq!(normalize_profile("quality").name, "quality");
        assert_eq!(normalize_profile("unknown").name, DEFAULT_PROFILE);
        assert_eq!(next_profile("ultra"), "low");
        assert_eq!(downgrade_profile("ultra"), Some("quality"));
        assert_eq!(downgrade_profile("low"), None);
    }

    #[test]
    fn quality_resolves_fsrcnnx_fast_and_missing_warning() {
        let resolved = resolve_profile("quality", &BTreeMap::new());
        assert!(resolved.args.iter().any(|arg| arg == "--scale=ewa_lanczossharp"));
        assert!(resolved.args.iter().any(|arg| arg == "--deband=yes"));
        assert!(resolved.shader_paths.is_empty());
        assert_eq!(resolved.missing_shaders, vec![FSRCNNX_FAST.to_string()]);
    }

    #[test]
    fn ultra_uses_hq_shader_interpolation_and_falls_back_to_fast() {
        let map = shader_map(&[FSRCNNX_HQ]);
        let resolved = resolve_profile("ultra", &map);
        assert_eq!(resolved.shader_names, vec![FSRCNNX_HQ.to_string()]);
        assert!(resolved.args.iter().any(|arg| arg == "--interpolation=yes"));
        assert!(resolved.args.iter().any(|arg| arg == "--video-sync=display-resample"));
        assert!(resolved.args.iter().any(|arg| arg == "--tscale=linear"));
        assert!(resolved.args.iter().any(|arg| arg == "--interpolation-threshold=-1"));

        let fast_only = shader_map(&[FSRCNNX_FAST]);
        let fallback = resolve_profile("ultra", &fast_only);
        assert_eq!(fallback.shader_names, vec![FSRCNNX_FAST.to_string()]);
        assert!(fallback.missing_shaders.is_empty());
    }

    #[test]
    fn anime_chain_prefers_vl_and_reports_missing_when_empty() {
        let map = shader_map(&[
            ANIME4K_CLAMP,
            ANIME4K_RESTORE_VL,
            ANIME4K_UPSCALE_M,
            ANIME4K_AUTO_X2,
            ANIME4K_AUTO_X4,
        ]);
        let resolved = resolve_profile("anime", &map);
        assert_eq!(
            resolved.shader_names,
            vec![
                ANIME4K_CLAMP,
                ANIME4K_RESTORE_VL,
                ANIME4K_UPSCALE_M,
                ANIME4K_AUTO_X2,
                ANIME4K_AUTO_X4
            ]
        );
        assert!(resolved.missing_shaders.is_empty());

        let empty = resolve_profile("anime", &BTreeMap::new());
        for name in ANIME4K_CHAIN {
            assert!(empty.missing_shaders.iter().any(|item| item == name));
        }
    }
}
