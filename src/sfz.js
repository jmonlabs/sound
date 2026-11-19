/**
 * SFZ instruments: recordings played the way their author mapped them.
 *
 * A SoundFont played by spessasynth shapes a whole MIDI channel at once: one
 * expression fader, one pitch wheel per track. Here every note is its own
 * voice — a recording, an envelope, a fader — so each note of a chord can
 * swell and bend on its own, and a short note can be a different recording
 * from a long one (a real staccato rather than a sustain cut short).
 *
 * The instrument is built from Web Audio nodes in Tone's context, and plugs
 * into the host like a Tone.js instrument (connect, triggerAttack,
 * triggerRelease…), with the voice hooks the host calls between attack and
 * release (shape, bend). What an SFZ file says is read by sfz-parse.js; what
 * a region does with a note — which recording, how loud, how it starts and
 * ends — is worked out by `voicePlan`, which touches no audio.
 *
 * Opcodes read: the key and velocity ranges, crossfades, round robins
 * (seq_length, seq_position), random choice (lorand, hirand), key switches
 * (sw_*, sw_previous), release triggers, legato triggers (first, legato), choke groups
 * (group, off_by, off_mode, off_time), tuning,
 * volume, pan, velocity tracking, the amplitude envelope (ampeg_*, with
 * velocity), delays and offsets, loops (from the file or the opcodes), the
 * pitch LFO, the filter, the three-band EQ, and controllers (set_ccN, and
 * gain, volume, delay, offset and tune by controller).
 */

import { parseSfz, readAiff, readWav, sfzIncludes } from "./sfz-parse.js";
import { dspresetToSfz } from "./dspreset.js";

/** Each recording, by URL, read once for every context: see `recording`. */
const recordings = new Map();

/** Recordings as audio buffers, per audio context: context → Map(url → AudioBuffer). */
const buffers = new WeakMap();

/** Notes shorter than this, in seconds, play the staccato file when there is one. */
const STACCATO_UNDER = 0.3;

/**
 * Seconds over which a loop's end fades into what precedes its start, when
 * the file says nothing (`loop_crossfade`): a loop point is rarely a perfect
 * splice, and without this some recordings click every time round.
 */
const LOOP_CROSSFADE = 0.02;

/** A release ends this far below the level it started from (-60 dB). */
const RELEASE_FLOOR = 0.001;

/**
 * Fetch an SFZ file and every file it includes. A Decent Sampler preset
 * (`.dspreset`) is read as SFZ on the way (see dspreset.js), its groups on at
 * load, or the one named `group`.
 *
 * @param {string} url
 * @param {{group?: string}} [options]
 * @returns {Promise<{url: string, control: Object, regions: Array<Object>}>}
 *   each region's `sample` resolved to a URL
 */
/**
 * Regions without the recordings to avoid (a recording much duller than its
 * neighbours, say): the keys they played go to the nearest remaining region
 * of the same kind (same trigger, same velocity layer, not a legato
 * transition), which stretches its key range to cover them.
 *
 * @param {Array<Object>} regions
 * @param {Array<string>} avoid - recording paths, as the file writes them
 */
export function avoidRecordings(regions, avoid = []) {
  if (!avoid?.length) return regions;
  const out = regions.filter((r) => !avoid.includes(r.sample));
  // the nearest recording of the same group, playing the same way: another group may use the same
  // recordings for something else (a marcato's accent over its held note)
  const kind = (r) => `${r.group_index ?? 0}|${r.trigger ?? "attack"}|${r.lovel ?? 1}|${r.hivel ?? 127}|${r.sw_previous ?? ""}|${r.seq_position ?? ""}|${r.lorand ?? ""}`;
  for (const gone of regions.filter((r) => avoid.includes(r.sample) && r.sw_previous === undefined)) {
    const same = out.filter((r) => kind(r) === kind(gone) && r.sw_previous === undefined);
    if (!same.length) continue;
    const centre = gone.pitch_keycenter ?? 60;
    const nearest = same.reduce((a, b) => (Math.abs((b.pitch_keycenter ?? 60) - centre) < Math.abs((a.pitch_keycenter ?? 60) - centre) ? b : a));
    nearest.lokey = Math.min(nearest.lokey ?? 0, gone.lokey ?? 0);
    nearest.hikey = Math.max(nearest.hikey ?? 127, gone.hikey ?? 127);
  }
  return out;
}

/**
 * Regions moved on the keyboard by `semitones`, their sound unchanged: for a
 * preset that numbers its keys an octave or two away from the notes its
 * recordings play (Bass Dean 5 puts its low B, B0, on key 47).
 *
 * @param {Array} regions
 * @param {number} [semitones]
 */
export function shiftKeys(regions, semitones = 0) {
  if (!semitones) return regions;
  for (const r of regions) {
    for (const key of ["lokey", "hikey", "pitch_keycenter", "key"]) if (typeof r[key] === "number") r[key] += semitones;
  }
  return regions;
}

export async function loadSfzFile(url, { group, knobs, tuning, gain, avoid, keyShift } = {}) {
  const absolute = new URL(url, globalThis.location?.href ?? "file:///").href;
  const texts = {};
  const fetchText = async (fileUrl) => {
    const response = await fetch(fileUrl);
    if (!response.ok) throw new Error(`Could not load the SFZ file ${fileUrl} (${response.status})`);
    return response.text();
  };
  const isPreset = /\.dspreset$/i.test(new URL(absolute).pathname);
  const main = isPreset ? dspresetToSfz(await fetchText(absolute), { group, knobs }) : await fetchText(absolute);
  const pending = sfzIncludes(main);
  while (pending.length) {
    const path = pending.shift();
    if (path in texts) continue;
    texts[path] = await fetchText(new URL(samplePath(path), absolute).href);
    pending.push(...sfzIncludes(texts[path]));
  }
  const parsed = parseSfz(main, { include: (path) => texts[path] });
  const control = parsed.control;
  const regions = shiftKeys(avoidRecordings(parsed.regions, avoid), keyShift);
  // Tables by recording (see tools/calibrate.js), a URL or the table: cents to tune it, dB to level it.
  const table = async (value) => (typeof value === "string" ? (await fetch(new URL(value, globalThis.location?.href ?? "file:///").href)).json() : (value ?? {}));
  const corrections = await table(tuning);
  const gains = await table(gain);
  for (const region of regions) {
    if (region.sample && corrections[region.sample]) region.tune = (region.tune ?? 0) + corrections[region.sample];
    if (region.sample && gains[region.sample]) region.volume = (region.volume ?? 0) + gains[region.sample];
    if (region.sample) region.sample = new URL(samplePath(region.sample), absolute).href;
  }
  return { url: absolute, control, regions: regions.filter((r) => r.sample && !r.sample.startsWith("*")) };
}

/** A relative path as a URL path: `#` and spaces are part of file names. */
function samplePath(path) {
  return path.split("/").map((part) => (part === ".." || part === "." ? part : encodeURIComponent(part))).join("/");
}

/**
 * A recording, fetched once: a WAV or an AIFF as its samples and loop (see
 * readWav, readAiff),
 * anything else (FLAC, Ogg) as bytes for the browser to decode.
 */
function recording(url) {
  if (!recordings.has(url)) {
    recordings.set(url, fetch(url).then(async (response) => {
      if (!response.ok) throw new Error(`Could not load the recording ${url} (${response.status})`);
      const bytes = await response.arrayBuffer();
      const wav = readWav(bytes) ?? readAiff(bytes);
      if (!wav) return { bytes, loop: null };
      if (wav.loop) crossfadeLoop(wav, LOOP_CROSSFADE);
      return wav;
    }));
  }
  return recordings.get(url);
}

/**
 * Blend the end of a loop into the audio just before its start, so that
 * coming round from the end to the start is seamless: the last frame of the
 * loop becomes the frame that precedes its first. Equal power, since the two
 * are different moments of the same sound rather than the same wave.
 */
export function crossfadeLoop({ channels, sampleRate, loop }, seconds) {
  const length = Math.min(Math.round(seconds * sampleRate), loop.start, Math.floor((loop.end - loop.start) / 2));
  if (length < 2) return;
  for (const samples of channels) {
    for (let i = 0; i < length; i++) {
      const w = (i + 1) / length; // reaches 1 on the loop's last frame
      const at = loop.end - length + 1 + i;
      samples[at] = samples[at] * Math.cos(w * Math.PI / 2) + samples[loop.start - length + i] * Math.sin(w * Math.PI / 2);
    }
  }
}

/** A recording as an audio buffer of a context, at the recording's own rate. */
function bufferIn(context, url) {
  if (!buffers.has(context)) buffers.set(context, new Map());
  const made = buffers.get(context);
  if (!made.has(url)) {
    made.set(url, recording(url).then((file) => {
      // decodeAudioData takes the bytes it is given: each context decodes a copy.
      if (!file.channels) return context.decodeAudioData(file.bytes.slice(0));
      const buffer = context.createBuffer(file.channels.length, file.channels[0].length, file.sampleRate);
      file.channels.forEach((samples, c) => buffer.copyToChannel(samples, c));
      return buffer;
    }));
  }
  return made.get(url);
}

/**
 * Whether a region answers a note, and how much (a crossfade may play it
 * partly).
 *
 * @param {Object} region
 * @param {Object} note
 * @param {number} note.key - MIDI key
 * @param {number} note.velocity - 1 to 127
 * @param {string} note.trigger - "attack" or "release"
 * @param {boolean} [note.legato=false] - another note is still sounding (or
 *   ends as this one starts): `trigger=legato` regions answer, not
 *   `trigger=first` ones
 * @param {number} note.random - 0 to 1, the same for every region of a note
 * @param {number} note.round - how many times this key has been played before
 * @param {number|null} note.keyswitch - the last key switch pressed
 * @param {Object} [note.controllers] - controller number → 0..127, for
 *   regions that play only within a controller's range (loccN, hiccN)
 * @param {number|null} [note.previous] - the key played before this one, for
 *   `sw_previous`
 * @returns {number} the region's share of the note, 0 when it is silent
 */
export function regionWeight(region, { key, velocity, trigger, legato = false, random, round, keyswitch, controllers = {}, previous = null }) {
  if (key < (region.lokey ?? 0) || key > (region.hikey ?? 127)) return 0;
  // `sw_previous`: only after that key (a recorded transition from one note to the next).
  if (typeof region.sw_previous === "number" && trigger !== "release" && previous !== region.sw_previous) return 0;
  if (velocity < (region.lovel ?? 1) || velocity > (region.hivel ?? 127)) return 0;
  if (!answersTrigger(region.trigger ?? "attack", trigger, legato)) return 0;
  if (random < (region.lorand ?? 0) || random >= (region.hirand ?? 1.0001)) return 0;
  if (region.seq_length > 1 && (round % region.seq_length) + 1 !== (region.seq_position ?? 1)) return 0;
  if (typeof region.sw_last === "number" && keyswitch !== null && keyswitch !== region.sw_last) return 0;
  for (const [opcode, bound] of Object.entries(region)) {
    const range = /^(lo|hi)cc(\d+)$/.exec(opcode);
    if (!range) continue;
    const value = controllers[range[2]] ?? 0;
    if (range[1] === "lo" ? value < bound : value > bound) return 0;
  }
  const byVelocity = crossfade(velocity, region.xfin_lovel, region.xfin_hivel, region.xfout_lovel, region.xfout_hivel, region.xf_velcurve);
  const byKey = crossfade(key, region.xfin_lokey, region.xfin_hikey, region.xfout_lokey, region.xfout_hikey, region.xf_keycurve);
  return byVelocity * byKey;
}

/**
 * The regions some of `notes` can play, so a large instrument loads only the
 * recordings a track needs: a piano line in the treble has no use for the
 * bass strings, and a soft line none for the loudest layers.
 *
 * A region is kept when one of the notes falls in its key range and, for an
 * attack region, plays at a velocity in its velocity range, give or take
 * `margin`; a release region needs only the key. Everything else a region
 * answers to (round robin, random, key switches, controllers) is decided while
 * the piece plays, so those regions are all kept.
 *
 * @param {Array<Object>} regions - A file's regions
 * @param {Array<Object>} notes - JMON notes: `pitch` a MIDI number or a list
 *   of them (a chord), `velocity` 0..1, `tuning` or `microtuning` in semitones
 * @param {number} [margin=2] - velocity steps (1..127) allowed either side
 * @returns {Array<Object>} the regions to load, in their order
 */
export function regionsForNotes(regions, notes, margin = 2) {
  const velocities = new Map(); // key -> velocities (1..127) it is played at
  for (const note of notes) {
    const tuning = note.tuning ?? note.microtuning ?? 0;
    const velocity = Math.max(1, Math.min(127, Math.round((note.velocity || 0.8) * 127)));
    for (const pitch of [].concat(note.pitch)) {
      if (pitch === null || pitch === undefined) continue; // a rest
      if (typeof pitch !== "number") return regions; // a note name: keep everything rather than guess
      const key = Math.round(pitch + tuning);
      if (!velocities.has(key)) velocities.set(key, []);
      velocities.get(key).push(velocity);
    }
  }
  return regions.filter((region) => {
    const low = region.lokey ?? 0;
    const high = region.hikey ?? 127;
    for (const [key, played] of velocities) {
      if (key < low || key > high) continue;
      if (region.trigger === "release" || region.trigger === "release_key") return true;
      const soft = (region.lovel ?? 1) - margin;
      const loud = (region.hivel ?? 127) + margin;
      if (played.some((velocity) => velocity >= soft && velocity <= loud)) return true;
    }
    return false;
  });
}

/** Whether a region's `trigger` answers a note starting or ending. */
function answersTrigger(regionTrigger, trigger, legato) {
  if (trigger === "release") return regionTrigger === "release";
  if (regionTrigger === "first") return !legato;
  if (regionTrigger === "legato") return legato;
  return regionTrigger === "attack";
}

/** A fade in over [inLow, inHigh] and out over [outLow, outHigh], equal power unless "gain". */
function crossfade(value, inLow, inHigh, outLow, outHigh, curve = "power") {
  let share = 1;
  if (inHigh !== undefined && value < inHigh) {
    share *= Math.max(0, (value - (inLow ?? 0)) / Math.max(1, inHigh - (inLow ?? 0)));
  }
  if (outLow !== undefined && value > outLow) {
    share *= Math.max(0, ((outHigh ?? 127) - value) / Math.max(1, (outHigh ?? 127) - outLow));
  }
  return curve === "gain" ? share : Math.sqrt(share);
}

/**
 * The value a controller-driven opcode adds: `gain_cc1=34` adds 34 × cc1/127.
 * SFZ spells them `gain_cc1`, `gain_oncc1` and, for the envelope,
 * `ampeg_attackcc1`.
 */
function byControllers(region, names, controllers) {
  let total = 0;
  for (const [opcode, amount] of Object.entries(region)) {
    const match = /^(.+?)_?(?:on)?cc(\d+)$/.exec(opcode);
    if (!match || !names.includes(match[1]) || typeof amount !== "number") continue;
    const position = (controllers[match[2]] ?? 0) / 127;
    // Curve 1 is bipolar: the middle of the controller is no change, so a
    // tuning knob at rest (64) leaves the pitch alone. A curve of the file's
    // own (`<curve>`, 128 points) gives the share at each controller value.
    const curve = region[`${match[1]}_curvecc${match[2]}`];
    const shaped = Array.isArray(curve) ? curve[Math.max(0, Math.min(127, Math.round(position * 127)))] : null;
    total += amount * (shaped ?? (curve === 1 ? position * 2 - 1 : position));
  }
  return total;
}

/**
 * What the controllers do to a sounding voice, and keep doing while it
 * sounds: its gain (`gain_ccN`, `volume_ccN`), its share of a crossfade
 * between layers (`xfin_loccN`…, the mod wheel moving from a soft recording
 * to a loud one), and its brightness (`cutoff_ccN`, cents).
 *
 * @param {Object} region
 * @param {Object} controllers - controller number → 0..127
 * @returns {{gain: number, cutoffCents: number}}
 */
export function controlPlan(region, controllers) {
  let share = 1;
  const numbers = new Set();
  for (const opcode of Object.keys(region)) {
    const match = /^xf(?:in|out)_(?:lo|hi)cc(\d+)$/.exec(opcode);
    if (match) numbers.add(match[1]);
  }
  for (const n of numbers) {
    share *= crossfade(controllers[n] ?? 0, region[`xfin_locc${n}`], region[`xfin_hicc${n}`],
      region[`xfout_locc${n}`], region[`xfout_hicc${n}`], region.xf_cccurve);
  }
  const decibels = byControllers(region, ["gain", "volume"], controllers);
  // `amplitude_onccN` (percent) scales the level by the controller, on its
  // curve (`amplitude_curveccN`): a volume knob, as Salamander's CC7 is.
  const amplitude = amplitudeByControllers(region, controllers);
  return {
    gain: share * amplitude * 10 ** (decibels / 20),
    cutoffCents: byControllers(region, ["cutoff"], controllers),
    eqGains: [1, 2, 3].map((band) => (region[`eq${band}_gain`] ?? 0) + byControllers(region, [`eq${band}_gain`], controllers)),
  };
}

/**
 * The SFZ built-in curves (`*_curveccN=0…6`), 0 to 1 for a controller at 0 to 1:
 * linear, bipolar, inverted, inverted bipolar, x², √x, √(1−x). A file's own
 * curve (`<curve>`) is a list of 128 values.
 */
function onCurve(curve, position) {
  if (Array.isArray(curve)) return curve[Math.max(0, Math.min(127, Math.round(position * 127)))];
  switch (curve) {
    case 1: return position * 2 - 1;
    case 2: return 1 - position;
    case 3: return 1 - position * 2;
    case 4: return position * position;
    case 5: return Math.sqrt(position);
    case 6: return Math.sqrt(1 - position);
    default: return position;
  }
}

/** The level the controllers give a region (`amplitude_onccN`: percent, times its curve), each multiplying. */
export function amplitudeByControllers(region, controllers) {
  let factor = 1;
  for (const [opcode, amount] of Object.entries(region)) {
    const match = /^amplitude_(?:on)?cc(\d+)$/.exec(opcode);
    if (!match || typeof amount !== "number") continue;
    factor *= Math.max(0, (amount / 100) * onCurve(region[`amplitude_curvecc${match[1]}`], (controllers[match[1]] ?? 0) / 127));
  }
  return factor;
}

/** Whether a controller moves this EQ band's gain. */
function eqMoves(region, band) {
  return Object.keys(region).some((opcode) => new RegExp(`^eq${band}_gain_(?:on)?cc\\d+$`).test(opcode));
}

/**
 * What a region does with a note, in numbers: no audio is touched, so this is
 * where the SFZ's meaning lives, and what the tests read. The controllers
 * count as they are when the note starts; what they keep doing to it is
 * controlPlan's.
 *
 * @param {Object} region
 * @param {Object} note
 * @param {number} note.key
 * @param {number} note.velocity - 1 to 127
 * @param {number} note.weight - from regionWeight
 * @param {Object} note.controllers - controller number → 0..127
 * @param {() => number} note.random - uniform in [0, 1)
 * @param {Object} [note.envelope] - the track's own envelope, overriding the
 *   region's: `{ attack, hold, decay, sustain, release }`, seconds, and
 *   sustain as a proportion
 * @param {number} [note.volume=0] - the track's own volume, dB
 */
export function voicePlan(region, { key, velocity, weight, controllers, random, envelope = {}, volume = 0 }) {
  const byVelocity = (opcode) => (region[`ampeg_vel2${opcode}`] ?? 0) * (velocity / 127)
    + byControllers(region, [`ampeg_${opcode}`], controllers);
  const spread = (opcode) => (region[opcode] ?? 0) * (random() * 2 - 1);

  const semitones = (key - (region.pitch_keycenter ?? 60)) * ((region.pitch_keytrack ?? 100) / 100) + (region.transpose ?? 0);
  const cents = (region.tune ?? 0) + spread("pitch_random") + byControllers(region, ["tune", "pitch"], controllers);

  const veltrack = (region.amp_veltrack ?? 100) / 100;
  const velocityDb = velocity > 0 ? veltrack * 40 * Math.log10(velocity / 127) : -Infinity;
  // The controllers' part of the gain is the voice's control gain (see
  // controlPlan), which follows them while the note sounds.
  const decibels = (region.volume ?? 0) + (region.gain ?? 0) + volume + velocityDb + spread("amp_random");
  const amplitude = (region.amplitude ?? 100) / 100;

  const seconds = (value) => Math.max(0, value);
  return {
    sample: region.sample,
    rate: 2 ** (semitones / 12),
    cents,
    gain: weight * amplitude * 10 ** (decibels / 20),
    pan: (region.pan ?? 0) / 100,
    delay: seconds((region.delay ?? 0) + (region.delay_random ?? 0) * random() + byControllers(region, ["delay"], controllers)),
    offset: seconds((region.offset ?? 0) + (region.offset_random ?? 0) * random() + byControllers(region, ["offset"], controllers)),
    loopMode: region.loop_mode ?? null,
    loopStart: region.loop_start ?? null,
    loopEnd: region.loop_end ?? null,
    group: region.group ?? 0,
    offBy: region.off_by ?? null,
    offMode: region.off_mode ?? "fast",
    offTime: region.off_time ?? 0.006,
    envelope: {
      delay: seconds(envelope.delay ?? (region.ampeg_delay ?? 0) + byVelocity("delay")),
      attack: seconds(envelope.attack ?? (region.ampeg_attack ?? 0) + byVelocity("attack")),
      hold: seconds(envelope.hold ?? (region.ampeg_hold ?? 0) + byVelocity("hold")),
      decay: seconds(envelope.decay ?? (region.ampeg_decay ?? 0) + byVelocity("decay")),
      sustain: Math.min(1, seconds(envelope.sustain ?? ((region.ampeg_sustain ?? 100) + byVelocity("sustain")) / 100)),
      release: Math.max(0.005, envelope.release ?? (region.ampeg_release ?? 0) + byVelocity("release")),
    },
    vibrato: region.pitchlfo_depth
      ? {
        rate: region.pitchlfo_freq ?? 5,
        cents: region.pitchlfo_depth,
        delay: region.pitchlfo_delay ?? 0,
        fade: region.pitchlfo_fade ?? 0,
      }
      : null,
    filter: filterPlan(region, key, velocity),
    eq: [1, 2, 3]
      .map((band) => ({
        band,
        frequency: region[`eq${band}_freq`] ?? [50, 500, 5000][band - 1],
        octaves: region[`eq${band}_bw`] ?? 1,
        gain: (region[`eq${band}_gain`] ?? 0) + byControllers(region, [`eq${band}_gain`], controllers),
        moves: eqMoves(region, band),
      }))
      .filter((band) => band.gain !== 0 || band.moves),
    loopCrossfade: region.loop_crossfade ?? null,
  };
}

const FILTER_TYPES = {
  lpf_1p: "lowpass", lpf_2p: "lowpass", lpf_4p: "lowpass", lpf_6p: "lowpass",
  hpf_1p: "highpass", hpf_2p: "highpass", hpf_4p: "highpass", hpf_6p: "highpass",
  bpf_1p: "bandpass", bpf_2p: "bandpass", brf_1p: "notch", brf_2p: "notch",
};

function filterPlan(region, key, velocity) {
  if (region.cutoff === undefined) return null;
  const cents = (region.fil_veltrack ?? 0) * (velocity / 127)
    + (key - (region.fil_keycenter ?? 60)) * (region.fil_keytrack ?? 0);
  return {
    type: FILTER_TYPES[region.fil_type ?? "lpf_2p"] ?? "lowpass",
    frequency: Math.min(20000, region.cutoff * 2 ** (cents / 1200)),
    // resonance is in dB; a biquad's Q is a ratio.
    Q: 10 ** ((region.resonance ?? 0) / 20) * Math.SQRT1_2,
    // `lpf_1p`, `hpf_1p`: one pole, 6 dB an octave, much gentler than a biquad's 12. Played as such
    // when no controller moves the cutoff (a one-pole filter's cutoff cannot be automated).
    onePole: /^[lh]pf_1p$/.test(region.fil_type ?? "") && !Object.keys(region).some((k) => /^cutoff_(?:on)?cc\d+$/.test(k)),
  };
}

/** A one-pole filter's coefficients (feedforward, feedback) at `frequency`, for an IIRFilterNode. */
export function onePole(type, frequency, sampleRate) {
  const a = Math.exp((-2 * Math.PI * Math.min(frequency, sampleRate / 2.2)) / sampleRate);
  return type === "highpass" ? { feedforward: [(1 + a) / 2, -(1 + a) / 2], feedback: [1, -a] } : { feedforward: [1 - a], feedback: [1, -a] };
}

/**
 * The amplitude envelope's level, `t` seconds after the voice starts: linear
 * attack, hold, then an exponential approach to the sustain level.
 */
export function envelopeLevel({ delay, attack, hold, decay, sustain }, t) {
  if (t < delay) return 0;
  const sinceStart = t - delay;
  if (sinceStart < attack) return sinceStart / attack;
  const sinceHold = sinceStart - attack - hold;
  if (sinceHold < 0) return 1;
  if (decay === 0) return sustain;
  return sustain + (1 - sustain) * Math.exp(-sinceHold / (decay / 5));
}

/** The playback rate that raises a pitch by `cents`. */
function centsRatio(cents) {
  return 2 ** (cents / 1200);
}

/** The controllers that move a voice while it sounds (see controlPlan). */
function controlledBy(region) {
  const numbers = new Set();
  for (const opcode of Object.keys(region)) {
    const match = /^(?:gain|volume|cutoff|amplitude|eq\d_gain)_(?:on)?cc(\d+)$/.exec(opcode) ?? /^xf(?:in|out)_(?:lo|hi)cc(\d+)$/.exec(opcode);
    if (match) numbers.add(match[1]);
  }
  return numbers;
}

/** A small, seeded random generator: the same piece renders the same every time. */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * An SFZ instrument for one track.
 *
 * @param {Object} Tone
 * @param {Object} spec
 * @param {string} spec.sfz - the SFZ file, played for every note by default
 * @param {string} [spec.staccato] - an SFZ file for short notes
 * @param {number} [spec.staccatoUnder=0.3] - seconds: notes shorter than
 *   this play the staccato file
 * @param {{fade?: number, together?: number}} [spec.monophonic] - one line:
 *   a note ends the notes started before it (see endLine)
 * @param {Object} [spec.knobs] - a preset's knobs by label → controller number (dspresetToSfz)
 * @param {number} [spec.keyShift] - semitones the preset's keys move (shiftKeys)
 * @param {number} [spec.ampVeltrack] - percent, how much the velocity sets
 *   the level, over the file's own `amp_veltrack`
 * @param {string|Object} [spec.tuning] - corrections in cents by recording
 *   (as the file writes its path), a URL or the table: see tools/tuning.js
 * @param {Object} [spec.envelope] - `{ attack, hold, decay, sustain,
 *   release }`, overriding the file's own envelope
 * @param {number} [spec.volume=0] - dB
 * @param {Object} [spec.controllers] - starting controller values, over the
 *   file's own `set_ccN`
 * @param {Array<Object>} [spec.notes] - the notes the track will play: only
 *   the regions they can sound load (see regionsForNotes). Without them,
 *   every recording of the file loads.
 */
export function createSfzInstrument(Tone, spec) {
  return new SfzInstrument(Tone, spec);
}

class SfzInstrument {
  constructor(Tone, { sfz, group, knobs, tuning, gain, avoid, keyShift, ampVeltrack, monophonic = null, staccato = null, staccatoUnder = STACCATO_UNDER, envelope = {}, volume = 0, controllers = {}, notes = null, start = 0 }) {
    this.Tone = Tone;
    this.context = Tone.getContext();
    this.isSfz = true;
    this.output = new Tone.Gain(1);
    this.envelope = envelope;
    this.volume = volume;
    // Seconds of every recording skipped at the start of a note, over the regions' own `offset`.
    this.start = start;
    this.staccatoUnder = staccatoUnder;
    this.random = seededRandom(1);
    this.voices = [];
    this.rounds = new Map();
    this.files = null;
    this.disposed = false;
    this.startingControllers = controllers;
    this.monophonic = monophonic;
    // The piece's controller moves, as they arrive: number → [{ time, value 0..127 }].
    this.moves = new Map();

    this.loaded = Promise.all([sfz, staccato].map((url) => (url ? loadSfzFile(url, { group, knobs, tuning, gain, avoid, keyShift }) : null)))
      .then(async (files) => {
        // Given the track's notes, only the regions they can play are kept, and only their recordings load.
        // `ampVeltrack` (percent): how much the velocity sets the level, over what the file says. A
        // preset whose sustained notes ignore it (their force is the mod wheel) can be made to follow
        // a piece written in velocities.
        if (typeof ampVeltrack === "number") for (const file of files) for (const r of file?.regions ?? []) r.amp_veltrack = ampVeltrack;
        const [sustain, short] = files.map((file) => (file && notes ? { ...file, regions: regionsForNotes(file.regions, notes) } : file));
        const all = [sustain, short].filter(Boolean);
        const urls = new Set(all.flatMap((file) => file.regions.map((r) => r.sample)));
        this.buffers = new Map();
        this.recordings = new Map();
        await Promise.all([...urls].map(async (url) => {
          this.buffers.set(url, await bufferIn(this.context, url));
          this.recordings.set(url, await recording(url));
        }));
        // The loops a file crossfades are blended now, while loading, not when a
        // note first plays them: that copy would make the note late.
        for (const region of all.flatMap((file) => file.regions)) {
          const buffer = this.buffers.get(region.sample);
          if (buffer && region.loop_crossfade > 0 && region.loop_end > region.loop_start && region.loop_mode !== "no_loop" && region.loop_mode !== "one_shot") {
            this.crossfadedBuffer(region.sample, buffer, region.loop_start, region.loop_end, region.loop_crossfade);
          }
        }
        this.files = {
          sustain: this.readyFile(sustain),
          staccato: short ? this.readyFile(short) : null,
        };
      });
  }

  /** A loaded file with its controllers and its key switch state. */
  readyFile(file) {
    const controllers = {};
    for (const [opcode, value] of Object.entries(file.control)) {
      const match = /^set_cc(\d+)$/.exec(opcode);
      if (match) controllers[match[1]] = value;
    }
    Object.assign(controllers, this.startingControllers);
    const switches = file.regions.filter((r) => typeof r.sw_lokey === "number");
    return {
      ...file,
      controllers,
      switchLow: switches.length ? Math.min(...switches.map((r) => r.sw_lokey)) : null,
      switchHigh: switches.length ? Math.max(...switches.map((r) => r.sw_hikey)) : null,
      keyswitch: file.regions.find((r) => typeof r.sw_default === "number")?.sw_default ?? null,
    };
  }

  connect(destination) {
    this.output.connect(destination);
    return this;
  }

  disconnect() {
    this.output.disconnect();
    return this;
  }

  toDestination() {
    this.output.toDestination();
    return this;
  }

  set() {
    return this;
  }

  /** A note name, frequency or MIDI number, as the MIDI key it sounds. */
  midiOf(note) {
    return Math.round(this.exactMidiOf(note));
  }

  /** The same, unrounded: a microtuned note arrives as a frequency. */
  exactMidiOf(note) {
    if (typeof note === "number" && note < 128) return note;
    const hertz = typeof note === "number" ? note : this.Tone.Frequency(note).toFrequency();
    return 69 + 12 * Math.log2(hertz / 440);
  }

  timeOf(time) {
    if (time === undefined) return this.context.currentTime;
    return typeof time === "number" ? time : this.Tone.Time(time).toSeconds();
  }

  /**
   * Start notes.
   *
   * @param {*} notes - one note or several
   * @param {number} [time]
   * @param {number} [velocity=1] - 0 to 1
   * @param {number} [seconds] - how long the notes will last, when known:
   *   a short one plays the staccato file, if it has that key
   */
  /**
   * @param {Object} [options]
   * @param {Object} [options.controllers] - controller number → 0..1, for
   *   this note alone: its own position of a controller (an ison control that
   *   follows the velocity), which the instrument's other notes do not share
   */
  triggerAttack(notes, time, velocity = 1, seconds = Infinity, options = {}) {
    if (!this.files) return this;
    const at = this.timeOf(time);
    this.endLine(at);
    const own = {};
    for (const [number, value] of Object.entries(options?.controllers ?? {})) own[number] = Math.max(0, Math.min(1, value)) * 127;
    const short = this.files.staccato && seconds < this.staccatoUnder;
    const vel = Math.max(1, Math.min(127, Math.round(velocity * 127)));
    for (const note of [].concat(notes)) {
      const exact = this.exactMidiOf(note);
      const key = Math.round(exact);
      const round = this.rounds.get(key) ?? 0;
      this.rounds.set(key, round + 1);
      const attack = { key, velocity: vel, trigger: "attack", round, cents: (exact - key) * 100, own };
      const played = short ? this.startNote(this.files.staccato, attack, at) : 0;
      if (played === 0) this.startNote(this.files.sustain, attack, at);
    }
    return this;
  }

  /** @returns {number|null} how many voices the note started; null for a key switch, which sounds nothing */
  startNote(file, attack, at) {
    // A key switch changes what the next notes play and makes no sound.
    if (file.switchLow !== null && attack.key >= file.switchLow && attack.key <= file.switchHigh) {
      file.keyswitch = attack.key;
      return null;
    }
    return this.startRegions(file, attack, at).length;
  }

  /** The controllers at `time`: the file's starting values, then the piece's moves. */
  controllersAt(file, time) {
    const controllers = { ...file.controllers };
    for (const [number, moves] of this.moves) {
      const last = moves.findLast((move) => move.time <= time);
      if (last) controllers[number] = last.value;
    }
    return controllers;
  }

  /**
   * A pitch bend, -1..1: two semitones either way, as MIDI has it. The notes
   * sounding follow (their playback rate), and the next start bent.
   *
   * @param {number} value
   * @param {number} [time] - seconds
   */
  pitchBend(value, time) {
    this.bendCents = Math.max(-1, Math.min(1, value)) * 200;
    const at = this.timeOf(time);
    for (const voice of this.voices) {
      if (voice.endsAt <= at) continue;
      voice.source.playbackRate.cancelScheduledValues(at);
      voice.source.playbackRate.setTargetAtTime(voice.rate * centsRatio(this.bendCents), at, 0.01);
    }
    return this;
  }

  /**
   * A controller move from the piece (see io's controllerEvents). Notes that
   * start later read it; notes sounding then follow it, if their regions say
   * the controller moves them (see controlPlan).
   *
   * @param {number} controller - 0..127
   * @param {number} value - 0..1
   * @param {number} [time] - seconds
   */
  controllerChange(controller, value, time) {
    const at = this.timeOf(time);
    const number = String(controller);
    const moves = this.moves.get(number) ?? [];
    const index = moves.findIndex((move) => move.time > at);
    moves.splice(index === -1 ? moves.length : index, 0, { time: at, value: Math.max(0, Math.min(1, value)) * 127 });
    this.moves.set(number, moves);
    for (const voice of this.voices) {
      if (voice.controlledBy.has(number) && voice.start < at && at <= voice.endsAt) this.followControllers(voice, at, at);
    }
    return this;
  }

  /** Move a voice's controlled parameters to where the controllers are, at each move in [from, to]. */
  followControllers(voice, from, to) {
    const times = new Set();
    for (const number of voice.controlledBy) {
      for (const move of this.moves.get(number) ?? []) if (move.time >= from && move.time <= to) times.add(move.time);
    }
    for (const time of [...times].sort((a, b) => a - b)) {
      const control = controlPlan(voice.region, { ...this.controllersAt(voice.file, time), ...(voice.own ?? {}) });
      voice.control.gain.linearRampToValueAtTime(control.gain, time);
      voice.cutoff?.linearRampToValueAtTime(control.cutoffCents, time);
      for (const { band, node } of voice.eqs) node.gain.linearRampToValueAtTime(control.eqGains[band - 1], time);
    }
  }

  startRegions(file, { key, velocity, trigger, round, cents = 0, own = {} }, at) {
    const random = this.random();
    // Legato: a note still sounds, or lets go just as this one starts, the
    // way a slurred line is written.
    const legato = trigger === "attack"
      && this.voices.some((v) => v.trigger !== "release" && v.start < at && v.releasedAt >= at);
    const controllers = { ...this.controllersAt(file, at), ...own };
    const note = { key, velocity, trigger, legato, random, round, keyswitch: file.keyswitch, controllers, previous: this.previousKey ?? null };
    if (trigger === "attack") this.previousKey = key;
    const started = [];
    for (const region of file.regions) {
      const weight = regionWeight(region, note);
      if (weight === 0) continue;
      const plan = voicePlan(region, {
        key,
        velocity,
        weight,
        controllers,
        random: this.random,
        envelope: this.envelope,
        volume: this.volume,
      });
      plan.cents += cents;
      this.chokeGroup(plan.group, at);
      const voice = this.startVoice(plan, key, velocity, at, file, region, controllers);
      voice.own = own;
      started.push(voice);
    }
    return started;
  }

  /** A voice of group `group` starting silences the voices it turns off (off_by). */
  chokeGroup(group, at) {
    if (!group) return;
    for (const voice of this.voices) {
      if (voice.plan.offBy === group && voice.start < at && voice.releasedAt > at) {
        const fade = { normal: voice.plan.envelope.release, time: voice.plan.offTime }[voice.plan.offMode] ?? 0.006;
        this.releaseVoice(voice, at, fade);
      }
    }
  }

  startVoice(plan, key, velocity, at, file, region, controllers) {
    const ctx = this.context;
    let buffer = this.buffers.get(plan.sample);
    const fileLoop = this.recordings.get(plan.sample).loop;
    const frameRate = buffer.sampleRate;

    const loopMode = plan.loopMode ?? (fileLoop || plan.loopStart !== null ? "loop_continuous" : "no_loop");
    const loopStart = plan.loopStart ?? fileLoop?.start;
    const loopEnd = plan.loopEnd ?? fileLoop?.end;
    const loops = (loopMode === "loop_continuous" || loopMode === "loop_sustain")
      && loopStart !== undefined && loopEnd !== undefined && loopEnd > loopStart;
    // The file's own crossfade (`loop_crossfade`), on a copy of the recording
    // made once for this loop.
    if (loops && plan.loopCrossfade > 0 && plan.loopStart !== null) {
      buffer = this.crossfadedBuffer(plan.sample, buffer, loopStart, loopEnd, plan.loopCrossfade);
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    // Firefox's buffer sources have no `detune`: tuning, bends and vibrato
    // all move the playback rate.
    const rate = plan.rate * centsRatio(plan.cents);
    source.playbackRate.value = rate * centsRatio(this.bendCents ?? 0); // the pitch wheel, where it is
    if (loops) {
      source.loop = true;
      source.loopStart = loopStart / frameRate;
      source.loopEnd = (loopEnd + 1) / frameRate;
    }

    // source → filter → EQ → envelope → shape → controllers → pan → the track
    const chain = [source];
    const control = controlPlan(region, controllers);
    let cutoff = null;
    if (plan.filter?.onePole && typeof ctx.createIIRFilter === "function") {
      const { feedforward, feedback } = onePole(plan.filter.type, plan.filter.frequency * 2 ** (control.cutoffCents / 1200), ctx.sampleRate);
      chain.push(ctx.createIIRFilter(feedforward, feedback));
    } else if (plan.filter) {
      const filter = ctx.createBiquadFilter();
      filter.type = plan.filter.type;
      filter.frequency.value = plan.filter.frequency;
      filter.Q.value = plan.filter.Q;
      filter.detune.value = control.cutoffCents;
      cutoff = filter.detune;
      chain.push(filter);
    }
    const eqs = [];
    for (const band of plan.eq) {
      const eq = ctx.createBiquadFilter();
      if (band.moves) eqs.push({ band: band.band, node: eq });
      eq.type = "peaking";
      eq.frequency.value = band.frequency;
      eq.Q.value = 1 / (2 * Math.sinh((Math.LN2 / 2) * band.octaves));
      eq.gain.value = band.gain;
      chain.push(eq);
    }
    const envelopeGain = ctx.createGain();
    // Silent until its envelope starts: a gain is 1 before its first event,
    // and a recording that begins mid-wave would click for a frame.
    envelopeGain.gain.value = 0;
    const shapeGain = ctx.createGain();
    const controlGain = ctx.createGain();
    controlGain.gain.value = control.gain;
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, plan.pan));
    chain.push(envelopeGain, shapeGain, controlGain, panner);
    for (let k = 0; k + 1 < chain.length; k++) chain[k].connect(chain[k + 1]);
    panner.connect(this.output.input);

    const start = at + plan.delay;
    const env = plan.envelope;
    const level = envelopeGain.gain;
    level.setValueAtTime(0, start);
    level.setValueAtTime(0, start + env.delay);
    level.linearRampToValueAtTime(plan.gain, start + env.delay + env.attack);
    const holdEnd = start + env.delay + env.attack + env.hold;
    level.setValueAtTime(plan.gain, holdEnd);
    if (env.sustain < 1) {
      if (env.decay > 0) level.setTargetAtTime(plan.gain * env.sustain, holdEnd, env.decay / 5);
      else level.setValueAtTime(plan.gain * env.sustain, holdEnd);
    }

    let vibrato = null;
    if (plan.vibrato) {
      vibrato = { oscillator: ctx.createOscillator(), depth: ctx.createGain() };
      vibrato.oscillator.frequency.value = plan.vibrato.rate;
      vibrato.depth.gain.setValueAtTime(0, start);
      vibrato.depth.gain.setValueAtTime(0, start + plan.vibrato.delay);
      // The swing, in playback rate: as many cents either way.
      const swing = rate * (centsRatio(plan.vibrato.cents) - 1);
      vibrato.depth.gain.linearRampToValueAtTime(swing, start + plan.vibrato.delay + plan.vibrato.fade);
      vibrato.oscillator.connect(vibrato.depth);
      vibrato.depth.connect(source.playbackRate);
      vibrato.oscillator.start(start);
    }

    source.start(start, Math.min(plan.offset / frameRate + this.start, buffer.duration));
    const voice = {
      key, velocity, start, plan, file, region, source, rate, level, shape: shapeGain.gain, vibrato,
      control: controlGain, cutoff, eqs, controlledBy: controlledBy(region),
      nodes: chain, oneShot: loopMode === "one_shot", releasedAt: Infinity, endsAt: Infinity,
    };
    controlGain.gain.setValueAtTime(control.gain, start);
    if (cutoff) cutoff.setValueAtTime(control.cutoffCents, start);
    for (const { band, node } of eqs) node.gain.setValueAtTime(control.eqGains[band - 1], start);
    source.onended = () => {
      for (const node of chain) node.disconnect();
      vibrato?.oscillator.stop();
      vibrato?.depth.disconnect();
      this.voices = this.voices.filter((v) => v !== voice);
    };
    this.voices.push(voice);
    return voice;
  }

  /** A recording with the end of a loop blended into what precedes its start, made once per loop. */
  crossfadedBuffer(sample, buffer, start, end, seconds) {
    this.crossfaded ??= new Map();
    const key = `${sample}|${start}|${end}|${seconds}`;
    if (!this.crossfaded.has(key)) {
      const copy = this.context.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
      const channels = [];
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const samples = new Float32Array(buffer.getChannelData(c));
        channels.push(samples);
      }
      crossfadeLoop({ channels, sampleRate: buffer.sampleRate, loop: { start, end } }, seconds);
      channels.forEach((samples, c) => copy.copyToChannel(samples, c));
      this.crossfaded.set(key, copy);
    }
    return this.crossfaded.get(key);
  }

  /**
   * One line, as a bowed string plays it (`monophonic: { fade, together }`):
   * a note that starts ends the notes sounding before it, in `fade` seconds,
   * so two pitches and two vibratos never ring on through each other at every
   * change of note. Notes that started within `together` seconds of this one
   * are a double stop, or a line doubled: they keep sounding.
   */
  endLine(at) {
    if (!this.monophonic) return;
    const fade = this.monophonic.fade ?? 0.06;
    const together = this.monophonic.together ?? 0.08;
    for (const voice of this.voices) {
      if (voice.trigger === "release" || voice.start >= at - together || voice.releasedAt <= at) continue;
      this.releaseVoice(voice, at, Math.min(fade, voice.plan.envelope.release));
    }
  }

  /**
   * Let a voice go at `at`: from wherever its envelope is then, down 60 dB
   * over `seconds`, the way a string or a room dies away.
   */
  releaseVoice(voice, at, seconds = voice.plan.envelope.release) {
    if (voice.releasedAt <= at) return;
    voice.releasedAt = at;
    const env = voice.plan.envelope;
    const now = Math.max(at, voice.start);
    const reached = voice.plan.gain * envelopeLevel(env, now - voice.start);
    voice.level.cancelScheduledValues(now);
    if (now < voice.start + env.delay + env.attack) voice.level.linearRampToValueAtTime(reached, now);
    else voice.level.setValueAtTime(reached, now);
    if (reached > 0) voice.level.exponentialRampToValueAtTime(reached * RELEASE_FLOOR, now + seconds);
    voice.endsAt = now + (reached > 0 ? seconds : 0);
    voice.source.stop(voice.endsAt);
    // The moves already known over the note's life (all of them, when a
    // piece is rendered): the ones still to come arrive through controllerChange.
    this.followControllers(voice, voice.start, voice.endsAt);
  }

  triggerRelease(notes, time) {
    if (!this.files) return this;
    const at = this.timeOf(time);
    for (const note of [].concat(notes)) this.releaseKey(this.midiOf(note), at);
    return this;
  }

  releaseKey(key, at) {
    const held = this.voices.filter((v) => v.key === key && v.trigger !== "release" && v.releasedAt === Infinity);
    if (held.length === 0) return;
    // A release trigger plays the sound of the note ending (the bow leaving the string).
    const { file, velocity } = held[0];
    for (const voice of held) {
      if (!voice.oneShot) this.releaseVoice(voice, at);
    }
    for (const voice of this.startRegions(file, { key, velocity, trigger: "release", round: 0 }, at)) {
      voice.trigger = "release";
    }
  }

  triggerAttackRelease(notes, duration, time, velocity = 1, options = {}) {
    const at = this.timeOf(time);
    const seconds = this.timeOf(duration);
    this.triggerAttack(notes, at, velocity, seconds, options);
    this.triggerRelease(notes, at + seconds);
    return this;
  }

  /** The voices a note started at `startTime`. */
  voicesOf(key, startTime) {
    return this.voices.filter((v) => v.key === key && v.trigger !== "release" && Math.abs(v.start - v.plan.delay - startTime) < 1e-6);
  }

  /**
   * A note's loudness curve, on that note's own fader, then its release.
   *
   * @param {number} midi
   * @param {number} startTime - seconds
   * @param {Array<{time:number,value:number}>} anchors - seconds from the
   *   start, values as a proportion of the velocity
   * @param {{seconds:number}} options
   * @returns {boolean} true: the note is released here
   */
  shape(midi, startTime, anchors, { seconds }) {
    const voices = this.voicesOf(midi, startTime);
    if (voices.length === 0 || !Array.isArray(anchors) || anchors.length === 0) return false;
    for (const voice of voices) {
      voice.shape.setValueAtTime(Math.max(0, anchors[0].value), startTime);
      for (const point of anchors) {
        voice.shape.linearRampToValueAtTime(Math.max(0, point.value), startTime + Math.max(0, point.time));
      }
    }
    this.releaseKey(midi, startTime + seconds);
    return true;
  }

  /**
   * A note's pitch curve, on that note's own voices.
   *
   * @param {number} midi
   * @param {number} startTime - seconds
   * @param {Array<{time:number,value:number}>} anchors - seconds from the
   *   start, cents from the written pitch
   * @param {number} [baseCents=0] - a constant offset (the note's tuning)
   * @returns {boolean} true: the note bends
   */
  bend(midi, startTime, anchors, baseCents = 0) {
    const voices = this.voicesOf(midi, startTime);
    if (voices.length === 0 || !Array.isArray(anchors) || anchors.length === 0) return false;
    for (const voice of voices) {
      const rate = voice.source.playbackRate;
      const at = (cents) => voice.rate * centsRatio(baseCents + cents);
      rate.setValueAtTime(at(anchors[0].value), startTime + Math.max(0, anchors[0].time));
      for (const point of anchors.slice(1)) rate.linearRampToValueAtTime(at(point.value), startTime + point.time);
    }
    return true;
  }

  releaseAll(time) {
    const at = this.timeOf(time);
    for (const voice of this.voices) this.releaseVoice(voice, at);
    return this;
  }

  dispose() {
    if (this.disposed) return this;
    this.disposed = true;
    for (const voice of this.voices) {
      try { voice.source.stop(); } catch { /* not started */ }
    }
    this.voices = [];
    this.output.dispose();
    return this;
  }
}
