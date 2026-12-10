use crate::model::{
    Aspect, Clip, Draft, Layer, MediaExtension, OutputFormat, Source, TrackKind, TrackMix, VideoFilter, VideoQuality,
    Visual, track_duration, track_range,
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

mod composition;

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
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
}

impl Stream {
    fn frame_rate(&self) -> Option<f64> {
        [self.avg_frame_rate.as_deref(), self.r_frame_rate.as_deref()].into_iter().flatten().find_map(|rate| {
            let (numerator, denominator) = rate.split_once('/')?;
            let fps = numerator.parse::<f64>().ok()? / denominator.parse::<f64>().ok()?;
            (fps.is_finite() && fps > 0.0 && fps <= 1_000.0).then_some(fps)
        })
    }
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

    fn read_probe(&self, path: &Path) -> Result<Probe, String> {
        let result = command(&self.ffprobe)
            .args([
                "-v",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-show_entries",
                "stream=codec_type,codec_name,start_time,duration,avg_frame_rate,r_frame_rate:format=duration",
                "-of",
                "json",
            ])
            .arg(path)
            .output()
            .map_err(tool_error)?;
        if !result.status.success() {
            return Err(process_error(&result.stderr));
        }
        serde_json::from_slice(&result.stdout).map_err(|error| format!("无法识别素材：{error}"))
    }

    pub fn frame_rate(&self, path: &Path) -> Option<f64> {
        self.read_probe(path).ok()?.streams.iter().find(|stream| stream.codec_type == "video")?.frame_rate()
    }

    pub fn probe(&self, path: &Path, id: Uuid, name: String, extension: MediaExtension) -> Result<Source, String> {
        let probe = self.read_probe(path)?;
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
            frame_rate: video.and_then(Stream::frame_rate),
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
        if !plan.mix_audio && plan.audio_clips.is_empty() {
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
        let mut processor = Processor::new(plan.reverb, plan.audio_start_ms);
        let skip = frames(plan.skip_ms);
        let samples = frames(plan.duration_ms);
        let tail = frames(plan.tail_ms);
        let mut index = 0;
        let mut last = 0;
        let mut consume = |stereo| -> Result<(), String> {
            if index % 4096 == 0 {
                check_cancel(cancel)?;
                let percent = (index * 64 / (samples + skip).max(1)).min(64) as u8;
                if percent != last {
                    progress(percent);
                    last = percent;
                }
            }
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
            Ok(())
        };
        if plan.mix_audio {
            self.mix_audio(plan, cancel, &mut consume)?;
        } else {
            self.decode_primary(plan, cancel, &mut consume)?;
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

    fn decode_primary(
        &self,
        plan: &RenderPlan<'_>,
        cancel: &AtomicBool,
        consume: &mut impl FnMut([f32; 2]) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut frame = [0; 8];
        let ordered = in_source_order(&plan.audio_clips);
        let groups = if ordered { vec![plan.audio_clips.as_slice()] } else { plan.audio_clips.chunks(1).collect() };
        for clips in groups {
            check_cancel(cancel)?;
            let mut cmd = self.ffmpeg();
            let decode_start =
                if (plan.preview || !ordered) && plan.source.audio_lead_ms == 0 && plan.source.audio_skip_ms == 0 {
                    clips[0].start_ms.saturating_sub(250)
                } else {
                    0
                };
            if decode_start > 0 {
                cmd.arg("-ss").arg(seconds(decode_start));
            }
            cmd.arg("-i")
                .arg(plan.input)
                .arg("-filter_complex")
                .arg(audio_graph(plan.source, clips, decode_start))
                .args(["-map", "[audio]", "-f", "f32le", "-ac", "2", "-ar", "48000", "pipe:1"]);
            let mut log = tempfile::tempfile().map_err(io_error)?;
            let mut child = Process(
                cmd.stdout(Stdio::piped())
                    .stderr(Stdio::from(log.try_clone().map_err(io_error)?))
                    .spawn()
                    .map_err(tool_error)?,
            );
            let mut reader = BufReader::new(child.0.stdout.take().ok_or("无法读取已解码音频")?);
            let expected = frames(track_duration(clips));
            let mut read = 0;
            while read_sample(&mut reader, &mut frame)? {
                if read < expected {
                    consume([
                        f32::from_le_bytes(frame[..4].try_into().unwrap()),
                        f32::from_le_bytes(frame[4..].try_into().unwrap()),
                    ])?;
                }
                read += 1;
            }
            if !child.0.wait().map_err(io_error)?.success() {
                return Err(log_error(&mut log)?);
            }
            if read == 0 {
                return Err("剪辑范围内没有可用的音频".into());
            }
            for _ in read..expected {
                consume([0.0; 2])?;
            }
        }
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
        let caption = if video && plan.caption_times.is_some() {
            use std::io::Write;
            let bytes = plan.caption_pixels.as_ref().ok_or("字幕图层未生成")?;
            let mut image = tempfile::Builder::new().suffix(".pam").tempfile().map_err(io_error)?;
            image
                .write_all(b"P7\nWIDTH 480\nHEIGHT 104\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n")
                .map_err(io_error)?;
            image.write_all(bytes).map_err(io_error)?;
            image.flush().map_err(io_error)?;
            Some(image)
        } else {
            None
        };
        let encoding =
            if video && !plan.copy_video { Some(self.video_encoding(plan, compression.as_ref())?) } else { None };
        let reordered = if let Some(encoding) = &encoding
            && plan.compose_video
        {
            let workspace = output.parent().ok_or("输出路径无效")?;
            Some(self.encode_composition(plan, encoding, caption.as_ref(), workspace, cancel, progress)?)
        } else if let Some(encoding) = &encoding
            && !in_source_order(&plan.clips)
        {
            let workspace = output.parent().ok_or("输出路径无效")?;
            Some(self.encode_reordered(plan, encoding, caption.as_ref(), workspace, cancel, progress)?)
        } else {
            None
        };
        if video {
            if let Some(parts) = &reordered {
                cmd.args(["-f", "concat", "-safe", "1", "-i"]).arg(parts.path().join("clips.ffconcat"));
            } else {
                cmd.arg("-i").arg(plan.input);
            }
        }
        cmd.arg("-i").arg(wave);
        if video {
            if plan.copy_video || reordered.is_some() {
                cmd.args(["-map", "0:v:0", "-c:v", "copy"]);
            } else if let Some(encoding) = &encoding {
                if let Some(image) = &caption {
                    cmd.arg("-i").arg(image.path());
                }
                cmd.arg("-filter_complex").arg(video_graph(
                    &plan.clips,
                    plan.visual,
                    plan.caption_times,
                    encoding.maximum_size,
                    2,
                ));
                encoding.apply(&mut cmd);
            }
            cmd.args(["-map", "1:a:0", "-t"]).arg(seconds(plan.duration_ms));
        } else {
            cmd.args(["-map", "0:a:0"]);
        }
        let muxer = if video { "mp4" } else { "ipod" };
        let audio_bitrate = compression.filter(|_| video).map_or("192k", |settings| settings.audio_bitrate);
        cmd.args(["-map_metadata", "-1", "-c:a", "aac", "-b:a", audio_bitrate, "-movflags", "+faststart", "-f", muxer])
            .arg(output);
        let total = (plan.duration_ms + plan.tail_ms).max(1) * 1000;
        let (start, span) = if reordered.is_some() { (97, 2) } else { (65, 34) };
        run_encoder(cmd, cancel, |time| progress(start + (span * time.min(total) / total) as u8))
    }

    fn video_encoding(
        &self,
        plan: &RenderPlan<'_>,
        compression: Option<&VideoCompression>,
    ) -> Result<VideoEncoding, String> {
        let (encoder, pixel_format) = self.video_encoder()?;
        let source_rate = self.video_bitrate(plan.input);
        let bitrate = if let Some(settings) = compression {
            source_rate.map_or(settings.maximum_bitrate, |rate| {
                (rate.saturating_mul(settings.source_percent) / 100).clamp(32_000, settings.maximum_bitrate)
            })
        } else {
            source_rate.unwrap_or(8_000_000).clamp(4_000_000, 40_000_000)
        };
        Ok(VideoEncoding {
            encoder,
            pixel_format,
            bitrate,
            maximum_size: compression.map(|settings| settings.maximum_size),
        })
    }

    fn encode_reordered(
        &self,
        plan: &RenderPlan<'_>,
        encoding: &VideoEncoding,
        caption: Option<&tempfile::NamedTempFile>,
        workspace: &Path,
        cancel: &AtomicBool,
        progress: &impl Fn(u8),
    ) -> Result<tempfile::TempDir, String> {
        use std::fmt::Write;
        let directory = tempfile::tempdir_in(workspace).map_err(io_error)?;
        let mut parts = String::from("ffconcat version 1.0\n");
        let mut offset = 0;
        let total = plan.duration_ms.max(1) * 1000;
        for (index, clip) in plan.clips.iter().enumerate() {
            check_cancel(cancel)?;
            let duration = clip.duration();
            let seek = clip.start_ms.saturating_sub(250);
            let trimmed = Clip { start_ms: clip.start_ms - seek, end_ms: clip.end_ms - seek, ..clip.clone() };
            let caption_times = plan.caption_times.and_then(|(start, end)| {
                (start < offset + duration && end > offset)
                    .then(|| (start.saturating_sub(offset), end.min(offset + duration) - offset))
            });
            let name = format!("part-{index}.mp4");
            let mut cmd = self.ffmpeg();
            cmd.args(["-progress", "pipe:1", "-nostats"]);
            if seek > 0 {
                cmd.arg("-ss").arg(seconds(seek));
            }
            cmd.arg("-i").arg(plan.input);
            if caption_times.is_some() {
                cmd.arg("-i").arg(caption.ok_or("字幕图层未生成")?.path());
            }
            cmd.arg("-filter_complex").arg(video_graph(
                &[trimmed],
                plan.visual,
                caption_times,
                encoding.maximum_size,
                1,
            ));
            encoding.apply(&mut cmd);
            cmd.args(["-an", "-t"]).arg(seconds(duration)).arg(directory.path().join(&name));
            run_encoder(cmd, cancel, |time| {
                progress(65 + (32 * (offset * 1000 + time.min(duration * 1000)) / total) as u8)
            })?;
            writeln!(parts, "file {name}\nduration {}", seconds(duration)).unwrap();
            offset += duration;
        }
        std::fs::write(directory.path().join("clips.ffconcat"), parts).map_err(io_error)?;
        Ok(directory)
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

fn run_encoder(mut cmd: Command, cancel: &AtomicBool, progress: impl Fn(u64)) -> Result<(), String> {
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
    let result = loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.0.kill();
            let _ = child.0.wait();
            break Err("操作已取消".into());
        }
        for value in receive.try_iter() {
            progress(value);
        }
        if let Some(status) = child.0.try_wait().map_err(io_error)? {
            break if status.success() { Ok(()) } else { Err(log_error(&mut log)?) };
        }
        std::thread::sleep(Duration::from_millis(45));
    };
    let _ = reporter.join();
    result
}

struct VideoEncoding {
    encoder: &'static str,
    pixel_format: &'static str,
    bitrate: u64,
    maximum_size: Option<(u32, u32)>,
}

impl VideoEncoding {
    fn apply(&self, cmd: &mut Command) {
        cmd.args(["-map", "[video]", "-c:v", self.encoder, "-pix_fmt", self.pixel_format, "-b:v"])
            .arg(self.bitrate.to_string());
        if self.encoder == "h264_mediacodec" {
            cmd.args(["-ndk_codec", "1"]);
        }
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
    preview: bool,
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
    primary_audio: &'a [Clip],
    primary_mix: TrackMix,
    primary_video: &'a [Clip],
    pub layers: Vec<ResolvedLayer<'a>>,
    mix_audio: bool,
    compose_video: bool,
    original: bool,
}

pub struct ResolvedLayer<'a> {
    pub layer: &'a Layer,
    pub source: Source,
    pub input: PathBuf,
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
        let video_end = draft.track_end(TrackKind::Video, video_track);
        let audio_end = draft.track_end(TrackKind::Audio, &draft.clips);
        let primary_mix = draft.audio_mix.unwrap_or_default();
        let mix_audio = primary_mix != TrackMix::default()
            || draft.clips.iter().any(|clip| {
                clip.fades.is_some() || clip.speed_percent != 100 || clip.gap() > 0 || clip.denoise.is_some()
            })
            || draft.layers.iter().any(|layer| layer.kind == TrackKind::Audio);
        let compose_video = video_track.iter().any(|clip| {
            clip.picture.is_some()
                || clip.speed_percent != 100
                || clip.gap() > 0
                || clip.transition.is_some()
                || !clip.motion.is_empty()
        }) || draft.layers.iter().any(|layer| layer.kind == TrackKind::Video);
        let duration = if video {
            video_end
        } else if preview {
            video_end.max(audio_end)
        } else {
            audio_end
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
            clips: if compose_video { Vec::new() } else { track_range(video_track, start, end) },
            audio_clips: if mix_audio { Vec::new() } else { track_range(&draft.clips, audio_start, end) },
            format,
            preview,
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
                && !compose_video
                && draft.keeps_entire_video(source)
                && caption_times.is_none()
                && draft.visual.aspect == Aspect::Source
                && draft.visual.filter == VideoFilter::None,
            visual: &draft.visual,
            caption_times,
            caption_pixels: None,
            primary_audio: &draft.clips,
            primary_mix,
            primary_video: video_track,
            layers: Vec::new(),
            mix_audio,
            compose_video,
            original,
        })
    }
}

fn in_source_order(clips: &[Clip]) -> bool {
    clips.windows(2).all(|pair| pair[0].end_ms <= pair[1].start_ms)
}

fn audio_graph(source: &Source, clips: &[Clip], decode_start: u64) -> String {
    let mut graph = String::from(
        "[0:a:0]asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=flt:channel_layouts=stereo",
    );
    if source.audio_skip_ms > 0 {
        graph.push_str(&format!(",atrim=start={},asetpts=PTS-STARTPTS", seconds(source.audio_skip_ms)));
    }
    if source.audio_lead_ms > 0 {
        graph.push_str(&format!(",adelay={}:all=1", source.audio_lead_ms));
    }
    graph.push_str(&format!(",apad=whole_dur={}", seconds(source.duration_ms - decode_start)));
    let count = clips.len();
    if count == 1 {
        let clip = &clips[0];
        graph.push_str(&format!(
            ",atrim=start={}:end={},asetpts=PTS-STARTPTS",
            seconds(clip.start_ms - decode_start),
            seconds(clip.end_ms - decode_start)
        ));
        if let Some(denoise) = clip.denoise {
            graph.push_str(&format!(",afftdn=nr={}:nf=-48:tn=1:gs=8", denoise.reduction_db()));
        }
        graph.push_str(&format!(",volume={:.2}", f32::from(clip.volume) / 100.0));
        if clip.speed_percent != 100 {
            let length = seconds(clip.duration());
            graph.push_str(&format!(
                ",atempo={:.2},apad=whole_dur={length},atrim=duration={length}",
                f32::from(clip.speed_percent) / 100.0
            ));
        }
        graph.push_str("[audio]");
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
            seconds(clip.start_ms - decode_start),
            seconds(clip.end_ms - decode_start),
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
    caption_input: usize,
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
    graph.push_str(video_filter(visual.filter));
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
        graph.push_str(&format!(",split[base][reference];[{caption_input}:v][reference]scale=w=trunc(rw*0.88/2)*2:h=-2[sub];[base][sub]overlay=x=(W-w)/2:y=H-h-H*0.05:enable='between(t,{},{})'", seconds(start), seconds(end)));
    }
    graph.push_str("[video]");
    graph
}

fn video_filter(filter: VideoFilter) -> &'static str {
    match filter {
        VideoFilter::None => "",
        VideoFilter::Mono => ",hue=s=0",
        VideoFilter::Warm => ",colorbalance=rs=.07:bs=-.08:rm=.08:bm=-.08",
        VideoFilter::Cool => ",colorbalance=rs=-.08:bs=.14:rm=-.06:bm=.12",
        VideoFilter::Contrast => ",colorlevels=rimin=.1:gimin=.1:bimin=.1:rimax=.9:gimax=.9:bimax=.9,hue=s=1.2",
        VideoFilter::Sepia => ",colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131",
    }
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
                "testsrc2=size=160x96:rate=20:duration=3,drawbox=w=iw:h=ih:color=blue:t=fill:enable='gte(t,1.5)'",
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
        assert_eq!(source.frame_rate, Some(20.0));
        assert!(source.peaks.iter().any(|peak| *peak > 0.05));
        storage.add_source(project_id, &source).unwrap();
        let mut draft = Draft {
            source_id: id,
            clips: vec![Clip::new(0, source.duration_ms, 100)],
            audio_mix: None,
            video_clips: None,
            layers: Vec::new(),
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

        draft.clips = vec![Clip::new(230, 1_050, 75), Clip::new(1_800, 2_700, 120)];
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
        independent.video_clips = Some(vec![Clip::new(0, source.duration_ms, 100)]);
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
        independent.video_clips = Some(vec![Clip::new(0, 1200, 100)]);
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

        let mut reordered = restored.clone();
        reordered.video_clips = Some(vec![Clip::new(2_000, 3_000, 100), Clip::new(400, 1_550, 100)]);
        reordered.clips = vec![Clip::new(1_900, 2_700, 100), Clip::new(0, 1_050, 0)];
        let reorder_plan =
            RenderPlan::new(&input, &source, &reordered, OutputFormat::Mp4, None, true, VideoQuality::Original)
                .unwrap();
        let rearranged = dir.path().join("reordered.mp4");
        tools.render(&reorder_plan, &rearranged, &cancel, &|_| {}).unwrap();
        let found = tools.probe(&rearranged, id, "reordered.mp4".into(), MediaExtension::Mp4).unwrap();
        assert!(found.duration_ms.abs_diff(2150) <= 50, "{}", found.duration_ms);
        let first_frame = tools
            .ffmpeg()
            .arg("-i")
            .arg(&rearranged)
            .args([
                "-map",
                "0:v:0",
                "-frames:v",
                "1",
                "-vf",
                "scale=2:2",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(first_frame.status.success(), "{}", process_error(&first_frame.stderr));
        assert_eq!(first_frame.stdout.len(), 12);
        assert!(first_frame.stdout.chunks_exact(3).all(|pixel| pixel[2] > 180 && pixel[0] < 60));
        let reorder_plan =
            RenderPlan::new(&input, &source, &reordered, OutputFormat::Wav, None, true, VideoQuality::Original)
                .unwrap();
        let rearranged_audio = dir.path().join("reordered.wav");
        tools.render(&reorder_plan, &rearranged_audio, &cancel, &|_| {}).unwrap();
        let mut wave = hound::WavReader::open(&rearranged_audio).unwrap();
        let samples = wave.samples::<i16>().map(Result::unwrap).collect::<Vec<_>>();
        let boundary = 2 * frames(800);
        assert!(samples[..boundary].iter().any(|sample| sample.abs() > 100));
        assert!(samples[boundary..].iter().all(|sample| *sample == 0));

        cancel.store(true, Ordering::Relaxed);
        assert_eq!(tools.render(&audio_plan, &audio, &cancel, &|_| {}).unwrap_err(), "操作已取消");
    }
}
