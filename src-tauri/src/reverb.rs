use crate::model::{Preset, Reverb};

pub const SAMPLE_RATE: usize = 48_000;

struct Delay {
    samples: Vec<f32>,
    index: usize,
}

impl Delay {
    fn new(milliseconds: f32) -> Self {
        Self { samples: vec![0.0; (milliseconds * SAMPLE_RATE as f32 / 1000.0).round() as usize], index: 0 }
    }

    fn delayed(&self) -> f32 {
        self.samples[self.index]
    }

    fn interpolate(&self, samples_ago: f32) -> f32 {
        let len = self.samples.len();
        let whole = samples_ago as usize;
        let recent = (self.index + len - whole) % len;
        let older = (recent + len - 1) % len;
        let fraction = samples_ago - whole as f32;
        self.samples[recent] + (self.samples[older] - self.samples[recent]) * fraction
    }

    fn write(&mut self, value: f32) {
        self.samples[self.index] = value;
        self.index = (self.index + 1) % self.samples.len();
    }
}

struct Room {
    combs: [Delay; 4],
    diffusion: Delay,
    feedback: f32,
}

impl Room {
    fn new(lengths: [f32; 4], diffusion: f32, feedback: f32, offset: f32) -> Self {
        Self {
            combs: lengths.map(|length| Delay::new(length + offset)),
            diffusion: Delay::new(diffusion + offset),
            feedback,
        }
    }

    fn process(&mut self, input: f32) -> f32 {
        let mut sum = 0.0;
        for delay in &mut self.combs {
            let delayed = delay.delayed();
            delay.write(input + delayed * self.feedback);
            sum += delayed;
        }
        let sample = sum * 0.19;
        let delayed = self.diffusion.delayed();
        self.diffusion.write(sample + delayed * 0.5);
        delayed - sample * 0.5
    }
}

#[derive(Clone, Copy)]
struct Modulation {
    delay_ms: f32,
    depth_ms: f32,
    rate_hz: f32,
    feedback: f32,
    blend: f32,
    tail_ms: u64,
}

enum Profile {
    Space([f32; 4], f32, f32, u64),
    Ethereal,
    Echo([f32; 2], f32, bool, u64),
    Modulated(Modulation),
    Tremolo(f32),
    Tone([f32; 2], [f32; 3]),
    Compressor,
}

impl Profile {
    fn for_preset(preset: Preset) -> Self {
        match preset {
            Preset::Room => Self::Space([17.1, 23.9, 31.7, 37.9], 6.1, 0.63, 650),
            Preset::Hall => Self::Space([34.9, 43.7, 57.1, 71.3], 11.9, 0.78, 1_600),
            Preset::Studio => Self::Space([8.3, 11.7, 15.1, 19.3], 3.7, 0.40, 270),
            Preset::Bathroom => Self::Space([5.3, 9.1, 13.3, 21.7], 2.9, 0.77, 600),
            Preset::Chamber => Self::Space([22.9, 29.3, 36.7, 48.1], 8.3, 0.70, 1_050),
            Preset::Plate => Self::Space([13.7, 21.1, 29.9, 40.1], 4.9, 0.85, 1_700),
            Preset::Cathedral => Self::Space([56.3, 67.9, 83.3, 99.1], 16.7, 0.88, 3_800),
            Preset::Theater => Self::Space([41.9, 53.3, 67.1, 79.7], 13.1, 0.82, 2_300),
            Preset::Ethereal => Self::Ethereal,
            Preset::Slapback => Self::Echo([78.0, 88.0], 0.12, false, 360),
            Preset::Echo => Self::Echo([230.0, 245.0], 0.39, false, 1_600),
            Preset::PingPong => Self::Echo([180.0, 310.0], 0.48, true, 2_200),
            Preset::LongEcho => Self::Echo([460.0, 490.0], 0.50, false, 3_500),
            Preset::Chorus => Self::Modulated(Modulation {
                delay_ms: 18.0,
                depth_ms: 4.5,
                rate_hz: 0.32,
                feedback: 0.0,
                blend: 0.48,
                tail_ms: 55,
            }),
            Preset::Flanger => Self::Modulated(Modulation {
                delay_ms: 3.2,
                depth_ms: 2.6,
                rate_hz: 0.24,
                feedback: 0.50,
                blend: 0.50,
                tail_ms: 65,
            }),
            Preset::Vibrato => Self::Modulated(Modulation {
                delay_ms: 8.0,
                depth_ms: 2.4,
                rate_hz: 5.2,
                feedback: 0.0,
                blend: 1.0,
                tail_ms: 45,
            }),
            Preset::Tremolo => Self::Tremolo(4.2),
            Preset::Telephone => Self::Tone([420.0, 3_000.0], [0.0, 1.0, 0.0]),
            Preset::BassBoost => Self::Tone([180.0, 2_800.0], [1.60, 1.0, 1.0]),
            Preset::Clarity => Self::Tone([220.0, 2_200.0], [0.64, 1.0, 1.36]),
            Preset::Compressor => Self::Compressor,
        }
    }

    fn tail_ms(&self) -> u64 {
        match self {
            Self::Space(_, _, _, tail) | Self::Echo(_, _, _, tail) => *tail,
            Self::Ethereal => 4_800,
            Self::Modulated(settings) => settings.tail_ms,
            Self::Tremolo(_) | Self::Tone(..) | Self::Compressor => 0,
        }
    }
}

struct Oscillator {
    phase: f64,
    step: f64,
}

impl Oscillator {
    fn new(rate_hz: f32, start_ms: u64) -> Self {
        let rate = f64::from(rate_hz);
        let cycle = std::f64::consts::TAU;
        Self { phase: (start_ms as f64 * rate / 1000.0).fract() * cycle, step: rate * cycle / SAMPLE_RATE as f64 }
    }

    fn advance(&mut self) -> f32 {
        let phase = self.phase as f32;
        self.phase += self.step;
        if self.phase >= std::f64::consts::TAU {
            self.phase -= std::f64::consts::TAU;
        }
        phase
    }
}

struct Tone {
    bands: [f32; 2],
    coefficients: [f32; 2],
    gains: [f32; 3],
}

impl Tone {
    fn new(cutoffs: [f32; 2], gains: [f32; 3]) -> Self {
        let coefficients = cutoffs.map(|cutoff| 1.0 - (-std::f32::consts::TAU * cutoff / SAMPLE_RATE as f32).exp());
        Self { bands: [0.0; 2], coefficients, gains }
    }

    fn process(&mut self, input: f32) -> f32 {
        for (band, coefficient) in self.bands.iter_mut().zip(self.coefficients) {
            *band += (input - *band) * coefficient;
        }
        let [low, low_and_mid] = self.bands;
        low * self.gains[0] + (low_and_mid - low) * self.gains[1] + (input - low_and_mid) * self.gains[2]
    }
}

enum Effect {
    Space(Box<[Room; 2]>),
    Ethereal { rooms: Box<[Room; 2]>, color: [Tone; 2] },
    Echo { delays: [Delay; 2], feedback: f32, crossfeed: bool },
    Modulated { delays: [Delay; 2], oscillator: Oscillator, settings: Modulation },
    Tremolo(Oscillator),
    Tone([Tone; 2]),
    Compressor { envelope: f32 },
}

impl Effect {
    fn new(profile: Profile, start_ms: u64) -> Self {
        match profile {
            Profile::Space(lengths, diffusion, feedback, _) => {
                Self::Space(Box::new([0.0, 1.3].map(|offset| Room::new(lengths, diffusion, feedback, offset))))
            }
            Profile::Ethereal => Self::Ethereal {
                rooms: Box::new([0.0, 4.3].map(|offset| Room::new([66.1, 88.7, 109.3, 127.7], 23.9, 0.87, offset))),
                color: [(); 2].map(|()| Tone::new([290.0, 3_400.0], [0.18, 0.88, 1.28])),
            },
            Profile::Echo(times, feedback, crossfeed, _) => {
                Self::Echo { delays: times.map(Delay::new), feedback, crossfeed }
            }
            Profile::Modulated(settings) => Self::Modulated {
                delays: [(); 2].map(|()| Delay::new(settings.delay_ms + settings.depth_ms + 2.0)),
                oscillator: Oscillator::new(settings.rate_hz, start_ms),
                settings,
            },
            Profile::Tremolo(rate) => Self::Tremolo(Oscillator::new(rate, start_ms)),
            Profile::Tone(cutoffs, gains) => Self::Tone([(); 2].map(|()| Tone::new(cutoffs, gains))),
            Profile::Compressor => Self::Compressor { envelope: 0.0 },
        }
    }

    fn process(&mut self, input: [f32; 2]) -> (f32, [f32; 2]) {
        match self {
            Self::Space(rooms) => {
                let cross = [input[0] * 0.88 + input[1] * 0.12, input[1] * 0.88 + input[0] * 0.12];
                (0.45, std::array::from_fn(|i| rooms[i].process(cross[i])))
            }
            Self::Ethereal { rooms, color } => (
                0.36,
                std::array::from_fn(|i| {
                    let input = input[i] * 0.74 + input[1 - i] * 0.26;
                    rooms[i].process(color[i].process(input))
                }),
            ),
            Self::Echo { delays, feedback, crossfeed } => {
                let delayed = std::array::from_fn(|i| delays[i].delayed());
                for i in 0..2 {
                    let feedback_sample = delayed[if *crossfeed { 1 - i } else { i }];
                    delays[i].write(input[i] + feedback_sample * *feedback);
                }
                (0.18, delayed.map(|sample| sample * 0.62))
            }
            Self::Modulated { delays, oscillator, settings } => {
                let phase = oscillator.advance();
                let wet = std::array::from_fn(|i| {
                    let millisecond =
                        settings.delay_ms + settings.depth_ms * (phase + i as f32 * std::f32::consts::FRAC_PI_2).sin();
                    let delayed = delays[i].interpolate(millisecond * SAMPLE_RATE as f32 / 1000.0);
                    delays[i].write(input[i] + delayed * settings.feedback);
                    delayed * settings.blend
                });
                (settings.blend, wet)
            }
            Self::Tremolo(oscillator) => {
                let gain = 0.65 + 0.35 * oscillator.advance().sin();
                (1.0, input.map(|sample| sample * gain))
            }
            Self::Tone(tones) => (1.0, std::array::from_fn(|i| tones[i].process(input[i]))),
            Self::Compressor { envelope } => {
                let peak = input[0].abs().max(input[1].abs());
                let rate = if peak > *envelope { 0.0026 } else { 0.00019 };
                *envelope += (peak - *envelope) * rate;
                let gain = 1.35 * (*envelope / 0.25).max(1.0).powf(-0.7);
                (1.0, input.map(|sample| sample * gain))
            }
        }
    }
}

pub struct Processor {
    effect: Effect,
    wet: f32,
}

impl Processor {
    pub fn new(reverb: Reverb, start_ms: u64) -> Self {
        Self {
            effect: Effect::new(Profile::for_preset(reverb.preset), start_ms),
            wet: f32::from(reverb.strength) / 100.0,
        }
    }

    pub fn process(&mut self, input: [f32; 2]) -> [f32; 2] {
        if self.wet == 0.0 {
            return input.map(limit);
        }
        let (attenuation, wet) = self.effect.process(input);
        std::array::from_fn(|i| limit(input[i] * (1.0 - attenuation * self.wet) + wet[i] * self.wet))
    }
}

fn limit(sample: f32) -> f32 {
    if sample.is_finite() { sample.clamp(-1.0, 1.0) } else { 0.0 }
}

pub fn tail_ms(reverb: Reverb) -> u64 {
    if reverb.strength == 0 {
        return 0;
    }
    Profile::for_preset(reverb.preset).tail_ms()
}

pub fn preroll_ms(reverb: Reverb) -> u64 {
    if reverb.strength == 0 {
        return 0;
    }
    match Profile::for_preset(reverb.preset) {
        Profile::Tone(..) => 30,
        Profile::Compressor => 350,
        profile => profile.tail_ms(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dry_bypasses_effect_and_hall_has_a_longer_tail() {
        let mut dry = Processor::new(Reverb { preset: Preset::Room, strength: 0 }, 0);
        assert_eq!(dry.process([0.25, -0.75]), [0.25, -0.75]);
        let mut late_energy = Vec::new();
        for preset in [Preset::Room, Preset::Hall] {
            let mut processor = Processor::new(Reverb { preset, strength: 100 }, 0);
            processor.process([1.0, 1.0]);
            let mut energy = 0.0;
            for sample in 1..SAMPLE_RATE {
                let out = processor.process([0.0; 2]);
                if sample > SAMPLE_RATE / 3 {
                    energy += out[0].abs() + out[1].abs();
                }
            }
            late_energy.push(energy);
        }
        assert!(late_energy[0] > 0.0 && late_energy[1] > late_energy[0]);
    }

    #[test]
    fn presets_produce_distinct_bounded_signals() {
        let mut fingerprints = std::collections::HashSet::new();
        for preset in [
            Preset::Room,
            Preset::Hall,
            Preset::Studio,
            Preset::Bathroom,
            Preset::Chamber,
            Preset::Plate,
            Preset::Cathedral,
            Preset::Theater,
            Preset::Ethereal,
            Preset::Slapback,
            Preset::Echo,
            Preset::PingPong,
            Preset::LongEcho,
            Preset::Chorus,
            Preset::Flanger,
            Preset::Vibrato,
            Preset::Tremolo,
            Preset::Telephone,
            Preset::BassBoost,
            Preset::Clarity,
            Preset::Compressor,
        ] {
            let mut processor = Processor::new(Reverb { preset, strength: 75 }, 0);
            let mut fingerprint = 0_u64;
            for index in 0..SAMPLE_RATE {
                let time = index as f32 / SAMPLE_RATE as f32;
                let input = if index < SAMPLE_RATE / 2 {
                    [
                        (time * 440.0 * std::f32::consts::TAU).sin() * 0.7,
                        (time * 275.0 * std::f32::consts::TAU).sin() * 0.4,
                    ]
                } else {
                    [0.0; 2]
                };
                for channel in processor.process(input) {
                    assert!((-1.0..=1.0).contains(&channel), "{preset:?}");
                    fingerprint = fingerprint.rotate_left(13) ^ u64::from(channel.to_bits());
                }
            }
            assert!(fingerprints.insert(fingerprint), "{preset:?}");
        }
        assert_eq!(fingerprints.len(), 21);
    }
}
