/**
 * Instruments that play themselves: an ison source `{ module: url, ... }` names a JavaScript module whose `createInstrument(Tone, options)` returns the instrument, a node
 * that Tone's tracks can play (connect, triggerAttack, triggerRelease, releaseAll, dispose, and `loaded`). The module gets the source's fields, the track's notes, the
 * piece's tempo (performPiece puts it on the ison) and where faustwasm is (`faustwasm: { library, compiler }`), for a module whose sound is Faust.
 *
 * Made for the bowed strings of matiere (strings/player/instrument.js): a string player reads the whole part before playing it.
 */
import { faustEngine } from "./faust.js";

export function createModuleInstrument(Tone, spec, { notes, tempo } = {}) {
  const output = new Tone.Gain(1);
  let inner = null;
  const node = {
    isModule: true,
    output,
    connect(destination) { output.connect(destination); return node; },
    disconnect() { output.disconnect(); return node; },
    toDestination() { output.toDestination(); return node; },
    set() { return node; },
    triggerAttack(...args) { inner?.triggerAttack?.(...args); return node; },
    triggerRelease(...args) { inner?.triggerRelease?.(...args); return node; },
    triggerAttackRelease(...args) { inner?.triggerAttackRelease?.(...args); return node; },
    releaseAll() { inner?.releaseAll?.(); return node; },
    dispose() { inner?.dispose?.(); output.dispose(); return node; },
  };
  node.loaded = (async () => {
    const mod = await import(/* @vite-ignore */ spec.module);
    const { module: _, ...options } = spec;
    inner = mod.createInstrument(Tone, { ...options, notes, tempo, faustwasm: faustEngine() });
    inner.connect(output);
    await inner.loaded;
  })();
  return node;
}
