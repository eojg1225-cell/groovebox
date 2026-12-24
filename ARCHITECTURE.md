# Architecture

How the code is put together. For what the app does (controls, modes, sounds), see the
**Current state** section of `CLAUDE.md`; for how it got here, `docs/HISTORY.md`.

```
src/engine       The project model (project.ts), stored format + load migrations (projectFile.ts), params, the
                 protocol (protocol.ts), chords, LFO / ARP / mixer / automation tables. No DOM/Web Audio. (The
                 sound is native/'s: the TypeScript engine was retired in November 2026.)
src/instruments  registry (8 track types, their pages, live knobs), drumSpecs.ts / synthSpecs.ts (each type's
                 parameters and presets), macros (TIMBRE / INTENSITY), trims. No DOM/Web Audio.
src/fx           buses.ts (FX 1 / 2: units, TYPE lists, knob specs, layout, defaults). No DOM/Web Audio.
src/worklet      processor.ts: AudioWorkletProcessor hosting the Rust engine (native/ as WebAssembly, through
                 wasmEngine.ts and native/src/host.rs; no sound where WebAssembly cannot start)
                 wasmEngine.ts: the WebAssembly engine behind the protocol (JSON in, interleaved audio and JSON out;
                 no DOM, runs in the worklet and in Node); engineWasm.gen.ts: the module as base64 (scripts/build-wasm.mjs)
                 host.ts: main-thread AudioContext + AudioWorkletNode bridge (the only Web Audio code), EngineHost
                 nativeHost.ts: the Android app's EngineHost: the same protocol to the Rust engine (native/,
                 NativeAudioPlugin: messages as JSON in, status / pong / recorded / engineReset polled out)
src/controls     ControlSurface event interface (knob / encoder / button, values normalised 0..1)
src/ui           App (controller), Panel (on-screen ControlSurface), Knob, PixelScreen (256x128 canvas,
                 3x5 font), views (screen view-models -> drawing), orientation, history (UNDO / REDO snapshots)
src/storage      projects.ts (64 slots, ProjectStore), kv.ts (where they are kept), native.ts (the Android
                 app's files), backup.ts / backupFile.ts (PROJECT BACKUP), slotSync.ts (slots <-> claude.ai artifact db),
                 cloud.ts (working project mirror), saved.ts (reads old USER patches)
native           Rust (groovebox-native): the engine (engine/: sequencer, sound, mixer, master; instruments/:
                 drum.rs, synth.rs, air_room.rs, click.rs; fx/: bus.rs, units.rs, compressor.rs,
                 limiter.rs, track_cut.rs), its host (host.rs), both builds: the Android app on
                 AAudio + JNI (audio.rs, jni.rs), the web build as WebAssembly (wasm.rs; parts.rs for the tests)
tests            Vitest: the engine offline in Node (rustEngine.ts / rustParts.ts: the WebAssembly engine and its
                 parts), project storage / sync, the App via button events
tools/native     The engine golden test (golden.test.ts, golden.json): both builds on whole projects
tools/lab        The sound lab: A/B page for TIMBRE / INT candidates (not part of the app)
```

The "no DOM / no Web Audio" rule for engine, instruments and fx is enforced: `tsconfig.engine.json`
type-checks those folders with only the ES lib, and `npm run build` runs it. `npm run unused` (knip)
fails on unused files or exports.

## Data flow

```
Panel (pointer / keyboard) --ControlEvent--> App --project edit + MainToWorklet--> AudioHost.send()
     --postMessage (one JSON text per task)--> processor.ts --JSON--> WasmEngine (host.rs: Engine::handle_message at the block's start, Engine::process each 128-frame block)
processor.ts <--status @30 Hz / pong / recorded* (JSON, drained after the block)-- host.rs; --> AudioHost --> App --> views --> PixelScreen (requestAnimationFrame)
```

`App` owns the project (the UI-side source of truth). Every edit changes the project and sends the
matching message; `loadProject` replaces the engine's state wholesale (startup, load, engine restart).
The UI computes sounds (TIMBRE / INTENSITY + trims) and sends plain parameter values: the engine never
sees macros, only relative live-knob offsets.

## Message protocol (`src/engine/protocol.ts`)

Main -> worklet:
| type | fields | meaning |
|---|---|---|
| `loadProject` | `project` | Replace all engine state |
| `setStep` | `channel`, `pattern`, `index`, `step` | Write one step (incl. its locks) |
| `setPatternLength` | `channel`, `pattern`, `length` | 1-128 steps |
| `setPatternSpeed` | `channel`, `pattern`, `speed` | normal / double / half / triplet |
| `selectPattern` | `channel`, `pattern`, `immediate` | Switch pattern at the next bar line where the loop starts (or now, if `immediate` / stopped); its patch glides in until then (coarse params at the switch); the playing pattern again cancels (glides back) |
| `switchPatterns` | `channels`, `pattern`, `quick` | A-H on several tracks: playing, all switch together at the loop end of the one that ends last (`quick`: the next bar line), each from its first step; patches glide in until then; stopped: at once |
| `setPatch` | `channel`, `pattern`, `sound`, `glide` | A pattern's whole patch (COPY, RESET); `glide` = glide there by the next bar line |
| `swapNotes` | `channel`, `pattern`, `length`, `steps`, `speed?` | RESET with notes: the saved notes replace the pattern's at the next bar line |
| `setInstrument` | `channel`, `kind`, `sound` | Change a track's type and set its full sound |
| `setChord` | `channel`, `chord` | Chord index (0 = off) |
| `setRoot` | `channel`, `root` | a track's SCALE root (pitch class) for its KEY chords |
| `setNotes` | `channel`, `notes` | NOTES: how many of the chord's tones play |
| `setForce` | `channel`, `ring`, `slide`, `velocity?` | RING / SLIDE (ROLL) AUTO, ALT + ACCENT / GHOST (any mode) on every note of the track |
| `release` | `channel`, `note` | Release a live note (the played root); ends a live-recorded note's length |
| `setSound` | `channel`, `id`, `value`, `pattern?` | Instrument parameter (real units) in that pattern's patch |
| `setOffset` | `channel`, `id`, `value` | A relative live knob (macro or sound param, -1..1, 0 = centred); the engine sums each knob's push per param (`liveTargets` / `liveContribution` in the registry) on top of the base or locked value |
| `setMix` | `channel`, `id` (`volume` `pan` `mute` `dyn` `gate` `cut` `ring` `lvl1`-`lvl4` `fxmute`), `value` | Track mixer (`lvl1`-`lvl4` = the track's level into each slot of its bus: on FX 1 COMP MIX, two sends, FILTER MIX; on FX 2 four sends; `fxmute` = which of them are muted, bit k = slot k + 1, their levels kept; `gate` = TRIM, `ring` = RING (drums: RING steps ring x this), `cut` = MID CUT, `dyn` = ACC/GHOST; `mute` = no new sequenced notes, sounding ones play out) |
| `setGlobal` | `id` (`bpm` `swing` `master` `meter`), `value` | Project-wide settings; `meter` changes at the next bar line |
| `setListenLatency` | `ms` | How late the player hears the engine: live recording lands where heard |
| `setRouting` | `channel`, `bus` | The bus the track is on (0 = FX 1, 1 = FX 2) |
| `setBus` | `bus` (0-1 = FX 1 / 2), `id`, `value` | An FX bus parameter (`BUS_PARAMS[bus]` id; real units; a free slot's TYPE an index into `FX_BANK`, its two controls `s<n>_a` / `_b` as knob positions 0-1, `s<n>_free` / `s<n>_freeb` 1 = control a / b on its FREE scale (`altSpec`: ms, MOD RATE Hz; 0 = SYNC, note values)) |
| `setLfo` | `channel`, `id` (an `LfoState` key), `value` | A track's own LFO (v99; `free` / `ms` = FREE RATE in ms, `acc` = ACC MOD, `dest` = a sound parameter's place + 1 (0 = none) moved by `depth`; `preset` is the UI's) |
| `setLfoTrack` | `channel`, `on` | A track's LFO on / off |
| `setArp` | `channel`, `id` (`on` / `mode` / `rate` / `oct` / `gate` / `accent` / `src` / `root` / `latch` / `steps`), `value` | A track's ARP (engine/arp.ts): plays when on and MODE is not OFF (or SOURCE is a pattern); GATE in %, `steps` the rhythm's 16 bits |
| `holdRoll` | `channel`, `on`, `note` | ROLL held (any mode, drums): the track repeats at ROLL RATE, normal velocity, its own hits as set |
| `transport` | `playing`, `song?`, `fromRow?`, `fromBar?`, `fromChannel?`, `fromStep?`, `countIn?`, `gen?` | Start / stop; `fromBar` = the bar inside row `fromRow` the song starts on (`Engine.startSongAt`); `countIn` = bars of clicks before the music (COUNT-IN: the sequencer, LFO and recording wait); `song` = play the song from row `fromRow`. Patterns: `fromStep` (a bar line of track `fromChannel`'s pattern; absent = the top) = every track starts where it would be had all played from the top until that track reached that step (`Engine.startAt` moves the step counters on silently; notes started earlier don't sound). `gen` = the UI's PLAY / STOP count: a STOP also sets the node's `stop` AudioParam to it (it gets through an overloaded audio thread that holds messages back), and the processor drops a transport message older than a STOP already applied |
| `setSong` | `song` | Replace the song: rows, and the automation lanes (`song.auto`, compiled into `Engine.lanes`, played by `runAuto` while the song plays) |
| `setClick` | `on`, `level` | METRONOME: click on the beats while playing (`on`), level 0..1 (also the count-in's) |
| `setSafeLevel` | `db` | SAFE LEVEL (GLOBAL SETTINGS): the master limiter's ceiling `db` lower and a loudness stage under it (0 = off) |
| `songJump` | `row` | While the song plays: go to this row at the next bar line |
| `setChain` | `orders` | FX ROUTING per track: an index into `chainOrders(type)` (-1 = `chainDefault`), `Instrument.setChain` |
| `setGlideCurve` | `curve` | GLIDE CURVE (index into `GLIDE_CURVES`): the shape of every patch glide (`glideShape`) |
| `setAutoFill` | `steps`, `tracks` | JAM AUTO-FILL: master steps of fill before a waiting switch lands (0 = off), and which tracks fill; not in SONG |
| `trigger` | `channel`, `note`, `velocity`, `slideFrom?` | Play a note now (`slideFrom` = legato from a held note) |
| `recordNote` | `channel`, `note`, `velocity`, `accent`, `slide?`, `chord?` | Live recording: play now, write to the nearest step (answers `recordedNote` / `recordedChord`) |
| `recordLock` | `channel`, `id`, `value` | Live recording: lock a sound param on the step playing now (answers `recordedLock`) |
| `ping` | `id` | Round-trip probe |

Worklet -> main:
| type | fields | meaning |
|---|---|---|
| `ready` | `sampleRate`, `engine?` | Processor constructed; `engine` = `rust` (the WebAssembly engine is up) or `none` (WebAssembly could not start: no sound, the page says NO WEBASSEMBLY: NO SOUND) |
| `status` | `peakL`, `peakR`, `frame`, `playing`, `steps[8]`, `patterns[8]`, `next[8]`, `nextMs[8]`, `barPhase`, `barSteps`, `songRow`, `songBar`, `load`, `countIn`, `tamed` | ~30 Hz: meters, COUNT-IN beats left, the FX returns the guard tamed since the last report (bit k = FX k + 1), playhead and playing pattern per track, each track's next step and ms until it (the panel moves the lights on time between reports, `App.headStep`), position in the bar (`barSteps` = the time signature's bar in 16ths), DSP load (time in `process()` / audio time) |
| `pong` | `id` | Answer to `ping` |
| `engineReset` | — | The output went non-finite, or the engine panicked: the block was muted and a fresh engine started (at most once a second); main resends `loadProject` + `transport` and shows ENGINE RESTARTED. (The host re-fetches the worklet file with `cache: 'reload'` before loading it, since its name is stable across builds.) |
| `recordedNote` | `channel`, `pattern`, `index`, `note`, `velocity`, `accent`, `gate`, `slide`, `start?` | A live-recorded note was written (sent again with its length on release; `start` = it replaced the step's notes) |
| `recordedChord` | `channel`, `pattern`, `index`, `note`, `gate` | PAD / PLUCK: a note played with the recorded one joined its step (`Step.extra`, one step long; sent again with its own length on release) |
| `recordedLock` | `channel`, `pattern`, `index`, `id`, `value` | A recorded lock was written |

The worklet decides where recorded events land because only it knows the exact play position. A note
recorded just before a step is written to that step and its trigger there is skipped once, so it
doesn't sound twice.

No SharedArrayBuffer (static hosting can't set COOP/COEP headers); everything is `postMessage`.

## Project model and storage

The types in `src/engine/project.ts` (`Project`, `ChannelState`, `Pattern`, `Step`, `Patch`, `Song`)
are the reference, with a doc comment on every field; they are not repeated here. Key points:
- `PROJECT_VERSION` is the stored format's version (67 now).
- A pattern being edited keeps its patch in the channel's `sounds` / `trims` / `presets`; the other
  patterns keep theirs in `Pattern.patch`. Read and write through `patchOf` / `setPatchOf` / `editPattern`.
- `sounds` hold resulting values; `trims` hold the SOUND page offsets on top of TIMBRE / INTENSITY
  (`instruments/trims.ts`), so a TIMBRE change keeps them.
- `buses[3]`: each FX bus's settings by `BUS_PARAMS` id (TYPE stored as an index into that bus's list).

Every save and load goes through `src/engine/projectFile.ts`: a compact stored format (only steps with
notes) and a forgiving reader (missing or out-of-range values take defaults, unknown parameters are
dropped, notes are never lost). It reads formats from `OLDEST_EXACT` (40) on exactly; a later format
change adds its migration there, named after the version. An older save still loads its notes, mix and
FX, its sounds as stored (`isOldFormat`; LOAD warns). The v1-v39 migrations were retired in October
2026 (`docs/HISTORY.md`).

`storage/projects.ts` keeps 64 slots behind the `ProjectStore` interface, as text in a key-value store
(`storage/kv.ts`): per slot id a saved copy `groovebox.proj.<id>` and a working copy
`groovebox.work.<id>`, the index `groovebox.projects`, the open id `groovebox.open`. In a browser the
store is localStorage. In the Android app (`storage/native.ts`, native `ProjectFilesPlugin`) it is one
file per key in the app's own storage (`files/projects/<key URL-encoded>`, written to a `.tmp` and
renamed), read into memory by `initProjectStorage` before the app starts (`main.ts`, top-level await)
and written through in order. Every start imports the WebView's localStorage slots, if any, as a
backup import would (newer wins), and removes them from localStorage once every file write succeeded
(none skipped for want of a slot). A build installed over the last keeps the files (same key,
`versionCode` = the CI run number).

**Backups** (`storage/backup.ts`, MENU > PROJECT BACKUP, `storage/backupFile.ts`): one JSON file
`{format: 'grooveaccess-backup', version: 1, exportedAt, projects: [{slot, id, name, savedAt, project,
work?}]}` (stored format). Import merges: a project already here is replaced only by a newer save; a new
one takes its own slot if free, else the first free one. Files go out / in through Android's file picker
in the app, the `downloads` capability in the Artifact, a download / file chooser elsewhere.

**Cloud slots:** `storage/slotSync.ts` (claude.ai Artifact only, via `claude.use('db')`): collection
`slots`, one document per slot (`slot-01` … `slot-64`) holding `{id, name, savedAt, project}` (stored
format) or a delete marker `{id, deleted: true, deletedAt}`. `planSync(local, cloud, base)` is the pure
merge (unit-tested); `groovebox.sync` keeps each slot's id at the last sync so a replace or delete made
on this device is told apart from one made elsewhere. The working project's single mirror
(`projects/current`) is `cloud.ts`.

## Sequencer

(The Sequencer, Instruments and Buses sections describe the Rust engine, `native/src`; names are
as they were in the TypeScript engine it was ported from, in snake_case there.)

A master 16th-note clock (swing lengthens even steps and shortens odd ones; swing pairs restart each
bar) drives all tracks. Each track keeps its own position and loops at its pattern length (polymeter).
`Engine.process` splits each block at step boundaries (and renders in chunks of up to 64 frames) so
notes start on the exact sample. `Engine.stepChannel` runs a track's step: double time twice per master
step (the second via the sub-step timers `subAt` / `subLeft` / `subPos`), half time on even master steps,
triplet time three steps per beat.

**Time signature and STEPS:** `METERS` give each 16-step bar four groups and how many steps of each
group play; `stepPlays(meter, speed, index, flip)` = the meter's steps, minus the 4th of each group in
triplet time, inverted where `Step.flip` is set. The engine keeps `stepOn` per step slot and walks only
playing steps (`nextOn`, `walkOn` for live recording), so dark steps take no time. Bars are
`meterLength(meter)` master 16ths from `barOrigin`; a TIME SIG change while playing waits for the bar
line (`pendingMeter`). Pattern switches land on bar lines: where the track's loop starts, or for a track
whose loop drifts against the bar (`offGrid`) at the next one, restarting it. Whole-bar LFO rates scale
with the bar.

**Parameter locks:** each step can lock any knob (`Step.locks`: automation.ts keys, the track's own
sound params by their bare id; set in STEP EDIT or by live recording). The engine keeps each step's
locks (`stepLockSrc`) and builds lanes per track pattern (`patLanes`, rebuilt after a message changed
them: `flushPatLanes`); `runPatAuto` plays them each chunk at the track's position (step + the part
of it played), gliding from lock to lock (choice knobs jump), holding after the last, letting go
before the first and when the loop starts again (sound params over the base, `lockApplied`; the
rest as the SONG's lanes do). A SONG lane holding the same knob wins.

**Pattern patches:** `patchValue` per pattern. `selectPattern` glides from the current patch to the
next pattern's between the prime and the switch (`startGlide` / `stepPatchGlides` per block, shaped by
GLIDE CURVE, `glideShape`; coarse params switch at the landing). SONG: each clip start (`SongRow.entry`,
compiled by `setEdges` into `edgeOn` / `edgeGlideStart` / `edgeGlideEnd` / `edgeFill` / `edgeFillStart`,
positions in strip cells from the clip's first step, a reach back limited to where the lane last
changed) is checked every step by `runSongEdges` (`songCell`: the cell last played; a jump or a new
start counts afresh): a GLIDE START before the clip glides while the old pattern plays (`glideWait`),
one on or after it lets the clip come in with the old sound (`heldEntry`, set by `enterRow`) until
then; a song jump glides over the rest of the bar (`glideToRow`).

**Fills:** `fillPat` = the pattern whose steps the track's sequencer reads instead of its own
(`seqPattern`: `stepChannel`, the step rate, `runPatAuto`; the status reports it, `heardPattern`); the
sound is untouched. `startFill` positions it so its first step comes where the fill ends. SONG: a
clip's FILL starts from `runSongEdges` (from an empty bar it is a pickup: `songOff` cleared) and runs
over other tracks' row lines into its clip (`enterRow`). JAM AUTO-FILL (`planFill`): a filling track's
switch lands on an exact step (`landAt`), the fill from `fillAt`; A-H during a fill keeps its landing
(the playing pattern again = that pattern restarts there).

**Dynamics:** ghost / normal / accent = velocity 0.45 / 0.8 / 1.0, scaled per track by ACC/GHOST
(`dynVelocity`). Each track's output passes a 12 dB low-pass whose cutoff is set per hit from the
velocity (`hitToneCutoff`), so softer hits are also darker; it glides to a new hit's cutoff over 3 ms.

**Notes, gates, chords:** the engine expands each note through the track's chord and NOTES
(`chords.ts`), tagging voices with the root so they release together; PAD and PLUCK steps can also carry their
own notes (`Step.extra`). A sequenced note releases when the step `gate` steps later starts; its last
step is held for the track's TRIM (`gateAt`, sample-accurate). Live notes release on `release`.
PAD / PLUCK notes (`registry.playsChords`; no RING / SLIDE / ARP) are held each by its own length (`Step.gate` / `Step.extraGate`) in a per-track list (`holdNote` / `holdSteps` / `holdAt`, each its own voice group), so later notes don't cut them. RING holds a note until the next hit or REST on the track (drums: long decay; the next hit chokes it). A REST step cuts everything sounding on its track (`Engine.cutTrack` -> `Instrument.cut`, a 3 ms fade), ties and releases included.
SLIDE holds the note through to the next and glides into it, its envelope running on (to SUSTAIN), not restarted. Drum ROLL runs (`startRollRun`) spread
hits evenly from the first ROLL step's start to the last's end at the sound's ROLL RATE (a note value at the tempo, 1/4 ... 1/64, whatever the pattern speed; only the hits starting inside the run), velocity
ramping across the run.

## Instruments

`src/instruments/registry.ts` maps a track type (`kick` `snare` `hat` `perc` `bass` `pad` `lead`
`pluck`) to its class, `ParamSpec[]`, SOUND page `layout` and ALT `funcLayout` (16 slots each),
default live knobs, output `gain` and presets. Each channel preallocates one instance of every type.
`ParamSpec.options` marks discrete choices (stored as an index) and `coarse` marks settings that only
switch (never glide, never on a relative live knob).

- **Drum** (`native/src/instruments/drum.rs`): layers TONE / body (oscillator + exponential pitch sweep), CLICK (filtered
  transient), METAL (six inharmonic oscillators: square bank, ring-mod pairs or FM, blended with noise),
  summed into tanh DRIVE, CRUSH (sample-rate reduction on a fractional clock + bit reduction) and OUT
  GAIN. Each type uses two elements (`DrumVoice.balance`); PERC adds the metal tuned between them
  (`relative`). The played note retunes the pitched layers. RING adds the type's fixed extension
  (`ringExtra`). A retrigger fades the old hit's last output over 3 ms.
- **Synth** (`native/src/instruments/synth.rs`): up to 6 voices (oldest stolen; `voices` limits it; `voice: 1` = mono
  BASS / LEAD: two voices, a new note starting on one while the last fades on the other), two polyBLEP oscillators with SHAPE (sine -> triangle -> saw -> square), detune, unison, sine
  sub, per-voice SVF low-pass with its own envelope, an FM envelope (`fmattack` / `fmdecay`: the FM
  index of every algorithm swings with it), ADSR per oscillator (`envlink` = one for both: BASS,
  PLUCK, LEAD), DRIVE / CRUSH / OUT GAIN, per-note pitch effects (LEAD: delayed VIBRATO and BEND,
  `notePitch`, ramped per block). SHAPE 0-3 = sine, triangle, saw, square; past 3 (BASS) the square
  narrows to a pulse (`pulse`). `algo` 0 (BASS, PLUCK, LEAD): an FM pair (BASS, LEAD: the FM RATIO knob
  `fmpair` picks a root-locked carrier : modulator from `FM_PAIRS`; BODY keeps a sine on the note under
  it, FM COMP its level). `algo` 1 (no type now): a sine modulator with DX7-style feedback
  phase-modulating three carriers (1 / RATIO 2 / RATIO 3; `dx7Index` level curve). `algo` 2 (PAD): two
  stacks (carrier 1 under FM RATIO + FEEDBACK; a carrier at RATIO 2 under RATIO 3, mixed in by CARRIERS; INTENSITY sets CARRIERS and FM LVL; no CRUSH), DC blocker at 8 Hz.
  the PAD runs its LOW CUT (`Instrument.post`); BASS ducks from KICK hits
  (`Instrument.duck`). The engine's ARP (`arp` / `arprate` / `arpoct`) is still there, but no type
  lists those params now.

**Macros** (`macros.ts`): each type defines five anchor sounds and an INTENSITY excite list.
`macroSound(kind, timbre, intensity)` blends the two neighbouring anchors on each parameter's own curve
(log for frequencies / times), snaps FM ratios (`RATIO_SNAP`, `RATIO_LADDER`), then applies INTENSITY
(below 0.5 towards each excite param's floor, above x high, some through a knee). The UI adds the trims
(`trims.ts`) and sends the result as `setSound`.

**Live knobs:** registry `LIVE_MACROS` (several params per knob) or single params; relative, applied
in the engine (`setOffset`), clamped at each parameter's limits. Absolute ones (CUTOFF, choices, mixer,
LFO, and the FX ids from `fx/buses.ts` `FX_LIVE`) set the value itself (`setMix`, `setLfo`, `setBus` ...).

## Buses and master

Two `FxBus`es (defined in `fx/buses.ts`, run by `native/src/fx/bus.rs`). Every track is on one of them
(`ChannelState.bus`) and has a level into each of its bus's four slots (`lvl1`-`lvl4`): the engine
(`render_chunk`) mixes the track, after VOLUME / PAN, into each slot's own input (`BusIn`), so a track
can feed one effect without the others.
- **Free slots** (FX 1 slots 2-3, FX 2 slots 1-4; ids `s<n>_vol` / `_type` / `_a` / `_b`): VOLUME (the
  return level, smoothed; at 0 it fades for 0.15 s and is then skipped, starting clean when turned up)
  over TYPE, then two controls. TYPE picks from the whole bank (`FX_BANK`: TUBE, FUZZ, BIT, CHORUS,
  FLANGER, PHASER, TAPE, SWEEP, REVERSE, PING-PONG, DUB TAPE, SLAPBACK, ROOM, PLATE, SPRING, HALL), so a
  bus may hold four of a kind; each slot keeps one unit of every family ready (`Slot.units`), so a
  change fades the slot out for 15 ms, loads the other unit, resets and fades back in, allocating
  nothing. The controls are stored as knob positions and read in the loaded family's scale
  (`FX_FAMILIES` / `specs::FX_FAMILY_SPECS`); the UI shows them in those units (`busKnob`) and puts a
  new family's controls on its defaults.
- **FX 1** (the drum processor): FILTER first: one cutoff per block for the whole kit (`FxBus.begin`,
  called by `Engine.finish_kit` once every FX 1 track is in: `djCutoff`, LP left / HP right / OFF
  centre, skipped and reset while off; ENV raises or lowers it from a peak follower on the tracks
  summed by their FLT MIX, ENV REL its fall), applied on a filter of each track's own
  (`filter_track`; RESO; a filter still ringing keeps its silent track running), by the track's FILTER MIX
  (`lvl4`, dry to filtered); then COMP in parallel by its COMP MIX (`lvl1`: that much of the track
  into the `Compressor`, the rest straight out; RATIO 1:1 = off) and slots 2-3 by `lvl2` / `lvl3`.
- **FX 2** (the synths' multi FX): the track goes straight out and into each slot by its level (the
  LFO's SEND MOD moves the levels that are up); the returns pass the built-in TONE (LOW CUT / HI CUT,
  12 dB SVFs, and DUCK under a peak follower on what the tracks send at their highest level, the
  `SIDE` input; no knobs: `tone_...` stay in the project). `FxBus.kick` (from `Engine.kickHit`) would
  pump a TONE set to follow the KICK; no bus does now.
- Units (`native/src/fx/units.rs`, each writing its wet signal into a scratch buffer): `ModFx`
  (CHORUS, ENSEMBLE, FLANGER, PHASER; RATE in Hz), `DelayFx` (STEREO, PING-PONG, TAPE, DUB TAPE, SWEEP,
  REVERSE, SLAPBACK; RATE = `FX_DELAY_TIMES`, tempo-synced, FEEDBACK up to 1.1 into tanh), `VerbFx`
  (Freeverb combs stretched by SIZE (fractional while moving, whole samples at rest): ROOM, HALL,
  PLATE (diffused input); EARLY (a tap line), SHIMMER (octave-up feedback), SPRING (dispersion
  loop)), `DriveFx` (TUBE, FUZZ, BIT). ENSEMBLE, STEREO, EARLY and SHIMMER are the PAD's / PLUCK's
  own; the bank leaves them out.
- A send with nothing in or out for 5 s is skipped altogether.

Each track has its own MID CUT (`TrackCut`: 18 dB peaking cut at the sound's MID FREQ, after the
instrument's DRIVE and onboard FX).

The master runs MASTER (x sqrt2 to undo the centre pan law) and the `Limiter` (look-ahead peak limiter,
-1 dBFS ceiling, 1.5 ms look-ahead = `Engine.latency`, 80 ms release; clean below the ceiling).

**LFO** (`lfo.ts`, `native/src/lfo.rs`): one per track (v99, `ChannelState.lfo`, engine `TrackLfo`),
on one clock in 16th steps (reset on PLAY), phase-locked to the song; per chunk it fills a buffer of
values per track whose LFO is on (rate, shape + MORPH, PHASE, RETRIG from the track's last note,
SMOOTH, FADE IN, POLARITY = upside down, CTR LOCK = `Lock`: from the run's start until it next crosses
the centre, then 0). VOL, PAN and SEND MOD act per sample; FM MOD calls `setFmMod` once per chunk;
PITCH and FILTER MOD call `setPitchMod` / `setFilterMod` once per chunk, except with RETRIG NOTE on a
synth, where each voice runs its own copy (`NoteLfo` / `NoteRun`, started at its note-on, evaluated per
64-sample block: pitch ramped across the block, cutoff per block).

## UI

`Panel` (a ControlSurface) emits button ids `mode:record|play|design|song`, `ch1..8`, `mute1..8`,
`solo1..8`, `dpage0..2`, `fx1..4` (4 = LFO), `savepattern`, `saveproject`, `reset`, `patA..H`, `mmaster` `mtempo` `mlvl1`-`mlvl4` (the knobs above the knob panel), the function
row (`ring`, `slide`, `dyn:accent`, `dyn:ghost`, `len`, `steppage`, `clear`, `copy`, `oct-`, `oct+`,
`cur-`, `cur+`, `rest`), `step1..16`, `play`, `func`; knobs `k1..k16` (k1-k8 top row, k9-k16 bottom;
module n = k(n) over k(n+8)) and master knobs `mtempo`, `mmaster`. Knobs send absolute values (0-127,
270°); `ControlEvent` also has `encoder` (relative detents) for hardware, which the mouse wheel uses.

`App` maps events onto the project and the engine: each knob resolves to a `KnobTarget` for the current
mode / page / bus (`computeTargets`), and it builds the screen view-models (`views.ts`: live view,
design view, song view, project menu). `PixelScreen` records each frame's drawing and only redraws when
it changed, with text from cached glyph canvases. On portrait screens `Panel.fit` rotates the panel 90°
and `orientation.ts` keeps knob drags in panel coordinates. Audio starts on the first touch / click / key
(browsers require a gesture); until then the footer says TOUCH FOR SOUND. `wake.ts` keeps the screen on
while playing (or always, KEEP SCREEN ON): the Screen Wake Lock, or where it is refused (the Artifact's
frame may not ask for it) a 2 KB muted looping video out of sight (`awake.mp4`, inlined by `vite.config.ts`).

## Parameters

Each instrument / effect exposes `ParamSpec[]` (`id`, `name`, `min`, `max`, `defaultValue`, `unit`,
`curve`: linear / exp / square / power). Controls emit normalised 0..1; `toValue` / `toNorm` convert.
Engine-side changes go through one-pole `Smoother`s.

## Audio-thread rules

No allocation in `process()` or per block, no logging, no blocking, denormal-prone state snapped to
zero, status object reused. The worklet is bundled by Vite (`?worker&url`, IIFE) into one
self-contained script, the WebAssembly engine inside it as base64 (decoded and compiled synchronously
in the processor's constructor; output and audio read from buffers the module owns and reuses, so a
block with nothing to report allocates nothing). A non-finite output mutes the block and restarts the engine (`engineReset`).

## Deployment

`.github/workflows/deploy.yml` runs tests, `npm run unused` and the build, and publishes `dist/` to the
`gh-pages` branch (GitHub Pages is not switched on for the repo, so that site is not live). Vite uses
`base: './'` so the build works from any sub-path. The app people use is the claude.ai Artifact. `npm run build:artifact` builds the single-file
claude.ai Artifact (`dist-artifact/`). `public/sw.js` is a network-first service worker (installable,
offline fallback).
