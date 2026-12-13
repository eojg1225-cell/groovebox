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
};

/**
 * LFO view knobs, 2 x 8 (top row then bottom row). Modules: RATE / SHAPE, PHASE / SMOOTH,
 * FADE IN / RETRIG, VOL / PITCH, FILTER / PAN, SEND / -, MORPH / FM MOD, and the two
 * switches POLARITY / CENTRE LOCK.
 */
export const LFO_LAYOUT: readonly (LfoId | null)[] = [
  'rate', 'phase', 'fade', 'vol', 'filter', 'send', 'morph', 'invert',
  'shape', 'smooth', 'retrig', 'pitch', 'pan', null, 'fm', 'lock',
];

export function defaultLfo(): LfoState {
  return { rate: LFO_PARAMS.rate.defaultValue, shape: 0, morph: 0, fm: 0, vol: 0, pitch: 0, filter: 0, pan: 0, phase: 0, smooth: 0, fade: 0, retrig: 0, send: 0, invert: 0, lock: 0 };
}
