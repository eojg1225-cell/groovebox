/**
 * The LFO: one per track (v99; the LFO button opens the selected track's, ALT + LFO = on / off).
 * Tempo-synced rate, six shapes, PHASE, SMOOTH (slew), FADE in, RETRIG (FREE = locked to
 * the song, NOTE = restarts on each of the track's notes; on a synth each note then runs its
 * own copy for pitch and cutoff), POLARITY (upside down) and CENTRE LOCK (from its start it
 * runs until it next crosses the centre, then stays there: a one-shot, so SHAPE draws a bend
 * or a sweep), modulating volume, pitch, filter cutoff, pan, send level and FM.
 * Pure helpers shared by the engine (DSP) and the UI (parameter specs).
 */
import { choice, type ParamSpec } from './params';

/**
 * Cycle lengths in 16th-note steps: straight, triplet and odd ones (3 bars against the
 * 1-bar loop, dotted 3/4, 3/8, 3/16, a 5/16 that drifts against the beat).
 */
export const LFO_RATES = [
  { name: '4 BAR', steps: 64 }, { name: '3 BAR', steps: 48 }, { name: '2 BAR', steps: 32 },
  { name: '1.5 BAR', steps: 24 }, { name: '1 BAR', steps: 16 }, { name: '7/8', steps: 14 },
  { name: '3/4', steps: 12 }, { name: '5/8', steps: 10 }, { name: '1/2', steps: 8 },
  { name: '7/16', steps: 7 }, { name: '3/8', steps: 6 }, { name: '1/2T', steps: 16 / 3 },
  { name: '5/16', steps: 5 }, { name: '1/4', steps: 4 }, { name: '3/16', steps: 3 },
  { name: '1/4T', steps: 8 / 3 }, { name: '1/8', steps: 2 }, { name: '3/32', steps: 1.5 },
  { name: '1/8T', steps: 4 / 3 }, { name: '1/16', steps: 1 }, { name: '1/16T', steps: 2 / 3 },
  { name: '1/32', steps: 0.5 }, { name: '1/32T', steps: 1 / 3 }, { name: '1/64', steps: 0.25 },
] as const;

export const LFO_SHAPES = ['SINE', 'SQUARE', 'TRI', 'SAW DN', 'SAW UP', 'S+H'] as const;

export interface LfoState {
  rate: number; // index into LFO_RATES
  shape: number; // index into LFO_SHAPES
  morph: number; // 0..1: blends SHAPE into the next shape (sine > square > tri > saw dn > saw up > s+h > sine)
  vol: number; // 0..1 volume modulation depth
  pitch: number; // 0..48 semitones of pitch modulation
  filter: number; // 0..8 octaves of filter cutoff modulation
  pan: number; // 0..1 pan modulation depth
  phase: number; // 0..1 of a cycle
  smooth: number; // 0..1 slew
  fade: number; // 0..4 bars to fade in (from PLAY, or from each note with RETRIG NOTE)
  retrig: number; // index into LFO_RETRIG
  send: number; // 0..1 send level modulation
  fm: number; // 0..1 modulation (FM level) depth on the synths
  invert: number; // POLARITY: 0 = +, 1 = - (the LFO upside down)
  lock: number; // CENTRE LOCK: 0 = OFF, 1 = ON (runs once to the centre, then stays there)
  free: number; // RATE: 0 = SYNC (a note value, `rate`), 1 = FREE (its cycle in ms, `ms`; a tap on the knob)
  ms: number; // FREE: the cycle, 5 ms - 20 s
  acc: number; // ACC MOD 0..1: an accented note moves it x (1 + this), a GHOST x (1 - this)
  dest: number; // DEST: 0 = none, n = the track's sound parameter n - 1 (its type's params, in order)
  depth: number; // DEPTH -1..1: how far (of DEST's knob range) the LFO moves it each way
  preset: number; // the LFO PRESET last loaded (0 = none; shown on its knob)
}

export const LFO_RETRIG = ['FREE', 'NOTE'] as const;
const LFO_POLARITY = ['+', '-'] as const;
const LFO_LOCK = ['OFF', 'ON'] as const;

export type LfoId = keyof LfoState;

export const LFO_PARAMS: Record<LfoId, ParamSpec> = {
  // RATE is discrete but a performance control, so not coarse.
  rate: { id: 'rate', name: 'LFO RATE', min: 0, max: LFO_RATES.length - 1, defaultValue: LFO_RATES.findIndex((r) => r.name === '1/4'), unit: '', curve: 'linear', options: LFO_RATES.map((r) => r.name) },
  shape: choice('shape', 'LFO SHAPE', LFO_SHAPES),
  morph: { id: 'morph', name: 'MORPH', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  vol: { id: 'vol', name: 'VOL MOD', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  pitch: { id: 'pitch', name: 'PITCH MOD', min: 0, max: 48, defaultValue: 0, unit: 'ST', curve: 'linear', decimals: 1 },
  filter: { id: 'filter', name: 'FILTER MOD', min: 0, max: 8, defaultValue: 0, unit: 'OCT', curve: 'linear', decimals: 1 },
  pan: { id: 'pan', name: 'PAN MOD', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  phase: { id: 'phase', name: 'PHASE', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  smooth: { id: 'smooth', name: 'SMOOTH', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  fade: { id: 'fade', name: 'FADE IN', min: 0, max: 4, defaultValue: 0, unit: 'BAR', curve: 'linear' },
  retrig: { id: 'retrig', name: 'RETRIG', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear', options: LFO_RETRIG },
  send: { id: 'send', name: 'SEND MOD', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  fm: { id: 'fm', name: 'FM MOD', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  // Switches (two positions: a tap flips them; `switch` on the spec).
  invert: { id: 'invert', name: 'POLARITY', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear', options: LFO_POLARITY, switch: true },
  lock: { id: 'lock', name: 'CTR LOCK', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear', options: LFO_LOCK, switch: true },
  free: { id: 'free', name: 'RATE MODE', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear', options: ['SYNC', 'FREE'] },
  ms: { id: 'ms', name: 'LFO TIME', min: 5, max: 20000, defaultValue: 500, unit: 'MS', curve: 'exp', decimals: 0 },
  acc: { id: 'acc', name: 'ACC MOD', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  // DEST's knob lists the track's own sound knobs (App); its value here is the parameter's place + 1.
  dest: { id: 'dest', name: 'LFO DEST', min: 0, max: 64, defaultValue: 0, unit: '', curve: 'linear', coarse: true },
  depth: { id: 'depth', name: 'DEPTH', min: -1, max: 1, defaultValue: 0, unit: '', curve: 'linear' },
  preset: { id: 'preset', name: 'LFO PRESET', min: 0, max: 0, defaultValue: 0, unit: '', curve: 'linear', coarse: true },
};

/**
 * LFO view knobs, 2 x 8 (top row then bottom row). Modules: RATE (a tap: SYNC / FREE) / SHAPE,
 * PHASE / SMOOTH, FADE IN / RETRIG, VOL / PITCH, FILTER / PAN, SEND / ACC MOD, MORPH / FM MOD,
 * and the two switches POLARITY / CENTRE LOCK. ALT: PRESET, and DEST / DEPTH.
 */
export const LFO_LAYOUT: readonly (LfoId | null)[] = [
  'rate', 'phase', 'fade', 'vol', 'filter', 'send', 'morph', 'invert',
  'shape', 'smooth', 'retrig', 'pitch', 'pan', 'acc', 'fm', 'lock',
];
export const LFO_ALT_LAYOUT: readonly (LfoId | null)[] = [
  'preset', 'dest', null, null, null, null, null, null,
  null, 'depth', null, null, null, null, null, null,
];

export function defaultLfo(): LfoState {
  return {
    rate: LFO_PARAMS.rate.defaultValue, shape: 0, morph: 0, fm: 0, vol: 0, pitch: 0, filter: 0, pan: 0, phase: 0, smooth: 0, fade: 0, retrig: 0, send: 0, invert: 0, lock: 0,
    free: 0, ms: 500, acc: 0, dest: 0, depth: 0, preset: 0,
  };
}

const rate = (name: string) => LFO_RATES.findIndex((r) => r.name === name);
/**
 * LFO presets: each sets the whole LFO (from the defaults) but DEST / DEPTH. Shapes: 0 SINE,
 * 1 SQUARE, 2 TRI, 3 SAW DN, 4 SAW UP, 5 S+H.
 */
export const LFO_PRESETS: readonly { name: string; set: Partial<LfoState> }[] = [
  { name: '-', set: {} },
  { name: 'PUMP', set: { rate: rate('1/4'), shape: 4, vol: 1, smooth: 0.1 } },
  { name: 'WOBBLE', set: { rate: rate('1/8'), shape: 0, filter: 3 } },
  { name: 'TREMOLO', set: { rate: rate('1/16'), shape: 0, vol: 0.6 } },
  { name: 'VIBRATO', set: { free: 1, ms: 180, shape: 0, pitch: 0.3, fade: 0.25, retrig: 1 } },
  { name: 'AUTO-PAN', set: { rate: rate('1 BAR'), shape: 0, pan: 0.8 } },
  { name: 'DIVE', set: { free: 1, ms: 400, shape: 3, pitch: 12, retrig: 1, lock: 1 } },
  { name: 'RISE', set: { free: 1, ms: 300, shape: 4, pitch: 12, retrig: 1, lock: 1 } },
  { name: 'S+H FILTER', set: { rate: rate('1/16'), shape: 5, filter: 3 } },
  { name: 'SWELL', set: { rate: rate('1 BAR'), shape: 2, filter: 2, retrig: 1, acc: 0.5 } },
];
export const LFO_PRESET_SPEC: ParamSpec = choice('preset', 'LFO PRESET', LFO_PRESETS.map((p) => p.name));
