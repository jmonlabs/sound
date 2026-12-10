import { test } from "node:test";
import assert from "node:assert/strict";
import { performPiece } from "../src/index.js";
import { createModuleInstrument } from "../src/module.js";

const ison = { format: "ison", version: "1.0", name: "self", sources: { live: { module: "x.js", instrument: "violin" } }, modes: { normal: { source: "live" } } };

test("performPiece gives an instrument that plays itself the piece's tempo", () => {
  const piece = { tempo: 72, tracks: [{ label: "vn", synth: ison, notes: [{ pitch: 69, time: 0, duration: 1 }] }, { label: "pad", synth: "PolySynth", notes: [] }] };
  const out = performPiece(piece);
  assert.equal(out.tracks[0].synth.tempo, 72);
  assert.equal(out.tracks[1], piece.tracks[1]);
});

test("a module instrument gets its source, the notes and the tempo, and plays what the track sends", async () => {
  const calls = [];
  globalThis.__moduleCalls = calls;
  const url = "data:text/javascript," + encodeURIComponent(`export function createInstrument(Tone, o) { globalThis.__moduleCalls.push(["create", o.instrument, o.notes.length, o.tempo, typeof o.faustwasm.library, o.faust]);
    return { loaded: Promise.resolve(), connect() {}, triggerAttack(n, t) { globalThis.__moduleCalls.push(["attack", n, t]); }, releaseAll() { globalThis.__moduleCalls.push(["all"]); }, dispose() {} }; }`);
  const Tone = { Gain: class { connect() {} disconnect() {} dispose() {} toDestination() {} }, getContext: () => null };
  const node = createModuleInstrument(Tone, { module: url, instrument: "violin" }, { notes: [{ pitch: 69 }, { pitch: 71 }], tempo: 90 });
  await node.loaded;
  node.triggerAttack("A4", 1.5); node.releaseAll();
  assert.deepEqual(calls, [["create", "violin", 2, 90, "string", null], ["attack", "A4", 1.5], ["all"]]);
});
