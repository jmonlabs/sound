/**
 * Several instruments on one track, sounding together: `synth: [violin, cello]`.
 *
 * Every note and every controller move goes to each instrument, so a violin
 * and a cello play the same line at once, as one voice. Each is built as it
 * would be on a track of its own (an ison, a SoundFont preset, an SFZ file, a
 * General MIDI program…); they share the track's output, its bus, its volume.
 *
 * A host treats the whole like an ison (`isIson`): it starts a note, lets the
 * instrument hold it past its recording, shapes it, bends it, then releases
 * it, and each part does what it can of that. What the parts do not share is
 * their recipe: an ison's `play` rules (bow strokes, layers by variant) are
 * written for its own notes, so here each part gets the notes as written,
 * and an ison of layers plays its layers as it does from a keyboard.
 */

export function createTogether(Tone, specs, { create, hooks = {}, notes } = {}) {
  return new Together(Tone, specs, { create, hooks, notes });
}

class Together {
  constructor(Tone, specs, { create, hooks, notes }) {
    this.Tone = Tone;
    this.hooks = hooks;
    this.isIson = true;
    this.output = new Tone.Gain(1);
    this.parts = specs.map((spec) => create?.(spec, Tone, { notes })?.node).filter(Boolean);
    for (const part of this.parts) part.connect(this.output);
  }

  /** Loaded once every part is (a part that says nothing counts as loaded). */
  get loaded() {
    return this.parts.every((part) => part.loaded !== false);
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

  triggerAttack(notes, time, velocity, duration, options) {
    for (const part of this.parts) part.triggerAttack(notes, time, velocity, duration, options);
    return this;
  }

  triggerRelease(notes, time) {
    for (const part of this.parts) part.triggerRelease(notes, time);
    return this;
  }

  triggerAttackRelease(notes, duration, time, velocity, options) {
    for (const part of this.parts) part.triggerAttackRelease(notes, duration, time, velocity, options);
    return this;
  }

  /** Each part holds the note past its recording if it can. */
  hold(midi, startTime, seconds, options) {
    let held = false;
    for (const part of this.parts) if (this.hooks.holdVoices?.(part, midi, startTime, seconds, options)) held = true;
    return held;
  }

  /**
   * The note's loudness curve, on each part. The host releases nothing after
   * this, so a part that cannot follow the curve is released at the note's end.
   */
  shape(midi, startTime, anchors, options) {
    for (const part of this.parts) {
      if (this.hooks.shapeVoices?.(part, midi, startTime, anchors, options)) continue;
      const end = startTime + (options?.seconds ?? anchors?.at?.(-1)?.time ?? 0);
      part.triggerRelease(this.Tone.Frequency(midi, "midi").toNote(), end);
    }
    return true;
  }

  bend(midi, startTime, anchors, baseCents = 0) {
    let bent = false;
    for (const part of this.parts) if (this.hooks.bendVoices?.(part, midi, startTime, anchors, baseCents)) bent = true;
    return bent;
  }

  controllerChange(controller, value, time) {
    for (const part of this.parts) part.controllerChange?.(controller, value, time);
    return this;
  }

  pitchBend(value, time) {
    for (const part of this.parts) part.pitchBend?.(value, time);
    return this;
  }

  channelPressure(value, time) {
    for (const part of this.parts) part.channelPressure?.(value, time);
    return this;
  }

  releaseAll() {
    for (const part of this.parts) part.releaseAll?.();
    return this;
  }

  dispose() {
    for (const part of this.parts) part.dispose?.();
    this.output.dispose();
    return this;
  }
}
