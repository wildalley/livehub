mod cli;
mod control;
mod danmu;
#[cfg(all(target_os = "linux", feature = "desktop"))]
mod embed;
mod mpv_ffi;
mod player;
mod probe;
mod probe_gl;
mod profile;
mod render;

use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;
use std::process;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use cli::{build_headers, help_text, parse_args, CliOptions};
use player::CoreOutput;
use probe::{run_probe, ProbeOptions};
use profile::{default_shader_dirs, resolve_profile, scan_shader_dirs};

fn main() {
    if let Err(err) = run() {
        eprintln!("[livehub-native] 错误：{err}");
        process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let options = parse_args(&args)?;

    if options.help {
        print!("{}", help_text());
        return Ok(());
    }
    if options.version {
        println!("livehub-player {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }

    let shader_dirs = default_shader_dirs(&options.shader_dirs);
    let shader_map = scan_shader_dirs(&shader_dirs);

    if options.print_config {
        print_config(&options, &shader_map, &shader_dirs);
        return Ok(());
    }

    if options.probe || options.probe_gl {
        let core = player::build_core(&options, CoreOutput::Probe)?;
        let probe_options = ProbeOptions {
            url: options.urls[0].clone(),
            width: options.probe_size.0,
            height: options.probe_size.1,
            dump_ppm: options.dump_ppm.clone(),
            profile: options.profile.clone(),
            headers: build_headers(&options),
            shader_map: shader_map.clone(),
            verbose: options.verbose,
        };
        let report = if options.probe_gl {
            probe_gl::run_gl_probe(&core, &probe_options)?
        } else {
            run_probe(&core, &probe_options)?
        };
        if options.json {
            println!("{}", report.to_json());
        } else {
            let label = if report.mode == "opengl" {
                "libmpv OpenGL 渲染"
            } else {
                "libmpv 软件渲染"
            };
            println!(
                "[probe] {label}通过：{}x{}，stride={}，有效像素 {:.1}%，平均 RGB=({:.1}, {:.1}, {:.1})",
                report.width,
                report.height,
                report.stride,
                report.non_black_ratio * 100.0,
                report.mean_rgb[0],
                report.mean_rgb[1],
                report.mean_rgb[2]
            );
            println!("[probe] 渲染器：{}", report.renderer);
            println!(
                "[probe] 档位 {}，shader: {}，缺失: {}",
                report.profile,
                if report.shader_names.is_empty() {
                    "无".to_string()
                } else {
                    report.shader_names.join(" + ")
                },
                if report.missing_shaders.is_empty() {
                    "无".to_string()
                } else {
                    report.missing_shaders.join(", ")
                }
            );
            if let Some(path) = &options.dump_ppm {
                println!("[probe] 已保存 PPM：{}", path.display());
            }
        }
        return Ok(());
    }

    if options.headless {
        return run_headless(options, shader_map);
    }

    if options.embed {
        #[cfg(all(target_os = "linux", feature = "desktop"))]
        {
            return embed::run_embed(options, shader_map);
        }
        #[cfg(not(all(target_os = "linux", feature = "desktop")))]
        {
            return Err("当前构建不支持桌面内嵌壳，请使用 Linux + desktop feature".to_string());
        }
    }

    render::run_window(options, shader_map)
}

fn run_headless(
    options: CliOptions,
    shader_map: BTreeMap<String, PathBuf>,
) -> Result<(), String> {
    let core = player::build_core(&options, CoreOutput::Headless)?;
    let (events_tx, events_rx) = mpsc::channel();
    let mut player = player::spawn_player(
        core,
        player::PlayerOptions {
            profile: options.profile.clone(),
            shader_map,
            auto_downgrade: options.auto_downgrade,
            verbose: options.verbose,
            user_agent: options.user_agent.clone(),
            events: Some(events_tx),
            telemetry: None,
        },
    );
    let deadline = options
        .duration
        .map(|seconds| Instant::now() + Duration::from_secs_f64(seconds));
    let bridge = control::spawn_stdio_bridge(player.sender(), events_rx, deadline, None);
    if !options.urls.is_empty() {
        player.send(player::PlayerCommand::Play(player::initial_play_request(
            &options,
        )));
    }
    let _ = bridge.join();
    player.shutdown();
    Ok(())
}

fn print_config(
    options: &CliOptions,
    shader_map: &BTreeMap<String, PathBuf>,
    shader_dirs: &[PathBuf],
) {
    let resolved = resolve_profile(&options.profile, shader_map);
    if options.json {
        let args = resolved
            .args
            .iter()
            .map(|arg| format!("\"{}\"", json_escape(arg)))
            .collect::<Vec<_>>()
            .join(",");
        let shaders = resolved
            .shader_paths
            .iter()
            .map(|path| format!("\"{}\"", json_escape(&path.to_string_lossy())))
            .collect::<Vec<_>>()
            .join(",");
        let missing = resolved
            .missing_shaders
            .iter()
            .map(|name| format!("\"{}\"", json_escape(name)))
            .collect::<Vec<_>>()
            .join(",");
        let dirs = shader_dirs
            .iter()
            .map(|path| format!("\"{}\"", json_escape(&path.to_string_lossy())))
            .collect::<Vec<_>>()
            .join(",");
        println!(
            "{{\"profile\":\"{}\",\"label\":\"{}\",\"args\":[{}],\"cache_secs\":{},\"readahead_secs\":{},\"shaders\":[{}],\"missing_shaders\":[{}],\"shader_dirs\":[{}]}}",
            json_escape(&resolved.name),
            json_escape(&resolved.label),
            args,
            resolved.cache_secs,
            resolved.readahead_secs,
            shaders,
            missing,
            dirs
        );
        return;
    }

    println!("profile={} ({})", resolved.name, resolved.label);
    for arg in &resolved.args {
        println!("option={arg}");
    }
    println!("cache-secs={}", resolved.cache_secs);
    println!("demuxer-readahead-secs={}", resolved.readahead_secs);
    if resolved.shader_paths.is_empty() {
        println!("shader=(none)");
    } else {
        for path in &resolved.shader_paths {
            println!("shader={}", path.display());
        }
    }
    if !resolved.missing_shaders.is_empty() {
        println!("missing={}", resolved.missing_shaders.join(","));
    }
}

fn json_escape(value: &str) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out
}
