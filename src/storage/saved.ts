/**
 * USER patches saved by older versions (localStorage), still offered by PRESET. Nothing
 * writes new ones (patches now live in each pattern).
 */
import type { SoundKind } from '../engine/project';
import { INSTRUMENTS, pageParams } from '../instruments/registry';
import { deriveTrims, hiddenSound, pruneTrims } from '../instruments/trims';
import { bassV70, bitsV94, carrierV78, crushTrimV85, crushV85, czV76, padFmV79, drumsV43, fmCompV77, hatV44, kickV47, leadOldV71, padV70, percV46, rollRateV57, snareV74, sweepTrimV99 } from '../engine/projectFile';

const PATCHES_KEY = 'groovebox.patches';

interface UserPatch {
  name: string;
  values: Record<string, number>;
  live: [string, string];
  /** LIVE 3 / 4 (FUNC); absent in patches saved before FUNC. */
  liveFunc?: [string, string];
  /** SOUND page trims on top of TIMBRE / INTENSITY (absent before v17: derived on load). */
  trims?: Record<string, number>;
  /** Format version (40 = upgraded in October 2026: values and trims as they load). */
  v?: number;
}

type PatchStore = Partial<Record<SoundKind, UserPatch[]>>;

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}


export function userPatches(kind: SoundKind): UserPatch[] {
  return read<PatchStore>(PATCHES_KEY)?.[kind] ?? [];
}

/** Saves a patch as the next USER n for its track type; returns its name, or null on failure. */

/** A USER patch as it loads: the full sound, its trims and live knobs. */
interface LoadedPatch {
  sound: Record<string, number>;
  trims: Record<string, number>;
  live: [string, string];
  liveFunc?: [string, string];
}

/**
 * A patch as it loads: its values over the defaults, its trims (derived when it has none),
 * pruned to the page. Patches from before v40 that never went through the upgrade load
 * their values as stored.
 */
export function readUserPatch(kind: SoundKind, patch: UserPatch): LoadedPatch {
  const params = INSTRUMENTS[kind].params;
  const sound: Record<string, number> = {};
  for (const p of params) sound[p.id] = p.defaultValue;
  for (const p of params) if (typeof patch.values[p.id] === 'number') sound[p.id] = patch.values[p.id];
  rollRateV57(sound); // USER patches all predate v57
  if (sound.crush > 0) sound.crush = crushV85(sound.crush); // and v85's CRUSH taper
  bitsV94(sound); // and v94's BITS (CRUSH's bit depth, a knob of its own)
  // USER patches all predate v43 (and the v44 RIDE, the v45 TIMBALE, the v46 PERC order: a
  // HAT / PERC is rebuilt from the new sounds; a v47 KICK keeps its sound).
  const trims = patch.trims ? { ...patch.trims } : kind === 'hat' || kind === 'perc' || kind === 'lead' ? {} : deriveTrims(kind, sound, params);
  if (patch.trims) drumsV43(kind, sound, trims);
  hatV44(kind, sound, trims);
  percV46(kind, sound, trims);
  kickV47(kind, sound, trims);
  if (kind === 'lead') {
    // v71: its v58 sound, then the wave it played and its FM pair, as trims over the new waves.
    leadOldV71(sound, trims);
    for (const id of Object.keys(trims)) delete trims[id];
    Object.assign(trims, deriveTrims(kind, sound, params));
  }
  if (kind === 'bass') {
    // v70: the wave it played and its FM pair; its values kept, as trims over the new waves.
    bassV70(sound, patch.values, 0);
    for (const id of Object.keys(trims)) delete trims[id];
    Object.assign(trims, deriveTrims(kind, sound, params));
  }
  if (kind === 'pad') padV70(sound, trims);
  snareV74(kind, sound, trims);
  if (kind === 'pad' || kind === 'pluck') {
    // v78: INT moves only the carriers; v79: the PAD's FM LVL curve; its values kept, as trims over the new sounds.
    carrierV78(kind, sound);
    padFmV79(kind, sound);
    for (const id of Object.keys(trims)) delete trims[id];
    Object.assign(trims, deriveTrims(kind, sound, params));
  }
  if (kind === 'bass' || kind === 'lead') {
    // v76: INT 100 (the plain wave); its values kept, as trims over the new sounds.
    czV76(kind, sound);
    fmCompV77(kind, sound);
    for (const id of Object.keys(trims)) delete trims[id];
    Object.assign(trims, deriveTrims(kind, sound, params));
  }
  crushTrimV85(kind, sound, trims);
  bitsV94(trims);
  sweepTrimV99(kind, sound, trims); // v99: SWEEP's knob is bipolar
  pruneTrims(sound, trims, hiddenSound(kind, sound, params), pageParams(kind));
  const out: LoadedPatch = { sound, trims, live: [...patch.live] };
  if (patch.liveFunc) out.liveFunc = [...patch.liveFunc];
  return out;
}
