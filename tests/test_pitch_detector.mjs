import assert from 'node:assert/strict';
import {
  GUITAR_STRINGS,
  ensurePitchEngine,
  detectPitchYIN,
  analyzeGuitarPitch,
  centsBetween,
} from '../js/pitch-detector.js';
import { PitchStabilizer } from '../js/pitch-stabilizer.js';

const SAMPLE_RATE = 48000;
const BUFFER_SIZE = 4096;

function generateGuitarWave(freq, sampleRate = SAMPLE_RATE, length = BUFFER_SIZE, options = {}) {
  const { amp = 0.25, harmonics = [0.45, 1.0, 0.65, 0.35, 0.15], noiseLevel = 0.005 } = options;
  const buf = new Float32Array(length);
  let seed = 1234567;
  const nextRand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    let s = 0;
    for (let h = 0; h < harmonics.length; h++) {
      const hf = freq * (h + 1);
      if (hf < sampleRate * 0.45) s += harmonics[h] * Math.sin(2 * Math.PI * hf * t + h * 0.3);
    }
    buf[i] = amp * (s / 2.2) + noiseLevel * nextRand();
  }
  return buf;
}

await ensurePitchEngine();

for (const str of GUITAR_STRINGS) {
  const res = detectPitchYIN(generateGuitarWave(str.freq), SAMPLE_RATE, { rmsGate: 0.01 });
  assert.ok(res.detected);
  assert.ok(Math.abs(centsBetween(res.frequency, str.freq)) < 0.35);
}

const stab = new PitchStabilizer();
const g3 = GUITAR_STRINGS.find((s) => s.number === 3);
const jitterSeq = [1.5, 34.0, -4.8, 4.9, -5.1, 4.6, -4.4, 4.2, -3.9, 4.1, -4.5, 3.8];
let lastOut = null;
for (let i = 0; i < jitterSeq.length; i++) {
  const f = g3.freq * Math.pow(2, jitterSeq[i] / 1200);
  const raw = analyzeGuitarPitch(generateGuitarWave(f), SAMPLE_RATE, { mode: 'acoustic', autoString: true });
  lastOut = stab.process(raw, 1000 + i * 36, { mode: 'acoustic', autoString: true });
}
assert.equal(lastOut.inTune, true);
assert.ok(Math.abs(lastOut.cents) < 1.0);
console.log('ALL_PASS');
