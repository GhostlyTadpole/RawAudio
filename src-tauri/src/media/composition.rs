use super::{
    Aspect, Clip, MediaTools, Process, RenderPlan, Source, TrackKind, VideoEncoding, Visual, audio_graph, check_cancel,
    command, frames, io_error, log_error, read_sample, run_encoder, seconds, tool_error, video_filter,
};
use crate::model::{Inset, InsetCorner, Picture};
use std::collections::BTreeSet;
use std::fmt::Write;
use std::fs::File;
use std::io::{self, BufReader};
use std::path::Path;
use std::process::{ChildStdout, Command, Stdio};
use std::sync::atomic::AtomicBool;

struct AudioInput {
    decoder: Process,
    samples: BufReader<ChildStdout>,
    log: File,
}

impl AudioInput {
    fn start(tools: &MediaTools, input: &Path, source: &Source, clip: &Clip, skip: u64) -> Result<Self, String> {
        let clip = Clip { start_ms: (clip.start_ms + clip.source_elapsed(skip)).min(clip.end_ms - 1), ..clip.clone() };
        let mut cmd = tools.ffmpeg();
        let seek =
            if source.audio_lead_ms == 0 && source.audio_skip_ms == 0 { clip.start_ms.saturating_sub(250) } else { 0 };
        if seek > 0 {
            cmd.arg("-ss").arg(seconds(seek));
        }
        let log = tempfile::tempfile().map_err(io_error)?;
        let mut decoder = Process(
            cmd.arg("-i")
                .arg(input)
                .arg("-filter_complex")
                .arg(audio_graph(source, &[clip], seek))
                .args(["-map", "[audio]", "-f", "f32le", "-ac", "2", "-ar", "48000", "pipe:1"])
                .stdout(Stdio::piped())
                .stderr(Stdio::from(log.try_clone().map_err(io_error)?))
                .spawn()
                .map_err(tool_error)?,
        );
        let samples = BufReader::new(decoder.0.stdout.take().ok_or("无法读取已解码音频")?);
        Ok(Self { decoder, samples, log })
    }

    fn finish(mut self) -> Result<(), String> {
        io::copy(&mut self.samples, &mut io::sink()).map_err(io_error)?;
        if !self.decoder.0.wait().map_err(io_error)?.success() {
            return Err(log_error(&mut self.log)?);
        }
        Ok(())
    }
}

struct AudioLane<'a> {
    input: &'a Path,
    source: &'a Source,
    clips: &'a [Clip],
    offset: usize,
    index: usize,
    decoder: Option<AudioInput>,
    ended: bool,
}

impl<'a> AudioLane<'a> {
    fn new(input: &'a Path, source: &'a Source, clips: &'a [Clip], offset_ms: u64) -> Self {
        Self { input, source, clips, offset: frames(offset_ms), index: 0, decoder: None, ended: false }
    }

    fn sample(&mut self, tools: &MediaTools, time: usize) -> Result<[f32; 2], String> {
        if time < self.offset {
            return Ok([0.0; 2]);
        }
        while let Some(clip) = self.clips.get(self.index) {
            let count = frames(clip.duration());
            let elapsed = time - self.offset;
            if elapsed >= count {
                if let Some(decoder) = self.decoder.take() {
                    decoder.finish()?;
                }
                self.offset += count;
                self.index += 1;
                self.ended = false;
                continue;
            }
            if self.ended {
                return Ok([0.0; 2]);
            }
            if self.decoder.is_none() {
                self.decoder =
                    Some(AudioInput::start(tools, self.input, self.source, clip, (elapsed / frames(1)) as u64)?);
            }
            let mut bytes = [0; 8];
            let decoder = self.decoder.as_mut().unwrap();
            if !read_sample(&mut decoder.samples, &mut bytes)? {
                self.decoder.take().unwrap().finish()?;
                self.ended = true;
                return Ok([0.0; 2]);
            }
            let gain = clip.fades.map_or(1.0, |fades| {
                let fade_in = frames(fades.fade_in_ms);
                let fade_out = frames(fades.fade_out_ms);
                let attack = if fade_in > 0 { (elapsed as f32 / fade_in as f32).min(1.0) } else { 1.0 };
                let release =
                    if fade_out > 0 { ((count - elapsed - 1) as f32 / fade_out as f32).min(1.0) } else { 1.0 };
                attack * release
            });
            return Ok([
                f32::from_le_bytes(bytes[..4].try_into().unwrap()) * gain,
                f32::from_le_bytes(bytes[4..].try_into().unwrap()) * gain,
            ]);
        }
        Ok([0.0; 2])
    }
}

#[derive(Clone, Copy)]
struct TimedVideo<'a> {
    clip: &'a Clip,
    input: &'a Path,
    source: &'a Source,
    start: u64,
    end: u64,
}

fn video_cuts<'a>(plan: &'a RenderPlan<'_>) -> (Vec<TimedVideo<'a>>, BTreeSet<u64>) {
    let mut cuts = Vec::new();
    let mut changes = BTreeSet::from([0, plan.duration_ms]);
    let mut push_track = |clips: &'a [Clip], source: &'a Source, input: &'a Path, mut start: u64| {
        for clip in clips {
            let end = start + clip.duration();
            if start < plan.duration_ms {
                changes.extend([start, end.min(plan.duration_ms)]);
                cuts.push(TimedVideo { clip, input, source, start, end });
            }
            start = end;
        }
    };
    push_track(plan.primary_video, plan.source, plan.input, 0);
    for item in &plan.layers {
        if item.layer.kind == TrackKind::Video {
            push_track(&item.layer.clips, &item.source, &item.input, item.layer.offset_ms);
        }
    }
    (cuts, changes)
}

#[derive(serde::Deserialize)]
struct VideoGeometry {
    width: u32,
    height: u32,
    #[serde(default)]
    side_data_list: Vec<Rotation>,
}

#[derive(serde::Deserialize)]
struct Rotation {
    rotation: Option<i32>,
}

impl MediaTools {
    pub(super) fn mix_audio(
        &self,
        plan: &RenderPlan<'_>,
        cancel: &AtomicBool,
        consume: &mut impl FnMut([f32; 2]) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut lanes = vec![AudioLane::new(plan.input, plan.source, plan.primary_audio, 0)];
        lanes.extend(
            plan.layers
                .iter()
                .filter(|item| item.layer.kind == TrackKind::Audio)
                .map(|item| AudioLane::new(&item.input, &item.source, &item.layer.clips, item.layer.offset_ms)),
        );
        let start = frames(plan.audio_start_ms);
        for frame in start..start + frames(plan.skip_ms + plan.duration_ms) {
            if frame % 4096 == 0 {
                check_cancel(cancel)?;
            }
            let mut mixed = [0.0; 2];
            for lane in &mut lanes {
                let [left, right] = lane.sample(self, frame)?;
                mixed[0] += left;
                mixed[1] += right;
            }
            consume(mixed)?;
        }
        for lane in &mut lanes {
            if let Some(mut decoder) = lane.decoder.take()
                && !read_sample(&mut decoder.samples, &mut [0; 8])?
            {
                decoder.finish()?;
            }
        }
        Ok(())
    }

    fn video_geometry(&self, input: &Path) -> Result<(u32, u32), String> {
        let output = command(&self.ffprobe)
            .args([
                "-v",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height:stream_side_data=rotation",
                "-of",
                "json",
            ])
            .arg(input)
            .output()
            .map_err(tool_error)?;
        #[derive(serde::Deserialize)]
        struct Streams {
            streams: Vec<VideoGeometry>,
        }
        let stream = serde_json::from_slice::<Streams>(&output.stdout)
            .ok()
            .and_then(|values| values.streams.into_iter().next())
            .ok_or("无法读取画面尺寸")?;
        let vertical = stream.side_data_list.iter().any(|data| data.rotation.is_some_and(|value| value % 180 != 0));
        Ok(if vertical { (stream.height, stream.width) } else { (stream.width, stream.height) })
    }

    pub(super) fn encode_composition(
        &self,
        plan: &RenderPlan<'_>,
        encoding: &VideoEncoding,
        caption: Option<&tempfile::NamedTempFile>,
        workspace: &Path,
        cancel: &AtomicBool,
        progress: &impl Fn(u8),
    ) -> Result<tempfile::TempDir, String> {
        let (cuts, changes) = video_cuts(plan);
        let reference = cuts.first().ok_or("画面轨没有可导出的片段")?;
        let mut size = match plan.visual.aspect {
            Aspect::Portrait => (720, 1280),
            Aspect::Landscape => (1280, 720),
            Aspect::Source => {
                picture_size(self.video_geometry(reference.input)?, reference.clip.picture.unwrap_or_default())
            }
        };
        if let Some((long, short)) = encoding.maximum_size {
            let (max_width, max_height) = if size.0 >= size.1 { (long, short) } else { (short, long) };
            let scale =
                (f64::from(max_width) / f64::from(size.0)).min(f64::from(max_height) / f64::from(size.1)).min(1.0);
            size = ((f64::from(size.0) * scale) as u32, (f64::from(size.1) * scale) as u32);
        }
        let (width, height) = (size.0.max(2) / 2 * 2, size.1.max(2) / 2 * 2);
        let rate = reference.source.frame_rate.unwrap_or(30.0).round().clamp(1.0, 60.0) as u64;
        let frames_at = |time: u64| (time * rate).div_ceil(1000);
        let frame_end = frames_at(plan.duration_ms);
        let changes: Vec<_> = changes.into_iter().collect();
        let directory = tempfile::tempdir_in(workspace).map_err(io_error)?;
        let mut list = String::from("ffconcat version 1.0\n");
        for (index, pair) in changes.windows(2).enumerate() {
            check_cancel(cancel)?;
            let [start, end] = [pair[0], pair[1]];
            let frame_count = frames_at(end) - frames_at(start);
            if frame_count == 0 {
                continue;
            }
            let name = format!("part-{index}.mp4");
            let mut cmd = self.ffmpeg();
            cmd.args(["-progress", "pipe:1", "-nostats", "-filter_complex_threads", "1"]);
            let background = plan.visual.background.color();
            let mut visible = Vec::new();
            for cut in cuts.iter().rev().filter(|cut| (cut.start..cut.end).contains(&start)) {
                visible.push(cut);
                if cut.clip.picture.and_then(|picture| picture.inset).is_none() {
                    break;
                }
            }
            visible.reverse();
            let mut inputs = 0;
            let mut depth = 0;
            let mut graph = String::new();
            if visible.first().is_none_or(|cut| cut.clip.picture.and_then(|picture| picture.inset).is_some()) {
                cmd.args(["-f", "lavfi", "-i"]).arg(format!("color=c={background}:s={width}x{height}:r={rate}"));
                graph.push_str("[0:v:0]setsar=1[canvas0];");
                inputs += 1;
            }
            for cut in visible {
                let inset = cut.clip.picture.and_then(|picture| picture.inset);
                let bounds = inset.map_or((width, height), |inset| inset_bounds(width, height, inset));
                let feed = video_input(&mut cmd, cut, start..end, inputs, (bounds.0, bounds.1, rate), plan.visual);
                if let Some(inset) = inset {
                    let (x, y) = inset_position(inset);
                    let next = depth + 1;
                    write!(graph, "{feed}[part{inputs}];[canvas{depth}][part{inputs}]overlay=x={x}:y={y}:eof_action=pass[canvas{next}];")
                        .map_err(|_| "无法创建画中画参数")?;
                    depth = next;
                } else {
                    write!(graph, "{feed}[canvas0];").map_err(|_| "无法创建画面参数")?;
                }
                inputs += 1;
            }
            if let Some((caption_start, caption_end)) = plan.caption_times.filter(|(a, b)| *a < end && *b > start) {
                cmd.arg("-i").arg(caption.ok_or("字幕图层未生成")?.path());
                write!(graph, "[{inputs}:v]scale=w={}:h=-2[sub];[canvas{depth}][sub]overlay=x=(W-w)/2:y=H-h-H*0.05:enable='between(t,{},{})'[video]",
                    (width * 88 / 100 / 2 * 2).max(2), seconds(caption_start.saturating_sub(start)), seconds(caption_end.min(end) - start))
                    .map_err(|_| "无法创建字幕参数")?;
            } else {
                write!(graph, "[canvas{depth}]null[video]").map_err(|_| "无法创建画面参数")?;
            }
            cmd.arg("-filter_complex").arg(graph);
            encoding.apply(&mut cmd);
            cmd.args(["-an", "-frames:v"]).arg(frame_count.to_string()).arg(directory.path().join(&name));
            run_encoder(cmd, cancel, |time| {
                let completed = (frames_at(start) + time.saturating_mul(rate) / 1_000_000).min(frame_end);
                progress(65 + (31 * completed / frame_end.max(1)) as u8);
            })?;
            writeln!(list, "file '{name}'").map_err(|_| "无法创建片段列表")?;
        }
        std::fs::write(directory.path().join("clips.ffconcat"), list).map_err(io_error)?;
        Ok(directory)
    }
}

fn picture_size(mut size: (u32, u32), picture: Picture) -> (u32, u32) {
    if matches!(picture.rotation, 90 | 270) {
        size = (size.1, size.0);
    }
    if let Some((width, height)) = picture.crop.ratio() {
        size = (
            size.0.min((u64::from(size.1) * u64::from(width) / u64::from(height)) as u32),
            size.1.min((u64::from(size.0) * u64::from(height) / u64::from(width)) as u32),
        );
    }
    size
}

fn inset_bounds(width: u32, height: u32, inset: Inset) -> (u32, u32) {
    let percent = u32::from(inset.size_percent);
    ((width * percent / 200 * 2).max(2), (height * percent / 200 * 2).max(2))
}

fn inset_position(inset: Inset) -> (&'static str, &'static str) {
    match inset.corner {
        InsetCorner::TopLeft => ("W*0.04", "H*0.04"),
        InsetCorner::TopRight => ("W-w-W*0.04", "H*0.04"),
        InsetCorner::BottomLeft => ("W*0.04", "H-h-H*0.04"),
        InsetCorner::BottomRight => ("W-w-W*0.04", "H-h-H*0.04"),
    }
}

fn video_input(
    cmd: &mut Command,
    cut: &TimedVideo<'_>,
    interval: std::ops::Range<u64>,
    input: usize,
    (width, height, rate): (u32, u32, u64),
    visual: &Visual,
) -> String {
    let transform = cut.clip.picture.unwrap_or_default();
    let frame = (1000.0 / cut.source.frame_rate.unwrap_or(30.0)).ceil() as u64;
    let relative = cut.clip.source_elapsed(interval.start - cut.start);
    let seek = (cut.clip.start_ms + relative).min(cut.clip.end_ms.saturating_sub(frame).max(cut.clip.start_ms));
    let length = cut
        .clip
        .source_elapsed(interval.end - interval.start)
        .saturating_add(frame)
        .max(frame + 1)
        .min(cut.clip.end_ms - seek)
        .max(1);
    cmd.args(["-threads", "1", "-ss"]).arg(seconds(seek)).arg("-i").arg(cut.input);
    let mut graph =
        format!("[{input}:v:0]trim=duration={},setpts=(PTS-STARTPTS)*100/{}", seconds(length), cut.clip.speed_percent);
    graph.push_str(match transform.rotation {
        90 => ",transpose=clock",
        180 => ",hflip,vflip",
        270 => ",transpose=cclock",
        _ => "",
    });
    if transform.mirror {
        graph.push_str(",hflip");
    }
    if let Some((w, h)) = transform.crop.ratio() {
        write!(graph, ",crop=w='max(2,trunc(min(iw,ih*{w}/{h})/2)*2)':h='max(2,trunc(min(ih,iw*{h}/{w})/2)*2)'")
            .unwrap();
    }
    graph.push_str(video_filter(visual.filter));
    graph.push_str(video_filter(transform.filter));
    write!(graph, ",scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2").unwrap();
    if transform.inset.is_none() {
        write!(graph, ",pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color={}", visual.background.color()).unwrap();
    }
    write!(graph, ",setsar=1,tpad=stop_mode=clone:stop_duration=1,fps={rate}").unwrap();
    graph
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::ResolvedLayer;
    use crate::media::process_error;
    use crate::model::{
        Crop, Draft, Fades, Layer, MediaExtension, OutputFormat, Preset, Reverb, VideoFilter, VideoQuality,
    };
    use uuid::Uuid;

    #[test]
    #[ignore = "requires FFmpeg and FFprobe"]
    fn renders_video_layers_and_mixes_fades() {
        let tools = MediaTools::desktop(std::env::var_os("RAWAUDIO_FFMPEG_DIR").map(Into::into));
        let folder = tempfile::tempdir().unwrap();
        let (encoder, pixels) = tools.video_encoder().unwrap();
        let make = |name: &str, color: &str, tone, time| {
            let path = folder.path().join(name);
            let mut cmd = tools.ffmpeg();
            cmd.args(["-f", "lavfi", "-i"]).arg(format!("color={color}:s=160x96:r=20:d={time}"));
            cmd.args(["-f", "lavfi", "-i"]).arg(format!("sine=frequency={tone}:duration={time}:sample_rate=48000"));
            let generated = cmd.args(["-c:v", encoder, "-pix_fmt", pixels, "-c:a", "aac"]).arg(&path).output().unwrap();
            assert!(generated.status.success(), "{}", process_error(&generated.stderr));
            let source = tools.probe(&path, Uuid::new_v4(), name.into(), MediaExtension::Mp4).unwrap();
            (path, source)
        };
        let (base, source) = make("base.mp4", "red", 440, 2);
        let (overlay, extra) = make("another.mp4", "blue", 880, 1);
        for filter in
            [VideoFilter::Mono, VideoFilter::Warm, VideoFilter::Cool, VideoFilter::Contrast, VideoFilter::Sepia]
        {
            let result = tools
                .ffmpeg()
                .arg("-i")
                .arg(&base)
                .arg("-vf")
                .arg(video_filter(filter).trim_start_matches(','))
                .args(["-frames:v", "1", "-an", "-f", "null", "-"])
                .output()
                .unwrap();
            assert!(result.status.success(), "{filter:?}: {}", process_error(&result.stderr));
        }
        let mut draft = Draft::for_source(&source, Reverb { preset: Preset::Room, strength: 0 });
        draft.video_clips.as_mut().unwrap()[0].picture =
            Some(Picture { rotation: 90, crop: Crop::Square, mirror: true, ..Picture::default() });
        let video = Clip {
            picture: Some(Picture { filter: VideoFilter::Mono, ..Picture::default() }),
            ..Clip::new(0, extra.duration_ms, 100)
        };
        let audio =
            Clip { fades: Some(Fades { fade_in_ms: 300, fade_out_ms: 300 }), ..Clip::new(0, extra.duration_ms, 100) };
        draft.layers = vec![
            Layer {
                id: Uuid::new_v4(),
                source_id: extra.id,
                kind: TrackKind::Audio,
                offset_ms: 500,
                clips: vec![audio],
            },
            Layer {
                id: Uuid::new_v4(),
                source_id: extra.id,
                kind: TrackKind::Video,
                offset_ms: 500,
                clips: vec![video],
            },
        ];
        let render = |draft: &Draft, format, preview, target: &str| {
            let mut plan =
                RenderPlan::new(&base, &source, draft, format, preview, false, VideoQuality::Original).unwrap();
            for layer in &draft.layers {
                layer.validate_source(&extra).unwrap();
                plan.layers.push(ResolvedLayer { layer, source: extra.clone(), input: overlay.clone() });
            }
            let path = folder.path().join(target);
            tools.render(&plan, &path, &AtomicBool::new(false), &|_| {}).unwrap();
            path
        };
        let mp4 = render(&draft, OutputFormat::Mp4, None, "result.mp4");
        assert_eq!(tools.video_geometry(&mp4).unwrap(), (96, 96));
        for (time, monochrome) in [("0.2", false), ("0.75", true), ("1.7", false)] {
            let decoded = tools
                .ffmpeg()
                .args(["-ss", time, "-i"])
                .arg(&mp4)
                .args(["-frames:v", "1", "-vf", "crop=2:2", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"])
                .output()
                .unwrap();
            assert!(decoded.status.success(), "{}", process_error(&decoded.stderr));
            let pixel = &decoded.stdout[..3];
            if monochrome {
                assert!(pixel[0].abs_diff(pixel[2]) < 12, "{pixel:?}");
            } else {
                assert!(pixel[0] > 150 && pixel[2] < 70, "{pixel:?}");
            }
        }
        let waves = |path| {
            hound::WavReader::open(path)
                .unwrap()
                .samples::<i16>()
                .step_by(2)
                .map(Result::unwrap)
                .map(f64::from)
                .collect::<Vec<_>>()
        };
        let samples = waves(render(&draft, OutputFormat::Wav, None, "mix.wav"));
        let amplitude = |samples: &[f64], start, hz| {
            let count = frames(30);
            let (sin, cos) = samples[frames(start)..frames(start) + count].iter().enumerate().fold(
                (0.0, 0.0),
                |(sin, cos), (i, sample)| {
                    let angle = i as f64 * f64::from(hz) * std::f64::consts::TAU / 48000.0;
                    (sin + sample * angle.sin(), cos + sample * angle.cos())
                },
            );
            sin.hypot(cos) / count as f64
        };
        let full = amplitude(&samples, 930, 880);
        assert!(full > 500.0 && amplitude(&samples, 930, 440) > 500.0);
        assert!(amplitude(&samples, 510, 880) < full * 0.25);
        assert!(amplitude(&samples, 1450, 880) < full * 0.25);
        assert!(amplitude(&samples, 1540, 880) < full * 0.04);
        draft.position_ms = 700;
        let preview = waves(render(&draft, OutputFormat::Wav, Some(700), "seek.wav"));
        assert!((amplitude(&preview, 0, 880) - amplitude(&samples, 700, 880)).abs() < full * 0.03);

        draft.position_ms = 0;
        draft.clips[0].speed_percent = 50;
        draft.layers[0].clips[0].speed_percent = 200;
        draft.layers[0].clips[0].fades = None;
        draft.layers[1].clips[0].speed_percent = 200;
        draft.layers[1].clips[0].picture = Some(Picture {
            inset: Some(Inset { corner: InsetCorner::TopLeft, size_percent: 40 }),
            ..Picture::default()
        });
        let edited_wave = waves(render(&draft, OutputFormat::Wav, None, "speed.wav"));
        assert_eq!(edited_wave.len(), frames(4_000));
        assert!(amplitude(&edited_wave, 2_200, 440) > 500.0);
        assert!(amplitude(&edited_wave, 750, 880) > 500.0);
        assert!(amplitude(&edited_wave, 1_100, 880) < full * 0.05);

        draft.video_clips.as_mut().unwrap()[0].speed_percent = 50;
        let composed = render(&draft, OutputFormat::Mp4, None, "pip.mp4");
        assert!(
            tools
                .probe(&composed, source.id, "pip.mp4".into(), MediaExtension::Mp4)
                .unwrap()
                .duration_ms
                .abs_diff(4_000)
                < 60
        );
        for (time, crop, blue) in
            [("0.75", "crop=2:2:14:12", true), ("0.75", "crop=2:2:48:48", false), ("1.15", "crop=2:2:14:12", false)]
        {
            let decoded = tools
                .ffmpeg()
                .args(["-ss", time, "-i"])
                .arg(&composed)
                .args(["-frames:v", "1", "-vf", crop, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"])
                .output()
                .unwrap();
            assert!(decoded.status.success(), "{}", process_error(&decoded.stderr));
            let pixel = &decoded.stdout[..3];
            assert!(
                if blue { pixel[2] > 150 && pixel[0] < 70 } else { pixel[0] > 150 && pixel[2] < 70 },
                "{time} {crop} {pixel:?}"
            );
        }
    }
}
