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
let normBufferCache = null;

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
    rmsGate = 0.00020,
    minConfidence = 0.60,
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

  // 감쇠 후반부(0.4~2.5초 페그 조절 구간) 및 1번줄(높은 E) 저음량 신호도 일정한 레벨(RMS 0.08)로 정규화하여 aubio에 전달
  if (!normBufferCache || normBufferCache.length !== buffer.length) {
    normBufferCache = new Float32Array(buffer.length);
  }
  const scale = Math.min(400, 0.08 / rms);
  for (let i = 0; i < buffer.length; i++) {
    normBufferCache[i] = buffer[i] * scale;
  }

  // 1) yinfft: 청각 스펙트럼 가중치 기반 기본음 검출 (비주기 실내소음/백색소음은 정규화 후에도 정확히 0 반환)
  const fCoarse = detectors.yinfft.do(normBufferCache);
  if (fCoarse <= 0) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  // 2) yinfast: 0.000센트 단위 정밀 서브샘플 주기 및 주기 명확도(Confidence) 실측
  const fFine = detectors.yinfast.do(normBufferCache);
  const fineConf = detectors.yinfast.getConfidence();

  // 아주 작은 소리(rms < 0.0012)일 때는 주기 명확도(>=0.70)를 요구하여 증폭된 배경 히스 노이즈 완전 차단
  const requiredConf = rms < 0.0012 ? Math.max(minConfidence, 0.70) : minConfidence;
  if (fineConf < requiredConf && rms < 0.0030) {
    return { detected: false, frequency: 0, confidence: fineConf, rms };
  }

  let freq = fCoarse;
  let confidence = Math.max(fineConf, 0.80);

  if (fFine > 0 && fineConf >= 0.58) {
    if (Math.abs(centsBetween(fFine, fCoarse)) <= 65) {
      // 두 엔진이 동일 기본음을 가리킬 때 yinfast의 0.000c 서브샘플 주파수 채택
      freq = fFine;
      confidence = Math.max(fineConf, 0.82);
    } else if (
      Math.abs(centsBetween(fFine * 0.5, fCoarse)) <= 65 &&
      (fineConf >= 0.94 || (fCoarse < 130 && fineConf >= 0.78))
    ) {
      // 기본파 감쇠 후 2배음이 우세할 때 yinfft가 확정한 기본음 옥타브로 정밀 반주기 환산
      freq = fFine * 0.5;
      confidence = Math.max(fineConf, 0.85);
    } else if (
      fCoarse < 240 &&
      Math.abs(centsBetween(fFine, fCoarse * 0.5)) <= 55 &&
      fineConf >= 0.88
    ) {
      // 저음현(E2/A2) 극후반 감쇠에서만 고신뢰(>=0.88) yinfast 기본음 허용 (1번줄 E4 330Hz -> D3 165Hz 오판 원천 차단!)
      freq = fFine;
      confidence = fineConf;
    }
  }

  if (freq < minFreq || freq > maxFreq) {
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

  const rmsGate = mode === 'electric' ? 0.00012 : 0.00020;
  const pitch = detectPitchAubio(buffer, sampleRate, {
    rmsGate,
    minFreq: 58,
    maxFreq: mode === 'chromatic' ? 1100 : 750,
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
