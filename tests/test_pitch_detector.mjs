import assert from 'node:assert/strict';
import {
  GUITAR_STRINGS,
  ensurePitchEngine,
  detectPitchYIN,
  analyzeGuitarPitch,
  centsBetween,
} from '../js/pitch-detector.js?v=20261226_12';
import { PitchStabilizer } from '../js/pitch-stabilizer.js?v=20261226_12';

const SAMPLE_RATE = 48000;
const BUFFER_SIZE = 2048;

function generateGuitarWave(freq, sampleRate = SAMPLE_RATE, length = BUFFER_SIZE, options = {}) {
  const { amp = 0.25, harmonics = [0.45, 1.0, 0.65, 0.35, 0.15], noiseLevel = 0.004 } = options;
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

// 1. 6현 정확도
for (const str of GUITAR_STRINGS) {
  const res = detectPitchYIN(generateGuitarWave(str.freq), SAMPLE_RATE, { rmsGate: 0.005 });
  assert.ok(res.detected, `${str.id} 미감지`);
  const err = Math.abs(centsBetween(res.frequency, str.freq));
  assert.ok(err < 0.35, `${str.id} 오차 초과: ${err.toFixed(3)}c`);
}

// 2. 제자리 진동 안정성
const stab = new PitchStabilizer();
const g3 = GUITAR_STRINGS.find((s) => s.number === 3);
const jitterSeq = [0.5, 34.0, -1.4, 1.3, -1.4, 1.2, -1.3, 1.4, -1.2, 1.3, -1.1, 1.2];
let lastOut = null;
for (let i = 0; i < jitterSeq.length; i++) {
  const f = g3.freq * Math.pow(2, jitterSeq[i] / 1200);
  const raw = analyzeGuitarPitch(generateGuitarWave(f), SAMPLE_RATE, { mode: 'acoustic', autoString: true });
  lastOut = stab.process(raw, 1000 + i * 11, { mode: 'acoustic', autoString: true });
}
assert.equal(lastOut.inTune, true);
assert.ok(Math.abs(lastOut.cents) < 2.0);

// 3. 비주기 소음 차단 (clarity 바이패스 0건)
for (const amp of [0.004, 0.02, 0.06]) {
  const noisy = new Float32Array(BUFFER_SIZE);
  let s = 99991;
  for (let i = 0; i < BUFFER_SIZE; i++) {
    s = (s * 16807) % 2147483647;
    noisy[i] = ((s / 2147483647) * 2 - 1) * amp;
  }
  const nRes = analyzeGuitarPitch(noisy, SAMPLE_RATE, { mode: 'acoustic', autoString: true });
  assert.equal(nRes.detected, false, `소음 amp=${amp} 통과됨`);
}

// 4. 연속 Chirp 페그 회전 (E2, E4)
for (const str of [GUITAR_STRINGS[0], GUITAR_STRINGS[5]]) {
  const totalSamples = Math.floor(SAMPLE_RATE * 1.5);
  const chirp = new Float32Array(totalSamples);
  let phase = 0;
  for (let i = 0; i < totalSamples; i++) {
    const frac = i / totalSamples;
    const c = -35 + 50 * frac;
    const f = str.freq * Math.pow(2, c / 1200);
    phase += (2 * Math.PI * f) / SAMPLE_RATE;
    chirp[i] = 0.22 * Math.exp(-frac * 1.4) * (0.55 * Math.sin(phase) + 0.90 * Math.sin(2 * phase + 0.3) + 0.45 * Math.sin(3 * phase + 0.6));
  }
  const cStab = new PitchStabilizer();
  let maxLag = 0;
  for (let pos = 0; pos + BUFFER_SIZE <= totalSamples; pos += 512) {
    const tMs = ((pos + 1024) / SAMPLE_RATE) * 1000;
    const trueCents = -35 + 50 * ((pos + 1024) / totalSamples);
    const raw = analyzeGuitarPitch(chirp.subarray(pos, pos + BUFFER_SIZE), SAMPLE_RATE, { mode: 'acoustic', autoString: true });
    const out = cStab.process(raw, 8000 + tMs, { mode: 'acoustic', autoString: true });
    assert.ok(out.detected, `${str.id} chirp 미감지`);
    assert.equal(out.stringInfo.id, str.id, `${str.id} chirp 줄 튐 -> ${out.stringInfo.id}`);
    if (pos > 2048) maxLag = Math.max(maxLag, Math.abs(trueCents - out.cents));
  }
  assert.ok(maxLag < 4.5, `${str.id} maxLag 초과: ${maxLag.toFixed(2)}c`);
}

console.log('ALL_PASS');
