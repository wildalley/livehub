use std::fmt::Write as _;
use std::time::{Duration, Instant};

pub const DANMU_OVERLAY_ID: i64 = 1;
pub const DANMU_RES_X: i64 = 1280;
pub const DANMU_RES_Y: i64 = 720;
const DANMU_RES_X_F: f64 = 1280.0;
const DANMU_RES_Y_F: f64 = 720.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DanmuItem {
    pub text: String,
    pub color: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DanmuConfig {
    pub enabled: bool,
    pub font_size: f64,
    pub area: f64,
    pub speed: f64,
    pub max_on_screen: usize,
    pub opacity: f64,
}

impl Default for DanmuConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            font_size: 24.0,
            area: 0.5,
            speed: 1.0,
            max_on_screen: 18,
            opacity: 0.92,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct DanmuConfigPatch {
    pub enabled: Option<bool>,
    pub font_size: Option<f64>,
    pub area: Option<f64>,
    pub speed: Option<f64>,
    pub max_on_screen: Option<usize>,
    pub opacity: Option<f64>,
}

#[derive(Debug, Clone)]
struct ActiveBullet {
    escaped_text: String,
    color_bgr: String,
    y: f64,
    start_x: f64,
    x: f64,
    width_est: f64,
    base_speed: f64,
    font_size: f64,
    started_at: Instant,
}

pub struct DanmuOverlay {
    config: DanmuConfig,
    bullets: Vec<ActiveBullet>,
    lane_until: Vec<Option<Instant>>,
    overlay_visible: bool,
}

impl DanmuOverlay {
    pub fn new() -> Self {
        Self {
            config: DanmuConfig::default(),
            bullets: Vec::new(),
            lane_until: Vec::new(),
            overlay_visible: false,
        }
    }

    pub fn has_active(&self) -> bool {
        self.config.enabled && !self.bullets.is_empty()
    }

    pub fn overlay_visible(&self) -> bool {
        self.overlay_visible
    }

    pub fn mark_visible(&mut self, visible: bool) {
        self.overlay_visible = visible;
    }

    pub fn clear(&mut self) -> bool {
        let had = !self.bullets.is_empty() || self.overlay_visible;
        self.bullets.clear();
        self.lane_until.clear();
        had
    }

    pub fn apply_config(&mut self, patch: DanmuConfigPatch, now: Instant) -> bool {
        let prev_speed = self.config.speed;
        let prev_area = self.config.area;
        let prev_enabled = self.config.enabled;

        if let Some(enabled) = patch.enabled {
            self.config.enabled = enabled;
        }
        if let Some(font_size) = patch.font_size {
            if font_size.is_finite() {
                self.config.font_size = font_size.clamp(14.0, 44.0);
            }
        }
        if let Some(area) = patch.area {
            if area.is_finite() {
                self.config.area = area.clamp(0.25, 1.0);
            }
        }
        if let Some(speed) = patch.speed {
            if speed.is_finite() && speed > 0.0 {
                self.config.speed = speed.clamp(0.25, 3.0);
            }
        }
        if let Some(max) = patch.max_on_screen {
            self.config.max_on_screen = max.clamp(1, 60);
            if self.bullets.len() > self.config.max_on_screen {
                let excess = self.bullets.len() - self.config.max_on_screen;
                self.bullets.drain(0..excess);
            }
        }
        if let Some(opacity) = patch.opacity {
            if opacity.is_finite() {
                self.config.opacity = opacity.clamp(0.15, 1.0);
            }
        }

        if !self.config.enabled {
            self.bullets.clear();
            self.lane_until.clear();
            return prev_enabled || self.overlay_visible;
        }

        if (self.config.speed - prev_speed).abs() > f64::EPSILON && !self.bullets.is_empty() {
            for bullet in &mut self.bullets {
                let elapsed = now.saturating_duration_since(bullet.started_at).as_secs_f64();
                bullet.x = bullet.start_x - bullet.base_speed * prev_speed * elapsed;
                bullet.start_x = bullet.x;
                bullet.started_at = now;
            }
        }

        if (self.config.area - prev_area).abs() > f64::EPSILON {
            let max_y = DANMU_RES_Y_F * self.config.area;
            self.bullets.retain(|bullet| bullet.y < max_y);
            self.lane_until.clear();
        }

        !self.bullets.is_empty() || self.overlay_visible
    }

    pub fn push_items(&mut self, items: Vec<DanmuItem>, now: Instant) -> bool {
        if !self.config.enabled || items.is_empty() {
            return false;
        }

        let virtual_fs = (self.config.font_size * 1.28).clamp(18.0, 52.0);
        let lane_h = (virtual_fs * 1.32 + 4.0).ceil();
        let lane_count = ((DANMU_RES_Y_F * self.config.area) / lane_h)
            .floor()
            .max(1.0) as usize;
        if self.lane_until.len() < lane_count {
            self.lane_until.resize(lane_count, None);
        }

        let mut added = false;
        let item_count = items.len();
        for (idx, item) in items.into_iter().enumerate() {
            let clean = sanitize_danmu_text(&item.text, 120);
            if clean.is_empty() {
                continue;
            }
            while self.bullets.len() >= self.config.max_on_screen {
                self.bullets.remove(0);
            }

            let lane = self.pick_lane(now, lane_count);
            let width_est = estimate_text_width(&clean, virtual_fs);
            let base_speed = (DANMU_RES_X_F / 6.8) + (width_est * 0.08).min(56.0);
            let effective_speed = (base_speed * self.config.speed).max(40.0);
            // 同一批到达的多条弹幕略微错开起始 X，避免垂直齐步滚动
            let stagger_x = if item_count > 1 {
                (idx as f64) * 26.0
            } else {
                0.0
            };
            let start_x = DANMU_RES_X_F + 18.0 + stagger_x;
            let gap_px = 56.0;
            let clear_secs = ((width_est + gap_px + stagger_x) / effective_speed).clamp(0.4, 15.0);
            let until = now + Duration::from_secs_f64(clear_secs);
            let y = (lane as f64) * lane_h + 10.0;

            let bullet = ActiveBullet {
                escaped_text: escape_ass(&clean),
                color_bgr: css_color_to_ass_bgr(item.color.as_deref()),
                y,
                start_x,
                x: start_x,
                width_est,
                base_speed,
                font_size: virtual_fs,
                started_at: now,
            };
            if lane < self.lane_until.len() {
                self.lane_until[lane] = Some(until);
            }
            self.bullets.push(bullet);
            added = true;
        }
        added
    }

    fn pick_lane(&self, now: Instant, lane_count: usize) -> usize {
        let mut best_lane = 0usize;
        let mut earliest: Option<Instant> = None;
        for i in 0..lane_count {
            match self.lane_until.get(i).copied().flatten() {
                None => return i,
                Some(until) if until <= now => return i,
                Some(until) => {
                    if earliest.map(|e| until < e).unwrap_or(true) {
                        earliest = Some(until);
                        best_lane = i;
                    }
                }
            }
        }
        best_lane
    }

    pub fn render_ass(&mut self, now: Instant) -> Option<String> {
        if !self.config.enabled {
            self.bullets.clear();
            return None;
        }
        let speed_mul = self.config.speed;
        self.bullets.retain_mut(|bullet| {
            let elapsed = now.saturating_duration_since(bullet.started_at).as_secs_f64();
            bullet.x = bullet.start_x - bullet.base_speed * speed_mul * elapsed;
            bullet.x + bullet.width_est >= -48.0
        });
        for slot in &mut self.lane_until {
            if let Some(until) = *slot {
                if until <= now {
                    *slot = None;
                }
            }
        }
        if self.bullets.is_empty() {
            return None;
        }

        let fill_alpha = ((1.0 - self.config.opacity) * 255.0).round().clamp(0.0, 235.0) as u8;
        let outline_alpha = ((1.0 - self.config.opacity * 0.88) * 255.0)
            .round()
            .clamp(0.0, 245.0) as u8;

        let mut out = String::with_capacity(self.bullets.len() * 112);
        for (i, bullet) in self.bullets.iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            let _ = write!(
                out,
                "{{\\an7\\q2\\pos({:.1},{:.1})\\fs{:.0}\\b1\\bord2.0\\shad0\\1c&H{}&\\3c&H000000&\\1a&H{:02X}&\\3a&H{:02X}&}}{}",
                bullet.x,
                bullet.y,
                bullet.font_size,
                bullet.color_bgr,
                fill_alpha,
                outline_alpha,
                bullet.escaped_text
            );
        }
        Some(out)
    }
}

pub fn sanitize_danmu_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch == '\r' || ch == '\n' || ch == '\t' || ch.is_control() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
                count += 1;
            }
        } else {
            prev_space = ch == ' ';
            out.push(ch);
            count += 1;
        }
        if count >= max_chars {
            break;
        }
    }
    out.trim().to_string()
}

pub fn escape_ass(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str("\u{2216}"),
            '{' => out.push_str("\\{"),
            '}' => out.push_str("\\}"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn css_color_to_ass_bgr(color: Option<&str>) -> String {
    let Some(raw) = color else {
        return "FFFFFF".to_string();
    };
    let s = raw.trim();
    if s.is_empty() {
        return "FFFFFF".to_string();
    }
    let hex = if let Some(rest) = s.strip_prefix('#') {
        rest
    } else if s.len() == 6 && s.chars().all(|c| c.is_ascii_hexdigit()) {
        s
    } else if let Ok(num) = s.parse::<u32>() {
        let rgb = num & 0x00FF_FFFF;
        let r = (rgb >> 16) & 0xFF;
        let g = (rgb >> 8) & 0xFF;
        let b = rgb & 0xFF;
        return format!("{b:02X}{g:02X}{r:02X}");
    } else {
        return "FFFFFF".to_string();
    };

    if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        let r = &hex[0..2];
        let g = &hex[2..4];
        let b = &hex[4..6];
        return format!(
            "{}{}{}",
            b.to_ascii_uppercase(),
            g.to_ascii_uppercase(),
            r.to_ascii_uppercase()
        );
    }
    if hex.len() == 3 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        let mut chars = hex.chars();
        let r = chars.next().unwrap().to_ascii_uppercase();
        let g = chars.next().unwrap().to_ascii_uppercase();
        let b = chars.next().unwrap().to_ascii_uppercase();
        return format!("{b}{b}{g}{g}{r}{r}");
    }
    "FFFFFF".to_string()
}

fn estimate_text_width(text: &str, font_size: f64) -> f64 {
    let mut width = 16.0;
    for ch in text.chars() {
        if ch.is_ascii() {
            width += font_size * 0.56;
        } else {
            width += font_size * 1.02;
        }
    }
    width
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_css_rgb_colors_to_ass_bgr() {
        assert_eq!(css_color_to_ass_bgr(Some("#ff4f5e")), "5E4FFF");
        assert_eq!(css_color_to_ass_bgr(Some("#0f8")), "88FF00");
        assert_eq!(css_color_to_ass_bgr(Some("16777215")), "FFFFFF");
        assert_eq!(css_color_to_ass_bgr(Some("255")), "FF0000");
        assert_eq!(css_color_to_ass_bgr(None), "FFFFFF");
    }

    #[test]
    fn escapes_ass_tags_and_renders_moving_bullets() {
        let mut overlay = DanmuOverlay::new();
        let t0 = Instant::now();
        overlay.push_items(
            vec![DanmuItem {
                text: "测试{弹幕}123".to_string(),
                color: Some("#ff0000".to_string()),
            }],
            t0,
        );
        assert!(overlay.has_active());
        let frame0 = overlay.render_ass(t0).expect("initial ass frame");
        assert!(frame0.contains("\\1c&H0000FF&"));
        assert!(frame0.contains("测试\\{弹幕\\}123"));

        let frame1 = overlay
            .render_ass(t0 + Duration::from_secs(1))
            .expect("moved ass frame");
        assert_ne!(frame0, frame1);

        let frame_done = overlay.render_ass(t0 + Duration::from_secs(20));
        assert!(frame_done.is_none());
        assert!(!overlay.has_active());
    }

    #[test]
    fn applies_config_disable_and_max_limit() {
        let mut overlay = DanmuOverlay::new();
        let now = Instant::now();
        overlay.apply_config(
            DanmuConfigPatch {
                max_on_screen: Some(2),
                ..Default::default()
            },
            now,
        );
        overlay.push_items(
            vec![
                DanmuItem { text: "a".into(), color: None },
                DanmuItem { text: "b".into(), color: None },
                DanmuItem { text: "c".into(), color: None },
            ],
            now,
        );
        let ass = overlay.render_ass(now).expect("two bullets");
        assert_eq!(ass.lines().count(), 2);

        overlay.apply_config(
            DanmuConfigPatch {
                enabled: Some(false),
                ..Default::default()
            },
            now,
        );
        assert!(!overlay.has_active());
        assert!(overlay.render_ass(now).is_none());
    }
}
