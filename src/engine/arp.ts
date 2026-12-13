/**
 * ARP: a track setting (any track type, not part of its sound). While a note is held, its
 * chord tones (CHORD / NOTES), or with SOURCE a pattern of the track (A-H), are played in
 * turn at RATE. The ARP key (and the view's ON switch) turns it on / off for a track; MODE OFF
 * (the default) keeps it silent even when on.
 *
 * SOURCE A-H plays that pattern's steps, one an ARP step, moved in the track's key from ROOT
 * (the note it plays as written from) to the note held: hold ROOT's note and it plays as
 * written, a key two scale steps up plays it two scale steps up. A new key while it runs (held
 * legato, or latched) moves it without restarting it. LATCH keeps it playing after the key is
 * let go (until LATCH is switched off, a REST or STOP). GATE = how long each note lasts of its
 * step, ACCENT = every n-th note accented, the rhythm (`steps`, the strip with STRIP in the ARP
 * view) = which of 16 ARP steps play (the notes move on only on those).
 */
import { choice, type ParamSpec } from './params';

/**
 * How the held chord (over ARP OCT octaves) is stepped through. CASCADE goes up (or down) in
 * overlapping skips: 1 5 3 7 5 9 ... (or from the top: 11 7 9 5 7 3 ...). UP/DN turns on the
 * top and bottom notes (1 2 3 2 1), UP&DN plays them twice (1 2 3 3 2 1).
 */
export const ARP_MODES = ['OFF', 'UP', 'DOWN', 'UP/DN', 'CASC UP', 'CASC DN', 'RANDOM', 'UP&DN'] as const;
/** ARP speeds in 16th steps. */
export const ARP_RATES = [
  { name: '1/4', steps: 4 }, { name: '1/8', steps: 2 }, { name: '1/8T', steps: 4 / 3 },
  { name: '1/16', steps: 1 }, { name: '1/16T', steps: 2 / 3 }, { name: '1/32', steps: 0.5 },
] as const;
/** SOURCE: the chord, or a pattern of the track. */
export const ARP_SOURCES = ['CHORD', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const ROOT_NOTES = Array.from({ length: 128 }, (_, n) => `${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`);
/** Every rhythm step plays. */
const ARP_ALL_STEPS = 0xffff;

export type ArpId = 'on' | 'mode' | 'rate' | 'oct' | 'gate' | 'accent' | 'src' | 'root' | 'latch' | 'steps';

/** The ARP view's knobs and switches (values are option indices; GATE in %). */
export const ARP_PARAMS: readonly ParamSpec[] = [
  choice('mode', 'ARP MODE', ARP_MODES),
  choice('rate', 'ARP RATE', ARP_RATES.map((r) => r.name), 3),
  choice('oct', 'ARP OCT', ['1 OCT', '2 OCT', '3 OCT']),
  { id: 'gate', name: 'ARP GATE', min: 5, max: 100, defaultValue: 100, unit: '%', curve: 'linear', decimals: 0 },
  choice('accent', 'ACCENT', ['OFF', 'EVERY 2', 'EVERY 3', 'EVERY 4', 'EVERY 5', 'EVERY 6', 'EVERY 7', 'EVERY 8']),
  choice('src', 'SOURCE', ARP_SOURCES),
  choice('root', 'ROOT', ROOT_NOTES, 45),
  { id: 'on', name: 'ARP', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear', options: ['OFF', 'ON'], switch: true },
  { id: 'latch', name: 'LATCH', min: 0, max: 1, defaultValue: 0, unit: '', curve: 'linear', options: ['OFF', 'ON'], switch: true },
];

/** The ARP view, 2 x 8 (top row then bottom): MODE / OCT, RATE / GATE, ACCENT, SOURCE / ROOT, PRESET, ON / LATCH. */
export const ARP_LAYOUT: readonly (ArpId | 'preset' | null)[] = [
  'mode', 'rate', 'accent', 'src', null, null, 'preset', 'on',
  'oct', 'gate', null, 'root', null, null, null, 'latch',
];

export interface ArpState {
  on: boolean;
  mode: number;
  rate: number;
  oct: number;
  gate: number; // % of a step
  accent: number; // 0 = off, n = every (n + 1)-th note
  src: number; // 0 = CHORD, 1-8 = pattern A-H
  root: number; // the note SOURCE's pattern plays as written from
  latch: number; // 0 / 1
  steps: number; // the rhythm: bit i = ARP step i of 16 plays
  preset: number; // the PRESET last loaded (0 = none; shown on its knob)
}

export function defaultArp(): ArpState {
  return { on: false, mode: 0, rate: 3, oct: 0, gate: 100, accent: 0, src: 0, root: 45, latch: 0, steps: ARP_ALL_STEPS, preset: 0 };
}

/** ARP presets: MODE, RATE, OCT, GATE, ACCENT and the rhythm (SOURCE, ROOT, LATCH and ON stay). */
export const ARP_PRESETS: readonly { name: string; set: Partial<ArpState> }[] = [
  { name: '-', set: {} },
  { name: 'CLASSIC', set: { mode: 1, rate: 3, oct: 0, gate: 100, accent: 0, steps: ARP_ALL_STEPS } },
  { name: 'TRANCE', set: { mode: 1, rate: 3, oct: 1, gate: 40, accent: 3, steps: ARP_ALL_STEPS } },
  { name: 'BOUNCE', set: { mode: 7, rate: 1, oct: 1, gate: 60, accent: 1, steps: ARP_ALL_STEPS } },
  { name: 'RAIN', set: { mode: 2, rate: 4, oct: 2, gate: 30, accent: 2, steps: ARP_ALL_STEPS } },
  { name: 'CASCADE', set: { mode: 4, rate: 3, oct: 1, gate: 70, accent: 2, steps: ARP_ALL_STEPS } },
  { name: 'OFFBEAT', set: { mode: 1, rate: 3, oct: 0, gate: 50, accent: 0, steps: 0xaaaa } },
  { name: 'GALLOP', set: { mode: 3, rate: 3, oct: 1, gate: 50, accent: 0, steps: 0xdddd } },
  { name: 'SCATTER', set: { mode: 6, rate: 3, oct: 1, gate: 50, accent: 2, steps: 0xb6db } },
];
export const ARP_PRESET_SPEC = choice('preset', 'ARP PRESET', ARP_PRESETS.map((p) => p.name));
