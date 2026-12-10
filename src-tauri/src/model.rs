use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const MAX_TIMELINE_MS: u64 = 4 * 60 * 60 * 1000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaExtension {
    Wav,
    M4a,
    Mp4,
    Webm,
    Ogg,
}

impl MediaExtension {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::M4a => "m4a",
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
            Self::Ogg => "ogg",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub id: Uuid,
    pub name: String,
    pub extension: MediaExtension,
    pub duration_ms: u64,
    pub video: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_rate: Option<f64>,
    #[serde(default = "assume_audio")]
    pub has_audio: bool,
    pub copy_video: bool,
    pub audio_lead_ms: u64,
    pub audio_skip_ms: u64,
    pub peaks: Vec<f32>,
}

fn assume_audio() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub start_ms: u64,
    pub end_ms: u64,
    pub volume: u8,
}

impl Clip {
    pub fn duration(&self) -> u64 {
        self.end_ms - self.start_ms
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    Room,
    Hall,
    Studio,
    Bathroom,
    Chamber,
    Plate,
    Cathedral,
    Theater,
    Ethereal,
    Slapback,
    Echo,
    PingPong,
    LongEcho,
    Chorus,
    Flanger,
    Vibrato,
    Tremolo,
    Telephone,
    BassBoost,
    Clarity,
    Compressor,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Reverb {
    pub preset: Preset,
    pub strength: u8,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Aspect {
    #[default]
    Source,
    Portrait,
    Landscape,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Backdrop {
    #[default]
    Black,
    Graphite,
    Indigo,
}

impl Backdrop {
    pub fn color(self) -> &'static str {
        match self {
            Self::Black => "0x151515",
            Self::Graphite => "0x3b3b3b",
            Self::Indigo => "0x211f37",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum VideoFilter {
    #[default]
    None,
    Mono,
    Warm,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Caption {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Visual {
    pub aspect: Aspect,
    pub background: Backdrop,
    pub filter: VideoFilter,
    pub caption: Option<Caption>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub source_id: Uuid,
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub video_clips: Option<Vec<Clip>>,
    #[serde(default)]
    pub visual: Visual,
    pub reverb: Reverb,
    pub position_ms: u64,
}

impl Draft {
    pub fn for_source(source: &Source, reverb: Reverb) -> Self {
        let clip = Clip { start_ms: 0, end_ms: source.duration_ms, volume: 100 };
        Self {
            source_id: source.id,
            clips: if source.has_audio { vec![clip.clone()] } else { Vec::new() },
            video_clips: Some(if source.video { vec![clip] } else { Vec::new() }),
            visual: Visual::default(),
            reverb,
            position_ms: 0,
        }
    }

    pub fn validate(&self, source: &Source) -> Result<(), String> {
        let video = self.video_clips(source);
        if self.source_id != source.id
            || source.duration_ms > MAX_TIMELINE_MS
            || self.reverb.strength > 100
            || self.clips.len() > 256
            || video.len() > 256
            || (!source.has_audio && !self.clips.is_empty())
            || (!source.video && !video.is_empty())
        {
            return Err("草稿参数超出支持范围".into());
        }
        for track in [&self.clips[..], video] {
            for clip in track {
                if clip.start_ms >= clip.end_ms || clip.end_ms > source.duration_ms || clip.volume > 150 {
                    return Err("时间线片段无效".into());
                }
            }
            if track_duration(track) > MAX_TIMELINE_MS {
                return Err("单条轨道最长支持 4 小时".into());
            }
        }
        if let Some(caption) = &self.visual.caption {
            if caption.text.trim().is_empty()
                || caption.text.chars().count() > 80
                || caption.start_ms >= caption.end_ms
                || caption.end_ms > MAX_TIMELINE_MS
            {
                return Err("字幕内容或时间无效".into());
            }
        }
        if self.position_ms > self.duration() {
            return Err("播放位置超出时间线".into());
        }
        Ok(())
    }

    pub fn duration(&self) -> u64 {
        track_duration(&self.clips).max(self.video_clips.as_deref().map_or(0, track_duration))
    }

    pub fn video_clips(&self, source: &Source) -> &[Clip] {
        self.video_clips.as_deref().unwrap_or(if source.video { &self.clips } else { &[] })
    }

    pub fn keeps_entire_video(&self, source: &Source) -> bool {
        let mut end = 0;
        for clip in self.video_clips(source) {
            if clip.start_ms != end {
                return false;
            }
            end = clip.end_ms;
        }
        source.copy_video && end == source.duration_ms
    }
}

pub fn track_duration(clips: &[Clip]) -> u64 {
    clips.iter().map(Clip::duration).sum()
}

pub fn track_range(clips: &[Clip], start_ms: u64, end_ms: u64) -> Vec<Clip> {
    let mut position = 0;
    let mut selected = Vec::new();
    for clip in clips {
        let end = position + clip.duration();
        if end > start_ms && position < end_ms {
            selected.push(Clip {
                start_ms: clip.start_ms + start_ms.saturating_sub(position),
                end_ms: clip.start_ms + end.min(end_ms) - position,
                volume: clip.volume,
            });
        }
        position = end;
    }
    selected
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputFormat {
    Wav,
    M4a,
    Mp4,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoQuality {
    #[default]
    Original,
    High,
    Balanced,
    Compact,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub theme: Theme,
    #[serde(default = "auto_check_updates")]
    pub check_for_updates: bool,
    pub default_effect: Reverb,
    pub export_format: Option<OutputFormat>,
    pub video_quality: VideoQuality,
}

fn auto_check_updates() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: Theme::default(),
            check_for_updates: auto_check_updates(),
            default_effect: Reverb { preset: Preset::Room, strength: 25 },
            export_format: None,
            video_quality: VideoQuality::Original,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Amber,
    Ocean,
    Forest,
    Plum,
    Rose,
    Light,
}

impl AppSettings {
    pub fn validate(&self) -> Result<(), String> {
        if self.default_effect.strength > 100 {
            return Err("全局设置超出支持范围".into());
        }
        Ok(())
    }
}

impl OutputFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::M4a => "m4a",
            Self::Mp4 => "mp4",
        }
    }
}
