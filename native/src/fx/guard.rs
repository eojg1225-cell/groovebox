//! The FX return guard: every bus's effect returns pass it on their way into the mix, so an
//! effect that runs away (a delay past unity feedback, a resonant sweep) can never swamp the
//! music. Two stages, both idle (gain 1) for any return under them:
//! - a ceiling at CEILING (-6 dBFS): the return's peak envelope (instant attack, RELEASE),
//!   divided out where it passes the ceiling, so the return itself never exceeds it;
//! - a runaway duck: a runaway is a return that keeps itself going, loud while what goes into
//!   the effect has died away. The return's loudness (RMS over RMS_TIME, before the duck) is
//!   compared with the input's, whose reference falls only INPUT_FALL dB a second (so an echo
//!   or a reverb tail, dying with or faster than it, never counts): over RUN_LEVEL and RUN_OVER
//!   dB over that reference for RUN_HOLD = a runaway, faded down to DUCK (-12 dB more) over
//!   DUCK_TIME, back up once it has been out of that for CLEAR_HOLD. Each new runaway raises
//!   `tamed` for the status report (the screen flashes it).
//!
//! Dub feedback still runs away when asked to; it plateaus well under the dry mix.

const CEILING: f64 = 0.5;
const RELEASE: f64 = 0.25;
const RMS_TIME: f64 = 0.3;
const RUN_LEVEL: f64 = 0.1;
const RUN_OVER: f64 = 12.0;
const INPUT_FALL: f64 = 10.0;
const RUN_HOLD: f64 = 1.0;
const CLEAR_HOLD: f64 = 0.5;
const DUCK: f64 = 0.25;
const DUCK_TIME: f64 = 1.0;

pub struct ReturnGuard {
    env: f64,
    rel: f64,
    power: f64,
    in_power: f64,
    in_ref: f64,
    in_fall: f64,
    over_ratio: f64,
    rms_k: f64,
    over: f64,
    under: f64,
    hold: f64,
    clear: f64,
    duck: f64,
    duck_step: f64,
    ducking: bool,
    /// A runaway started since the last `take_tamed`.
    pub tamed: bool,
}

impl ReturnGuard {
    pub fn new(sr: f64) -> Self {
        ReturnGuard {
            env: 0.0,
            rel: (-1.0 / (RELEASE * sr)).exp(),
            power: 0.0,
            in_power: 0.0,
            in_ref: 0.0,
            in_fall: 10f64.powf(-INPUT_FALL / 10.0 / sr),
            over_ratio: 10f64.powf(RUN_OVER / 10.0),
            rms_k: 1.0 - (-1.0 / (RMS_TIME * sr)).exp(),
            over: 0.0,
            under: 0.0,
            hold: RUN_HOLD * sr,
            clear: CLEAR_HOLD * sr,
            duck: 1.0,
            duck_step: (1.0 - DUCK) / (DUCK_TIME * sr),
            ducking: false,
            tamed: false,
        }
    }

    /// In place, over a block's returns; `input` = the power going into the effects, per sample.
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], input: &[f64]) {
        for i in 0..l.len() {
            let (x, y) = (l[i] as f64, r[i] as f64);
            let a = x.abs().max(y.abs());
            self.env = if a > self.env { a } else { self.env * self.rel };
            self.power += (0.5 * (x * x + y * y) - self.power) * self.rms_k;
            self.in_power += (input[i] - self.in_power) * self.rms_k;
            self.in_ref = (self.in_ref * self.in_fall).max(self.in_power);
            if self.power > RUN_LEVEL * RUN_LEVEL && self.power > self.in_ref * self.over_ratio {
                self.under = 0.0;
                self.over += 1.0;
                if !self.ducking && self.over >= self.hold {
                    self.ducking = true;
                    self.tamed = true;
                }
            } else {
                self.over = 0.0;
                self.under += 1.0;
                if self.ducking && self.under >= self.clear {
                    self.ducking = false;
                }
            }
            if self.ducking {
                self.duck = (self.duck - self.duck_step).max(DUCK);
            } else if self.duck < 1.0 {
                self.duck = (self.duck + self.duck_step).min(1.0);
            }
            let ceil = if self.env > CEILING { CEILING / self.env } else { 1.0 };
            let g = ceil * self.duck;
            if g != 1.0 {
                l[i] = (x * g) as f32;
                r[i] = (y * g) as f32;
            }
        }
        if self.env < 1e-12 {
            self.env = 0.0;
        }
        if self.power < 1e-20 {
            self.power = 0.0;
        }
        if self.in_ref < 1e-20 {
            self.in_ref = 0.0;
            self.in_power = 0.0;
        }
    }
}
