/**
 * 고정밀 실제 기타 피치 검출 모듈 (McLeod Pitch Method NSDF + Goertzel 스펙트럼 검증 v5)
 * - 고정 임계값 YIN이 실내 잔향/어택 노이즈에서 2T·3T(절반·1/3 저음)로 빠지던 문제를
 *   MPM(NSDF 양수 구간별 Key Maxima + 최고 피크 대비 0.88 상대 임계값)으로 근본 해결
 * - 6번줄 저음 감쇠 시 2배음(2*f0) 쏠림은 Goertzel 실측 스펙트럼(0.5f·1.5f 실존 여부)으로만 정밀 복원
 */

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

export const IN_TUNE_CENTS = 1.8;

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
 * Hann 윈도우 단일 빈 DFT 진폭(Goertzel/DFT Magnitude) 실측
 */
export function measureSpectralMagnitude(buffer, sampleRate, targetFreq, maxSamples = 3072) {
  if (targetFreq <= 20 || targetFreq >= sampleRate * 0.48) return 0;
  const N = Math.min(buffer.length, maxSamples);
  const omega = (2 * Math.PI * targetFreq) / sampleRate;
  let real = 0;
  let imag = 0;
  const invN1 = 1 / (N - 1);

  for (let n = 0; n < N; n++) {
    const w = 0.5 * (1 - Math.cos(2 * Math.PI * n * invN1));
    const s = buffer[n] * w;
    const angle = omega * n;
    real += s * Math.cos(angle);
    imag -= s * Math.sin(angle);
  }
  return Math.sqrt(real * real + imag * imag) / (N * 0.5);
}

/**
 * NSDF 피크 근처 포물선 서브샘플 보간 (최대점 탐색)
 */
function refinePeakParabolic(nsdf, tau, tauMax) {
  if (tau > 1 && tau < tauMax) {
    const y0 = nsdf[tau - 1];
    const y1 = nsdf[tau];
    const y2 = nsdf[tau + 1];
    const denom = 2 * (2 * y1 - y0 - y2);
    if (Math.abs(denom) > 1e-12) {
      const delta = (y2 - y0) / denom;
      if (Math.abs(delta) < 1) {
        const peakVal = y1 + 0.25 * (y2 - y0) * delta;
        return { tau: tau + delta, val: peakVal };
      }
    }
  }
  return { tau, val: nsdf[tau] };
}

/**
 * McLeod Pitch Method (NSDF 상대 임계 탐색) + Goertzel 스펙트럼 검증
 * (기존 호출 호환을 위해 함수명 detectPitchYIN 유지)
 */
export function detectPitchYIN(buffer, sampleRate, options = {}) {
  const {
    minFreq = 60.0,
    maxFreq = 1050.0,
    clarityThreshold = 0.74,   // 최소 주기 명확도 (실내 잔향 기타음 0.78~0.99 통과, 생활소음 <0.68 차단)
    relativeCutoff = 0.88,     // McLeod 표준 k=0.88 상대 피크 비율
    rmsGate = 0.0020,
  } = options;

  const rms = calculateRMS(buffer);
  if (rms < rmsGate) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  const tauMax = Math.min(Math.floor(buffer.length / 2), Math.ceil(sampleRate / minFreq));
  const W = Math.min(buffer.length - tauMax - 1, 1800);

  if (W <= tauMin) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  // 1) NSDF(tau) = 2 * r(tau) / m(tau) 계산
  const nsdf = new Float32Array(tauMax + 1);
  let baseSq = 0;
  for (let i = 0; i < W; i++) {
    baseSq += buffer[i] * buffer[i];
  }

  let shiftedSq = baseSq;
  for (let tau = 1; tau <= tauMax; tau++) {
    shiftedSq += buffer[W - 1 + tau] * buffer[W - 1 + tau] - buffer[tau - 1] * buffer[tau - 1];
    let acf = 0;
    for (let i = 0; i < W; i++) {
      acf += buffer[i] * buffer[i + tau];
    }
    const denom = baseSq + shiftedSq;
    nsdf[tau] = denom > 1e-12 ? (2 * acf) / denom : 0;
  }

  // 2) McLeod Key Maxima 추출: 음수->양수 영교차 이후 다음 음수 영교차 전까지의 구간별 최고 피크만 수집
  const keyMaxima = [];
  let inPositiveRegion = false;
  let curMaxTau = -1;
  let curMaxVal = -Infinity;

  // tauMin 이전에서 이미 양수 구간으로 시작했는지 체크하되, 첫 하강 경사(tau=0 자기상관 꼬리)는 건너뜀
  let startTau = tauMin;
  while (startTau <= tauMax && nsdf[startTau] > 0 && nsdf[startTau] >= nsdf[startTau - 1] === false) {
    startTau++;
  }

  for (let tau = startTau; tau <= tauMax; tau++) {
    const v = nsdf[tau];
    if (v > 0) {
      if (!inPositiveRegion) {
        inPositiveRegion = true;
        curMaxTau = tau;
        curMaxVal = v;
      } else if (v > curMaxVal) {
        curMaxVal = v;
        curMaxTau = tau;
      }
    } else if (inPositiveRegion) {
      if (curMaxTau >= tauMin) {
        keyMaxima.push(refinePeakParabolic(nsdf, curMaxTau, tauMax));
      }
      inPositiveRegion = false;
    }
  }
  if (inPositiveRegion && curMaxTau >= tauMin && curMaxTau < tauMax) {
    keyMaxima.push(refinePeakParabolic(nsdf, curMaxTau, tauMax));
  }

  if (keyMaxima.length === 0) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  // 3) 전체 최고 피크 대비 상대 임계값(0.88 * highestPeak)을 넘는 첫 번째(가장 짧은 주기) 피크 선택!
  let highestPeak = 0;
  for (const km of keyMaxima) {
    if (km.val > highestPeak) highestPeak = km.val;
  }

  if (highestPeak < clarityThreshold) {
    return { detected: false, frequency: 0, confidence: highestPeak, rms };
  }

  const threshold = Math.max(clarityThreshold * 0.92, highestPeak * relativeCutoff);
  let chosen = keyMaxima[0];
  for (const km of keyMaxima) {
    if (km.val >= threshold) {
      chosen = km;
      break;
    }
  }

  let fCand = sampleRate / chosen.tau;
  let confidence = Math.max(0, Math.min(1, chosen.val));

  // nsdf 국소 피크 직접 탐색 헬퍼 (실내 저주파 흔들림으로 영교차를 건너뛴 경우에도 피크 정밀 포착)
  const findLocalNsdfPeak = (centerTau) => {
    const c = Math.round(centerTau);
    const rad = Math.max(3, Math.round(centerTau * 0.08));
    const lo = Math.max(tauMin, c - rad);
    const hi = Math.min(tauMax - 1, c + rad);
    let bestT = -1;
    let bestV = -Infinity;
    for (let t = lo; t <= hi; t++) {
      if (nsdf[t] > bestV) {
        bestV = nsdf[t];
        bestT = t;
      }
    }
    return bestT !== -1 && bestV > 0.55 ? refinePeakParabolic(nsdf, bestT, tauMax) : null;
  };

  // 4) ★ 양방향 Goertzel 스펙트럼 배음 검증 (옥타브 위 2*f0 쏠림 & 유령 1/2·1/3 저음 빠짐 동시 차단!)
  // 4-A) 유령 1/3 서브하모닉 교정 (1f·2f·4f 에너지가 전무하고 3f만 존재할 때)
  if (fCand * 3 <= maxFreq) {
    const m3 = measureSpectralMagnitude(buffer, sampleRate, fCand * 3);
    if (m3 > 1e-5) {
      const mNon3 =
        measureSpectralMagnitude(buffer, sampleRate, fCand) +
        measureSpectralMagnitude(buffer, sampleRate, fCand * 2) +
        measureSpectralMagnitude(buffer, sampleRate, fCand * 4);
      if (mNon3 / m3 < 0.16) {
        const pk3 = findLocalNsdfPeak(chosen.tau / 3);
        if (pk3) {
          chosen = pk3;
          fCand = sampleRate / chosen.tau;
          confidence = Math.max(confidence, pk3.val);
        }
      }
    }
  }

  // 4-B) 유령 1/2 서브옥타브 교정 (1f·3f 홀수 배음이 전무하고 2f·4f만 존재할 때 -> 73Hz를 146Hz D3로 복원!)
  if (fCand * 2 <= maxFreq) {
    const mEven =
      measureSpectralMagnitude(buffer, sampleRate, fCand * 2) +
      measureSpectralMagnitude(buffer, sampleRate, fCand * 4);
    if (mEven > 1e-5) {
      const mOdd =
        measureSpectralMagnitude(buffer, sampleRate, fCand) +
        measureSpectralMagnitude(buffer, sampleRate, fCand * 3);
      if (mOdd / mEven < 0.13) {
        const pk2 = findLocalNsdfPeak(chosen.tau / 2);
        if (pk2) {
          chosen = pk2;
          fCand = sampleRate / chosen.tau;
          confidence = Math.max(confidence, pk2.val);
        }
      }
    }
  }

  // 4-C) 반대로 기본파가 약해져 2배음(2*f0) 옥타브 위로 튄 경우 교정
  const halfFreq = fCand * 0.5;
  if (halfFreq >= minFreq) {
    const mMain = measureSpectralMagnitude(buffer, sampleRate, fCand);
    if (mMain > 1e-6) {
      const mHalf = measureSpectralMagnitude(buffer, sampleRate, halfFreq);
      const mThreeHalf = measureSpectralMagnitude(buffer, sampleRate, fCand * 1.5);
      const mNoise = 0.5 * (
        measureSpectralMagnitude(buffer, sampleRate, fCand * 0.75) +
        measureSpectralMagnitude(buffer, sampleRate, fCand * 1.25)
      ) + 1e-7;

      const oddPeakSNR = Math.max(mHalf, mThreeHalf) / mNoise;
      const oddShare = (mHalf + mThreeHalf) / mMain;

      if (oddPeakSNR > 6.5 && oddShare > 0.14) {
        const pkSub = findLocalNsdfPeak(chosen.tau * 2);
        if (pkSub && pkSub.val >= clarityThreshold * 0.82) {
          chosen = pkSub;
          fCand = sampleRate / chosen.tau;
          confidence = Math.max(confidence, pkSub.val);
        }
      }
    }
  }

  if (fCand < minFreq || fCand > maxFreq) {
    return { detected: false, frequency: 0, confidence: 0, rms };
  }

  return { detected: true, frequency: fCand, confidence, rms };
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

export function analyzeGuitarPitch(buffer, sampleRate, config = {}) {
  const {
    mode = 'acoustic',
    autoString = true,
    lockedStringNumber = 6,
    inTuneCents = IN_TUNE_CENTS,
  } = config;

  const rmsGate = mode === 'electric' ? 0.0009 : 0.0020;
  const pitch = detectPitchYIN(buffer, sampleRate, {
    rmsGate,
    minFreq: 60,
    maxFreq: mode === 'chromatic' ? 1100 : 520,
    clarityThreshold: 0.74,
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
      displayValue: Math.round(chr.cents),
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
    displayValue: Math.round(cents),
    inTune,
    direction,
    coachingText: getCoachingText(direction, cents),
    stringInfo,
    chromatic: null,
  };
}

function getCoachingText(direction, cents) {
  if (direction === 'ok') return '정확합니다!';
  const strong = Math.abs(cents) > 25;
  if (direction === 'up') {
    return strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)';
  }
  return strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';
}
