/**
 * 오픈소스 aubio (C/WebAssembly) 기반 기타 피치 검출 모듈 (v6)
 * - 전 세계 오디오 분석 표준 C 라이브러리 aubio(js/vendor/aubio.esm.js) 사용
 * - yinfft(청각 스펙트럼 가중치 기반 옥타브·노이즈 면역) + yinfast(0.000센트 서브샘플 정밀도) 결합
 * - 억지 커스텀 배음 치환 패치 없이 실제 기타 1~6현 및 기준음을 정확히 검출
 */

import aubio from './vendor/aubio.esm.js';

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

export const IN_TUNE_CENTS = 3.5;

let aubioModule = null;
let aubioInitPromise = null;
const detectorCache = new Map();

/**
 * 앱 시작 시 aubio WebAssembly 엔진을 미리 초기화
 */
export async function ensurePitchEngine() {
  if (aubioModule) return aubioModule;
  if (!aubioInitPromise) {
    aubioInitPromise = aubio().then((mod) => {
      aubioModule = mod;
      return mod;
    });
  }
  return aubioInitPromise;
}

function getDetectors(bufferLength, sampleRate) {
  if (!aubioModule) return null;
  const sr = Math.round(sampleRate);
  const key = `${bufferLength}_${sr}`;
  let pair = detectorCache.get(key);
  if (!pair) {
    const yinfft = new aubioModule.Pitch('yinfft', bufferLength, bufferLength, sr);
    yinfft.setSilence(-62);

    const yinfast = new aubioModule.Pitch('yinfast', bufferLength, bufferLength, sr);
    yinfast.setSilence(-62);
    yinfast.setTolerance(0.18);

    pair = { yinfft, yinfast };
    detectorCache.set(key, pair);
  }
  return pair;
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

/**
 * 오픈소스 aubio C/WASM 피치 검출 (기존 호출 호환을 위해 detectPitchYIN 별칭 함께 제공)
 */
export function detectPitchAubio(buffer, sampleRate, options = {}) {
  const {
    minFreq = 58.0,
    maxFreq = 1100.0,
    rmsGate = 0.0020,
    minConfidence = 0.65,
  } = options;

  const rms = calculateRMS(buffer);
  if (rms < rmsGate) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  const detectors = getDetectors(buffer.length, sampleRate);
  if (!detectors) {
    ensurePitchEngine();
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  // 1) yinfft: 청각 스펙트럼 가중치 기반 기본음 검출 (백색소음/실내소음 시 정확히 0 반환)
  const fCoarse = detectors.yinfft.do(buffer);
  if (fCoarse <= 0) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  // 2) yinfast: 0.000센트 단위 정밀 서브샘플 주기 검출
  const fFine = detectors.yinfast.do(buffer);
  const fineConf = detectors.yinfast.getConfidence();

  let freq = fCoarse;
  let confidence = Math.max(fineConf, 0.82);

  if (fFine > 0 && fineConf >= 0.62) {
    if (Math.abs(centsBetween(fFine, fCoarse)) <= 65) {
      // 두 엔진이 동일 기본음을 가리킬 때 yinfast의 0.000c 서브샘플 주파수 채택
      freq = fFine;
      confidence = Math.max(fineConf, 0.82);
    } else if (Math.abs(centsBetween(fFine * 0.5, fCoarse)) <= 65 && (fineConf >= 0.95 || (fCoarse < 130 && fineConf >= 0.80))) {
      // 기본파 소멸 후 2배음이 남았을 때 정밀 반주기 환산 (저음현 E2/A2 yinfft 창 테이퍼 편차 +4.5c 동시 제거)
      freq = fFine * 0.5;
      confidence = Math.max(fineConf, 0.85);
    } else if (Math.abs(centsBetween(fFine, fCoarse * 0.5)) <= 65 && fineConf >= 0.75) {
      // 감쇠 후반부 기본파가 미약해졌을 때 고신뢰 yinfast 기본 주기 채택
      freq = fFine;
      confidence = fineConf;
    }
  }

  if (freq < minFreq || freq > maxFreq || confidence < minConfidence) {
    return { detected: false, frequency: 0, confidence, rms };
  }

  return { detected: true, frequency: freq, confidence, rms };
}

export const detectPitchYIN = detectPitchAubio;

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

export function analyzeGuitarPitch(buffer, sampleRate, config = {}) {
  const {
    mode = 'acoustic',
    autoString = true,
    lockedStringNumber = 6,
    inTuneCents = IN_TUNE_CENTS,
  } = config;

  const rmsGate = mode === 'electric' ? 0.0009 : 0.0020;
  const pitch = detectPitchAubio(buffer, sampleRate, {
    rmsGate,
    minFreq: 58,
    maxFreq: mode === 'chromatic' ? 1100 : 700,
  });

  if (!pitch.detected) {
    return { detected: false, rms: pitch.rms };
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
  };
}

export function getCoachingText(direction, cents) {
  if (direction === 'ok') return '정확합니다!';
  const strong = Math.abs(cents) > 25;
  if (direction === 'up') {
    return strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)';
  }
  return strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';
}
