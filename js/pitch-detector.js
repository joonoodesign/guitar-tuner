/**
 * MPM 기반 기타 피치 분석 & 음정 매핑 모듈 (v11)
 * - 순수 JS O(N log N) MPM 코어(js/mpm-core.js) 래핑
 * - AudioWorklet 소음측정(SPL: snrDb, meterLevel, noiseFloorNorm, isAttack, isClipped) 메타데이터 보존 전달
 * - 기존 회귀 테스트 호환(ensurePitchEngine, detectPitchYIN, analyzeGuitarPitch) 100% 유지
 */

import { detectPitchMPM } from './mpm-core.js?v=20261226_11';

export const A4_FREQ = 440.0;

export const NOTE_NAMES_SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

export const GUITAR_STRINGS = [
  { id: 'E2', number: 6, label: 'E', displayNote: 'E', displaySub: '2', freq: 82.4069, midi: 40, side: 'left', row: 2 },
  { id: 'A2', number: 5, label: 'A', displayNote: 'A', displaySub: '', freq: 110.0000, midi: 45, side: 'left', row: 1 },
  { id: 'D3', number: 4, label: 'D', displayNote: 'D', displaySub: '', freq: 146.8324, midi: 50, side: 'left', row: 0 },
  { id: 'G3', number: 3, label: 'G', displayNote: 'G', displaySub: '', freq: 195.9977, midi: 55, side: 'right', row: 0 },
  { id: 'B3', number: 2, label: 'B', displayNote: 'B', displaySub: '', freq: 246.9417, midi: 59, side: 'right', row: 1 },
  { id: 'E4', number: 1, label: 'E', displayNote: 'E', displaySub: '4', freq: 329.6276, midi: 64, side: 'right', row: 2 },
];

export const IN_TUNE_CENTS = 2.5;

export async function ensurePitchEngine() {
  return true;
}

export function calculateRMS(buffer) {
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) {
    const v = buffer[i];
    sum += v * v;
  }
  return Math.sqrt(sum / buffer.length);
}

export function centsBetween(freq, targetFreq) {
  return 1200 * Math.log2(freq / targetFreq);
}

export function detectPitchYIN(buffer, sampleRate, options = {}) {
  const {
    minFreq = 58.0,
    maxFreq = 1100.0,
    rmsGate = 0.00018,
    minConfidence = 0.74,
  } = options;

  const res = detectPitchMPM(buffer, sampleRate, {
    minFreq,
    maxFreq,
    rmsGate,
    minClarity: minConfidence,
    lowVolumeRms: 0.0012,
    lowVolumeMinClarity: Math.max(minConfidence, 0.80),
    peakThresholdRatio: 0.92,
  });

  return {
    detected: res.detected,
    frequency: res.frequency,
    confidence: res.clarity,
    rms: res.rms,
  };
}

export function frequencyToChromatic(freq, a4 = A4_FREQ) {
  const midiFloat = 69 + 12 * Math.log2(freq / a4);
  const midiNearest = Math.round(midiFloat);
  const targetFreq = a4 * Math.pow(2, (midiNearest - 69) / 12);
  const cents = centsBetween(freq, targetFreq);
  const noteIndex = ((midiNearest % 12) + 12) % 12;
  const octave = Math.floor(midiNearest / 12) - 1;

  return {
    noteName: NOTE_NAMES_SHARP[noteIndex],
    noteIndex,
    octave,
    midi: midiNearest,
    targetFreq,
    cents,
  };
}

export function findNearestGuitarString(freq) {
  let best = GUITAR_STRINGS[0];
  let minAbsCents = Infinity;

  for (const str of GUITAR_STRINGS) {
    const absCents = Math.abs(centsBetween(freq, str.freq));
    if (absCents < minAbsCents) {
      minAbsCents = absCents;
      best = str;
    }
  }
  return best;
}

export function formatPitchReading(pitch, config = {}) {
  const {
    mode = 'acoustic',
    autoString = true,
    lockedStringNumber = 6,
    inTuneCents = IN_TUNE_CENTS,
  } = config;

  const splMeta = {
    snrDb: pitch && typeof pitch.snrDb === 'number' ? pitch.snrDb : undefined,
    meterLevel: pitch && typeof pitch.meterLevel === 'number' ? pitch.meterLevel : undefined,
    noiseFloorNorm: pitch && typeof pitch.noiseFloorNorm === 'number' ? pitch.noiseFloorNorm : undefined,
    isAttack: Boolean(pitch && pitch.isAttack),
    isClipped: Boolean(pitch && pitch.isClipped),
    phaseLocked: Boolean(pitch && pitch.phaseLocked),
  };

  if (!pitch || !pitch.detected) {
    return {
      detected: false,
      rms: pitch ? pitch.rms : 0,
      confidence: pitch && typeof pitch.confidence === 'number' ? pitch.confidence : 0,
      ...splMeta,
    };
  }

  if (mode === 'chromatic') {
    const chr = frequencyToChromatic(pitch.frequency);
    const inTune = Math.abs(chr.cents) <= inTuneCents;
    const direction = inTune ? 'ok' : chr.cents < 0 ? 'up' : 'down';
    const rounded = Math.round(chr.cents);
    return {
      detected: true,
      mode,
      frequency: pitch.frequency,
      confidence: pitch.confidence,
      rms: pitch.rms,
      cents: chr.cents,
      displayValue: Object.is(rounded, -0) ? 0 : rounded,
      inTune,
      direction,
      coachingText: getCoachingText(direction, chr.cents),
      chromatic: chr,
      stringInfo: null,
      ...splMeta,
    };
  }

  const stringInfo = autoString
    ? findNearestGuitarString(pitch.frequency)
    : GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];

  const cents = centsBetween(pitch.frequency, stringInfo.freq);
  const inTune = Math.abs(cents) <= inTuneCents;
  const direction = inTune ? 'ok' : cents < 0 ? 'up' : 'down';
  const rounded = Math.round(cents);

  return {
    detected: true,
    mode,
    frequency: pitch.frequency,
    confidence: pitch.confidence,
    rms: pitch.rms,
    cents,
    displayValue: Object.is(rounded, -0) ? 0 : rounded,
    inTune,
    direction,
    coachingText: getCoachingText(direction, cents),
    stringInfo,
    chromatic: null,
    ...splMeta,
  };
}

export function analyzeGuitarPitch(buffer, sampleRate, config = {}) {
  const {
    mode = 'acoustic',
    inTuneCents = IN_TUNE_CENTS,
  } = config;

  const rmsGate = mode === 'electric' ? 0.00010 : 0.00018;
  const pitch = detectPitchYIN(buffer, sampleRate, {
    rmsGate,
    minFreq: mode === 'chromatic' ? 58 : 68,
    maxFreq: mode === 'chromatic' ? 1100 : 750,
    minConfidence: 0.74,
  });

  return formatPitchReading(pitch, { ...config, inTuneCents });
}

export function getCoachingText(direction, cents) {
  if (direction === 'ok') return '정확합니다!';
  const strong = Math.abs(cents) > 25;
  if (direction === 'up') {
    return strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)';
  }
  return strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';
}
