//! DRIVE level compensation (ported from the TypeScript engine's driveComp.ts): each type's output is turned
//! down as DRIVE rises, leaving a small lift (DRIVE_LIFT_DB at full drive). The cut is fixed
//! by the DRIVE value, not the signal.

use crate::kind::SoundKind;

const DRIVE_POINTS: [f64; 12] = [1.0, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 20.0, 40.0, 100.0, 200.0];
const DRIVE_LIFT_DB: f64 = 2.5;

/// How much louder (dB, RMS) each type gets at DRIVE_POINTS without compensation.
pub fn drive_rise(kind: SoundKind) -> &'static [f64; 12] {
    match kind {
        SoundKind::Kick => &[0.0, 1.2, 2.5, 4.4, 5.6, 7.0, 7.8, 8.8, 9.9, 11.0, 12.2, 12.9],
        SoundKind::Snare => &[0.0, 1.3, 2.6, 4.5, 5.9, 7.4, 8.4, 9.5, 10.7, 12.0, 13.3, 14.2],
        SoundKind::Hat => &[0.0, 2.2, 4.0, 7.0, 9.1, 12.0, 13.9, 16.2, 18.7, 21.1, 23.4, 24.6],
        SoundKind::Perc => &[0.0, 1.5, 2.9, 5.0, 6.5, 8.2, 9.2, 10.4, 11.7, 13.1, 14.5, 15.3],
        SoundKind::Bass => &[0.0, 2.5, 3.5, 5.0, 5.8, 6.7, 7.0, 7.4, 7.6, 7.8, 7.9, 7.9],
        SoundKind::Pad => &[0.0, 4.1, 5.9, 8.6, 10.5, 12.7, 13.8, 14.9, 15.7, 16.3, 16.6, 16.6],
        SoundKind::Lead => &[0.0, 3.0, 4.2, 5.9, 6.9, 7.8, 8.3, 8.6, 8.9, 9.1, 9.2, 9.2],
        SoundKind::Pluck => &[0.0, 3.9, 5.5, 7.8, 9.3, 10.9, 11.6, 12.3, 12.7, 13.1, 13.3, 13.4],
    }
}

/// Output gain after DRIVE for a type's rise curve (1 = none).
pub fn drive_comp_gain(rise: &[f64; 12], drive: f64) -> f64 {
    if drive <= 1.0 {
        return 1.0;
    }
    let pts = &DRIVE_POINTS;
    let x = drive.min(pts[pts.len() - 1]).ln();
    let mut i = 0;
    while i < pts.len() - 2 && x > pts[i + 1].ln() {
        i += 1;
    }
    let (x0, x1) = (pts[i].ln(), pts[i + 1].ln());
    let db = rise[i] + (rise[i + 1] - rise[i]) * ((x - x0) / (x1 - x0)).min(1.0);
    let top = rise[rise.len() - 1];
    // The whole rise is cut except a share that reaches DRIVE_LIFT_DB at the top.
    let cut = if top > DRIVE_LIFT_DB { db * (1.0 - DRIVE_LIFT_DB / top) } else { 0.0 };
    10f64.powf(-cut / 20.0)
}

/// TAPE drive's lopsidedness: the curve is shifted this far before it bends (even harmonics, a
/// rounder sound than the symmetric DIST), the shift taken out again and the DC left by it
/// blocked after.
const TAPE_BIAS: f64 = 0.3;
/// TAPE drive's head roll-off: a one-pole low-pass after the curve, TAPE_TOP Hz at a touch of
/// DRIVE falling as DRIVE^-TAPE_DARKEN, never under TAPE_FLOOR, so a hard drive turns warm
/// and dull instead of fizzy. The HAT, which lives up there, darkens less (HAT_*).
const TAPE_TOP: f64 = 12000.0;
const TAPE_DARKEN: f64 = 0.35;
const TAPE_FLOOR: f64 = 2500.0;
const HAT_DARKEN: f64 = 0.12;
const HAT_FLOOR: f64 = 9000.0;
/// The HAT's TAPE comes out a little quieter still (its top is where the roll-off starts).
const HAT_TAPE_GAIN: f64 = 1.23;
/// The DC blocker's corner (Hz).
const TAPE_DC_HZ: f64 = 10.0;
/// Evens TAPE's level with DIST's at the same DRIVE (the softer curve and the roll-off are
/// quieter); measured on every type (tests).
const TAPE_GAIN: f64 = 0.724;

/// TAPE drive's settings for a DRIVE value (worked out when DRIVE changes; nothing per sample).
#[derive(Clone, Copy)]
pub struct TapeShape {
    drive: f64,
    offset: f64,
    norm: f64,
    lp: f64,
    dc: f64,
}

impl TapeShape {
    pub fn new(drive: f64, sr: f64, hat: bool) -> TapeShape {
        let soft = |u: f64| u / (1.0 + u * u).sqrt();
        let (darken, floor) = if hat { (HAT_DARKEN, HAT_FLOOR) } else { (TAPE_DARKEN, TAPE_FLOOR) };
        let fc = (TAPE_TOP * drive.max(1.0).powf(-darken)).clamp(floor, TAPE_TOP).min(0.45 * sr);
        TapeShape {
            drive,
            offset: soft(TAPE_BIAS),
            // As DIST's 1 / tanh(min(drive, 3)): a full-scale input comes out about full scale.
            norm: TAPE_GAIN * if hat { HAT_TAPE_GAIN } else { 1.0 } / (soft(drive.min(3.0) + TAPE_BIAS) - soft(TAPE_BIAS)),
            lp: 1.0 - (-2.0 * std::f64::consts::PI * fc / sr).exp(),
            dc: 1.0 - 2.0 * std::f64::consts::PI * TAPE_DC_HZ / sr,
        }
    }
}

/// One signal's TAPE drive state (a voice's, a drum's).
#[derive(Clone, Copy, Default)]
pub struct Tape {
    lp: f64,
    dc_x: f64,
    dc_y: f64,
}

impl Tape {
    #[inline]
    pub fn process(&mut self, s: &TapeShape, x: f64) -> f64 {
        let u = x * s.drive + TAPE_BIAS;
        let y = (u / (1.0 + u * u).sqrt() - s.offset) * s.norm;
        self.lp += s.lp * (y - self.lp);
        let out = self.lp - self.dc_x + s.dc * self.dc_y;
        self.dc_x = self.lp;
        self.dc_y = out;
        out
    }

    pub fn reset(&mut self) {
        *self = Tape::default();
    }
}
