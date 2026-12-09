use crate::model::{
    Aspect, Clip, Draft, MediaExtension, OutputFormat, Source, VideoFilter, VideoQuality, Visual, track_duration,
    track_range,
};
use crate::reverb::{Processor, SAMPLE_RATE, preroll_ms, tail_ms};
use crate::storage::io_error;
use serde::Deserialize;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use uuid::Uuid;

const PEAKS: usize = 192;
const PEAK_RATE: usize = 4_000;

#[derive(Clone)]
pub struct MediaTools {
    ffmpeg: PathBuf,
    ffprobe: PathBuf,
}

#[derive(Deserialize)]
struct Probe {
    streams: Vec<Stream>,
    format: Format,
}

#[derive(Deserialize)]
struct Stream {
    codec_type: String,
    codec_name: String,
    start_time: Option<String>,
    duration: Option<String>,
}

#[derive(Deserialize)]
struct Format {
    duration: Option<String>,
}

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(Some(_))) {
            return;
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl MediaTools {
    #[cfg(not(target_os = "android"))]
    pub fn desktop(directory: Option<PathBuf>) -> Self {
        let directory = directory.unwrap_or_default();
        let suffix = std::env::consts::EXE_SUFFIX;
        Self { ffmpeg: directory.join(format!("ffmpeg{suffix}")), ffprobe: directory.join(format!("ffprobe{suffix}")) }
    }

    #[cfg(target_os = "android")]
    pub fn new(directory: PathBuf) -> Self {
        Self { ffmpeg: directory.join("librawaudio_ffmpeg.so"), ffprobe: directory.join("librawaudio_ffprobe.so") }
    }

    pub fn check(&self) -> Result<(), String> {
        for path in [&self.ffmpeg, &self.ffprobe] {
            let status = command(path)
                .args(["-version"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map_err(tool_error)?;
            if !status.success() {
                return Err(format!("媒体工具无法运行：{}", path.display()));
            }
        }
        Ok(())
    }

    pub fn remux_recording(&self, path: &Path, extension: MediaExtension) -> Result<(), String> {
        let temporary = tempfile::Builder::new()
            .suffix(&format!(".{}", extension.as_str()))
            .tempfile_in(path.parent().ok_or("录制路径无效")?)
            .map_err(io_error)?;
        let mut cmd = self.ffmpeg();
        cmd.arg("-i").arg(path).args(["-map", "0:v:0?", "-map", "0:a:0", "-c:v", "copy"]);
        if matches!(extension, MediaExtension::M4a | MediaExtension::Mp4) {
            cmd.args(["-c:a", "aac", "-b:a", "192k"]);
        } else {
            cmd.args(["-c:a", "copy"]);
        }
        let result = cmd.arg(temporary.path()).output().map_err(tool_error)?;
        if !result.status.success() {
            return Err(process_error(&result.stderr));
        }
        temporary.persist(path).map_err(|error| io_error(error.error))?;
        Ok(())
    }

    pub fn probe(&self, path: &Path, id: Uuid, name: String, extension: MediaExtension) -> Result<Source, String> {
        let result = command(&self.ffprobe)
            .args([
                "-v",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-show_entries",
                "stream=codec_type,codec_name,start_time,duration:format=duration",
                "-of",
                "json",
            ])
            .arg(path)
            .output()
            .map_err(tool_error)?;
        if !result.status.success() {
            return Err(process_error(&result.stderr));
        }
        let probe: Probe = serde_json::from_slice(&result.stdout).map_err(|error| format!("无法识别素材：{error}"))?;
        let audio = probe.streams.iter().find(|s| s.codec_type == "audio");
        let video = probe.streams.iter().find(|s| s.codec_type == "video");
        let main = video.or(audio).ok_or("素材没有可用的音频或视频")?;
        let duration_ms = millis(main.duration.as_deref())
            .or_else(|| millis(probe.format.duration.as_deref()))
            .filter(|duration| *duration > 0)
            .ok_or("无法确定素材时长")? as u64;
        if duration_ms > 4 * 60 * 60 * 1000 {
            return Err("单个素材最长支持 4 小时".into());
        }
        let offset = audio
            .and_then(|stream| millis(stream.start_time.as_deref()))
            .map_or(0, |start| start - millis(main.start_time.as_deref()).unwrap_or(0));
        let mut source = Source {
            id,
            name,
            extension,
            duration_ms,
            video: video.is_some(),
            has_audio: audio.is_some(),
            copy_video: video.is_some_and(|stream| stream.codec_name == "h264"),
            audio_lead_ms: offset.max(0) as u64,
            audio_skip_ms: (-offset).max(0) as u64,
            peaks: Vec::new(),
        };
        if source.has_audio {
            source.peaks = self.peaks(path, &source)?;
        }
        Ok(source)
    }

    pub fn poster(&self, path: &Path, output: &Path) -> bool {
        let status = self
            .ffmpeg()
            .arg("-i")
            .arg(path)
            .args([
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-an",
                "-vf",
                "scale=160:100:force_original_aspect_ratio=decrease,pad=160:100:(ow-iw)/2:(oh-ih)/2",
                "-q:v",
                "4",
                "-update",
                "1",
            ])
            .arg(output)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        status.is_ok_and(|status| status.success()) && output.is_file()
    }

    fn peaks(&self, path: &Path, source: &Source) -> Result<Vec<f32>, String> {
        let mut cmd = self.ffmpeg();
        cmd.arg("-i").arg(path).args(["-map", "0:a:0", "-vn", "-ac", "1", "-ar", "4000", "-f", "f32le", "pipe:1"]);
        let mut log = tempfile::tempfile().map_err(io_error)?;
        let mut child = Process(
            cmd.stdout(Stdio::piped())
                .stderr(Stdio::from(log.try_clone().map_err(io_error)?))
                .spawn()
                .map_err(tool_error)?,
        );
        let mut input = BufReader::new(child.0.stdout.take().ok_or("无法读取音频波形")?);
        let mut peaks = vec![0_f32; PEAKS];
        let total = (source.duration_ms as usize * PEAK_RATE / 1000).max(1);
        let offset = source.audio_lead_ms as usize * PEAK_RATE / 1000;
        let skip = source.audio_skip_ms as usize * PEAK_RATE / 1000;
        let mut count = 0;
        let mut sample = [0; 4];
        while read_sample(&mut input, &mut sample)? {
            if count >= skip {
                let index = (count - skip + offset) * PEAKS / total;
                if let Some(peak) = peaks.get_mut(index) {
                    *peak = peak.max(f32::from_le_bytes(sample).abs().min(1.0));
                }
            }
            count += 1;
        }
        if !child.0.wait().map_err(io_error)?.success() {
            return Err(log_error(&mut log)?);
        }
        if count == 0 {
            return Err("素材音轨没有可解码的数据".into());
        }
        Ok(peaks)
    }

    fn ffmpeg(&self) -> Command {
        let mut cmd = command(&self.ffmpeg);
        cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-protocol_whitelist", "file,pipe"]);
        cmd
    }

    pub fn render(
        &self,
        plan: &RenderPlan<'_>,
        output: &Path,
        cancel: &AtomicBool,
        progress: &impl Fn(u8),
    ) -> Result<(), String> {
        if plan.duration_ms == 0 {
            return Err("时间线没有可导出的片段".into());
        }
        check_cancel(cancel)?;
        let workspace = output.parent().ok_or("输出路径无效")?;
        let wave = tempfile::Builder::new().suffix(".wav").tempfile_in(workspace).map_err(io_error)?;
        self.write_wave(plan, wave.as_file(), cancel, progress)?;
        check_cancel(cancel)?;
        match plan.format {
            OutputFormat::Wav => {
                std::fs::copy(wave.path(), output).map_err(io_error)?;
            }
            OutputFormat::M4a | OutputFormat::Mp4 => {
                self.encode(plan, wave.path(), output, cancel, progress)?;
            }
        }
        check_cancel(cancel)?;
        progress(100);
        Ok(())
    }

    fn write_wave(
        &self,
        plan: &RenderPlan<'_>,
        file: &File,
        cancel: &AtomicBool,
        progress: &impl Fn(u8),
    ) -> Result<(), String> {
        let mut writer = hound::WavWriter::new(
            BufWriter::new(file),
            hound::WavSpec {
                channels: 2,
                sample_rate: SAMPLE_RATE as u32,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .map_err(wave_error)?;
        if plan.audio_clips.is_empty() {
            for index in 0..frames(plan.duration_ms) {
                if index % 4096 == 0 {
                    check_cancel(cancel)?;
                }
                write_frame(&mut writer, [0.0; 2], 1.0)?;
            }
            writer.finalize().map_err(wave_error)?;
            progress(65);
            return Ok(());
        }
        let mut cmd = self.ffmpeg();
        cmd.arg("-i")
            .arg(plan.input)
            .arg("-filter_complex")
            .arg(audio_graph(plan.source, &plan.audio_clips))
            .args(["-map", "[audio]", "-f", "f32le", "-ac", "2", "-ar", "48000", "pipe:1"]);
        let mut log = tempfile::tempfile().map_err(io_error)?;
        let mut child = Process(
            cmd.stdout(Stdio::piped())
                .stderr(Stdio::from(log.try_clone().map_err(io_error)?))
                .spawn()
                .map_err(tool_error)?,
        );
        let mut reader = BufReader::new(child.0.stdout.take().ok_or("无法读取已解码音频")?);
        let mut processor = Processor::new(plan.reverb, plan.audio_start_ms);
        let skip = frames(plan.skip_ms);
        let samples = frames(plan.duration_ms);
        let tail = frames(plan.tail_ms);
        let mut frame = [0; 8];
        let mut index = 0;
        let mut last = 0;
        while read_sample(&mut reader, &mut frame)? {
            if index % 4096 == 0 {
                check_cancel(cancel)?;
                let percent = (index * 64 / (samples + skip).max(1)).min(64) as u8;
                if percent != last {
                    progress(percent);
                    last = percent;
                }
            }
            let stereo = [
                f32::from_le_bytes(frame[..4].try_into().unwrap()),
                f32::from_le_bytes(frame[4..].try_into().unwrap()),
            ];
            let mixed = processor.process(stereo);
            if (skip..skip + samples).contains(&index) {
                let fade = if matches!(plan.format, OutputFormat::Mp4) && plan.reverb.strength != 0 {
                    ((skip + samples - index) as f32 / frames(16) as f32).min(1.0)
                } else {
                    1.0
                };
                write_frame(&mut writer, mixed, fade)?;
            }
            index += 1;
        }
        if !child.0.wait().map_err(io_error)?.success() {
            return Err(log_error(&mut log)?);
        }
        if index == 0 {
            return Err("剪辑范围内没有可用的音频".into());
        }
        for index in index.max(skip)..skip + samples {
            if index % 4096 == 0 {
                check_cancel(cancel)?;
            }
            write_frame(&mut writer, processor.process([0.0; 2]), 1.0)?;
        }
        for index in 0..tail {
            let fade = ((tail - index) as f32 / frames(40) as f32).min(1.0);
            write_frame(&mut writer, processor.process([0.0; 2]), fade)?;
        }
        writer.finalize().map_err(wave_error)?;
        progress(65);
        Ok(())
    }

    fn encode(
        &self,
        plan: &RenderPlan<'_>,
        wave: &Path,
        output: &Path,
        cancel: &AtomicBool,
        progress: &impl Fn(u8),
    ) -> Result<(), String> {
        let mut cmd = self.ffmpeg();
        cmd.args(["-progress", "pipe:1", "-nostats"]);
        let video = matches!(plan.format, OutputFormat::Mp4);
        let compression = plan.video_quality.compression();
        if video {
            cmd.arg("-i").arg(plan.input);
        }
        cmd.arg("-i").arg(wave);
        let caption = if video && plan.caption_times.is_some() {
            use std::io::Write;
            let bytes = plan.caption_pixels.as_ref().ok_or("字幕图层未生成")?;
            let mut image = tempfile::Builder::new().suffix(".pam").tempfile().map_err(io_error)?;
            image
                .write_all(b"P7\nWIDTH 480\nHEIGHT 104\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n")
                .map_err(io_error)?;
            image.write_all(bytes).map_err(io_error)?;
            image.flush().map_err(io_error)?;
            cmd.arg("-i").arg(image.path());
            Some(image)
        } else {
            None
        };
        if video {
            if plan.copy_video {
                cmd.args(["-map", "0:v:0", "-c:v", "copy"]);
            } else {
                let (encoder, pixel_format) = self.video_encoder()?;
                let source_rate = self.video_bitrate(plan.input);
                let bitrate = if let Some(settings) = &compression {
                    source_rate.map_or(settings.maximum_bitrate, |rate| {
                        (rate.saturating_mul(settings.source_percent) / 100).clamp(32_000, settings.maximum_bitrate)
                    })
                } else {
                    source_rate.unwrap_or(8_000_000).clamp(4_000_000, 40_000_000)
                };
                let maximum_size = compression.as_ref().map(|settings| settings.maximum_size);
                cmd.arg("-filter_complex")
                    .arg(video_graph(&plan.clips, plan.visual, plan.caption_times, maximum_size))
                    .args(["-map", "[video]", "-c:v", encoder, "-pix_fmt", pixel_format, "-b:v"])
                    .arg(bitrate.to_string());
                if encoder == "h264_mediacodec" {
                    cmd.args(["-ndk_codec", "1"]);
                }
            }
            cmd.args(["-map", "1:a:0", "-t"]).arg(seconds(plan.duration_ms));
        } else {
            cmd.args(["-map", "0:a:0"]);
        }
        let muxer = if video { "mp4" } else { "ipod" };
        let audio_bitrate = compression.filter(|_| video).map_or("192k", |settings| settings.audio_bitrate);
        cmd.args(["-map_metadata", "-1", "-c:a", "aac", "-b:a", audio_bitrate, "-movflags", "+faststart", "-f", muxer])
            .arg(output);
        let mut log = tempfile::tempfile().map_err(io_error)?;
        let mut child = Process(
            cmd.stdout(Stdio::piped())
                .stderr(Stdio::from(log.try_clone().map_err(io_error)?))
                .spawn()
                .map_err(tool_error)?,
        );
        let pipe = child.0.stdout.take().ok_or("无法读取编码进度")?;
        let (send, receive) = std::sync::mpsc::channel();
        let reporter = std::thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                if let Some(value) = line.strip_prefix("out_time_us=") {
                    if let Ok(value) = value.parse::<u64>() {
                        if send.send(value).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        let total = (plan.duration_ms + plan.tail_ms).max(1) * 1000;
        let result = loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = child.0.kill();
                let _ = child.0.wait();
                break Err("操作已取消".into());
            }
            for value in receive.try_iter() {
                progress(65 + (34 * value.min(total) / total) as u8);
            }
            if let Some(status) = child.0.try_wait().map_err(io_error)? {
                break if status.success() { Ok(()) } else { Err(log_error(&mut log)?) };
            }
            std::thread::sleep(Duration::from_millis(45));
        };
        let _ = reporter.join();
        drop(caption);
        result
    }

    fn video_bitrate(&self, input: &Path) -> Option<u64> {
        let probe = command(&self.ffprobe)
            .args([
                "-v",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=bit_rate",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(input)
            .output()
            .ok()?;
        if !probe.status.success() {
            return None;
        }
        String::from_utf8_lossy(&probe.stdout).trim().parse::<u64>().ok().filter(|rate| *rate > 0)
    }

    fn video_encoder(&self) -> Result<(&'static str, &'static str), String> {
        let result = self.ffmpeg().arg("-encoders").output().map_err(tool_error)?;
        let encoders = String::from_utf8_lossy(&result.stdout);
        for (encoder, format) in
            [("libopenh264", "yuv420p"), ("h264_mf", "nv12"), ("h264_mediacodec", "yuv420p"), ("libx264", "yuv420p")]
        {
            if encoders.lines().any(|line| line.split_whitespace().nth(1) == Some(encoder)) {
                return Ok((encoder, format));
            }
        }
        Err("当前 FFmpeg 没有可用的 H.264 编码器，可选择 WAV 或 M4A 导出".into())
    }
}

struct VideoCompression {
    maximum_size: (u32, u32),
    maximum_bitrate: u64,
    source_percent: u64,
    audio_bitrate: &'static str,
}

impl VideoQuality {
    fn compression(self) -> Option<VideoCompression> {
        let (maximum_size, maximum_bitrate, source_percent, audio_bitrate) = match self {
            Self::Original => return None,
            Self::High => ((1920, 1080), 5_000_000, 80, "160k"),
            Self::Balanced => ((1280, 720), 2_200_000, 55, "128k"),
            Self::Compact => ((854, 480), 900_000, 35, "96k"),
        };
        Some(VideoCompression { maximum_size, maximum_bitrate, source_percent, audio_bitrate })
    }
}

pub struct RenderPlan<'a> {
    pub input: &'a Path,
    pub source: &'a Source,
    pub clips: Vec<Clip>,
    pub audio_clips: Vec<Clip>,
    pub format: OutputFormat,
    video_quality: VideoQuality,
    pub duration_ms: u64,
    audio_start_ms: u64,
    pub skip_ms: u64,
    pub tail_ms: u64,
    pub reverb: crate::model::Reverb,
    pub copy_video: bool,
    pub visual: &'a Visual,
    pub caption_times: Option<(u64, u64)>,
    pub caption_pixels: Option<Vec<u8>>,
}

impl<'a> RenderPlan<'a> {
    pub fn new(
        input: &'a Path,
        source: &'a Source,
        draft: &'a Draft,
        format: OutputFormat,
        preview_ms: Option<u64>,
        original: bool,
        video_quality: VideoQuality,
    ) -> Result<Self, String> {
        draft.validate(source)?;
        let preview = preview_ms.is_some();
        let video = matches!(format, OutputFormat::Mp4);
        let video_track = draft.video_clips(source);
        let duration = if video {
            track_duration(video_track)
        } else if preview {
            draft.duration()
        } else {
            track_duration(&draft.clips)
        };
        if duration == 0 {
            return Err(if video { "画面轨没有可导出的片段" } else { "音轨没有可导出的片段" }.into());
        }
        let start = if preview && draft.position_ms < duration { draft.position_ms } else { 0 };
        let end = preview_ms.map_or(duration, |window| duration.min(start + window));
        let mut reverb = draft.reverb;
        if original {
            reverb.strength = 0;
        }
        let audio_start = if preview { start.saturating_sub(preroll_ms(reverb)) } else { start };
        let tail_ms = if preview || matches!(format, OutputFormat::Mp4) { 0 } else { tail_ms(reverb) };
        let caption_times = draft.visual.caption.as_ref().and_then(|caption| {
            (video && caption.start_ms < end && caption.end_ms > start)
                .then(|| (caption.start_ms.saturating_sub(start), caption.end_ms.min(end) - start))
        });
        Ok(Self {
            input,
            source,
            clips: track_range(video_track, start, end),
            audio_clips: track_range(&draft.clips, audio_start, end),
            format,
            video_quality,
            duration_ms: end - start,
            audio_start_ms: audio_start,
            skip_ms: start - audio_start,
            tail_ms,
            reverb,
            copy_video: video
                && matches!(video_quality, VideoQuality::Original)
                && start == 0
                && end == duration
                && draft.keeps_entire_video(source)
                && caption_times.is_none()
                && draft.visual.aspect == Aspect::Source
                && draft.visual.filter == VideoFilter::None,
            visual: &draft.visual,
            caption_times,
            caption_pixels: None,
        })
    }
}

fn audio_graph(source: &Source, clips: &[Clip]) -> String {
    let mut graph = String::from(
        "[0:a:0]asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=flt:channel_layouts=stereo",
    );
    if source.audio_skip_ms > 0 {
        graph.push_str(&format!(",atrim=start={},asetpts=PTS-STARTPTS", seconds(source.audio_skip_ms)));
    }
    if source.audio_lead_ms > 0 {
        graph.push_str(&format!(",adelay={}:all=1", source.audio_lead_ms));
    }
    graph.push_str(&format!(",apad=whole_dur={}", seconds(source.duration_ms)));
    let count = clips.len();
    if count == 1 {
        let clip = &clips[0];
        graph.push_str(&format!(
            ",atrim=start={}:end={},asetpts=PTS-STARTPTS,volume={:.2}[audio]",
            seconds(clip.start_ms),
            seconds(clip.end_ms),
            f32::from(clip.volume) / 100.0
        ));
        return graph;
    }
    graph.push_str(&format!(",asplit={count}"));
    for i in 0..count {
        graph.push_str(&format!("[a{i}]"));
    }
    graph.push(';');
    for (i, clip) in clips.iter().enumerate() {
        graph.push_str(&format!(
            "[a{i}]atrim=start={}:end={},asetpts=PTS-STARTPTS,volume={:.2}[x{i}];",
            seconds(clip.start_ms),
            seconds(clip.end_ms),
            f32::from(clip.volume) / 100.0
        ));
    }
    for i in 0..count {
        graph.push_str(&format!("[x{i}]"));
    }
    graph.push_str(&format!("concat=n={count}:v=0:a=1[audio]"));
    graph
}

fn video_graph(
    clips: &[Clip],
    visual: &Visual,
    caption: Option<(u64, u64)>,
    maximum_size: Option<(u32, u32)>,
) -> String {
    let count = clips.len();
    let processing = |clip: &Clip| {
        format!(
            "trim=start={}:end={},setpts=PTS-STARTPTS,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1",
            seconds(clip.start_ms),
            seconds(clip.end_ms)
        )
    };
    let mut graph = if count == 1 {
        format!("[0:v:0]setpts=PTS-STARTPTS,{}", processing(&clips[0]))
    } else {
        let inputs = (0..count).map(|i| format!("[v{i}]")).collect::<String>();
        let cuts =
            clips.iter().enumerate().map(|(i, clip)| format!("[v{i}]{}[z{i}];", processing(clip))).collect::<String>();
        let outputs = (0..count).map(|i| format!("[z{i}]")).collect::<String>();
        format!("[0:v:0]setpts=PTS-STARTPTS,split={count}{inputs};{cuts}{outputs}concat=n={count}:v=1:a=0")
    };
    match visual.filter {
        VideoFilter::None => {}
        VideoFilter::Mono => graph.push_str(",hue=s=0"),
        VideoFilter::Warm => graph.push_str(",colorbalance=rs=.07:bs=-.08:rm=.08:bm=-.08"),
    }
    let canvas = match visual.aspect {
        Aspect::Source => None,
        Aspect::Portrait => Some((720, 1280)),
        Aspect::Landscape => Some((1280, 720)),
    };
    if let Some((width, height)) = canvas {
        graph.push_str(&format!(",scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color={},setsar=1", visual.background.color()));
    }
    if let Some((long, short)) = maximum_size {
        graph.push_str(&format!(",scale=w='min(iw,if(gte(iw,ih),{long},{short}))':h='min(ih,if(gte(iw,ih),{short},{long}))':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"));
    }
    if let Some((start, end)) = caption {
        graph.push_str(&format!(",split[base][reference];[2:v][reference]scale=w=trunc(rw*0.88/2)*2:h=-2[sub];[base][sub]overlay=x=(W-w)/2:y=H-h-H*0.05:enable='between(t,{},{})'", seconds(start), seconds(end)));
    }
    graph.push_str("[video]");
    graph
}

fn millis(value: Option<&str>) -> Option<i64> {
    let seconds = value?.parse::<f64>().ok()?;
    seconds.is_finite().then(|| (seconds * 1000.0).round() as i64)
}

fn seconds(milliseconds: u64) -> String {
    format!("{}.{:03}", milliseconds / 1000, milliseconds % 1000)
}

fn frames(milliseconds: u64) -> usize {
    milliseconds as usize * (SAMPLE_RATE / 1000)
}

fn command(program: &Path) -> Command {
    let cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    let cmd = {
        use std::os::windows::process::CommandExt;
        let mut cmd = cmd;
        cmd.creation_flags(0x08000000);
        cmd
    };
    cmd
}

fn read_sample(reader: &mut impl Read, sample: &mut [u8]) -> Result<bool, String> {
    match reader.read_exact(sample) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
        Err(error) => Err(io_error(error)),
    }
}

fn write_frame(
    writer: &mut hound::WavWriter<impl std::io::Write + Seek>,
    sample: [f32; 2],
    gain: f32,
) -> Result<(), String> {
    for channel in sample {
        writer.write_sample((channel * gain * f32::from(i16::MAX)).round() as i16).map_err(wave_error)?;
    }
    Ok(())
}

fn check_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) { Err("操作已取消".into()) } else { Ok(()) }
}

fn log_error(log: &mut File) -> Result<String, String> {
    let offset = log.metadata().map_err(io_error)?.len().saturating_sub(4096);
    log.seek(SeekFrom::Start(offset)).map_err(io_error)?;
    let mut bytes = Vec::new();
    log.read_to_end(&mut bytes).map_err(io_error)?;
    Ok(process_error(&bytes))
}

fn process_error(bytes: &[u8]) -> String {
    let message = String::from_utf8_lossy(bytes);
    let detail: String = message.trim().chars().take(480).collect();
    if detail.is_empty() { "媒体处理失败".into() } else { format!("媒体处理失败：{detail}") }
}

fn tool_error(error: std::io::Error) -> String {
    format!("无法启动 FFmpeg 或 FFprobe。请检查媒体组件安装：{error}")
}

fn wave_error(error: hound::Error) -> String {
    format!("无法写入 WAV：{error}")
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;
    use crate::model::{Preset, Reverb};
    use crate::storage::Storage;

    #[test]
    #[ignore = "requires an FFmpeg build with an H.264 encoder and FFprobe"]
    fn renders_and_restores_an_edited_video() {
        let tools = MediaTools::desktop(std::env::var_os("RAWAUDIO_FFMPEG_DIR").map(PathBuf::from));
        tools.check().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("data"), dir.path().join("cache")).unwrap();
        let project_id = storage.create_project("Test project".into()).unwrap();
        let id = Uuid::new_v4();
        let input = storage.media_dir().join(format!("{id}.mp4"));
        let (encoder, pixel_format) = tools.video_encoder().unwrap();
        let generated = tools
            .ffmpeg()
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=160x96:rate=20:duration=3",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3:sample_rate=48000",
                "-c:v",
                encoder,
                "-pix_fmt",
                pixel_format,
                "-c:a",
                "aac",
            ])
            .arg(&input)
            .output()
            .unwrap();
        assert!(generated.status.success(), "{}", process_error(&generated.stderr));
        let source = tools.probe(&input, id, "测试.mp4".into(), MediaExtension::Mp4).unwrap();
        assert!(source.video && source.copy_video);
        assert!(source.peaks.iter().any(|peak| *peak > 0.05));
        storage.add_source(project_id, &source).unwrap();
        let mut draft = Draft {
            source_id: id,
            clips: vec![Clip { start_ms: 0, end_ms: source.duration_ms, volume: 100 }],
            video_clips: None,
            visual: Visual::default(),
            reverb: Reverb { preset: Preset::Hall, strength: 37 },
            position_ms: 180,
        };
        let cancel = AtomicBool::new(false);
        let full_plan =
            RenderPlan::new(&input, &source, &draft, OutputFormat::Mp4, None, false, VideoQuality::Original).unwrap();
        assert!(full_plan.copy_video);
        let full = dir.path().join("full.mp4");
        tools.render(&full_plan, &full, &cancel, &|_| {}).unwrap();
        assert_eq!(
            tools.probe(&full, id, "full.mp4".into(), MediaExtension::Mp4).unwrap().duration_ms,
            source.duration_ms
        );

        draft.clips = vec![
            Clip { start_ms: 230, end_ms: 1_050, volume: 75 },
            Clip { start_ms: 1_800, end_ms: 2_700, volume: 120 },
        ];
        storage.save_draft(project_id, &draft).unwrap();
        let reopened = Storage::new(dir.path().join("data"), dir.path().join("cache")).unwrap();
        let (established, restored) = reopened.draft(project_id).unwrap().unwrap();
        assert_eq!(established.id, source.id);
        assert_eq!(restored.clips[0].volume, 75);
        assert_eq!(restored.clips[1].start_ms, 1_800);
        assert_eq!(restored.duration(), 1_720);

        let edited = dir.path().join("edited.mp4");
        let edit_plan =
            RenderPlan::new(&input, &source, &restored, OutputFormat::Mp4, None, false, VideoQuality::Original)
                .unwrap();
        assert!(!edit_plan.copy_video);
        tools.render(&edit_plan, &edited, &cancel, &|_| {}).unwrap();
        let found = tools.probe(&edited, id, "edited.mp4".into(), MediaExtension::Mp4).unwrap();
        assert!(found.video && found.copy_video);
        assert!(found.duration_ms.abs_diff(restored.duration()) <= 80);

        let preview = dir.path().join("preview.wav");
        let preview_plan =
            RenderPlan::new(&input, &source, &restored, OutputFormat::Wav, Some(10_000), true, VideoQuality::Original)
                .unwrap();
        tools.render(&preview_plan, &preview, &cancel, &|_| {}).unwrap();
        let reader = hound::WavReader::open(&preview).unwrap();
        assert_eq!(u64::from(reader.duration()), frames(restored.duration() - restored.position_ms) as u64);

        let audio = dir.path().join("edited.m4a");
        let audio_plan =
            RenderPlan::new(&input, &source, &restored, OutputFormat::M4a, None, false, VideoQuality::Original)
                .unwrap();
        tools.render(&audio_plan, &audio, &cancel, &|_| {}).unwrap();
        let found = tools.probe(&audio, id, "edited.m4a".into(), MediaExtension::M4a).unwrap();
        assert!(!found.video);
        assert!(found.duration_ms >= restored.duration() + 1_550);

        let mut independent = restored.clone();
        independent.video_clips = Some(vec![Clip { start_ms: 0, end_ms: source.duration_ms, volume: 100 }]);
        independent.position_ms = 2_000;
        for clips in [restored.clips.clone(), Vec::new()] {
            independent.clips = clips;
            let preview_path = dir.path().join("silent-preview.wav");
            let plan = RenderPlan::new(
                &input,
                &source,
                &independent,
                OutputFormat::Wav,
                Some(10_000),
                false,
                VideoQuality::Original,
            )
            .unwrap();
            tools.render(&plan, &preview_path, &cancel, &|_| {}).unwrap();
            let wav = hound::WavReader::open(&preview_path).unwrap();
            assert_eq!(u64::from(wav.duration()), frames(source.duration_ms - independent.position_ms) as u64);
        }

        let mut independent = restored.clone();
        independent.video_clips = Some(vec![Clip { start_ms: 0, end_ms: 1200, volume: 100 }]);
        independent.visual = Visual {
            aspect: Aspect::Portrait,
            background: crate::model::Backdrop::Indigo,
            filter: VideoFilter::Mono,
            caption: Some(crate::model::Caption { text: "标题".into(), start_ms: 100, end_ms: 900 }),
        };
        let mut plan =
            RenderPlan::new(&input, &source, &independent, OutputFormat::Mp4, None, false, VideoQuality::Original)
                .unwrap();
        assert_eq!(plan.clips[0].start_ms, 0);
        assert_eq!(plan.audio_clips[0].start_ms, 230);
        assert_eq!(plan.duration_ms, 1200);
        plan.caption_pixels = Some([247, 233, 155, 128].repeat(480 * 104));
        let composed = dir.path().join("composed.mp4");
        tools.render(&plan, &composed, &cancel, &|_| {}).unwrap();
        assert!(
            tools.probe(&composed, id, "composed.mp4".into(), MediaExtension::Mp4).unwrap().duration_ms.abs_diff(1200)
                <= 80
        );
        let poster = dir.path().join("poster.jpg");
        assert!(tools.poster(&composed, &poster));

        let mut compact =
            RenderPlan::new(&input, &source, &independent, OutputFormat::Mp4, None, false, VideoQuality::Compact)
                .unwrap();
        assert!(!compact.copy_video);
        compact.caption_pixels = Some([247, 233, 155, 128].repeat(480 * 104));
        let compressed = dir.path().join("compact.mp4");
        tools.render(&compact, &compressed, &cancel, &|_| {}).unwrap();
        let dimensions = command(&tools.ffprobe)
            .args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0"])
            .arg(&compressed)
            .output()
            .unwrap();
        assert!(dimensions.status.success());
        let sizes: Vec<u32> =
            String::from_utf8_lossy(&dimensions.stdout).trim().split(',').map(|size| size.parse().unwrap()).collect();
        assert_eq!(sizes.len(), 2);
        assert!(sizes[0] <= 480 && sizes[1] <= 854 && sizes[1] > sizes[0]);

        cancel.store(true, Ordering::Relaxed);
        assert_eq!(tools.render(&audio_plan, &audio, &cancel, &|_| {}).unwrap_err(), "操作已取消");
    }
}
