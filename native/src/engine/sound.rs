//! The engine's sound side: automation lanes (song and pattern locks), live offsets, the
//! instruments' parameters, per-pattern patches and their glides, the mixer, the LFO, the
//! buses and the master.

use serde_json::Value;

use super::json::*;
use super::tables::*;
use super::*;
use crate::dsp::silent;
use crate::js;
use crate::params::{to_norm, to_value};

impl Engine {
    // ------------------------------------------------------------------ lanes

    pub(super) fn make_lane(&self, key: &str, points: &[(f64, f64)]) -> Option<Lane> {
        let (kind, index, id) = parse_auto_key(key)?;
        if points.is_empty() {
            return None;
        }
        let spec = match kind {
            AutoKind::M => find_spec(&specs::MIX_PARAMS, id),
            AutoKind::B => match index {
                0 => find_spec(&specs::BUS0_PARAMS, id),
                1 => find_spec(&specs::BUS1_PARAMS, id),
                _ => None,
            },
            AutoKind::L => find_spec(&specs::LFO_PARAMS, id),
            AutoKind::A => find_spec(&specs::ARP_PARAMS, id),
            _ => None,
        };
        Some(Lane {
            key: key.to_string(),
            kind,
            index,
            id: id.to_string(),
            pos: points.iter().map(|p| p.0).collect(),
            val: points.iter().map(|p| p.1).collect(),
            spec,
            active: false,
            last: f64::NAN,
            inst: None,
            slot: -1,
            links: Vec::new(),
        })
    }

    pub(super) fn flush_pat_lanes(&mut self) {
        self.pat_dirty = false;
        for k in 0..PAT_SLOTS {
            if self.pat_lanes_dirty[k] == 0 {
                continue;
            }
            self.pat_lanes_dirty[k] = 0;
            let ch = k / NUM_PATTERNS;
            let mut old = std::mem::take(&mut self.pat_lanes[k]);
            for lane in old.iter_mut() {
                if lane.active {
                    self.release_pat_lane(lane);
                }
            }
            let mut points: Vec<(String, Vec<(f64, f64)>)> = Vec::new();
            for i in 0..MAX_STEPS {
                let Some(src) = &self.step_lock_src[k * MAX_STEPS + i] else { continue };
                for (id, v) in src {
                    let key = if id.contains(':') { id.clone() } else { format!("s:{ch}:{id}") };
                    match points.iter_mut().find(|(k2, _)| *k2 == key) {
                        Some(e) => e.1.push((i as f64, *v)),
                        None => points.push((key, vec![(i as f64, *v)])),
                    }
                }
            }
            let mut lanes = Vec::new();
            for (key, pts) in &points {
                if let Some(l) = self.make_lane(key, pts) {
                    lanes.push(l);
                }
            }
            self.pat_lanes[k] = lanes;
        }
    }

    pub(super) fn run_pat_auto(&mut self) {
        for ch in 0..NC {
            let pat = self.seq_pattern(ch);
            if self.lane_pat[ch] as i32 != pat as i32 {
                self.release_pat_lanes(ch);
                self.lane_pat[ch] = pat as i8;
            }
            let k = ch * NUM_PATTERNS + pat;
            if self.pat_lanes[k].is_empty() {
                continue;
            }
            let mut lanes = std::mem::take(&mut self.pat_lanes[k]);
            let idx = self.current_step[ch];
            if idx < 0 || self.song_off[ch] != 0 || self.current[ch].is_none() {
                for lane in lanes.iter_mut() {
                    if lane.active {
                        self.release_pat_lane(lane);
                    }
                }
                self.pat_lanes[k] = lanes;
                continue;
            }
            let p = idx as f64 + (self.chan_elapsed[ch] / self.chan_len[ch]).min(1.0);
            for lane in lanes.iter_mut() {
                if let Some(&si) = self.song_lane_by_key.get(&lane.key) {
                    if self.lanes[si].active {
                        lane.active = false;
                        continue;
                    }
                }
                let spec = if lane.kind == AutoKind::S { self.lane_spec(lane) } else { lane.spec };
                if lane.kind == AutoKind::S && spec.is_none() {
                    continue;
                }
                let v = value_at(&lane.pos, &lane.val, p, spec);
                if v.is_nan() {
                    if lane.active {
                        self.release_pat_lane(lane);
                    }
                    continue;
                }
                if lane.active && v == lane.last && !(lane.kind == AutoKind::S && self.auto_stale[lane.index] != 0) {
                    continue;
                }
                lane.active = true;
                lane.last = v;
                self.apply_pat_lane(lane, v);
            }
            self.pat_lanes[k] = lanes;
        }
    }

    fn apply_pat_lane(&mut self, lane: &Lane, v: f64) {
        if lane.kind != AutoKind::S {
            self.apply_lane(lane, v);
            return;
        }
        let ch = lane.index;
        let params = params_of(self.current[ch]);
        let slot = lane.slot as usize;
        let x = self.with_offset(ch, slot, v);
        self.apply_param(ch, params[slot].id, x);
        self.lock_applied[ch * LOCK_SLOTS + slot] = 1;
        for &k in &lane.links {
            let x = self.with_offset(ch, k, v);
            self.apply_param(ch, params[k].id, x);
            self.lock_applied[ch * LOCK_SLOTS + k] = 1;
        }
    }

    fn release_pat_lane(&mut self, lane: &mut Lane) {
        if lane.kind != AutoKind::S {
            self.release_lane(lane);
            return;
        }
        lane.active = false;
        lane.last = f64::NAN;
        let ch = lane.index;
        if self.current[ch].is_none() || self.lane_spec(lane).is_none() {
            return;
        }
        self.unlock_slot(ch, lane.slot as usize);
        for &k in &lane.links {
            self.unlock_slot(ch, k);
        }
    }

    /// A sound slot sent again as it stands (its value, LIVE push and LFO DEST).
    fn reapply_slot(&mut self, ch: usize, k: usize) {
        let params = params_of(self.current[ch]);
        if k >= params.len() || k >= LOCK_SLOTS {
            return;
        }
        let x = self.with_offset(ch, k, self.base_value[ch * LOCK_SLOTS + k] as f64);
        self.apply_param(ch, params[k].id, x);
    }

    fn unlock_slot(&mut self, ch: usize, k: usize) {
        self.lock_applied[ch * LOCK_SLOTS + k] = 0;
        let params = params_of(self.current[ch]);
        let x = self.with_offset(ch, k, self.base_value[ch * LOCK_SLOTS + k] as f64);
        self.apply_param(ch, params[k].id, x);
    }

    pub(super) fn release_pat_lanes(&mut self, ch: usize) {
        let pat = self.lane_pat[ch];
        if pat < 0 {
            return;
        }
        let k = ch * NUM_PATTERNS + pat as usize;
        let mut lanes = std::mem::take(&mut self.pat_lanes[k]);
        for lane in lanes.iter_mut() {
            if lane.active {
                self.release_pat_lane(lane);
            }
        }
        self.pat_lanes[k] = lanes;
        self.lane_pat[ch] = -1;
    }

    /// A sound parameter to the instrument; MID FREQ goes to the track's MID CUT.
    pub(super) fn apply_param(&mut self, ch: usize, id: &str, value: f64) {
        if id == "midfreq" {
            self.cuts[ch].set_freq(value);
        } else if let Some(i) = self.inst(ch) {
            i.set_param(id, value);
        }
    }

    fn move_tone(&mut self, ch: usize, n: f64) {
        let to = self.tone_target[ch] as f64;
        let now = self.tone_now[ch] as f64;
        let k = 1.0 - (-n / (TONE_SMOOTH * self.sample_rate)).exp();
        let mut fc = now * (to / now).powf(k);
        if (fc - to).abs() < to * 0.002 {
            fc = to;
        }
        self.tone_now[ch] = fc as f32;
        let sr = self.sample_rate;
        self.tone_l[ch].setup(fc, 0.0, sr);
        self.tone_r[ch].setup(fc, 0.0, sr);
    }

    pub(super) fn run_auto(&mut self) {
        let g = self.global_step - 1.0;
        let step = (1.0 - self.frames_to_step / self.last_step_frames).max(0.0).min(1.0);
        let bar = self.row_start[self.song_row as usize] + self.song_bar.max(0);
        let p = (bar * CELLS_PER_BAR) as f64 + self.cell_of[self.bar_pos(g) as usize] as f64 + step;
        let mut lanes = std::mem::take(&mut self.lanes);
        for lane in lanes.iter_mut() {
            let spec = if lane.kind == AutoKind::S { self.lane_spec(lane) } else { lane.spec };
            if lane.kind == AutoKind::S && spec.is_none() {
                continue;
            }
            let v = value_at(&lane.pos, &lane.val, p, spec);
            if v.is_nan() {
                if lane.active {
                    self.release_lane(lane);
                }
                continue;
            }
            if lane.active && v == lane.last && !(lane.kind == AutoKind::S && self.auto_stale[lane.index] != 0) {
                continue;
            }
            lane.active = true;
            lane.last = v;
            self.apply_lane(lane, v);
        }
        self.lanes = lanes;
        self.auto_stale = [0; NC];
        self.auto_snap = false;
    }

    /// A sound lane's slot on the track's instrument now (None = it has none).
    fn lane_spec(&self, lane: &mut Lane) -> Option<&'static Spec> {
        let kind = self.current.get(lane.index).copied().flatten()?;
        if lane.inst != Some(kind) {
            lane.inst = Some(kind);
            lane.slot = slot_of(Some(kind), &lane.id);
            lane.links = specs::linked_params(kind, &lane.id)
                .iter()
                .map(|id| slot_of(Some(kind), id))
                .filter(|&s| s >= 0)
                .map(|s| s as usize)
                .collect();
        }
        if lane.slot >= 0 {
            Some(&specs::kind_params(kind)[lane.slot as usize])
        } else {
            None
        }
    }

    fn apply_lane(&mut self, lane: &Lane, v: f64) {
        self.auto_applying = true;
        let i = lane.index;
        match lane.kind {
            AutoKind::S => {
                let params = params_of(self.current[i]);
                self.set_sound(i, &lane.id, v, lane.slot);
                for &s in &lane.links {
                    self.set_sound(i, params[s].id, v, s as i32);
                }
            }
            AutoKind::M => {
                if i < NC {
                    self.set_mix(i, &lane.id, v);
                    if self.auto_snap {
                        match lane.id.as_str() {
                            "volume" => self.volume[i].set_immediate(v),
                            "pan" => self.pan[i].set_immediate(v),
                            id => {
                                if let Some(k) = level_slot(id) {
                                    let v = self.heard_level(i, k);
                                    self.fx_level[i][k].set_immediate(v);
                                }
                            }
                        }
                    }
                }
            }
            AutoKind::O => {
                if i < NC {
                    self.set_offset(i, &lane.id, v)
                }
            }
            AutoKind::B => self.set_bus_param(i, &lane.id, v),
            AutoKind::L => {
                if i < NC {
                    self.set_lfo(i, &lane.id, v)
                }
            }
            AutoKind::A => {
                if i < NC {
                    self.set_arp(i, &lane.id, v)
                }
            }
        }
        self.auto_applying = false;
    }

    fn release_lane(&mut self, lane: &mut Lane) {
        lane.active = false;
        lane.last = f64::NAN;
        if lane.kind == AutoKind::S {
            if self.current.get(lane.index).copied().flatten().is_none() || self.lane_spec(lane).is_none() {
                return;
            }
            let i = lane.index;
            let params = params_of(self.current[i]);
            let at = (i * NUM_PATTERNS + self.active_pattern[i] as usize) * LOCK_SLOTS;
            self.auto_applying = true;
            let v = self.patch_value[at + lane.slot as usize] as f64;
            self.set_sound(i, &lane.id, v, lane.slot);
            for &s in &lane.links {
                let v = self.patch_value[at + s] as f64;
                self.set_sound(i, params[s].id, v, s as i32);
            }
            self.auto_applying = false;
            return;
        }
        let base = self.auto_base.get(&lane.key).copied();
        let v = base.unwrap_or(if lane.kind == AutoKind::O { 0.0 } else { lane.spec.map_or(0.0, |s| s.default) });
        self.apply_lane(lane, v);
    }

    pub(super) fn release_lanes(&mut self) {
        let mut lanes = std::mem::take(&mut self.lanes);
        for lane in lanes.iter_mut() {
            if lane.active {
                self.release_lane(lane);
            }
        }
        self.lanes = lanes;
    }

    pub(super) fn set_bus_param(&mut self, k: usize, id: &str, value: f64) {
        if !self.auto_applying {
            self.set_base(format_args!("b:{k}:{id}"), value);
        }
        if let Some(b) = self.buses.get_mut(k) {
            b.set_param(id, value);
        }
    }

    // ------------------------------------------------------------------ live offsets

    /// A slot's value with the relative LIVE knobs' push added (clamped to its range).
    pub(super) fn with_offset(&self, ch: usize, slot: usize, value: f64) -> f64 {
        let mut off = self.offset_norm[ch * LOCK_SLOTS + slot];
        if self.lfo_dest_slot[ch] == slot as i32 {
            off += self.lfo_dest_off[ch];
        }
        if off == 0.0 {
            return value;
        }
        let spec = &params_of(self.current[ch])[slot];
        let n = to_norm(spec, value) + off as f64;
        to_value(spec, if n < 0.0 { 0.0 } else if n > 1.0 { 1.0 } else { n })
    }

    pub(super) fn set_offset(&mut self, ch: usize, id: &str, value: f64) {
        if !self.auto_applying {
            self.set_base(format_args!("o:{ch}:{id}"), value);
        }
        {
            let offsets = &mut self.live_offsets[ch];
            if value == 0.0 {
                offsets.retain(|(k, _)| k != id);
            } else {
                let v = value.min(1.0).max(-1.0);
                match offsets.iter_mut().find(|(k, _)| k == id) {
                    Some(e) => e.1 = v,
                    None => offsets.push((id.to_string(), v)),
                }
            }
        }
        let Some(kind) = self.current[ch] else { return };
        let params = specs::kind_params(kind);
        let base = ch * LOCK_SLOTS;
        let n = params.len().min(LOCK_SLOTS);
        for k in 0..n {
            self.prev_offset[k] = self.offset_norm[base + k];
        }
        self.offset_norm[base..base + LOCK_SLOTS].fill(0.0);
        for oi in 0..self.live_offsets[ch].len() {
            let v = self.live_offsets[ch][oi].1;
            let key = &self.live_offsets[ch][oi].0;
            if !key.starts_with("macro:") {
                continue;
            }
            let Some(targets) = specs::live_macros(kind).iter().find(|m| m.0 == key).map(|m| m.1) else { continue };
            // macroAnchor: where its targets sit as set.
            let mut sum = 0.0;
            let mut cnt = 0;
            for &(tid, amount, top) in targets {
                if top {
                    continue;
                }
                let slot = slot_of(Some(kind), tid);
                if slot < 0 {
                    continue;
                }
                let nv = to_norm(&params[slot as usize], self.base_value[base + slot as usize] as f64);
                sum += if amount < 0.0 { 1.0 - nv } else { nv };
                cnt += 1;
            }
            let anchor = if cnt > 0 { sum / cnt as f64 } else { 0.5 };
            for &(tid, amount, top) in targets {
                let slot = slot_of(Some(kind), tid);
                if slot < 0 {
                    continue;
                }
                let c = if top {
                    let half = (1.0 - anchor) / 2.0;
                    if half > 0.0 && v > half { ((v - half) / half) * amount } else { 0.0 }
                } else {
                    v * amount
                };
                js::add_f32(&mut self.offset_norm[base + slot as usize], c);
            }
        }
        for k in 0..n {
            if self.offset_norm[base + k] == self.prev_offset[k] || self.lock_applied[base + k] != 0 {
                continue;
            }
            let x = self.with_offset(ch, k, self.base_value[base + k] as f64);
            self.apply_param(ch, params[k].id, x);
        }
    }

    pub(super) fn set_instrument(&mut self, ch: usize, kind: Option<SoundKind>, sound: &[(String, f64)]) {
        self.release_pat_lanes(ch);
        if self.arp_held[ch] != 0 {
            self.stop_arp(ch);
        }
        self.roll_div[ch] = 0.0;
        if let Some(i) = self.inst(ch) {
            i.note_off(-1.0);
        }
        self.clear_holds(ch);
        self.gate_steps[ch] = 0;
        self.gate_at[ch] = -1.0;
        self.current[ch] = kind;
        self.apply_chain(ch);
        self.type_gain[ch] = kind.map_or(1.0, specs::type_gain) as f32;
        self.live_offsets[ch].clear();
        self.lfo_dest_slot[ch] = -1;
        self.lfo_dest_off[ch] = 0.0;
        self.offset_norm[ch * LOCK_SLOTS..(ch + 1) * LOCK_SLOTS].fill(0.0);
        self.lock_applied[ch * LOCK_SLOTS..(ch + 1) * LOCK_SLOTS].fill(0);
        self.glide_pattern[ch] = -1;
        if kind.is_some() {
            let params = params_of(kind);
            for (slot, spec) in params.iter().enumerate() {
                let v = lookup(sound, spec.id).unwrap_or(spec.default);
                self.set_sound(ch, spec.id, v, slot as i32);
            }
            for pat in 0..NUM_PATTERNS {
                self.store_patch(ch, pat, sound);
            }
        }
    }

    // ------------------------------------------------------------------ audio

    pub(super) fn render_chunk(&mut self, out_l: &mut [f32], out_r: &mut [f32], off: usize, n: usize) {
        for k in 0..NUM_BUSES {
            for b in 0..BUS_INPUTS {
                self.bus_l[k][b][..n].fill(0.0);
                self.bus_r[k][b][..n].fill(0.0);
            }
        }
        self.kit_on = [false; NC];
        self.kit_sum_l[..n].fill(0.0);
        self.kit_sum_r[..n].fill(0.0);
        let inc = self.lfo_step_inc();
        for ch in 0..NC {
            let Some(kind) = self.current[ch] else { continue };
            if self.tone_now[ch] != self.tone_target[ch] {
                self.move_tone(ch, n as f64);
            }
            self.scratch_l[..n].fill(0.0);
            self.scratch_r[..n].fill(0.0);
            if self.lfo[ch].free {
                // FREE: its cycle in ms, whatever the tempo.
                self.lfo[ch].shape.steps = self.lfo[ch].ms * self.bpm / 15000.0;
            }
            let l = self.lfo[ch];
            let lfo = l.active() && self.lfo_on[ch] == 1;
            let lb = ch * CHUNK;
            if lfo {
                self.fill_lfo(ch, n);
            }
            let ki = kind_index(kind);
            let lb0 = self.lfo_buf[lb] as f64;
            // DEST: one of the track's sound knobs pushed by DEPTH x the LFO, once a block.
            let want = if lfo && l.dests() && (l.dest as usize) < params_of(Some(kind)).len() { l.dest } else { -1 };
            let had = self.lfo_dest_slot[ch];
            if want >= 0 || had >= 0 {
                let off = if want >= 0 { (l.depth * lb0) as f32 } else { 0.0 };
                if had >= 0 && had != want {
                    self.lfo_dest_slot[ch] = -1;
                    self.lfo_dest_off[ch] = 0.0;
                    self.reapply_slot(ch, had as usize);
                }
                if want >= 0 && (want != had || off != self.lfo_dest_off[ch]) {
                    self.lfo_dest_slot[ch] = want;
                    self.lfo_dest_off[ch] = off;
                    self.reapply_slot(ch, want as usize);
                }
            }
            {
                let inst = &mut self.insts[ch][ki];
                // RETRIG NOTE on a synth: each note runs its own copy for pitch and cutoff.
                let per_note = lfo && l.retrig && inst.is_synth() && (l.pitch > 0.0 || l.filter > 0.0);
                if per_note {
                    inst.set_note_lfo(&NoteLfo { on: true, shape: l.shape, inc, pitch: l.pitch, filter: l.filter, acc: l.acc });
                    self.note_lfo_on[ch] = 1;
                } else if self.note_lfo_on[ch] != 0 {
                    inst.set_note_lfo(&NoteLfo::default());
                    self.note_lfo_on[ch] = 0;
                }
                if lfo && !per_note && l.pitch > 0.0 {
                    inst.set_pitch_mod(l.pitch * lb0);
                    self.pitch_mod_on[ch] = 1;
                } else if self.pitch_mod_on[ch] != 0 {
                    inst.set_pitch_mod(0.0);
                    self.pitch_mod_on[ch] = 0;
                }
                if lfo && !per_note && l.filter > 0.0 {
                    inst.set_filter_mod(l.filter * lb0);
                    self.filter_mod_on[ch] = 1;
                } else if self.filter_mod_on[ch] != 0 {
                    inst.set_filter_mod(0.0);
                    self.filter_mod_on[ch] = 0;
                }
                if lfo && l.fm > 0.0 {
                    inst.set_fm_mod(l.fm * lb0);
                    self.fm_mod_on[ch] = 1;
                } else if self.fm_mod_on[ch] != 0 {
                    inst.set_fm_mod(0.0);
                    self.fm_mod_on[ch] = 0;
                }
                inst.render(&mut self.scratch_l, &mut self.scratch_r, n);
                let sl = &mut self.scratch_l[..n];
                let sr = &mut self.scratch_r[..n];
                let tl = &mut self.tone_l[ch];
                let tr = &mut self.tone_r[ch];
                if !(tl.quiet() && tr.quiet() && silent(sl, sr)) {
                    for i in 0..n {
                        tl.process(sl[i] as f64);
                        tr.process(sr[i] as f64);
                        sl[i] = tl.low as f32;
                        sr[i] = tr.low as f32;
                    }
                }
                inst.post(sl, sr);
                self.cuts[ch].process(sl, sr);
            }
            let vol_depth = if lfo { l.vol } else { 0.0 };
            let pan_depth = if lfo { l.pan } else { 0.0 };
            let send_depth = if lfo { l.send } else { 0.0 };
            let tg = self.type_gain[ch] as f64;
            let bus = self.bus_of[ch] as usize;
            let vol = &mut self.volume[ch];
            let pan = &mut self.pan[ch];
            let levels = &mut self.fx_level[ch];
            // (A track on FX 1 whose filter still rings is run on, silent as it is.)
            if silent(&self.scratch_l[..n], &self.scratch_r[..n]) && !(bus == 0 && self.buses[0].ringing(ch)) {
                vol.advance(n as u32);
                pan.advance(n as u32);
                for s in levels.iter_mut() {
                    s.advance(n as u32);
                }
                continue;
            }
            // The track at its VOLUME and PAN.
            let ml = &mut self.mix_l;
            let mr = &mut self.mix_r;
            if vol_depth == 0.0 && pan_depth == 0.0 && vol.settled() && pan.settled() {
                let v = vol.value() * tg;
                let a = (pan.value() + 1.0) * 0.25 * std::f64::consts::PI;
                let cl = a.cos();
                let cr = a.sin();
                for i in 0..n {
                    ml[i] = self.scratch_l[i] as f64 * v * cl;
                    mr[i] = self.scratch_r[i] as f64 * v * cr;
                }
            } else {
                let lfo_buf = &self.lfo_buf;
                for i in 0..n {
                    let mut v = vol.next() * tg;
                    if vol_depth > 0.0 {
                        v *= 1.0 - vol_depth * (0.5 - 0.5 * lfo_buf[lb + i] as f64);
                    }
                    let mut pp = pan.next();
                    if pan_depth > 0.0 {
                        pp += pan_depth * lfo_buf[lb + i] as f64;
                        pp = if pp > 1.0 { 1.0 } else if pp < -1.0 { -1.0 } else { pp };
                    }
                    let a = (pp + 1.0) * 0.25 * std::f64::consts::PI;
                    ml[i] = self.scratch_l[i] as f64 * v * a.cos();
                    mr[i] = self.scratch_r[i] as f64 * v * a.sin();
                }
            }
            let settled = levels.iter().all(|s| s.settled());
            let [_, bus1_l] = &mut self.bus_l;
            let [_, bus1_r] = &mut self.bus_r;
            if bus == 0 {
                // FX 1: kept until every track is in (the FILTER's cutoff is the whole kit's:
                // `finish_kit`), with its FLT MIX over the block.
                let f = &mut levels[3];
                for i in 0..n {
                    let m = f.next();
                    self.kit_mix[ch][i] = m as f32;
                    self.kit_l[ch][i] = ml[i];
                    self.kit_r[ch][i] = mr[i];
                    self.kit_sum_l[i] += ml[i] * m;
                    self.kit_sum_r[i] += mr[i] * m;
                }
                self.kit_on[ch] = true;
            } else {
                // FX 2: the track straight out, and into each effect at its level (SEND MOD
                // moves the levels that are up); the side chain hears it at its highest.
                let lfo_buf = &self.lfo_buf;
                let inserts = self.buses[1].inserts();
                let mut g = [levels[0].value(), levels[1].value(), levels[2].value(), levels[3].value()];
                for i in 0..n {
                    if !settled {
                        for k in 0..SLOTS {
                            g[k] = levels[k].next();
                        }
                    }
                    let (l, r) = (ml[i], mr[i]);
                    // Straight out, less what goes through an insert (GLITCH) instead.
                    let mut through = 0.0;
                    for k in 0..SLOTS {
                        if inserts[k] {
                            through += g[k];
                        }
                    }
                    let dry = 1.0 - through.min(1.0);
                    js::add_f32(&mut out_l[off + i], l * dry);
                    js::add_f32(&mut out_r[off + i], r * dry);
                    let mut top = 0.0;
                    for k in 0..SLOTS {
                        let mut x = g[k];
                        if x <= 0.0 {
                            continue;
                        }
                        if send_depth > 0.0 {
                            x += send_depth * lfo_buf[lb + i] as f64;
                            x = if x > 1.0 { 1.0 } else if x < 0.0 { 0.0 } else { x };
                        }
                        if x > top {
                            top = x;
                        }
                        js::add_f32(&mut bus1_l[k][i], l * x);
                        js::add_f32(&mut bus1_r[k][i], r * x);
                    }
                    if top > 0.0 {
                        js::add_f32(&mut bus1_l[SIDE][i], l * top);
                        js::add_f32(&mut bus1_r[SIDE][i], r * top);
                    }
                }
            }
        }
        self.finish_kit(out_l, out_r, off, n);
        for k in 0..NUM_BUSES {
            self.buses[k].process(&mut self.bus_l[k], &mut self.bus_r[k], &mut out_l[off..off + n], &mut out_r[off..off + n], n);
        }
        self.lfo_clock += n as f64 * inc;
    }

    /// FX 1's tracks, once all are in: the FILTER (each track's own, on the one cutoff the
    /// whole kit sets, by its FLT MIX), then that much of each through COMP (the rest
    /// straight out) and into the two effects.
    fn finish_kit(&mut self, out_l: &mut [f32], out_r: &mut [f32], off: usize, n: usize) {
        self.buses[0].begin(n, &self.kit_sum_l[..n], &self.kit_sum_r[..n]);
        let filtering = self.buses[0].filtering();
        for ch in 0..NC {
            if !self.kit_on[ch] {
                continue;
            }
            if filtering {
                self.buses[0].filter_track(ch, &mut self.kit_l[ch][..n], &mut self.kit_r[ch][..n], &self.kit_mix[ch][..n]);
            }
            let inserts = self.buses[0].inserts();
            let levels = &mut self.fx_level[ch];
            let settled = levels[..3].iter().all(|s| s.settled());
            let (c0, m0, d0) = (levels[0].value(), levels[1].value(), levels[2].value());
            let [bus_l, _] = &mut self.bus_l;
            let [bus_r, _] = &mut self.bus_r;
            for i in 0..n {
                let (c, m, d) = if settled { (c0, m0, d0) } else { (levels[0].next(), levels[1].next(), levels[2].next()) };
                let (l, r) = (self.kit_l[ch][i], self.kit_r[ch][i]);
                split_mix(c, l, r, &mut bus_l[0][i], &mut bus_r[0][i], &mut out_l[off + i], &mut out_r[off + i]);
                // What goes through an insert (GLITCH, slots 2-3) instead of straight out, within
                // what COMP MIX left straight.
                let through = ((if inserts[1] { m } else { 0.0 }) + (if inserts[2] { d } else { 0.0 })).min(1.0 - c);
                if through > 0.0 {
                    js::add_f32(&mut out_l[off + i], -l * through);
                    js::add_f32(&mut out_r[off + i], -r * through);
                }
                if m > 0.0 {
                    js::add_f32(&mut bus_l[1][i], l * m);
                    js::add_f32(&mut bus_r[1][i], r * m);
                }
                if d > 0.0 {
                    js::add_f32(&mut bus_l[2][i], l * d);
                    js::add_f32(&mut bus_r[2][i], r * d);
                }
            }
        }
    }

    fn lfo_step_inc(&self) -> f64 {
        (self.bpm * 4.0) / (60.0 * self.sample_rate)
    }

    fn fill_lfo(&mut self, ch: usize, n: usize) {
        let inc = self.lfo_step_inc();
        let l = &self.lfo[ch].shape;
        let steps = l.steps;
        let t0 = if self.lfo[ch].retrig { self.lfo_clock - self.lfo_trig[ch] } else { self.lfo_clock };
        let offset = l.phase;
        let k = l.slew(inc);
        let base = ch * CHUNK;
        let mut y = self.lfo_y[ch] as f64;
        // POLARITY, and ACC MOD: accented notes move it further, GHOST notes less.
        let sign = if l.invert { -1.0 } else { 1.0 } * (1.0 + self.lfo[ch].acc * self.lfo_dyn[ch] as f64);
        for i in 0..n {
            let t = t0 + i as f64 * inc;
            let pos = t / steps + offset;
            let cycle = pos.floor();
            if cycle != self.lfo_cycle[ch] {
                self.lfo_cycle[ch] = cycle;
                self.lfo_held[ch] = self.lfo_noise.next() as f32;
            }
            let mut v = lfo_value(l.shape, pos - cycle, self.lfo_held[ch] as f64, l.morph);
            if l.lock {
                v = self.lfo_lock[ch].apply(v);
            }
            y += (v - y) * k;
            let fade = if l.fade > 0.0 { (t.max(0.0) / l.fade).min(1.0) } else { 1.0 };
            self.lfo_buf[base + i] = (sign * y * fade) as f32;
        }
        self.lfo_y[ch] = y as f32;
    }

    pub(super) fn lfo_rate_steps(&self, rate: i32) -> f64 {
        if rate < 0 || rate as usize >= LFO_STEPS.len() {
            return 4.0;
        }
        let r = rate as usize;
        if r < LFO_BAR_RATES {
            (LFO_STEPS[r] * self.bar_len as f64) / 16.0
        } else {
            LFO_STEPS[r]
        }
    }

    pub(super) fn set_lfo(&mut self, ch: usize, id: &str, value: f64) {
        if ch >= NC {
            return;
        }
        if !self.auto_applying {
            self.set_base(format_args!("l:{ch}:{id}"), value);
        }
        let l = &mut self.lfo[ch];
        match id {
            "rate" => {
                let rate = js::round(value) as i32;
                let steps = self.lfo_rate_steps(rate);
                let l = &mut self.lfo[ch];
                l.rate = rate;
                l.shape.steps = steps;
                self.lfo_cycle[ch] = -1.0;
            }
            "shape" => l.shape.shape = js::round(value) as i32,
            "morph" => l.shape.morph = value,
            "fm" => l.fm = value,
            "vol" => l.vol = value,
            "pitch" => l.pitch = value,
            "filter" => l.filter = value,
            "pan" => l.pan = value,
            "phase" => l.shape.phase = value,
            "smooth" => l.shape.smooth = value,
            "fade" => l.shape.fade = value * 16.0,
            "retrig" => l.retrig = js::round(value) == 1.0,
            "send" => l.send = value,
            "invert" => l.shape.invert = js::round(value) == 1.0,
            "lock" => l.shape.lock = js::round(value) == 1.0,
            "free" => {
                l.free = js::round(value) == 1.0;
                if !l.free {
                    let steps = self.lfo_rate_steps(self.lfo[ch].rate);
                    self.lfo[ch].shape.steps = steps;
                }
                self.lfo_cycle[ch] = -1.0;
            }
            "ms" => {
                l.ms = value.max(1.0);
                self.lfo_cycle[ch] = -1.0;
            }
            "acc" => l.acc = value,
            "dest" => l.dest = js::round(value) as i32 - 1,
            "depth" => l.depth = value,
            _ => {}
        }
    }

    pub(super) fn finish_block(&mut self, out_l: &mut [f32], out_r: &mut [f32], frames: usize) {
        for i in 0..frames {
            let g = self.master.next() * std::f64::consts::SQRT_2;
            out_l[i] = (out_l[i] as f64 * g) as f32;
            out_r[i] = (out_r[i] as f64 * g) as f32;
        }
        if self.clicked && self.click_level > 0.0 {
            let k = 0.5 * self.click_level;
            for i in 0..frames {
                let c = self.click_buf[i] as f64 * k;
                js::add_f32(&mut out_l[i], c);
                js::add_f32(&mut out_r[i], c);
            }
        }
        self.limiter.process(&mut out_l[..frames], &mut out_r[..frames]);
        let mut pl = self.peak_l;
        let mut pr = self.peak_r;
        for i in 0..frames {
            let al = (out_l[i] as f64).abs();
            let ar = (out_r[i] as f64).abs();
            if al > pl {
                pl = al;
            }
            if ar > pr {
                pr = ar;
            }
        }
        self.peak_l = pl;
        self.peak_r = pr;
        self.frame += frames as f64;
    }

    // ------------------------------------------------------------------ patches

    pub(super) fn edited_pattern(&self, ch: usize) -> usize {
        if self.pending_pattern[ch] >= 0 {
            self.pending_pattern[ch] as usize
        } else {
            self.active_pattern[ch] as usize
        }
    }

    pub(super) fn frames_ahead(&self, steps: f64) -> f64 {
        let mut f = self.frames_to_step.max(0.0);
        let mut k = 0.0;
        while k < steps {
            f += self.step_frames(self.global_step + k);
            k += 1.0;
        }
        f
    }

    fn frames_to_bar(&self) -> f64 {
        let bl = self.bar_len as f64;
        let steps = (bl - self.bar_pos(self.global_step)) % bl;
        let f = self.frames_ahead(steps);
        if f < self.step_frames(self.global_step) {
            self.frames_ahead(steps + bl)
        } else {
            f
        }
    }

    pub(super) fn store_patch(&mut self, ch: usize, pat: usize, sound: &[(String, f64)]) {
        let Some(kind) = self.current[ch] else { return };
        let params = specs::kind_params(kind);
        let base = (ch * NUM_PATTERNS + pat) * LOCK_SLOTS;
        for (k, p) in params.iter().take(LOCK_SLOTS).enumerate() {
            self.patch_value[base + k] = lookup(sound, p.id).unwrap_or(p.default) as f32;
        }
    }

    pub(super) fn set_patch_sound(&mut self, ch: usize, pat: usize, id: &str, value: f64) {
        let Some(kind) = self.current[ch] else { return };
        let slot = slot_of(Some(kind), id);
        if slot < 0 {
            if pat == self.active_pattern[ch] as usize {
                self.set_sound(ch, id, value, -1);
            }
            return;
        }
        let su = slot as usize;
        self.patch_value[(ch * NUM_PATTERNS + pat) * LOCK_SLOTS + su] = value as f32;
        let gliding = self.glide_pattern[ch];
        if gliding < 0 {
            if pat == self.active_pattern[ch] as usize {
                self.set_sound(ch, id, value, slot);
            }
        } else if pat == gliding as usize {
            let spec = &specs::kind_params(kind)[su];
            if spec.coarse || spec.options > 0 {
                if pat == self.active_pattern[ch] as usize {
                    self.set_sound(ch, id, value, slot);
                }
            } else {
                self.glide_to[ch * LOCK_SLOTS + su] = to_norm(spec, value) as f32;
            }
        }
    }

    pub(super) fn set_patch(&mut self, ch: usize, pat: usize, sound: &[(String, f64)], glide: bool) {
        if self.current[ch].is_none() {
            return;
        }
        self.store_patch(ch, pat, sound);
        let target = if self.glide_pattern[ch] >= 0 { self.glide_pattern[ch] as usize } else { self.active_pattern[ch] as usize };
        if pat != target {
            return;
        }
        if glide && self.playing {
            let left = if self.glide_pattern[ch] >= 0 { self.glide_total[ch] - self.glide_done[ch] } else { 0.0 };
            let f = left.max(self.frames_to_bar());
            self.start_glide(ch, pat, f);
        } else {
            self.glide_pattern[ch] = -1;
            self.enter_pattern(ch, pat, true);
        }
    }

    pub(super) fn select_pattern(&mut self, ch: usize, pat: usize, immediate: bool) {
        if !self.playing {
            self.pending_pattern[ch] = -1;
            self.glide_pattern[ch] = -1;
            self.enter_pattern(ch, pat, true);
            return;
        }
        let active = self.active_pattern[ch] as usize;
        if self.fill_pat[ch] >= 0 && self.pending_pattern[ch] >= 0 && self.land_at[ch] > self.global_step && !immediate {
            let left = self.land_at[ch] - self.global_step;
            self.pending_pattern[ch] = pat as i8;
            if pat != active {
                self.start_fill(ch, pat, left);
            }
            let f = if pat == active { CANCEL_PATCH_GLIDE * self.sample_rate } else { self.frames_ahead(left) };
            self.start_glide(ch, pat, f);
            return;
        }
        if pat == active {
            self.fill_at[ch] = -1.0;
            if self.pending_pattern[ch] >= 0 || self.glide_pattern[ch] >= 0 {
                self.pending_pattern[ch] = -1;
                self.start_glide(ch, pat, CANCEL_PATCH_GLIDE * self.sample_rate);
            }
            return;
        }
        if immediate {
            self.fill_pat[ch] = -1;
            self.fill_at[ch] = -1.0;
            self.pending_pattern[ch] = -1;
            self.start_glide(ch, pat, 0.0);
            self.enter_pattern(ch, pat, false);
            return;
        }
        self.pending_pattern[ch] = pat as i8;
        self.land_at[ch] = -1.0;
        let ahead = self.loop_ahead(ch);
        let f = self.frames_ahead(ahead);
        self.start_glide(ch, pat, f);
        self.plan_fill(ch, ahead);
    }

    pub(super) fn seq_pattern(&self, ch: usize) -> usize {
        if self.fill_pat[ch] >= 0 {
            self.fill_pat[ch] as usize
        } else {
            self.active_pattern[ch] as usize
        }
    }

    fn plan_fill(&mut self, ch: usize, ahead: f64) {
        self.fill_at[ch] = -1.0;
        if self.song_on || self.auto_fill_on[ch] == 0 || self.auto_fill_steps <= 0.0 || ahead <= 0.0 {
            return;
        }
        self.land_at[ch] = self.global_step + ahead;
        self.fill_at[ch] = self.global_step + ahead - ahead.min(self.auto_fill_steps);
    }

    pub(super) fn start_fill(&mut self, ch: usize, fp: usize, steps: f64) {
        if steps <= 0.0 || self.current[ch].is_none() {
            return;
        }
        let k = ch * NUM_PATTERNS + fp;
        let len = self.pattern_length[k] as usize;
        let base = k * MAX_STEPS;
        self.fill_pat[ch] = fp as i8;
        self.run_left[ch] = 0;
        self.roll_left[ch] = 0;
        self.loop_start[ch] = 0;
        let first = self.next_on(base, 0, len);
        self.position[ch] = if first < 0 {
            0
        } else {
            let back = -(js::round(steps / self.pattern_rate[k] as f64).max(1.0));
            u8w(self.walk_on(base, first, back, len) as f64)
        };
    }

    fn loop_ahead(&self, ch: usize) -> f64 {
        if self.fill_pat[ch] >= 0 && self.land_at[ch] > self.global_step {
            return self.land_at[ch] - self.global_step;
        }
        let cur = ch * NUM_PATTERNS + self.active_pattern[ch] as usize;
        let left = if self.loop_start[ch] != 0 {
            0
        } else {
            self.on_count(cur * MAX_STEPS, self.position[ch] as usize, self.pattern_length[cur] as usize)
        };
        let mut ahead = (left as f64 * self.pattern_rate[cur] as f64 - 1e-6).ceil();
        let p = self.bar_pos(self.global_step + ahead);
        if p != 0.0 {
            ahead += self.bar_len as f64 - p;
        }
        ahead
    }

    pub(super) fn switch_patterns(&mut self, channels: &[usize], pat: usize, quick: bool) {
        let channels: Vec<usize> = channels.iter().copied().filter(|&c| c < NC).collect();
        let moving: Vec<usize> = if self.playing {
            channels.iter().copied().filter(|&c| self.current[c].is_some() && pat != self.active_pattern[c] as usize).collect()
        } else {
            Vec::new()
        };
        for &ch in &channels {
            if !moving.contains(&ch) {
                self.select_pattern(ch, pat, false);
            }
        }
        if moving.is_empty() {
            return;
        }
        let mut ahead = 0.0f64;
        if quick {
            let p = self.bar_pos(self.global_step);
            ahead = if p == 0.0 { 0.0 } else { self.bar_len as f64 - p };
        } else {
            for &ch in &moving {
                ahead = ahead.max(self.loop_ahead(ch));
            }
        }
        for &ch in &moving {
            let filling = self.fill_pat[ch] >= 0;
            self.pending_pattern[ch] = pat as i8;
            self.land_at[ch] = self.global_step + ahead;
            let f = self.frames_ahead(ahead);
            self.start_glide(ch, pat, f);
            if filling {
                self.start_fill(ch, pat, ahead);
            } else {
                self.plan_fill(ch, ahead);
            }
        }
    }

    pub(super) fn land_pattern(&mut self, ch: usize) {
        let pat = self.pending_pattern[ch];
        self.pending_pattern[ch] = -1;
        self.fill_pat[ch] = -1;
        self.fill_at[ch] = -1.0;
        let snap = self.glide_pattern[ch] != pat;
        self.enter_pattern(ch, pat as usize, snap);
    }

    pub(super) fn enter_pattern(&mut self, ch: usize, pat: usize, snap: bool) {
        self.active_pattern[ch] = pat as u8;
        let Some(kind) = self.current[ch] else { return };
        let params = specs::kind_params(kind);
        let base = (ch * NUM_PATTERNS + pat) * LOCK_SLOTS;
        let n = params.len().min(LOCK_SLOTS);
        for k in 0..n {
            let spec = &params[k];
            if snap || spec.coarse || spec.options > 0 {
                let v = self.patch_value[base + k] as f64;
                self.set_sound(ch, spec.id, v, k as i32);
            }
        }
        if snap && self.glide_pattern[ch] as i32 == pat as i32 {
            self.glide_pattern[ch] = -1;
        }
    }

    pub(super) fn start_glide(&mut self, ch: usize, pat: usize, frames: f64) {
        let Some(kind) = self.current[ch] else { return };
        let params = specs::kind_params(kind);
        let base = ch * LOCK_SLOTS;
        let from = (ch * NUM_PATTERNS + pat) * LOCK_SLOTS;
        let n = params.len().min(LOCK_SLOTS);
        for k in 0..n {
            let spec = &params[k];
            self.glide_from[base + k] = to_norm(spec, self.base_value[base + k] as f64) as f32;
            self.glide_to[base + k] = to_norm(spec, self.patch_value[from + k] as f64) as f32;
        }
        self.glide_pattern[ch] = pat as i8;
        self.glide_wait[ch] = 0;
        self.glide_done[ch] = 0.0;
        self.glide_total[ch] = frames.max(MIN_PATCH_GLIDE * self.sample_rate);
    }

    pub(super) fn step_patch_glides(&mut self, frames: f64) {
        for ch in 0..NC {
            let pat = self.glide_pattern[ch];
            if pat < 0 {
                continue;
            }
            let Some(kind) = self.current[ch] else {
                self.glide_pattern[ch] = -1;
                continue;
            };
            if self.glide_done[ch] >= self.glide_total[ch] {
                if self.active_pattern[ch] as i32 == pat as i32 && self.pending_pattern[ch] < 0 {
                    self.finish_glide(ch);
                } else if self.pending_pattern[ch] != pat && self.glide_wait[ch] == 0 {
                    let a = self.active_pattern[ch] as usize;
                    self.start_glide(ch, a, CANCEL_PATCH_GLIDE * self.sample_rate);
                }
                continue;
            }
            self.glide_done[ch] += frames;
            let t = self.glide_shape((self.glide_done[ch] / self.glide_total[ch]).min(1.0));
            let params = specs::kind_params(kind);
            let base = ch * LOCK_SLOTS;
            let n = params.len().min(LOCK_SLOTS);
            for k in 0..n {
                let spec = &params[k];
                if spec.coarse || spec.options > 0 {
                    continue;
                }
                let a = self.glide_from[base + k] as f64;
                let b = self.glide_to[base + k] as f64;
                if a == b {
                    continue;
                }
                let v = to_value(spec, a + (b - a) * t);
                self.base_value[base + k] = v as f32;
                if self.lock_applied[base + k] == 0 {
                    let x = self.with_offset(ch, k, v);
                    self.apply_param(ch, spec.id, x);
                }
            }
        }
    }

    fn glide_shape(&self, t: f64) -> f64 {
        match self.glide_curve {
            1 => t * t,
            2 => 1.0 - (1.0 - t) * (1.0 - t),
            3 => t * t * (3.0 - 2.0 * t),
            _ => t,
        }
    }

    pub(super) fn finish_glide(&mut self, ch: usize) {
        self.glide_pattern[ch] = -1;
        self.glide_wait[ch] = 0;
        let a = self.active_pattern[ch] as usize;
        self.enter_pattern(ch, a, true);
    }

    pub(super) fn apply_pending_rates(&mut self, moving: bool) {
        if !self.rate_pending {
            return;
        }
        self.rate_pending = false;
        for k in 0..PAT_SLOTS {
            let rate = self.pending_rate[k];
            if rate == 0.0 {
                continue;
            }
            self.pending_rate[k] = 0.0;
            let ch = k / NUM_PATTERNS;
            let old = self.pattern_rate[k] as f64;
            self.pattern_rate[k] = rate as f32;
            self.refresh_on(k);
            if !moving || old == rate || k != ch * NUM_PATTERNS + self.seq_pattern(ch) {
                continue;
            }
            let len = self.pattern_length[k] as usize;
            let pos = js::round((self.position[ch] as f64 * slots_per_bar(rate)) / slots_per_bar(old)) % len as f64;
            let at = self.next_on(k * MAX_STEPS, pos as i32, len);
            self.position[ch] = if at < 0 { 0 } else { at as u8 };
            self.loop_start[ch] = (self.position[ch] == 0) as u8;
        }
    }

    pub(super) fn apply_pending_notes(&mut self) {
        if !self.notes_pending {
            return;
        }
        self.notes_pending = false;
        for k in 0..PAT_SLOTS {
            let Some(next) = self.pending_notes[k].take() else { continue };
            let ch = k / NUM_PATTERNS;
            let pat = k % NUM_PATTERNS;
            self.pattern_length[k] = u8w(next.length.min(MAX_STEPS as f64).max(1.0));
            self.pattern_rate[k] = next.speed as f32;
            for i in 0..MAX_STEPS.min(next.steps.len()) {
                self.write_step(ch, pat, i, &next.steps[i]);
            }
            self.refresh_on(k);
        }
    }

    pub(super) fn set_sound(&mut self, ch: usize, id: &str, value: f64, known_slot: i32) {
        if self.current[ch].is_none() {
            return;
        }
        if !self.auto_applying {
            self.auto_stale[ch] = 1;
        }
        let slot = if known_slot >= 0 { known_slot } else { slot_of(self.current[ch], id) };
        if slot >= 0 {
            self.base_value[ch * LOCK_SLOTS + slot as usize] = value as f32;
        }
        let x = if slot >= 0 { self.with_offset(ch, slot as usize, value) } else { value };
        self.apply_param(ch, id, x);
        if id == "rolldiv" {
            let r = js::round(value);
            self.roll_div[ch] = if r >= 0.0 && (r as usize) < ROLL_HITS.len() { ROLL_HITS[r as usize] } else { 1.0 };
        }
    }

    pub(super) fn set_arp(&mut self, ch: usize, id: &str, value: f64) {
        if !self.auto_applying {
            self.set_base(format_args!("a:{ch}:{id}"), value);
        }
        let v = js::round(value).max(0.0);
        match id {
            "on" => self.arp_on[ch] = (v > 0.0) as u8,
            "mode" => self.arp_set[ch] = u8w(v),
            "rate" => self.arp_steps[ch] = (if (v as usize) < ARP_STEPS.len() { ARP_STEPS[v as usize] } else { 1.0 }) as f32,
            "oct" => self.arp_oct[ch] = u8w((v + 1.0).min(3.0)),
            "gate" => self.arp_gate[ch] = (value / 100.0).clamp(0.05, 1.0) as f32,
            "accent" => self.arp_accent[ch] = u8w(v.min(8.0)),
            "src" => self.arp_src[ch] = u8w(v.min(NUM_PATTERNS as f64)),
            "root" => self.arp_base[ch] = v.min(127.0) as f32,
            "latch" => {
                self.arp_latch[ch] = (v > 0.0) as u8;
                if v <= 0.0 && self.arp_held[ch] != 0 {
                    self.stop_arp(ch);
                }
            }
            "steps" => self.arp_mask[ch] = v.min(65535.0) as u16,
            _ => {}
        }
        // A SOURCE pattern plays whatever MODE says (MODE steps through the chord).
        self.arp_mode[ch] = if self.arp_on[ch] == 0 { 0 } else if self.arp_src[ch] > 0 { self.arp_set[ch].max(1) } else { self.arp_set[ch] };
        if self.arp_mode[ch] == 0 && self.arp_held[ch] != 0 {
            self.stop_arp(ch);
        }
    }

    pub(super) fn write_step(&mut self, ch: usize, pattern: usize, index: usize, step: &Value) {
        if index >= MAX_STEPS || pattern >= NUM_PATTERNS {
            return;
        }
        let s = (ch * NUM_PATTERNS + pattern) * MAX_STEPS + index;
        let active = truthy(step, "active");
        self.step_active[s] = active as u8;
        self.step_note[s] = num_or(step, "note", f64::NAN) as f32;
        self.step_vel[s] = num_or(step, "velocity", f64::NAN) as f32;
        self.step_accent[s] = truthy(step, "accent") as u8;
        self.step_ring[s] = truthy(step, "ring") as u8;
        self.step_rest[s] = (truthy(step, "rest") && !active) as u8;
        self.step_slide[s] = (truthy(step, "slide") && active) as u8;
        let gate_raw = num(step, "gate");
        let gate = match gate_raw {
            Some(g) if g != 0.0 && !g.is_nan() => g,
            _ => 1.0,
        };
        self.step_gate[s] = u8w(js::round(gate).min(MAX_STEPS as f64).max(1.0));
        self.step_flip[s] = truthy(step, "flip") as u8;
        let rate = self.pattern_rate[ch * NUM_PATTERNS + pattern];
        let on = (meter_plays(self.meter, index) && !(rate > 1.0 && rate < 2.0 && index % 4 == 3)) as u8;
        self.step_on[s] = on ^ self.step_flip[s];
        let extras = arr(step.get("extra"));
        let has_extra = active && truthy(step, "extra");
        let extra = if has_extra { extras.len().min(STEP_NOTES - 1) } else { 0 };
        self.step_extra_n[s] = extra as u8;
        let gates = arr(step.get("extraGate"));
        for k in 0..extra {
            self.step_extra[s * (STEP_NOTES - 1) + k] = extras[k].as_f64().unwrap_or(f64::NAN) as f32;
            let g = gates.get(k).and_then(Value::as_f64).unwrap_or(gate_raw.unwrap_or(f64::NAN));
            self.step_extra_gate[s * (STEP_NOTES - 1) + k] = i16w(jmax(1.0, js::round(g)));
        }
        let had = self.step_lock_src[s].is_some();
        let locks = record(step.get("locks"));
        let locks = if locks.is_empty() { None } else { Some(locks) };
        let has = locks.is_some();
        self.step_lock_src[s] = locks;
        if had || has {
            self.lock_changed(ch, pattern);
        }
    }

    pub(super) fn lock_changed(&mut self, ch: usize, pattern: usize) {
        self.pat_lanes_dirty[ch * NUM_PATTERNS + pattern] = 1;
        self.pat_dirty = true;
    }

    pub(super) fn set_mix(&mut self, ch: usize, id: &str, value: f64) {
        if !self.auto_applying {
            self.set_base(format_args!("m:{ch}:{id}"), value);
        }
        match id {
            "lvl1" | "lvl2" | "lvl3" | "lvl4" => {
                if let Some(k) = level_slot(id) {
                    self.fx_lvl[ch][k] = value.clamp(0.0, 1.0);
                    let v = self.heard_level(ch, k);
                    self.fx_level[ch][k].set_target(v);
                }
                return;
            }
            "fxmute" => {
                // A tap on a TRACK FX knob: those sends muted, their levels kept (fades as a turn would).
                self.fx_mute[ch] = (value.max(0.0) as u8) & 15;
                for k in 0..SLOTS {
                    let v = self.heard_level(ch, k);
                    self.fx_level[ch][k].set_target(v);
                }
                return;
            }
            "dyn" => {
                self.dyn_depth[ch] = (value / 100.0) as f32;
                return;
            }
            "gate" => {
                self.gate_length[ch] = value;
                return;
            }
            "ring" => {
                for i in self.insts[ch].iter_mut() {
                    i.set_ring_length(value);
                }
                return;
            }
            "cut" => {
                self.cuts[ch].set_amount(value);
                return;
            }
            "volume" => self.volume_value[ch] = value as f32,
            "pan" => self.pan[ch].set_target(value),
            _ => self.muted[ch] = (value > 0.0) as u8,
        }
        let v = self.volume_value[ch] as f64;
        self.volume[ch].set_target(v);
    }
}

impl Engine {
    /// Track ch's level into slot k as heard: 0 while that send is muted.
    pub(super) fn heard_level(&self, ch: usize, k: usize) -> f64 {
        if self.fx_mute[ch] & (1 << k) != 0 { 0.0 } else { self.fx_lvl[ch][k] }
    }
}

/// A track's level id ("lvl1" ... "lvl4") as its slot, 0-3.
pub(super) fn level_slot(id: &str) -> Option<usize> {
    match id {
        "lvl1" => Some(0),
        "lvl2" => Some(1),
        "lvl3" => Some(2),
        "lvl4" => Some(3),
        _ => None,
    }
}

/// COMP MIX: `a` of the sample into FX 1's compressor, the rest straight out (all or none
/// adds the sample whole).
#[inline]
fn split_mix(a: f64, l: f64, r: f64, fl: &mut f32, fr: &mut f32, ol: &mut f32, or: &mut f32) {
    if a >= 1.0 {
        js::add_f32(fl, l);
        js::add_f32(fr, r);
    } else if a <= 0.0 {
        js::add_f32(ol, l);
        js::add_f32(or, r);
    } else {
        js::add_f32(fl, l * a);
        js::add_f32(fr, r * a);
        js::add_f32(ol, l * (1.0 - a));
        js::add_f32(or, r * (1.0 - a));
    }
}
