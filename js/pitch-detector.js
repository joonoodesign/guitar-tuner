/**
 * 고정밀 기타 피치 검출 모듈 (YIN 차분 정규화 + 포물선 서브샘플 보간)
 * - 6번줄 E2(82.41Hz) 소형 마이크 배음(2·3배음 우세) 옥타브 튐 방지
 * - 통기타 / 일렉기타(언플러그드 저음량) / 크로매틱 3종 모드 지원
 */

export const A4_FREQ = 440.0;

export const NOTE_NAMES_SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

/**
 * 표준 기타 6현 (EADGBE) 정의
 * 영상(GuitarTuna) 레이아웃 기준: 좌측 상→하 D(4), A(5), E(6) / 우측 상→하 G(3), B(2), E(1)
 */
export const GUITAR_STRINGS = [
  { id: 'E2', number: 6, label: 'E', displayNote: 'E', displaySub: '2', freq: 82.4069, midi: 40, side: 'left', row: 2 },
  { id: 'A2', number: 5, label: 'A', displayNote: 'A', displaySub: '', freq: 110.0000, midi: 45, side: 'left', row: 1 },
  { id: 'D3', number: 4, label: 'D', displayNote: 'D', displaySub: '', freq: 146.8324, midi: 50, side: 'left', row: 0 },
  { id: 'G3', number: 3, label: 'G', displayNote: 'G', displaySub: '', freq: 195.9977, midi: 55, side: 'right', row: 0 },
  { id: 'B3', number: 2, label: 'B', displayNote: 'B', displaySub: '', freq: 246.9417, midi: 59, side: 'right', row: 1 },
  { id: 'E4', number: 1, label: 'E', displayNote: 'E', displaySub: '4', freq: 329.6276, midi: 64, side: 'right', row: 2 },
];

export const IN_TUNE_CENTS = 4.5;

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
 * YIN 알고리즘 기반 기본 주파수(f0) 검출
 */
export function detectPitchYIN(buffer, sampleRate, options = {}) {
  const {
    minFreq = 55.0,   // 많이 풀린 6번줄(A1 근처)까지 커버
    maxFreq = 1050.0, // 하이프렛 및 크로매틱 고음 커버
    yinThreshold = 0.13,
    maxConfidenceThreshold = 0.19, // 신뢰도 81% 미만(주변 소음·잔향 끝물) 과감히 차단
    rmsGate = 0.013,
  } = options;

  const rms = calculateRMS(buffer);
  if (rms < rmsGate) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  const tauMax = Math.min(Math.floor(buffer.length / 2), Math.ceil(sampleRate / minFreq));
  const windowSize = Math.min(buffer.length - tauMax - 1, 1700);

  if (windowSize <= tauMin) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  const diff = new Float32Array(tauMax + 1);
  const cmndf = new Float32Array(tauMax + 1);
  cmndf[0] = 1;

  // 1) 차분 함수 d(tau) 계산
  for (let tau = 1; tau <= tauMax; tau++) {
    let sum = 0;
    for (let i = 0; i < windowSize; i++) {
      const delta = buffer[i] - buffer[i + tau];
      sum += delta * delta;
    }
    diff[tau] = sum;
  }

  // 2) 누적 평균 정규화 차분 함수 d'(tau)
  let runningSum = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    runningSum += diff[tau];
    cmndf[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
  }

  // 3) 첫 임계값 이하 골짜기(Local Minimum) 탐색
  let tauEstimate = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (cmndf[tau] < yinThreshold) {
      while (tau + 1 <= tauMax && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      tauEstimate = tau;
      break;
    }
  }

  // 4) 임계 미달 시 전체 최소점 폴백
  if (tauEstimate === -1) {
    let minVal = Infinity;
    let minTau = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (cmndf[tau] < minVal) {
        minVal = cmndf[tau];
        minTau = tau;
      }
    }
    if (minTau !== -1 && minVal < maxConfidenceThreshold) {
      tauEstimate = minTau;
    }
  }

  if (tauEstimate === -1) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  // 포물선 보간 최소값 헬퍼 (정수 샘플 격자 위상 오차 제거)
  const interpolatedCmndf = (idx) => {
    if (idx <= 1 || idx >= tauMax) return cmndf[idx];
    const s0 = cmndf[idx - 1];
    const s1 = cmndf[idx];
    const s2 = cmndf[idx + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      const delta = (s2 - s0) / denom;
      if (Math.abs(delta) < 1) {
        return Math.max(0, s1 - 0.25 * (s0 - s2) * delta);
      }
    }
    return s1;
  };

  // 4-B) ★ 서브하모닉(2·tau, 3·tau, 4·tau) 기본파 복원 검증
  // 진짜 고음(예: 1번줄 E4)은 tauEstimate 자체에서 이미 보간 cmndf가 0에 수렴(<0.015)하므로 나눗셈 금지.
  // 반면 기본파가 감쇠해 배음(T0/2, T0/3)에 걸린 저음현은 tauEstimate에 홀수 배음 잔차(>0.018)가 남고 정수배 주기(k*tau)에서 잔차가 소멸함.
  let bestFundamentalTau = tauEstimate;
  let bestCmndf = interpolatedCmndf(tauEstimate);

  if (bestCmndf > 0.016) {
    for (const mult of [2, 3, 4]) {
      const center = Math.round(tauEstimate * mult);
      if (center > tauMax) break;
      const searchRadius = Math.max(3, Math.round(tauEstimate * 0.06));
      const lo = Math.max(tauMin, center - searchRadius);
      const hi = Math.min(tauMax, center + searchRadius);

      let subTau = -1;
      let subMinVal = Infinity;
      for (let t = lo; t <= hi; t++) {
        if (cmndf[t] < subMinVal) {
          subMinVal = cmndf[t];
          subTau = t;
        }
      }

      if (subTau !== -1) {
        const subInterp = interpolatedCmndf(subTau);
        if (subInterp < maxConfidenceThreshold && subInterp < bestCmndf * 0.45 && (bestCmndf - subInterp) > 0.015) {
          bestFundamentalTau = subTau;
          bestCmndf = subInterp;
        }
      }
    }
  }
  tauEstimate = bestFundamentalTau;

  // 5) 포물선 서브샘플 정밀 보간 (raw diff 기준으로 위상 왜곡 최소화)
  let betterTau = tauEstimate;
  if (tauEstimate > 1 && tauEstimate < tauMax) {
    const s0 = diff[tauEstimate - 1];
    const s1 = diff[tauEstimate];
    const s2 = diff[tauEstimate + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      const delta = (s2 - s0) / denom;
      if (Math.abs(delta) < 1) {
        betterTau = tauEstimate + delta;
      }
    }
  }

  const frequency = sampleRate / betterTau;
  const confidence = Math.max(0, Math.min(1, 1 - cmndf[tauEstimate]));

  if (frequency < minFreq || frequency > maxFreq) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  return { detected: true, frequency, confidence, rms };
}

/**
 * 임의 주파수를 12반음 크로매틱 음계로 변환
 */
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

/**
 * 가장 가까운 표준 기타 줄 탐색
 */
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

/**
 * 기타 튜너 통합 판정 (통기타 / 일렉기타 / 크로매틱 + 자동/수동 줄 추적)
 */
export function analyzeGuitarPitch(buffer, sampleRate, config = {}) {
  const {
    mode = 'acoustic', // 'acoustic' | 'electric' | 'chromatic'
    autoString = true,
    lockedStringNumber = 6,
    inTuneCents = IN_TUNE_CENTS,
  } = config;

  // 배경 생활소음·손가락 마찰음을 걸러내고 확실한 타현만 포착하는 안정화 게이트
  const rmsGate = mode === 'electric' ? 0.0042 : 0.0135;
  const pitch = detectPitchYIN(buffer, sampleRate, {
    rmsGate,
    minFreq: 55,
    maxFreq: mode === 'chromatic' ? 1100 : 520,
  });

  if (!pitch.detected) {
    return { detected: false, rms: pitch.rms };
  }

  if (mode === 'chromatic') {
    const chr = frequencyToChromatic(pitch.frequency);
    const inTune = Math.abs(chr.cents) <= inTuneCents;
    const direction = inTune ? 'ok' : chr.cents < 0 ? 'up' : 'down';
    return {
      detected: true,
      mode,
      frequency: pitch.frequency,
      confidence: pitch.confidence,
      rms: pitch.rms,
      cents: chr.cents,
      displayValue: Math.round(chr.cents / 2), // GuitarTuna 감성 스케일 표시값 (-25 ~ +25)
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

  return {
    detected: true,
    mode,
    frequency: pitch.frequency,
    confidence: pitch.confidence,
    rms: pitch.rms,
    cents,
    displayValue: Math.round(cents / 2),
    inTune,
    direction,
    coachingText: getCoachingText(direction, cents),
    stringInfo,
    chromatic: null,
  };
}

function getCoachingText(direction, cents) {
  if (direction === 'ok') return '정확합니다!';
  const strong = Math.abs(cents) > 35;
  if (direction === 'up') {
    return strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)';
  }
  return strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';
}
