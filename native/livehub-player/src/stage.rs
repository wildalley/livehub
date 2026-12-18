//! 页面上报的播放舞台矩形（CSS 像素，相对 WebView 视口左上角）。
//! Linux GTK 内嵌层与 Windows / macOS 宿主层共用。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StageRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub visible: bool,
}

impl Default for StageRect {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            visible: false,
        }
    }
}

/// 解析 `{"type":"stage-rect",...}` 消息；其他消息返回 None。
pub fn parse_stage_rect(text: &str) -> Option<StageRect> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    stage_rect_from_value(&value)
}

pub fn stage_rect_from_value(value: &serde_json::Value) -> Option<StageRect> {
    if value.get("type").and_then(|v| v.as_str()) != Some("stage-rect") {
        return None;
    }
    let x = value.get("x")?.as_f64()?;
    let y = value.get("y")?.as_f64()?;
    let width = value.get("width")?.as_f64()?;
    let height = value.get("height")?.as_f64()?;
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }
    let visible = value
        .get("visible")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Some(StageRect {
        x: x.round().clamp(-32768.0, 32768.0) as i32,
        y: y.round().clamp(-32768.0, 32768.0) as i32,
        width: width.round().clamp(1.0, 16384.0) as i32,
        height: height.round().clamp(1.0, 16384.0) as i32,
        visible,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stage_rect_messages_and_ignores_other_messages() {
        let rect = parse_stage_rect(
            r#"{"type":"stage-rect","x":12.4,"y":54.6,"width":800,"height":450,"visible":true}"#,
        )
        .expect("stage rect");
        assert_eq!(
            rect,
            StageRect {
                x: 12,
                y: 55,
                width: 800,
                height: 450,
                visible: true,
            }
        );
        assert!(parse_stage_rect(r#"{"type":"ping"}"#).is_none());
        assert!(parse_stage_rect("not-json").is_none());
    }
}
