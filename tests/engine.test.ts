import { CHORD_NAMES as CHORD_LIST, chordVoicing } from '../src/engine/chords';
import { dynVelocity } from '../src/engine/mixParams';
import { describe, expect, it } from 'vitest';
import { Engine, type RecordedMsg } from './rustEngine';
import { BASS_FIXED, Drum, FxBus, Instrument, LEAD_FIXED, Limiter, PAD_FIXED, PLUCK_FIXED, Synth, TrackCut } from './rustParts';
import { formatValue, toNorm, toValue } from '../src/engine/params';
import { GLOBAL_PARAMS, MIX_PARAMS } from '../src/engine/mixParams';
import { DYNAMIC_VELOCITY, METERS, NUM_PATTERNS, stepPlays, editPattern, emptyPattern, initPatterns, lockProject, patchOf, type ChannelState, type Project, type SoundKind } from '../src/engine/project';
import { fromStored, toStored } from '../src/engine/projectFile';
import { applyPreset, createDefaultProject, createStartProject } from '../src/engine/defaultProject';
import { CHORDS } from '../src/engine/chords';
import { defaultSound, INSTRUMENTS, isDrum, LIVE_MACROS, SOUND_KINDS, liveContribution, liveTargets, macroAnchor, presetSound } from '../src/instruments/registry';
import { HAT_PARAMS, KICK_PARAMS, PERC_PARAMS, SNARE_PARAMS } from '../src/instruments/drumSpecs';
import { PAD_PARAMS, LEAD_PARAMS, stackIndex } from '../src/instruments/synthSpecs';
import { gatedLoudness } from '../tools/lab/loudness';

/** The master limiter's ceiling (-1 dBFS; the engine's fx/limiter.rs). */
const CEILING = Math.pow(10, -1 / 20);
import { defaultLfo, LFO_RATES } from '../src/engine/lfo';

/** An LFO rate's index by name. */
const RATE = (name: string) => LFO_RATES.findIndex((r) => r.name === name);
import { HALF_STEPS, MACROS, RATIO_STEPS, anchorPosition, macroIds, macroSound } from '../src/instruments/macros';
import { applyTrim, deriveTrims, hiddenSound, trimFor } from '../src/instruments/trims';
import { paramSpec } from '../src/instruments/registry';
import { linkedParams, pageParams, soundGroups, stepsOnStrip } from '../src/instruments/registry';
import { BUSES, BUS_LAYOUT, FREE_RATE, FX_BANK, altSpec, FX_DELAY_TIMES, FX_FAMILIES, busKnob, busParam, controlNorm, defaultBus, fxType, typeNorm, typeSpec } from '../src/fx/buses';

const SR = 48000;
/** A note's frequency (A4 = 440 Hz). */
const midiToHz = (n: number) => 440 * Math.pow(2, (n - 69) / 12);
/** A type's instrument on its own (the Rust engine's), as the engine makes it. */
const create = (entry: (typeof INSTRUMENTS)[SoundKind]) => new Instrument(SOUND_KINDS.find((k) => INSTRUMENTS[k] === entry)!, SR);
const BLOCK = 128;

const primed = new WeakSet<Engine>();

/**
 * Render from where the engine is. The first render of an engine first drops the master
 * limiter's look-ahead, so frame 0 of the result is musical time 0.
 */
function render(engine: Engine, seconds: number): { l: Float32Array; r: Float32Array } {
  if (!primed.has(engine)) {
    primed.add(engine);
    const n = engine.latency;
    engine.process(new Float32Array(n), new Float32Array(n), n);
  }
  const total = Math.floor((seconds * SR) / BLOCK) * BLOCK;
  const l = new Float32Array(total);
  const r = new Float32Array(total);
  for (let off = 0; off < total; off += BLOCK) {
    engine.process(l.subarray(off, off + BLOCK), r.subarray(off, off + BLOCK), BLOCK);
  }
  return { l, r };
}

function stats(buf: Float32Array) {
  let peak = 0;
  let nan = false;
  for (const v of buf) {
    if (!Number.isFinite(v)) nan = true;
    peak = Math.max(peak, Math.abs(v));
  }
  return { peak, nan };
}

/** Sample indices where sound starts after at least `gap` quiet samples. */
function onsets(buf: Float32Array, threshold = 0.005, gap = 1000): number[] {
  const out: number[] = [];
  let quiet = gap;
  for (let i = 0; i < buf.length; i++) {
    if (Math.abs(buf[i]) > threshold) {
      if (quiet >= gap) out.push(i);
      quiet = 0;
    } else quiet++;
  }
  return out;
}

/** A project with only a short kick on channel 0, steps as given. */
function kickProject(steps: number[], opts: { length?: number; bpm?: number; swing?: number } = {}): Project {
  const p = createDefaultProject();
  p.bpm = opts.bpm ?? 120; // 6000 frames per 16th at 48 kHz
  p.swing = opts.swing ?? 50;
  p.channels.forEach((c) => {
    c.patterns = c.patterns.map(() => emptyPattern());
  });
  const kick = p.channels[0];
  kick.sounds.kick = { ...presetSound('kick', 0), t_decay: 0.05, c_level: 0 };
  kick.patterns[0].length = opts.length ?? 16;
  for (const s of steps) kick.patterns[0].steps[s].active = true;
  return p;
}

/** A free slot's settings: its TYPE by name, its VOLUME, its two controls in real units (absent: the effect's defaults). */
function slot(n: number, type: string, vol: number, a?: number, b?: number): Record<string, number> {
  const family = FX_BANK[fxType(type)].family;
  return { [`s${n}_vol`]: vol, [`s${n}_type`]: fxType(type), [`s${n}_a`]: controlNorm(family, 'a', a), [`s${n}_b`]: controlNorm(family, 'b', b) };
}

/** A track that feeds no effect (its four levels at 0). */
function noFx(c: ChannelState): void {
  c.lvl1 = c.lvl2 = c.lvl3 = c.lvl4 = 0;
}

/** Bus k with every effect off (VOLUME 0, no ducking, no cuts), then `on` on top. */
function onlyBus(p: Project, k: number, on: Record<string, number>): void {
  const b = defaultBus(k);
  for (const id in b) if (id.endsWith('_vol') || id === 'tone_duck') b[id] = 0;
  if ('tone_low' in b) { b.tone_low = 20; b.tone_high = 20000; }
  p.buses[k] = { ...b, ...on };
}

const TIME = (name: string) => FX_DELAY_TIMES.findIndex((d) => d.name === name);

function engineWith(p: Project): Engine {
  const e = new Engine(SR);
  e.handleMessage({ type: 'loadProject', project: p });
  return e;
}

/**
 * Loudness of one default hit (synths: a half-second note) on track ch with this sound: the
 * sound lab's gated measure (K-weighted, the 10 ms slices within 20 dB of the loudest), dB.
 */
function loudness(ch: number, kind: SoundKind, sound: Record<string, number>): number {
  const p = createDefaultProject();
  p.bpm = 120;
  p.master = 0.2; // under the limiter
  p.channels.forEach((c, n) => { c.patterns = c.patterns.map(() => emptyPattern(c.patterns[0].steps[0].note)); c.mute = n !== ch; });
  applyPreset(p.channels[ch], kind, 0);
  p.channels[ch].sounds[kind] = { ...sound };
  const pat = p.channels[ch].patterns[0];
  pat.length = 64;
  Object.assign(pat.steps[0], { active: true, gate: INSTRUMENTS[kind].drum ? 1 : 4 });
  const e = engineWith(p);
  e.handleMessage({ type: 'transport', playing: true });
  const { l, r } = render(e, 1.5);
  return gatedLoudness(l, r);
}

const near = (actual: number[], expected: number[], tol = 4) => {
  expect(actual.length).toBe(expected.length);
  actual.forEach((a, i) => expect(Math.abs(a - expected[i])).toBeLessThanOrEqual(tol));
};

describe('params', () => {
  it('round-trips normalised values for every instrument, mix and global param', () => {
    const all = [...Object.values(INSTRUMENTS).flatMap((i) => i.params), ...MIX_PARAMS, ...GLOBAL_PARAMS];
    for (const spec of all) {
      const points = spec.options ? spec.options.map((_, i) => i / (spec.options!.length - 1)) : [0, 0.25, 0.5, 1];
      for (const n of points) expect(toNorm(spec, toValue(spec, n))).toBeCloseTo(n, 9);
      expect(spec.defaultValue).toBeGreaterThanOrEqual(spec.min);
      expect(spec.defaultValue).toBeLessThanOrEqual(spec.max);
    }
  });
});

describe('instruments', () => {
  for (const [kind, entry] of Object.entries(INSTRUMENTS)) {
    for (const [pi, preset] of entry.presets.entries()) {
      it(`${kind} ${preset.name}: sounds, stays finite and bounded, then dies away`, () => {
        const inst = create(entry);
        const sound = presetSound(kind as keyof typeof INSTRUMENTS, pi);
        for (const id in sound) inst.setParam(id, sound[id]);
        const l = new Float32Array(SR * 5);
        const r = new Float32Array(SR * 5);
        inst.noteOn(48, 1, 48, false);
        inst.render(l, r, 0, SR / 4);
        inst.noteOff(48);
        inst.render(l, r, SR / 4, l.length);
        const head = stats(l.subarray(0, SR / 4));
        const tail = stats(l.subarray(l.length - SR / 10));
        expect(head.nan).toBe(false);
        expect(head.peak).toBeGreaterThan(0.05);
        expect(head.peak).toBeLessThan(2);
        expect(tail.peak).toBeLessThan(0.001);
      });
    }
  }

  it('each type has a 16-knob SOUND page of its own params; coarse params are discrete; presets use real params', () => {
    for (const entry of Object.values(INSTRUMENTS)) {
      expect(entry.layout).toHaveLength(16);
      for (const id of entry.layout) expect(id === null || id.includes(':') || entry.params.some((p) => p.id === id), String(id)).toBe(true); // null = an empty knob
      for (const p of entry.params) if (p.options) expect(p.coarse).toBe(true);
      for (const preset of entry.presets) {
        for (const id in preset.values) expect(entry.params.some((p) => p.id === id)).toBe(true);
      }
    }
  });

  it('sound page (2026-11 rework): the sound on the main layer, the rest of the design then the effects on ALT', () => {
    const name = (id: string | null) => id ?? '-';
    const rows = (l: readonly (string | null)[]) => [l.slice(0, 8).map(name), l.slice(8).map(name)];
    const main = (k: SoundKind) => rows(INSTRUMENTS[k].layout);
    const alt = (k: SoundKind) => rows(INSTRUMENTS[k].funcLayout);
    expect(main('kick')).toEqual([
      ['timbre', 't_attack', 'c_attack', 't_pitch', 'c_reso', 'air', 't_sweep', 'rolldiv'],
      ['intensity', 't_decay', 'c_len', 'c_tone', 'c_noise', 'airsize', 't_stime', 'balance'],
    ]);
    expect(main('snare')[0].slice(5, 8)).toEqual(['air', 'c_level', 'rolldiv']);
    expect(main('hat')[0].slice(5, 7)).toEqual(['air', 'c_reso']);
    expect(main('perc')[1].slice(4, 7)).toEqual(['t_stime', 'hairsize', 'c_noise']); // AIR (v95; natural room v96)
    expect(main('bass')).toEqual([
      ['timbre', 'attack', 'fmattack', 'fm', 'fattack', 'fenv', 'unison', 'glide'],
      ['intensity', 'decay', 'fmdecay', 'reso', 'fdecay', 'cutoff', 'detune', 'sub'],
    ]);
    expect(main('lead')[1][7]).toBe('bend');
    expect(main('pad')).toEqual([
      ['timbre', 'attack', 'track:chord', 'fm', 'fattack', 'fenv', 'unison', 'glide'],
      ['intensity', 'release', 'track:notes', 'reso', 'fdecay', 'cutoff', 'detune', '-'],
    ]);
    expect(main('pluck')[1][1]).toBe('sustain');
    // ALT on every type: PRESET / ACC/GHOST, LIVE 1-4 on 5 / 6, DRIVE (7 top), CRUSH's BITS / SAMPLES (8).
    for (const k of SOUND_KINDS) {
      const [t, b] = alt(k);
      expect([t[0], b[0], t[4], b[4], t[5], b[5], t[6], t[7], b[7]], k).toEqual(['track:preset', 'mix:dyn', 'track:live1', 'track:live2', 'track:live3', 'track:live4', 'drive', 'bits', 'crush']);
      expect([...INSTRUMENTS[k].layout, ...INSTRUMENTS[k].funcLayout], k).not.toContain('midfreq'); // on MIX > ALT
    }
    expect(alt('bass')).toEqual([
      ['track:preset', 'sustain', 'duck', 'fmpair', 'track:live1', 'track:live3', 'drive', 'bits'],
      ['mix:dyn', 'release', 'duckrel', '-', 'track:live2', 'track:live4', '-', 'crush'],
    ]);
    expect(alt('lead')[1].slice(1, 7)).toEqual(['release', 'vibrate', 'vibdelay', 'track:live2', 'track:live4', 'bendtime']);
    expect(alt('pad')[0].slice(1, 4)).toEqual(['decay', 'attack2', 'fmattack']);
    expect(alt('pad')[1][6]).toBe('lowcut');
    expect(alt('pluck')[1][6]).toBe('-'); // its delay went (v93)
    expect(alt('snare')[0][1]).toBe('t_sweep');
    expect(alt('hat')[0][3]).toBe('h_focus');
    // Every parameter a knob had before has one still (MID FREQ on MIX > ALT).
    for (const k of SOUND_KINDS) expect(pageParams(k).has('midfreq'), k).toBe(true);
    expect(soundGroups('bass', false).map((g) => [g.from, g.to])).toEqual([[1, 1], [2, 3], [4, 6], [7, 8]]);
    expect(soundGroups('kick', true).map((g) => [g.from, g.to])).toEqual([[1, 1], [2, 4], [5, 6], [7, 8]]);
    // PLUCK (v78): no ARP.
    expect(INSTRUMENTS.pluck.params.some((p) => p.id.startsWith('arp'))).toBe(false);
    expect(linkedParams('pad', 'attack')).toEqual(['attack2']);
    expect(paramSpec('pad', 'detune')!.max).toBe(2); // half the others' range (chords)
  });

  it('drum crush and drive keep the output bounded', () => {
    const d = new Drum(SR, SNARE_PARAMS);
    const sound = presetSound('snare', INSTRUMENTS.snare.presets.findIndex((p) => p.name === 'INDUSTRIAL'));
    for (const id in sound) d.setParam(id, sound[id]);
    d.setParam('drive', 30);
    d.setParam('crush', 1);
    const l = new Float32Array(SR);
    d.noteOn(33, 1, 33);
    d.render(l, new Float32Array(SR), 0, SR);
    const st = stats(l);
    expect(st.nan).toBe(false);
    expect(st.peak).toBeLessThanOrEqual(1.01);
  });

  it('synth plays several voices at once (for chords)', () => {
    const one = new Synth(SR, PAD_PARAMS, PAD_FIXED);
    const four = new Synth(SR, PAD_PARAMS, PAD_FIXED);
    for (const s of [one, four]) { s.setParam('attack', 0.001); s.setParam('sustain', 1); s.setParam('level', 0.3); }
    one.noteOn(48, 1, 48);
    for (const n of CHORDS[1].intervals) four.noteOn(48 + n, 1, 48);
    const energy = (s: Synth) => {
      const l = new Float32Array(SR / 4);
      s.render(l, new Float32Array(SR / 4), 0, l.length);
      return l.reduce((a, v) => a + v * v, 0);
    };
    expect(energy(four)).toBeGreaterThan(energy(one) * 2);
  });
});

describe('sequencer', () => {
  it('is silent until play is pressed', () => {
    const e = engineWith(createDefaultProject());
    expect(stats(render(e, 0.3).l).peak).toBe(0);
  });

  it('fires steps sample-accurately at the tempo', () => {
    const e = engineWith(kickProject([0, 4, 8, 12]));
    e.handleMessage({ type: 'transport', playing: true });
    // 120 BPM: a quarter note is 24000 frames.
    near(onsets(render(e, 2.1).l), [0, 24000, 48000, 72000, 96000]);
  });

  it('loops each channel at its own length (polymeter)', () => {
    const e = engineWith(kickProject([0], { length: 3 }));
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.8).l), [0, 18000, 36000]);
  });

  it('a tied drum hit strikes again on every step it is tied over; a REST ends it', () => {
    const p = kickProject([0, 8]);
    p.channels[0].patterns[0].steps[0].gate = 4;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 1.1).l), [0, 6000, 12000, 18000, 48000]);
    const q = kickProject([0]);
    q.channels[0].patterns[0].steps[0].gate = 4;
    q.channels[0].patterns[0].steps[2].rest = true;
    const f = engineWith(q);
    f.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(f, 0.5).l), [0, 6000]);
  });

  it('TIME changed while playing takes over at the next bar line, where the loop would be at the new speed', () => {
    const e = engineWith(kickProject([0, 4, 8, 12]));
    e.handleMessage({ type: 'transport', playing: true });
    const a = render(e, 0.5).l; // mid-bar (a bar = 96000 frames)
    e.handleMessage({ type: 'setPatternSpeed', channel: 0, pattern: 0, speed: 'double' });
    const b = render(e, 2.1).l;
    const all = new Float32Array(a.length + b.length);
    all.set(a);
    all.set(b, a.length);
    // Normal to the bar line (every 24000), then X2 (every 12000) from 96000.
    near(onsets(all), [0, 24000, 48000, 72000, 96000, 108000, 120000]);
    // A /2 pattern (2 bars) back to normal in its first bar: at the bar line its second bar would
    // start, so the normal loop starts there on step 1 (a hit), not on step 9.
    const p = kickProject([0]);
    p.channels[0].patterns[0].speed = 'half';
    const f = engineWith(p);
    f.handleMessage({ type: 'transport', playing: true });
    const c = render(f, 0.5).l;
    f.handleMessage({ type: 'setPatternSpeed', channel: 0, pattern: 0, speed: 'normal' });
    const d = render(f, 2.1).l;
    const both = new Float32Array(c.length + d.length);
    both.set(c);
    both.set(d, c.length);
    near(onsets(both), [0, 96000]);
  });

  it('applies swing to the off-beat 16ths', () => {
    const e = engineWith(kickProject([1], { swing: 75 }));
    e.handleMessage({ type: 'transport', playing: true });
    // Step 1 starts after a lengthened step 0: 6000 * 1.5.
    near(onsets(render(e, 0.5).l), [9000]);
  });

  describe('PLAY from a bar', () => {
    /** Tracks 1-4 at 64 / 48 / 32 / 24 steps (track 1's speed as given), steps after the first one fires. */
    function startFrom(channel: number, step: number, speed?: 'half' | 'double'): number[] {
      const p = kickProject([]);
      [64, 48, 32, 24].forEach((len, ch) => { p.channels[ch].patterns[0].length = len; });
      if (speed) p.channels[0].patterns[0].speed = speed;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true, fromChannel: channel, fromStep: step });
      render(e, 0.01);
      return Array.from(e.currentStep.slice(0, 4));
    }

    it('starts every track where it would be at that bar of the selected track', () => {
      expect(startFrom(0, 32)).toEqual([32, 32, 0, 8]); // bar 3
      expect(startFrom(0, 48)).toEqual([48, 0, 16, 0]); // bar 4
      expect(startFrom(2, 16)).toEqual([16, 16, 16, 16]);
      expect(startFrom(0, 0)).toEqual([0, 0, 0, 0]);
    });

    it('counts the selected track\'s bars at its own speed', () => {
      // Half time: its bar 3 is master bar 5 (64 steps in).
      expect(startFrom(0, 32, 'half')).toEqual([32, 16, 0, 16]);
      // Double time: its bar 2 is half way through master bar 1.
      expect(startFrom(0, 16, 'double')).toEqual([16, 8, 8, 8]);
    });

    it('plays the bar\'s first hit at once', () => {
      const e = engineWith(kickProject([2, 32], { length: 64 }));
      e.handleMessage({ type: 'transport', playing: true, fromChannel: 0, fromStep: 32 });
      near(onsets(render(e, 0.5).l), [0]);
    });
  });

  it('RING (per track) scales how long RING steps ring; x1 = as before, kept in saves', () => {
    const ringTail = (scale?: number) => {
      const p = kickProject([0]);
      p.channels[0].patterns[0].steps[0].ring = true;
      if (scale !== undefined) p.channels[0].ringLength = scale;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 1).l.subarray(20000, 30000)).peak;
    };
    expect(ringTail(1)).toBe(ringTail());
    expect(ringTail(2)).toBeGreaterThan(ringTail(1) * 2);
    expect(ringTail(0.5)).toBeLessThan(ringTail(1) * 0.5);
    const p = createDefaultProject();
    p.channels[1].ringLength = 2.5;
    expect(fromStored(toStored(p))?.channels[1].ringLength).toBe(2.5);
    expect(fromStored({ ...toStored(p), channels: toStored(p).channels.map((c) => ({ ...c, ringLength: undefined })) })?.channels[1].ringLength).toBe(1);
  });

  it('SONG from a bar inside a row: every track where it would be by then', () => {
    const p = kickProject([0, 16, 32]);
    p.channels[0].patterns[0].length = 48;
    p.song = { rows: [{ bars: 2, patterns: [0, -1, -1, -1, -1, -1, -1, -1] }, { bars: 4, patterns: [0, -1, -1, -1, -1, -1, -1, -1] }] };
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 1, fromBar: 2 });
    render(e, 0.01);
    expect(e.songRow).toBe(1);
    expect(e.songBar).toBe(2);
    expect(e.currentStep[0]).toBe(32); // the row restarts its pattern: bar 3 = step 32
  });

  it('SONG automation: a lane glides between locked steps, holds after the last, lets go on stop', () => {
    const p = kickProject([0]);
    p.channels[0].volume = 0.8;
    p.song = { rows: [{ bars: 4, patterns: [0, -1, -1, -1, -1, -1, -1, -1] }], auto: { 'm:0:volume': [[0, 0], [32, 1]] } };
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 0 });
    const out = render(e, 8).l; // 4 bars at 120 BPM
    const bar = 96000;
    const peak = (b: number) => stats(out.subarray(b * bar, b * bar + 4000)).peak;
    expect(peak(0)).toBeLessThan(peak(1) * 0.1); // VOLUME 0 at the first lock
    expect(peak(1)).toBeLessThan(peak(2) * 0.8); // half way up the glide
    expect(peak(3)).toBeCloseTo(peak(2), 2); // held after the last lock
    e.handleMessage({ type: 'transport', playing: false });
    render(e, 0.2); // the volume glides back to the track's own
    e.handleMessage({ type: 'transport', playing: true }); // the patterns: VOLUME as set again
    const plain = render(e, 0.2).l;
    const ref = engineWith(kickProject([0]));
    ref.handleMessage({ type: 'loadProject', project: { ...kickProject([0]), channels: kickProject([0]).channels.map((c, i) => (i === 0 ? { ...c, volume: 0.8 } : c)) } });
    ref.handleMessage({ type: 'transport', playing: true });
    expect(stats(plain.subarray(0, 4000)).peak).toBeCloseTo(stats(render(ref, 0.2).l.subarray(0, 4000)).peak, 3);
  });

  it('SONG automation is kept in saves', () => {
    const p = createDefaultProject();
    p.song = { rows: [{ bars: 2, patterns: [0, 0, 0, 0, 0, 0, 0, 0] }], auto: { 's:4:cutoff': [[3, 500], [0, 200]], 'x:bad': [[1, 1]] } };
    expect(fromStored(toStored(p))!.song.auto).toEqual({ 's:4:cutoff': [[0, 200], [3, 500]] });
  });

  describe('METRONOME and COUNT-IN', () => {
    it('clicks on every beat while playing, louder on the bar', () => {
      const e = engineWith(kickProject([]));
      e.handleMessage({ type: 'setClick', on: true, level: 1 });
      e.handleMessage({ type: 'transport', playing: true });
      const out = render(e, 2.1).l;
      near(onsets(out), [0, 24000, 48000, 72000, 96000]);
      expect(stats(out.subarray(0, 2000)).peak).toBeGreaterThan(stats(out.subarray(24000, 26000)).peak);
    });

    it('clicks on the time signature\'s beats (7/8: 4 + 3 + 4 + 3)', () => {
      const p = kickProject([]);
      p.meter = 4;
      const e = engineWith(p);
      e.handleMessage({ type: 'setClick', on: true, level: 1 });
      e.handleMessage({ type: 'transport', playing: true });
      near(onsets(render(e, 1.7).l), [0, 24000, 42000, 66000]);
    });

    it('COUNT-IN: a bar of clicks, then the music from its first step', () => {
      const e = engineWith(kickProject([0]));
      e.handleMessage({ type: 'setClick', on: false, level: 0 });
      e.handleMessage({ type: 'transport', playing: true, countIn: 1 });
      expect(e.countBeats).toBe(4);
      near(onsets(render(e, 2.1).l), [96000]);
      expect(e.countBeats).toBe(0);
    });

    it('COUNT-IN: keys played during it sound but are not recorded', () => {
      const e = engineWith(kickProject([]));
      const got: RecordedMsg[] = [];
      e.onRecorded = (m) => got.push(m);
      e.handleMessage({ type: 'transport', playing: true, countIn: 1 });
      render(e, 0.5);
      e.handleMessage({ type: 'recordNote', channel: 0, note: 36, velocity: 0.8, accent: false });
      render(e, 0.1);
      expect(got).toEqual([]);
    });
  });

  it('switches pattern at the end of the loop, not immediately', () => {
    const p = kickProject([0]);
    p.channels[0].patterns[1].steps[2].active = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const first = render(e, 0.5).l; // 24000 frames: inside the first loop
    e.handleMessage({ type: 'selectPattern', channel: 0, pattern: 1, immediate: false });
    const rest = render(e, 2.0).l;
    near(onsets(first), [0]);
    // Loop ends at 96000; pattern B's step 2 is 12000 later. Offsets are relative to `rest`.
    near(onsets(rest), [96000 + 12000 - first.length]);
  });

  /** Track 1: A = a 1-bar loop hit on step 0, B = step 2; track 2 (a second short kick): A = 2 bars, silent, B = step 4. */
  const twoTracks = () => {
    const p = kickProject([0]);
    p.channels[0].patterns[1].steps[2].active = true;
    const c = p.channels[1];
    c.instrument = 'kick';
    c.sounds.kick = { ...p.channels[0].sounds.kick! };
    c.patterns[0].length = 32;
    c.patterns[1].steps[4].active = true;
    return p;
  };

  it('A-D on several tracks: they all switch at the loop end of the one that ends last', () => {
    const e = engineWith(twoTracks());
    e.handleMessage({ type: 'transport', playing: true });
    const first = render(e, 0.5).l;
    e.handleMessage({ type: 'switchPatterns', channels: [0, 1], pattern: 1, quick: false });
    const rest = render(e, 4.5).l;
    near(onsets(first), [0]);
    // Track 1 plays A again at 96000 (its own loop end) and both switch at 192000 (track 2's).
    near(onsets(rest), [96000, 192000 + 12000, 192000 + 24000].map((x) => x - first.length));
  });

  it('FUNC + A-D (quick): the tracks switch together at the next bar line', () => {
    const e = engineWith(twoTracks());
    e.handleMessage({ type: 'transport', playing: true });
    const first = render(e, 0.5).l;
    e.handleMessage({ type: 'switchPatterns', channels: [0, 1], pattern: 1, quick: true });
    const rest = render(e, 2.5).l;
    near(onsets(rest), [96000 + 12000, 96000 + 24000].map((x) => x - first.length));
  });

  it('a held note changing dynamic (slide ghost -> accent) moves its level smoothly', () => {
    const p = kickProject([]);
    const c = p.channels[4];
    c.sounds.bass = { ...c.sounds.bass!, drive: 1, crush: 0 };
    const a = c.patterns[0].steps[0];
    Object.assign(a, { active: true, note: 45, slide: true, velocity: DYNAMIC_VELOCITY.ghost });
    Object.assign(c.patterns[0].steps[1], { active: true, note: 45, accent: true, velocity: DYNAMIC_VELOCITY.accent });
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const { l } = render(e, 0.25);
    // The biggest sample-to-sample step around the change vs. just before it.
    const jump = (from: number, to: number) => {
      let m = 0;
      for (let i = from + 1; i < to; i++) m = Math.max(m, Math.abs(l[i] - l[i - 1]));
      return m;
    };
    expect(jump(6000, 6200)).toBeLessThan(jump(5000, 5990) * 2.5);
  });

  it('CRUSH lowers the sample rate smoothly (no jump at a whole-sample hold)', () => {
    const hat = (crush: number) => {
      const p = kickProject([]);
      p.channels[2].sounds.hat = { ...p.channels[2].sounds.hat!, crush };
      p.channels[2].patterns[0].steps[0].active = true;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 0.1).l;
    };
    const clean = hat(0);
    const err = (c: number) => {
      const x = hat(c);
      let d = 0, n = 0;
      for (let i = 0; i < x.length; i++) { d += (x[i] - clean[i]) ** 2; n += clean[i] ** 2; }
      return Math.sqrt(d / n);
    };
    const errs = [0.17, 0.19, 0.2, 0.21, 0.23].map(err);
    for (let i = 1; i < errs.length; i++) expect(errs[i] / errs[i - 1]).toBeLessThan(1.6);
  });

  describe('pattern patches', () => {
    const specs = INSTRUMENTS.bass.params;
    const slot = (id: string) => specs.findIndex((q) => q.id === id);
    const coarse = specs.find((q) => q.coarse || q.options)!;
    const base = (e: Engine, id: string) => e.baseValue(4, slot(id));
    /** BASS (track 5): pattern A cutoff 200 Hz, pattern B 2 kHz and another coarse setting. */
    const setup = () => {
      const p = kickProject([0]);
      const c = p.channels[4];
      c.sounds.bass = { ...c.sounds.bass!, cutoff: 200 };
      p.channels.forEach(initPatterns);
      c.patterns[1].patch = { sound: { ...c.sounds.bass, cutoff: 2000, [coarse.id]: coarse.max === c.sounds.bass[coarse.id] ? coarse.min : coarse.max }, trims: {} };
      return { p, e: engineWith(p), b: c.patterns[1].patch.sound };
    };

    it('glides from the switch to the loop end, coarse settings at the loop end', () => {
      const { e, b } = setup();
      const a = base(e, coarse.id);
      e.handleMessage({ type: 'transport', playing: true });
      render(e, 0.5); // 24000 of the 96000-frame loop
      e.handleMessage({ type: 'selectPattern', channel: 4, pattern: 1, immediate: false });
      render(e, 0.5); // a third of the way to the loop end
      const n = toNorm(specs[slot('cutoff')], base(e, 'cutoff'));
      const from = toNorm(specs[slot('cutoff')], 200);
      const to = toNorm(specs[slot('cutoff')], 2000);
      expect((n - from) / (to - from)).toBeGreaterThan(0.25);
      expect((n - from) / (to - from)).toBeLessThan(0.42);
      expect(base(e, coarse.id)).toBe(a);
      render(e, 1.1); // past the loop end
      expect(base(e, 'cutoff')).toBeCloseTo(2000, 3);
      expect(base(e, coarse.id)).toBe(b[coarse.id]);
    });

    it('glides back when the switch is cancelled', () => {
      const { e } = setup();
      e.handleMessage({ type: 'transport', playing: true });
      render(e, 0.25);
      e.handleMessage({ type: 'selectPattern', channel: 4, pattern: 1, immediate: false });
      render(e, 1);
      expect(base(e, 'cutoff')).toBeGreaterThan(300);
      e.handleMessage({ type: 'selectPattern', channel: 4, pattern: 0, immediate: false });
      render(e, 0.5);
      expect(base(e, 'cutoff')).toBeCloseTo(200, 3);
      render(e, 1.5); // the loop end passes: still pattern A
      expect(base(e, 'cutoff')).toBeCloseTo(200, 3);
    });

    it('switches at once when stopped, and edits only the pattern they name', () => {
      const { e } = setup();
      e.handleMessage({ type: 'setSound', channel: 4, pattern: 1, id: 'cutoff', value: 3000 });
      expect(base(e, 'cutoff')).toBeCloseTo(200, 3);
      e.handleMessage({ type: 'selectPattern', channel: 4, pattern: 1, immediate: false });
      expect(base(e, 'cutoff')).toBeCloseTo(3000, 3);
    });

    it('glides a song row change over the row\'s last bar', () => {
      const { e } = setup();
      e.handleMessage({ type: 'setSong', song: { rows: [{ bars: 2, patterns: [0, 0, 0, 0, 0, 0, 0, 0] }, { bars: 2, patterns: [0, 0, 0, 0, 1, 0, 0, 0] }] } });
      e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 0 });
      render(e, 2.1); // into bar 2 (the last of row 1)
      const mid = base(e, 'cutoff');
      expect(mid).toBeGreaterThan(200);
      expect(mid).toBeLessThan(2000);
      render(e, 2); // row 2
      expect(base(e, 'cutoff')).toBeCloseTo(2000, 3);
    });

    /** Song: two bars of A, then B coming in as `entry` says. */
    const songInto = (entry: Record<string, number>) => {
      const { e } = setup();
      e.handleMessage({ type: 'setSong', song: { rows: [{ bars: 2, patterns: [0, 0, 0, 0, 0, 0, 0, 0] }, { bars: 4, patterns: [0, 0, 0, 0, 1, 0, 0, 0], entry: [null, null, null, null, entry, null, null, null] }] } });
      return e;
    };
    const glided = (e: Engine) => {
      const spec = specs[slot('cutoff')];
      return (toNorm(spec, base(e, 'cutoff')) - toNorm(spec, 200)) / (toNorm(spec, 2000) - toNorm(spec, 200));
    };

    it('SONG GLIDE START / END after the clip starts: it comes in with the old sound, then glides', () => {
      const e = songInto({ glideStart: 0, glideEnd: 16 });
      e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 0 });
      render(e, 3.95);
      expect(base(e, 'cutoff')).toBeCloseTo(200, 3);
      render(e, 0.1); // B playing, its coarse settings in, the old cutoff held
      expect(glided(e)).toBeLessThan(0.05);
      render(e, 0.95); // half way through the bar
      expect(glided(e)).toBeGreaterThan(0.4);
      expect(glided(e)).toBeLessThan(0.6);
      render(e, 1.1);
      expect(base(e, 'cutoff')).toBeCloseTo(2000, 3);
    });

    it('SONG GLIDE START / END before the clip: the sound arrives early, the pattern switches with the row', () => {
      const e = songInto({ glideStart: -32, glideEnd: -16 });
      const a = base(e, coarse.id);
      e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 0 });
      render(e, 1);
      expect(glided(e)).toBeGreaterThan(0.4);
      expect(glided(e)).toBeLessThan(0.6);
      render(e, 1.2);
      expect(base(e, 'cutoff')).toBeCloseTo(2000, 3);
      expect(base(e, coarse.id)).toBe(a); // still pattern A
      render(e, 2);
      expect(base(e, coarse.id)).not.toBe(a);
      expect(base(e, 'cutoff')).toBeCloseTo(2000, 3);
    });

    it('GLIDE CURVE shapes every glide (LATE: a quarter of the way at half time)', () => {
      for (const [curve, lo, hi] of [[0, 0.4, 0.6], [1, 0.15, 0.35], [2, 0.65, 0.85]] as const) {
        const e = songInto({ glideStart: 0, glideEnd: 16 });
        e.handleMessage({ type: 'setGlideCurve', curve });
        e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 0 });
        render(e, 5);
        expect(glided(e)).toBeGreaterThan(lo);
        expect(glided(e)).toBeLessThan(hi);
      }
    });

    it('RESET with notes swaps a pattern\'s notes in at the next bar line', () => {
      const p = kickProject([]);
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const first = render(e, 0.5).l;
      const steps = emptyPattern().steps;
      steps[0].active = true;
      e.handleMessage({ type: 'swapNotes', channel: 0, pattern: 0, length: 16, steps });
      near(onsets(render(e, 2).l), [96000 - first.length]);
    });
  });

  it('mute silences a channel', () => {
    const p = kickProject([0, 4]);
    p.channels[0].mute = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    expect(stats(render(e, 0.5).l).peak).toBeLessThan(1e-4);
  });

  it('starts with every pattern empty', () => {
    const p = createDefaultProject();
    expect(p.channels.every((c) => c.patterns.every((pat) => pat.steps.every((st) => !st.active)))).toBe(true);
  });

  it('plays a busy project loud enough, finite and inside [-1, 1]', () => {
    const p = createDefaultProject();
    p.channels.forEach((c) => [0, 3, 4, 7, 8, 10, 12, 14].forEach((i) => (c.patterns[0].steps[i].active = true)));
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const s = stats(render(e, 4).l);
    expect(s.nan).toBe(false);
    expect(s.peak).toBeGreaterThan(0.2);
    expect(s.peak).toBeLessThanOrEqual(1);
  });

  it('reports the playing step per channel', () => {
    const e = engineWith(kickProject([0]));
    e.handleMessage({ type: 'transport', playing: true });
    render(e, (6000 * 2.5) / SR);
    expect(e.currentStep[0]).toBe(2);
    e.handleMessage({ type: 'transport', playing: false });
    expect(e.currentStep[0]).toBe(-1);
  });
});

describe('dynamics, locks and motion recording', () => {

  it('a step lock plays from its step on (before the first lock the knob plays as set)', () => {
    const p = kickProject([0, 1]);
    p.channels[0].sounds.kick = { ...presetSound('kick', 0), t_decay: 1, c_level: 0, t_sweep: 0, t_pitch: 120 };
    p.channels[0].patterns[0].steps[1].locks = { t_pitch: 40 };
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const { l } = render(e, 0.25); // steps 0 and 1 (6000 frames each)
    const crossings = (a: number, b: number) => {
      let n = 0;
      for (let i = a + 1; i < b; i++) if (l[i - 1] < 0 && l[i] >= 0) n++;
      return n;
    };
        // 4000-frame windows (1/12 s): ~10 cycles at 120 Hz vs ~3 at 40 Hz.
    expect(crossings(1000, 5000)).toBeGreaterThanOrEqual(9);
    expect(crossings(7000, 11000)).toBeLessThanOrEqual(4);
  });



  it('motion-recorded notes land on the nearest step and do not double-trigger', () => {
    const p = kickProject([]);
    const e = engineWith(p);
    const got: RecordedMsg[] = [];
    e.onRecorded = (m) => got.push(m);
    e.handleMessage({ type: 'transport', playing: true });
    render(e, 1000 / SR); // ~1000 frames into step 0 -> nearest is step 0
    e.handleMessage({ type: 'recordNote', channel: 3, note: 40, velocity: 1, accent: true });
    render(e, 4000 / SR); // now ~5000 frames in -> nearest is the next step (1)
    e.handleMessage({ type: 'recordNote', channel: 3, note: 43, velocity: 0.8, accent: false });
    expect(got.map((m) => m.type === 'recordedNote' && [m.index, m.note])).toEqual([[0, 40], [1, 43]]);
  });

  it('live notes land where they were heard: the listen latency is allowed for', () => {
    // 120 BPM: a step is 6000 frames. A tap 5000 frames into step 0 goes to step 1 with no
    // latency, but heard 60 ms (2880 frames) late it was meant for step 0.
    const run = (ms: number) => {
      const e = engineWith(kickProject([]));
      const got: RecordedMsg[] = [];
      e.onRecorded = (m) => got.push(m);
      e.handleMessage({ type: 'setListenLatency', ms });
      e.handleMessage({ type: 'transport', playing: true });
      render(e, 5000 / SR);
      e.handleMessage({ type: 'recordNote', channel: 3, note: 40, velocity: 1, accent: false });
      render(e, 5500 / SR); // 10500 frames: step 2 by the engine, step 1 by ear
      e.handleMessage({ type: 'recordNote', channel: 3, note: 43, velocity: 1, accent: false });
      return got.map((m) => m.type === 'recordedNote' && m.index);
    };
    expect(run(0)).toEqual([1, 2]);
    expect(run(60)).toEqual([0, 1]);
  });

  it('motion-recorded knob moves lock the step playing now', () => {
    const e = engineWith(kickProject([0]));
    const got: RecordedMsg[] = [];
    e.onRecorded = (m) => got.push(m);
    e.handleMessage({ type: 'transport', playing: true });
    render(e, 6500 / SR); // inside step 1
    e.handleMessage({ type: 'recordLock', channel: 0, id: 't_pitch', value: 90 });
    expect(got).toEqual([{ type: 'recordedLock', channel: 0, pattern: 0, index: 1, id: 't_pitch', value: 90 }]);
  });

  it('pattern length can grow to 64 steps', () => {
    const p = kickProject([0]);
    const e = engineWith(p);
    e.handleMessage({ type: 'setPatternLength', channel: 0, pattern: 0, length: 32 });
    e.handleMessage({ type: 'transport', playing: true });
    // Kick on step 1 of a 32-step loop: hits at 0 and 32 * 6000.
    near(onsets(render(e, 4.2).l), [0, 192000]);
  });
});

describe('chords and gates', () => {
  it('chord mode plays the chord and sequenced notes release after their gate', () => {
    const p = kickProject([]);
    applyPreset(p.channels[5], 'pad', INSTRUMENTS.pad.presets.findIndex((x) => x.name === 'WARM'));
    p.channels[5].sounds.pad!.release = 0.02;
    p.channels[5].sounds.pad!.release2 = 0.02;
    p.channels[5].sounds.pad!.attack = 0.002;
    noFx(p.channels[5]);
    p.channels[5].chord = 0;
    p.channels[5].patterns[0].steps[0].active = true;
    const plain = engineWith(p);
    p.channels[5].chord = CHORDS.findIndex((c) => c.name === 'MIN9');
    const chord = engineWith(p);
    const energy = (e: Engine, sec: number) => render(e, sec).l.reduce((a, v) => a + v * v, 0);
    for (const e of [plain, chord]) e.handleMessage({ type: 'transport', playing: true });
    expect(energy(chord, 0.1)).toBeGreaterThan(energy(plain, 0.1) * 1.5);
    // The 16th is 6000 frames; after ~0.8 of it plus the release the note is gone.
    render(chord, 0.15);
    expect(stats(render(chord, 0.1).l).peak).toBeLessThan(0.01);
  });

  it('switching a channel instrument clears its locks', () => {
    const p = kickProject([0]);
    p.channels[0].patterns[0].steps[0].locks = { t_pitch: 300 };
    const e = engineWith(p);
    e.handleMessage({ type: 'setInstrument', channel: 0, kind: 'bass', sound: presetSound('bass', 0) });
    e.handleMessage({ type: 'transport', playing: true });
    const st = stats(render(e, 0.1).l);
    expect(st.nan).toBe(false);
    expect(st.peak).toBeGreaterThan(0.01);
  });
});

describe('drum layers', () => {
  it('a kick has no metal layer; a snare has a click (v74: its STICK)', () => {
    expect(KICK_PARAMS.some((p) => p.id.startsWith('m_'))).toBe(false);
    expect(SNARE_PARAMS.some((p) => p.id === 'c_level')).toBe(true);
    expect(INSTRUMENTS.hat.params.some((p) => p.id.startsWith('t_'))).toBe(false);
  });

  it('the played note tunes a drum (chromatic play)', () => {
    const zc = (note: number) => {
      const d = new Drum(SR, KICK_PARAMS);
      d.setParam('t_sweep', 0); d.setParam('c_level', 0); d.setParam('t_decay', 2);
      const l = new Float32Array(SR / 4);
      d.noteOn(note, 1, note);
      d.render(l, new Float32Array(l.length), 0, l.length);
      let n = 0;
      for (let i = 1; i < l.length; i++) if (l[i - 1] < 0 && l[i] >= 0) n++;
      return n;
    };
    expect(zc(48) / zc(36)).toBeCloseTo(2, 0);
  });
});

describe('send effects', () => {



  it('a track routed to a send gets that send\'s effects (FX 2 delay = 1/4 note)', () => {
    const dry = kickProject([0], { bpm: 120 });
    const wet = kickProject([0], { bpm: 120 });
    wet.channels[0].bus = 1;
    noFx(wet.channels[0]);
    wet.channels[0].lvl2 = 1;
    onlyBus(wet, 1, slot(2, 'PING-PONG', 1, TIME('1/4'))); // only the delay, full
    const tail = (p: Project) => {
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 0.6).l.subarray(23000, 26000)).peak;
    };
    expect(tail(dry)).toBeLessThan(1e-4);
    expect(tail(wet)).toBeGreaterThan(0.01);
  });

  it('routing can be changed and removed live', () => {
    const p = kickProject([0], { bpm: 120 });
    onlyBus(p, 1, slot(2, 'PING-PONG', 1));
    const e = engineWith(p);
    e.handleMessage({ type: 'setRouting', channel: 0, bus: 1 });
    e.handleMessage({ type: 'setMix', channel: 0, id: 'lvl2', value: 1 });
    e.handleMessage({ type: 'transport', playing: true });
    render(e, 0.05);
    e.handleMessage({ type: 'setRouting', channel: 0, bus: 0 });
    // FX 2's delay is 3/16 = 18000 frames: with the route removed right after the hit
    // the echo still comes (it was already in the delay line), so check nothing new feeds it.
    expect(stats(render(e, 1).l).nan).toBe(false);
  });

  it('CUTOFF (the sound filter) darkens the track', () => {
    const bright = (cutoff: number) => {
      const p = kickProject([], { bpm: 120 });
      p.channels[4].patterns[0].steps[0].active = true; // bass
      p.channels[4].sounds.bass = { ...p.channels[4].sounds.bass!, cutoff, fenv: 0, reso: 0, drive: 1, fm: 0, sub: 0 };
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const { l } = render(e, 0.05);
      let d = 0;
      for (let i = 1; i < l.length; i++) d += (l[i] - l[i - 1]) ** 2;
      return d;
    };
    expect(bright(300)).toBeLessThan(bright(20000) * 0.25);
  });
});

describe('note lengths', () => {
  /** Lead track (mono, short release) with one note at step 0 of the given gate. */
  const leadProject = (gate: number) => {
    const p = kickProject([]);
    p.channels.forEach(noFx);
    const lead = p.channels[6];
    lead.sounds.lead = { ...presetSound('lead', 0), attack: 0.001, sustain: 1, sustain2: 1, release: 0.005, release2: 0.005 };
    lead.patterns[0].steps[0].active = true;
    lead.patterns[0].steps[0].gate = gate;
    return p;
  };
  const level = (l: Float32Array, from: number, to: number) => stats(l.subarray(from, to)).peak;

  it('a note lasts exactly one step by default', () => {
    const e = engineWith(leadProject(1));
    e.handleMessage({ type: 'transport', playing: true });
    const { l } = render(e, 0.3); // steps are 6000 frames
    expect(level(l, 4000, 5900)).toBeGreaterThan(0.01);
    expect(level(l, 7000, 11000)).toBeLessThan(0.002);
  });

  it('a tied note sustains until the step where it is released', () => {
    const e = engineWith(leadProject(3));
    e.handleMessage({ type: 'transport', playing: true });
    const { l } = render(e, 0.5);
    expect(level(l, 16000, 17900)).toBeGreaterThan(0.01); // still in step 2
    expect(level(l, 19000, 23000)).toBeLessThan(0.002); // released at step 3
  });

  it('live recording sets the note length from how long the key was held', () => {
    const e = engineWith(leadProject(1));
    const got: RecordedMsg[] = [];
    e.onRecorded = (m) => got.push(m);
    e.handleMessage({ type: 'transport', playing: true });
    render(e, 6500 / SR); // early in step 1
    e.handleMessage({ type: 'recordNote', channel: 5, note: 50, velocity: 0.8, accent: false });
    render(e, 24000 / SR); // hold ~4 steps
    e.handleMessage({ type: 'release', channel: 5, note: 50 });
    const last = got[got.length - 1];
    expect(last.type === 'recordedNote' && [last.index, last.gate]).toEqual([1, 4]);
  });
});


describe('LFO', () => {
  /** Pad holding a long note, on the LFO set as given; returns the output. */
  const padWithLfo = (lfo: { rate: number; shape: number; vol: number; pitch: number }, seconds: number, on = true) => {
    const p = kickProject([], { bpm: 120 });
    const pad = p.channels[5];
    noFx(pad);
    pad.chord = 0;
    pad.sounds.pad = { ...presetSound('pad', 0), attack: 0.001, sustain: 1, sustain2: 1, release: 0.01, release2: 0.01 };
    pad.patterns[0].steps[0].active = true;
    pad.patterns[0].steps[0].gate = 16;
    pad.lfo = { ...pad.lfo, ...lfo };
    pad.lfoOn = on;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    return render(e, seconds).l;
  };

  it('volume modulation follows the tempo-synced rate (square, 1/4 = 24000 frames at 120 BPM)', () => {
    const l = padWithLfo({ rate: RATE('1/4'), shape: 1, vol: 1, pitch: 0 }, 1);
    const peak = (a: number, b: number) => stats(l.subarray(a, b)).peak;
    // Square starts high: first half-cycle (0-12000) loud, second (12000-24000) silent,
    // allowing ~1 ms for the track filters to ring out after the edge.
    expect(peak(6000, 12000)).toBeGreaterThan(0.01);
    expect(peak(13000, 24000)).toBeLessThan(1e-3);
    expect(peak(24000, 30000)).toBeGreaterThan(0.01); // next cycle
  });

  it('pitch modulation moves the pitch up and down', () => {
    const l = padWithLfo({ rate: RATE('1/4'), shape: 1, vol: 0, pitch: 12 }, 0.5);
    const zc = (a: number, b: number) => {
      let n = 0;
      for (let i = a + 1; i < b; i++) if (l[i - 1] < 0 && l[i] >= 0) n++;
      return n;
    };
    // High half (+12) vs low half (-12): about 4x the crossings.
    expect(zc(2000, 10000) / zc(14000, 22000)).toBeGreaterThan(3);
  });

  it('only tracks put on the LFO are modulated', () => {
    const l = padWithLfo({ rate: RATE('1/4'), shape: 1, vol: 1, pitch: 0 }, 1, false);
    expect(stats(l.subarray(13000, 24000)).peak).toBeGreaterThan(0.01);
  });

});

describe('TIMBRE and INTENSITY macros', () => {
  const kinds = Object.keys(MACROS) as (keyof typeof MACROS)[];

  it('every anchor and excite parameter belongs to its track type', () => {
    for (const kind of kinds) {
      const ids = new Set(INSTRUMENTS[kind].params.map((p) => p.id));
      for (const a of MACROS[kind].anchors) for (const id in a.values) expect(ids.has(id), `${kind} ${a.name} ${id}`).toBe(true);
      for (const e of MACROS[kind].excite) expect(ids.has(e.id), `${kind} ${e.id}`).toBe(true);
    }
  });

  it('TIMBRE lands exactly on each named sound (intensity neutral)', () => {
    for (const kind of kinds) {
      const specs = INSTRUMENTS[kind].params;
      MACROS[kind].anchors.forEach((a, i) => {
        const out = macroSound(kind, anchorPosition(kind, i), 0.5, specs);
        for (const id in a.values) expect(out[id]).toBeCloseTo(a.values[id], 3);
      });
    }
  });

  it('every TIMBRE / INTENSITY position plays, finite and bounded', () => {
    for (const kind of kinds) {
      const entry = INSTRUMENTS[kind];
      for (const t of [0, 0.2, 0.5, 0.8, 1]) {
        for (const x of [0, 0.5, 1]) {
          const inst = create(entry);
          const sound = macroSound(kind, t, x, entry.params);
          for (const id in sound) inst.setParam(id, sound[id]);
          const l = new Float32Array(SR / 2);
          inst.noteOn(entry.drum ? (entry.pitched ? 36 : 33) : 45, 1, 45, false);
          inst.render(l, new Float32Array(l.length), 0, l.length);
          const st = stats(l);
          expect(st.nan, `${kind} t=${t} i=${x}`).toBe(false);
          expect(st.peak, `${kind} t=${t} i=${x}`).toBeGreaterThan(0.02);
          expect(st.peak, `${kind} t=${t} i=${x}`).toBeLessThan(2);
        }
      }
    }
  });

  it('turning INTENSITY down softens without making a hit weak', () => {
    for (const kind of kinds) {
      for (const t of [0, 0.5, 1]) {
        const level = (x: number) => {
          const entry = INSTRUMENTS[kind];
          const inst = create(entry);
          const sound = macroSound(kind, t, x, entry.params);
          for (const id in sound) inst.setParam(id, sound[id]);
          const l = new Float32Array(SR / 10);
          inst.noteOn(entry.drum ? (entry.pitched ? 36 : 33) : 45, 1, 45, false);
          inst.render(l, new Float32Array(l.length), 0, l.length);
          return stats(l).peak;
        };
        expect(level(0), `${kind} t=${t}`).toBeGreaterThan(level(0.5) * 0.4);
      }
    }
  });

  it('the snare starts as a high rimshot', () => {
    const rim = macroSound('snare', 0, 0.5, INSTRUMENTS.snare.params);
    const brk = macroSound('snare', anchorPosition('snare', MACROS.snare.anchors.findIndex((a) => a.name === 'BREAK')), 0.5, INSTRUMENTS.snare.params);
    expect(rim.t_pitch).toBeGreaterThan(brk.t_pitch);
  });

  it('TIMBRE never changes tail lengths or the PAD amp ADSR: they are the type\'s own (BASS, PLUCK, LEAD sounds bring theirs)', () => {
    const tails = ['t_decay', 'm_decay', 'detune', 'unison', 'attack', 'attack2', 'decay', 'decay2', 'sustain', 'sustain2', 'release', 'release2'];
    for (const k of SOUND_KINDS.filter((k) => k !== 'bass' && k !== 'pluck' && k !== 'lead')) {
      const ids = macroIds(k, INSTRUMENTS[k].params);
      // The KICK's BD DEC is TIMBRE's, but the same on every sound at INT 50 (TECHNO's extreme shortens it).
      if (k === 'kick') {
        for (const t of [0, 0.3, 0.5, 0.75, 1]) expect(macroSound(k, t, 0.5, INSTRUMENTS.kick.params).t_decay).toBeCloseTo(0.5, 9);
      }
      for (const id of tails) if (!(k === 'kick' && id === 't_decay')) expect(ids.has(id), `${k} ${id}`).toBe(false);
      for (const e of MACROS[k].excite) expect(tails.includes(e.id), `${k} INTENSITY ${e.id}`).toBe(false);
    }
  });

  it('BASS / LEAD: TIMBRE moves only the wave and its levels; PLUCK sounds bring their own envelope and width', () => {
    for (const kind of ['bass', 'lead'] as const) {
      const waves = [0, 0.25, 0.5, 0.75, 1].map((t) => macroSound(kind, t, 0.5, INSTRUMENTS[kind].params));
      for (const id of Object.keys(waves[0])) {
        if (['shape', 'ogain', 'fmcomp'].includes(id)) continue;
        expect(new Set(waves.map((s) => s[id].toFixed(6))).size, `${kind} ${id}`).toBe(1);
      }
      expect(waves.map((s) => s.shape)).toEqual([0, 1, 2, 3, 4]); // SINE, TRIANGLE, SAW, SQUARE, PULSE
      expect(waves.every((s) => s.fm === 0)).toBe(true); // FM is the player's
    }
    for (const k of ['bass', 'pluck'] as const) {
      const specs = INSTRUMENTS[k].params;
      const sounds = [0, 0.25, 0.5, 0.75, 1].map((t) => macroSound(k, t, 0.5, specs));
      if (k === 'pluck') {
        expect(new Set(sounds.map((s) => s.decay.toFixed(3))).size, `${k} decay`).toBeGreaterThan(2);
        expect(new Set(sounds.map((s) => s.detune.toFixed(3))).size, `${k} detune`).toBeGreaterThan(1);
      }
      // One envelope for both oscillators: no OSC 2 envelope knobs of their own.
      for (const id of ['attack2', 'decay2', 'sustain2', 'release2']) expect(specs.some((p) => p.id === id), `${k} ${id}`).toBe(false);
    }
  });
});

describe('RING and REST', () => {
  const level = (l: Float32Array, a: number, b: number) => stats(l.subarray(a, b)).peak;

  it('a RING hat rings long (open hat) and is choked by the next hit', () => {
    const run = (ring: boolean, nextHitAt: number) => {
      const p = kickProject([], { bpm: 120 });
      const hat = p.channels[2];
      noFx(hat);
      hat.patterns[0].steps[0].active = true;
      hat.patterns[0].steps[0].ring = ring;
      if (nextHitAt >= 0) hat.patterns[0].steps[nextHitAt].active = true;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 0.5).l;
    };
    // Closed hat (0.05 s) has died by ~0.15 s; the ringing one (~0.4 s) is still sounding.
    const closed = run(false, -1);
    const open = run(true, -1);
    expect(level(closed, 6000, 8000)).toBeLessThan(level(closed, 0, 1000) * 0.01);
    expect(level(open, 6000, 8000)).toBeGreaterThan(level(open, 0, 1000) * 0.03);
    // A closed hit at step 1 (6000) chokes the open hat: once that short hit has died
    // away, nothing of the open hat is left, unlike when it rings on uninterrupted.
    expect(level(run(true, 1), 9500, 11500)).toBeLessThan(level(run(true, -1), 9500, 11500) * 0.2);
  });

  it('a RING synth note holds over empty steps until a rest', () => {
    const p = kickProject([], { bpm: 120 });
    p.channels.forEach(noFx);
    const lead = p.channels[6];
    lead.sounds.lead = { ...presetSound('lead', 0), attack: 0.001, sustain: 1, sustain2: 1, release: 0.005, release2: 0.005 };
    lead.patterns[0].steps[0].active = true;
    lead.patterns[0].steps[0].ring = true;
    lead.patterns[0].steps[5].rest = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const { l } = render(e, 0.8);
    expect(level(l, 26000, 29900)).toBeGreaterThan(0.01); // still ringing in step 4
    expect(level(l, 31000, 40000)).toBeLessThan(0.002); // stopped by the rest at step 5
  });

  it('a REST cuts a long release and a drum\'s decay at once, without a click', () => {
    const jump = (l: Float32Array, a: number, b: number) => { let m = 0; for (let i = a + 1; i < b; i++) m = Math.max(m, Math.abs(l[i] - l[i - 1])); return m; };
    // PAD: two notes of their own lengths, a 3 s release; a rest at step 4 (24000).
    const p = kickProject([], { bpm: 120 });
    p.channels.forEach(noFx);
    const pad = p.channels[5];
    pad.sounds.pad = { ...presetSound('pad', 0), attack: 0.001, attack2: 0.001, sustain: 1, sustain2: 1, release: 3, release2: 3 };
    Object.assign(pad.patterns[0].steps[0], { active: true, note: 60, gate: 2, extra: [64], extraGate: [3] });
    pad.patterns[0].steps[4].rest = true;
    // KICK: a plain (not RING) hit with a long decay; a rest at step 1.
    const kick = p.channels[0];
    kick.sounds.kick = { ...kick.sounds.kick!, t_decay: 2 };
    kick.patterns[0].steps[0].active = true;
    kick.patterns[0].steps[1].rest = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const out = render(e, 0.8).l;
    expect(stats(out.subarray(20000, 23900)).peak).toBeGreaterThan(0.01); // the PAD's release still sounding
    // All cut (the kick long before); the limiter's look-ahead delays it a few ms, and the PAD's
    // DC blocker lets go of the offset its FM left over about 30 ms (a smooth decay from -58 dB).
    expect(stats(out.subarray(25500, 36000)).peak).toBeLessThan(0.001);
    // The kick's cut (frame 6000) fades: no step bigger than the hit's own.
    expect(jump(out, 6000, 6400)).toBeLessThan(jump(out, 5000, 5990) * 1.5 + 0.01);
  });
});

describe('project', () => {
  const busy = () => {
    const p = createDefaultProject();
    p.bpm = 172;
    p.channels[0].patterns[0].steps[0].active = true;
    p.channels[0].patterns[0].steps[4].active = true;
    p.channels[0].patterns[0].steps[4].accent = true;
    p.channels[0].patterns[0].steps[4].velocity = 1;
    p.channels[4].patterns[1].length = 32;
    const s = p.channels[4].patterns[1].steps[20];
    Object.assign(s, { active: true, note: 41, gate: 3, velocity: 0.45, locks: { cutoff: 900 } });
    p.channels[5].bus = 1;
    p.channels[5].lvl3 = 0.7;
    p.buses[1].s3_vol = 0.9;
    p.buses[0].cmp_ratio = 4;
    p.buses[0].cmp_thresh = -30;
    p.buses[1].s2_b = 0.8;
    p.buses[1].s3_type = fxType('SPRING');
    p.buses[0].s3_type = fxType('REVERSE');
    p.buses[1].s4_type = fxType('DUB TAPE');
    p.channels[4].bus = 0;
    p.channels[4].lvl1 = 1;
    p.channels[4].lvl4 = 0.25;
    p.channels[6].lfo = { ...defaultLfo(), rate: 7, shape: 5, morph: 0.3, fm: 0.4, vol: 0.4, pitch: 3, filter: 2, pan: 0.5, phase: 0.625, smooth: 0.3, fade: 1, retrig: 1, send: 0.6, invert: 0, lock: 0 };
    p.channels[6].lfoOn = true;
    p.channels[2].patterns[0].steps[6].active = true;
    p.channels[2].patterns[0].steps[6].ring = true;
    p.channels[2].patterns[0].steps[9].rest = true;
    p.channels[5].chord = 6;
    p.channels[1].mute = true;
    return p;
  };

  it('survives a round trip through the stored format', () => {
    const p = busy();
    p.channels.forEach(initPatterns);
    lockProject(p);
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))).toEqual(p);
  });

  it('keeps each pattern its own patch and its unsaved edits through the stored format', () => {
    const p = busy();
    p.channels.forEach(initPatterns);
    lockProject(p);
    const c = p.channels[4];
    editPattern(c, 1);
    c.sounds.bass!.cutoff = 333;
    c.patterns[1].patchDirty = true;
    c.patterns[1].steps[3].active = true;
    c.patterns[1].notesDirty = true;
    editPattern(c, 0);
    expect(patchOf(c, 1).sound.cutoff).toBe(333);
    expect(patchOf(c, 0).sound.cutoff).not.toBe(333);
    const back = fromStored(JSON.parse(JSON.stringify(toStored(p))))!;
    expect(back).toEqual(p);
    expect(back.channels[4].patterns[1].savedPatch!.sound.cutoff).not.toBe(333);
    expect(back.channels[4].patterns[1].savedNotes!.steps[3].active).toBe(false);
  });

  it('gives every pattern of an older project the track sound, saved as it is', () => {
    const stored = toStored(busy()) as unknown as { version: number; channels: { patterns: Record<string, unknown>[] }[] };
    stored.version = 30;
    for (const c of stored.channels) for (const pat of c.patterns) delete pat.patch;
    const p = fromStored(JSON.parse(JSON.stringify(stored)))!;
    const c = p.channels[4];
    for (let i = 0; i < NUM_PATTERNS; i++) {
      expect(patchOf(c, i).sound).toEqual(c.sounds.bass);
      expect(c.patterns[i].notesDirty).toBe(false);
      expect(c.patterns[i].patchDirty).toBe(false);
    }
  });

  it('stores only steps with notes (compact)', () => {
    const stored = toStored(busy());
    const total = stored.channels.reduce((n, c) => n + c.patterns.reduce((m, pat) => m + pat.steps.length, 0), 0);
    expect(total).toBe(3 + 2); // + the ring hit and the rest marker
    expect(JSON.stringify(stored).length).toBeLessThan(24000); // (v70 / v71: the BASS's SOLID and LEAD's WHISTLE presets bring trims; v74: the SNARE's click)
  });

  it('starts with every pattern empty', () => {
    const p = createDefaultProject();
    expect(p.channels.every((c) => c.patterns.every((pat) => pat.steps.every((st) => !st.active)))).toBe(true);
  });

  it('the start project holds the sequence in progress, with each type\'s live knobs (VOLUME on FUNC)', () => {
    const p = createStartProject();
    expect(p.channels[4].patterns[0].length).toBe(64);
    expect(p.channels.some((c) => c.patterns.some((pat) => pat.steps.some((st) => st.active)))).toBe(true);
    expect(p.channels[4].live).toEqual(INSTRUMENTS.bass.live); // an older save: the type's live knobs as they are now (v88)
    // Every track's ALT top live knob is its VOLUME.
    expect(p.channels.every((c) => c.liveFunc[0] === 'mix:volume')).toBe(true);
    // Every synth's bottom live knob is its CUTOFF (v88; the top row rides the FX buses).
    expect(p.channels.filter((c) => !isDrum(c.instrument)).every((c) => c.live[1] === 'cutoff')).toBe(true);
  });

  it('rejects data with no channels', () => {
    expect(fromStored({ version: 99 })).toBeNull();
    expect(fromStored(null)).toBeNull();
    expect(fromStored('nonsense')).toBeNull();
  });
});

describe('drum element envelopes', () => {
  const hit = (sound: Record<string, number>) => {
    const d = new Drum(SR, KICK_PARAMS);
    const base = presetSound('kick', 1);
    for (const id in base) d.setParam(id, base[id]);
    for (const id in sound) d.setParam(id, sound[id]);
    d.noteOn(33, 1, 33);
    const l = new Float32Array(SR * 2);
    d.render(l, new Float32Array(SR * 2), 0, l.length);
    return l;
  };
  it('each element has its own ATTACK and DECAY', () => {
    const tailOf = (l: Float32Array) => stats(l.subarray(SR * 0.6, SR * 0.7)).peak;
    expect(tailOf(hit({ t_decay: 4 }))).toBeGreaterThan(tailOf(hit({})) * 10 + 1e-4);
    const start = (l: Float32Array) => stats(l.subarray(0, 480)).peak;
    expect(start(hit({ t_attack: 0.2, c_attack: 0.2 }))).toBeLessThan(start(hit({})) * 0.2);
    // A slow tone attack still peaks later (the attack rises, then the decay starts).
    expect(stats(hit({ t_attack: 0.2, c_level: 0 }).subarray(SR * 0.18, SR * 0.22)).peak).toBeGreaterThan(0.3);
  });

});

describe('slides and rolls', () => {
  it('consecutive ROLL steps roll as one run at ROLL RATE, ramping from the first step to the last', () => {
    const p = kickProject([0, 1, 2, 3, 6], { bpm: 120 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 4 }; // 1:2
    const steps = p.channels[0].patterns[0].steps;
    for (const i of [0, 1, 2, 3]) steps[i].slide = true;
    Object.assign(steps[0], { velocity: DYNAMIC_VELOCITY.ghost });
    Object.assign(steps[3], { velocity: DYNAMIC_VELOCITY.accent, accent: true });
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const l = render(e, 0.8).l;
    // 4 steps x 2 = 8 hits, 3000 frames apart, then the plain hit on step 7.
    near(onsets(l, 0.005, 1500), [0, 3000, 6000, 9000, 12000, 15000, 18000, 21000, 36000]);
    const peak = (at: number) => stats(l.subarray(at, at + 500)).peak;
    expect(peak(21000)).toBeGreaterThan(peak(0) * 1.3); // ghost ... accent: a crescendo
    expect(peak(12000)).toBeGreaterThan(peak(0));
    expect(peak(12000)).toBeLessThan(peak(21000));
  });

  it('a tied ROLL hit rolls for the whole tie, then a plain hit plays as set', () => {
    const p = kickProject([0, 6], { bpm: 120 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 4 }; // 1/32: 2 a step
    Object.assign(p.channels[0].patterns[0].steps[0], { slide: true, gate: 3 });
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.8).l, 0.005, 1500), [0, 3000, 6000, 9000, 12000, 15000, 36000]); // 3 steps x 2, then step 7
  });

  it('ALT + ROLL (every note rolls): a tied hit rolls to its tie\'s end, also as the last hit of a run, with no separate ending hit', () => {
    const roll = (hits: number[], tied: number) => {
      const p = kickProject(hits, { bpm: 120 });
      p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 4 }; // 1/32: 2 a step
      p.channels[0].patterns[0].steps[tied].gate = 3;
      const e = engineWith(p);
      e.handleMessage({ type: 'setForce', channel: 0, ring: false, slide: true });
      e.handleMessage({ type: 'transport', playing: true });
      return onsets(render(e, 0.8).l, 0.005, 1500);
    };
    // A lone tied hit: 3 steps x 2, then step 7 alone (a lone untied hit does not roll).
    near(roll([0, 6], 0), [0, 3000, 6000, 9000, 12000, 15000, 36000]);
    // Steps 1-2, step 2 tied over 3: one run of 4 steps x 2, rolling on to the tie's end.
    near(roll([0, 1, 6], 1), [0, 3000, 6000, 9000, 12000, 15000, 18000, 21000, 36000]);
  });

  it('ROLL RATE is a note value, 1/4 ... 1/64, 1/16 by default; slower than a step a run plays every few steps', () => {
    expect(INSTRUMENTS.kick.params.find((x) => x.id === 'rolldiv')?.options).toEqual(['1/4', '1/8.', '1/8', '1/16', '1/32', '1/32T', '1/64']);
    for (const kind of ['kick', 'snare', 'hat', 'perc'] as const) {
      expect(INSTRUMENTS[kind].params.find((x) => x.id === 'rolldiv')?.defaultValue).toBe(3);
    }
    const p = kickProject([0, 1, 2, 3, 6], { bpm: 120 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 2 }; // 1/8
    for (const i of [0, 1, 2, 3]) p.channels[0].patterns[0].steps[i].slide = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.8).l, 0.005, 1500), [0, 12000, 36000]); // steps 1 and 3 of the run, then step 7
  });

  it('saves before v57: every drum rolls at 1/16', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 56;
    stored.channels[0].sounds.kick.rolldiv = 6;
    stored.channels[1].sounds.snare.rolldiv = 0;
    const back = fromStored(stored)!;
    expect(back.channels[0].sounds.kick!.rolldiv).toBe(3);
    expect(back.channels[1].sounds.snare!.rolldiv).toBe(3);
  });

  it('a roll keeps its note value whatever the pattern\'s speed (TIME X2: 1/16 = every other step)', () => {
    const p = kickProject([0, 1, 2, 3], { bpm: 120 }); // 16ths of 6000 frames; X2 steps of 3000
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 3 }; // 1/16
    p.channels[0].patterns[0].speed = 'double';
    for (const i of [0, 1, 2, 3]) p.channels[0].patterns[0].steps[i].slide = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 12000 / SR).l, 0.005, 1500), [0, 6000]); // a run of 4 X2 steps = two 16ths
  });

  it('a run rolls evenly straight through swing', () => {
    const p = kickProject([0, 1], { bpm: 120, swing: 66 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 4 };
    for (const i of [0, 1]) p.channels[0].patterns[0].steps[i].slide = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.2).l, 0.005, 1500).slice(0, 4), [0, 3000, 6000, 9000], 8);
  });

  const bass = () => {
    const s = new Synth(SR, INSTRUMENTS.bass.params, BASS_FIXED);
    for (const [id, v] of Object.entries({ shape: 0, fm: 0, sub: 0, detune: 0, cutoff: 20000, fenv: 0, sustain: 1, glide: 0.06, drive: 1 })) s.setParam(id, v);
    return s;
  };
  const crossings = (s: Synth, seconds: number) => {
    const n = Math.round(SR * seconds);
    const l = new Float32Array(n);
    s.render(l, new Float32Array(n), 0, n);
    let c = 0;
    for (let i = 1; i < n; i++) if ((l[i - 1] < 0) !== (l[i] < 0)) c++;
    return c;
  };

  it('a SLIDE glides the held voice to the new pitch instead of jumping', () => {
    const jump = bass();
    jump.noteOn(45, 1, 45);
    crossings(jump, 0.2);
    jump.noteOn(57, 1, 57);
    const slide = bass();
    slide.noteOn(45, 1, 45);
    crossings(slide, 0.2);
    slide.noteOn(57, 1, 57, false, 45);
    const early = (s: Synth) => crossings(s, 0.02);
    expect(early(slide)).toBeLessThan(early(jump) * 0.85);
    expect(crossings(slide, 0.1)).toBeGreaterThan(crossings(bass(), 0) + 15); // arrives up there
  });

  it('a sequenced SLIDE glides from the held note into the next step', () => {
    const p = kickProject([], { bpm: 120 });
    const b = p.channels[4];
    b.sounds.bass = { ...b.sounds.bass!, shape: 0, fm: 0, sub: 0, detune: 0, cutoff: 20000, fenv: 0, sustain: 1, glide: 0.06, drive: 1 };
    const pat = b.patterns[0];
    Object.assign(pat.steps[0], { active: true, note: 45, gate: 1, slide: true }); // slides into step 2
    Object.assign(pat.steps[1], { active: true, note: 57, gate: 1 });
    noFx(b);
    const crossingsAfterBoundary = (slide: boolean) => {
      pat.steps[0].slide = slide;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const l = render(e, 0.2).l.subarray(6000, 6960); // first 20 ms of step 2
      let c = 0;
      for (let i = 1; i < l.length; i++) if ((l[i - 1] < 0) !== (l[i] < 0)) c++;
      return c;
    };
    expect(crossingsAfterBoundary(true)).toBeLessThan(crossingsAfterBoundary(false) * 0.85);
  });

  it('a rest under a note\'s own tie cuts it too (a REST always cuts)', () => {
    const p = kickProject([], { bpm: 120 }); // a 16th = 6000 frames
    const b = p.channels[4];
    b.sounds.bass = { ...b.sounds.bass!, sustain: 1, release: 0.01 };
    noFx(b);
    Object.assign(b.patterns[0].steps[0], { active: true, note: 45, gate: 3, slide: true });
    b.patterns[0].steps[1].rest = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const l = render(e, 0.4).l;
    expect(stats(l.subarray(3000, 5900)).peak).toBeGreaterThan(0.01);
    expect(stats(l.subarray(6400, 17000)).peak).toBeLessThan(0.001);
  });

  it('MUTE stops new notes only: a sounding note plays out, an unmuted track comes back on its next note', () => {
    const rms = (l: Float32Array, a: number, b: number) => Math.sqrt(l.subarray(Math.round(a * SR), Math.round(b * SR)).reduce((t, v) => t + v * v, 0) / ((b - a) * SR));
    const setup = () => {
      const p = kickProject([], { bpm: 120 }); // a 16th = 0.125 s
      const b = p.channels[4];
      b.sounds.bass = { ...b.sounds.bass!, sustain: 1, release: 0.01 };
      noFx(b);
      Object.assign(b.patterns[0].steps[0], { active: true, note: 45, gate: 8 }); // 0-1 s
      Object.assign(b.patterns[0].steps[8], { active: true, note: 45, gate: 4 }); // 1-1.5 s
      return p;
    };
    // Muted 0.1 s in: the held note plays on to its end, the next one does not start.
    const e = engineWith(setup());
    e.handleMessage({ type: 'transport', playing: true });
    const a = render(e, 0.1).l;
    e.handleMessage({ type: 'setMix', channel: 4, id: 'mute', value: 1 });
    const l = render(e, 1.4).l;
    expect(rms(a, 0.02, 0.1)).toBeGreaterThan(0.01);
    expect(rms(l, 0.1, 0.8)).toBeGreaterThan(rms(a, 0.02, 0.1) * 0.5); // still sounding
    expect(rms(l, 1.05, 1.3)).toBeLessThan(0.001); // step 9's note never started
    // Unmuted in the middle of the first note (muted from the start): silence until step 9.
    const p2 = setup();
    p2.channels[4].mute = true;
    const e2 = engineWith(p2);
    e2.handleMessage({ type: 'transport', playing: true });
    render(e2, 0.3);
    e2.handleMessage({ type: 'setMix', channel: 4, id: 'mute', value: 0 });
    const l2 = render(e2, 1.0).l; // 0.3 - 1.3 s
    expect(rms(l2, 0.05, 0.6)).toBeLessThan(0.001); // no tied note fading back in
    expect(rms(l2, 0.75, 0.95)).toBeGreaterThan(0.01); // back on the next note (1.0 s)
  });

  it('on drum tracks the SLIDE flag is ROLL at the sound\'s ROLL RATE (hits per step)', () => {
    const p = kickProject([0, 4], { bpm: 120 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 5 }; // 1:3
    Object.assign(p.channels[0].patterns[0].steps[0], { slide: true });
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.6).l, 0.005, 1500), [0, 2000, 4000, 24000]);
    // ROLL RATE changes the roll.
    const e2 = engineWith(p);
    e2.handleMessage({ type: 'setSound', channel: 0, id: 'rolldiv', value: 4 }); // 1:2
    e2.handleMessage({ type: 'transport', playing: true });
    const o2 = onsets(render(e2, 0.6).l, 0.005, 1500);
    near(o2, [0, 3000, 24000]);
  });

  it('v62 load: KICK / SNARE / HAT notes move down three semitones (now A = as designed), PERC and synths stay', () => {
    const p = createDefaultProject();
    p.channels[0].patterns[0].steps[0] = { ...p.channels[0].patterns[0].steps[0], active: true, note: 36 };
    p.channels[3].patterns[0].steps[0] = { ...p.channels[3].patterns[0].steps[0], active: true, note: 40 };
    p.channels[4].patterns[0].steps[0] = { ...p.channels[4].patterns[0].steps[0], active: true, note: 45 };
    const stored = toStored(p) as { version: number };
    stored.version = 61;
    const back = fromStored(stored)!;
    expect(back.channels[0].patterns[0].steps[0].note).toBe(33);
    expect(back.channels[3].patterns[0].steps[0].note).toBe(40);
    expect(back.channels[4].patterns[0].steps[0].note).toBe(45);
    expect(fromStored(toStored(p))!.channels[0].patterns[0].steps[0].note).toBe(36); // a v62 save as stored
  });

  it('v89 load: a PLUCK still on SUSTAIN / NOTES takes VOL / SUSTAIN; one of its own keeps it', () => {
    const p = createDefaultProject();
    p.channels[7].liveFunc = ['macro:sustain', 'track:notes'];
    p.channels[5].liveFunc = ['macro:length', 'track:notes'];
    const stored = toStored(p) as { version: number };
    stored.version = 88;
    const back = fromStored(stored)!;
    expect(back.channels[7].liveFunc).toEqual(['mix:volume', 'macro:sustain']);
    expect(back.channels[5].liveFunc).toEqual(['macro:length', 'track:notes']); // the PAD's own choice
  });

  it('v65 / v88 load: every track takes its type\'s live knobs (chosen ones too)', () => {
    const p = createDefaultProject();
    p.channels[1].live = ['fx1:dly_vol', 'macro:decay'];
    p.channels[2].live = ['m_tone', 'macro:decay'];
    p.channels[2].liveFunc = ['mix:volume', 'macro:decay'];
    p.channels[4].live = ['fm', 'macro:env'];
    const stored = toStored(p) as { version: number };
    stored.version = 64;
    const back = fromStored(stored)!;
    expect(back.channels[1].live).toEqual(['fx1:flt', 'intensity']); // v96: FX 1 in its routing order
    expect(back.channels[1].liveFunc).toEqual(['mix:volume', 'air']);
    expect(back.channels[2].live).toEqual(['fx1:s2_vol', 'macro:attack']);
    expect(back.channels[2].liveFunc).toEqual(['mix:volume', 'air']);
    expect(back.channels[4].live).toEqual(INSTRUMENTS.bass.live); // v88: synths take theirs too
  });

  it('v66 load: older macro offsets (tapered knob positions) become the distance they moved', () => {
    const p = createDefaultProject();
    // As a v65 save had them (BASS: CUTOFF / ENV, VOL / GRIT).
    p.channels[4].live = ['cutoff', 'macro:env'];
    p.channels[4].liveFunc = ['mix:volume', 'macro:grit'];
    p.channels[4].liveOffset = { 'macro:env': 0.5 };
    p.channels[4].patterns[0].steps[0] = { ...p.channels[4].patterns[0].steps[0], active: true, note: 45, locks: { 'o:4:macro:env': -1 } };
    p.song.auto = { 'o:4:macro:env': [[0, 1]] };
    const stored = toStored(p) as { version: number };
    stored.version = 65;
    const back = fromStored(stored)!;
    expect(back.channels[4].liveOffset['macro:env']).toBeCloseTo(0.24);
    expect(back.channels[4].patterns[0].steps[0].locks!['o:4:macro:env']).toBeCloseTo(-0.6);
    expect(back.song.auto!['o:4:macro:env'][0][1]).toBeCloseTo(0.6);
  });

  it('drum OCTAVE (FUNC + OCT) moves the pitched layers by whole octaves; 0 = as before', () => {
    const run = (octave?: number) => {
      const inst = create(INSTRUMENTS.perc);
      const snd = macroSound('perc', 0, 0.5, INSTRUMENTS.perc.params);
      for (const k in snd) inst.setParam(k, snd[k]);
      if (octave !== undefined) inst.setParam('octave', octave);
      const l = new Float32Array(9600), r = new Float32Array(9600);
      inst.noteOn(36, 0.8, 36, false);
      inst.render(l, r, 0, 9600);
      let n = 0;
      for (let i = 2400; i < 9600; i++) if (l[i - 1] < 0 && l[i] >= 0) n++;
      return { n, l };
    };
    const zero = run(4), plain = run();
    expect(zero.l).toEqual(plain.l);
    const up = run(5).n / zero.n;
    expect(up).toBeGreaterThan(1.7);
    expect(up).toBeLessThan(2.3);
  });

  it('BASS: a note during the last one\'s release starts cleanly (no click): the old one fades out under it', () => {
    for (const t of [0, 1]) { // SINE SUB, FM 2:3
      const run = (retrig: boolean) => {
        const inst = create(INSTRUMENTS.bass);
        const snd = macroSound('bass', t, 0.5, INSTRUMENTS.bass.params);
        for (const k in snd) inst.setParam(k, snd[k]);
        const l = new Float32Array(12000), r = new Float32Array(12000);
        if (retrig) {
          inst.noteOn(36, 0.8, 36, false);
          inst.render(l, r, 0, 4800);
          inst.noteOff(36);
          inst.render(l, r, 4800, 5760); // 20 ms into the release
        }
        inst.noteOn(43, 0.8, 43, false);
        inst.render(l, r, 5760, 12000);
        let peak = 0;
        for (let i = 5761; i < 5810; i++) peak = Math.max(peak, Math.abs(l[i + 1] - 2 * l[i] + l[i - 1]));
        return peak;
      };
      expect(run(true)).toBeLessThan(run(false) * 2 + 1e-4); // about a note from silence
    }
  });

  it('a mono note that is not a SLIDE starts on pitch (SLIDE time only applies to slides)', () => {
    const slow = bass();
    slow.setParam('glide', 0.5);
    slow.noteOn(45, 1, 45);
    crossings(slow, 0.2);
    slow.noteOn(57, 1, 57);
    const fast = bass();
    fast.noteOn(45, 1, 45);
    crossings(fast, 0.2);
    fast.noteOn(57, 1, 57);
    expect(Math.abs(crossings(slow, 0.05) - crossings(fast, 0.05))).toBeLessThanOrEqual(1);
  });

  it('a slide keeps its envelope: the SLIDE note decays to SUSTAIN as any note, and the note it lands on does not jump back up', () => {
    const synthWith = () => {
      const s = bass();
      s.setParam('decay', 0.05);
      s.setParam('decay2', 0.05);
      s.setParam('sustain', 0.4);
      return s;
    };
    const level = (s: Synth, seconds: number) => {
      const n = Math.round(SR * seconds);
      const l = new Float32Array(n);
      s.render(l, new Float32Array(n), 0, n);
      return stats(l.subarray(n - 2000)).peak;
    };
    const plain = synthWith();
    plain.noteOn(45, 0.8, 45);
    const slid = synthWith();
    slid.noteOn(45, 0.8, 45, false, -1, true);
    const settled = level(slid, 0.3);
    expect(Math.abs(settled / level(plain, 0.3) - 1)).toBeLessThan(0.05); // at SUSTAIN, as a plain note
    slid.noteOn(52, 0.8, 52, false, 45); // the slide lands
    const landed = level(slid, 0.3);
    expect(landed).toBeLessThan(settled * 1.1); // no climb back to the peak
    expect(landed).toBeGreaterThan(settled * 0.6); // still held at SUSTAIN
    slid.noteOff(52);
    expect(level(slid, 0.4)).toBeLessThan(0.02);
  });

  it('slides and rolls survive the stored format', () => {
    const p = createDefaultProject();
    Object.assign(p.channels[4].patterns[0].steps[2], { active: true, note: 50, slide: true });
    Object.assign(p.channels[1].patterns[0].steps[5], { active: true, roll: 4 });
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.song).toEqual(p.song);
  });
});

describe('synth elements', () => {
  it('OSC 1 and OSC 2 have their own ATTACK (a slow OSC 2 swells in under OSC 1)', () => {
    const level = (attack2: number, at: number) => {
      const s = new Synth(SR, INSTRUMENTS.bass.params, { voice: 1 });
      for (const [id, v] of Object.entries({ shape: 0, fm: 0, sub: 0, detune: 0, cutoff: 20000, fenv: 0, sustain: 1, drive: 1, attack: 0.001, attack2 })) s.setParam(id, v);
      s.noteOn(57, 1, 57);
      const l = new Float32Array(SR);
      s.render(l, new Float32Array(SR), 0, SR);
      return stats(l.subarray(at, at + 2000)).peak;
    };
    expect(level(1, 2000)).toBeLessThan(level(0.001, 2000) * 0.7); // OSC 2 still rising
    expect(level(1, 46000)).toBeGreaterThan(level(0.001, 46000) * 0.9); // both in
  });
});

describe('LFO options', () => {
  const pad = (lfo: Partial<ChannelState['lfo']>, notes: number[], gate = 2) => {
    const p = kickProject([], { bpm: 120 });
    const c = p.channels[5];
    noFx(c);
    c.chord = 0;
    c.sounds.pad = { ...presetSound('pad', 0), attack: 0.001, attack2: 0.001, sustain: 1, sustain2: 1, release: 0.01, release2: 0.01 };
    for (const s of notes) Object.assign(c.patterns[0].steps[s], { active: true, gate });
    c.lfo = { ...c.lfo, rate: RATE('1/4'), shape: 1, vol: 1, ...lfo }; // square, 1/4 = 24000 frames
    c.lfoOn = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    return render(e, 0.6).l;
  };
  const peak = (l: Float32Array, a: number, b: number) => stats(l.subarray(a, b)).peak;

  it('RETRIG NOTE restarts the LFO on each note', () => {
    expect(peak(pad({ retrig: 0 }, [0, 2]), 13000, 23000)).toBeLessThan(1e-3); // song-locked: low half
    expect(peak(pad({ retrig: 1 }, [0, 2]), 13000, 23000)).toBeGreaterThan(0.01); // restarted: high half
  });

  it('FADE IN brings the modulation in gradually', () => {
    expect(peak(pad({ fade: 4 }, [0, 2]), 13000, 23000)).toBeGreaterThan(0.01);
  });

  it('CENTRE LOCK: the LFO runs once to the centre, then stays there', () => {
    const free = pad({}, [0], 8);
    const once = pad({ lock: 1 }, [0], 8);
    // The square's high half as before, then the centre (half level) instead of the low half ...
    expect(peak(once, 2000, 11000)).toBeCloseTo(peak(free, 2000, 11000), 3);
    expect(peak(free, 13000, 23000)).toBeLessThan(1e-3);
    const ratio = peak(once, 13000, 23000) / peak(once, 2000, 11000);
    expect(ratio).toBeGreaterThan(0.35);
    expect(ratio).toBeLessThan(0.6);
    // ... and it stays there (the next cycle's high half does not come back).
    expect(peak(once, 26000, 35000)).toBeLessThan(peak(once, 2000, 11000) * 0.6);
    expect(peak(free, 26000, 35000)).toBeGreaterThan(peak(free, 2000, 11000) * 0.6);
  });

  it('FREE: RATE in ms, whatever the tempo', () => {
    const l = pad({ free: 1, ms: 250 }, [0], 8); // a 12000-frame square
    expect(peak(l, 1000, 5000)).toBeGreaterThan(0.01);
    expect(peak(l, 7000, 11000)).toBeLessThan(1e-3);
    expect(peak(l, 13000, 17000)).toBeGreaterThan(0.01);
  });

  it('ACC MOD: a GHOST note moves the LFO less (none at full ACC MOD)', () => {
    const ghost = (acc: number) => {
      const p = kickProject([], { bpm: 120 });
      const c = p.channels[5];
      noFx(c);
      c.chord = 0;
      c.sounds.pad = { ...presetSound('pad', 0), attack: 0.001, attack2: 0.001, sustain: 1, sustain2: 1, release: 0.01, release2: 0.01 };
      Object.assign(c.patterns[0].steps[0], { active: true, gate: 8, velocity: 0.45 });
      c.lfo = { ...c.lfo, rate: RATE('1/4'), shape: 1, vol: 1, acc };
      c.lfoOn = true;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const l = render(e, 0.6).l;
      return peak(l, 13000, 23000) / peak(l, 2000, 11000);
    };
    expect(ghost(0)).toBeLessThan(0.01); // the low half silent
    expect(ghost(1)).toBeGreaterThan(0.8); // not moved: about as loud as the high half (the PAD drifts a little)
  });

  it('DEST / DEPTH: the LFO moves one of the track\'s sound knobs', () => {
    const cutoff = INSTRUMENTS.pad.params.findIndex((x) => x.id === 'cutoff') + 1;
    const run = (depth: number) => {
      const p = kickProject([], { bpm: 120 });
      const c = p.channels[5];
      noFx(c);
      c.chord = 0;
      c.sounds.pad = { ...presetSound('pad', 0), cutoff: 120, attack: 0.001, attack2: 0.001, sustain: 1, sustain2: 1, release: 0.01, release2: 0.01 };
      Object.assign(c.patterns[0].steps[0], { active: true, gate: 8 });
      c.lfo = { ...c.lfo, rate: RATE('1/4'), shape: 1, dest: cutoff, depth };
      c.lfoOn = true;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const l = render(e, 0.6).l;
      return peak(l, 4000, 11000) / peak(l, 15000, 23000);
    };
    expect(run(0.6)).toBeGreaterThan(2); // the high half opens the filter
    expect(run(-0.6)).toBeLessThan(0.5); // DEPTH below 0: the other way
  });

  it('POLARITY turns the LFO upside down', () => {
    const flipped = pad({ invert: 1 }, [0], 8);
    expect(peak(flipped, 2000, 11000)).toBeLessThan(1e-3); // the square's high half is now its low
    expect(peak(flipped, 13000, 23000)).toBeGreaterThan(0.01);
  });

  it('a track\'s LFO is its own: another track\'s does not move it', () => {
    const p = kickProject([], { bpm: 120 });
    const c = p.channels[5];
    noFx(c);
    c.chord = 0;
    c.sounds.pad = { ...presetSound('pad', 0), attack: 0.001, attack2: 0.001, sustain: 1, sustain2: 1, release: 0.01, release2: 0.01 };
    Object.assign(c.patterns[0].steps[0], { active: true, gate: 8 });
    c.lfoOn = true; // on, but its own LFO modulates nothing
    p.channels[6].lfo = { ...p.channels[6].lfo, rate: RATE('1/4'), shape: 1, vol: 1 };
    p.channels[6].lfoOn = true;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    expect(peak(render(e, 0.5).l, 13000, 23000)).toBeGreaterThan(0.01);
  });

  it('RETRIG NOTE on a synth: each note runs its own LFO (a new note does not restart the others\')', () => {
    // A low cutoff opened by FILTER MOD for the square's high half, then the centre (CENTRE LOCK).
    const play = (notes: [number, number][], lfo = true) => {
      const p = kickProject([], { bpm: 120 });
      const c = p.channels[5];
      noFx(c);
      c.chord = 0;
      c.volume = 0.2;
      c.sounds.pad = { ...presetSound('pad', 0), cutoff: 200, fenv: 0, drive: 1, attack: 0.001, attack2: 0.001, sustain: 1, sustain2: 1, release: 0.01, release2: 0.01 };
      for (const [s, n] of notes) Object.assign(c.patterns[0].steps[s], { active: true, gate: 8, note: n });
      c.lfo = { ...c.lfo, rate: RATE('1/4'), shape: 1, filter: 4, retrig: 1, lock: 1 };
      c.lfoOn = lfo;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 0.9).l;
    };
    const a = play([[0, 57]]);
    const b = play([[4, 64]]);
    const both = play([[0, 57], [4, 64]]);
    // The notes add up as played apart: note 2 (at 24000) opened only its own filter.
    let err = 0, sum = 0;
    for (let i = 24000; i < 40000; i++) { err += (both[i] - a[i] - b[i]) ** 2; sum += both[i] ** 2; }
    expect(sum).toBeGreaterThan(0);
    expect(err / sum).toBeLessThan(1e-4); // (-40 dB; one LFO for both would reopen note 1's filter)
    // ... and the LFO did open note 1's filter (it sounds otherwise than without it).
    const off = play([[0, 57]], false);
    expect(peak(a, 2000, 11000)).toBeGreaterThan(peak(off, 2000, 11000) * 1.5);
  });
});

describe('drum SWEEP (bipolar, v99)', () => {
  it('below 0 the hit rises into its pitch instead of falling', () => {
    const hit = (sweep: number) => {
      const d = new Drum(SR, KICK_PARAMS);
      const sound: Record<string, number> = { ...presetSound('kick', 0), c_level: 0, t_sweep: sweep, t_stime: 0.05 };
      for (const id in sound) d.setParam(id, sound[id]);
      d.noteOn(33, 1, 33, false);
      const l = new Float32Array(SR / 4);
      d.render(l, new Float32Array(SR / 4), 0, l.length);
      return l;
    };
    // Zero crossings in the first 20 ms: many when falling from far above, few when rising from far below.
    const crossings = (l: Float32Array) => { let n = 0; for (let i = 1; i < SR / 50; i++) if ((l[i - 1] < 0) !== (l[i] < 0)) n++; return n; };
    const flat = crossings(hit(0));
    expect(crossings(hit(60))).toBeGreaterThan(flat * 2);
    expect(crossings(hit(-60))).toBeLessThan(flat);
  });

  it('a v98 save keeps its SWEEP (the trim is taken again on the bipolar knob)', () => {
    const p = createDefaultProject();
    const kick = p.channels[0];
    kick.sounds.kick = { ...kick.sounds.kick!, t_sweep: 50 };
    kick.trims.kick = { ...kick.trims.kick, t_sweep: trimFor({ ...paramSpec('kick', 't_sweep')!, min: 0 }, 50, hiddenSound('kick', kick.sounds.kick, INSTRUMENTS.kick.params).t_sweep) };
    const stored = toStored(p) as unknown as Record<string, unknown>;
    stored.version = 98;
    const back = fromStored(JSON.parse(JSON.stringify(stored)))!.channels[0];
    expect(back.sounds.kick!.t_sweep).toBeCloseTo(50, 6);
    const spec = paramSpec('kick', 't_sweep')!;
    expect(applyTrim(spec, hiddenSound('kick', back.sounds.kick!, INSTRUMENTS.kick.params).t_sweep, back.trims.kick?.t_sweep)).toBeCloseTo(50, 6);
  });
});

describe('one LFO per track (v99 load)', () => {
  it('a v98 save: every track takes a copy of the shared LFO (SPREAD as each one\'s PHASE), its locks and lanes go to the tracks on it', () => {
    const p = createDefaultProject();
    p.channels[2].lfoOn = true;
    p.channels[5].lfoOn = true;
    p.channels[5].patterns[0].steps[3].locks = { 'l:rate': 4, 'l:spread': 0.2, cutoff: 900 };
    p.song.auto = { 'l:pitch': [[0, 1], [16, 3]], 'l:spread': [[0, 0]] };
    const stored = toStored(p) as unknown as Record<string, unknown>;
    stored.version = 98;
    stored.lfo = { rate: 9, shape: 2, morph: 0, fm: 0, vol: 0.5, pitch: 3, filter: 0, pan: 0, phase: 0.1, smooth: 0, fade: 0, retrig: 1, send: 0, spread: 0.5 };
    const back = fromStored(JSON.parse(JSON.stringify(stored)))!;
    expect(back.channels[0].lfo).toMatchObject({ rate: 9, shape: 2, vol: 0.5, pitch: 3, retrig: 1, invert: 0, lock: 0 });
    expect(back.channels[0].lfo.phase).toBeCloseTo(0.1, 9);
    expect(back.channels[2].lfo.phase).toBeCloseTo(0.1 + 0.5 * 2 / 8, 9);
    expect(back.channels[2].lfoOn).toBe(true);
    expect(back.channels[1].lfoOn).toBe(false);
    expect(back.channels[5].patterns[0].steps[3].locks).toEqual({ 'l:2:rate': 4, 'l:5:rate': 4, cutoff: 900 });
    expect(back.song.auto).toEqual({ 'l:2:pitch': [[0, 1], [16, 3]], 'l:5:pitch': [[0, 1], [16, 3]] });
    // ... and it saves and loads as it is now.
    const again = fromStored(JSON.parse(JSON.stringify(toStored(back))))!;
    expect(again.channels.map((c) => c.lfo)).toEqual(back.channels.map((c) => c.lfo));
  });
});

describe('hat head and RING', () => {
  const hat = (name: string, ring = false, extra: Record<string, number> = {}) => {
    const d = new Drum(SR, HAT_PARAMS);
    const sound: Record<string, number> = { ...presetSound('hat', INSTRUMENTS.hat.presets.findIndex((p) => p.name === name)), c_level: 0, ...extra };
    for (const id in sound) d.setParam(id, sound[id]);
    d.noteOn(33, 1, 33, ring);
    const l = new Float32Array(SR * 2);
    d.render(l, new Float32Array(SR * 2), 0, l.length);
    return l;
  };
  const diff = (a: Float32Array, b: Float32Array, from: number, to: number) => {
    let d = 0, e = 0;
    for (let i = from; i < to; i++) { d += (a[i] - b[i]) ** 2; e += a[i] ** 2 + b[i] ** 2; }
    return d / e;
  };

  it('every hat timbre starts as a hat; the tail is the cymbal', () => {
    const h = hat('HAT', false, { m_decay: 2 });
    const c = hat('CRASH', false, { m_decay: 2 });
    expect(diff(h, c, 0, 240)).toBeLessThan(diff(h, c, 9600, 12000) * 0.5);
  });

  it('RING adds the type\'s fixed extension to the decay (not a blown-out multiple)', () => {
    const tail = (l: Float32Array, t: number) => stats(l.subarray(SR * t, SR * t + 2400)).peak;
    const plain = hat('HAT', false);
    const ring = hat('HAT', true);
    expect(tail(plain, 0.3)).toBeLessThan(1e-3);
    expect(tail(ring, 0.3)).toBeGreaterThan(1e-3); // an open hat
    expect(tail(ring, 1.9)).toBeLessThan(tail(ring, 0.3) * 0.1); // ... fading out
  });
});

describe('ETHEREAL chord', () => {
  const chord = (name: string) => {
    const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
    const sound: Record<string, number> = { ...presetSound('pad', INSTRUMENTS.pad.presets.findIndex((p) => p.name === name)), sustain: 0.8, sustain2: 0.8 };
    for (const id in sound) s.setParam(id, sound[id]);
    for (const n of [57, 60, 64, 67]) s.noteOn(n, 0.8, 57);
    const l = new Float32Array(SR);
    s.render(l, new Float32Array(SR), 0, l.length);
    return { sound, l };
  };
  // Share of high-frequency energy (sample-to-sample differences against the signal).
  const brightness = (l: Float32Array) => {
    let d = 0, e = 0;
    for (let i = 1; i < l.length; i++) { d += (l[i] - l[i - 1]) ** 2; e += l[i] ** 2; }
    return d / e;
  };

  it('a 7x modulator over the body, stack 2 at 3x under 5x: a high shimmer, rendering cleanly', () => {
    const { sound, l } = chord('ETHEREAL');
    expect([sound.fmratio, sound.ratio2, sound.ratio3]).toEqual([7, 3, 5]);
    const st = stats(l);
    expect(st.nan).toBe(false);
    expect(st.peak).toBeGreaterThan(0.05);
    expect(st.peak).toBeLessThan(3);
    // The brightest of the bells (STRINGS is a saw: bright in another way).
    for (const other of ['WARM', 'TINE', 'GLASS']) expect(brightness(l), other).toBeGreaterThan(brightness(chord(other).l));
  });

  it('width is the type\'s own: every sound has the same DETUNE / UNISON', () => {
    for (const p of INSTRUMENTS.pad.presets) {
      const s = presetSound('pad', INSTRUMENTS.pad.presets.indexOf(p));
      expect([s.detune, s.unison], p.name).toEqual([0.25, 0]);
    }
  });
});

describe('no stab rule: SUSTAIN and RELEASE do what they say', () => {
  const padChord = (decay: number, releaseAt = SR) => {
    const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
    const sound = presetSound('pad', INSTRUMENTS.pad.presets.findIndex((p) => p.name === 'WARM'));
    for (const id in sound) s.setParam(id, sound[id]);
    s.setParam('attack', 0.001); s.setParam('attack2', 0.001);
    s.setParam('sustain', 0.8); s.setParam('sustain2', 0.8); // a held pad (CHORD defaults to stabs)
    s.setParam('decay', decay); s.setParam('decay2', decay);
    for (const n of [57, 60, 64]) s.noteOn(n, 1, 57);
    const l = new Float32Array(SR * 2);
    s.render(l, new Float32Array(SR * 2), 0, releaseAt);
    s.noteOff(57);
    s.render(l, new Float32Array(SR * 2), releaseAt, l.length);
    return l;
  };
  const at = (l: Float32Array, t: number) => stats(l.subarray(Math.round(SR * t), Math.round(SR * t) + 960)).peak;

  it('a short DECAY falls to SUSTAIN and holds there; RELEASE is as set', () => {
    const held = padChord(1.2);
    const short = padChord(0.1);
    expect(at(short, 0.5)).toBeGreaterThan(0.05);
    expect(at(short, 0.5)).toBeGreaterThan(at(held, 0.5) * 0.5);
    // Released at 50 ms: WARM's own RELEASE rings it out, not the short DECAY.
    const early = padChord(0.1, SR * 0.05);
    expect(at(early, 0.1)).toBeGreaterThan(1e-3);
  });
});

describe('bar position (for RESET)', () => {
  it('runs 0..1 over 16 steps and wraps', () => {
    const e = engineWith(kickProject([], { bpm: 120 })); // 6000 frames per step
    expect(e.barPhase).toBe(0);
    e.handleMessage({ type: 'transport', playing: true });
    render(e, 0.25); // 12000 frames = 2 steps
    expect(e.barPhase).toBeCloseTo(2 / 16, 1);
    render(e, 1.75); // 96000 frames total = 16 steps
    const p = e.barPhase; // at the bar line: just before or just after the wrap
    expect(Math.min(p, 1 - p)).toBeLessThan(0.01);
  });
});

describe('notes held past the loop end', () => {
  it('a note tied over the end of a 16-step loop keeps sounding into the next bar', () => {
    const p = kickProject([], { bpm: 120 }); // 6000 frames per step, loop = 96000
    const b = p.channels[4];
    noFx(b);
    b.sounds.bass = { ...b.sounds.bass!, attack: 0.002, attack2: 0.002, decay: 5, decay2: 5, sustain: 1, sustain2: 1, release: 0.005, release2: 0.005 };
    Object.assign(b.patterns[0].steps[14], { active: true, note: 45, gate: 4 }); // steps 14, 15, 0, 1
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const { l } = render(e, 2.6);
    const level = (a: number) => stats(l.subarray(a, a + 2000)).peak;
    expect(level(97000)).toBeGreaterThan(0.05); // step 0 of the second time round: still held
    expect(level(104000)).toBeGreaterThan(0.05); // step 1
    expect(level(110000)).toBeLessThan(1e-3); // released at step 2
  });
});

describe('pattern D', () => {
  it('older 3-pattern saves load with empty D-H; D plays when selected', () => {
    const p = kickProject([0]);
    const old = JSON.parse(JSON.stringify(toStored(p)));
    for (const c of old.channels) c.patterns = c.patterns.slice(0, 3);
    const loaded = fromStored(old)!;
    expect(loaded.channels[0].patterns).toHaveLength(NUM_PATTERNS);
    expect(loaded.channels[0].patterns[3].steps.some((s) => s.active)).toBe(false);
    loaded.channels[0].patterns[3].steps[2].active = true;
    const e = engineWith(loaded);
    e.handleMessage({ type: 'selectPattern', channel: 0, pattern: 3, immediate: true });
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.5).l), [12000]);
  });
});

describe('PERC track', () => {
  it('is pitched from the sequencer (keyboard step entry) and has its five sounds', () => {
    expect(stepsOnStrip('perc')).toBe(false);
    expect(stepsOnStrip('snare')).toBe(true);
    expect(INSTRUMENTS.perc.presets.map((p) => p.name)).toEqual(['LOW TOM', 'CONGA', 'COWBELL', 'TIMBALE', 'CLAVE']);
    const crossings = (note: number) => {
      const d = new Drum(SR, PERC_PARAMS);
      const sound = presetSound('perc', 0);
      for (const id in sound) d.setParam(id, sound[id]);
      d.setParam('c_level', 0);
      d.noteOn(note, 1, note);
      const l = new Float32Array(SR / 4);
      d.render(l, new Float32Array(SR / 4), 0, l.length);
      let c = 0;
      for (let i = 1; i < l.length; i++) if ((l[i - 1] < 0) !== (l[i] < 0)) c++;
      return c;
    };
    expect(crossings(48) / crossings(36)).toBeGreaterThan(1.8); // an octave up
  });

  it('a new project has 8 tracks: track 4 PERC, track 8 PLUCK', () => {
    const p = createDefaultProject();
    expect(p.channels.map((c) => c.instrument)).toEqual(['kick', 'snare', 'hat', 'perc', 'bass', 'pad', 'lead', 'pluck']);
    // Drums on FX 1, LEAD on FX 2; no LFO; PLUCK's delay dry (v91: no room).
    expect(p.channels.map((c) => c.bus)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(p.channels.every((c) => !c.lfoOn)).toBe(true);
    expect(p.channels[7].sounds.pluck!.dmix).toBeUndefined(); // no onboard delay (v93)
    expect(p.channels[7].sounds.pluck!.verb).toBeUndefined();
  });
});


describe('song mode', () => {
  // 120 BPM: a bar is 16 x 6000 = 96000 frames.
  const BAR = 96000;
  const songProject = (rows: { bars: number; patterns: number[] }[]) => {
    const p = kickProject([], { bpm: 120 });
    const k = p.channels[0];
    k.sounds.kick = { ...k.sounds.kick, t_decay: 0.01 };
    k.patterns[0].steps[0].active = true; // A: hit on step 1
    k.patterns[1].steps[4].active = true; // B: hit on step 5
    p.song = { rows: rows.map((r) => ({ bars: r.bars, patterns: [...r.patterns, -1, -1, -1, -1, -1, -1, -1].slice(0, 8) })) };
    return p;
  };
  const play = (p: Project, seconds: number, fromRow = 0) => {
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true, song: true, fromRow });
    return { e, l: render(e, seconds).l };
  };

  it('plays its rows in order for their bars, each restarting the row patterns', () => {
    const { l } = play(songProject([{ bars: 2, patterns: [0] }, { bars: 1, patterns: [1] }]), 6.1); // 2 s per bar
    near(onsets(l, 0.005, 1000), [0, BAR, 2 * BAR + 24000, 3 * BAR], 8); // A, A, B, then back to the top
  });

  it('a track set to off is silent for its row', () => {
    const { l } = play(songProject([{ bars: 1, patterns: [-1] }, { bars: 1, patterns: [0] }]), 2.1);
    near(onsets(l, 0.005, 1000), [BAR], 8);
  });

  it('starts from the chosen row and jumps at the next bar line', () => {
    const p = songProject([{ bars: 4, patterns: [0] }, { bars: 4, patterns: [1] }]);
    const { e, l } = play(p, 0.6, 1);
    expect(e.songRow).toBe(1);
    near(onsets(l, 0.005, 1000), [24000], 8);
    e.handleMessage({ type: 'songJump', row: 0 });
    const next = render(e, 1.6).l; // the jump lands at the next bar line (frame 96000)
    near(onsets(next, 0.005, 1000), [BAR - 28800], 8); // 28800 frames already played
    expect(e.songRow).toBe(0);
  });

  it('a track kept from the row before carries on through its pattern (the SONG strip), also when PLAY starts there', () => {
    const p = songProject([{ bars: 1, patterns: [0] }, { bars: 1, patterns: [0] }]);
    const a = p.channels[0].patterns[0];
    a.length = 32; // two bars: step 1, then step 5 of bar 2
    a.steps[20].active = true;
    near(onsets(play(p, 4.1).l, 0.005, 1000), [0, BAR, 2 * BAR], 8); // no keep: row 2 restarts it
    p.song.rows[1].keep = [1, 0, 0, 0, 0, 0, 0, 0];
    near(onsets(play(p, 4.1).l, 0.005, 1000), [0, BAR + 24000, 2 * BAR], 8);
    near(onsets(play(p, 1.1, 1).l, 0.005, 1000), [24000], 8); // from row 2: as far into it
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.song).toEqual(p.song);
  });

  it('a clip\'s FILL plays its pattern\'s last steps before the clip (from an empty bar: a pickup)', () => {
    const p = songProject([{ bars: 1, patterns: [0] }, { bars: 1, patterns: [0] }]);
    p.song.rows[1].entry = [{ fill: 1, fillLen: 12 }, null, null, null, null, null, null, null];
    near(onsets(play(p, 2.1).l, 0.005, 1000), [0, 24000, BAR], 8); // A's step 1, B's step 5, A
    p.song.rows[0].patterns[0] = -1;
    near(onsets(play(p, 2.1).l, 0.005, 1000), [24000, BAR], 8);
    p.song.rows[1].entry = [{ fill: 1, fillLen: 3 }, null, null, null, null, null, null, null];
    near(onsets(play(p, 2.1).l, 0.005, 1000), [BAR], 8); // B's last 3 steps: no hit
    const back = fromStored(JSON.parse(JSON.stringify(toStored(p))))!.song;
    expect(back).toEqual(p.song);
  });

  it('JAM AUTO-FILL: a note tied from the new pattern\'s last step round the loop holds on into it as it lands', () => {
    const level = (gate: number) => {
      const p = createDefaultProject();
      p.bpm = 120;
      p.master = 0.2;
      p.channels.forEach((c, n) => { c.patterns = c.patterns.map(() => emptyPattern(c.patterns[0].steps[0].note)); c.mute = n !== 4; });
      const b = p.channels[4].patterns[1]; // BASS B: its last step tied over B's steps 1-3
      Object.assign(b.steps[15], { active: true, gate });
      const e = engineWith(p);
      e.handleMessage({ type: 'setAutoFill', steps: 4, tracks: [false, false, false, false, true, false, false, false] });
      e.handleMessage({ type: 'transport', playing: true });
      render(e, 0.1);
      e.handleMessage({ type: 'selectPattern', channel: 4, pattern: 1, immediate: false });
      const l = render(e, 2.5).l.subarray(BAR - 4800 + 6000, BAR - 4800 + 17000); // B's steps 2-3
      return Math.sqrt(l.reduce((acc, v) => acc + v * v, 0) / l.length);
    };
    expect(level(4)).toBeGreaterThan(level(1) * 4); // held, not released at the bar line
  });

  it('JAM AUTO-FILL: before a switch lands the new pattern\'s last steps play; the playing pattern again keeps the fill', () => {
    const p = songProject([]);
    const run = (fill: number, cancelAt = -1) => {
      const e = engineWith(p);
      e.handleMessage({ type: 'setAutoFill', steps: fill, tracks: [true, false, false, false, false, false, false, false] });
      e.handleMessage({ type: 'transport', playing: true });
      const a = render(e, 0.1).l;
      e.handleMessage({ type: 'selectPattern', channel: 0, pattern: 1, immediate: false });
      if (cancelAt < 0) return onsets(Float32Array.from([...a, ...render(e, 4).l]), 0.005, 1000);
      const b = render(e, cancelAt).l;
      e.handleMessage({ type: 'selectPattern', channel: 0, pattern: 0, immediate: false });
      return onsets(Float32Array.from([...a, ...b, ...render(e, 2.5).l]), 0.005, 1000);
    };
    near(run(0), [0, BAR + 24000], 8);
    near(run(12), [0, 24000, BAR + 24000], 8);
    near(run(12, 1), [0, 24000, BAR], 8); // A again during the fill: A from its top at the loop end
    // SONG: no AUTO-FILL.
    const s = songProject([{ bars: 1, patterns: [0] }, { bars: 1, patterns: [1] }]);
    const e = engineWith(s);
    e.handleMessage({ type: 'setAutoFill', steps: 12, tracks: [true, false, false, false, false, false, false, false] });
    e.handleMessage({ type: 'transport', playing: true, song: true, fromRow: 0 });
    near(onsets(render(e, 4.1).l, 0.005, 1000), [0, BAR + 24000, 2 * BAR], 8);
  });

  it('pattern mode ignores the song; songs survive the stored format', () => {
    const p = songProject([{ bars: 1, patterns: [1] }]);
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    near(onsets(render(e, 0.5).l, 0.005, 1000), [0]); // pattern A as usual
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.song).toEqual(p.song);
  });
});

describe('drum RING follows the decay knobs', () => {
  it('a longer metal DECAY gives a longer ring tail', () => {
    const tail = (mDecay: number) => {
      const d = new Drum(SR, HAT_PARAMS);
      const sound: Record<string, number> = { ...presetSound('hat', INSTRUMENTS.hat.presets.findIndex((p) => p.name === 'HAT')), c_level: 0, m_decay: mDecay };
      for (const id in sound) d.setParam(id, sound[id]);
      d.noteOn(33, 1, 33, true);
      const l = new Float32Array(SR * 3);
      d.render(l, new Float32Array(SR * 3), 0, l.length);
      return stats(l.subarray(SR * 1.2, SR * 1.3)).peak;
    };
    expect(tail(0.4)).toBeGreaterThan(tail(0.07) * 3); // a longer DECAY rings longer
  });
});

describe('PLUCK and ARP', () => {
  it('CASCADE plays overlapping skips up (1 5 3 7) and down from the top', () => {
    const notesOf = (arp: number, chord: string) => {
      const p = kickProject([], { bpm: 120 });
      const t = p.channels[7];
      t.chord = CHORDS.findIndex((c) => c.name === chord);
      const e = engineWith(p);
      for (const [id, value] of Object.entries({ on: 1, mode: arp, rate: 3, oct: 0 })) e.handleMessage({ type: 'setArp', channel: 7, id: id as 'on', value });
      const played: number[] = [];
      e.watchNotes(7, (n) => played.push(n));
      e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
      render(e, 0.95); // 1/16 = 6000 frames: about 8 notes
      return played.slice(0, 8).map((n) => n - 48);
    };
    expect(notesOf(4, 'MAJ7')).toEqual([0, 7, 4, 11, 0, 7, 4, 11]); // 1 5 3 7
    expect(notesOf(5, 'MIN11')).toEqual([17, 10, 14, 7, 10, 3, 7, 0]); // 11 7 9 5 7 3 5 1
  });


  const arpEngine = (set: Record<string, number>, pattern?: number[], ch = 7) => {
    const p = kickProject([], { bpm: 120 });
    if (pattern) {
      const pat = p.channels[ch].patterns[1];
      pattern.forEach((n, i) => { if (n >= 0) Object.assign(pat.steps[i], { active: true, note: n }); });
      pat.length = pattern.length;
    }
    const e = engineWith(p);
    for (const [id, value] of Object.entries({ on: 1, mode: 1, rate: 3, oct: 0, ...set })) e.handleMessage({ type: 'setArp', channel: ch, id: id as 'on', value });
    const played: number[] = [];
    e.watchNotes(ch, (n) => played.push(n));
    return { e, played };
  };

  it('UP&DN plays the top and bottom notes twice', () => {
    const { e, played } = arpEngine({ mode: 7 });
    e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
    render(e, 0.95);
    // PLUCK's chord off: the note over 1 OCT is one note, so give it a chord.
    expect(played.length).toBeGreaterThan(4);
    const t = arpEngine({ mode: 7, oct: 2 });
    t.e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
    render(t.e, 0.95);
    expect(t.played.slice(0, 7).map((n) => n - 48)).toEqual([0, 12, 24, 24, 12, 0, 0]);
  });

  it('SOURCE plays a pattern moved in key from ROOT, and a new key moves it without restarting', () => {
    // Pattern B: C3 E3 G3 B3 (A minor: C D E F G A B), ROOT C3.
    const { e, played } = arpEngine({ src: 2, root: 48 }, [48, 52, 55, 59]);
    e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
    render(e, 0.49); // four ARP steps at 1/16
    expect(played.slice(0, 4)).toEqual([48, 52, 55, 59]); // ROOT's own note: as written
    // D3 held legato: one scale step up (D F A C), in time: the pattern carries on at its 1st step.
    e.handleMessage({ type: 'trigger', channel: 7, note: 50, velocity: 0.8 });
    render(e, 0.5);
    expect(played.slice(4, 8)).toEqual([50, 53, 57, 60]);
    // Empty steps are rests; a pattern of no notes plays nothing.
    const r = arpEngine({ src: 2, root: 48 }, [48, -1, -1, 55]);
    r.e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
    render(r.e, 0.49);
    expect(r.played).toEqual([48, 55]);
  });

  it('LATCH keeps the ARP playing after the key is let go, until it is switched off', () => {
    const { e, played } = arpEngine({ latch: 1 });
    e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
    render(e, 0.2);
    e.handleMessage({ type: 'release', channel: 7, note: 48 });
    const at = played.length;
    render(e, 0.5);
    expect(played.length).toBeGreaterThan(at + 2);
    e.handleMessage({ type: 'setArp', channel: 7, id: 'latch', value: 0 });
    const off = played.length;
    render(e, 0.5);
    expect(played.length).toBe(off);
  });

  it('the rhythm plays only its steps; GATE shortens the notes; ACCENT accents every n-th', () => {
    const count = (steps: number) => {
      const { e, played } = arpEngine({ steps });
      e.handleMessage({ type: 'trigger', channel: 7, note: 48, velocity: 0.8 });
      render(e, 1.99); // 16 ARP steps
      return played.length;
    };
    expect(count(0xffff)).toBe(16);
    expect(count(0x5555)).toBe(8);
    expect(count(0x0001)).toBe(1);
    // GATE: the second half of each step is quieter at 20 %.
    const late = (gate: number, ch = 6) => {
      const { e } = arpEngine({ gate }, undefined, ch);
      e.handleMessage({ type: 'trigger', channel: ch, note: 48, velocity: 0.8 });
      const { l } = render(e, 0.75);
      let sum = 0;
      for (let k = 1; k < 6; k++) for (let i = 0; i < 2000; i++) sum += l[k * 6000 + 3800 + i] ** 2;
      return sum;
    };
    expect(late(20)).toBeLessThan(late(100) * 0.5);
    // ACCENT: the first note is accented, so a soft key's first hit is louder.
    const first = (accent: number) => {
      const { e } = arpEngine({ accent }, undefined, 0);
      e.handleMessage({ type: 'trigger', channel: 0, note: 36, velocity: 0.45 });
      return stats(render(e, 0.1).l).peak;
    };
    expect(first(1)).toBeGreaterThan(first(0) * 1.3);
  });

  it('ARP plays only when on and its MODE is not OFF; on any track', () => {
    const count = (on: number, mode: number, ch: number) => {
      const p = kickProject([], { bpm: 120 });
      const e = engineWith(p);
      e.handleMessage({ type: 'setArp', channel: ch, id: 'on', value: on });
      e.handleMessage({ type: 'setArp', channel: ch, id: 'mode', value: mode });
      e.handleMessage({ type: 'setArp', channel: ch, id: 'oct', value: 1 });
      let n = 0;
      e.watchNotes(ch, () => n++);
      e.handleMessage({ type: 'trigger', channel: ch, note: 48, velocity: 0.8 });
      render(e, 0.5);
      return n;
    };
    expect(count(1, 0, 7)).toBe(1); // on, MODE OFF: one plain note
    expect(count(0, 1, 7)).toBe(1); // off
    expect(count(1, 1, 7)).toBeGreaterThan(4); // arpeggiates
    expect(count(1, 1, 0)).toBeGreaterThan(4); // the KICK too (over octaves)
  });


  it('has its five sounds, from steel to the FM donk; CHORD / NOTES and UNISON / DETUNE on its page, no ARP knobs', () => {
    expect(INSTRUMENTS.pluck.presets.map((p) => p.name)).toEqual(['STEEL', 'GLASS PLUCK', 'SAW PLUCK', 'SQUARE PLUCK', 'RAGE DONK']);
    const f = INSTRUMENTS.pluck.funcLayout;
    expect([INSTRUMENTS.pluck.layout[2], INSTRUMENTS.pluck.layout[14]]).toEqual(['track:chord', 'detune']);
    expect([...INSTRUMENTS.pluck.layout, ...f].some((id) => id?.startsWith('arp'))).toBe(false);
    const s = new Synth(SR, INSTRUMENTS.pluck.params, { voice: 0 });
    const donk = presetSound('pluck', 3);
    for (const id in donk) s.setParam(id, donk[id]);
    s.noteOn(45, 1, 45);
    const out = new Float32Array(SR);
    s.render(out, new Float32Array(SR), 0, out.length);
    expect(stats(out).nan).toBe(false);
    expect(stats(out).peak).toBeLessThan(2);
  });

  it('GLIDE: fully left is off, with fine control over short glides', () => {
    const spec = INSTRUMENTS.lead.params.find((p) => p.id === 'glide')!;
    expect(toValue(spec, 0)).toBe(0);
    expect(toValue(spec, 0.25)).toBeLessThan(0.2);
    expect(toNorm(spec, toValue(spec, 0.4))).toBeCloseTo(0.4, 6);
  });



  it('ROLL held below a hit a step (2:1) plays every other step from the press', () => {
    const p = kickProject([], { bpm: 120 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 2 };
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    render(e, 100 / SR);
    e.handleMessage({ type: 'holdRoll', channel: 0, on: true, note: 36 });
    near(onsets(render(e, 30000 / SR).l, 0.005, 1500), [6000, 18000]); // steps 2 and 4 (the render runs in whole blocks)
  });


  it('ARP steps through the held chord at its rate', () => {
    const p = kickProject([], { bpm: 120 }); // 1/16 = 6000 frames
    const t = p.channels[7];
    noFx(t);
    t.chord = CHORDS.findIndex((c) => c.name === 'MAJOR');
    t.sounds.pluck = { ...t.sounds.pluck!, decay: 0.03, decay2: 0.03, release: 0.01, release2: 0.01 };
    Object.assign(t.patterns[0].steps[0], { active: true, note: 45, gate: 4 });
    const e = engineWith(p);
    for (const [id, value] of Object.entries({ on: 1, mode: 1, rate: 3 })) e.handleMessage({ type: 'setArp', channel: 7, id: id as 'on', value });
    e.handleMessage({ type: 'transport', playing: true });
    const l = render(e, 0.5).l;
    near(onsets(l, 0.005, 1500), [0, 6000, 12000, 18000], 40); // three chord notes, then round again; stops with the gate
  });
});

describe('v12 slide flag', () => {

  it('a SLIDE note holds into the next note even after a gap', () => {
    const p = kickProject([], { bpm: 120 });
    const b = p.channels[4];
    noFx(b);
    b.sounds.bass = { ...b.sounds.bass!, sustain: 1, sustain2: 1, decay: 2, decay2: 2, release: 0.005, release2: 0.005 };
    Object.assign(b.patterns[0].steps[0], { active: true, note: 45, gate: 1, slide: true });
    Object.assign(b.patterns[0].steps[3], { active: true, note: 52, gate: 1 });
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    const l = render(e, 0.4).l;
    expect(stats(l.subarray(9000, 15000)).peak).toBeGreaterThan(0.05); // held through steps 2-3
  });
});

describe('FUNC layer and per-oscillator SUSTAIN / RELEASE', () => {
  it('every FUNC slot names a parameter of its type (16 slots)', () => {
    for (const k of SOUND_KINDS) {
      const entry = INSTRUMENTS[k];
      expect(entry.funcLayout.length).toBe(16);
      for (const id of entry.funcLayout) if (id && !id.startsWith('track:') && !id.startsWith('mix:')) expect(entry.params.some((p) => p.id === id), `${k}:${id}`).toBe(true);
      // Every type's FUNC layer holds its setup in the same slots.
      expect([entry.funcLayout[0], entry.funcLayout[8], entry.funcLayout[4], entry.funcLayout[12], entry.funcLayout[5], entry.funcLayout[13]], k)
        .toEqual(['track:preset', 'mix:dyn', 'track:live1', 'track:live2', 'track:live3', 'track:live4']);
    }
  });

  it('each oscillator releases on its own RELEASE', () => {
    const tail = (release2: number) => {
      const s = new Synth(SR, INSTRUMENTS.bass.params, { voice: 1 });
      for (const [id, v] of Object.entries({ shape: 0, fm: 0, sub: 0, detune: 0, cutoff: 20000, fenv: 0, sustain: 1, sustain2: 1, release: 0.005, release2, drive: 1 })) s.setParam(id, v);
      s.noteOn(45, 1, 45);
      const n = SR / 10;
      s.render(new Float32Array(n), new Float32Array(n), 0, n);
      s.noteOff(45);
      const l = new Float32Array(n);
      s.render(l, new Float32Array(n), 0, n);
      return stats(l.subarray(2000, 3000)).peak;
    };
    expect(tail(0.005)).toBeLessThan(1e-3);
    expect(tail(2)).toBeGreaterThan(0.05);
  });

});

describe('relative live knobs', () => {
  const kickTail = (offset: number, viaProject = false) => {
    const p = kickProject([0], { bpm: 120 });
    noFx(p.channels[0]);
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick!, t_decay: 0.3 };
    if (viaProject && offset) p.channels[0].liveOffset = { 'macro:decay': offset };
    const e = engineWith(p);
    if (!viaProject) e.handleMessage({ type: 'setOffset', channel: 0, id: 'macro:decay', value: offset });
    e.handleMessage({ type: 'transport', playing: true });
    return stats(render(e, 0.3).l.subarray(8000, 14000)).peak;
  };

  it('every macro target is a parameter of its type; CUTOFF / RESO / mixer stay absolute', () => {
    for (const k of SOUND_KINDS) {
      for (const m of LIVE_MACROS[k]) for (const t of m.targets) expect(INSTRUMENTS[k].params.some((p) => p.id === t.id), `${k} ${m.id} ${t.id}`).toBe(true);
      expect(liveTargets(k, 'cutoff')).toEqual([]);
      expect(liveTargets(k, 'reso')).toEqual([]);
      expect(liveTargets(k, 'mix:volume')).toEqual([]);
      for (const id of [...INSTRUMENTS[k].live, ...INSTRUMENTS[k].liveFunc]) {
        if (id.startsWith('macro:')) expect(LIVE_MACROS[k].some((m) => m.id === id), `${k} ${id}`).toBe(true);
      }
    }
  });

  it('a macro moves its targets by the distance turned from its anchor; a top target only over the far half', () => {
    const t = { id: 'x', amount: 1 };
    expect(liveContribution(t, 0.5, 0.2)).toBeCloseTo(0.5);
    expect(liveContribution({ ...t, amount: 0.5 }, -0.4, 0.5)).toBeCloseTo(-0.2);
    expect(liveContribution({ ...t, top: true }, 0.4, 0)).toBe(0); // anchor 0: starts at 0.5
    expect(liveContribution({ ...t, top: true }, 1, 0)).toBeCloseTo(1);
    // The anchor: where the targets sit on average (a negative amount counted from the top).
    expect(macroAnchor([{ id: 'a', amount: 1 }, { id: 'b', amount: -1 }, { id: 'c', amount: 1, top: true }], (id) => ({ a: 0.2, b: 0.4, c: 0.9 })[id])).toBeCloseTo(0.4);
    // HAT ATTACK: its attacks sit at the shortest, so the knob starts fully left.
    const hat = presetSound('hat', 0);
    expect(macroAnchor(liveTargets('hat', 'macro:attack'), (id) => toNorm(HAT_PARAMS.find((p) => p.id === id)!, hat[id]))).toBeCloseTo(0, 2);
  });

  it('DECAY pushes the kick longer / shorter around the sound as set', () => {
    const centre = kickTail(0);
    expect(kickTail(1)).toBeGreaterThan(centre * 1.5);
    expect(kickTail(-1)).toBeLessThan(centre * 0.5);
  });

  it('offsets load with the project, clamp at the limits and clear on a type change', () => {
    expect(kickTail(1, true)).toBeCloseTo(kickTail(1), 3);
    const p = kickProject([0], { bpm: 120 });
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick!, t_decay: 20 }; // at the top already
    p.channels[0].liveOffset = { 'macro:decay': 1, 'macro:punch': -1 };
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    expect(stats(render(e, 0.3).l).nan).toBe(false);
    const sound = { ...p.channels[0].sounds.kick!, t_decay: 0.3 };
    e.handleMessage({ type: 'setInstrument', channel: 0, kind: 'kick', sound });
    e.handleMessage({ type: 'transport', playing: false });
    e.handleMessage({ type: 'transport', playing: true });
    const after = stats(render(e, 0.3).l.subarray(8000, 14000)).peak;
    const q = kickProject([0], { bpm: 120 });
    q.channels[0].sounds.kick = sound;
    const fresh = engineWith(q);
    fresh.handleMessage({ type: 'transport', playing: true });
    expect(after).toBeCloseTo(stats(render(fresh, 0.3).l.subarray(8000, 14000)).peak, 2); // centred again (within the limiter's look-ahead)
  });

});

describe('layers: TIMBRE > INTENSITY (hidden) < SOUND page trims < live', () => {
  const at = (kind: 'pluck' | 'perc' | 'pad', anchor: string, intensity: number) => {
    const t = anchorPosition(kind, MACROS[kind].anchors.findIndex((a) => a.name === anchor));
    return macroSound(kind, t, intensity, INSTRUMENTS[kind].params);
  };
  const octaves = (a: number, b: number) => Math.abs(Math.log2(a / b));

  it('PLUCK INT (v78) moves only its carrier: CAR FB above the middle; FM LVL, filter, DRIVE, width stay the sound\'s', () => {
    const specs = INSTRUMENTS.pluck.params;
    for (const a of MACROS.pluck.anchors) {
      const mid = at('pluck', a.name, 0.5);
      expect(mid.cfeedback).toBe(0);
      for (const x of [0, 1]) {
        const s = at('pluck', a.name, x);
        for (const id of Object.keys(mid)) if (id !== 'ogain' && id !== 'cfeedback') expect(s[id], `${a.name} ${id} INT ${x}`).toBe(mid[id]);
      }
      expect(at('pluck', a.name, 0).cfeedback).toBe(0);
      expect(at('pluck', a.name, 0.75).cfeedback).toBeCloseTo(0.25, 6);
      expect(at('pluck', a.name, 1).cfeedback).toBeCloseTo(1, 6);
    }
    // The FM ratio steps as on the PAD: whole and half steps, an octave's detour between sounds.
    const ratios = new Set<number>();
    for (let k = 0; k <= 100; k++) ratios.add(macroSound('pluck', k / 100, 0.5, specs).fmratio);
    for (const r of ratios) expect(HALF_STEPS, `ratio ${r}`).toContain(r);
    expect(Math.max(...ratios)).toBeGreaterThanOrEqual(4);
  });

  it('PLUCK INT (v78): CZ rounds the wave below the middle, the plain wave from INT 50; CAR FB above', () => {
    const play = (x: number, cz = true, fm?: number) => {
      const s = new Synth(SR, INSTRUMENTS.pluck.params, { ...PLUCK_FIXED, cz: cz ? 2 : 0 });
      const sound: Record<string, number> = { ...presetSound('pluck', 2), ...macroSound('pluck', 0.5, x, INSTRUMENTS.pluck.params), intensity: x, dmix: 0, ...(fm === undefined ? {} : { fm }) };
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(45, 0.8, 45, false);
      const l = new Float32Array(SR / 4);
      s.render(l, new Float32Array(l.length), 0, l.length);
      return l;
    };
    const same = (a: Float32Array, b: Float32Array) => a.every((v, i) => v === b[i]);
    expect(same(play(0.5), play(0.5, false))).toBe(true); // INT 50: the plain wave, as designed
    expect(same(play(0.2), play(0.2, false))).toBe(false); // below: bent
    const diff = (a: Float32Array, b: Float32Array) => a.reduce((d, v, i) => d + (v - b[i]) ** 2, 0) / a.reduce((d, v) => d + v * v, 0);
    expect(diff(play(1, true, 0.6), play(0.5, true, 0.6))).toBeGreaterThan(0.01); // CAR FB heard with FM up
  });

  it('INTENSITY 0.5 is the sound as designed; 0 makes PERC dull thuds (less sweep, click, drive)', () => {
    const conga = at('perc', 'CONGA', 0.5);
    expect(conga.t_sweep).toBeCloseTo(MACROS.perc.anchors.find((a) => a.name === 'CONGA')!.values.t_sweep);
    const dull = at('perc', 'CONGA', 0);
    for (const id of ['t_sweep', 'c_level', 'c_tone']) expect(dull[id], id).toBeLessThan(conga[id]);
    expect(dull.drive).toBeLessThanOrEqual(conga.drive);
  });

  it('a SOUND page trim stays on top when TIMBRE moves', () => {
    const specs = INSTRUMENTS.pad.params;
    const spec = paramSpec('pad', 'cutoff')!;
    const sound: Record<string, number> = { ...presetSound('pad', 0) };
    const hiddenA = hiddenSound('pad', sound, specs).cutoff;
    const darker = hiddenA / 4; // two octaves down
    const trim = trimFor(spec, darker, hiddenA);
    sound.timbre = 0.6;
    const hiddenB = hiddenSound('pad', sound, specs).cutoff;
    expect(octaves(applyTrim(spec, hiddenB, trim), hiddenB)).toBeCloseTo(2, 1);
  });

  it('older saves derive trims that reproduce their values exactly', () => {
    // (On the PLUCK: the PAD's, LEAD's and BASS's sounds changed (v32, v58, v68), so theirs are rebuilt.)
    const p = createDefaultProject();
    const sound = { ...p.channels[7].sounds.pluck!, cutoff: 333, intensity: 0.2 };
    p.channels[7].sounds.pluck = sound;
    const old = { ...JSON.parse(JSON.stringify(toStored(p))), version: 41 };
    delete old.channels[7].trims;
    const q = fromStored(old)!.channels[7];
    expect(q.sounds.pluck!.cutoff).toBeCloseTo(333);
    const trims = q.trims.pluck!;
    const hidden = hiddenSound('pluck', q.sounds.pluck!, INSTRUMENTS.pluck.params);
    for (const id of macroIds('pluck', INSTRUMENTS.pluck.params)) {
      const spec = paramSpec('pluck', id)!;
      expect(applyTrim(spec, hidden[id], trims[id]), id).toBeCloseTo(q.sounds.pluck![id], 4);
    }
    expect(deriveTrims('pluck', presetSound('pluck', 1), INSTRUMENTS.pluck.params)).toEqual({});
  });

  it('live macros only push SOUND page parameters (or ones a page knob moves with it)', () => {
    for (const k of SOUND_KINDS) {
      const ids = [...INSTRUMENTS[k].layout, ...INSTRUMENTS[k].funcLayout].filter((id): id is string => !!id);
      const page = new Set([...ids, ...ids.flatMap((id) => linkedParams(k, id))]);
      for (const m of LIVE_MACROS[k]) for (const t of m.targets) expect(page.has(t.id), `${k} ${m.id} ${t.id}`).toBe(true);
    }
  });
});

describe('master limiter', () => {
  const sine = (amp: number, n: number) => {
    const l = new Float32Array(n);
    for (let i = 0; i < n; i++) l[i] = amp * Math.sin((2 * Math.PI * 110 * i) / SR);
    return l;
  };

  it('leaves a signal under the ceiling untouched (only delayed by the look-ahead)', () => {
    const lim = new Limiter(SR);
    const src = sine(0.8, SR);
    const l = src.slice();
    const r = src.slice();
    lim.process(l, r, l.length);
    let err = 0;
    for (let i = lim.len; i < l.length; i++) err = Math.max(err, Math.abs(l[i] - src[i - lim.len]));
    expect(err).toBeLessThan(1e-6);
  });

  it('holds a hot signal at the ceiling without overshoot', () => {
    const lim = new Limiter(SR);
    const l = sine(3, SR);
    const r = sine(3, SR);
    for (let i = 20000; i < 20100; i++) l[i] = 8; // a spike
    lim.process(l, r, l.length);
    expect(Math.max(...Array.from(l, Math.abs))).toBeLessThanOrEqual(CEILING + 1e-6);
    expect(lim.reduction).toBeLessThan(0.2);
  });

  it('the start project never goes over the ceiling', () => {
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: createStartProject() });
    e.handleMessage({ type: 'transport', playing: true });
    expect(stats(render(e, 4).l).peak).toBeLessThanOrEqual(CEILING + 1e-6);
  });
});

describe('LEAD: the FM pair engine (and the DX7 level curve PAD uses)', () => {
  /** High-frequency share: energy of the first difference over the energy. */
  const edge = (l: Float32Array) => {
    let d = 0, e = 0;
    for (let i = 1; i < l.length; i++) { d += (l[i] - l[i - 1]) ** 2; e += l[i] ** 2; }
    return d / e;
  };

  it('PAD FM LVL (v79): a square law, even across the knob, no big steps at the top', () => {
    expect(stackIndex(0)).toBe(0);
    expect(stackIndex(0.5)).toBeCloseTo(13 / 4, 9);
    expect(stackIndex(1)).toBeCloseTo(13, 9);
    // The last knob step (of 127) adds under 2 % (the DX7 curve's added 7 %).
    expect(stackIndex(1) / stackIndex(126 / 127)).toBeLessThan(1.02);
    // Every PAD sound keeps its v78 index (the DX7 curve at its old FM LVL).
    const old = [0.4, 0.45, 0.56, 0.55, 0.56];
    MACROS.pad.anchors.forEach((a, i) => expect(stackIndex(a.values.fm) / (13 * Math.pow(2, ((old[i] - 1) * 99) / 8)), a.name).toBeCloseTo(1, 2));
  });

  it('PAD / LEAD: FM ATK / FM DEC shape the modulation (a struck burst settling to FM LVL)', () => {
    for (const [kind, params, fixed] of [['lead', LEAD_PARAMS, LEAD_FIXED], ['pad', PAD_PARAMS, PAD_FIXED]] as const) {
      const brightness = (fmdecay: number) => {
        const s = new Synth(SR, params, fixed);
        const sound: Record<string, number> = { ...macroSound(kind, 0.5, 0.5, params), fm: 0.7, fmattack: 0.0005, fmdecay, cutoff: 20000, fenv: 0, attack: 0.001, attack2: 0.001 };
        for (const id in sound) s.setParam(id, sound[id]);
        s.noteOn(57, 1, 57, false);
        const l = new Float32Array(SR / 20); // the first 50 ms
        s.render(l, new Float32Array(l.length), 0, l.length);
        return edge(l.subarray(SR / 200));
      };
      expect(brightness(2), kind).toBeGreaterThan(brightness(0.002) * 3); // the old 0.6 -> 1x swing: under 2x
    }
  });

  it('TIMBRE steps FM ratios through related ratios between sounds (PLUCK; BASS / LEAD: FM RATIO is a knob)', () => {
    for (let t = 0; t <= 1; t += 0.05) {
      const s = macroSound('pluck', t, 0.5, INSTRUMENTS.pluck.params);
      for (const id of ['fmratio']) expect(RATIO_STEPS.some((r) => Math.abs(r - s[id]) < 1e-9), `${id} @${t}`).toBe(true);
    }
    expect(macroSound('lead', 0.5, 0.5, LEAD_PARAMS).fmratio).toBeUndefined();
  });
});

describe('LFO: odd rates, MORPH, FM MOD', () => {


  it('FM MOD swings the synths modulation level', () => {
    const render1 = (fmMod: number) => {
      const p = kickProject([], { bpm: 120 });
      const c = p.channels[6]; // LEAD
      noFx(c);
      c.sounds.lead = { ...presetSound('lead', 0), fm: 0.5 };
      c.patterns[0].steps[0].active = true;
      c.patterns[0].steps[0].gate = 16;
      c.lfoOn = true;
      c.lfo = { ...c.lfo, rate: RATE('1 BAR'), shape: 1, fm: fmMod };
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 0.4).l;
    };
    const a = render1(0);
    const b = render1(0.5);
    let diff = 0, level = 0;
    for (let i = 2000; i < a.length; i++) { diff += Math.abs(a[i] - b[i]); level += Math.abs(a[i]); }
    expect(diff / level).toBeGreaterThan(0.1);
    expect(stats(b).nan).toBe(false);
  });
});


describe('a fifth TIMBRE sound (v19)', () => {
  it('every type has five sounds, the new one where it blends', () => {
    const names = (k: SoundKind) => MACROS[k].anchors.map((a) => a.name);
    expect(names('hat')).toEqual(['RIDE', 'HAT', 'SPLASH', 'CRASH', 'CHINA']);
    expect(names('bass')).toEqual(['SINE', 'TRIANGLE', 'SAW', 'SQUARE', 'PULSE']);
    expect(names('snare')[1]).toBe('PICCOLO');
    expect(names('lead')).toEqual(['SINE', 'TRIANGLE', 'SAW', 'SQUARE', 'PULSE']);
    for (const k of SOUND_KINDS) expect(MACROS[k].anchors.length, k).toBe(5);
  });

});

describe('PAD on the 3 carrier engine', () => {
  it('plays chords cleanly on every sound; INTENSITY sets CARRIERS (0 = carrier 1 alone), not FM LVL', () => {
    for (let i = 0; i < 5; i++) {
      const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
      const sound = presetSound('pad', i);
      for (const id in sound) s.setParam(id, sound[id]);
      for (const n of [57, 60, 64, 67, 71]) s.noteOn(n, 0.8, 57);
      const l = new Float32Array(SR);
      s.render(l, new Float32Array(SR), 0, l.length);
      const st = stats(l);
      expect(st.nan, `pad ${i}`).toBe(false);
      expect(st.peak, `pad ${i}`).toBeGreaterThan(0.02);
    }
    // CARRIERS: 0.85 on every sound (no knob); INTENSITY 0 fades stack 2 out.
    for (let t = 0; t <= 1; t += 0.25) expect(macroSound('pad', t, 0.5, PAD_PARAMS).carriers).toBeCloseTo(0.85);
    expect(macroSound('pad', 0.5, 0, PAD_PARAMS).carriers).toBeLessThan(0.02); // 2 % of the sound's own (CONVERGE)
    // v78: INT moves only the carriers (CARRIERS, CAR FB): FM LVL is a knob again (the sound's
    // own, 0-1), the filter and DRIVE the player's.
    for (let t = 0; t <= 1; t += 0.25) {
      const mid = macroSound('pad', t, 0.5, PAD_PARAMS);
      expect(mid.fm).toBeLessThanOrEqual(0.58);
      for (const x of [0, 1]) {
        const s = macroSound('pad', t, x, PAD_PARAMS);
        for (const id of Object.keys(mid)) if (!['ogain', 'carriers', 'cfeedback'].includes(id)) expect(s[id], `TIMBRE ${t} ${id} INT ${x}`).toBe(mid[id]);
      }
    }
  });

  it('older saves take the new carrier ratios of their own TIMBRE position, without CRUSH', () => {
    const p = createDefaultProject();
    const warm = MACROS.pad.anchors.findIndex((a) => a.name === 'WARM') / 4;
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 80;
    const sound = stored.channels[5].sounds.pad;
    sound.timbre = warm;
    sound.crush = 0.5; // CRUSH from saves before v81 is dropped (the PAD had none)
    for (const id of ['ratio2', 'ratio3', 'feedback', 'carriers']) delete sound[id];
    const q = fromStored(stored)!.channels[5].sounds.pad!;
    expect(q.ratio3).toBe(0.5);
    expect(q.carriers).toBeCloseTo(0.85);
    expect(q.crush).toBe(0);
  });
});

describe('FX ROUTING and the CRUSH taper (v85)', () => {
  /** One note on track ch with this sound, the track's FX ROUTING `order`. */
  const play = (ch: number, kind: SoundKind, set: Record<string, number>, order: number, seconds = 0.6) => {
    const p = createDefaultProject();
    p.bpm = 120;
    p.master = 0.2;
    p.channels.forEach((c, n) => { c.patterns = c.patterns.map(() => emptyPattern(c.patterns[0].steps[0].note)); c.mute = n !== ch; });
    p.channels[ch].sounds[kind] = { ...p.channels[ch].sounds[kind], ...set };
    Object.assign(p.channels[ch].patterns[0].steps[0], { active: true, gate: INSTRUMENTS[kind].drum ? 1 : 4 });
    const e = engineWith(p);
    const orders = new Array(8).fill(-1);
    orders[ch] = order;
    e.handleMessage({ type: 'setChain', orders });
    e.handleMessage({ type: 'transport', playing: true });
    return render(e, seconds).l;
  };
  /** Energy of the sample-to-sample differences: how much fizz (highs) there is. */
  const highs = (x: Float32Array) => { let e = 0; for (let i = 1; i < x.length; i++) e += (x[i] - x[i - 1]) ** 2; return e; };


  it('drums: SPACE > FX plays exactly as FX > SPACE with AIR off; with AIR on the room is crushed too', () => {
    const dry = { crush: 0.8, drive: 3, air: 0 };
    expect(play(1, 'snare', dry, 0)).toEqual(play(1, 'snare', dry, 1));
    const wet = { crush: 0.8, drive: 3, air: 0.8 };
    const a = play(1, 'snare', wet, 0), b = play(1, 'snare', wet, 1);
    expect(stats(a).nan).toBe(false);
    expect(a).not.toEqual(b);
  });

  it('synths: FX > FLT puts the filter over CRUSH (far less fizz at a low CUTOFF); BASS has no third place', () => {
    const set = { crush: 1, cutoff: 300, reso: 0, fenv: 0 };
    const before = play(4, 'bass', set, 0), after = play(4, 'bass', set, 1);
    expect(highs(after)).toBeLessThan(highs(before) * 0.2);
    expect(play(4, 'bass', set, 2)).toEqual(after); // clamped to FX > FLT
  });

  it('PLUCK: FX > SPACE > FLT (one filter after the voices) plays, and differently', () => {
    const set = { cutoff: 400, reso: 0, fenv: 0.5, drive: 4 };
    const mid = play(7, 'pluck', set, 1, 1.5), last = play(7, 'pluck', set, 2, 1.5);
    expect(stats(last).nan).toBe(false);
    expect(last).not.toEqual(mid);
  });

  it('a v84 save: CRUSH values, locks and lanes on the new taper; tracks whose order is heard keep the old one', () => {
    const p = createDefaultProject();
    p.channels[4].sounds.bass = { ...p.channels[4].sounds.bass!, crush: 0.25 };
    p.channels[4].patterns[0].steps[0] = { ...p.channels[4].patterns[0].steps[0], active: true, locks: { crush: 0.25 } };
    p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick!, air: 0.5, drive: 2 };
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 84;
    stored.song.a = { 's:4:crush': [[0, 0.25]] };
    const q = fromStored(stored)!;
    expect(q.channels[4].sounds.bass!.crush).toBeCloseTo(0.5);
    expect(q.channels[4].patterns[0].steps[0].locks?.crush).toBeCloseTo(0.5);
    expect(q.song.auto?.['s:4:crush']?.[0][1]).toBeCloseTo(0.5);
    // BASS (CRUSH on): FLT > FX as before; KICK (AIR, DRIVE): FX > SPACE; the rest DEFAULT.
    expect(q.chain).toEqual([1, -1, -1, -1, 0, -1, -1, -1]);
    // A v85 save keeps what it says.
    expect(fromStored(JSON.parse(JSON.stringify(toStored(q))))!.chain).toEqual(q.chain);
  });
});

describe('DRIVE MODE: DIST / TAPE', () => {
  it('TAPE plays about as loud as DIST at the same DRIVE on every type, and duller', () => {
    const kinds: SoundKind[] = ['kick', 'snare', 'hat', 'perc', 'bass', 'pad', 'lead', 'pluck'];
    for (const [ch, kind] of kinds.entries()) {
      const sound = { ...createDefaultProject().channels[ch].sounds[kind] };
      for (const drive of [2, 10, 100]) {
        const dist = loudness(ch, kind, { ...sound, drive, drvmode: 0 });
        const tape = loudness(ch, kind, { ...sound, drive, drvmode: 1 });
        expect(Math.abs(tape - dist), `${kind} DRIVE ${drive}`).toBeLessThan(2.5);
      }
    }
    // The jungle kick blast: at DRIVE 40 TAPE has much less top than DIST (the sample-to-sample
    // change, against the level).
    const hit = (drvmode: number) => {
      const d = new Drum(SR, KICK_PARAMS);
      const base = presetSound('kick', 1);
      for (const id in base) d.setParam(id, base[id]);
      d.setParam('drive', 40);
      d.setParam('drvmode', drvmode);
      d.noteOn(33, 1, 33);
      const l = new Float32Array(SR / 2);
      d.render(l, new Float32Array(SR / 2), 0, l.length);
      let e = 0, dE = 0;
      for (let i = 1; i < l.length; i++) { e += l[i] * l[i]; dE += (l[i] - l[i - 1]) ** 2; }
      return dE / e;
    };
    expect(hit(1)).toBeLessThan(hit(0) * 0.6);
    // DIST is the default: a new project's sounds and an older save's play the plain tanh.
    expect(KICK_PARAMS.find((q) => q.id === 'drvmode')!.defaultValue).toBe(0);
  });
});

describe('SAFE LEVEL', () => {
  it('off by default; on, the master never passes its lower ceiling and loud music is held under it', () => {
    const loud = () => {
      const p = kickProject([0, 2, 4, 6, 8, 10, 12, 14], { bpm: 120 });
      p.master = 2;
      p.channels[0].volume = 2;
      return p;
    };
    const run = (db: number) => {
      const e = engineWith(loud());
      e.handleMessage({ type: 'setSafeLevel', db });
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 4);
    };
    const off = run(0);
    const peakDb = (x: Float32Array, from = 0) => 20 * Math.log10(stats(x.subarray(from)).peak);
    expect(peakDb(off.l)).toBeGreaterThan(-1.5); // the plain -1 dBFS limiter, as before
    const safe = run(12);
    expect(peakDb(safe.l)).toBeLessThanOrEqual(-13 + 0.05);
    // Held: after the loudness stage settles, the mix sits well under that ceiling.
    let e = 0;
    for (let i = SR * 2; i < SR * 4; i++) e += safe.l[i] * safe.l[i];
    expect(10 * Math.log10(e / (SR * 2))).toBeLessThan(-18);
  });
});

describe('v83 drum ties', () => {
  it('an older save\'s drum note lengths go back to one hit; synth ties stay', () => {
    const p = createDefaultProject();
    p.channels[0].patterns[0].steps[0] = { ...p.channels[0].patterns[0].steps[0], active: true, gate: 3 };
    p.channels[4].patterns[0].steps[0] = { ...p.channels[4].patterns[0].steps[0], active: true, gate: 3 };
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 82;
    const q = fromStored(stored)!;
    expect(q.channels[0].patterns[0].steps[0].gate).toBe(1);
    expect(q.channels[4].patterns[0].steps[0].gate).toBe(3);
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.channels[0].patterns[0].steps[0].gate).toBe(3);
  });
});

describe('CHORD / LEAD / PLUCK level, CHORD stabs, FLT DEC curve', () => {

  it('PAD holds its chords, fading in and out quickly', () => {
    expect(INSTRUMENTS.pad.name).toBe('PAD');
    const s = presetSound('pad', 0);
    expect(s.sustain).toBeGreaterThan(0.5);
    expect(s.attack).toBeLessThan(0.05);
    expect(s.release).toBeLessThan(0.3);
  });

  it('FLT DEC: 1 s sits at the middle of the knob, the range is unchanged', () => {
    const spec = paramSpec('pad', 'fdecay')!;
    expect(toValue(spec, 0.5)).toBeCloseTo(1, 3);
    expect(toValue(spec, 0)).toBeCloseTo(0.002);
    expect(toValue(spec, 1)).toBeCloseTo(10);
    expect(toNorm(spec, 1)).toBeCloseTo(0.5, 3);
  });
});

describe('PERC: INTENSITY at the top makes warped clangs', () => {
  const hit = (t: number, x: number) => {
    const d = new Drum(SR, PERC_PARAMS);
    const sound = { ...presetSound('perc', 0), ...macroSound('perc', t, x, PERC_PARAMS) };
    for (const id in sound) d.setParam(id, sound[id]);
    d.noteOn(36, 1, 36);
    const l = new Float32Array(SR / 2);
    d.render(l, new Float32Array(l.length), 0, l.length);
    return l;
  };
  const edge = (l: Float32Array) => {
    let d = 0, e = 0;
    for (let i = 1; i < l.length; i++) { d += (l[i] - l[i - 1]) ** 2; e += l[i] ** 2; }
    return d / (e || 1);
  };

  it('every sound turns metallic and wild in the top quarter, and renders cleanly', () => {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const top = macroSound('perc', t, 1, PERC_PARAMS);
      expect(top.m_level, `t=${t}`).toBeGreaterThanOrEqual(0.8 - 1e-9);
      expect(top.t_sweep, `t=${t}`).toBeGreaterThan(20);
      expect(top.t_sweep, `t=${t}`).toBeLessThanOrEqual(24); // gnarly, not out of control
      expect(top.drive, `t=${t}`).toBeLessThanOrEqual(6 + 1e-9);
      const wild = hit(t, 1);
      expect(stats(wild).nan).toBe(false);
      expect(edge(wild), `t=${t}`).toBeGreaterThan(edge(hit(t, 0.5)) * 2);
    }
    // ... but up to 75 % it stays close to the designed sound.
    expect(macroSound('perc', 0, 0.75, PERC_PARAMS).m_level).toBeCloseTo(0.15, 2);
  });
});

describe('PERC: one octave whatever the TIMBRE', () => {
  it('every sound (and every position between) has the same pitch, so a line keeps its notes', () => {
    for (let t = 0; t <= 1.0001; t += 0.05) {
      const s = macroSound('perc', t, 0.5, PERC_PARAMS);
      expect(s.t_pitch, `@${t.toFixed(2)}`).toBeCloseTo(130.81, 2);
      expect(s.m_pitch, `@${t.toFixed(2)}`).toBeUndefined(); // the metal is an INTERVAL above the tone
    }
    expect(presetSound('perc', 3).m_interval).toBe(12);
  });

  const pitchOf = (extra: Record<string, number>, layer: 't' | 'm') => {
    const d = new Drum(SR, PERC_PARAMS);
    const sound: Record<string, number> = { ...presetSound('perc', 0), t_sweep: 0, c_level: 0, drive: 1, ...extra };
    if (layer === 'm') Object.assign(sound, { t_level: 0, m_level: 1, m_mode: 0, m_spread: 0, m_noise: 0, m_tone: 30 });
    for (const id in sound) d.setParam(id, sound[id]);
    d.noteOn(48, 1, 48);
    const l = new Float32Array(SR / 4);
    d.render(l, new Float32Array(l.length), 0, l.length);
    let crossings = 0;
    for (let i = 1; i < l.length; i++) if (l[i - 1] < 0 && l[i] >= 0) crossings++;
    return crossings * 4;
  };

  it('DETUNE moves the metal off the tone; the tone stays on the step\'s note', () => {
    expect(pitchOf({}, 't')).toBeCloseTo(261.6, -1); // note 48 = an octave above C3
    expect(pitchOf({ detune: 1 }, 't')).toBeCloseTo(261.6, -1);
    expect(pitchOf({}, 'm')).toBeCloseTo(523.2, -1); // an octave above
    expect(pitchOf({ detune: 1 }, 'm')).toBeCloseTo(523.2 * Math.pow(2, 1 / 12), -1);
    expect(pitchOf({ m_interval: 7 }, 'm')).toBeCloseTo(261.6 * Math.pow(2, 7 / 12), -1);
  });
});

describe('drum BALANCE', () => {
  const energy = (balance: number, layers: Record<string, number>) => {
    const d = new Drum(SR, KICK_PARAMS);
    const sound: Record<string, number> = { ...presetSound('kick', 2), ...layers, balance };
    for (const id in sound) d.setParam(id, sound[id]);
    d.noteOn(33, 1, 33);
    const l = new Float32Array(SR / 4);
    d.render(l, new Float32Array(l.length), 0, l.length);
    return l.reduce((a, v) => a + v * v, 0);
  };

  it('centre = as designed; each end leaves one element alone', () => {
    expect(energy(0.5, { c_level: 0 })).toBeCloseTo(energy(0, { c_level: 0 }), 6); // left: the tone at full
    expect(energy(1, { c_level: 0 })).toBe(0); // right: no tone
    expect(energy(0, { t_level: 0 })).toBe(0); // left: no click
    expect(energy(0.75, {})).toBeLessThan(energy(0.5, {}));
  });
});

describe('ghost and accent shape the sound, not only its level', () => {
  const hit = (kind: SoundKind, velocity: number, preset = 0) => {
    const d = new Instrument(kind, SR);
    const sound = presetSound(kind, preset);
    for (const id in sound) d.setParam(id, sound[id]);
    d.noteOn(kind === 'kick' || kind === 'snare' || kind === 'hat' ? 33 : 45, velocity, 45);
    const l = new Float32Array(SR), r = new Float32Array(SR);
    d.render(l, r, 0, SR);
    return l;
  };
  /** Frames until the hit falls 40 dB under its peak. */
  const length = (l: Float32Array) => {
    const p = stats(l).peak;
    let last = 0;
    for (let i = 0; i < l.length; i++) if (Math.abs(l[i]) > p * 0.01) last = i;
    return last;
  };
  /** High-frequency share: the first difference's energy over the energy. */
  const edge = (l: Float32Array, n = 2400) => {
    let d = 0, e = 0;
    for (let i = 1; i < n; i++) { d += (l[i] - l[i - 1]) ** 2; e += l[i] ** 2; }
    return d / e;
  };

  it('a drum GHOST dies sooner and strikes softer (less click); an ACCENT rings longer; NORMAL as before', () => {
    for (const kind of ['kick', 'snare', 'hat'] as const) {
      const ghost = hit(kind, 0.45), normal = hit(kind, 0.8), accent = hit(kind, 1);
      expect(length(ghost), kind).toBeLessThan(length(normal) * 0.85);
      expect(length(accent), kind).toBeGreaterThan(length(normal) * 1.03);
    }
    // The KICK's click (PUNCH has one): a ghost's attack is duller than a normal hit's.
    expect(edge(hit('kick', 0.45, 2), 240)).toBeLessThan(edge(hit('kick', 0.8, 2), 240) * 0.8);
  });

  it('a synth GHOST opens its filter less, an ACCENT more (the filter envelope x0.5 / x1.5)', () => {
    const bright = (velocity: number) => {
      const s = new Instrument('bass', SR);
      for (const [id, v] of Object.entries({ ...presetSound('bass', 5), cutoff: 300, fenv: 1, fdecay: 0.3 })) s.setParam(id, v);
      s.noteOn(45, velocity, 45);
      const l = new Float32Array(SR / 4), r = new Float32Array(SR / 4);
      s.render(l, r, 0, l.length);
      return edge(l);
    };
    expect(bright(0.45)).toBeLessThan(bright(0.8) * 0.8);
    expect(bright(1)).toBeGreaterThan(bright(0.8) * 1.2);
  });
});

describe('ACC/GHOST depth (per track)', () => {
  it('scales how far accents and ghosts sit from a normal hit, both ways at once', () => {
    expect(dynVelocity(0.8, 0)).toBe(0.8);
    expect(dynVelocity(1, 0)).toBeCloseTo(0.8);
    expect(dynVelocity(0.45, 0)).toBeCloseTo(0.8);
    expect(dynVelocity(1, 1)).toBe(1);
    const db = (v: number) => 20 * Math.log10(v / 0.8);
    expect(db(dynVelocity(1, 2))).toBeCloseTo(2 * db(1));
    expect(db(dynVelocity(0.45, 2))).toBeCloseTo(2 * db(0.45));
  });

  it('a track at 0 % plays accents, normal hits and ghosts at one level', () => {
    const peak = (velocity: number, dyn: number) => {
      const p = kickProject([0], { bpm: 120 });
      p.channels[0].dynamics = dyn;
      p.channels[0].patterns[0].steps[0].velocity = velocity;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 0.2).l).peak;
    };
    expect(peak(1, 0)).toBeCloseTo(peak(0.8, 0), 3);
    expect(peak(0.45, 0)).toBeCloseTo(peak(0.8, 0), 3);
    expect(peak(0.45, 200)).toBeLessThan(peak(0.45, 100));
    const p = createDefaultProject();
    p.channels[2].dynamics = 150;
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.channels[2].dynamics).toBe(150);
  });
});

describe('PLAY mode RING / SLIDE (all notes)', () => {
  it('RING on a track makes every hit ring, without touching the steps', () => {
    const tail = (force: boolean) => {
      const p = kickProject([0], { bpm: 120 });
      p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.05, c_level: 0 };
      const e = engineWith(p);
      if (force) e.handleMessage({ type: 'setForce', channel: 0, ring: true, slide: false });
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 0.4).l.subarray(SR * 0.3)).peak;
    };
    expect(tail(true)).toBeGreaterThan(tail(false) * 10 + 1e-4);
  });

  it('ACCENT / GHOST play every hit at that dynamic', () => {
    const peak = (velocity?: number) => {
      const p = kickProject([0], { bpm: 120 });
      const e = engineWith(p);
      if (velocity) e.handleMessage({ type: 'setForce', channel: 0, ring: false, slide: false, velocity });
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 0.2).l).peak;
    };
    expect(peak(1)).toBeGreaterThan(peak() * 1.1);
    expect(peak(0.45)).toBeLessThan(peak() * 0.75);
  });

  it('ROLL in PLAY rolls through consecutive hits, the last one ending it; lone hits stay single', () => {
    const run = (force: boolean) => {
      const p = kickProject([0, 1, 2, 6], { bpm: 120 });
      p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 4 }; // 1:2
      const e = engineWith(p);
      if (force) e.handleMessage({ type: 'setForce', channel: 0, ring: false, slide: true });
      e.handleMessage({ type: 'transport', playing: true });
      return onsets(render(e, 0.8).l, 0.005, 1500);
    };
    near(run(false), [0, 6000, 12000, 36000]);
    // Steps 1-2 roll (2 hits each), step 3 ends it with one hit; step 7 has nothing after it.
    near(run(true), [0, 3000, 6000, 9000, 12000, 36000]);
  });

  it('ROLL in PLAY carries on past the loop end: step 16 rolls into step 1 (or 17), which ends it', () => {
    const run = (steps: number[], len: number) => {
      const p = kickProject(steps, { bpm: 120 });
      p.channels[0].patterns[0].length = len;
      p.channels[0].sounds.kick = { ...p.channels[0].sounds.kick, t_decay: 0.01, c_level: 0, rolldiv: 4 }; // 1:2
      const e = engineWith(p);
      e.handleMessage({ type: 'setForce', channel: 0, ring: false, slide: true });
      e.handleMessage({ type: 'transport', playing: true });
      return onsets(render(e, 2.2).l, 0.005, 1500);
    };
    // 16 steps (6000 frames each): 1 and 16 hit. Step 1 is lone at first; 16 rolls into the next 1.
    near(run([0, 15], 16), [0, 90000, 93000, 96000]);
    // 32 steps: 16 rolls into 17, which ends it.
    near(run([15, 16], 32), [90000, 93000, 96000]);
  });
});

describe('KEY chords', () => {
  it('stack thirds along SCALE\'s minor from the note played, and follow the root', () => {
    const key7 = CHORD_LIST.indexOf('KEY7');
    expect(chordVoicing(key7, 6, 45)).toEqual([0, 3, 7, 10]); // A: Am7
    expect(chordVoicing(key7, 6, 48)).toEqual([0, 4, 7, 11]); // C: Cmaj7
    expect(chordVoicing(key7, 6, 52)).toEqual([0, 3, 7, 10]); // E: Em7
    expect(chordVoicing(key7, 6, 47)).toEqual([0, 3, 6, 10]); // B: Bm7b5
    expect(chordVoicing(key7, 2, 48)).toEqual([0, 7]); // NOTES 2: root and 5th
    expect(chordVoicing(key7, 6, 46, 10)).toEqual([0, 3, 7, 10]); // A# minor: A#m7
    expect(chordVoicing(CHORD_LIST.indexOf('KEY9'), 6, 50)).toEqual([0, 3, 7, 10, 14]); // D: Dm9
    expect(chordVoicing(CHORD_LIST.indexOf('MIN7'), 6, 48)).toEqual([0, 3, 7, 10]); // fixed chords as before
  });
});

describe('DRIVE level compensation', () => {
  it('every type ends up only a little louder at full DRIVE (about +2.5 dB on average)', () => {
    for (const k of SOUND_KINDS) {
      const e = INSTRUMENTS[k];
      const max = e.params.find((p) => p.id === 'drive')!.max;
      const rises = e.presets.map((_, pi) => {
        const rms = (d: number) => {
          const inst = create(e);
          const s: Record<string, number> = { ...presetSound(k, pi), drive: d, crush: 0 };
          if (!e.drum) { s.sustain = 0.7; s.sustain2 = 0.7; }
          for (const id in s) inst.setParam(id, s[id]);
          inst.noteOn(e.drum ? (e.pitched ? 36 : 33) : 48, 0.8, e.drum ? (e.pitched ? 36 : 33) : 48, false);
          const l = new Float32Array(SR / 4);
          inst.render(l, new Float32Array(l.length), 0, l.length);
          return Math.sqrt(l.reduce((a, v) => a + v * v, 0) / l.length);
        };
        return 20 * Math.log10(rms(max) / rms(1));
      });
      const avg = rises.reduce((a, b) => a + b, 0) / rises.length;
      expect(avg, k).toBeGreaterThan(1);
      expect(avg, k).toBeLessThan(4.5);
      for (const r of rises) expect(r, k).toBeLessThan(12);
    }
  });

});

describe('CHORD carrier feedback (INT top half)', () => {
  const note = (name: string, intensity: number, cfb?: number) => {
    const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
    const t = anchorPosition('pad', MACROS.pad.anchors.findIndex((a) => a.name === name));
    const sound: Record<string, number> = {
      ...presetSound('pad', 0), ...macroSound('pad', t, intensity, PAD_PARAMS),
      fm: 0, carriers: 0, cutoff: 20000, fenv: 0, detune: 0, unison: 0, sustain: 1, sustain2: 1,
    };
    if (cfb !== undefined) sound.cfeedback = cfb;
    for (const id in sound) s.setParam(id, sound[id]);
    s.noteOn(57, 1, 57);
    const l = new Float32Array(SR / 2);
    s.render(l, new Float32Array(l.length), 0, l.length);
    return { l: l.subarray(SR / 4), sound };
  };
  const bright = (l: Float32Array) => {
    let d = 0, e = 0;
    for (let i = 1; i < l.length; i++) { d += (l[i] - l[i - 1]) ** 2; e += l[i] ** 2; }
    return d / e;
  };
  // Similarity of the signal to itself one period later (1 = perfectly periodic, no fizz).
  const periodic = (l: Float32Array) => {
    const p = Math.round(SR / 220);
    let a = 0, b = 0;
    for (let i = 0; i + p < l.length; i++) { a += l[i] * l[i + p]; b += l[i] * l[i]; }
    return a / b;
  };

  it('is off up to the middle and rises in the top half', () => {
    for (const x of [0, 0.25, 0.5]) expect(note('GLASS', x).sound.cfeedback, `${x}`).toBeCloseTo(0);
    expect(note('GLASS', 0.75).sound.cfeedback).toBeCloseTo(0.25);
    expect(note('GLASS', 1).sound.cfeedback).toBeCloseTo(1);
  });

  it('turns a sine carrier bright and saw-like, still a clean pitched tone', () => {
    const plain = note('GLASS', 0.5, 0).l;
    const full = note('GLASS', 0.5, 1).l;
    expect(bright(full)).toBeGreaterThan(bright(plain) * 3);
    expect(periodic(full)).toBeGreaterThan(0.95);
    expect(stats(full).nan).toBe(false);
  });
});

describe('v24 knob review', () => {
  it('NOTES adds chord tones in order: root, 5th, 3rd, 7th, 9th, 11th', () => {
    const min9 = CHORD_LIST.indexOf('MIN9');
    expect([1, 2, 3, 4, 5, 6].map((n) => chordVoicing(min9, n))).toEqual([
      [0], [0, 7], [0, 3, 7], [0, 3, 7, 10], [0, 3, 7, 10, 14], [0, 3, 7, 10, 14],
    ]);
    expect(chordVoicing(CHORD_LIST.indexOf('MAJ11'), 6)).toEqual([0, 4, 7, 11, 14, 17]);
    expect(chordVoicing(0, 6)).toEqual([0]);
  });

  it('PERC metal rings halfway between the body and the click (BD DEC lengthens a cowbell)', () => {
    const bell = (tDecay: number) => {
      const d = new Drum(SR, PERC_PARAMS);
      const s: Record<string, number> = { ...presetSound('perc', INSTRUMENTS.perc.presets.findIndex((p) => p.name === 'COWBELL')), t_level: 0, c_level: 0, m_level: 1, t_decay: tDecay };
      for (const id in s) d.setParam(id, s[id]);
      d.noteOn(48, 1, 48);
      const l = new Float32Array(SR);
      d.render(l, new Float32Array(SR), 0, SR);
      return stats(l.subarray(SR * 0.3, SR * 0.35)).peak;
    };
    expect(bell(1.2)).toBeGreaterThan(bell(0.3) * 5);
  });

});

describe('BASS / PLUCK: one envelope, envelope filter, sidechain, onboard FX', () => {
  const rms = (l: Float32Array, a: number, b: number) => {
    let e = 0;
    for (let i = a; i < b; i++) e += l[i] * l[i];
    return Math.sqrt(e / (b - a));
  };
  const synth = (kind: 'bass' | 'pluck', values: Record<string, number>) => {
    const entry = INSTRUMENTS[kind];
    const s = create(entry);
    const sound = { ...presetSound(kind, 0), ...values };
    for (const id in sound) s.setParam(id, sound[id]);
    s.setTempo?.(120);
    return s;
  };
  const play = (s: ReturnType<typeof synth>, seconds: number, noteSeconds: number, velocity = 1) => {
    const n = Math.floor(seconds * SR);
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    s.noteOn(45, velocity, 45, false);
    const off = Math.floor(noteSeconds * SR);
    for (let at = 0; at < n; at += BLOCK) {
      if (at === Math.floor(off / BLOCK) * BLOCK) s.noteOff(-1);
      const end = Math.min(n, at + BLOCK);
      const bl = new Float32Array(end - at);
      const br = new Float32Array(end - at);
      s.render(bl, br, 0, end - at);
      s.post?.(bl, br, end - at);
      l.set(bl, at);
      r.set(br, at);
    }
    return l;
  };

  it('a KICK hit ducks the BASS by DUCK (even with the kick turned down)', () => {
    const run = (duck: number) => {
      const p = kickProject([4], { bpm: 120 });
      p.channels[0].volume = 0;
      const bass = p.channels[4];
      bass.sounds.bass = { ...presetSound('bass', 0), sustain: 1, duck, duckrel: 0.3 };
      bass.patterns[0].steps[0].active = true;
      bass.patterns[0].steps[0].gate = 16;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 1.2).l;
    };
    const dry = run(0);
    const ducked = run(1);
    const at = 24000 + 400;
    expect(rms(dry, at, at + 2000)).toBeGreaterThan(0.01);
    expect(rms(ducked, at, at + 2000)).toBeLessThan(rms(dry, at, at + 2000) * 0.15);
    // ... and it recovers after DUCK REL.
    expect(rms(ducked, 24000 + 18000, 24000 + 20000)).toBeGreaterThan(rms(dry, 24000 + 18000, 24000 + 20000) * 0.8);
  });

  it('the BASS filter has its own envelope: FLT DEC sets it, the amp DECAY does not (v38)', () => {
    const bright = (decay: number, fdecay: number) => {
      const l = play(synth('bass', { shape: 2, sustain: 1, cutoff: 200, reso: 0.2, fenv: 2, decay, fdecay }), 0.6, 0.6);
      let d = 0, e = 0;
      for (let i = SR * 0.1; i < SR * 0.25; i++) { d += (l[i] - l[i - 1]) ** 2; e += l[i] ** 2; }
      return d / e;
    };
    // Acid: notes held (SUSTAIN 1) while the filter snaps shut.
    expect(bright(1, 1.5)).toBeGreaterThan(bright(1, 0.08) * 2);
    expect(bright(3, 0.08)).toBeCloseTo(bright(0.5, 0.08), 2);
  });

  it('root-locked FM (carrier 3, modulator 2) keeps 2 : 3 on the note: nothing below it', () => {
    const mag = (l: Float32Array, f: number) => {
      let re = 0, im = 0;
      const a = Math.floor(SR * 0.1), b = Math.floor(SR * 0.5);
      for (let i = a; i < b; i++) { re += l[i] * Math.cos((2 * Math.PI * f * i) / SR); im += l[i] * Math.sin((2 * Math.PI * f * i) / SR); }
      return Math.hypot(re, im) / (b - a);
    };
    // The pair alone (BODY off: its sine on the note would hide the pair's own partials).
    const base = { shape: 0, fm: 1, fenv: 1, fdecay: 2, sustain: 1, decay: 2, cutoff: 12000, reso: 0, sub: 0, drive: 1, detune: 0, unison: 0, body: 0 };
    const f = midiToHz(45) * Math.pow(2, (presetSound('bass', 0).octave ?? 4) - 4);
    // At NORMAL velocity (an accent deepens the FM envelope).
    const plain = play(synth('bass', { ...base, fmratio: 2 / 3 }), 0.6, 0.6, 0.8);
    const locked = play(synth('bass', { ...base, fmratio: 2, cratio: 3 }), 0.6, 0.6, 0.8);
    // Plain 2 : 3 has a root an octave and a fifth down; root-locked has nothing below the note.
    expect(mag(plain, f / 3)).toBeGreaterThan(mag(plain, f) * 0.2);
    expect(mag(locked, f / 3)).toBeLessThan(mag(locked, f) * 0.02);
    expect(mag(locked, f)).toBeGreaterThan(0.01);
  });

  it('BASS (v70): FM RATIO is a knob of in-tune pairs (nothing below the note); INT leaves FM LVL alone', () => {
    const specs = INSTRUMENTS.bass.params;
    const ratio = paramSpec('bass', 'fmpair')!;
    expect(ratio.options).toEqual(['1:1', '1:2', '1:3', '3:2', '3:4', '1:4', '1:5', '1:7']);
    // Every pair but 1 : 1 keeps its lowest partial on the note (carrier = +-1 mod modulator).
    for (const name of ratio.options!.slice(1)) {
      const [c, m] = name.split(':').map(Number);
      expect(Math.min(c % m, m - (c % m)), name).toBe(1);
    }
    const mag = (l: Float32Array, f: number) => {
      let re = 0, im = 0;
      const a = Math.floor(SR * 0.1), b = Math.floor(SR * 0.5);
      for (let i = a; i < b; i++) { re += l[i] * Math.cos((2 * Math.PI * f * i) / SR); im += l[i] * Math.sin((2 * Math.PI * f * i) / SR); }
      return Math.hypot(re, im) / (b - a);
    };
    const base = { shape: 0, fm: 1, fenv: 1, fdecay: 2, sustain: 1, decay: 2, cutoff: 12000, reso: 0, sub: 0, drive: 1, detune: 0, unison: 0, body: 0 };
    const f = midiToHz(45) * Math.pow(2, (presetSound('bass', 0).octave ?? 4) - 4);
    for (const pair of [3, 4]) { // 3:2, 3:4: the carrier above, its lowest sideband on the note
      const l = play(synth('bass', { ...base, fmpair: pair }), 0.6, 0.6);
      expect(mag(l, f / 2), ratio.options![pair]).toBeLessThan(mag(l, f) * 0.05);
      expect(mag(l, f), ratio.options![pair]).toBeGreaterThan(0.01);
    }
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      expect(macroSound('bass', t, 0, specs).fm).toBeCloseTo(macroSound('bass', t, 1, specs).fm);
    }
    // FM LVL itself still goes from none to full.
    const fm = specs.find((x) => x.id === 'fm')!;
    expect([fm.min, fm.max]).toEqual([0, 1]);
  });

  it('every TIMBRE sound on every track is equally loud at its default VOLUME', () => {
    const levels = createDefaultProject().channels.flatMap((c, ch) => {
      const kind = c.instrument as SoundKind;
      // Each TIMBRE sound (the BASS's / LEAD's waves), and their presets (knob settings, evened
      // by their own LEVEL).
      const specs = INSTRUMENTS[kind].params;
      const waves = MACROS[kind].anchors.map((_, i) => {
        const t = anchorPosition(kind, i);
        return loudness(ch, kind, { ...defaultSound(kind), ...macroSound(kind, t, 0.5, specs), timbre: t, intensity: 0.5 });
      });
      const presets = kind === 'bass' || kind === 'lead' ? INSTRUMENTS[kind].presets.map((_, i) => loudness(ch, kind, presetSound(kind, i))) : [];
      // The HAT sits 5 dB under the gated match since v103 (its short hit peaked far over the rest).
      const under = kind === 'hat' ? 20 * Math.log10(1.783 / INSTRUMENTS.hat.gain!) : 0;
      return [...waves, ...presets].map((l) => l + under);
    });
    expect(Math.max(...levels) - Math.min(...levels)).toBeLessThan(1);
  }, 30_000);

  it('every TIMBRE sound on every track plays as loud at INT 0 and 100 as at 50 (within 1 dB)', () => {
    createDefaultProject().channels.forEach((c, ch) => {
      const kind = c.instrument as SoundKind;
      const specs = INSTRUMENTS[kind].params;
      MACROS[kind].anchors.forEach((a, i) => {
        const t = anchorPosition(kind, i);
        const level = (x: number) => loudness(ch, kind, { ...defaultSound(kind), ...macroSound(kind, t, x, specs), timbre: t, intensity: x });
        const mid = level(0.5);
        for (const x of [0, 1]) expect(Math.abs(level(x) - mid), `${kind} ${a.name} INT ${x * 100}`).toBeLessThan(1);
      });
    });
  }, 120_000);

  it('BASS squelch: above FM LVL 60 the FM pair goes much deeper; every TIMBRE sound (FM 60 and under) plays as before', () => {
    const play = (fixed: Record<string, number>, set: Record<string, number>) => {
      const s = new Synth(SR, INSTRUMENTS.bass.params, fixed);
      const sound: Record<string, number> = { ...presetSound('bass', INSTRUMENTS.bass.presets.findIndex((x) => x.name === 'ACID')), cutoff: 20000, fenv: 0, ...set };
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(33, 1, 33, false);
      const l = new Float32Array(SR / 4);
      s.render(l, new Float32Array(l.length), 0, l.length);
      return l;
    };
    const plain = { ...BASS_FIXED, squelch: 0 };
    for (let i = 0; i < 5; i++) {
      const own = { ...presetSound('bass', i) };
      const a = play(BASS_FIXED, own), b = play(plain, own);
      expect(a.every((x, k) => x === b[k]), `sound ${i}`).toBe(true);
    }
    // FM 2:3 at FM LVL 100: the strike much brighter than before (spectral centroid, Hz).
    const centroid = (l: Float32Array, from: number, len: number) => {
      let num = 0, den = 0;
      for (let k = 1; k < 200; k++) {
        let re = 0, im = 0;
        for (let i = 0; i < len; i++) {
          const w = l[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / len));
          re += w * Math.cos((2 * Math.PI * k * i) / len);
          im -= w * Math.sin((2 * Math.PI * k * i) / len);
        }
        const m = Math.hypot(re, im);
        num += ((k * SR) / len) * m;
        den += m;
      }
      return num / den;
    };
    const full = (fixed: Record<string, number>) => play(fixed, { fm: 1, fmdecay: 0.3 });
    expect(centroid(full(BASS_FIXED), 0, 2400)).toBeGreaterThan(centroid(full(plain), 0, 2400) * 2);
    expect(stats(play(BASS_FIXED, { fm: 1, fmdecay: 0.3 })).nan).toBe(false);
  });

  it('every type\'s sound parameters fit its engine slots (none spill into the next track)', () => {
    for (const k of SOUND_KINDS) expect(INSTRUMENTS[k].params.length, k).toBeLessThanOrEqual(48) // the engine's LOCK_SLOTS;
  });

  it('BASS / LEAD: FM LVL 0 ... 100 keeps every wave audible (BODY) and about as loud (FM COMP), on every FM RATIO, at every INT', () => {
    for (const kind of ['bass', 'lead'] as const) {
    // Weight = the energy up to 1.5x the note's fundamental (what makes it a bass); loudness =
    // the gated measure. Against each sound as designed, at INT 0 / 50 / 100, on three notes.
    const e = INSTRUMENTS[kind];
    const measure = (t: number, x: number, fm: number | null, note: number, pair: number) => {
      const inst = create(e);
      const s: Record<string, number> = { ...presetSound(kind, 0), ...macroSound(kind, t, x, e.params), timbre: t, intensity: x };
      if (fm !== null) s.fm = fm;
      s.fmpair = pair;
      for (const id in s) inst.setParam(id, s[id]);
      inst.noteOn(note, 0.8, note, false);
      const l = new Float32Array(SR / 2), r = new Float32Array(SR / 2);
      inst.render(l, r, 0, l.length);
      const a = Math.exp((-2 * Math.PI * midiToHz(note + 12 * (s.octave - 4)) * 1.5) / SR);
      let y = 0, y2 = 0, acc = 0;
      for (let i = 0; i < l.length; i++) { y = (1 - a) * l[i] + a * y; y2 = (1 - a) * y + a * y2; acc += y2 * y2; }
      return { loud: gatedLoudness(l, r), weight: 10 * Math.log10(acc / l.length + 1e-20) };
    };
    MACROS[kind].anchors.forEach((anchor, i) => {
      const t = anchorPosition(kind, i);
      for (const x of [0, 0.5, 1]) {
        for (const note of kind === 'bass' ? [28, 40, 52] : [45, 57, 69]) for (const pair of [0, 3, 6]) {
          const ref = measure(t, x, 0, note, pair);
          for (const fm of [0.25, 0.5, 0.75, 1]) {
            const m = measure(t, x, fm, note, pair);
            const at = `${kind} ${anchor.name} INT ${x * 100} note ${note} FM ${fm * 100} pair ${pair}`;
            // The FM pair and BODY start in the wave's phase (never cancelling its note), and FM COMP
            // takes off FM's rise along its curve.
            expect(m.weight - ref.weight, at).toBeGreaterThan(-5);
            expect(Math.abs(m.loud - ref.loud), at).toBeLessThan(3.5);
          }
        }
      }
    });
    }
  }, 120_000);

  it('INT 0 is dull, never near-silent: every synth sound stays within 5 dB of its INT 50 up to A5', () => {
    for (const kind of ['bass', 'pad', 'lead', 'pluck'] as const) {
      const e = INSTRUMENTS[kind];
      MACROS[kind].anchors.forEach((a, i) => {
        const t = anchorPosition(kind, i);
        const level = (x: number, note: number) => {
          const inst = create(e);
          const s: Record<string, number> = { ...presetSound(kind, 0), ...macroSound(kind, t, x, e.params), timbre: t, intensity: x };
          for (const id in s) inst.setParam(id, s[id]);
          inst.noteOn(note, 0.8, note, false);
          const l = new Float32Array(SR / 2), r = new Float32Array(SR / 2);
          inst.render(l, r, 0, l.length);
          return gatedLoudness(l, r);
        };
        for (const note of [57, 69, 81]) expect(Math.abs(level(0, note) - level(0.5, note)), `${kind} ${a.name} note ${note}`).toBeLessThan(5);
      });
    }
  }, 60_000);

  it('PLUCK has no onboard delay (v93): an old DLY MIX does nothing', () => {
    const tail = (values: Record<string, number>) => {
      const l = play(synth('pluck', { decay: 0.05, release: 0.02, dtime: 2, dfdbk: 0.3, ...values }), 0.6, 0.02);
      return rms(l, Math.floor(0.375 * SR), Math.floor(0.42 * SR)); // 3/16 at 120 BPM
    };
    expect(tail({ dmix: 0.5 })).toBeLessThan(1e-4);
    expect(LIVE_MACROS.pluck.find((m) => m.id === 'macro:space')).toBeUndefined(); // v91: the room went with VERB
    expect(INSTRUMENTS.pluck.live).toEqual(['fx2:s4_vol', 'cutoff']); // LIVE 2
  });

  it('PLUCK SUSTAIN (live) rings each note on without touching RELEASE; SUSTAIN on the page holds', () => {
    const m = LIVE_MACROS.pluck.find((x) => x.id === 'macro:sustain')!;
    expect(m.targets.map((t) => t.id)).toEqual(['attack', 'decay', 'sustain', 'fdecay']);
    expect(INSTRUMENTS.pluck.liveFunc).toEqual(['mix:volume', 'macro:sustain']);
    expect([INSTRUMENTS.pluck.layout[1], INSTRUMENTS.pluck.layout[9]]).toEqual(['attack', 'sustain']);
    expect([INSTRUMENTS.pluck.funcLayout[1], INSTRUMENTS.pluck.funcLayout[9]]).toEqual(['decay', 'release']);
    const held = play(synth('pluck', { sustain: 0.6, dmix: 0 }), 0.8, 0.8);
    const plucked = play(synth('pluck', { sustain: 0, dmix: 0 }), 0.8, 0.8);
    expect(rms(held, SR * 0.6, SR * 0.7)).toBeGreaterThan(rms(plucked, SR * 0.6, SR * 0.7) * 10 + 1e-3);
  });

});

describe('GATE: how long a sequenced note\'s last step is held', () => {
  // 120 BPM: a step is 6000 frames.
  const run = (gateLength: number, gate = 1) => {
    const p = kickProject([], { bpm: 120 });
    const bass = p.channels[4];
    bass.sounds.bass = { ...presetSound('bass', 0), sustain: 1, release: 0.005, duck: 0 };
    bass.gateLength = gateLength;
    bass.patterns[0].steps[0].active = true;
    bass.patterns[0].steps[0].gate = gate;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    return render(e, 0.5).l;
  };
  const level = (l: Float32Array, step: number) => stats(l.subarray(Math.round(step * 6000), Math.round(step * 6000) + 300)).peak;

  it('cuts the note short, holds it on into the next step, and keeps ties long', () => {
    const full = run(1);
    expect(level(full, 0.5)).toBeGreaterThan(0.02);
    expect(level(full, 1.3)).toBeLessThan(level(full, 0.5) * 0.05);
    const short = run(0.25);
    expect(level(short, 0.15)).toBeGreaterThan(0.02);
    expect(level(short, 0.5)).toBeLessThan(level(full, 0.5) * 0.05);
    const long = run(2);
    expect(level(long, 1.5)).toBeGreaterThan(level(full, 0.5) * 0.5);
    expect(level(long, 2.3)).toBeLessThan(level(full, 0.5) * 0.05);
    // A note tied over 4 steps still sustains; only its last step is cut.
    const tied = run(0.25, 4);
    expect(level(tied, 2.5)).toBeGreaterThan(level(full, 0.5) * 0.5);
    expect(level(tied, 3.6)).toBeLessThan(level(full, 0.5) * 0.05);
  });

  it('is saved with the track', () => {
    const p = createDefaultProject();
    p.channels[7].gateLength = 0.25;
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.channels[7].gateLength).toBe(0.25);
    expect(createDefaultProject().channels[7].gateLength).toBe(1);
  });
});

describe('MID CUT per track (MIX, FUNC) at the sound\'s MID FREQ', () => {
  const sine = (hz: number, n = SR / 2) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * i) / SR) * 0.5);
  const tailRms = (l: Float32Array) => Math.sqrt(l.subarray(l.length / 2).reduce((a, v) => a + v * v, 0) / (l.length / 2));

  it('cuts at the centre (about 18 dB at full), leaves other frequencies, and is off at 0', async () => {
    const TRACK_CUT_MAX_DB = 18; // the engine's fx/track_cut.rs
    const run = (amount: number, hz: number) => {
      const c = new TrackCut(SR);
      c.setFreq(1000);
      c.setAmount(amount);
      c.settle();
      const l = sine(hz);
      const r = sine(hz);
      for (let i = 0; i < l.length; i += BLOCK) c.process(l.subarray(i, i + BLOCK), r.subarray(i, i + BLOCK), Math.min(BLOCK, l.length - i));
      return tailRms(l);
    };
    const dry = tailRms(sine(1000));
    expect(run(0, 1000)).toBeCloseTo(dry, 6);
    expect(20 * Math.log10(run(1, 1000) / dry)).toBeLessThan(-TRACK_CUT_MAX_DB + 1);
    expect(20 * Math.log10(run(1, 8000) / tailRms(sine(8000)))).toBeGreaterThan(-3);
  });

  it('each type starts on its own MID FREQ; MID CUT starts at 0', () => {
    const freq = Object.fromEntries(SOUND_KINDS.map((k) => [k, presetSound(k, 0).midfreq]));
    expect(freq).toEqual({ kick: 350, snare: 500, hat: 2000, perc: 450, bass: 350, pad: 500, lead: 1000, pluck: 800 });
    expect(createDefaultProject().channels.every((c) => c.midCut === 0)).toBe(true);
  });

});

describe('v71: LEAD = the BASS\'s design (the wave on TIMBRE, presets as knob settings)', () => {
  const old = (version: number, edit: (lead: Record<string, any>, p: Record<string, any>) => void) => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = version;
    edit(stored.channels[6], stored);
    return fromStored(stored)!;
  };

  it('a pre-v58 LEAD (3 CARRIER engine) gets its v58 sound, then keeps it on the wave it played', () => {
    const q = old(57, (lead) => {
      lead.sounds.lead = { ...lead.sounds.lead, timbre: 0.75, intensity: 0.5, ratio2: 1.5, carriers: 0.3, shape: 1.2, release: 1.5 };
      lead.trims = { lead: { cutoff: 0.5 } }; // the cutoff turned up from its TIMBRE value
    }).channels[6];
    const s = q.sounds.lead!;
    expect(s.timbre).toBe(0.5); // v58's HOOVER: a SAW
    expect(s.bend).toBe(-12); // HOOVER's scoop, kept as a knob setting
    expect(s.unison).toBe(1.3);
    expect(s.fmpair).toBe(0); // its 1 : 1
    expect(s.cutoff).toBeGreaterThan(2200 * 1.2); // the trim kept on top
    expect(s.release).toBe(1.5); // not TIMBRE's: as saved
    expect(s.ratio2).toBeUndefined(); // the old engine's settings are gone
    const hidden = macroSound('lead', s.timbre, s.intensity, LEAD_PARAMS);
    expect(applyTrim(paramSpec('lead', 'bend')!, hidden.bend, q.trims.lead!.bend)).toBeCloseTo(-12, 6);
  });

  it('a v70 LEAD keeps its values: TIMBRE = its SHAPE / 4, FM RATIO its modulator; TIMBRE locks follow', () => {
    const back = old(70, (lead) => {
      Object.assign(lead.sounds.lead, { timbre: 0.25, intensity: 0.5, shape: 3, fmratio: 2, cutoff: 3000, vibrato: 0.5 });
      lead.patterns[0].steps = [{ i: 0, n: 57, v: 0.8, l: { timbre: 0.25 } }];
    });
    const s = back.channels[6].sounds.lead!;
    expect(s.timbre).toBe(0.75); // SQUARE
    expect(s.fmpair).toBe(1); // 1:2
    expect([s.cutoff, s.vibrato]).toEqual([3000, 0.5]);
    expect(back.channels[6].patterns[0].steps[0].locks!.timbre).toBeCloseTo(0.75, 9);
  });

  it('v72: a saved BASS / LEAD preset number keeps its name (the presets in TIMBRE order)', () => {
    const back = old(71, (lead, p) => {
      lead.presets = { lead: 2 }; // BLOOM in v71's order
      p.channels[4].presets = { bass: 1 }; // GROWL in v70's order
    });
    expect(INSTRUMENTS.lead.presets[back.channels[6].presets.lead!].name).toBe('BLOOM');
    expect(INSTRUMENTS.bass.presets[back.channels[4].presets.bass!].name).toBe('GROWL');
  });

  it('presets: WHISTLE, FM BITE, SYNC, HOOVER, BLOOM, loaded as knob settings; INT leaves FM, VIBRATO and BEND alone', () => {
    expect(INSTRUMENTS.lead.presets.map((x) => x.name)).toEqual(['WHISTLE', 'FM BITE', 'SYNC', 'HOOVER', 'BLOOM']); // TIMBRE order
    const c = createDefaultProject().channels[6];
    applyPreset(c, 'lead', INSTRUMENTS.lead.presets.findIndex((x) => x.name === 'BLOOM'));
    expect(c.sounds.lead!.fmattack).toBeCloseTo(0.35, 9);
    expect(c.trims.lead!.fmattack).toBeGreaterThan(0);
    for (const t of [0, 0.5, 1]) for (const id of ['fm', 'vibrato', 'bend', 'detune']) {
      expect(macroSound('lead', t, 0, LEAD_PARAMS)[id], id).toBe(macroSound('lead', t, 1, LEAD_PARAMS)[id]);
    }
    expect(INSTRUMENTS.lead.funcLayout[3]).toBe('fmpair');
  });
});

describe('LEAD voices', () => {
  it('is mono: a new note takes over (the old one fades out in CUT_FADE), a slide glides one voice', () => {
    const lead = (notes: number[]) => {
      const s = new Synth(SR, LEAD_PARAMS, LEAD_FIXED);
      const sound: Record<string, number> = { ...presetSound('lead', 1), sustain: 1, release: 2, vibrato: 0, bend: 0 };
      for (const id in sound) s.setParam(id, sound[id]);
      const l = new Float32Array(2000 * notes.length + 2000);
      notes.forEach((n, i) => {
        s.noteOn(n, 1, n, false);
        s.render(l, new Float32Array(l.length), i * 2000, (i + 1) * 2000);
        s.noteOff(n);
      });
      s.render(l, new Float32Array(l.length), notes.length * 2000, l.length);
      return l.subarray(l.length - 1000);
    };
    const rms = (a: Float32Array) => Math.sqrt(a.reduce((m, v) => m + v * v, 0) / a.length);
    // The earlier notes no longer sound under the last one: as loud as that note alone.
    expect(rms(lead([57, 60, 64])) / rms(lead([64]))).toBeCloseTo(1, 1);
  });

  it('VIBRATO swells in after VIB DELAY; BEND starts each note away from its pitch', () => {
    /** Zero-crossing frequency (Hz) over [from, to) seconds. */
    const freq = (l: Float32Array, from: number, to: number) => {
      const a = Math.floor(from * SR), b = Math.floor(to * SR);
      let first = -1, last = -1, n = 0;
      for (let i = a + 1; i < b; i++) if (l[i - 1] < 0 && l[i] >= 0) { if (first < 0) first = i; last = i; n++; }
      return n > 1 ? ((n - 1) * SR) / (last - first) : 0;
    };
    const play = (set: Record<string, number>) => {
      const s = new Synth(SR, LEAD_PARAMS, LEAD_FIXED);
      const sound: Record<string, number> = { ...presetSound('lead', 0), fm: 0, cutoff: 20000, fenv: 0, sustain: 1, octave: 4, vibrato: 0, bend: 0, ...set };
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(57, 1, 57, false); // A3, 220 Hz
      const l = new Float32Array(SR);
      s.render(l, new Float32Array(l.length), 0, l.length);
      return l;
    };
    const plain = play({});
    expect(freq(plain, 0.1, 0.9)).toBeCloseTo(220, 0);
    // VIBRATO 1 st at 4 Hz after 0.3 s: steady before, swinging by about a semitone after.
    const vib = play({ vibrato: 1, vibrate: 4, vibdelay: 0.3 });
    expect(Math.abs(freq(vib, 0.0, 0.05) - 220)).toBeLessThan(1);
    const swing = [0.5, 0.56, 0.62, 0.68, 0.74, 0.8].map((t) => freq(vib, t, t + 0.03));
    expect(Math.max(...swing) - Math.min(...swing)).toBeGreaterThan(15);
    // BEND -12 over 0.1 s: the note starts an octave down and lands on pitch.
    const bent = play({ bend: -12, bendtime: 0.1 });
    expect(freq(bent, 0.0, 0.02)).toBeLessThan(150);
    expect(freq(bent, 0.7, 0.9)).toBeCloseTo(220, 0);
  });

  it('INTENSITY leaves the FM, the vibrato and the bend as each sound sets them', () => {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const mid = macroSound('lead', t, 0.5, LEAD_PARAMS);
      for (const x of [0, 1]) {
        const s = macroSound('lead', t, x, LEAD_PARAMS);
        expect([s.fm, s.vibrato, s.bend, s.fmratio]).toEqual([mid.fm, mid.vibrato, mid.bend, mid.fmratio]);
      }
    }
  });
});

describe('drum retrigger', () => {
  it('a drum hit again while still sounding does not jump (the old hit fades out under the new one)', () => {
    const kick = new Drum(SR, KICK_PARAMS);
    const sound: Record<string, number> = { ...presetSound('kick', 0), t_decay: 0.5 };
    for (const id in sound) kick.setParam(id, sound[id]);
    const n = 4000;
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    kick.noteOn(33, 1, 33);
    // Play on to a loud moment, then hit it again (a roll hit while the first still sounds).
    let at = 1500;
    kick.render(l, r, 0, at);
    while (Math.abs(l[at - 1]) < 0.1 && at < 3000) { kick.render(l, r, at, at + 1); at++; }
    expect(Math.abs(l[at - 1])).toBeGreaterThan(0.1);
    kick.noteOn(33, 1, 33);
    kick.render(l, r, at, n);
    // No sample-to-sample jump at the retrigger bigger than the kick's own movement.
    let ownMax = 0;
    for (let i = 1000; i < at - 1; i++) ownMax = Math.max(ownMax, Math.abs(l[i + 1] - l[i]));
    for (let i = at - 3; i < at + 10; i++) expect(Math.abs(l[i + 1] - l[i]), `sample ${i}`).toBeLessThan(ownMax * 2 + 0.01);
  });
});

describe('v32: PAD on 2 STACKS', () => {
  const names = () => MACROS.pad.anchors.map((a) => a.name);

  it('soft -> bell-like on the 2 STACKS engine, INTENSITY at the top = both stacks in full', () => {
    expect(PAD_FIXED.algo).toBe(2);
    expect(names()).toEqual(['WARM', 'STRINGS', 'TINE', 'GLASS', 'ETHEREAL']);
    for (const t of [0, 0.3, 0.5, 0.8, 1]) expect(macroSound('pad', t, 1, PAD_PARAMS).carriers).toBeCloseTo(1);
  });

  it('TIMBRE steps the modulators in whole / half steps, stack 2\'s carrier through intervals', () => {
    const carrier = new Set<number>();
    for (let k = 0; k <= 400; k++) {
      const s = macroSound('pad', k / 400, 0.5, PAD_PARAMS);
      expect(HALF_STEPS, `FM RATIO at ${k}`).toContain(s.fmratio);
      expect(HALF_STEPS, `RATIO 3 at ${k}`).toContain(s.ratio3);
      expect(RATIO_STEPS).toContain(s.ratio2);
      carrier.add(s.ratio2);
    }
    expect(carrier.has(4 / 3)).toBe(true); // a fourth on the way (WARM -> STRINGS)
  });

  it('renders cleanly with no DC offset (1 : 1 ratios)', () => {
    for (const p of INSTRUMENTS.pad.presets.slice(0, 5)) {
      const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
      const sound: Record<string, number> = { ...presetSound('pad', INSTRUMENTS.pad.presets.indexOf(p)), intensity: 0.8 };
      for (const id in sound) s.setParam(id, sound[id]);
      for (const n of [57, 60, 64, 67]) s.noteOn(n, 0.8, 57);
      const l = new Float32Array(SR);
      s.render(l, new Float32Array(SR), 0, l.length);
      const st = stats(l);
      expect(st.nan, p.name).toBe(false);
      expect(st.peak, p.name).toBeGreaterThan(0.05);
      const tail = l.subarray(SR / 2);
      const mean = tail.reduce((a, x) => a + x, 0) / tail.length;
      expect(Math.abs(mean), p.name).toBeLessThan(0.002);
    }
  });

});

describe('v33: OCTAVE -4 ... +4', () => {
  const spec = (k: 'bass' | 'pad' | 'lead' | 'pluck') => INSTRUMENTS[k].params.find((p) => p.id === 'octave')!;

  it('nine octaves, 0 in the middle; LEAD starts one up', () => {
    for (const k of ['bass', 'pad', 'lead', 'pluck'] as const) expect(spec(k).options).toEqual(['-4', '-3', '-2', '-1', '0', '+1', '+2', '+3', '+4']);
    expect(spec('bass').options![spec('bass').defaultValue]).toBe('0');
    expect(spec('lead').options![spec('lead').defaultValue]).toBe('+1');
  });

  it('OCTAVE +4 plays four octaves above 0', () => {
    const pitch = (oct: number, note = 33) => {
      const s = new Synth(SR, LEAD_PARAMS, LEAD_FIXED);
      const sound: Record<string, number> = { ...presetSound('lead', 0), octave: oct, fm: 0, carriers: 0, shape: 0, cutoff: 20000, fenv: 0 };
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(note, 1, note, false);
      const l = new Float32Array(SR / 4);
      s.render(l, new Float32Array(l.length), 0, l.length);
      let z = 0;
      for (let i = SR / 8; i < l.length; i++) if (l[i - 1] < 0 && l[i] >= 0) z++;
      return z / (l.length / SR - 0.125);
    };
    expect(pitch(8) / pitch(4)).toBeCloseTo(16, 0);
    expect(pitch(4, 93) / pitch(0, 93)).toBeCloseTo(16, 0);
  });

});

describe('BASS trills: letting go of the slid-to note slides back', () => {
  it('A held, B slid to, B let go: back to A (still held), A let go: silence', () => {
    const p = createDefaultProject();
    p.channels.forEach((c, i) => { c.mute = i !== 4; });
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: p });
    const sound: Record<string, number> = { ...presetSound('bass', 0), sustain: 1, glide: 0.01, release: 0.02 };
    for (const id in sound) e.handleMessage({ type: 'setSound', channel: 4, id, value: sound[id] });
    const L = new Float32Array(128), R = new Float32Array(128);
    // Pitch from zero crossings over `secs`.
    const listen = (secs: number) => {
      const buf: number[] = [];
      for (let b = 0; b < (secs * SR) / 128; b++) { e.process(L, R, 128); buf.push(...L); }
      const tail = buf.slice(buf.length / 2);
      let z = 0;
      for (let i = 1; i < tail.length; i++) if (tail[i - 1] < 0 && tail[i] >= 0) z++;
      return { hz: z / (tail.length / SR), peak: Math.max(...tail.map(Math.abs)) };
    };
    const A = 45, B = 52;
    // What the app sends: A down; B down while A held; B up (A still held); A up.
    e.handleMessage({ type: 'trigger', channel: 4, note: A, velocity: 0.8 });
    const a1 = listen(0.3);
    e.handleMessage({ type: 'trigger', channel: 4, note: B, velocity: 0.8, slideFrom: A });
    const b = listen(0.3);
    e.handleMessage({ type: 'trigger', channel: 4, note: A, velocity: 0.8, slideFrom: B });
    const a2 = listen(0.3);
    expect(b.hz / a1.hz).toBeCloseTo(Math.pow(2, (B - A) / 12), 1);
    expect(a2.hz / a1.hz).toBeCloseTo(1, 1);
    expect(a2.peak).toBeGreaterThan(0.5 * a1.peak); // still sounding, not released
    e.handleMessage({ type: 'release', channel: 4, note: A });
    expect(listen(0.5).peak).toBeLessThan(1e-3);
  });
});

describe('v34: half / double time per pattern', () => {
  const setup = (speed: 'normal' | 'double' | 'half') => {
    const p = createDefaultProject();
    p.bpm = 120;
    p.channels.forEach((c, i) => { c.mute = i !== 0; });
    const pat = p.channels[0].patterns[0];
    pat.length = 16;
    if (speed !== 'normal') pat.speed = speed;
    for (let i = 0; i < 16; i++) Object.assign(pat.steps[i], { active: true, note: 36 });
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: p });
    // Every hit's frame.
    const hits: number[] = [];
    let frame = 0;
    e.watchNotes(0, () => hits.push(frame));
    const L = new Float32Array(128), R = new Float32Array(128);
    const run = (frames: number) => { for (let k = 0; k < frames / 128; k++) { e.process(L, R, 128); frame += 128; } };
    return { e, hits, run };
  };
  const bar = (SR * 60 * 4) / 120; // one bar at 120 BPM

  it('a bar plays 16 steps, 32 in double time, 8 in half time, evenly spaced', () => {
    for (const [speed, count] of [['normal', 16], ['double', 32], ['half', 8]] as const) {
      const { e, hits, run } = setup(speed);
      e.handleMessage({ type: 'transport', playing: true });
      run(bar - 128);
      expect(hits.length, speed).toBe(count);
      const gap = bar / count;
      for (let i = 1; i < hits.length; i++) expect(Math.abs(hits[i] - hits[i - 1] - gap), `${speed} ${i}`).toBeLessThanOrEqual(128);
    }
  });

  it('switching speed while playing takes effect at the next bar line (stopped: at once)', () => {
    const { e, hits, run } = setup('normal');
    e.handleMessage({ type: 'transport', playing: true });
    run(bar / 2 - 128); // 8 steps
    e.handleMessage({ type: 'setPatternSpeed', channel: 0, pattern: 0, speed: 'double' });
    run(bar / 2);
    expect(hits.length).toBe(16); // the rest of the bar at normal speed
    run(bar / 2);
    expect(hits.length).toBe(16 + 16); // half a bar at X2
  });

  it('live recording in half time lands on the track\'s own step', () => {
    const { e, run } = setup('half');
    const pat = 0;
    e.handleMessage({ type: 'setPatternLength', channel: 4, pattern: pat, length: 16 });
    e.handleMessage({ type: 'setPatternSpeed', channel: 4, pattern: pat, speed: 'half' });
    const got: number[] = [];
    e.onRecorded = (m) => { if (m.type === 'recordedNote') got.push(m.index); };
    e.handleMessage({ type: 'transport', playing: true });
    // Half time: a track step is two master 16ths. Play at the start of track step 5 (+ the
    // limiter's look-ahead, so it is heard there).
    const look = e.latency;
    run(Math.round(((5 * 2 * bar) / 16 + look) / 128) * 128);
    e.handleMessage({ type: 'recordNote', channel: 4, note: 45, velocity: 0.8, accent: false });
    expect(got[0]).toBe(5);
  });
});

describe('v34: pattern speed is saved', () => {
  it('round-trips speed, also in the saved notes', () => {
    const p = createDefaultProject();
    const pat = p.channels[4].patterns[1];
    pat.speed = 'half';
    pat.savedNotes = { length: 16, steps: pat.steps.map((s) => ({ ...s })), speed: 'double' };
    pat.notesDirty = true;
    const q = fromStored(JSON.parse(JSON.stringify(toStored(p))))!;
    expect(q.channels[4].patterns[1].speed).toBe('half');
    expect(q.channels[4].patterns[1].savedNotes!.speed).toBe('double');
    expect(q.channels[4].patterns[0].speed).toBeUndefined();
  });
});

describe('PAD chords on one step', () => {
  const setup = (chord: string, notes: number[], slide = false, next?: number) => {
    const p = createDefaultProject();
    p.channels.forEach((c, i) => { c.mute = i !== 5; });
    const pad = p.channels[5];
    pad.chord = CHORD_LIST.indexOf(chord);
    const pat = pad.patterns[0];
    pat.length = 16;
    Object.assign(pat.steps[0], { active: true, note: notes[0], gate: 2, slide });
    pat.steps[0].extra = notes.slice(1);
    if (next !== undefined) Object.assign(pat.steps[2], { active: true, note: next, gate: 2 });
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: p });
    const played: number[] = [];
    e.watchNotes(5, (note) => played.push(note));
    const L = new Float32Array(128), R = new Float32Array(128);
    const run = (frames: number) => { for (let k = 0; k < frames / 128; k++) e.process(L, R, 128); };
    const held = () => e.heldVoices(5);
    return { e, played, run, held };
  };

  it('CHORD OFF: all six notes of the step play', () => {
    const { e, played, run, held } = setup('OFF', [57, 60, 64, 67, 71, 74]);
    e.handleMessage({ type: 'transport', playing: true });
    run(2048);
    expect(played.sort((a, b) => a - b)).toEqual([57, 60, 64, 67, 71, 74]);
    expect(held()).toBe(6);
  });

  it('a CHORD on: only the lowest note plays, as the chord\'s root', () => {
    const { e, played, run } = setup('MIN7', [64, 57, 67]);
    e.handleMessage({ type: 'transport', playing: true });
    run(2048);
    expect(played.sort((a, b) => a - b)).toEqual([57, 60, 64, 67]); // A min7 on 57
  });

  it('a chord sliding into one note leaves no voice behind', () => {
    const { e, run, held } = setup('OFF', [57, 60, 64], true, 62);
    e.handleMessage({ type: 'transport', playing: true });
    run(Math.round((60 / 128 / 4) * SR * 2.5)); // into step 2
    expect(held()).toBe(1);
  });

  it('live recording: notes played together land on one step', () => {
    const p = createDefaultProject();
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: p });
    const got: string[] = [];
    e.onRecorded = (m) => { if (m.type !== 'recordedLock') got.push(`${m.type} ${m.index} ${'note' in m ? m.note : ''}`); };
    e.handleMessage({ type: 'transport', playing: true });
    const L = new Float32Array(128), R = new Float32Array(128);
    for (let k = 0; k < 40; k++) e.process(L, R, 128);
    e.handleMessage({ type: 'recordNote', channel: 5, note: 57, velocity: 0.8, accent: false });
    e.handleMessage({ type: 'recordNote', channel: 5, note: 61, velocity: 0.8, accent: false, chord: true });
    e.handleMessage({ type: 'recordNote', channel: 5, note: 64, velocity: 0.8, accent: false, chord: true });
    const step = got[0].split(' ')[1];
    expect(got).toEqual([`recordedNote ${step} 57`, `recordedChord ${step} 61`, `recordedChord ${step} 64`]);
  });

  it('live recording: a chord\'s keys pressed up to 80 ms apart stay on one step (even across a step\'s middle)', () => {
    const L = new Float32Array(128), R = new Float32Array(128);
    // Every start position within a step (128 BPM: a step is ~44 blocks), keys 53 ms apart.
    for (let at = 0; at < 48; at += 3) {
      const e = new Engine(SR);
      e.handleMessage({ type: 'loadProject', project: createDefaultProject() });
      const got: string[] = [];
      e.onRecorded = (m) => { if (m.type !== 'recordedLock') got.push(`${m.type} ${m.index}`); };
      e.handleMessage({ type: 'transport', playing: true });
      for (let k = 0; k < 40 + at; k++) e.process(L, R, 128);
      e.handleMessage({ type: 'recordNote', channel: 5, note: 57, velocity: 0.8, accent: false });
      for (let k = 0; k < 20; k++) e.process(L, R, 128);
      e.handleMessage({ type: 'recordNote', channel: 5, note: 61, velocity: 0.8, accent: false, chord: true });
      const step = got[0].split(' ')[1];
      expect(got, `at ${at}`).toEqual([`recordedNote ${step}`, `recordedChord ${step}`]);
      // A key pressed well after (a new note over the held one) goes on its own step.
      for (let k = 0; k < 120; k++) e.process(L, R, 128);
      e.handleMessage({ type: 'recordNote', channel: 5, note: 64, velocity: 0.8, accent: false, chord: true });
      expect(got[2], `at ${at}`).not.toBe(`recordedChord ${step}`);
    }
  });

  it('live recording: each chord note gets its own length from its own release', () => {
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: createDefaultProject() });
    const got: string[] = [];
    e.onRecorded = (m) => { if (m.type !== 'recordedLock') got.push(`${m.type} ${m.note} ${m.gate}`); };
    e.handleMessage({ type: 'transport', playing: true });
    const L = new Float32Array(128), R = new Float32Array(128);
    const steps = (n: number) => { for (let k = 0; k < Math.round(n * 44.1); k++) e.process(L, R, 128); }; // ~n steps at 128 BPM
    steps(1);
    e.handleMessage({ type: 'recordNote', channel: 5, note: 57, velocity: 0.8, accent: false });
    e.handleMessage({ type: 'recordNote', channel: 5, note: 61, velocity: 0.8, accent: false, chord: true });
    e.handleMessage({ type: 'recordNote', channel: 5, note: 64, velocity: 0.8, accent: false, chord: true });
    steps(2);
    e.handleMessage({ type: 'release', channel: 5, note: 61 });
    steps(2);
    e.handleMessage({ type: 'release', channel: 5, note: 57 });
    steps(4);
    e.handleMessage({ type: 'release', channel: 5, note: 64 });
    expect(got).toEqual([
      'recordedNote 57 1', 'recordedChord 61 1', 'recordedChord 64 1',
      'recordedChord 61 2', 'recordedNote 57 4', 'recordedChord 64 8',
    ]);
  });



  it('chords are saved; only 6 notes a step', () => {
    const p = createDefaultProject();
    const s = p.channels[5].patterns[0].steps[3];
    Object.assign(s, { active: true, note: 50 });
    s.extra = [53, 57, 60, 64, 67, 71];
    const q = fromStored(JSON.parse(JSON.stringify(toStored(p))))!;
    expect(q.channels[5].patterns[0].steps[3].extra).toEqual([53, 57, 60, 64, 67]);
  });
});

describe('v36: time signature, STEPS, triplet time', () => {
  const bar = (SR * 60 * 4) / 120; // one 4/4 bar at 120 BPM
  const sixteenth = bar / 16;
  /** Track 1 alone, every step of pattern A on (note 36 + index), pattern B notes 80 + index. */
  const setup = (opts: { meter?: number; speed?: 'triplet'; flips?: number[] } = {}) => {
    const p = createDefaultProject();
    p.bpm = 120;
    p.meter = opts.meter ?? 0;
    p.channels.forEach((c, i) => { c.mute = i !== 0; });
    const pat = p.channels[0].patterns[0];
    if (opts.speed) pat.speed = opts.speed;
    for (let i = 0; i < 16; i++) Object.assign(pat.steps[i], { active: true, note: 36 + i });
    for (const i of opts.flips ?? []) pat.steps[i].flip = true;
    for (let i = 0; i < 16; i++) Object.assign(p.channels[0].patterns[1].steps[i], { active: true, note: 80 + i });
    const e = new Engine(SR);
    e.handleMessage({ type: 'loadProject', project: p });
    const hits: { frame: number; note: number }[] = [];
    let frame = 0;
    e.watchNotes(0, (note) => hits.push({ frame, note }));
    const L = new Float32Array(128), R = new Float32Array(128);
    const run = (frames: number) => { for (let k = 0; k < Math.round(frames / 128); k++) { e.process(L, R, 128); frame += 128; } };
    return { e, hits, run };
  };
  const meter = (name: string) => METERS.findIndex((m) => m.name === name);

  it('3/4: a bar is 12 steps; the last group of the strip is dark and takes no time', () => {
    const { e, hits, run } = setup({ meter: meter('3/4') });
    e.handleMessage({ type: 'transport', playing: true });
    run(24 * sixteenth - 64);
    expect(hits.map((h) => h.note - 36)).toEqual([...Array(12).keys(), ...Array(12).keys()]);
    hits.forEach((h, i) => expect(Math.abs(h.frame - i * sixteenth)).toBeLessThanOrEqual(128));
    expect(e.barSteps).toBe(12);
  });

  it('7/8: groups of 4 + 3 + 4 + 3 (steps 8 and 16 of the strip dark)', () => {
    const { e, hits, run } = setup({ meter: meter('7/8') });
    e.handleMessage({ type: 'transport', playing: true });
    run(14 * sixteenth - 64);
    expect(hits.map((h) => h.note - 36)).toEqual([0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14]);
  });

  it('triplet time: the 4th step of each group dark, three steps to each beat', () => {
    const { e, hits, run } = setup({ speed: 'triplet' });
    e.handleMessage({ type: 'transport', playing: true });
    run(bar - 64);
    expect(hits.map((h) => h.note - 36)).toEqual([0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14]);
    hits.forEach((h, i) => expect(Math.abs(h.frame - (i * bar) / 12)).toBeLessThanOrEqual(128));
  });

  it('STEPS: a step switched off takes no time, so the track drifts; switched on in 3/4 it plays', () => {
    const { e, hits, run } = setup({ flips: [15] });
    e.handleMessage({ type: 'transport', playing: true });
    run(2 * bar - 64);
    expect(hits.length).toBe(32);
    expect(hits[15].note).toBe(36); // the second loop starts a step early
    const t = setup({ meter: meter('3/4'), flips: [13] });
    t.e.handleMessage({ type: 'transport', playing: true });
    t.run(13 * sixteenth - 64);
    expect(t.hits.map((h) => h.note - 36)).toEqual([...Array(12).keys(), 13]);
  });

  it('a drifting track switches pattern on the next bar line, from its first step', () => {
    const { e, hits, run } = setup({ flips: [15] });
    e.handleMessage({ type: 'transport', playing: true });
    run(bar + 4 * sixteenth); // its loop started off the bar line (step 16 of the bar)
    e.handleMessage({ type: 'selectPattern', channel: 0, pattern: 1, immediate: false });
    run(bar);
    const first = hits.find((h) => h.note >= 80)!;
    expect(Math.abs(first.frame - 2 * bar)).toBeLessThanOrEqual(128);
    expect(first.note).toBe(80);
  });

  it('a track in step with the bar switches at its loop end (a bar line)', () => {
    const { e, hits, run } = setup();
    e.handleMessage({ type: 'transport', playing: true });
    run(4 * sixteenth);
    e.handleMessage({ type: 'selectPattern', channel: 0, pattern: 1, immediate: false });
    run(bar);
    const first = hits.find((h) => h.note >= 80)!;
    expect(Math.abs(first.frame - bar)).toBeLessThanOrEqual(128);
  });

  it('TIME SIG while playing changes at the next bar line', () => {
    const { e, hits, run } = setup();
    e.handleMessage({ type: 'transport', playing: true });
    run(4 * sixteenth);
    e.handleMessage({ type: 'setGlobal', id: 'meter', value: meter('3/4') });
    expect(e.barSteps).toBe(16);
    run(bar + 8 * sixteenth - 512);
    expect(e.barSteps).toBe(12);
    expect(hits.map((h) => h.note - 36)).toEqual([...Array(16).keys(), ...Array(12).keys()]);
  });

  it('live recording lands on a playing step (dark ones skipped)', () => {
    const { e, run } = setup({ meter: meter('7/8') });
    const got: number[] = [];
    e.onRecorded = (m) => { if (m.type === 'recordedNote') got.push(m.index); };
    e.handleMessage({ type: 'transport', playing: true });
    const look = e.latency;
    run(Math.round((7 * sixteenth + look) / 128) * 128); // the 8th played step = strip step 9
    e.handleMessage({ type: 'recordNote', channel: 0, note: 40, velocity: 0.8, accent: false });
    expect(got[0]).toBe(8);
  });

  it('saves the time signature, STEPS and triplet time', () => {
    const p = createDefaultProject();
    p.meter = meter('7/8');
    const pat = p.channels[4].patterns[2];
    pat.speed = 'triplet';
    pat.steps[5].flip = true;
    const q = fromStored(JSON.parse(JSON.stringify(toStored(p))))!;
    expect(q.meter).toBe(p.meter);
    expect(q.channels[4].patterns[2].speed).toBe('triplet');
    expect(q.channels[4].patterns[2].steps.map((s, i) => (s.flip ? i : -1)).filter((i) => i >= 0)).toEqual([5]);
    expect(fromStored({ ...toStored(createDefaultProject()), meter: undefined })!.meter).toBe(0);
  });

  it('stepPlays: meter, triplet and flip together', () => {
    expect(stepPlays(meter('3/4'), undefined, 12, false)).toBe(false);
    expect(stepPlays(meter('3/4'), undefined, 12, true)).toBe(true);
    expect(stepPlays(0, 'triplet', 19, false)).toBe(false);
    expect(stepPlays(0, 'triplet', 18, true)).toBe(false);
  });
});

describe('FX buses (v41)', () => {
  it('FILTER MIX: how much of the track FX 1\'s FILTER filters (the rest as it was)', () => {
    const hit = (mix: number) => {
      const p = kickProject([0], { bpm: 120 });
      p.channels[0].lvl4 = mix;
      p.buses[0].flt = 0.05; // FX 1's FILTER: a low low-pass, so what goes through it shows
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, 0.25).l;
    };
    const [off, half, on] = [hit(0), hit(0.5), hit(1)];
    const peak = (l: Float32Array) => stats(l).peak;
    expect(peak(on)).toBeLessThan(peak(off) * 0.8);
    // Half and half: the sum of half the dry and half the filtered hit.
    let err = 0;
    for (let i = 0; i < off.length; i++) err = Math.max(err, Math.abs(half[i] - 0.5 * (off[i] + on[i])));
    expect(err).toBeLessThan(1e-3 * peak(off));
  });

  const BLOCK = 128;
  /** Runs a bus over `x` (mono into both sides) in engine-sized blocks; returns the left output. */
  const runBus = (k: number, settings: Record<string, number>, x: Float32Array, bpm = 120, kickEvery = 0) => {
    const bus = new FxBus(SR, k);
    bus.setTempo(bpm);
    for (const [id, v] of Object.entries(settings)) bus.setParam(id, v);
    bus.settle();
    const out = new Float32Array(x.length);
    const inL = new Float32Array(BLOCK), inR = new Float32Array(BLOCK);
    const oL = new Float32Array(BLOCK), oR = new Float32Array(BLOCK);
    for (let o = 0; o < x.length; o += BLOCK) {
      const n = Math.min(BLOCK, x.length - o);
      if (kickEvery && o % kickEvery < BLOCK) bus.kick();
      for (let i = 0; i < n; i++) inL[i] = inR[i] = x[o + i];
      oL.fill(0); oR.fill(0);
      bus.process(inL, inR, oL, oR, 0, n);
      out.set(oL.subarray(0, n), o);
    }
    return out;
  };
  const burst = (seconds: number) => Float32Array.from({ length: Math.round(SR * seconds) }, (_, i) => (i < 4800 ? Math.sin(i * 0.3) * Math.exp(-i / 900) * 0.8 : 0));
  /** Every effect off, then `on`. */
  const only = (k: number, on: Record<string, number>) => {
    const p = createDefaultProject();
    onlyBus(p, k, on);
    return p.buses[k];
  };

  it('each bus: four slots of two modules; a free slot = VOLUME / TYPE, then the loaded effect\'s two controls', () => {
    const names = (k: number, values = defaultBus(k)) => BUS_LAYOUT[k].map((id) => busKnob(k, id, values)!.spec.name);
    // Top row then bottom row; slot u on modules 2u + 1, 2u + 2. FX 1 in its routing order
    // (v96, SLOT_ORDER): FILTER, COMP, MOD, DELAY (stored as slots 4, 1, 2, 3).
    expect(names(0)).toEqual([
      'FILTER', 'ENV', 'RATIO', 'ATTACK', 'MOD', 'RATE', 'DELAY', 'RATE',
      'FLT RES', 'ENV REL', 'THRESH', 'RELEASE', 'TYPE', 'DEPTH', 'TYPE', 'FDBK',
    ]);
    expect(names(1)).toEqual([
      'DIST', 'DRIVE', 'DELAY', 'RATE', 'VERB', 'SIZE', 'MOD', 'RATE',
      'TYPE', 'TONE', 'TYPE', 'FDBK', 'TYPE', 'LENGTH', 'TYPE', 'DEPTH',
    ]);
    // Any effect in any slot: FX 2 as four delays.
    const delays = { ...defaultBus(1), s1_type: fxType('TAPE'), s3_type: fxType('SLAPBACK'), s4_type: fxType('REVERSE') };
    expect(names(1, delays).slice(0, 8)).toEqual(['DELAY', 'RATE', 'DELAY', 'RATE', 'DELAY', 'RATE', 'DELAY', 'RATE']);
    // One TYPE list for the whole bank.
    expect(FX_BANK.map((t) => t.name)).toEqual(['TUBE', 'FUZZ', 'BIT', 'FOLD', 'CHORUS', 'FLANGER', 'PHASER', 'RING', 'TAPE', 'SWEEP', 'REVERSE', 'PING-PONG', 'DUB TAPE', 'SLAPBACK', 'ROOM', 'PLATE', 'SPRING', 'HALL', 'STUTTER', 'TAPE STOP']);
    expect(formatValue(busParam(1, 's3_type')!, fxType('SPRING'))).toBe('SPRING');
    // A control is stored as a knob position and shown in the loaded effect's units.
    const tone = busKnob(1, 's1_b', defaultBus(1))!;
    expect(tone.control).toBe(true);
    expect(formatValue(tone.spec, 5000)).toBe(formatValue(tone.spec, 5000));
    expect(defaultBus(1).s1_b).toBeCloseTo(controlNorm(0, 'b', 5000), 9);
    expect(BUSES.length).toBe(2); // v81: the PAD's send went
    // FX 2's TONE has no knob, but is part of the bus.
    expect(BUS_LAYOUT[1].some((id) => id.startsWith('tone_'))).toBe(false);
    expect(defaultBus(1).tone_duck).toBe(0.4);
  });

  it('every effect of the bank in a slot of either bus makes a sound from a hit, finite and bounded', () => {
    for (const [k, n] of [[0, 2], [1, 1]] as const) {
      FX_BANK.forEach(({ name, family }) => {
        for (const extreme of [false, true]) {
          const on = slot(n, name, 1);
          // Extreme: everything up (a delay at its shortest time, full feedback).
          if (extreme) Object.assign(on, { [`s${n}_a`]: family === 2 ? 0 : 1, [`s${n}_b`]: 1 });
          // TAPE STOP sounds only in the last TIME of each EVERY: a whole half bar of it here.
          if (FX_BANK[fxType(name)].family === 4) continue; // GLITCH: an insert, tested on its own
          if (name === 'TAPE STOP') Object.assign(on, { [`s${n}_a`]: typeNorm(fxType(name), 'a', 4), [`s${n}_b`]: typeNorm(fxType(name), 'b', 0) });
          const x = burst(1.5);
          const wet = runBus(k, only(k, on), x);
          const dry = k === 0 ? x : new Float32Array(x.length); // FX 1 passes the drums through
          const diff = wet.map((v, i) => v - dry[i]);
          const st = stats(diff);
          expect(st.nan, `FX ${k + 1} ${name}`).toBe(false);
          expect(st.peak, `FX ${k + 1} ${name}`).toBeGreaterThan(0.005);
          expect(st.peak, `FX ${k + 1} ${name}${extreme ? ' extreme' : ''}`).toBeLessThan(4);
        }
      });
    }
  });

  it('FX 1 is transparent at its defaults (the drums pass through) and never fully wet', () => {
    const x = burst(0.5);
    const out = runBus(0, defaultBus(0), x);
    let err = 0;
    for (let i = 0; i < x.length; i++) err = Math.max(err, Math.abs(out[i] - x[i]));
    expect(err).toBeLessThan(1e-6);
    // With DELAY up the drums are still there, the echoes add alongside.
    const echo = runBus(0, only(0, slot(3, 'TAPE', 1, undefined, 0)), x);
    expect(stats(echo.subarray(0, 400).map((v, i) => v - x[i])).peak).toBeLessThan(0.05); // the hit itself unchanged at first
    expect(stats(echo.subarray(SR * 0.2, SR * 0.4)).peak).toBeGreaterThan(0.001); // then the echo
  });

  it('FX 1 FILTER: left = low-pass, right = high-pass, centre off; it comes before the effects', () => {
    expect(formatValue(busParam(0, 'flt')!, 0.5)).toBe('OFF');
    expect(formatValue(busParam(0, 'flt')!, 0.1)).toMatch(/^LP /);
    expect(formatValue(busParam(0, 'flt')!, 0.9)).toMatch(/^HP /);
    const tone = (f: number) => Float32Array.from({ length: SR / 2 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * f * i) / SR));
    const level = (l: Float32Array) => stats(l.subarray(SR / 4)).peak;
    const low = tone(60), high = tone(8000);
    // Low-pass a quarter of the way: the highs go, the lows stay.
    expect(level(runBus(0, only(0, { flt: 0.2 }), high))).toBeLessThan(0.05);
    expect(level(runBus(0, only(0, { flt: 0.2 }), low))).toBeGreaterThan(0.4);
    // High-pass three quarters of the way: the other way round.
    expect(level(runBus(0, only(0, { flt: 0.8 }), low))).toBeLessThan(0.05);
    expect(level(runBus(0, only(0, { flt: 0.8 }), high))).toBeGreaterThan(0.4);
    // What goes into the DELAY is filtered too (the filter comes first).
    const echo = (flt: number) => stats(runBus(0, only(0, { flt, ...slot(3, 'TAPE', 1, undefined, 0) }), burst(0.5)).subarray(SR * 0.2, SR * 0.4)).peak;
    expect(echo(0.15)).toBeLessThan(echo(0.5) * 0.1);
  });

  it('FX 1 COMP squeezes what goes through it (1:1 = untouched)', () => {
    const x = Float32Array.from({ length: SR }, (_, i) => Math.sin(i * 0.05) * ((i % 12000) < 600 ? 0.9 : 0.1));
    const on = runBus(0, { ...defaultBus(0), cmp_thresh: -30, cmp_ratio: 8, cmp_attack: 0.0005 }, x);
    const range = (l: Float32Array) => stats(l.subarray(24000, 24500)).peak / stats(l.subarray(30000, 36000)).peak;
    expect(range(on)).toBeLessThan(range(x) * 0.8);
  });

  it('FX 1 DELAY REVERSE: a hit swells in instead of starting hard', () => {
    const x = burst(1);
    const out = runBus(0, only(0, slot(3, 'REVERSE', 1, TIME('1/8'), 0)), x);
    const w = out.map((v, i) => v - x[i]);
    const env = (a: number) => stats(w.subarray(a, a + 480)).peak;
    let peakAt = 0;
    for (let a = 0; a < w.length - 480; a += 480) if (env(a) > env(peakAt)) peakAt = a;
    let firstAt = 0;
    while (env(firstAt) < env(peakAt) * 0.1) firstAt += 480;
    expect(env(peakAt)).toBeGreaterThan(0.02);
    expect(peakAt - firstAt).toBeGreaterThan(SR * 0.02);
  });

  it('every time control starts on SYNC; on FREE at the same time it plays the same (MOD RATE, STUTTER SLICE / HOLD, TAPE STOP TIME)', () => {
    const x = Float32Array.from({ length: SR * 3 }, (_, i) => Math.sin(i * 0.05) * 0.5);
    const same = (a: Float32Array, b: Float32Array) => { let d = 0; for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i])); return d; };
    // CHORUS at 1 BAR (120 BPM: 2 s a sweep) = CHORUS FREE at 0.5 Hz.
    const chorusSync = runBus(1, only(1, { ...slot(4, 'CHORUS', 1), s4_a: typeNorm(fxType('CHORUS'), 'a', 3) }), x);
    const chorusFree = runBus(1, only(1, { ...slot(4, 'CHORUS', 1), s4_free: 1, s4_a: toNorm(altSpec(fxType('CHORUS'), 'a')!, 0.5) }), x);
    expect(same(chorusSync, chorusFree)).toBeLessThan(1e-4);
    expect(same(chorusSync, x)).toBeGreaterThan(0.01); // it does something
    // STUTTER 1/16 / 1/4 = 125 / 500 ms at 120 BPM.
    const st = fxType('STUTTER');
    const stutSync = runBus(0, only(0, { ...slot(2, 'STUTTER', 1), s2_a: typeNorm(st, 'a', 2), s2_b: typeNorm(st, 'b', 1) }), x);
    const stutFree = runBus(0, only(0, { ...slot(2, 'STUTTER', 1), s2_free: 1, s2_freeb: 1, s2_a: toNorm(altSpec(st, 'a')!, 125), s2_b: toNorm(altSpec(st, 'b')!, 500) }), x);
    expect(same(stutSync, stutFree)).toBeLessThan(1e-4);
    // TAPE STOP TIME 1/4 = 500 ms; EVERY has no FREE.
    const ts = fxType('TAPE STOP');
    const tapeSync = runBus(0, only(0, { ...slot(2, 'TAPE STOP', 1), s2_a: typeNorm(ts, 'a', 2) }), x);
    const tapeFree = runBus(0, only(0, { ...slot(2, 'TAPE STOP', 1), s2_free: 1, s2_a: toNorm(altSpec(ts, 'a')!, 500) }), x);
    expect(same(tapeSync, tapeFree)).toBeLessThan(1e-4);
    expect(altSpec(ts, 'b')).toBeNull();
    // SYNC to start: every time control's own scale is note values; RING's FREQ, DIST, VERB have none.
    for (const name of ['CHORUS', 'FLANGER', 'PHASER', 'TAPE', 'PING-PONG', 'STUTTER', 'TAPE STOP']) expect(typeSpec(fxType(name), 'a').options, name).toBeDefined();
    for (const name of ['RING', 'TUBE', 'PLATE']) expect(altSpec(fxType(name), 'a'), name).toBeNull();
  });

  it('v104: a saved MOD slot goes FREE, its RATE (Hz) as saved; one it never stored the old 0.5 Hz', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 103;
    const hz = altSpec(fxType('CHORUS'), 'a')!;
    stored.buses[1].s4_a = toNorm(hz, 2);
    delete stored.buses[0].s2_a;
    const p = fromStored(stored)!;
    expect(p.buses[1].s4_free).toBe(1);
    expect(toValue(hz, p.buses[1].s4_a)).toBeCloseTo(2, 6);
    expect(p.buses[0].s2_free).toBe(1); // FX 1's FLANGER
    expect(toValue(hz, p.buses[0].s2_a)).toBeCloseTo(0.5, 6);
    expect(p.buses[1].s2_free).toBe(0); // a delay: as it was
    // A new project: everything on SYNC.
    const d = createDefaultProject();
    for (const b of d.buses) for (const id in b) if (/_free/.test(id)) expect(b[id], id).toBe(0);
  });

  it('SWEEP: FDBK means what it means on the other delays (no runaway from the middle of the knob)', () => {
    const x = burst(6);
    const tail = (fdbk: number) => {
      const out = runBus(1, only(1, slot(2, 'SWEEP', 1, TIME('1/8'), fdbk)), x);
      let p = 0;
      for (let i = SR * 5; i < SR * 6; i++) p = Math.max(p, Math.abs(out[i]));
      return p;
    };
    expect(tail(0.9)).toBeLessThan(0.01); // dies away within 5 s, as TAPE does
    expect(tail(0.7)).toBeLessThan(0.002);
  });

  it('the return guard: a runaway delay never passes -6 dBFS, and held there it is turned down 12 dB', () => {
    // TAPE at FDBK 1.1 (past unity on purpose) fed a loud burst: it runs away and stays.
    const x = Float32Array.from({ length: SR * 6 }, (_, i) => (i < SR * 0.5 ? Math.sin(i * 0.05) * 0.9 : 0));
    const out = runBus(1, only(1, slot(2, 'TAPE', 1, TIME('1/8'), 1.1)), x);
    expect(stats(out).peak).toBeLessThanOrEqual(0.5 + 1e-4);
    const rms = (a: number, b: number) => { let e = 0; for (let i = a; i < b; i++) e += out[i] * out[i]; return Math.sqrt(e / (b - a)); };
    const early = rms(SR * 0.6, SR * 1.0);
    const late = rms(SR * 5, SR * 6);
    expect(early).toBeGreaterThan(0.2); // it did run away
    expect(late).toBeLessThan(early * 0.35); // and was turned down
    expect(late).toBeGreaterThan(0.02); // a plateau, not silence
    // An ordinary echo is left alone: the same delay at FDBK 0.5 on a quiet input passes untouched.
    const q = Float32Array.from({ length: SR * 2 }, (_, i) => (i < 4800 ? Math.sin(i * 0.3) * 0.2 : 0));
    const plain = runBus(1, only(1, slot(2, 'TAPE', 1, TIME('1/8'), 0.5)), q);
    expect(stats(plain).peak).toBeLessThan(0.45);
    // A long reverb tail dies with its input and is never taken for one: a HALL at full LENGTH
    // after a loud chord decays exactly as the same chord 20 dB down does (where nothing acts).
    const chord = (g: number) => Float32Array.from({ length: SR * 6 }, (_, i) => (i < SR * 1.5 ? (Math.sin(i * 0.02) + Math.sin(i * 0.031)) * 0.2 * g : 0));
    const hall = { ...only(1, slot(3, 'HALL', 1, 1, 1)) };
    const big = runBus(1, hall, chord(0.5));
    const small = runBus(1, hall, chord(0.05));
    let worst = 0;
    for (let i = SR * 2; i < SR * 6; i += 480) worst = Math.max(worst, Math.abs(big[i] - small[i] * 10));
    expect(stats(big).peak).toBeLessThan(0.5);
    expect(worst).toBeLessThan(stats(big.subarray(SR * 2)).peak * 0.01 + 1e-6);
  });

  it('DELAY RATE on FREE: the echo comes back at its time in ms, whatever the tempo; the knob shows ms', () => {
    const click = Float32Array.from({ length: SR }, (_, i) => (i < 24 ? 0.8 : 0));
    const echoAt = (ms: number, bpm: number) => {
      const s = { ...only(1, slot(2, 'TAPE', 1, 0, 0)), s2_free: 1, s2_a: toNorm(FREE_RATE, ms) };
      const w = runBus(1, s, click, bpm);
      let at = 0;
      for (let i = 0; i < w.length; i++) if (Math.abs(w[i]) > Math.abs(w[at])) at = i;
      return (at / SR) * 1000;
    };
    expect(echoAt(7, 120)).toBeGreaterThan(6);
    expect(echoAt(7, 120)).toBeLessThan(9.5);
    expect(echoAt(80, 120)).toBeCloseTo(echoAt(80, 90), 0);
    expect(echoAt(80, 120)).toBeGreaterThan(79);
    expect(echoAt(80, 120)).toBeLessThan(83);
    expect(busKnob(1, 's2_a', { ...defaultBus(1), s2_free: 1 })!.spec.unit).toBe('MS');
    expect(busKnob(1, 's2_a', defaultBus(1))!.spec.options).toBeDefined(); // SYNC: note values
  });

  it('DELAY FEEDBACK sets how many repeats come back', () => {
    const tail = (fdbk: number) => {
      const out = runBus(1, only(1, slot(2, 'DUB TAPE', 1, TIME('1/4'), fdbk)), burst(2.2));
      return stats(out.subarray(95000, 98000)).peak; // FX 2 DUB TAPE: the 4th repeat at 120 BPM
    };
    expect(tail(0.9)).toBeGreaterThan(tail(0.1) * 5);
  });

  it('FX 2 DUCK: the lead playing ducks its own echoes', () => {
    const held = Float32Array.from({ length: SR }, (_, i) => Math.sin(i * 0.05) * 0.5);
    const echo = (duck: number) => stats(runBus(1, only(1, { ...slot(2, 'PING-PONG', 1, TIME('1/16')), tone_duck: duck }), held).subarray(SR / 2)).peak;
    expect(echo(1)).toBeLessThan(echo(0) * 0.3);
  });

  it('a send with nothing coming in falls silent and is skipped; a unit turned up again starts clean', () => {
    const bus = new FxBus(SR, 1);
    for (const [id, v] of Object.entries(only(1, slot(2, 'PING-PONG', 0.6)))) bus.setParam(id, v);
    bus.settle();
    const n = 128;
    const inL = new Float32Array(n), inR = new Float32Array(n);
    const outL = new Float32Array(n), outR = new Float32Array(n);
    inL[0] = inR[0] = 1;
    bus.process(inL, inR, outL, outR, 0, n);
    inL[0] = inR[0] = 0;
    let heard = 0;
    for (let i = 0; i < (SR * 2) / n; i++) {
      outL.fill(0);
      bus.process(inL, inR, outL, outR, 0, n);
      heard = Math.max(heard, ...outL);
    }
    expect(heard).toBeGreaterThan(0.01);
    bus.setParam('s2_vol', 0);
    for (let i = 0; i < (SR * 0.3) / n; i++) bus.process(inL, inR, outL, outR, 0, n);
    bus.setParam('s2_vol', 0.6);
    let stale = 0;
    for (let i = 0; i < (SR * 2) / n; i++) {
      outL.fill(0);
      bus.process(inL, inR, outL, outR, 0, n);
      stale = Math.max(stale, ...outL.map(Math.abs));
    }
    expect(stale).toBe(0);
  });

  it('a TYPE change while running fades over (no jump)', () => {
    const tone = Float32Array.from({ length: SR }, (_, i) => Math.sin(i * 0.02) * 0.5);
    const bus = new FxBus(SR, 1);
    for (const [id, v] of Object.entries(only(1, slot(1, 'TUBE', 1)))) bus.setParam(id, v);
    bus.settle();
    const out = new Float32Array(SR);
    const oL = new Float32Array(BLOCK), oR = new Float32Array(BLOCK);
    for (let o = 0; o < SR; o += BLOCK) {
      if (o === SR / 2) bus.setParam('s1_type', fxType('FUZZ')); // TUBE -> FUZZ
      oL.fill(0);
      bus.process(tone.subarray(o, o + BLOCK), tone.subarray(o, o + BLOCK), oL, oR, 0, BLOCK);
      out.set(oL, o);
    }
    let jump = 0;
    for (let i = SR / 2 - 2000; i < SR / 2 + 4000; i++) jump = Math.max(jump, Math.abs(out[i + 1] - out[i]));
    expect(jump).toBeLessThan(0.05);
  });

  it('a new project: the drums on FX 1 at every level, the synths on FX 2, only the LEAD sending; BASS, PAD and PLUCK dry (their own effects off)', () => {
    const p = createDefaultProject();
    const by = (k: string) => p.channels.find((c) => c.instrument === k)!;
    const levels = (k: string) => [by(k).bus, by(k).lvl1, by(k).lvl2, by(k).lvl3, by(k).lvl4];
    for (const k of ['kick', 'snare', 'hat', 'perc']) expect(levels(k), k).toEqual([0, 1, 1, 1, 1]);
    expect(levels('lead')).toEqual([1, 0.5, 0.5, 0.5, 0]);
    for (const k of ['bass', 'pad', 'pluck']) expect(levels(k), k).toEqual([1, 0, 0, 0, 0]);
    expect(by('pad').sounds.pad!.lowcut).toBe(20);
  });

  it('bus settings are saved', () => {
    const p = createDefaultProject();
    p.buses[0].s3_type = fxType('REVERSE');
    p.buses[1].s3_a = 0.83;
    p.buses[1].tone_duck = 0.9;
    const back = fromStored(JSON.parse(JSON.stringify(toStored(p))))!;
    expect(back.buses).toEqual(p.buses);
  });

  it('v97 effects: FOLD folds, RING moves the pitch, STUTTER repeats the slice to the hold\'s end, TAPE STOP slows to a stop', () => {
    // The KICK on FX 2 into slot 2 only, with the effect there (its controls as given, else its defaults).
    const wetOf = (type: string, a?: number, b?: number, steps = [0], seconds = 1.0) => {
      const run = (lvl2: number) => {
        const p = kickProject(steps, { bpm: 120 });
        p.channels[0].patterns[0].length = 32;
        p.channels[0].bus = 1;
        noFx(p.channels[0]);
        p.channels[0].lvl2 = lvl2;
        onlyBus(p, 1, { [`s2_vol`]: 1, [`s2_type`]: fxType(type), [`s2_a`]: typeNorm(fxType(type), 'a', a), [`s2_b`]: typeNorm(fxType(type), 'b', b) });
        const e = engineWith(p);
        e.handleMessage({ type: 'transport', playing: true });
        return render(e, seconds).l;
      };
      const dry = run(0), all = run(1);
      return all.map((v, i) => v - dry[i]);
    };
    const level = (l: Float32Array, a: number, b: number) => stats(l.subarray(Math.round(a * SR), Math.round(b * SR))).peak;
    const crossings = (l: Float32Array) => { let c = 0; for (let i = 1; i < l.length; i++) if ((l[i - 1] < 0) !== (l[i] < 0)) c++; return c; };
    // FOLD: harder DRIVE folds the kick into many more zero crossings than TUBE's.
    const fold = wetOf('FOLD', 1, 16000), tube = wetOf('TUBE', 1, 16000);
    expect(stats(fold).nan).toBe(false);
    expect(crossings(fold.subarray(0, SR / 4))).toBeGreaterThan(crossings(tube.subarray(0, SR / 4)) * 1.5);
    // RING: shown as FREQ / SPREAD, and it sounds.
    expect(typeSpec(fxType('RING'), 'a').name).toBe('FREQ');
    expect(level(wetOf('RING', 500, 0), 0, 0.1)).toBeGreaterThan(0.01);
    // STUTTER / TAPE STOP are inserts: the KICK through them (level 1) instead of straight out.
    const through = (type: string, a: number, b: number, mix: number, steps = [0], seconds = 1.0, lvl2 = 1, decay = 0.05) => {
      const p = kickProject(steps, { bpm: 120 });
      p.channels[0].sounds.kick!.t_decay = decay;
      p.channels[0].patterns[0].length = 32;
      p.channels[0].bus = 1;
      noFx(p.channels[0]);
      p.channels[0].lvl2 = lvl2;
      onlyBus(p, 1, { s2_vol: mix, s2_type: fxType(type), s2_a: typeNorm(fxType(type), 'a', a), s2_b: typeNorm(fxType(type), 'b', b) });
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      return render(e, seconds).l;
    };
    const plain = through('STUTTER', 2, 1, 1, [0], 1.0, 0); // nothing through it: the kick as it is
    // MIX 0: the slot passes it untouched.
    const passed = through('STUTTER', 2, 1, 0);
    let worst = 0; for (let i = 0; i < plain.length; i++) worst = Math.max(worst, Math.abs(passed[i] - plain[i]));
    expect(worst).toBeLessThan(1e-4);
    // STUTTER, SLICE 1/16 (0.125 s), HOLD 1/4 (0.5 s): the first slice passes, then repeats
    // every 0.125 s to 0.5 s (the kick, long gone by then, heard again); the next hold is silence.
    const st = through('STUTTER', 2, 1, 1);
    expect(level(plain, 0.125, 0.14)).toBeLessThan(1e-3);
    expect(level(st, 0.125, 0.14)).toBeGreaterThan(0.05);
    expect(level(st, 0.375, 0.39)).toBeGreaterThan(0.05);
    expect(level(st, 0.52, 0.9)).toBeLessThan(1e-3);
    // TAPE STOP, TIME 1/4, EVERY 1/2 BAR (1 s): as it is until the last 0.5 s, then a long kick
    // hit at 0.5 s slows down (a tape stop starts near full speed): it no longer matches the plain one.
    const plain2 = through('TAPE STOP', 2, 0, 1, [0, 4], 1.0, 0, 0.6);
    const ts = through('TAPE STOP', 2, 0, 1, [0, 4], 1.0, 1, 0.6);
    let early = 0, late = 0;
    for (let i = Math.round(0.02 * SR); i < Math.round(0.45 * SR); i++) early = Math.max(early, Math.abs(ts[i] - plain2[i]));
    for (let i = Math.round(0.5 * SR); i < Math.round(0.95 * SR); i++) late = Math.max(late, Math.abs(ts[i] - plain2[i]));
    expect(early).toBeLessThan(1e-4);
    expect(late).toBeGreaterThan(0.05);
  });

  it('v97: a v96 save\'s slot TYPE (values, step locks, SONG lanes) keeps its effect though the bank grew', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 96;
    // In the v96 bank PLATE was 13 and HALL 15 (now 15 / 17, FOLD and RING before them).
    stored.buses[1].s3_type = 13;
    stored.channels[6].patterns[0].steps = [{ i: 0, n: 57, l: { 'b:1:s3_type': 15 } }];
    stored.song = { rows: [{ b: 4, p: [0, 0, 0, 0, 0, 0, 0, 0] }], a: { 'b:1:s4_type': [[0, 3]] } };
    const back = fromStored(stored)!;
    expect(FX_BANK[back.buses[1].s3_type].name).toBe('PLATE');
    expect(FX_BANK[back.channels[6].patterns[0].steps[0].locks!['b:1:s3_type']].name).toBe('HALL');
    expect(FX_BANK[back.song.auto!['b:1:s4_type'][0][1]].name).toBe('CHORUS');
  });

  it('REVERSE: a hit on the beat swells back with its peak exactly RATE later, then every RATE with feedback', () => {
    // The KICK once at the bar's start, on FX 2 into slot 2 only: REVERSE at 1/4 (0.5 s at 120 BPM).
    const wet = (rate: string, fdbk = 0.5) => {
      const run = (lvl2: number) => {
        const p = kickProject([0], { bpm: 120 });
        p.channels[0].patterns[0].length = 32; // one hit in two bars
        p.channels[0].bus = 1;
        noFx(p.channels[0]);
        p.channels[0].lvl2 = lvl2;
        onlyBus(p, 1, slot(2, 'REVERSE', 1, TIME(rate), fdbk));
        const e = engineWith(p);
        render(e, 0.137); // stopped a while first: the grain grid must follow the bar, not the engine's start
        e.handleMessage({ type: 'transport', playing: true });
        return render(e, 1.8).l;
      };
      const dry = run(0), all = run(1);
      return all.map((v, i) => v - dry[i]);
    };
    const peakAt = (l: Float32Array, from: number, to: number) => {
      let at = 0, m = 0;
      for (let i = Math.round(from * SR); i < Math.round(to * SR); i++) if (Math.abs(l[i]) > m) { m = Math.abs(l[i]); at = i; }
      return at / SR;
    };
    const q = wet('1/4');
    expect(peakAt(q, 0.25, 0.75)).toBeCloseTo(0.5, 1.7); // within ~10 ms of one RATE
    expect(peakAt(q, 0.75, 1.25)).toBeCloseTo(1.0, 1.7); // the next echo, one RATE on
    const e8 = wet('1/8');
    expect(peakAt(e8, 0.15, 0.35)).toBeCloseTo(0.25, 1.7);
    // No feedback: one echo only (no second copy a RATE later).
    const once = wet('1/4', 0);
    const level = (l: Float32Array, a: number, b: number) => stats(l.subarray(Math.round(a * SR), Math.round(b * SR))).peak;
    expect(level(once, 0.8, 1.1)).toBeLessThan(level(once, 0.35, 0.55) * 0.05);
  });

  it('a track\'s level into one slot feeds that effect only', () => {
    // A kick on FX 2 with a delay in slot 2 and a reverb in slot 3, both up.
    const tail = (lvl2: number, lvl3: number) => {
      const p = kickProject([0], { bpm: 120 });
      p.channels[0].bus = 1;
      noFx(p.channels[0]);
      Object.assign(p.channels[0], { lvl2, lvl3 });
      onlyBus(p, 1, { ...slot(2, 'PING-PONG', 1, TIME('1/4'), 0), ...slot(3, 'PLATE', 1) });
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const { l } = render(e, 0.6);
      // The reverb rings right after the hit has died; the echo comes a quarter note later.
      return { verb: stats(l.subarray(9000, 12000)).peak, echo: stats(l.subarray(24000, 26000)).peak };
    };
    const none = tail(0, 0), delay = tail(1, 0), verb = tail(0, 1);
    expect(none.verb).toBeLessThan(1e-4);
    expect(none.echo).toBeLessThan(1e-4);
    expect(delay.echo).toBeGreaterThan(0.01);
    expect(delay.verb).toBeLessThan(1e-4); // in the delay, not in the reverb
    expect(verb.verb).toBeGreaterThan(0.001);
    expect(verb.echo).toBeLessThan(delay.echo * 0.2); // in the reverb, not in the delay
  });

  it('COMP MIX: the compressor in parallel (0 = the track untouched, 1 = all of it compressed); the sends do not depend on it', () => {
    const play = (mix: number, send = 0) => {
      const p = kickProject([0, 4, 8, 12], { bpm: 120 });
      p.channels[0].volume = 1;
      noFx(p.channels[0]);
      Object.assign(p.channels[0], { lvl1: mix, lvl3: send });
      onlyBus(p, 0, { cmp_thresh: -40, cmp_ratio: 20, cmp_attack: 0.0001, ...slot(3, 'TAPE', 1, TIME('1/8'), 0) });
      const dry = kickProject([0, 4, 8, 12], { bpm: 120 });
      dry.channels[0].volume = 1;
      noFx(dry.channels[0]);
      const run = (q: Project) => {
        const e = engineWith(q);
        e.handleMessage({ type: 'transport', playing: true });
        return render(e, 0.5).l;
      };
      return { out: run(p), dry: run(dry) };
    };
    const off = play(0);
    let err = 0;
    for (let i = 0; i < off.dry.length; i++) err = Math.max(err, Math.abs(off.out[i] - off.dry[i]));
    expect(err).toBeLessThan(1e-7); // MIX 0: not in the compressor at all
    const on = play(1), half = play(0.5);
    const body = (l: Float32Array) => Math.sqrt(l.subarray(600, 3000).reduce((a, v) => a + v * v, 0) / 2400);
    expect(body(on.out)).not.toBeCloseTo(body(on.dry), 3); // compressed
    // Half: between the two.
    const lo = Math.min(body(on.out), body(on.dry)), hi = Math.max(body(on.out), body(on.dry));
    expect(body(half.out)).toBeGreaterThan(lo);
    expect(body(half.out)).toBeLessThan(hi);
    // In the DELAY without being in the compressor: the echo is there, the hit as it was.
    const sent = play(0, 1);
    let diff = 0;
    for (let i = 12000; i < 14000; i++) diff = Math.max(diff, Math.abs(sent.out[i] - off.out[i]));
    expect(diff).toBeGreaterThan(0.001); // the echo, an eighth later
  });

  it('FX 1\'s FILTER is each track\'s own: one knob, a MIX per track', () => {
    // KICK and SNARE both playing, the FILTER a low low-pass: only the track with FILTER MIX up loses its highs.
    const highs = (kickMix: number, snareMix: number) => {
      const p = kickProject([0], { bpm: 120 });
      const snare = p.channels[1];
      snare.patterns[0].steps[0].active = true;
      p.channels[0].lvl4 = kickMix;
      snare.lvl4 = snareMix;
      p.buses[0].flt = 0.1;
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const { l } = render(e, 0.2);
      // Energy above ~4 kHz: the difference of neighbouring samples.
      let hf = 0;
      for (let i = 1; i < l.length; i++) hf += (l[i] - l[i - 1]) ** 2;
      return hf;
    };
    const both = highs(1, 1), neither = highs(0, 0), kickOnly = highs(1, 0);
    expect(both).toBeLessThan(neither * 0.05);
    expect(kickOnly).toBeGreaterThan(neither * 0.3); // the snare's highs are still there
    expect(kickOnly).toBeLessThan(neither);
  });

  it('FX 1\'s FILTER ENV follows the whole kit: a kick opens the filter for the hat too', () => {
    // A HAT under a low low-pass with ENV up: on its own it stays dark; with the KICK hitting
    // on the same step (itself out of the filter's sound: we listen to the highs) it opens.
    const highs = (withKick: boolean) => {
      const p = kickProject(withKick ? [0] : [], { bpm: 120 });
      p.channels[0].volume = 1;
      const hat = p.channels[2];
      hat.patterns[0].steps[0].active = true;
      hat.volume = 0.05; // quiet: on its own it barely moves the filter
      Object.assign(p.buses[0], { flt: 0.12, flt_env: 1, flt_rel: 0.3 });
      const e = engineWith(p);
      e.handleMessage({ type: 'transport', playing: true });
      const { l } = render(e, 0.15);
      let hf = 0;
      for (let i = 2; i < l.length; i++) hf += (l[i] - 2 * l[i - 1] + l[i - 2]) ** 2; // the top of the band
      return hf;
    };
    expect(highs(true)).toBeGreaterThan(highs(false) * 3);
  });

  it('a muted send (a tap on its TRACK FX knob) feeds its effect nothing; its level kept, unmuted it feeds again', () => {
    const echo = (fxMute: number, live?: number) => {
      const p = kickProject([0], { bpm: 120 });
      p.channels[0].bus = 1;
      noFx(p.channels[0]);
      p.channels[0].lvl2 = 1;
      p.channels[0].fxMute = fxMute;
      onlyBus(p, 1, slot(2, 'PING-PONG', 1, TIME('1/4'), 0));
      const e = engineWith(p);
      if (live !== undefined) {
        e.handleMessage({ type: 'setMix', channel: 0, id: 'fxmute', value: live });
        render(e, 0.5); // the fade (a 20 ms one-pole) all but done
      }
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 0.6).l.subarray(24000, 26000)).peak;
    };
    expect(echo(0)).toBeGreaterThan(0.01);
    expect(echo(2)).toBeLessThan(1e-4); // muted as saved
    expect(echo(0, 2)).toBeLessThan(1e-4); // muted live
    expect(echo(2, 0)).toBeGreaterThan(0.01); // unmuted: the level as it was
    expect(echo(1)).toBeGreaterThan(0.01); // another slot's mute: no effect on this one
    // Saved and read back.
    const p = createDefaultProject();
    p.channels[3].fxMute = 5;
    expect(fromStored(JSON.parse(JSON.stringify(toStored(p))))!.channels[3].fxMute).toBe(5);
  });

  it('a track is on one bus: moved to the other, its levels feed that bus\'s slots', () => {
    const p = kickProject([0], { bpm: 120 });
    noFx(p.channels[0]);
    p.channels[0].lvl2 = 1;
    onlyBus(p, 0, slot(2, 'FLANGER', 0)); // FX 1's slot 2 silent
    onlyBus(p, 1, slot(2, 'PING-PONG', 1, TIME('1/4'), 0));
    const echo = (bus: number) => {
      const e = engineWith(p);
      e.handleMessage({ type: 'setRouting', channel: 0, bus });
      e.handleMessage({ type: 'transport', playing: true });
      return stats(render(e, 0.6).l.subarray(24000, 26000)).peak;
    };
    expect(echo(0)).toBeLessThan(1e-4);
    expect(echo(1)).toBeGreaterThan(0.01);
  });

  it('a v86 save: a track on FX 1 keeps its amount on all four slots, one on FX 2 its level into the three effects it had; settings, live knobs, locks and lanes follow', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 86;
    for (const c of stored.channels) { delete c.bus; delete c.lvl; }
    Object.assign(stored.channels[0], { fx1: 1, fxSend: 0, sendLevel: 0.5 });
    Object.assign(stored.channels[1], { fx1: 0.4, fxSend: 2, sendLevel: 0.9 }); // on both: FX 1 stays
    Object.assign(stored.channels[4], { fx1: 0, fxSend: 0, sendLevel: 0.5 }); // on neither
    Object.assign(stored.channels[6], { fx1: 0, fxSend: 2, sendLevel: 0.7 });
    stored.channels[6].liveFunc = ['fx2:dly_vol', 'mix:send'];
    stored.channels[1].live = ['fx1:mod_vol', 'mix:fx1'];
    stored.buses = [
      { cmp_ratio: 4, mod_vol: 0.3, mod_type: 1, mod_rate: 2, mod_depth: 0.8, dly_vol: 0.2, dly_type: 2, dly_rate: 6, dly_fdbk: 0.55, flt: 0.3 },
      { drv_vol: 0.1, drv_type: 2, drv_drive: 0.7, drv_tone: 1000, dly_vol: 0.6, dly_type: 1, dly_rate: 3, dly_fdbk: 0.9, vrb_vol: 0.5, vrb_type: 2, vrb_size: 0.2, vrb_len: 0.9, tone_low: 300, tone_duck: 0.8 },
    ];
    stored.channels[6].patterns[0].steps = [{ i: 0, n: 57, v: 0.8, l: { 'b:1:dly_fdbk': 0.55, 'm:6:send': 0.2, 'b:1:vrb_type': 0 } }];
    stored.song = { rows: [{ b: 4, p: [0, 0, 0, 0, 0, 0, 0, 0] }], a: { 'm:0:fx1': [[0, 0.5]], 'b:0:mod_vol': [[0, 0.9]], 'm:4:send': [[0, 1]] } };
    const back = fromStored(stored)!;
    const levels = (ch: number) => { const c = back.channels[ch]; return [c.bus, c.lvl1, c.lvl2, c.lvl3, c.lvl4]; };
    expect(levels(0)).toEqual([0, 1, 1, 1, 1]);
    expect(levels(1)).toEqual([0, 0.4, 0.4, 0.4, 0.4]);
    expect(levels(4)).toEqual([1, 0, 0, 0, 0]);
    expect(levels(6)).toEqual([1, 0.7, 0.7, 0.7, 0]);
    const [fx1, fx2] = back.buses;
    expect([fx1.cmp_ratio, fx1.flt]).toEqual([4, 0.3]);
    expect([fx1.s2_vol, FX_BANK[fx1.s2_type].name, fx1.s2_b]).toEqual([0.3, 'PHASER', 0.8]);
    expect(fx1.s2_a).toBeCloseTo(toNorm(altSpec(fxType('PHASER'), 'a')!, 2), 9); // 2 Hz on MOD's FREE scale (v104)
    expect(fx1.s2_free).toBe(1);
    expect([fx1.s3_vol, FX_BANK[fx1.s3_type].name]).toEqual([0.2, 'REVERSE']);
    expect(fx1.s3_a).toBeCloseTo(6 / 11, 9);
    expect(fx1.s3_b).toBeCloseTo(0.5, 9);
    expect([fx2.s1_vol, FX_BANK[fx2.s1_type].name, fx2.s1_a]).toEqual([0.1, 'BIT', 0.7]);
    expect([fx2.s2_vol, FX_BANK[fx2.s2_type].name]).toEqual([0.6, 'DUB TAPE']);
    expect([fx2.s3_vol, FX_BANK[fx2.s3_type].name, fx2.s3_a, fx2.s3_b]).toEqual([0.5, 'SPRING', 0.2, 0.9]);
    expect([fx2.s4_vol, fx2.tone_low, fx2.tone_duck, fx2.tone_high]).toEqual([0, 300, 0.8, 16000]);
    expect(back.channels[6].liveFunc).toEqual(INSTRUMENTS.lead.liveFunc); // v88: the type's live knobs
    expect(back.channels[1].live).toEqual(INSTRUMENTS.snare.live);
    const locks = back.channels[6].patterns[0].steps[0].locks!;
    expect(locks['b:1:s2_b']).toBeCloseTo(0.5, 9);
    expect([locks['m:6:lvl1'], locks['m:6:lvl2'], locks['m:6:lvl3'], locks['m:6:lvl4']]).toEqual([0.2, 0.2, 0.2, undefined]);
    expect(FX_BANK[locks['b:1:s3_type']].name).toBe('ROOM');
    expect(back.song.auto).toEqual({
      'm:0:lvl1': [[0, 0.5]], 'm:0:lvl2': [[0, 0.5]], 'm:0:lvl3': [[0, 0.5]], 'm:0:lvl4': [[0, 0.5]], 'b:0:s2_vol': [[0, 0.9]],
    }); // the BASS's old send lane goes: it sent nothing
    // And as saved now, it reads back the same.
    expect(fromStored(JSON.parse(JSON.stringify(toStored(back))))).toEqual(back);
  });
});

describe('v41: the FM envelope', () => {
  const play = (sound: Record<string, number>) => {
    const p = kickProject([], { bpm: 120 });
    const bass = p.channels[4];
    noFx(bass);
    bass.sounds.bass = { ...presetSound('bass', INSTRUMENTS.bass.presets.findIndex((x) => x.name === 'ACID')), fm: 0.6, ...sound }; // ACID with the old FM 2:3's FM LVL
    bass.patterns[0].steps[0].active = true;
    bass.patterns[0].steps[0].gate = 8;
    const e = engineWith(p);
    e.handleMessage({ type: 'transport', playing: true });
    return render(e, 0.5).l;
  };
  const differ = (a: Float32Array, b: Float32Array) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

  it('FM ATK / FM DEC shape the FM on their own; the filter envelope no longer moves it', () => {
    const open = { cutoff: 20000, reso: 0, fenv: 0 };
    // Filter fully open: FLT DEC changes nothing, FM DEC changes the sound.
    expect(differ(play({ ...open, fdecay: 0.05 }), play({ ...open, fdecay: 2 }))).toBeLessThan(1e-6);
    expect(differ(play({ ...open, fmdecay: 0.05 }), play({ ...open, fmdecay: 2 }))).toBeGreaterThan(0.01);
  });

  it('every TIMBRE sound starts with the FM envelope where its filter envelope is', () => {
    for (const k of ['bass', 'pad', 'lead', 'pluck'] as const) {
      for (const t of [0, 0.3, 0.5, 1]) {
        const s = macroSound(k, t, 0.5, INSTRUMENTS[k].params);
        if (s.fattack !== undefined) expect(s.fmattack, `${k} ${t}`).toBeCloseTo(s.fattack, 9);
        if (s.fdecay !== undefined) expect(s.fmdecay, `${k} ${t}`).toBeCloseTo(s.fdecay, 9);
      }
    }
  });

  it('v40 saves: FM ATK / DEC take FLT ATK / DEC (values, trims, locks); FX 2 and FX 3 swap; FX settings reset', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 40;
    // (On the PLUCK: the BASS is rebuilt from v68's sounds on load.)
    const pluck = stored.channels[7];
    pluck.sounds.pluck.fattack = 0.02;
    pluck.sounds.pluck.fdecay = 0.7;
    delete pluck.sounds.pluck.fmattack;
    delete pluck.sounds.pluck.fmdecay;
    pluck.trims = { pluck: { fdecay: 0.1 } };
    pluck.patterns[0].steps = [{ i: 0, n: 45, v: 0.8, l: { fdecay: 0.4 } }];
    stored.channels[5].fxSend = 3; // the old pad reverb
    stored.channels[6].fxSend = 2; // the old dub delay
    stored.buses = [{ dly_vol: 1 }, {}, {}];
    const back = fromStored(stored)!;
    const b = back.channels[7];
    expect([b.sounds.pluck!.fmattack, b.sounds.pluck!.fmdecay]).toEqual([0.02, 0.7]);
    // Its trims (v78: taken again from its values) still make the FM DEC it had.
    const specs = INSTRUMENTS.pluck.params, spec = specs.find((q) => q.id === 'fmdecay')!;
    expect(applyTrim(spec, hiddenSound('pluck', b.sounds.pluck!, specs).fmdecay, b.trims.pluck!.fmdecay)).toBeCloseTo(0.7, 6);
    expect(b.patterns[0].steps[0].locks).toEqual({ fdecay: 0.4, fmdecay: 0.4 });
    // v41 swapped them (PAD on the pad bus, LEAD on its own); v81: the PAD's bus went (its own
    // MOD stands in; its VERB went in v91), the LEAD's is FX 2.
    expect([back.channels[5].lvl2, back.channels[6].bus, back.channels[6].lvl2]).toEqual([0, 1, 0.5]);
    expect(back.channels[5].sounds.pad!.verb).toBeUndefined();
    expect(back.buses).toEqual(createDefaultProject().buses);
  });
});

describe('PAD / PLUCK chord slides, FM LVL2', () => {

  it('PAD / PLUCK have a SLIDE knob on their page; PAD FM LVL2 follows FM LVL', () => {
    expect(INSTRUMENTS.pad.layout).toContain('glide');
    expect(INSTRUMENTS.pluck.layout).toContain('glide');
    expect(linkedParams('pad', 'fm')).toEqual(['fm2']);
    for (let t = 0; t <= 1; t += 0.25) for (const x of [0, 0.5, 1]) expect(macroSound('pad', t, x, PAD_PARAMS).fm2).toBe(macroSound('pad', t, x, PAD_PARAMS).fm);
  });

  it('FM LVL2 sets the second stack\'s modulation on its own', () => {
    for (const [kind, params, fixed] of [['pad', PAD_PARAMS, PAD_FIXED]] as const) {
      const out = (set: Record<string, number>) => {
        const s = new Synth(SR, params, fixed);
        const sound: Record<string, number> = { ...macroSound(kind, 0.5, 0.5, params), carriers: 1, fm: 0.8, fmdecay: 10, ...set };
        for (const id in sound) s.setParam(id, sound[id]);
        s.noteOn(57, 1, 57, false);
        const l = new Float32Array(SR / 4);
        s.render(l, new Float32Array(l.length), 0, l.length);
        return l;
      };
      const diff = (a: Float32Array, b: Float32Array) => a.reduce((d, x, i) => d + (x - b[i]) ** 2, 0) / a.reduce((d, x) => d + x * x, 0);
      expect(diff(out({ fm2: 0 }), out({ fm2: 0.8 })), kind).toBeGreaterThan(0.05); // stack 2 clean vs modulated
    }
  });

  it('an older save without FM LVL2 takes its FM LVL (and its FM LVL trim)', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    const pad = stored.channels[5].sounds.pad;
    pad.fm = 0.33;
    delete pad.fm2;
    const q = fromStored(stored)!.channels[5].sounds.pad!;
    expect(q.fm2).toBe(0.33);
  });
});

describe('v43: KICK TIMBRE sounds run soft -> extreme', () => {
  const specs = INSTRUMENTS.kick.params;
  const at = (t: number, x: number) => macroSound('kick', t, x, specs);

  it('INT 50 is each sound as designed; INT 0 sweeps less and slower-starting, INT 100 more', () => {
    MACROS.kick.anchors.forEach((a, i) => {
      const t = anchorPosition('kick', i);
      for (const id in a.values) expect(at(t, 0.5)[id], `${a.name} ${id}`).toBeCloseTo(a.values[id], 6);
      expect(at(t, 0).t_sweep, a.name).toBeLessThan(at(t, 0.5).t_sweep);
      expect(at(t, 1).t_sweep, a.name).toBeGreaterThanOrEqual(at(t, 0.5).t_sweep - 6);
      expect(at(t, 0).drive, a.name).toBeLessThanOrEqual(at(t, 0.5).drive);
    });
    // TECHNO's extreme: hard house, a taller and longer drop than PUNCH's, shorter than PSY
    // DOOF's, on sweep rather than DRIVE; PSY's: a longer zap, its click gone.
    const punch = anchorPosition('kick', 2), techno = anchorPosition('kick', 3), psy = anchorPosition('kick', 4);
    expect(at(techno, 1).t_sweep).toBeGreaterThan(at(punch, 1).t_sweep);
    expect(at(techno, 1).t_stime).toBeGreaterThan(at(punch, 1).t_stime);
    expect(at(techno, 1).t_stime).toBeLessThan(at(psy, 1).t_stime);
    expect(at(techno, 1).drive).toBeLessThan(20);
    expect(at(psy, 1).t_stime).toBeGreaterThan(at(psy, 0.5).t_stime);
    expect(at(psy, 0).c_level).toBeGreaterThan(at(psy, 0.5).c_level);
    expect(at(psy, 1).c_level).toBe(0);
  });

  it('every KICK sound plays as loud at INT 0 and 100 as at 50 (within 1 dB)', () => {
    MACROS.kick.anchors.forEach((a, i) => {
      const t = anchorPosition('kick', i);
      const sound = (x: number) => ({ ...presetSound('kick', 0), ...at(t, x), timbre: t, intensity: x });
      const mid = loudness(0, 'kick', sound(0.5));
      for (const x of [0, 1]) expect(Math.abs(loudness(0, 'kick', sound(x)) - mid), `${a.name} INT ${x}`).toBeLessThan(1);
    });
  }, 30_000);

  it('the body sweep is held at the top of the hearing range (no aliasing above it)', () => {
    // Two sweeps that both start far above 18 kHz sound the same while held there.
    const hit = (sweep: number) => {
      const d = new Drum(SR, KICK_PARAMS);
      for (const [id, v] of Object.entries({ ...presetSound('kick', 0), t_pitch: 1000, t_sweep: sweep, t_stime: 2, t_decay: 2, c_level: 0, drive: 1 })) d.setParam(id, v);
      d.noteOn(33, 1, 33, false);
      const l = new Float32Array(2400), r = new Float32Array(2400);
      d.render(l, r, 0, 2400);
      return l;
    };
    const a = hit(120), b = hit(110);
    expect(stats(a).peak).toBeGreaterThan(0.1);
    expect(a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0)).toBeLessThan(1e-6);
  });

  it('v42 saves: a KICK keeps its BD DEC (now a trim) and its SWEEP trim size; the rest follows the new sounds', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 42;
    const kick = stored.channels[0];
    const techno = anchorPosition('kick', 3);
    Object.assign(kick.sounds.kick, { timbre: techno, intensity: 1, t_decay: 2 });
    kick.trims = { kick: { t_sweep: 0.1 } };
    const back = fromStored(stored)!.channels[0];
    const sound = back.sounds.kick!, trims = back.trims.kick!;
    expect(sound.t_decay).toBeCloseTo(2, 6);
    expect(trims.t_sweep).toBeCloseTo(0.08, 9);
    const hidden = at(techno, 1);
    expect(sound.t_stime).toBeCloseTo(hidden.t_stime, 9); // the new extreme
    expect(sound.t_sweep).toBeCloseTo(applyTrim(paramSpec('kick', 't_sweep')!, hidden.t_sweep, 0.08), 9);
    expect(applyTrim(paramSpec('kick', 't_decay')!, hidden.t_decay, trims.t_decay)).toBeCloseTo(2, 6);
  });
});

describe('AIR (KICK, SNARE)', () => {
  const rms = (x: Float32Array, a: number, b: number) => {
    let sum = 0;
    for (let i = a; i < b; i++) sum += x[i] * x[i];
    return Math.sqrt(sum / (b - a));
  };
  /** One hit, dry and through post (AIR), 2 s. */
  const hit = (kind: 'kick' | 'snare', values: Record<string, number>) => {
    const d = kind === 'kick' ? new Drum(SR, KICK_PARAMS) : new Drum(SR, SNARE_PARAMS);
    for (const [id, v] of Object.entries({ ...presetSound(kind, 2), ...values })) d.setParam(id, v);
    d.noteOn(33, 0.8, 33, false);
    const n = SR * 2, l = new Float32Array(n), r = new Float32Array(n);
    for (let o = 0; o < n; o += BLOCK) d.render(l, r, o, o + BLOCK);
    const dry = l.slice();
    for (let o = 0; o < n; o += BLOCK) d.post(l.subarray(o, o + BLOCK), r.subarray(o, o + BLOCK), BLOCK);
    return { dry, out: l, wet: l.map((v, i) => v - dry[i]), wetR: r.map((v, i) => v - dry[i]) };
  };

  it('AIR LVL 0 leaves the hit untouched; turned up it adds a tail under the hit', () => {
    for (const kind of ['kick', 'snare'] as const) {
      const off = hit(kind, { air: 0 });
      expect(off.out, kind).toEqual(off.dry);
      // The KICK reaches 12 dB higher since v102: 0.5 = the old full level.
      const on = hit(kind, { air: kind === 'kick' ? 0.5 : 1 });
      const peak = stats(on.dry).peak, wet = stats(on.wet).peak;
      expect(wet, kind).toBeGreaterThan(peak * 0.1); // audible: within 20 dB
      expect(wet, kind).toBeLessThan(peak * 0.5); // under the hit
      // Mono: the same tail on both sides.
      expect(on.wetR, kind).toEqual(on.wet);
      // Short at the default SIZE (a break's room, not a hall): gone 60 dB under the hit by 0.4 s.
      expect(rms(on.wet, Math.floor(SR * 0.4), Math.floor(SR * 0.8)), kind).toBeLessThan(peak * 0.001);
    }
  });

  it("the SNARE's AIR stays out of the low mids (its pre-EQ)", () => {
    // A low body only (200 Hz tone, no wires, stick or shell): hardly anything comes back.
    const body = hit('snare', { air: 1, t_pitch: 200, t_sweep: 0, m_level: 0, c_level: 0, t_shell: 0, drive: 1 });
    expect(stats(body.wet).peak).toBeLessThan(stats(body.dry).peak * 0.05);
  });

  it('AIR TAIL shapes a fixed-length room: low falls steeply at once, high holds then rolls off; silent after 0.5 s', () => {
    const at = (airsize: number, a: number, b: number) => rms(hit('kick', { air: 1, airsize }).wet, Math.floor(SR * a), Math.floor(SR * b));
    // Low TAIL: most of it in the first 100 ms. High TAIL: as strong late (0.3-0.4 s) as early on.
    expect(at(0, 0.3, 0.4)).toBeLessThan(at(0, 0.02, 0.1) * 0.05);
    expect(at(1, 0.3, 0.4)).toBeGreaterThan(at(1, 0.02, 0.1) * 0.25); // the KICK's boom (2026-12) weighs on the start
    // The middle: in between.
    expect(at(0.5, 0.3, 0.4)).toBeGreaterThan(at(0, 0.3, 0.4));
    expect(at(0.5, 0.3, 0.4)).toBeLessThan(at(1, 0.3, 0.4));
    // A fixed length: nothing left after it, whatever the TAIL.
    for (const t of [0, 0.5, 1]) expect(at(t, 0.52, 1.5), `${t}`).toBe(0);
  });

  it("the KICK's AIR keeps out of the low end (its fixed EQ: a smile from 100 Hz since 2026-12)", () => {
    // A pure sub body (no click): next to nothing comes back, far less than from the whole hit.
    const sub = hit('kick', { air: 0.5, c_level: 0, t_sweep: 0, drive: 1 }); // the old full level (v102)
    const whole = hit('kick', { air: 0.5 });
    expect(stats(sub.wet).peak).toBeLessThan(stats(sub.dry).peak * 0.04); // under -28 dB
    expect(stats(whole.wet).peak / stats(whole.dry).peak).toBeGreaterThan(5 * stats(sub.wet).peak / stats(sub.dry).peak);
  });

  it('v75: a v73 / v74 AIR LEN (s; its locks, SONG lanes) becomes the AIR SIZE with that RT60; older saves keep theirs', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 74;
    stored.channels[0].sounds.kick.airsize = 0.131; // 0.03 x 40^0.4
    stored.channels[1].patterns[0].steps = [{ i: 0, n: 33, v: 0.8, l: { airsize: 0.8 } }];
    stored.song.a = { 's:0:airsize': [[0, 0.03]] };
    const p = fromStored(stored)!;
    expect(p.channels[0].sounds.kick!.airsize).toBeCloseTo(0.4, 2);
    expect(p.channels[1].patterns[0].steps[0].locks!.airsize).toBeCloseTo(Math.log(0.8 / 0.03) / Math.log(40), 6);
    expect(p.song.auto!['s:0:airsize'][0][1]).toBeCloseTo(0, 9);
    const older = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    older.version = 72;
    older.channels[0].sounds.kick.airsize = 0.7;
    expect(fromStored(older)!.channels[0].sounds.kick!.airsize).toBe(0.7);
  });

  it('every drum has AIR on module 6 (PERC since v95; the HAT its natural room, AIR SIZE)', () => {
    for (const k of SOUND_KINDS) expect(INSTRUMENTS[k].params.some((p) => p.id === 'air'), k).toBe(INSTRUMENTS[k].drum);
    expect([INSTRUMENTS.hat.layout[5], INSTRUMENTS.hat.layout[13]]).toEqual(['air', 'hairsize']);
    expect([INSTRUMENTS.perc.layout[5], INSTRUMENTS.perc.layout[13]]).toEqual(['air', 'hairsize']); // v96: the HAT's natural room
  });

  it('PERC AIR (the natural room) rings on past the hit, longer with AIR SIZE; a v95 AIR TAIL lock goes', () => {
    const hit = (extra: Record<string, number>) => {
      const d = new Drum(SR, PERC_PARAMS);
      for (const [id, v] of Object.entries({ ...presetSound('perc', 0), ...extra })) d.setParam(id, v);
      d.noteOn(45, 0.8, 45, false);
      const n = SR, l = new Float32Array(n), r = new Float32Array(n);
      for (let at = 0; at < n; at += 128) {
        const bl = l.subarray(at, at + 128), br = r.subarray(at, at + 128);
        d.render(bl, br, 0, 128);
        d.post(bl, br, 128);
      }
      return l;
    };
    const tail = (l: Float32Array) => stats(l.subarray(Math.round(SR * 0.2), Math.round(SR * 0.35))).peak; // within its 0.5 s envelope
    expect(tail(hit({ air: 1, t_decay: 0.1, c_len: 0.002 }))).toBeGreaterThan(tail(hit({ air: 0, t_decay: 0.1, c_len: 0.002 })) * 10 + 1e-6);
    const late = (l: Float32Array) => stats(l.subarray(Math.round(SR * 0.7), Math.round(SR * 0.9))).peak;
    expect(late(hit({ air: 1, hairsize: 1, t_decay: 0.1, c_len: 0.002 }))).toBeGreaterThan(late(hit({ air: 1, hairsize: 0.3, t_decay: 0.1, c_len: 0.002 })) * 10 + 1e-7);
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 95;
    stored.channels[3].patterns[0].steps = [{ i: 0, n: 45, l: { airsize: 0.8, air: 0.5 } }];
    expect(fromStored(stored)!.channels[3].patterns[0].steps[0].locks).toEqual({ air: 0.5 });
  });

  it('v95: the HAT\'s AIR SIZE reaches 3 s; a saved AIR SIZE keeps its time; a PERC on VOL / GRIT takes VOL / AIR LVL', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 94;
    stored.channels[2].sounds.hat.hairsize = 1;
    stored.channels[3].liveFunc = ['mix:volume', 'macro:grit'];
    const back = fromStored(stored)!;
    const rt = (x: number, max: number) => 0.03 * Math.pow(max / 0.03, x);
    expect(rt(back.channels[2].sounds.hat!.hairsize, 3)).toBeCloseTo(1.2, 6);
    expect(back.channels[3].liveFunc).toEqual(['mix:volume', 'air']);
  });

  it('v102: the KICK\'s AIR LVL reaches 12 dB higher; a saved KICK AIR (value, locks, SONG lane) is halved, so it plays as saved', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 101;
    stored.channels[0].sounds.kick.air = 0.6;
    stored.channels[0].patterns[0].steps = [{ i: 0, n: 33, l: { air: 0.8 } }];
    stored.song = { ...(stored.song ?? {}), a: { 's:0:air': [[0, 0.4]] } };
    const back = fromStored(stored)!;
    expect(back.channels[0].sounds.kick!.air).toBeCloseTo(0.3, 9);
    expect(back.channels[0].patterns[0].steps[0].locks).toEqual({ air: 0.4 });
    expect(back.song.auto?.['s:0:air']).toEqual([[0, 0.2]]);
    // AIR 1 = 4x the room AIR 0.5 gives (the old full level), which can now pass the hit.
    const full = hit('kick', { air: 1 }), old = hit('kick', { air: 0.5 });
    expect(stats(full.wet).peak / stats(old.wet).peak).toBeCloseTo(4, 1);
    expect(stats(full.wet).peak).toBeGreaterThan(stats(full.dry).peak * 0.6); // within ~4 dB of the hit
  });
});

describe('SNARE punch (v74): STICK, SHELL, wires as a band', () => {
  const hit = (values: Record<string, number>, seconds = 0.3) => {
    const d = new Drum(SR, SNARE_PARAMS);
    for (const [id, v] of Object.entries({ ...presetSound('snare', 2), ...values })) d.setParam(id, v);
    d.noteOn(33, 0.8, 33, false);
    const n = Math.floor(SR * seconds), l = new Float32Array(n), r = new Float32Array(n);
    for (let o = 0; o < n; o += BLOCK) d.render(l, r, o, Math.min(n, o + BLOCK));
    return l;
  };
  const rms = (x: Float32Array, a: number, b: number) => {
    let s = 0;
    for (let i = a; i < b; i++) s += x[i] * x[i];
    return Math.sqrt(s / (b - a));
  };
  const ms = (t: number) => Math.floor((SR * t) / 1000);

  it('every SNARE sound has a STICK and a SHELL, and the stick makes the first milliseconds', () => {
    for (let i = 0; i < 5; i++) {
      const s = presetSound('snare', i);
      expect(s.c_level, `${i}`).toBeGreaterThan(0.3);
      expect(s.t_shell, `${i}`).toBeGreaterThan(0.2);
    }
    // The attack's first millisecond, weighted to the highs (a first difference): the stick
    // doubles it (INDUSTRIAL's DRIVE / CRUSH squash it into the rest, by design).
    const top = (x: Float32Array) => { let s = 0; for (let i = 1; i < ms(1); i++) s += (x[i] - x[i - 1]) ** 2; return Math.sqrt(s); };
    for (let i = 0; i < 4; i++) {
      const own = (v: Record<string, number>) => hit({ ...presetSound('snare', i), ...v });
      expect(top(own({})), `${i}`).toBeGreaterThan(top(own({ c_level: 0 })) * 1.8);
    }
  });

  it('the wires swell in (MTL ATK) and stop short of the fizz (a low-pass above MTL TONE)', () => {
    const wires = (v: Record<string, number>) => hit({ t_level: 0, c_level: 0, ...v });
    const w = wires({});
    expect(rms(w, 0, ms(0.5))).toBeLessThan(rms(w, ms(3), ms(4)));
    // Noise wires through MTL TONE 3.5 kHz (high-pass) and the low-pass at 10.5 kHz: 15 kHz well
    // under 5 kHz (a high-pass alone leaves them level).
    const band = wires({ m_noise: 1 });
    const power = (f0: number, f1: number) => {
      let p = 0;
      for (let f = f0; f <= f1; f += 100) {
        let re = 0, im = 0;
        for (let i = 0; i < band.length; i++) { re += band[i] * Math.cos((2 * Math.PI * f * i) / SR); im += band[i] * Math.sin((2 * Math.PI * f * i) / SR); }
        p += re * re + im * im;
      }
      return p;
    };
    expect(power(14500, 15500)).toBeLessThan(power(4500, 5500) * 0.4);
  });

  it('a pre-v74 SNARE takes the new sound under its trims; a turned SWP TIME is kept', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 73;
    Object.assign(stored.channels[1].sounds.snare, { t_stime: 0.08 });
    delete stored.channels[1].sounds.snare.t_shell;
    delete stored.channels[1].sounds.snare.c_level;
    const s = fromStored(stored)!.channels[1].sounds.snare!;
    const hidden = macroSound('snare', s.timbre, s.intensity, SNARE_PARAMS);
    expect(s.c_level).toBeCloseTo(hidden.c_level, 9);
    expect(s.t_shell).toBeCloseTo(hidden.t_shell, 9);
    expect(s.t_stime).toBeCloseTo(0.08, 6);
  });
});

describe('HAT: the head and TONE follow MTL PITCH; FOCUS', () => {
  /** A HAT hit's zero crossings per second in a window (a pitch read-out for a plain square bank). */
  const hat = (values: Record<string, number>) => {
    const d = new Drum(SR, HAT_PARAMS);
    const plain = { m_level: 1, m_noise: 0, m_tone: 30, m_mode: 0, m_spread: 0, m_decay: 1, c_level: 0, drive: 1, m_bell: 0, h_rattle: 0 };
    for (const [id, v] of Object.entries({ ...plain, ...values })) d.setParam(id, v);
    d.noteOn(33, 1, 33, false);
    const n = Math.floor(SR * 0.2), l = new Float32Array(n), r = new Float32Array(n);
    for (let o = 0; o < n; o += BLOCK) d.render(l, r, o, Math.min(n, o + BLOCK));
    return l;
  };
  const rate = (x: Float32Array, a: number, b: number) => {
    let z = 0;
    for (let i = Math.floor(a * SR) + 1; i < Math.floor(b * SR); i++) if ((x[i - 1] < 0) !== (x[i] < 0)) z++;
    return z / 2 / (b - a);
  };

  it('MTL PITCH moved away from MTL REF takes the head with it: no glide from the old pitch', () => {
    // RIDE-like: head and tail designed at 1470 Hz (no glide); MTL PITCH turned to 800 Hz.
    const x = hat({ m_pref: 1470, m_pitch: 800, h_pitch: 1470, h_time: 0.05, h_tone: 30, h_noise: 0, h_mode: 0, h_spread: 0 });
    expect(rate(x, 0.002, 0.03)).toBeCloseTo(rate(x, 0.12, 0.18), -1); // same pitch early and late
    expect(rate(x, 0.12, 0.18)).toBeGreaterThan(700);
    expect(rate(x, 0.12, 0.18)).toBeLessThan(900);
  });

  it('only the HAT tracks (KICK / SNARE / PERC as before), and FOCUS is the HAT\'s FUNC knob', () => {
    expect(INSTRUMENTS.perc.params.some((p) => p.id === 'm_pref')).toBe(false);
    expect(macroSound('hat', 0, 0.5, HAT_PARAMS).h_focus).toBeCloseTo(0.3, 9); // RIDE starts a little focused
    expect(macroSound('hat', 0, 0.5, HAT_PARAMS).m_pref).toBe(macroSound('hat', 0, 0.5, HAT_PARAMS).m_pitch);
  });
});

describe('HAT BELL and RATTLE', () => {
  const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
  /** One hat hit: metal only (plain square bank at 600 Hz, no noise, head or click). */
  const hit = (values: Record<string, number>, seconds = 0.5) => {
    const d = new Drum(SR, HAT_PARAMS);
    const plain = { m_level: 1, m_pitch: 600, m_noise: 0, m_tone: 30, m_mode: 0, m_decay: 1, h_time: 0, c_level: 0, drive: 1 };
    for (const [id, v] of Object.entries({ ...plain, ...values })) d.setParam(id, v);
    d.noteOn(33, 1, 33, false);
    const n = Math.floor(SR * seconds), l = new Float32Array(n), r = new Float32Array(n);
    d.render(l, r, 0, n);
    return l;
  };
  const at = (x: Float32Array, hz: number) => {
    let re = 0, im = 0;
    for (let i = 0; i < SR / 10; i++) { re += x[i] * Math.cos((2 * Math.PI * hz * i) / SR); im += x[i] * Math.sin((2 * Math.PI * hz * i) / SR); }
    return Math.hypot(re, im);
  };

  it('BELL adds sine partials at the bell ratios over the metal (0 = none)', () => {
    const off = hit({ m_level: 0, m_bell: 0 }), bell = hit({ m_level: 0, m_bell: 1 });
    expect(stats(off).peak).toBe(0);
    for (const ratio of [1, 1.483, 1.932]) expect(at(bell, 600 * ratio), String(ratio)).toBeGreaterThan(at(bell, 600 * ratio * 1.25) * 5);
  });

  it('RATTLE breaks the start of a hit into quick re-hits (0 = one smooth hit)', () => {
    const peaks = (x: Float32Array) => {
      // Count the gate snapping open again: 1 ms windows rising by half after falling.
      const win = SR / 1000, e: number[] = [];
      for (let i = 0; i + win <= SR * 0.08; i += win) e.push(rms(x.subarray(i, i + win)));
      let n = 0;
      for (let i = 2; i < e.length; i++) if (e[i] > e[i - 1] * 1.5 && e[i - 1] < e[i - 2]) n++;
      return n;
    };
    expect(peaks(hit({ h_rattle: 0, m_noise: 1 }))).toBe(0);
    expect(peaks(hit({ h_rattle: 1, m_noise: 1 }))).toBeGreaterThanOrEqual(3);
  });
});

describe('v44: the HAT RIDE (BELL, RATTLE)', () => {
  const specs = INSTRUMENTS.hat.params;

  it('RIDE plays BELL and RATTLE; INT leaves its pitch; the other sounds have neither', () => {
    for (const x of [0, 0.5, 1]) {
      const ride = macroSound('hat', 0, x, specs);
      expect(ride.m_bell).toBeGreaterThan(0.2);
      expect(ride.h_rattle).toBeGreaterThan(0.2);
      expect(ride.m_pitch).toBeCloseTo(1470, 6);
    }
    for (let i = 1; i < 5; i++) {
      const s = macroSound('hat', anchorPosition('hat', i), 0.5, specs);
      expect([s.m_bell, s.h_rattle]).toEqual([0, 0]);
    }
  });

  it('v43 saves: a HAT is rebuilt from the new sounds under its stored trims', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 43;
    const hat = stored.channels[2];
    Object.assign(hat.sounds.hat, { timbre: 0, intensity: 0.5, m_pitch: 640, m_tone: 9000 });
    delete hat.sounds.hat.m_bell;
    delete hat.sounds.hat.h_rattle;
    hat.trims = { hat: { m_tone: 0.05 } };
    const back = fromStored(stored)!.channels[2];
    const sound = back.sounds.hat!;
    const hidden = macroSound('hat', 0, 0.5, specs);
    expect(sound.m_pitch).toBeCloseTo(1470, 6); // the new ride
    expect([sound.m_bell, sound.h_rattle]).toEqual([hidden.m_bell, hidden.h_rattle]);
    expect(back.trims.hat!.m_tone).toBe(0.05);
    expect(sound.m_tone).toBeCloseTo(applyTrim(paramSpec('hat', 'm_tone')!, hidden.m_tone, 0.05), 9);
  });
});

describe('whole-number tempo', () => {
  it('TEMPO shows and loads in whole BPM (a fractional save rounds)', () => {
    const spec = GLOBAL_PARAMS.find((p) => p.id === 'bpm')!;
    expect(formatValue(spec, 128)).toBe('128');
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.bpm = 132.5;
    expect(fromStored(stored)!.bpm).toBe(133);
  });
});

describe('v46: PERC TIMBALE and its order', () => {
  const specs = INSTRUMENTS.perc.params;
  const v45 = (sound: Record<string, number>, trims: Record<string, number>, extra: (c: Record<string, unknown>) => void = () => {}) => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 45;
    const perc = stored.channels[3];
    Object.assign(perc.sounds.perc, sound);
    perc.trims = { perc: trims };
    extra(perc);
    return fromStored(stored)!.channels[3];
  };

  it('LOW TOM, CONGA, COWBELL, TIMBALE, CLAVE: skins, metal, wood', () => {
    expect(MACROS.perc.anchors.map((a) => a.name)).toEqual(['LOW TOM', 'CONGA', 'COWBELL', 'TIMBALE', 'CLAVE']);
  });

  it('older saves keep their sound by name (TIMBRE, preset, locks) and are rebuilt under their stored trims', () => {
    // Before: TIMBALE (and SYN DRUM before v45) at 0.25, CONGA 0.5, COWBELL 0.75.
    const back = v45({ timbre: 0.25, intensity: 0.5, t_sweep: 24 }, { c_tone: 0.05 }, (c) => {
      c.presets = { perc: 1 };
      (c.patterns as { steps: unknown[] }[])[0].steps = [{ i: 0, n: 36, v: 0.8, l: { timbre: 0.5 } }];
    });
    expect(back.sounds.perc!.timbre).toBe(0.75); // TIMBALE's new place
    expect(back.presets.perc).toBe(3);
    expect(back.patterns[0].steps[0].locks).toEqual({ timbre: 0.25 }); // CONGA
    const hidden = macroSound('perc', 0.75, 0.5, specs);
    expect(back.sounds.perc!.t_sweep).toBeCloseTo(hidden.t_sweep, 9);
    expect(back.sounds.perc!.c_tone).toBeCloseTo(applyTrim(paramSpec('perc', 'c_tone')!, hidden.c_tone, 0.05), 9);
    // Between two sounds still neighbours (CONGA -> COWBELL) the position moves with them.
    expect(v45({ timbre: 0.625 }, {}).sounds.perc!.timbre).toBeCloseTo(0.375, 9);
  });
});

describe('v70: BASS = the wave (presets = knob settings); PAD FM LVL is INT\'s', () => {
  const specs = INSTRUMENTS.bass.params;
  const old = (version: number, edit: (stored: Record<string, any>) => void) => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = version;
    edit(stored);
    return fromStored(stored)!;
  };

  it('a v67 BASS keeps its sound: TIMBRE = the wave it played, FM RATIO = its old pair, its values as trims', () => {
    const back = old(67, (p) => {
      const b = p.channels[4];
      // Old SOLID (SHAPE 2.3) on the 3 : 2 ladder step, with edits.
      Object.assign(b.sounds.bass, { timbre: 0.75, intensity: 0.5, shape: 2.3, cratio: 3, fmratio: 2, cutoff: 333, reso: 0.6, fm: 0.4, ogain: 2.171 });
      b.trims = { bass: { cutoff: 0.05 } };
      b.presets = { bass: 2 }; // old ACID
      b.patterns[0].steps = [{ i: 0, n: 33, v: 0.8, l: { timbre: 0.5 } }]; // old ACID, SHAPE 3
      p.song.a = { 's:4:timbre': [[0, 0.75], [16, 0]] };
    });
    const b = back.channels[4];
    const s = b.sounds.bass!;
    expect(s.timbre).toBeCloseTo(2.3 / 4, 9);
    expect(s.fmpair).toBe(3); // 3:2
    expect([s.cutoff, s.reso, s.fm]).toEqual([333, 0.6, 0.4]);
    const hidden = macroSound('bass', s.timbre, s.intensity, specs);
    expect(s.ogain).toBeCloseTo(hidden.ogain, 9); // the new wave's level
    for (const id of ['cutoff', 'reso', 'fm']) expect(applyTrim(paramSpec('bass', id)!, hidden[id], b.trims.bass![id]), id).toBeCloseTo(s[id], 6);
    expect(b.presets.bass).toBe(5); // ACID (v68 order, then v72's TIMBRE order)
    expect(b.patterns[0].steps[0].locks!.timbre).toBeCloseTo(0.75, 9); // SQUARE
    expect(back.song.auto!['s:4:timbre'].map(([, v]) => v)).toEqual([2.3 / 4, 0]);
  });

  it('a v69 BASS (STICK on 1 : 3) becomes a TRIANGLE on FM RATIO 1:3', () => {
    const back = old(69, (p) => Object.assign(p.channels[4].sounds.bass, { timbre: 0.5, shape: 1, cratio: 1, fmratio: 3 }));
    expect(back.channels[4].sounds.bass!.timbre).toBe(0.25);
    expect(back.channels[4].sounds.bass!.fmpair).toBe(2);
  });

  it('a PAD loses its FM LVL / FM LVL2 / FEEDBACK edits, locks and lanes (INT sets FM LVL); DETUNE fits its range', () => {
    const back = old(69, (p) => {
      const pad = p.channels[5];
      pad.sounds.pad.detune = 3;
      pad.trims = { pad: { fm: 0.1, fm2: 0.1, feedback: 0.1, cutoff: 0.05 } };
      pad.patterns[0].steps = [{ i: 0, n: 45, v: 0.8, l: { fm: 0.5, cutoff: 1000 } }];
      p.song.a = { 's:5:fm': [[0, 0.2]], 's:5:cutoff': [[0, 900]] };
    });
    const pad = back.channels[5];
    expect(Object.keys(pad.trims.pad!)).toEqual(['cutoff']);
    const s = pad.sounds.pad!;
    expect(s.fm).toBeCloseTo(macroSound('pad', s.timbre, s.intensity, INSTRUMENTS.pad.params).fm, 9);
    expect(s.detune).toBe(2);
    expect(pad.patterns[0].steps[0].locks).toEqual({ cutoff: 1000 });
    expect(Object.keys(back.song.auto!)).toEqual(['s:5:cutoff']);
  });

  it('a BASS preset loads as knob settings (trims): moving TIMBRE keeps them', () => {
    const c = createDefaultProject().channels[4];
    const acid = INSTRUMENTS.bass.presets.findIndex((x) => x.name === 'ACID');
    applyPreset(c, 'bass', acid);
    expect(c.sounds.bass!.reso).toBeCloseTo(0.75, 9);
    expect(c.trims.bass!.reso).toBeGreaterThan(0);
    // On the SAW instead: the same filter.
    const saw = macroSound('bass', 0.5, 0.5, specs);
    expect(applyTrim(paramSpec('bass', 'reso')!, saw.reso, c.trims.bass!.reso)).toBeCloseTo(0.75, 9);
    expect(INSTRUMENTS.bass.presets.map((x) => x.name)).toEqual(['SUB', 'STICK', 'GROWL', 'REESE', 'SOLID', 'ACID']); // TIMBRE order
    for (const k of ['bass', 'lead'] as const) {
      const t = INSTRUMENTS[k].presets.map((x) => x.values.timbre);
      expect([...t].sort((a, b) => a - b), k).toEqual(t);
    }
  });
});

describe('v47: KICK VINTAGE, TECHNO, PSY DOOF redone', () => {
  it('a saved KICK plays as it was saved, its trims taken again over the new sounds', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 46;
    const kick = stored.channels[0];
    // Project 1's kick: VINTAGE at INT 88 with a long noisy click (old VINTAGE + trims).
    const sound = { timbre: 0.25, intensity: 0.88, c_len: 0.146, c_noise: 0.72, t_sweep: 41, t_stime: 0.039, drive: 2.4 };
    Object.assign(kick.sounds.kick, sound);
    kick.trims = { kick: { c_len: 0.408, c_noise: 0.417, t_sweep: 0.136, t_stime: -0.061 } };
    const back = fromStored(stored)!.channels[0];
    for (const [id, v] of Object.entries(sound)) expect(back.sounds.kick![id]).toBeCloseTo(v, 6);
    // The new VINTAGE is that kick, so its click trims all but vanish.
    expect(Math.abs(back.trims.kick!.c_len ?? 0)).toBeLessThan(0.01);
    expect(Math.abs(back.trims.kick!.c_noise ?? 0)).toBeLessThan(0.01);
  });
});

describe('v94: CRUSH = BITS + SAMPLES', () => {
  it('a save\'s BITS takes its CRUSH (values, trims, locks, SONG lanes): it plays as saved', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 93;
    stored.channels[4].sounds.bass.crush = 0.6;
    delete stored.channels[4].sounds.bass.bits; // a v93 save has no BITS
    stored.channels[4].trims = { bass: { crush: 0.6 } };
    stored.channels[4].patterns[0].steps = [{ i: 0, n: 45, l: { crush: 0.3 } }];
    stored.song = { rows: [{ b: 4, p: [0, 0, 0, 0, 0, 0, 0, 0] }], a: { 's:4:crush': [[0, 0.2], [16, 0.8]] } };
    const back = fromStored(stored)!;
    expect([back.channels[4].sounds.bass!.crush, back.channels[4].sounds.bass!.bits]).toEqual([0.6, 0.6]);
    expect(back.channels[4].patterns[0].steps[0].locks).toEqual({ crush: 0.3, bits: 0.3 });
    expect(back.song.auto!['s:4:bits']).toEqual([[0, 0.2], [16, 0.8]]);
    expect(paramSpec('bass', 'crush')!.name).toBe('SAMPLES');
    expect(paramSpec('kick', 'bits')!.name).toBe('BITS');
  });
  it('BITS alone quantises without holding, SAMPLES alone holds at full depth, both = the old CRUSH', () => {
    const hit = (values: Record<string, number>) => {
      const d = new Drum(SR, KICK_PARAMS);
      const sound: Record<string, number> = { ...presetSound('kick', 0), ...values };
      for (const id in sound) d.setParam(id, sound[id]);
      d.noteOn(36, 1);
      const l = new Float32Array(SR / 4);
      d.render(l, new Float32Array(SR / 4), 0, l.length);
      return l;
    };
    const dry = hit({ crush: 0, bits: 0 });
    const bits = hit({ crush: 0, bits: 1 });
    const samples = hit({ crush: 1, bits: 0 });
    // BITS: every sample on a 4-bit grid; SAMPLES: steps of 25 samples, near the dry level.
    expect(new Set(Array.from(bits.subarray(100, 2000)).map((v) => Math.round(v * 16 * 64))).size).toBeLessThan(40);
    let runs = 0; for (let i = 101; i < 2000; i++) if (samples[i] !== samples[i - 1]) runs++;
    expect(runs).toBeLessThan(100);
    expect(bits).not.toEqual(dry);
  });
});

describe('v93: the PLUCK\'s onboard delay went', () => {
  const v92 = (pluck: Record<string, number>) => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 92;
    Object.assign(stored.channels[7].sounds.pluck, pluck);
    stored.channels[7].patterns[0].steps = [{ i: 0, n: 60, l: { dmix: 0.5, dtime: 3, cutoff: 900 } }];
    stored.song = { rows: [{ b: 4, p: [0, 0, 0, 0, 0, 0, 0, 0] }], a: { 's:7:dmix': [[0, 1]], 's:7:cutoff': [[0, 800]] } };
    return fromStored(stored)!;
  };
  it('its values, locks and lanes go; a PLUCK whose delay was up gets an FX 2 delay at its time', () => {
    const back = v92({ dmix: 0.4, dtime: 3, dfdbk: 0.5 }); // 1/4
    expect(back.channels[7].sounds.pluck!.dmix).toBeUndefined();
    expect(back.channels[7].patterns[0].steps[0].locks).toEqual({ cutoff: 900 });
    expect(Object.keys(back.song.auto ?? {})).toEqual(['s:7:cutoff']);
    // FX 2: TUBE, PING-PONG (1/8T... its own rate), PLATE, CHORUS; the LEAD sends into 1-3, so
    // slot 4 (nobody sends there) becomes a TAPE delay at 1/4, turned up to the DLY MIX.
    const bus = back.buses[1];
    expect(bus.s4_type).toBe(fxType('TAPE'));
    expect(Math.round(toValue(FX_FAMILIES[2].a, bus.s4_a))).toBe(FX_DELAY_TIMES.findIndex((t) => t.name === '1/4'));
    expect([bus.s4_vol, back.channels[7].lvl4]).toEqual([0.4, 1]);
    // DLY MIX at 0: nothing changes (the save is made from today's bank: compare by what the slots hold).
    const none = v92({ dmix: 0 }), def = createDefaultProject();
    expect([1, 2, 3, 4].map((k) => none.buses[1][`s${k}_vol`])).toEqual([1, 2, 3, 4].map((k) => def.buses[1][`s${k}_vol`]));
    expect([1, 2, 3, 4].map((k) => none.channels[7][`lvl${k}` as 'lvl1'])).toEqual([0, 0, 0, 0]);
  });
  it('a delay already at its time is shared', () => {
    const def = createDefaultProject().buses[1];
    const rate = FX_DELAY_TIMES[Math.round(toValue(FX_FAMILIES[2].a, def.s2_a))].name;
    const back = v92({ dmix: 0.2, dtime: ['1/16', '1/8', '3/16', '1/4', '3/8', '1/2', '3/4', '1 BAR'].indexOf(rate) });
    expect(back.buses[1].s2_vol).toBe(def.s2_vol);
    expect(back.channels[7].lvl2).toBeCloseTo(0.2 / def.s2_vol, 9);
  });
});

describe('v91: the PAD / PLUCK onboard VERB went', () => {
  it('drops VERB values, trims, step locks and SONG lanes; a PLUCK live knob on SPACE goes back to the defaults (its delay went in v93)', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 90;
    const pad = stored.channels[5];
    const pluck = stored.channels[7];
    pad.sounds.pad.verb = 0.6;
    pluck.sounds.pluck.verb = 0.4;
    pluck.liveFunc = ['mix:volume', 'macro:space'];
    pluck.liveOffset = { 'macro:space': 0.3 };
    pluck.patterns[0].steps = [{ i: 0, n: 60, l: { verb: 0.5, 'o:macro:space': 0.2, cutoff: 900 } }];
    stored.song = { ...(stored.song ?? {}), a: { 's:5:verb': [[0, 0.5]], 'o:7:macro:space': [[0, 0.1]], 's:7:cutoff': [[0, 800]] } };
    const back = fromStored(stored)!;
    expect(back.channels[5].sounds.pad!.verb).toBeUndefined();
    expect(back.channels[7].sounds.pluck!.verb).toBeUndefined();
    expect(back.channels[7].liveFunc).toEqual(INSTRUMENTS.pluck.liveFunc);
    expect(back.channels[7].liveOffset['macro:space']).toBeUndefined();
    expect(back.channels[7].patterns[0].steps[0].locks).toEqual({ cutoff: 900 });
    expect(Object.keys(back.song.auto ?? {})).toEqual(['s:7:cutoff']);
  });
});

describe('v51: live knobs back to the type defaults', () => {
  it('a save before v51 loads every track with its type\'s live knobs as they are now; a v51 save keeps its own', () => {
    const p = createDefaultProject();
    p.channels[7].live = ['cutoff', 'track:notes'];
    p.channels[7].liveFunc = ['macro:sustain', 'macro:space'];
    p.channels[7].liveOffset = { cutoff: 0.4 };
    p.channels[0].live = ['mix:pan', 'mix:volume'];
    const stored = toStored(p);
    const old = fromStored({ ...stored, version: 50 })!;
    expect(old.channels[7].live).toEqual(INSTRUMENTS.pluck.live);
    expect(old.channels[7].liveFunc).toEqual(INSTRUMENTS.pluck.liveFunc);
    expect(old.channels[7].liveOffset).toEqual({});
    expect(old.channels[0].live).toEqual(INSTRUMENTS.kick.live);
    expect(fromStored(stored)!.channels[0].live).toEqual(['mix:pan', 'mix:volume']);
  });
});

describe('v49: track type gains from the gated loudness measure', () => {
  const old = { kick: 0.565, snare: 0.797, hat: 4.359, perc: 0.778, bass: 0.383, pad: 0.273, lead: 0.633, pluck: 1.366 } as const;
  const load = (volumes: number[], master = 0.8) => {
    const start = createDefaultProject();
    for (const c of start.channels) c.patterns[0].steps[0].active = true; // every track heard
    const stored = JSON.parse(JSON.stringify(toStored(start)));
    stored.version = 48;
    stored.master = master;
    stored.channels.forEach((c: { volume: number }, i: number) => { c.volume = volumes[i]; });
    return fromStored(stored)!;
  };
  const kinds = createDefaultProject().channels.map((c) => c.instrument as SoundKind);

  it('a saved mix plays as it was: each VOLUME x old / new type gain', () => {
    const vols = [0.8, 0.5, 0.079, 0.5, 0.8, 0.8, 0.5, 0.5];
    const p = load(vols);
    p.channels.forEach((c, i) => expect(c.volume).toBeCloseTo((vols[i] * old[kinds[i]]) / INSTRUMENTS[kinds[i]].gain!, 4));
    expect(p.master).toBe(0.8);
  });

  it('a VOLUME that would pass 1 brings every track down and MASTER up: the balance stays', () => {
    const vols = [0.8, 0.843, 0.079, 0.811, 0.811, 0.803, 0.795, 0.78]; // MTHED
    const p = load(vols);
    const heard = (v: number, i: number, m: number) => v * INSTRUMENTS[kinds[i]].gain! * m;
    const ratio = heard(p.channels[0].volume, 0, 1) / (vols[0] * old.kick);
    p.channels.forEach((c, i) => {
      expect(c.volume).toBeLessThanOrEqual(1);
      expect(heard(c.volume, i, 1) / (vols[i] * old[kinds[i]])).toBeCloseTo(ratio, 4); // same balance
    });
    expect(p.master).toBe(1);
    // The whole mix within 1.5 dB of before.
    expect(20 * Math.log10(ratio * p.master / 0.8)).toBeGreaterThan(-1.5);
  });

  it('a track without notes is only capped, the rest keep their level', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 48;
    stored.channels.forEach((c: { volume: number }, i: number) => { c.volume = i === 2 ? 0.8 : 0.5; }); // a silent HAT at 0.8
    const p = fromStored(stored)!;
    expect(p.channels[2].volume).toBeCloseTo(1.783 / INSTRUMENTS.hat.gain!, 6); // capped at 1, then v103's HAT gain
    expect(p.channels[0].volume).toBeCloseTo((0.5 * old.kick) / INSTRUMENTS.kick.gain!, 4);
    expect(p.master).toBe(0.8);
  });
});

describe('BASS / LEAD INT = the wave (v76, CZ)', () => {
  const play = (kind: 'bass' | 'lead', t: number, x: number, cz = true) => {
    const e = INSTRUMENTS[kind];
    const inst = create(e);
    if (!cz) inst.setParam('cz', 0);
    const s: Record<string, number> = { ...defaultSound(kind), ...macroSound(kind, t, x, e.params), timbre: t, intensity: x, cutoff: 20000, fenv: 0, reso: 0 };
    for (const id in s) inst.setParam(id, s[id]);
    inst.noteOn(45, 0.8, 45, false);
    const l = new Float32Array(SR / 2);
    inst.render(l, new Float32Array(l.length), 0, l.length);
    return l;
  };
  /** Harmonic k against the fundamental (dB), over the last 0.25 s (A2 = 110 Hz, the LEAD an octave up). */
  const harmonic = (l: Float32Array, f: number, k: number) => {
    const amp = (h: number) => {
      let re = 0, im = 0;
      for (let i = l.length / 2; i < l.length; i++) { const a = (2 * Math.PI * f * h * i) / SR; re += l[i] * Math.cos(a); im += l[i] * Math.sin(a); }
      return Math.hypot(re, im);
    };
    return 20 * Math.log10(amp(k) / amp(1));
  };

  it('INT moves only the wave: no filter, FLT ENV, RESO, DRIVE or CRUSH (only the level evens it)', () => {
    for (const kind of ['bass', 'lead'] as const) {
      const specs = INSTRUMENTS[kind].params;
      for (const t of [0, 0.5, 1]) {
        const mid = macroSound(kind, t, 0.5, specs);
        for (const x of [0, 1]) {
          const s = macroSound(kind, t, x, specs);
          for (const id of Object.keys(mid)) if (id !== 'ogain') expect(s[id], `${kind} ${id} INT ${x}`).toBe(mid[id]);
        }
      }
      expect(MACROS[kind].excite).toEqual([]);
    }
  });

  it('INT 100 is the plain wave exactly; INT 0 rounds a SAW / SQUARE / PULSE towards a sine', () => {
    for (const kind of ['bass', 'lead'] as const) {
      const f = 110 * (kind === 'lead' ? 2 : 1);
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const a = play(kind, t, 1), b = play(kind, t, 1, false);
        expect(a.every((v, i) => v === b[i]), `${kind} TIMBRE ${t}`).toBe(true);
      }
      for (const t of [0.5, 0.75, 1]) {
        const plain = play(kind, t, 1), round = play(kind, t, 0), half = play(kind, t, 0.5);
        const k = t === 0.5 ? 2 : 3; // the saw's 2nd, the square's / pulse's 3rd
        const [p, r, h] = [plain, round, half].map((l) => harmonic(l, f, k) + harmonic(l, f, 5));
        expect(r, `${kind} TIMBRE ${t} INT 0`).toBeLessThan(p - 15);
        expect(h, `${kind} TIMBRE ${t} INT 50`).toBeGreaterThan(r);
        expect(h, `${kind} TIMBRE ${t} INT 50`).toBeLessThan(p + 1);
      }
    }
  });

  it('v76: a saved BASS / LEAD moves to INT 100 with its values kept as trims; its INT locks and SONG lanes go', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 75;
    Object.assign(stored.channels[4].sounds.bass, { intensity: 0.2, cutoff: 300, drive: 1.2, reso: 0.12 });
    stored.channels[4].patterns[0].steps = [{ i: 0, n: 33, v: 0.8, l: { intensity: 0.9, cutoff: 500 } }];
    stored.song.a = { 's:4:intensity': [[0, 0.3]], 's:4:cutoff': [[0, 400]] };
    const p = fromStored(stored)!;
    const c = p.channels[4];
    expect(c.sounds.bass).toMatchObject({ intensity: 1, cutoff: 300, drive: 1.2, reso: 0.12 });
    const specs = INSTRUMENTS.bass.params;
    const hidden = macroSound('bass', c.sounds.bass!.timbre, 1, specs);
    expect(applyTrim(specs.find((q) => q.id === 'cutoff')!, hidden.cutoff, c.trims.bass!.cutoff)).toBeCloseTo(300, 6);
    expect(c.patterns[0].steps[0].locks).toEqual({ cutoff: 500 });
    expect(Object.keys(p.song.auto!)).toEqual(['s:4:cutoff']);
    // A v76 save keeps its INT.
    const now = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    now.channels[4].sounds.bass.intensity = 0.2;
    expect(fromStored(now)!.channels[4].sounds.bass!.intensity).toBe(0.2);
  });

  it('BASS / LEAD presets play their plain waves (INT 100), as designed', () => {
    for (const kind of ['bass', 'lead'] as const) for (const p of INSTRUMENTS[kind].presets) expect(p.values.intensity, `${kind} ${p.name}`).toBe(1);
  });
});

describe('FM phase (v77)', () => {
  it('v77: a saved BASS / LEAD FM COMP is taken again from its TIMBRE; a v77 save keeps its own', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 76;
    Object.assign(stored.channels[4].sounds.bass, { timbre: 0, fmcomp: 0.75 });
    const p = fromStored(stored)!;
    expect(p.channels[4].sounds.bass!.fmcomp).toBeCloseTo(macroSound('bass', 0, p.channels[4].sounds.bass!.intensity, INSTRUMENTS.bass.params).fmcomp, 9);
    const now = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    now.channels[4].sounds.bass.fmcomp = 3;
    expect(fromStored(now)!.channels[4].sounds.bass!.fmcomp).toBe(3);
  });
});

describe('PAD / PLUCK carriers (v78)', () => {
  it('v78: a saved PAD keeps its INT, a PLUCK moves to INT 50; their values stay (as trims); PLUCK INT locks / lanes go', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 77;
    Object.assign(stored.channels[5].sounds.pad, { intensity: 0.3, fm: 0.1, cutoff: 700, drive: 1.3 });
    Object.assign(stored.channels[7].sounds.pluck, { intensity: 0.2, fm: 0.03, cutoff: 900, unison: 0.1 });
    stored.channels[7].patterns[0].steps = [{ i: 0, n: 57, v: 0.8, l: { intensity: 0.9, cutoff: 500 } }];
    stored.song.a = { 's:7:intensity': [[0, 0.3]], 's:5:intensity': [[0, 0.6]] };
    const p = fromStored(stored)!;
    // (v79 then moves the PAD's FM LVL onto its new curve, the same index.)
    expect(p.channels[5].sounds.pad).toMatchObject({ intensity: 0.3, fm: Math.pow(2, ((0.1 - 1) * 99) / 16), cutoff: 700, drive: 1.3 });
    expect(p.channels[7].sounds.pluck).toMatchObject({ intensity: 0.5, fm: 0.03, cutoff: 900, unison: 0.1, cfeedback: 0 });
    for (const [ch, kind, id, v] of [[5, 'pad', 'fm', Math.pow(2, ((0.1 - 1) * 99) / 16)], [7, 'pluck', 'cutoff', 900]] as const) {
      const c = p.channels[ch], specs = INSTRUMENTS[kind].params;
      const hidden = macroSound(kind, c.sounds[kind]!.timbre, c.sounds[kind]!.intensity, specs);
      expect(applyTrim(specs.find((q) => q.id === id)!, hidden[id], c.trims[kind]![id]), `${kind} ${id}`).toBeCloseTo(v, 6);
    }
    expect(p.channels[7].patterns[0].steps[0].locks).toEqual({ cutoff: 500 });
    expect(Object.keys(p.song.auto!)).toEqual(['s:5:intensity']);
  });
});

describe('PAD FM LVL curve (v79)', () => {
  it('v79: a saved PAD FM LVL / FM LVL2 (values, locks, SONG lanes) moves onto the new curve with the same index', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 78;
    Object.assign(stored.channels[5].sounds.pad, { fm: 0.5, fm2: 0.5 });
    stored.channels[5].patterns[0].steps = [{ i: 0, n: 57, v: 0.8, l: { fm: 0.8 } }];
    stored.song.a = { 's:5:fm': [[0, 0.9]] };
    const p = fromStored(stored)!;
    const dx7 = (v: number) => 13 * Math.pow(2, ((v - 1) * 99) / 8);
    expect(stackIndex(p.channels[5].sounds.pad!.fm)).toBeCloseTo(dx7(0.5), 9);
    expect(stackIndex(p.channels[5].sounds.pad!.fm2)).toBeCloseTo(dx7(0.5), 9);
    expect(stackIndex(p.channels[5].patterns[0].steps[0].locks!.fm)).toBeCloseTo(dx7(0.8), 9);
    expect(stackIndex(p.song.auto!['s:5:fm'][0][1])).toBeCloseTo(dx7(0.9), 9);
    // A v79 save keeps its own.
    const now = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    now.channels[5].sounds.pad.fm = 0.5;
    expect(fromStored(now)!.channels[5].sounds.pad!.fm).toBe(0.5);
  });
});

describe('RING on synths', () => {
  it('a RING note\'s amp, FM and filter decays run twice as long (a pluck rings on)', () => {
    const play = (ring: boolean) => {
      const s = new Synth(SR, INSTRUMENTS.pluck.params, PLUCK_FIXED);
      const sound: Record<string, number> = { ...presetSound('pluck', 2), dmix: 0, sustain: 0 };
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(57, 0.8, 57, ring);
      const l = new Float32Array(SR);
      s.render(l, new Float32Array(l.length), 0, l.length);
      return l;
    };
    const rms = (l: Float32Array, a: number, b: number) => Math.sqrt(l.subarray(a, b).reduce((d, v) => d + v * v, 0) / (b - a));
    const plain = play(false), ring = play(true);
    // The strike is the same; later the ringing note is clearly louder.
    expect(Math.abs(20 * Math.log10(rms(ring, 0, 480) / rms(plain, 0, 480)))).toBeLessThan(0.5);
    expect(rms(ring, SR * 0.4, SR * 0.5)).toBeGreaterThan(rms(plain, SR * 0.4, SR * 0.5) * 3);
  });
});

describe('FM pair phase on a sine', () => {
  it('a sine needs no shift: aligning the pair changes nothing, even on a fractional FM ratio', () => {
    const play = (align: number) => {
      const s = new Synth(SR, INSTRUMENTS.pluck.params, { ...PLUCK_FIXED, align });
      const sound: Record<string, number> = { ...presetSound('pluck', 0), dmix: 0, fmratio: 2.5, fm: 0.7 };
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(57, 0.8, 57, false);
      const l = new Float32Array(SR / 4);
      s.render(l, new Float32Array(l.length), 0, l.length);
      return l;
    };
    const a = play(0), b = play(1);
    expect(a.every((v, i) => v === b[i])).toBe(true);
  });
});

describe('v81: PAD effects, HAT AIR, one send', () => {
  /** A PAD chord through its own effects (post in the engine's 64-sample chunks). */
  const padOut = (fx: Record<string, number>, seconds = 1.5) => {
    const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
    const sound = { ...presetSound('pad', 0), ...fx };
    for (const id in sound) s.setParam(id, sound[id]);
    s.noteOn(45, 1, 45);
    const n = Math.round(SR * seconds);
    const l = new Float32Array(n), r = new Float32Array(n);
    for (let at = 0; at < n; at += 64) {
      const bl = l.subarray(at, at + 64), br = r.subarray(at, at + 64);
      s.render(bl, br, 0, bl.length);
      s.post(bl, br, bl.length);
      if (at === SR / 2) s.noteOff(45);
    }
    return l;
  };
  const energy = (l: Float32Array, a: number, b: number) => l.subarray(a, b).reduce((e, v) => e + v * v, 0);

  it('the PAD\'s LOW CUT / MOD start off: its sound is untouched', () => {
    const off = padOut({});
    const sound = presetSound('pad', 0);
    expect([sound.lowcut, sound.modmix, sound.verb]).toEqual([20, undefined, undefined]);
    const plain = (() => {
      const s = new Synth(SR, PAD_PARAMS, PAD_FIXED);
      for (const id in sound) s.setParam(id, sound[id]);
      s.noteOn(45, 1, 45);
      const n = off.length, l = new Float32Array(n), r = new Float32Array(n);
      for (let at = 0; at < n; at += 64) {
        s.render(l.subarray(at, at + 64), r.subarray(at, at + 64), 0, Math.min(64, n - at));
        if (at === SR / 2) s.noteOff(45);
      }
      return l;
    })();
    expect(off).toEqual(plain);
  });

  it('LOW CUT takes the lows; VERB / MOD (gone in v91 / v92) do nothing', () => {
    const dry = padOut({});
    expect(padOut({ verb: 0.8, modmix: 1, modtype: 2 })).toEqual(dry);
    const lows = (l: Float32Array) => { let y = 0, e = 0; for (let i = 0; i < SR / 2; i++) { y += (l[i] - y) * 0.01; e += y * y; } return e; };
    expect(lows(padOut({ lowcut: 800 }))).toBeLessThan(lows(dry) * 0.3);
  });

  it('HAT AIR: the natural room rings on past the hit, longer with AIR SIZE', () => {
    const hit = (extra: Record<string, number>) => {
      const d = new Drum(SR, HAT_PARAMS);
      const sound: Record<string, number> = { ...presetSound('hat', 1), ...extra };
      for (const id in sound) d.setParam(id, sound[id]);
      d.noteOn(33, 1, 33);
      const n = SR, l = new Float32Array(n), r = new Float32Array(n);
      for (let at = 0; at < n; at += 128) {
        const bl = l.subarray(at, at + 128), br = r.subarray(at, at + 128);
        d.render(bl, br, 0, 128);
        d.post(bl, br, 128);
      }
      return l;
    };
    const late = (l: Float32Array, a: number) => energy(l, Math.round(SR * a), Math.round(SR * (a + 0.1)));
    const dry = hit({});
    expect(late(hit({ air: 1 }), 0.1)).toBeGreaterThan(late(dry, 0.1) * 10 + 1e-12); // the default SIZE (0.48, ~0.27 s)
    expect(late(hit({ air: 1, hairsize: 1 }), 0.3)).toBeGreaterThan(late(hit({ air: 1 }), 0.3) * 10 + 1e-12);
  });

  it('a v80 save: FX 3 is FX 2 (routing, settings, locks, SONG lanes, live knobs); a PAD on the old FX 2 keeps its MOD (its VERB went in v91)', () => {
    const p = createDefaultProject();
    const stored = JSON.parse(JSON.stringify(toStored(p)));
    stored.version = 80;
    stored.channels[5].fxSend = 2; // PAD on the old FX 2
    stored.channels[5].sendLevel = 0.5;
    stored.channels[6].fxSend = 3; // LEAD on FX 3
    stored.channels[6].liveFunc = ['fx3:dly_vol', 'fx2:vrb_vol'];
    stored.buses = [stored.buses[0], { mod_vol: 0.4, mod_type: 2, vrb_vol: 0.6 }, { ...stored.buses[1], dly_vol: 0.77 }];
    stored.channels[6].patterns[0].steps = [{ i: 0, n: 57, v: 0.8, l: { 'b:2:dly_vol': 0.3, 'b:1:vrb_vol': 0.2 } }];
    stored.song = { rows: [{ b: 4, p: [0, 0, 0, 0, 0, 0, 0, 0] }], a: { 'b:2:vrb_size': [[0, 0.2]], 'b:1:mod_vol': [[0, 0.5]] } };
    const back = fromStored(stored)!;
    expect(back.channels.map((c) => c.lvl2)).toEqual([0, 0, 0, 0, 0, 0, 0.5, 0]);
    expect(back.buses.length).toBe(2);
    expect(back.buses[1].s2_vol).toBe(0.77);
    const pad = back.channels[5].sounds.pad!;
    expect([pad.verb, pad.modmix, pad.modtype]).toEqual([undefined, undefined, undefined]);
    expect(back.channels[6].liveFunc).toEqual(INSTRUMENTS.lead.liveFunc); // an old FX 2 knob: the defaults
    expect(back.channels[6].patterns[0].steps[0].locks).toEqual({ 'b:1:s2_vol': 0.3 });
    expect(back.song.auto).toEqual({ 'b:1:s3_a': [[0, 0.2]] });
  });
});

describe('v92: the PAD\'s MOD went', () => {
  it('drops MOD / MOD TYPE values, step locks and SONG lanes; a v91 PAD keeps its LOW CUT', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 91;
    Object.assign(stored.channels[5].sounds.pad, { modmix: 0.4, modtype: 2, lowcut: 300 });
    stored.channels[5].patterns[0].steps = [{ i: 0, n: 57, v: 0.8, l: { modmix: 0.5, modtype: 1, cutoff: 900 } }];
    stored.song = { rows: [{ b: 4, p: [0, 0, 0, 0, 0, 0, 0, 0] }], a: { 's:5:modtype': [[0, 1]], 's:5:modmix': [[0, 1]], 's:5:lowcut': [[0, 100]] } };
    const back = fromStored(stored)!;
    const pad = back.channels[5].sounds.pad!;
    expect([pad.modmix, pad.modtype, pad.lowcut]).toEqual([undefined, undefined, 300]);
    expect(back.channels[5].patterns[0].steps[0].locks).toEqual({ cutoff: 900 });
    expect(Object.keys(back.song.auto ?? {})).toEqual(['s:5:lowcut']);
  });
  it('a PAD whose MOD was up keeps a chorus through FX 2\'s MOD slot (a v80 PAD on the old FX 2 too)', () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 91;
    stored.channels[5].sounds.pad.modmix = 0.2;
    const back = fromStored(stored)!;
    // FX 2's slot 4 is the CHORUS, at VOLUME 0 to start: turned up to the MOD, the PAD in at full.
    expect([back.buses[1].s4_vol, back.channels[5].lvl4]).toEqual([0.2, 1]);
    const v80 = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    v80.version = 80;
    Object.assign(v80.channels[5], { fxSend: 2, sendLevel: 0.5 });
    const old = fromStored(v80)!;
    expect(old.channels[5].bus).toBe(1);
    expect(old.buses[1].s4_vol).toBeCloseTo(0.15, 9);
    expect(old.channels[5].lvl4).toBe(1);
    expect(fromStored({ ...stored, channels: stored.channels.map((c: object, i: number) => (i === 5 ? { ...c, sounds: { pad: { ...stored.channels[5].sounds.pad, modmix: 0 } } } : c)) })!.channels[5].lvl4).toBe(0);
  });
});

describe('VOLUME: an audio taper (2026-12)', () => {
  it('gain = 2 x knob^3: -12 dB half way, 0 dB at 79 %, +6 dB at full, shown in dB; stored as the gain', () => {
    const vol = MIX_PARAMS.find((p) => p.id === 'volume')!;
    expect(toValue(vol, 0.5)).toBeCloseTo(0.25, 9);
    expect(toValue(vol, 1)).toBe(2);
    expect(toValue(vol, 0)).toBe(0);
    expect(toNorm(vol, 1)).toBeCloseTo(Math.cbrt(0.5), 9);
    expect(formatValue(vol, 1)).toBe('0.0 dB');
    expect(formatValue(vol, 0.5)).toBe('-6.0 dB');
    expect(formatValue(vol, 0)).toBe('OFF');
    // Older saves keep their gain (as stored), and a gain above 1 loads.
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.channels[0].volume = 0.37;
    stored.channels[1].volume = 1.6;
    const back = fromStored(stored)!;
    expect(back.channels[0].volume).toBe(0.37);
    expect(back.channels[1].volume).toBe(1.6);
  });
});

describe('v103: the HAT 5 dB down', () => {
  it("a saved HAT's VOLUME (track, step locks, SONG lanes) is raised by as much, so it plays as saved; other tracks keep theirs", () => {
    const stored = JSON.parse(JSON.stringify(toStored(createDefaultProject())));
    stored.version = 102;
    stored.channels[2].volume = 0.6;
    stored.channels[0].volume = 0.6;
    stored.channels[0].patterns[0].steps = [{ i: 0, n: 33, l: { 'm:2:volume': 0.5, 'm:0:volume': 0.5 } }];
    stored.song = { ...(stored.song ?? {}), a: { 'm:2:volume': [[0, 0.4]], 'm:0:volume': [[0, 0.4]] } };
    const p = fromStored(stored)!;
    const k = 1.783 / INSTRUMENTS.hat.gain!;
    expect(INSTRUMENTS.hat.gain).toBe(1);
    expect(p.channels[2].volume).toBeCloseTo(0.6 * k, 9);
    expect(p.channels[0].volume).toBe(0.6);
    expect(p.channels[0].patterns[0].steps[0].locks!['m:2:volume']).toBeCloseTo(0.5 * k, 9);
    expect(p.channels[0].patterns[0].steps[0].locks!['m:0:volume']).toBe(0.5);
    expect(p.song.auto!['m:2:volume'][0][1]).toBeCloseTo(0.4 * k, 9);
    expect(p.song.auto!['m:0:volume'][0][1]).toBe(0.4);
  });
});
