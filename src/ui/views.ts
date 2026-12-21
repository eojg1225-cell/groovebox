/**
 * What the pixel screen shows. Pure drawing from plain view-model objects.
 *  - Live view (RECORD / PLAY): eight step lanes, then the 16 live knobs (one column per track).
 *  - Design view (DESIGN, and an open FX bus): page tabs and the 16 knobs as on the panel.
 */
import { INK, PixelScreen, SCREEN_W } from './screen';
import { textWidth } from './font';
import type { Ink } from './colours';

export interface LaneCell {
  /** none = beyond the pattern length. */
  state: 'none' | 'off' | 'ghost' | 'normal' | 'accent';
  /** The step does not play (time signature, triplet time, STEPS): a dot, its note hidden. */
  skip?: boolean;
  /** Note letter for the selected pitched lane, '' otherwise. */
  note: string;
  /** Step has parameter locks (live-recorded). */
  locked: boolean;
  /** Empty step covered by an earlier note's length (tie). */
  tie: boolean;
  /** RING hit (rings until the next hit or rest). */
  ring: boolean;
  /** Rest marker. */
  rest: boolean;
  /** SLIDE: this note glides into the next one. */
  slide: boolean;
  /** Hits in the step (ROLL), 1 = one. */
  roll: number;
}

export interface LaneView {
  name: string;
  cells: LaneCell[]; // 16 cells of the visible page
  playhead: number; // cell index or -1
  cursor: number; // cell index or -1 (step entry)
  muted: boolean;
  selected: boolean;
  /** The track's colour. */
  ink: Ink;
}

export interface KnobSlotView {
  name: string;
  valueText: string;
  norm: number;
  highlight: boolean;
  /** The knob's track's colour (neutral for FX / project knobs). */
  ink: Ink;
}

interface HeaderView {
  channelLabel: string;
  patternLabel: string;
  bpmText: string;
  playing: boolean;
  /** Short confirmation (e.g. "PROJECT SAVED") shown in place of the middle text. */
  message: string;
  /** The selected track's colour (its name, the page tabs). */
  ink: Ink;
  /** ALT held or latched: a tag beside the tempo. */
  alt?: boolean;
}

interface FooterView {
  peak: number;
  footerRight: string;
  footerAlert: boolean;
  blink: boolean;
}

export interface LiveView extends HeaderView, FooterView {
  stepsLabel: string;
  motion: boolean;
  lanes: LaneView[];
  modeLabel: string;
  keyboardLabel: string;
  dynamicLabel: string;
  slots: (KnobSlotView | null)[];
  touchedSlot: number;
}

export interface DesignView extends HeaderView, FooterView {
  kindLabel: string;
  pages: string[];
  page: number;
  slots: (KnobSlotView | null)[];
  /** Knob groups (whole modules, 1-based), each boxed as the panel's lit grooves mark them. */
  groups?: readonly { from: number; to: number }[];
  touchedSlot: number;
  liveLabel: string;
  chordLabel: string;
}

const LANE_Y = 12;
const LANE_H = 6;
const LANE_GAP = 2;
const GRID_X = 30;
const CELL = 12;
const CELL_GAP = 1;
const GROUP_GAP = 3;
/** Knob slots: 2 rows of COLS, as on the panel. */
const COLS = 8;
const SLOTS = COLS * 2;
const SLOT_W = 31;
const FOOTER_Y = 120;
/** Hit height encodes dynamics: tall accent, medium normal, short ghost. */
const DYN_HEIGHT = { ghost: 2, normal: 4, accent: 6 } as const;

function fit(text: string, width: number): string {
  const max = Math.floor((width + 1) / 4);
  return text.length > max ? text.slice(0, max) : text;
}

function drawHeader(s: PixelScreen, v: HeaderView, middle: string, middleColor: string): void {
  s.rect(0, 0, SCREEN_W, 9, INK.dim);
  s.text(2, 2, v.channelLabel, v.ink.hi);
  s.text(2 + textWidth(v.channelLabel) + 8, 2, v.patternLabel, INK.hi);
  if (v.message) {
    const w = textWidth(v.message) + 4;
    s.rect(110, 1, w, 7, INK.warn);
    s.text(112, 2, v.message, INK.bg);
  } else {
    s.text(112, 2, middle, middleColor);
  }
  const bpm = `${v.bpmText} BPM`;
  s.textRight(SCREEN_W - 12, 2, bpm, INK.hi);
  if (v.alt) {
    const x = SCREEN_W - 12 - textWidth(bpm) - 6 - (textWidth('ALT') + 4);
    s.rect(x, 1, textWidth('ALT') + 4, 7, INK.warn);
    s.text(x + 2, 2, 'ALT', INK.bg);
  }
  if (v.playing) {
    for (let i = 0; i < 4; i++) s.rect(SCREEN_W - 8 + i, 1 + i, 1, 7 - i * 2, INK.hi);
  } else {
    s.rect(SCREEN_W - 8, 2, 5, 5, INK.mid);
  }
}

function drawFooter(s: PixelScreen, v: FooterView, left: string, extra: string): void {
  s.rect(0, FOOTER_Y - 3, SCREEN_W, 1, INK.dim);
  s.text(2, FOOTER_Y, left, INK.mid);
  s.text(118, FOOTER_Y, extra, INK.warn);
  const m = Math.max(0, Math.min(1, v.peak <= 0 ? 0 : (20 * Math.log10(v.peak) + 48) / 48));
  s.rect(166, FOOTER_Y + 1, 24, 3, INK.dim);
  s.rect(166, FOOTER_Y + 1, Math.round(24 * m), 3, v.peak >= 0.99 ? INK.warn : INK.hi);
  if (!v.footerAlert || v.blink) s.textRight(SCREEN_W - 2, FOOTER_Y, v.footerRight, v.footerAlert ? INK.warn : INK.mid);
}

export function drawLiveView(s: PixelScreen, v: LiveView): void {
  s.clear();
  const showRec = v.motion && v.blink;
  drawHeader(s, v, showRec ? 'REC' : v.stepsLabel, showRec ? INK.warn : INK.mid);

  // Step lanes
  v.lanes.forEach((lane, li) => {
    const k = lane.ink;
    const y = LANE_Y + li * (LANE_H + LANE_GAP);
    if (lane.selected) s.rect(0, y - 1, GRID_X - 3, LANE_H + 2, k.mid);
    s.text(2, y + 1, lane.name, lane.selected ? INK.bg : lane.muted ? k.dim : k.mid);
    lane.cells.forEach((cell, i) => {
      const x = GRID_X + i * (CELL + CELL_GAP) + Math.floor(i / 4) * GROUP_GAP;
      if (cell.state === 'none') return;
      if (cell.skip) {
        s.rect(x + (CELL >> 1), y + (LANE_H >> 1), 1, 1, k.dim);
        return;
      }
      const head = lane.playhead === i;
      if (cell.rest) {
        // Rest marker: a small square at the bottom.
        s.rect(x + 4, y + LANE_H - 3, 4, 3, head ? INK.warn : k.mid);
        return;
      }
      if (cell.state === 'off' && cell.tie) {
        // Note held over from an earlier step: a bar joining it to the note.
        s.rect(x - CELL_GAP - (i % 4 === 0 ? GROUP_GAP : 0), y + 1, CELL + CELL_GAP + (i % 4 === 0 ? GROUP_GAP : 0), 3, head ? INK.warn : k.mid);
      } else if (cell.state === 'off') {
        s.rect(x, y + LANE_H - 1, CELL, 1, head ? k.hi : k.dim);
      } else if (cell.note) {
        const color = head ? INK.warn : cell.state === 'ghost' ? k.mid : k.hi;
        s.rect(x, y - 1, CELL, LANE_H + 1, color);
        s.text(x + 1, y, cell.note, INK.bg);
      } else {
        const h = DYN_HEIGHT[cell.state];
        s.rect(x, y + LANE_H - h, CELL, h, head ? INK.warn : lane.muted ? k.mid : k.hi);
      }
      if (cell.locked) s.rect(x + CELL - 2, y - 1, 2, 1, INK.warn);
      // ROLL: the cell split into its hits.
      for (let k = 1; k < cell.roll; k++) s.rect(x + Math.round((k * CELL) / cell.roll), y - 1, 1, LANE_H + 1, INK.bg);
      // SLIDE: a low bar from this note on into the next cell (it glides into the next note).
      if (cell.slide) {
        const gap = CELL_GAP + ((i + 1) % 4 === 0 ? GROUP_GAP : 0);
        s.rect(x + CELL - 1, y + LANE_H - 1, gap + 4, 2, head ? INK.warn : k.hi);
      }
      // RING: a tail running to the right edge of the cell.
      if (cell.ring) s.rect(x + CELL - 1, y + 1, 2, LANE_H - 2, INK.warn);
    });
    if (lane.cursor >= 0) {
      const x = GRID_X + lane.cursor * (CELL + CELL_GAP) + Math.floor(lane.cursor / 4) * GROUP_GAP;
      s.frame(x - 1, y - 2, CELL + 2, LANE_H + 3, INK.warn);
    }
  });

  // Live knobs: column = track, two rows.
  const ky = LANE_Y + v.lanes.length * (LANE_H + LANE_GAP) + 2;
  s.rect(0, ky - 2, SCREEN_W, 1, INK.dim);
  for (let i = 0; i < SLOTS; i++) {
    const slot = v.slots[i];
    const x = 2 + (i % COLS) * SLOT_W;
    const y = ky + Math.floor(i / COLS) * 18;
    const touched = i === v.touchedSlot;
    if (touched || slot?.highlight) s.rect(x - 1, y - 1, SLOT_W - 1, 18, touched ? (slot?.ink ?? INK).dim : (slot?.ink ?? INK).shade);
    if (!slot) continue;
    const k = slot.ink;
    s.text(x, y + 1, fit(slot.name, SLOT_W - 3), touched ? INK.warn : k.mid);
    s.text(x, y + 7, fit(slot.valueText, SLOT_W - 3), k.hi);
    s.rect(x, y + 14, SLOT_W - 5, 2, k.dim);
    s.rect(x, y + 14, Math.round((SLOT_W - 5) * slot.norm), 2, touched ? INK.warn : k.mid);
  }

  drawFooter(s, v, `${v.modeLabel} ${v.keyboardLabel}`, v.dynamicLabel);
}

/** Pixel knob: 270-degree ring with the value arc and a pointer. */
function drawKnob(s: PixelScreen, cx: number, cy: number, r: number, norm: number, active: boolean, ink: Ink): void {
  const steps = 28;
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const a = (-135 + t * 270) * (Math.PI / 180);
    const x = Math.round(cx + r * Math.sin(a));
    const y = Math.round(cy - r * Math.cos(a));
    s.rect(x, y, 1, 1, t <= norm ? (active ? INK.warn : ink.mid) : ink.dim);
  }
  const a = (-135 + norm * 270) * (Math.PI / 180);
  for (let d = 0; d <= r - 2; d++) {
    s.rect(Math.round(cx + d * Math.sin(a)), Math.round(cy - d * Math.cos(a)), 1, 1, active ? INK.warn : ink.hi);
  }
}

export function drawDesignView(s: PixelScreen, v: DesignView): void {
  s.clear();
  drawHeader(s, v, v.kindLabel, INK.mid);

  // Page tabs
  let tx = 2;
  v.pages.forEach((name, i) => {
    const w = textWidth(name) + 6;
    if (i === v.page) s.rect(tx, 11, w, 8, v.ink.mid);
    else s.frame(tx, 11, w, 8, v.ink.dim);
    s.text(tx + 3, 12, name, i === v.page ? INK.bg : v.ink.mid);
    tx += w + 3;
  });

  // The knob groups, boxed (the lit grooves on the panel).
  for (const g of v.groups ?? []) {
    s.frame(2 + (g.from - 1) * SLOT_W - 2, 20, (g.to - g.from + 1) * SLOT_W, 97, v.ink.dim);
  }

  // 16 knobs, laid out like the panel (2 rows of 8).
  for (let i = 0; i < SLOTS; i++) {
    const slot = v.slots[i];
    const x = 2 + (i % COLS) * SLOT_W;
    const y = 22 + Math.floor(i / COLS) * 47;
    const touched = i === v.touchedSlot;
    if (touched) s.rect(x - 1, y - 1, SLOT_W - 1, 45, (slot?.ink ?? INK).shade);
    if (!slot) {
      s.text(x + 13, y + 18, '-', INK.dim);
      continue;
    }
    const k = slot.ink;
    s.text(x, y + 1, fit(slot.name, SLOT_W - 2), touched ? INK.warn : k.mid);
    drawKnob(s, x + 14, y + 19, 9, slot.norm, touched, k);
    const big = textWidth(slot.valueText, 2) <= SLOT_W - 3;
    if (big) s.text(x, y + 32, slot.valueText, k.hi, 2);
    else s.text(x, y + 35, fit(slot.valueText, SLOT_W - 2), k.hi);
  }

  drawFooter(s, v, v.liveLabel, v.chordLabel);
}

export interface SongStripView extends HeaderView, FooterView {
  /** One label per track. */
  tracks: string[];
  /** Each track's colour. */
  inks: Ink[];
  selected: number;
  /** The page's first bar (0 = the song's first). */
  firstBar: number;
  /**
   * Per track, its clips (absolute bars; the drawing keeps to the page), each with the
   * windows of how it comes in, in song steps (bar x 16 + step; from <= to): its patch
   * GLIDE (a ramp, shaped by `curve`) and its FILL (a band along the lane's foot).
   */
  lanes: { at: number; bars: number; name: string; glide?: [number, number]; fill?: [number, number] }[][];
  /** GLIDE CURVE (index into GLIDE_CURVES), for the ramps. */
  curve: number;
  /** The cursor on the selected lane: bars `from`-`to` (yellow). */
  cursorFrom: number;
  cursorTo: number;
  playingBar: number;
  /** Bars the song lasts (the end shows as a line). */
  endBar: number;
  footerLeft: string;
}

const STRIP_Y = 20;
const STRIP_ROW = 11;
const STRIP_X = 34;
const STRIP_CELL = 12;

/** Left edge of page cell i (groups of four, a gap between them). */
const stripCellX = (i: number) => STRIP_X + i * (STRIP_CELL + 1) + Math.floor(i / 4) * 2;

/** Song step `cell` (bar x 16 + step) as an x on the page starting at bar `first` (kept to the page). */
function songX(cell: number, first: number): number {
  const rel = Math.max(0, Math.min(16, cell / 16 - first));
  const i = Math.min(15, Math.floor(rel));
  return stripCellX(i) + (rel - i) * STRIP_CELL;
}

/** GLIDE CURVE's shape (as the engine's glideShape). */
function curveAt(curve: number, t: number): number {
  return curve === 1 ? t * t : curve === 2 ? 1 - (1 - t) * (1 - t) : curve === 3 ? t * t * (3 - 2 * t) : t;
}

/**
 * A clip's GLIDE as a ramp up the lane (bottom = the old sound, top = the clip's; a jump: a
 * line) and its FILL as a band along the lane's foot.
 */
function drawEntry(s: PixelScreen, v: SongStripView, y: number, c: SongStripView['lanes'][number][number], ink: string): void {
  const first = v.firstBar;
  const h = STRIP_ROW - 3;
  if (c.fill) {
    const x0 = Math.round(songX(c.fill[0], first));
    const x1 = Math.round(songX(c.fill[1], first));
    if (x1 > x0) s.rect(x0, y + h - 1, x1 - x0, 2, ink);
  }
  if (c.glide) {
    const [from, to] = c.glide;
    const x0 = Math.round(songX(from, first));
    const x1 = Math.round(songX(to, first));
    if (to <= from) {
      if (from >= first * 16 && from <= (first + 16) * 16) s.rect(x0, y, 1, h + 1, ink);
      return;
    }
    for (let x = x0; x < x1; x++) {
      // The step under this pixel (inside its bar's cell, the gaps between groups left out).
      let i = 15;
      while (i > 0 && stripCellX(i) > x) i--;
      const cell = (first + i + Math.min(1, (x - stripCellX(i) + 0.5) / STRIP_CELL)) * 16;
      if (cell < from || cell > to) continue;
      s.rect(x, y + h - Math.round(curveAt(v.curve, (cell - from) / (to - from)) * h), 1, 1, ink);
    }
  }
}

/**
 * SONG (strip preview): a lane per track over the page's 16 bars, each clip a bar as long as
 * it plays with its pattern's letter at its start; the cursor yellow, the bar playing shaded.
 */
export function drawSongStripView(s: PixelScreen, v: SongStripView): void {
  s.clear();
  drawHeader(s, v, '', INK.mid);
  const last = STRIP_Y + v.tracks.length * STRIP_ROW - 2;
  for (let i = 0; i < 16; i++) {
    const bar = v.firstBar + i;
    const x = stripCellX(i);
    if (bar === v.playingBar) s.rect(x - 1, STRIP_Y - 2, STRIP_CELL + 2, last - STRIP_Y + 3, INK.shade);
    if (i % 4 === 0 || bar === v.playingBar) s.text(x, 12, String(bar + 1), bar === v.playingBar ? INK.hi : INK.mid);
    if (bar === v.endBar) s.rect(x - 2, STRIP_Y - 2, 1, last - STRIP_Y + 3, INK.mid);
  }
  v.tracks.forEach((t, ch) => {
    const y = STRIP_Y + ch * STRIP_ROW;
    const sel = ch === v.selected;
    const k = v.inks[ch];
    s.text(2, y + 2, t, sel ? INK.warn : k.mid);
    for (let i = 0; i < 16; i++) s.rect(stripCellX(i), y + 4, STRIP_CELL, 1, INK.shade);
    // The clips, then how each comes in (over the clip before it), then each clip's start.
    for (let pass = 0; pass < 3; pass++) {
      for (const c of v.lanes[ch]) {
        if (pass === 1) {
          if (c.glide || c.fill) drawEntry(s, v, y, c, sel ? INK.warn : k.hi);
          continue;
        }
        const from = Math.max(c.at, v.firstBar) - v.firstBar;
        const to = Math.min(c.at + c.bars, v.firstBar + 16) - v.firstBar - 1;
        if (to < 0 || from > 15) continue;
        const x0 = stripCellX(from);
        if (pass === 0) s.rect(x0, y, stripCellX(to) + STRIP_CELL - x0, STRIP_ROW - 2, sel ? k.mid : k.dim);
        else if (c.at >= v.firstBar) {
          s.rect(x0, y, 1, STRIP_ROW - 2, k.hi);
          s.text(x0 + 3, y + 2, c.name, sel ? INK.bg : k.hi);
        }
      }
    }
    if (sel) {
      const from = Math.max(v.cursorFrom, v.firstBar) - v.firstBar;
      const to = Math.min(v.cursorTo, v.firstBar + 15) - v.firstBar;
      if (to >= 0 && from <= 15) {
        const x0 = stripCellX(from) - 1;
        s.frame(x0, y - 1, stripCellX(to) + STRIP_CELL + 1 - x0, STRIP_ROW, INK.warn);
      }
    }
  });
  drawFooter(s, v, v.footerLeft, '');
}

/** COPY held: what is being copied, large, in place of the sequencer. */
export interface CopyView {
  /** COPY BAR 1, COPY STEP 12, COPY PATTERN C, or COPY (nothing picked yet). */
  title: string;
  /** The track (and pattern) it is on. */
  sub: string;
  /** What to tap next. */
  hint: string;
  /** Where copies went this time (`> BAR 3 / BAR 4`). */
  done: string;
  /** What ALT does here, small at the foot ('' = nothing). */
  alt: string;
  message: string;
  ink: Ink;
}

export function drawCopyView(s: PixelScreen, v: CopyView): void {
  s.clear();
  const centre = (y: number, text: string, color: string, scale = 1) => {
    let k = scale;
    while (k > 1 && textWidth(text, k) > SCREEN_W - 8) k--;
    s.text(Math.round((SCREEN_W - textWidth(text, k)) / 2), y, text, color, k);
  };
  centre(8, v.sub, v.ink.mid);
  centre(30, v.title, INK.hi, 4);
  centre(70, v.message || v.hint, v.message ? INK.warn : v.ink.hi);
  if (v.done) centre(90, v.done, INK.mid);
  if (v.alt) centre(116, v.alt, INK.mid);
}

/**
 * A key or group of keys doing another job (STEPS' bars, a bus's tracks, CLEAR, SCALE, a flag
 * being placed): like the title card, only that job on screen. `keys` mirrors the eight track
 * keys: on = lit (the second colour), off = crossed out.
 */
export interface FunctionView {
  title: string;
  /** One short line under the title ('' = none). */
  sub: string;
  keys?: { label: string; on: boolean }[];
  /** What ALT does here, small at the foot ('' / missing = nothing). */
  alt?: string;
  /** A flash (as the header's), '' = none. */
  message: string;
}

const FN_KEY_W = 26;
const FN_KEY_H = 26;
const FN_KEY_GAP = 4;

export function drawFunctionView(s: PixelScreen, v: FunctionView): void {
  s.clear(INK.bg);
  const centre = (y: number, text: string, color: string, scale = 1) => {
    let k = scale;
    while (k > 1 && textWidth(text, k) > SCREEN_W - 8) k--;
    s.text(Math.round((SCREEN_W - textWidth(text, k)) / 2), y, text, color, k);
  };
  const keys = v.keys ?? [];
  centre(keys.length ? 14 : 38, v.title, INK.hi, keys.length ? 2 : 3);
  if (keys.length) {
    const x0 = Math.round((SCREEN_W - keys.length * FN_KEY_W - (keys.length - 1) * FN_KEY_GAP) / 2);
    const y = 46;
    keys.forEach((k, i) => {
      const x = x0 + i * (FN_KEY_W + FN_KEY_GAP);
      const tx = x + Math.round((FN_KEY_W - textWidth(k.label)) / 2);
      const ty = y + Math.round((FN_KEY_H - 5) / 2);
      if (k.on) {
        s.rect(x, y, FN_KEY_W, FN_KEY_H, INK.warn);
        s.text(tx, ty, k.label, INK.bg);
      } else {
        s.frame(x, y, FN_KEY_W, FN_KEY_H, INK.dim);
        // A cross corner to corner, one pixel a step.
        for (let d = 0; d < FN_KEY_H; d++) {
          const dx = Math.round((d * (FN_KEY_W - 1)) / (FN_KEY_H - 1));
          s.rect(x + dx, y + d, 1, 1, INK.dim);
          s.rect(x + FN_KEY_W - 1 - dx, y + d, 1, 1, INK.dim);
        }
        s.text(tx, ty, k.label, INK.mid);
      }
    });
  }
  if (v.sub) centre(keys.length ? 84 : 76, v.sub, INK.mid);
  if (v.message) centre(104, v.message, INK.warn);
  if (v.alt) centre(116, v.alt, INK.mid);
}

export interface ProjectView {
  kind: 'save' | 'load';
  bank: number;
  banks: number;
  /** SAVE: the name being entered, and the character the knobs set. */
  name: string;
  cursor: number;
  slots: { number: number; name: string; used: boolean; open: boolean; confirm: boolean }[];
  message: string;
  blink: boolean;
}

const PROJ_ROW_H = 8;
const PROJ_COL_W = 128;

/** SAVE / LOAD PROJECT: the name being entered (SAVE) and the bank's 16 slots, 2 columns of 8. */
export function drawProjectView(s: PixelScreen, v: ProjectView): void {
  s.clear();
  const save = v.kind === 'save';
  // A loud title band: which one this is can't be missed.
  s.rect(0, 0, SCREEN_W, 13, save ? INK.warn : INK.hi);
  s.text(3, 2, save ? 'SAVE' : 'LOAD', INK.bg, 2);
  s.text(40, 4, 'PROJECT', INK.bg);
  s.textRight(SCREEN_W - 3, 4, `BANK ${v.bank + 1}/${v.banks}`, INK.bg);
  let y = 18;
  if (save) {
    s.text(3, y + 2, 'NAME', INK.mid);
    const x = 24;
    s.text(x, y, v.name, INK.hi, 2, true);
    // The character the knobs set (blinking underline).
    if (v.blink) s.rect(x + v.cursor * 8, y + 11, 6, 1, INK.warn);
    y = 34;
  }
  s.rect(0, y - 2, SCREEN_W, 1, INK.dim);
  v.slots.forEach((slot, i) => {
    const col = i < 8 ? 0 : 1;
    const row = i % 8;
    const x = 3 + col * PROJ_COL_W;
    const ry = y + row * PROJ_ROW_H;
    if (slot.confirm) s.rect(x - 2, ry - 1, PROJ_COL_W - 4, PROJ_ROW_H - 1, INK.warn);
    const ink = slot.confirm ? INK.bg : slot.open ? INK.hi : slot.used ? INK.mid : INK.dim;
    s.text(x, ry, String(slot.number).padStart(2, '0'), ink);
    s.text(x + 12, ry, slot.used ? slot.name : '--', ink, 1, true);
    if (slot.open && !slot.confirm) s.text(x + PROJ_COL_W - 14, ry, '<', INK.hi);
  });
  const hint = save
    ? '< > MOVE  KNOBS 1-4 LETTER  BAR+< > BANK  TAP SLOT = SAVE'
    : '< > BANK  TAP = LOAD (EMPTY = NEW)  CLEAR+SLOT = DELETE';
  s.rect(0, FOOTER_Y - 3, SCREEN_W, 1, INK.dim);
  if (v.message) s.text(2, FOOTER_Y, v.message, INK.warn);
  else s.text(2, FOOTER_Y, hint, INK.mid);
}

export interface MenuView {
  /** The pages gone into, e.g. MENU > PROJECT SETTINGS > TRACKS. */
  title: string;
  /** value: a setting's choice ('' = none); page: the line opens a page; pending: a choice waiting for its strip key. */
  items: { label: string; value: string; page: boolean; pending: boolean }[];
  item: number;
  /** A confirmation, or how to use the page. */
  message: string;
}

const MENU_ROW_H = 11;

/** MENU: one line per item (number = its strip key), the cursor's line inverted. */
export function drawMenuView(s: PixelScreen, v: MenuView): void {
  s.clear();
  s.rect(0, 0, SCREEN_W, 13, INK.hi);
  s.text(3, 4, v.title, INK.bg);
  // As many lines as fit; longer pages scroll to keep the cursor's line in sight (▲ ▼ marks
  // show there are more above / below).
  const rows = Math.floor((FOOTER_Y - 4 - 16) / MENU_ROW_H);
  const first = Math.max(0, Math.min(v.item - Math.floor(rows / 2), v.items.length - rows));
  const arrow = (x: number, up: boolean) => {
    for (let k = 0; k < 3; k++) s.rect(x + 2 - k, up ? 4 + k : 8 - k, 1 + 2 * k, 1, INK.bg);
  };
  if (first > 0) arrow(SCREEN_W - 18, true);
  if (first + rows < v.items.length) arrow(SCREEN_W - 10, false);
  v.items.forEach((it, i) => {
    if (i < first || i >= first + rows) return;
    const y = 18 + (i - first) * MENU_ROW_H;
    const on = i === v.item;
    if (on) s.rect(0, y - 2, SCREEN_W, MENU_ROW_H - 1, INK.hi);
    const ink = on ? INK.bg : INK.mid;
    s.text(3, y, String(i + 1).padStart(2, '0'), ink);
    s.text(20, y, it.label, on ? INK.bg : INK.hi);
    if (it.page) s.text(SCREEN_W - 8, y, '>', ink);
    else if (it.value) {
      const valueInk = it.pending ? (on ? INK.bg : INK.warn) : ink;
      s.textRight(SCREEN_W - 12, y, it.value, valueInk);
      s.text(SCREEN_W - 8, y, on ? '<>' : '', ink);
    }
  });
  s.rect(0, FOOTER_Y - 3, SCREEN_W, 1, INK.dim);
  s.text(2, FOOTER_Y, v.message, INK.mid);
}

/**
 * The start-up title card, as the hardware would show it while it boots: the name, the
 * credit and a status line (TAP TO START blinks until audio is allowed).
 */
export function drawTitleView(s: PixelScreen, status: string, blink: boolean): void {
  s.clear(INK.bg);
  const name = 'GrooveAccess';
  const credit = 'A Garibaldi Production';
  s.text(Math.round((SCREEN_W - textWidth(name, 3)) / 2), 34, name, INK.hi, 3, true);
  s.text(Math.round((SCREEN_W - textWidth(credit)) / 2), 60, credit, INK.mid, 1, true);
  if (blink) s.text(Math.round((SCREEN_W - textWidth(status)) / 2), 100, status, INK.mid);
}
