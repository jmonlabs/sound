/**
 * Instruments written in Faust (https://faust.grame.fr): a `.dsp` file played
 * by a track.
 *
 *     { label: "Voice", synth: { faust: "/instruments/voice.dsp", params: { bright: 0.7 } } }
 *
 * The `.dsp` is compiled in the browser the first time a track asks for it,
 * by faustwasm (https://github.com/grame-cncm/faustwasm, LGPL-3.0), shipped
 * beside this package (vendor/faustwasm). The library and its compiler, about
 * 6 MB, are only fetched then: a piece without Faust loads nothing more.
 *
 * Mono or poly is the DSP's own choice, as in Faust: `declare options
 * "[nvoices:8]";` makes it polyphonic. The DSP's `freq`, `gain` and `gate`
 * controls play the notes. A control marked `[midi:ctrl 74]` follows the
 * piece's controller 74, one marked `[midi:pitchwheel]` its pitch bend.
 * Controller 66, unless the DSP has a control for it, is the middle pedal
 * (sostenuto), played here: the notes whose key is down as it goes down are
 * held until it rises. (In the voice, the memory of which keys it caught made
 * every mode of the piano of matiere compute at each sample: 50 % more.)
 *
 * Each voice is one instance of the DSP, and each of its controls an
 * AudioParam the notes are scheduled on, sample by sample: a note can glide
 * (`bend`), swell (a loudness curve) and sit between two semitones, inside the
 * DSP itself. A monophonic DSP has one voice. Notes that overlap are tied: the
 * pitch moves and `gate` stays up. Notes that only touch start again. A
 * polyphonic DSP has as many voices as it declares, and each note takes the
 * voice that has been free the longest; with none free, the one that has
 * sounded the longest. A track's `voices` overrides the DSP's. If the DSP
 * defines `effect`, as Faust allows, the effect is one instance more, after
 * the voices are mixed.
 *
 * A voice that is silent still computes, unless its DSP says when it sounds:
 * an output `hbargraph("busy", 0, 1)` that falls to 0 once nothing more can
 * come out of it. Then, while the page plays live, a voice whose note is over
 * and that says 0 is stopped (it costs nothing), and started again at its next
 * note. Offline renders (`jm.wav`) are not touched: there every note is
 * scheduled before the rendering, faster than the voices could report.
 * (2026-12-11, the piano of matiere: 16 silent voices took 23 % of a core in
 * Firefox, 4 % stopped.)
 *
 * Compiling a DSP with a mistake prints "Aborted(... exception catching is not
 * enabled ...)" in the console: the compiler's own noise, which stops nothing.
 */

/** The engine shipped with this package, beside it (vendor/faustwasm). */
const ENGINE = {
  library: new URL("../vendor/faustwasm/faustwasm.js", import.meta.url).href,
  compiler: new URL("../vendor/faustwasm/libfaust-wasm/libfaust-wasm.js", import.meta.url).href,
};
let engine = ENGINE;

/** Where faustwasm and its compiler are (URLs), for a module that plays Faust itself (module.js). */
export function faustEngine() {
  return { ...engine };
}

/** faustwasm, loaded once per page. */
let library = null;
/** The compiler, loaded once per page: Promise<FaustCompiler>. */
let compiler = null;
/** Each `.dsp` compiled once per page: url → Promise<{ voice, voices, effect }>. */
const compiled = new Map();

/**
 * Say where faustwasm is, if not beside this package; or go back to it (null).
 * Forgets what was loaded and compiled.
 *
 * @param {Object|null} options
 * @param {string} [options.library] - URL of faustwasm as one ES module
 * @param {string} [options.compiler] - URL of `libfaust-wasm.js`, with its
 *   `.data` and `.wasm` beside it
 */
export function useFaust(options) {
  engine = options ? { ...ENGINE, ...options } : ENGINE;
  library = null;
  compiler = null;
  compiled.clear();
}

/** Seconds the gate stays down between two notes that touch, so the second one starts again. */
const RETRIGGER = 0.003;

/**
 * faustwasm's nodes extend whatever `AudioWorkletNode` is on `globalThis`
 * when the library loads. Tone builds its graph with standardized-audio-context,
 * whose nodes only connect to each other, so the library is loaded with that
 * class in place. Tone's class is found by building one throwaway node of it.
 */
async function loadLibrary(context) {
  const source = `registerProcessor("jmon-faust-probe", class extends AudioWorkletProcessor { process() { return false; } });`;
  await context.rawContext.audioWorklet.addModule(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
  const probe = context.createAudioWorkletNode("jmon-faust-probe", { numberOfInputs: 0, numberOfOutputs: 1 });
  const browserClass = globalThis.AudioWorkletNode;
  globalThis.AudioWorkletNode = probe.constructor;
  try {
    return await import(engine.library);
  } finally {
    globalThis.AudioWorkletNode = browserClass;
  }
}

/**
 * faustwasm and its compiler as this package loads them for Tone's context (its
 * nodes extend Tone's AudioWorkletNode): for a module that plays Faust itself
 * (module.js), so its nodes connect to Tone's.
 */
export async function faustFor(context) {
  library ??= loadLibrary(context);
  const faust = await library;
  compiler ??= loadCompiler(faust);
  return { module: faust, compiler: await compiler };
}

function loadCompiler(faust) {
  return faust
    .instantiateFaustModuleFromFile(engine.compiler)
    .then((module) => new faust.FaustCompiler(new faust.LibFaust(module)));
}

/**
 * A DSP compiled ahead of time, if there is one: `<name>.faust-cache.json`, beside
 * the `.dsp`, is faustwasm's own table of compiled factories (see
 * `FaustCompiler.serializeDSPFactories`). Loaded before compiling, the compiler
 * finds the DSP in it by the hash of its name, code and options: a table made from
 * another version of the code is not used. A big DSP takes half a minute to
 * compile, an instant to load. Whatever goes wrong here, the DSP is compiled.
 */
async function preload(faust, url) {
  try {
    const response = await fetch(url.split(/[?#]/)[0].replace(/\.dsp$/, ".faust-cache.json"));
    if (!response.ok) return;
    // faustwasm forgets all its compiled factories when it holds more than ten, before it looks one up: with the table's, a page that already compiled a few DSPs would lose them. Starting from an empty map keeps them (it is only a cache).
    faust.FaustCompiler.gFactories?.clear?.();
    await faust.FaustCompiler.deserializeDSPFactories(await response.json());
  } catch {
    // compiled below
  }
}

/**
 * Compile a `.dsp` once. Each voice is an instance of it; a polyphonic DSP's
 * `effect`, if it has one, is compiled on its own, as faustwasm does.
 */
async function compile(faust, url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load the Faust instrument ${url} (${response.status})`);
  const code = await response.text();
  const name = url.split("/").pop().replace(/\.dsp$/, "").replace(/\W/g, "_");
  await preload(faust, url);
  const voice = await new faust.FaustMonoDspGenerator().compile(await compiler, name, code, "-ftz 2");
  if (!voice) throw new Error(`Faust could not compile ${url}`);
  const voices = declaredVoices(voice.getMeta());
  const effectCode = `dsp_code = environment{\n${code}\n};\nprocess = dsp_code.effect;`;
  const effect = definesEffect(code)
    ? await new faust.FaustMonoDspGenerator().compile(await compiler, `${name}_effect`, effectCode, "-ftz 2")
    : null;
  return { voice, voices, effect };
}

/** The address of a DSP's output `busy` (a bargraph), or null: see the top of this file. */
export function busyAddress(meta) {
  const find = (items) => {
    for (const item of items ?? []) {
      if (/bargraph$/.test(item.type ?? "") && item.label === "busy") return item.address;
      const inner = find(item.items);
      if (inner) return inner;
    }
    return null;
  };
  return find(meta?.ui);
}

/**
 * How many voices a compiled DSP declares (`[nvoices:N]` in its options), or
 * 0 for a monophonic one.
 *
 * @param {Object} meta - the DSP's JSON description
 */
export function declaredVoices(meta) {
  const options = (meta?.meta ?? []).find((m) => m.options)?.options ?? "";
  return Number(options.match(/\[nvoices:(\d+)\]/)?.[1] ?? 0);
}

/** Whether a DSP's code defines `effect`, the part a polyphonic DSP plays once, after its voices. */
export function definesEffect(code) {
  return /^\s*effect\s*=/m.test(code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""));
}

/**
 * Of a DSP's voices, the one a note starting at `at` takes: the one that has
 * been free the longest, or with none free, the one that has sounded the
 * longest. Both are the voice whose last note ends first.
 *
 * @param {Array<{end: number}>} voices
 */
export function pickVoice(voices) {
  return voices.reduce((best, voice) => (voice.end < best.end ? voice : best));
}

/** One instance of the DSP, and the note it is playing. */
class Voice {
  constructor(node) {
    this.node = node;
    this.paths = {};
    for (const path of node.getParams()) {
      const control = path.split("/").pop();
      if (["freq", "gain", "gate"].includes(control)) this.paths[control] = path;
    }
    this.key = null;
    this.start = -Infinity;
    this.end = -Infinity;
    this.stopped = false;
  }

  /** Start the node again if it was stopped: called as a note is scheduled, before it sounds. */
  wake() {
    if (!this.stopped) return;
    this.node.start();
    this.stopped = false;
  }

  /** What the DSP says of itself (`busy`): silent, and its last note over, it stops. */
  heard(busy, now) {
    if (busy >= 0.5 || this.stopped || now < this.end + 0.05 || now < this.start) return;
    this.node.stop();
    this.stopped = true;
  }

  /** One of the note controls, as the AudioParam its automation goes on. */
  param(control) {
    return this.paths[control] ? this.node.parameters.get(this.paths[control]) : null;
  }

  /**
   * Start a note at `at`. Tied, the gate stays up and only the pitch moves.
   * Otherwise, if the voice may still be sounding, the gate dips first, so
   * the DSP's envelope starts again.
   */
  play(hz, velocity, at, tied) {
    this.wake();
    this.released = false;
    this.caught = false;
    const gate = this.param("gate");
    // The release the last note scheduled is dropped: this note takes over.
    gate?.cancelScheduledValues(at);
    if (tied) gate?.setValueAtTime(1, at);
    else if (this.end > at - RETRIGGER) {
      gate?.setValueAtTime(0, at);
      gate?.setValueAtTime(1, at + RETRIGGER);
    } else {
      gate?.setValueAtTime(1, at);
    }
    this.param("freq")?.cancelScheduledValues(at);
    this.param("freq")?.setValueAtTime(hz, at);
    this.param("gain")?.cancelScheduledValues(at);
    this.param("gain")?.setValueAtTime(velocity, at);
  }

  release(at) {
    // held by the middle pedal: the key is up, the note goes on until the pedal rises
    if (this.caught) {
      this.keyUp = at;
      this.released = true;
      return;
    }
    this.param("gate")?.setValueAtTime(0, at);
    this.end = at;
    this.released = true;
  }

  /**
   * A note's own settings of the DSP's controls, `{ palm: 1 }`, from `at`.
   * They stay until another note on this voice sets them again.
   */
  setParams(params, at) {
    for (const [name, value] of Object.entries(params ?? {})) {
      const path = this.node.getParams().find((p) => p === name || p.endsWith(`/${name}`));
      const param = path ? this.node.parameters.get(path) : null;
      if (param && Number.isFinite(value)) param.setValueAtTime(value, at);
    }
  }
}

/**
 * A Faust effect as an audioGraph node (2026-12-11, for the rooms of matiere): the
 * `process` of a `.dsp` that takes a signal in and gives one out, wired as any
 * node of the graph. Until the DSP is compiled the node lets the sound through
 * (`loaded` resolves when it is in the path), so a piece waits for it as for a
 * Faust instrument. `params` sets the DSP's controls by name.
 *
 *     { id: "room", type: "FaustEffect", options: { faust: "/matiere/parts/room/build/vienna-theatre.dsp", params: { wet: -3 } }, target: "destination" }
 */
export function createFaustEffect(Tone, spec) {
  class FaustEffect extends Tone.ToneAudioNode {
    constructor({ faust: url, params = {} }) {
      super();
      this.isFaust = true;
      this.context = Tone.getContext();
      this.input = new Tone.Gain(1);
      this.output = new Tone.Gain(1);
      // two channels in: a mono source reaches both sides
      this.input.channelCount = 2;
      this.input.channelCountMode = "explicit";
      this.input.channelInterpretation = "speakers";
      this.input.connect(this.output);
      this.node = null;
      this.gone = false;
      this.loaded = (async () => {
        library ??= loadLibrary(this.context);
        const faust = await library;
        compiler ??= loadCompiler(faust);
        if (!compiled.has(url)) compiled.set(url, compile(faust, url));
        const dsp = await compiled.get(url);
        if (this.gone) return;
        const node = await dsp.voice.createNode(this.context.rawContext);
        if (!node) throw new Error(`Faust could not start ${url}`);
        this.node = node;
        this.setControls(params);
        this.input.disconnect(this.output);
        Tone.connect(this.input, node);
        Tone.connect(node, this.output);
      })();
    }

    get name() {
      return "FaustEffect";
    }

    /** Set the DSP's controls by name (or path); one that does not exist is ignored. */
    setControls(values) {
      if (!this.node) return this;
      for (const [name, value] of Object.entries(values)) {
        const path = this.node.getParams().find((p) => p === name || p.endsWith(`/${name}`));
        if (path) this.node.setParamValue(path, value);
      }
      return this;
    }

    dispose() {
      this.gone = true;
      super.dispose();
      this.input.dispose();
      this.output.dispose();
      try { this.node?.disconnect(); this.node?.destroy?.(); } catch { /* already gone */ }
      return this;
    }
  }
  return new FaustEffect(spec);
}

/**
 * Build the instrument a `{ faust }` spec asks for.
 *
 * @param {Object} Tone
 * @param {Object} spec
 * @param {string} spec.faust - URL of the `.dsp` file
 * @param {Object} [spec.params] - starting values of the DSP's controls, by
 *   name: `{ bright: 0.7 }`
 * @param {number} [spec.voices] - how many notes at once, over the DSP's own
 *   `nvoices`: 2 lets a monophonic DSP play double stops
 * @param {number} [spec.volume=0] - dB
 */
export function createFaustInstrument(Tone, spec) {
  return new FaustInstrument(Tone, spec);
}

class FaustInstrument {
  constructor(Tone, { faust: url, params = {}, voices = null, volume = 0 }) {
    this.Tone = Tone;
    this.context = Tone.getContext();
    this.isFaust = true;
    this.output = new Tone.Gain(Tone.dbToGain(volume));
    this.voices = [];
    this.effect = null;
    this.poly = false;
    this.disposed = false;

    this.loaded = (async () => {
      library ??= loadLibrary(this.context);
      const faust = await library;
      compiler ??= loadCompiler(faust);
      if (!compiled.has(url)) compiled.set(url, compile(faust, url));
      const dsp = await compiled.get(url);
      if (this.disposed) return;
      const raw = this.context.rawContext;
      const count = voices ?? (dsp.voices || 1);
      this.poly = count > 1;
      for (let i = 0; i < count; i++) {
        const node = await dsp.voice.createNode(raw);
        if (!node) throw new Error(`Faust could not start ${url}`);
        this.voices.push(new Voice(node));
      }
      // a voice that says when it sounds is stopped while silent, live only (offline, every note is scheduled before the rendering)
      const busy = busyAddress(dsp.voice.getMeta());
      if (busy && typeof raw.startRendering !== "function") {
        for (const voice of this.voices) voice.node.setOutputParamHandler((path, value) => { if (path === busy) voice.heard(value, this.context.currentTime); });
      }
      this.effect = dsp.effect ? await dsp.effect.createNode(raw) : null;
      for (const [name, value] of Object.entries(params)) this.setControl(name, value);
      for (const voice of this.voices) this.Tone.connect(voice.node, this.effect ?? this.output);
      if (this.effect) this.Tone.connect(this.effect, this.output);
    })();
  }

  /** Every node: the voices, then the effect. */
  get nodes() {
    return [...this.voices.map((v) => v.node), ...(this.effect ? [this.effect] : [])];
  }

  /** Set a control by its name or its path, in every node that has it. */
  setControl(name, value, time) {
    for (const node of this.nodes) {
      const path = node.getParams().find((p) => p === name || p.endsWith(`/${name}`));
      if (path) node.setParamValue(path, value, time);
    }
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

  /** Tone's instruments take options this way; a Faust instrument has its own controls. */
  set() {
    return this;
  }

  timeOf(time) {
    if (time === undefined) return this.context.currentTime;
    return typeof time === "number" ? time : this.Tone.Time(time).toSeconds();
  }

  /** A note name, or a number in Hz as Tone takes it (the player sends a tuned note that way), as Hz. */
  frequencyOf(note) {
    return typeof note === "number" ? note : this.Tone.Frequency(note).toFrequency();
  }

  /** The key a note is known by, for its release, bend and loudness curve: its nearest MIDI number. */
  keyOf(note) {
    return Math.round(this.Tone.Frequency(this.frequencyOf(note)).toMidi());
  }

  /** The voices playing a note that started at `startTime`. */
  voicesOf(midi, startTime) {
    const key = Math.round(midi);
    return this.voices.filter((v) => v.key === key && Math.abs(v.start - startTime) < 1e-6);
  }

  /**
   * Start notes at `time`. `options.params`, a note's own settings of the
   * DSP's controls (`{ palm: 1 }`), are set on its voice as it starts.
   */
  triggerAttack(notes, time, velocity = 1, seconds = Infinity, options = {}) {
    if (this.voices.length === 0) return this;
    const at = this.timeOf(time);
    for (const note of [].concat(notes)) {
      const voice = this.poly ? pickVoice(this.voices) : this.voices[0];
      voice.setParams(options?.params, at);
      voice.hz = this.frequencyOf(note);
      voice.play(voice.hz * 2 ** ((this.bendCents ?? 0) / 1200), velocity, at, !this.poly && at < voice.end);
      voice.key = this.keyOf(note);
      voice.start = at;
      voice.end = at + seconds;
    }
    return this;
  }

  triggerRelease(notes, time) {
    const at = this.timeOf(time);
    for (const note of [].concat(notes)) {
      const key = this.keyOf(note);
      // The note of that key meant to end now, not yet let go (two notes of one key can overlap,
      // or start together on two strings: releasing the same voice twice left the other
      // sounding forever), else the latest note of that key.
      // In a monophonic DSP, only if no other note took over.
      const held = this.voices.filter((v) => v.key === key && v.start <= at);
      const sounding = held.some((v) => !v.released) ? held.filter((v) => !v.released) : held;
      const due = sounding.filter((v) => Math.abs(v.end - at) < 1e-3);
      const voice = (due.length ? due : sounding)
        .reduce((latest, v) => (!latest || v.start > latest.start ? v : latest), null);
      voice?.release(at);
    }
    return this;
  }

  triggerAttackRelease(notes, duration, time, velocity = 1) {
    const at = this.timeOf(time);
    const seconds = this.timeOf(duration);
    this.triggerAttack(notes, at, velocity, seconds);
    return this.triggerRelease(notes, at + seconds);
  }

  /**
   * A controller move, value 0..1: reaches the controls marked `[midi:ctrl n]`.
   * Controller 66, when the DSP has no control of its own for it, is the
   * middle pedal (sostenuto): the notes whose key is down as it goes down are
   * held until it rises; the notes played after it are not.
   */
  controllerChange(controller, value, time) {
    const midiValue = Math.round(Math.max(0, Math.min(1, value)) * 127);
    for (const node of this.nodes) node.ctrlChange(0, controller, midiValue, this.timeOf(time));
    if (controller === 66 && !this.takes("ctrl 66")) this.sostenuto(value >= 0.5, this.timeOf(time));
  }

  /**
   * The middle pedal goes down or up at `at`. Down, it catches the voices
   * whose key is down then (a release already scheduled is taken back); up,
   * it lets them go, each at the later of `at` and its key's release.
   */
  sostenuto(down, at) {
    if (down === Boolean(this.sostenutoDown)) return;
    this.sostenutoDown = down;
    for (const voice of this.voices) {
      if (down && !voice.caught && voice.start <= at && voice.end > at) {
        voice.param("gate")?.cancelScheduledValues(Math.max(at, voice.start + RETRIGGER));
        voice.keyUp = voice.released ? voice.end : Infinity;
        voice.caught = true;
        voice.released = false;
        voice.end = Infinity;
      } else if (!down && voice.caught) {
        voice.caught = false;
        if (voice.keyUp === Infinity) voice.end = Infinity;
        else voice.release(Math.max(at, voice.keyUp));
      }
    }
  }

  /** Whether the DSP's metadata names `text` (a control of its own for a controller). */
  takes(text) {
    this.metaText ??= this.voices.length ? JSON.stringify(this.voices[0].node.getMeta?.() ?? {}) : "";
    return this.metaText.includes(text);
  }

  /**
   * A pitch bend, -1..1 (two semitones either way): it reaches the controls
   * marked `[midi:pitchwheel]`, and, for a DSP that has none, moves the
   * `freq` of the notes sounding; the next notes start bent too.
   */
  pitchBend(value, time) {
    const bend = Math.max(-1, Math.min(1, value));
    const wheel = Math.round((bend + 1) * 8191.5);
    for (const node of this.nodes) node.pitchWheel(0, wheel, this.timeOf(time));
    if (this.hasPitchWheel()) return;
    this.bendCents = bend * 200;
    const at = this.timeOf(time);
    for (const voice of this.voices) {
      const freq = voice.param("freq");
      if (!freq || !voice.hz || voice.end <= at) continue;
      freq.cancelScheduledValues(at);
      freq.setTargetAtTime(voice.hz * 2 ** (this.bendCents / 1200), at, 0.01);
    }
  }

  /** Whether the DSP takes the pitch wheel itself (`[midi:pitchwheel]`). */
  hasPitchWheel() {
    this.pitchWheelKnown ??= this.nodes.some((node) => JSON.stringify(node.getMeta?.() ?? {}).includes("pitchwheel"));
    return this.pitchWheelKnown;
  }

  /**
   * Glide a sounding note along a curve, by moving its voice's `freq`.
   *
   * @param {number} midi
   * @param {number} startTime - seconds
   * @param {Array<{time:number,value:number}>} anchors - seconds from the
   *   note's start, cents from the written pitch
   * @param {number} [baseCents=0]
   */
  bend(midi, startTime, anchors, baseCents = 0) {
    const voices = this.voicesOf(midi, startTime).filter((v) => v.param("freq"));
    if (voices.length === 0 || anchors.length === 0) return false;
    const hz = (cents) => this.Tone.Frequency(midi, "midi").toFrequency() * 2 ** ((cents + baseCents) / 1200);
    for (const voice of voices) {
      const freq = voice.param("freq");
      freq.setValueAtTime(hz(anchors[0].value), startTime + Math.max(0, anchors[0].time));
      // A ramp in Hz that is exponential is a straight line in pitch.
      for (const a of anchors.slice(1)) freq.exponentialRampToValueAtTime(hz(a.value), startTime + a.time);
    }
    return true;
  }

  /**
   * Move a sounding note's loudness through a curve, by moving its voice's
   * `gain`, then let the note go at its end.
   *
   * @param {Array<{time:number,value:number}>} anchors - seconds from the
   *   note's start, as a multiple of its velocity
   */
  shape(midi, startTime, anchors, { seconds, velocity = 1 } = {}) {
    const voices = this.voicesOf(midi, startTime).filter((v) => v.param("gain"));
    if (voices.length === 0 || anchors.length === 0) return false;
    for (const voice of voices) {
      const gain = voice.param("gain");
      gain.setValueAtTime(anchors[0].value * velocity, startTime + Math.max(0, anchors[0].time));
      for (const a of anchors.slice(1)) gain.linearRampToValueAtTime(a.value * velocity, startTime + a.time);
      voice.release(startTime + seconds);
    }
    return true;
  }

  releaseAll(time) {
    const at = this.timeOf(time);
    this.sostenutoDown = false;
    for (const voice of this.voices) {
      voice.param("gate")?.cancelScheduledValues(at);
      voice.caught = false;
      voice.release(at);
    }
    return this;
  }

  dispose() {
    this.disposed = true;
    for (const node of this.nodes) {
      node.disconnect();
      node.destroy?.();
    }
    this.output.dispose();
    return this;
  }
}
