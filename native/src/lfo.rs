//! The LFO's building blocks, shared by a track's LFO (engine/sound.rs) and the copy each synth
//! note runs of it with RETRIG NOTE (instruments/synth.rs): its shape settings, CENTRE LOCK and
//! one run of it (time since its start, slew, S+H value, lock).

use crate::dsp::Noise;
use crate::engine::tables::lfo_value;

/// A track's LFO shape, in 16th-note steps (`steps` = one cycle, `fade` = the fade-in).
#[derive(Clone, Copy)]
pub struct LfoShape {
    pub shape: i32,
    pub morph: f64,
    pub steps: f64,
    pub phase: f64,
    pub smooth: f64,
    pub fade: f64,
    /// POLARITY: the LFO upside down.
    pub invert: bool,
    /// CENTRE LOCK: from its start, the LFO runs until it next crosses the centre, then stays there.
    pub lock: bool,
}

impl Default for LfoShape {
    fn default() -> Self {
        LfoShape { shape: 0, morph: 0.0, steps: 4.0, phase: 0.0, smooth: 0.0, fade: 0.0, invert: false, lock: false }
    }
}

impl LfoShape {
    /// SMOOTH's one-pole coefficient for a step of `inc` steps.
    pub fn slew(&self, inc: f64) -> f64 {
        if self.smooth > 0.0 { 1.0 - (-inc / (self.smooth * self.steps * 0.25)).exp() } else { 1.0 }
    }
}

/// CENTRE LOCK's state over one run: the side of the centre the run started on, and whether
/// it has come back to the centre (from then on it stays there).
#[derive(Clone, Copy, Default)]
pub struct Lock {
    sign: f64,
    done: bool,
}

impl Lock {
    pub fn reset(&mut self) {
        *self = Lock::default();
    }

    /// The shape's value v as CENTRE LOCK lets it through: 0 once the run has reached the
    /// centre (a run that starts on it waits until it has left it).
    #[inline]
    pub fn apply(&mut self, v: f64) -> f64 {
        if self.done {
            return 0.0;
        }
        if self.sign == 0.0 {
            if v != 0.0 {
                self.sign = v.signum();
            }
            return v;
        }
        if v * self.sign <= 0.0 {
            self.done = true;
            return 0.0;
        }
        v
    }
}

/// One run of the LFO evaluated a block at a time (a synth note's own copy).
#[derive(Clone, Copy, Default)]
pub struct NoteRun {
    /// Steps since the note began.
    t: f64,
    y: f64,
    held: f64,
    cycle: f64,
    lock: Lock,
    /// The value at the end of the last block (where the next block's ramp starts).
    pub last: f64,
}

impl NoteRun {
    /// A new run at the note's start: its first value at once (no slew into it).
    pub fn start(&mut self, s: &LfoShape, noise: &mut Noise) {
        self.t = 0.0;
        self.cycle = f64::NAN;
        self.lock.reset();
        let v = self.raw(s, noise);
        self.y = v;
        self.last = self.out(s);
    }

    /// Moves the run on by `n` samples of `inc` steps each; returns the value at the end.
    pub fn advance(&mut self, s: &LfoShape, inc: f64, n: usize, noise: &mut Noise) -> f64 {
        self.t += inc * n as f64;
        let v = self.raw(s, noise);
        let k = s.slew(inc);
        let kb = if k >= 1.0 { 1.0 } else { 1.0 - (1.0 - k).powi(n as i32) };
        self.y += (v - self.y) * kb;
        self.last = self.out(s);
        self.last
    }

    fn raw(&mut self, s: &LfoShape, noise: &mut Noise) -> f64 {
        let pos = self.t / s.steps + s.phase;
        let cycle = pos.floor();
        if cycle != self.cycle {
            self.cycle = cycle;
            self.held = noise.next();
        }
        let v = lfo_value(s.shape, pos - cycle, self.held, s.morph);
        if s.lock { self.lock.apply(v) } else { v }
    }

    fn out(&self, s: &LfoShape) -> f64 {
        let fade = if s.fade > 0.0 { (self.t / s.fade).min(1.0) } else { 1.0 };
        let y = self.y * fade;
        if s.invert { -y } else { y }
    }
}

/// What a synth's notes take from the track's LFO with RETRIG NOTE: each note runs its own
/// copy for its pitch (semitones) and cutoff (octaves), so a chord's notes bend each its own way.
#[derive(Clone, Copy, Default)]
pub struct NoteLfo {
    pub on: bool,
    pub shape: LfoShape,
    /// Steps per sample (the tempo).
    pub inc: f64,
    pub pitch: f64,
    pub filter: f64,
    /// ACC MOD: a note's run x (1 + this x its dynamic, -1 GHOST ... +1 ACCENT).
    pub acc: f64,
}
