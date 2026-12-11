use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const MAX_TIMELINE_MS: u64 = 4 * 60 * 60 * 1000;
pub const MAX_EXTRA_TRACKS: usize = 8;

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
    #[serde(default = "normal_speed", skip_serializing_if = "is_normal_speed")]
    pub speed_percent: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fades: Option<Fades>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<Picture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gap_before_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<Transition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub denoise: Option<Denoise>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub motion: Vec<MotionKeyframe>,
}

impl Clip {
    pub fn new(start_ms: u64, end_ms: u64, volume: u8) -> Self {
        Self {
            start_ms,
            end_ms,
            volume,
            speed_percent: normal_speed(),
            fades: None,
            picture: None,
            gap_before_ms: None,
            transition: None,
            denoise: None,
            motion: Vec::new(),
        }
    }

    pub fn duration(&self) -> u64 {
        let speed = u64::from(self.speed_percent);
        ((self.end_ms - self.start_ms) * 100 + speed / 2).checked_div(speed).unwrap_or(0).max(1)
    }

    pub fn source_elapsed(&self, timeline_ms: u64) -> u64 {
        (timeline_ms * u64::from(self.speed_percent) + 50) / 100
    }

    pub fn gap(&self) -> u64 {
        self.gap_before_ms.unwrap_or_default()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Denoise {
    Light,
    Strong,
}

impl Denoise {
    pub fn reduction_db(self) -> u8 {
        match self {
            Self::Light => 8,
            Self::Strong => 16,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionKeyframe {
    pub at: u16,
    pub zoom_percent: u16,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TransitionColor {
    Black,
    White,
}

impl TransitionColor {
    pub fn ffmpeg(self) -> &'static str {
        match self {
            Self::Black => "black",
            Self::White => "white",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub color: TransitionColor,
    pub duration_ms: u64,
}

impl Transition {
    pub fn half(self, clip: &Clip) -> u64 {
        (self.duration_ms / 2).min(clip.duration() / 2)
    }
}

fn normal_speed() -> u16 {
    100
}

fn is_normal_speed(speed: &u16) -> bool {
    *speed == normal_speed()
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fades {
    pub fade_in_ms: u64,
    pub fade_out_ms: u64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Crop {
    #[default]
    Source,
    Square,
    Portrait,
    Landscape,
}

impl Crop {
    pub fn ratio(self) -> Option<(u32, u32)> {
        match self {
            Self::Source => None,
            Self::Square => Some((1, 1)),
            Self::Portrait => Some((9, 16)),
            Self::Landscape => Some((16, 9)),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    pub rotation: u16,
    #[serde(default)]
    pub crop: Crop,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_rect: Option<CropRect>,
    #[serde(default)]
    pub filter: VideoFilter,
    #[serde(default)]
    pub mirror: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inset: Option<Inset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask: Option<Mask>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub struct CropRect {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
}

impl CropRect {
    fn valid(self) -> bool {
        self.width >= 50
            && self.height >= 50
            && u32::from(self.x) + u32::from(self.width) <= 1000
            && u32::from(self.y) + u32::from(self.height) <= 1000
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mask {
    Rectangle,
    Ellipse,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Inset {
    pub corner: InsetCorner,
    pub size_percent: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum InsetCorner {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Audio,
    Video,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrackMix {
    pub volume: u8,
    pub balance: i8,
    pub muted: bool,
    pub solo: bool,
}

impl Default for TrackMix {
    fn default() -> Self {
        Self { volume: 100, balance: 0, muted: false, solo: false }
    }
}

impl TrackMix {
    fn valid(self) -> bool {
        self.volume <= 150 && (-100..=100).contains(&self.balance)
    }

    pub fn gains(self) -> [f32; 2] {
        let gain = f32::from(self.volume) / 100.0;
        let balance = f32::from(self.balance) / 100.0;
        [gain * (1.0 - balance.max(0.0)), gain * (1.0 + balance.min(0.0))]
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layer {
    pub id: Uuid,
    pub kind: TrackKind,
    pub source_id: Uuid,
    pub offset_ms: u64,
    pub clips: Vec<Clip>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mix: Option<TrackMix>,
}

impl Layer {
    pub fn validate_source(&self, source: &Source) -> Result<(), String> {
        if self.source_id != source.id
            || !match self.kind {
                TrackKind::Audio => source.has_audio,
                TrackKind::Video => source.video,
            }
            || self.clips.iter().any(|clip| clip.end_ms > source.duration_ms)
        {
            return Err("附加轨道与素材不匹配".into());
        }
        Ok(())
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
    Cool,
    Contrast,
    Sepia,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_mix: Option<TrackMix>,
    #[serde(default)]
    pub video_clips: Option<Vec<Clip>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub layers: Vec<Layer>,
    #[serde(default)]
    pub visual: Visual,
    pub reverb: Reverb,
    pub position_ms: u64,
}

impl Draft {
    pub fn for_source(source: &Source, reverb: Reverb) -> Self {
        let clip = Clip::new(0, source.duration_ms, 100);
        Self {
            source_id: source.id,
            clips: if source.has_audio { vec![clip.clone()] } else { Vec::new() },
            audio_mix: None,
            video_clips: Some(if source.video { vec![clip] } else { Vec::new() }),
            layers: Vec::new(),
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
            || self.layers.len() > MAX_EXTRA_TRACKS
            || (!source.has_audio && !self.clips.is_empty())
            || (!source.video && !video.is_empty())
        {
            return Err("草稿参数超出支持范围".into());
        }
        validate_track(&self.clips, source.duration_ms, 0)?;
        if self.audio_mix.is_some_and(|mix| !mix.valid()) {
            return Err("主音轨混音参数无效".into());
        }
        validate_track(video, source.duration_ms, 0)?;
        let mut ids = std::collections::HashSet::new();
        for layer in &self.layers {
            if layer.clips.is_empty() || !ids.insert(layer.id) {
                return Err("附加轨道无效".into());
            }
            if layer.mix.is_some_and(|mix| layer.kind != TrackKind::Audio || !mix.valid()) {
                return Err("轨道混音参数无效".into());
            }
            validate_track(&layer.clips, MAX_TIMELINE_MS, layer.offset_ms)?;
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
        self.track_end(TrackKind::Audio, &self.clips)
            .max(self.track_end(TrackKind::Video, self.video_clips.as_deref().unwrap_or_default()))
    }

    pub fn track_end(&self, kind: TrackKind, primary: &[Clip]) -> u64 {
        self.layers
            .iter()
            .filter(|layer| layer.kind == kind)
            .map(|layer| layer.offset_ms + track_duration(&layer.clips))
            .fold(track_duration(primary), u64::max)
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

fn validate_track(clips: &[Clip], source_ms: u64, offset: u64) -> Result<(), String> {
    if clips.len() > 256
        || clips.iter().any(|clip| {
            clip.start_ms >= clip.end_ms
                || clip.end_ms > source_ms
                || clip.volume > 150
                || !(50..=200).contains(&clip.speed_percent)
                || clip.gap() > MAX_TIMELINE_MS
                || clip.transition.is_some_and(|transition| !(200..=2000).contains(&transition.duration_ms))
                || clip.motion.len() > 32
                || clip.motion.iter().any(|key| key.at > 1000 || !(100..=200).contains(&key.zoom_percent))
                || clip.motion.windows(2).any(|keys| keys[0].at >= keys[1].at)
                || clip
                    .fades
                    .is_some_and(|fades| fades.fade_in_ms > clip.duration() || fades.fade_out_ms > clip.duration())
                || clip.picture.is_some_and(|picture| {
                    !matches!(picture.rotation, 0 | 90 | 180 | 270)
                        || picture.crop_rect.is_some_and(|rect| !rect.valid())
                        || picture.inset.is_some_and(|inset| !(20..=60).contains(&inset.size_percent))
                })
        })
    {
        return Err("时间线片段无效".into());
    }
    if offset.saturating_add(track_duration(clips)) > MAX_TIMELINE_MS {
        return Err("单条轨道最长支持 4 小时".into());
    }
    Ok(())
}

pub fn track_duration(clips: &[Clip]) -> u64 {
    clips.iter().map(|clip| clip.gap() + clip.duration()).sum()
}

pub fn track_range(clips: &[Clip], start_ms: u64, end_ms: u64) -> Vec<Clip> {
    let mut position = 0;
    let mut selected = Vec::new();
    for clip in clips {
        position += clip.gap();
        let end = position + clip.duration();
        if end > start_ms && position < end_ms {
            let length = clip.end_ms - clip.start_ms;
            let first = clip.source_elapsed(start_ms.saturating_sub(position)).min(length - 1);
            let last = clip.source_elapsed(end.min(end_ms) - position).clamp(first + 1, length);
            selected.push(Clip {
                start_ms: clip.start_ms + first,
                end_ms: clip.start_ms + last,
                volume: clip.volume,
                speed_percent: clip.speed_percent,
                fades: None,
                picture: clip.picture,
                gap_before_ms: None,
                transition: clip.transition,
                denoise: clip.denoise,
                motion: clip.motion.clone(),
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
