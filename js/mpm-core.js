/**
 * 순수 JS O(N log N) MPM (McLeod Pitch Method) 피치 검출 코어 (v12)
 * - Philip McLeod "A Smarter Way to Find Pitch" (NSDF + 첫 핵심 피크 선택 + 포물선 보간)
 * - 제로 의존성·무할당(Zero-GC) 순수 ES 모듈: AudioWorklet 오디오 스레드 & 메인 스레드 양쪽에서 동일 실행
 * - 16kHz ~ 384kHz 동적 피크 버퍼 확장 및 경계 가짜 피크 제외 내장
 */

const fftPlanCache = new Map();

function getFftPlan(size) {
  let plan = fftPlanCache.get(size);
  if (plan) return plan;

  const half = size >> 1;
  const cos = new Float32Array(half);
  const sin = new Float32Array(half);
  for (let i = 0; i < half; i++) {
    const angle = (-2 * Math.PI * i) / size;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }

  const bitRev = new Uint32Array(size);
  let bits = 0;
  for (let t = size; t > 1; t >>= 1) bits++;
  for (let i = 0; i < size; i++) {
    let r = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }

  plan = {
    size,
    cos,
    sin,
    bitRev,
    re: new Float32Array(size),
    im: new Float32Array(size),
  };
  fftPlanCache.set(size, plan);
  return plan;
}

function fftInPlace(re, im, plan, inverse) {
  const n = plan.size;
  const bitRev = plan.bitRev;
  const cos = plan.cos;
  const sin = plan.sin;

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < half; j++) {
        const idx = j * step;
        const wr = cos[idx];
        const wi = inverse ? -sin[idx] : sin[idx];
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wr - im[i + j + half] * wi;
        const vIm = re[i + j + half] * wi + im[i + j + half] * wr;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
    }
  }
}

let nsdfCache = null;
let peakTausBuf = new Int32Array(512);
let peakValsBuf = new Float32Array(512);

function writeMpmResult(out, detected, frequency, clarity, rms) {
  if (out) {
    out.detected = detected;
    out.frequency = frequency;
    out.clarity = clarity;
    out.rms = rms;
    return out;
  }
  return { detected, frequency, clarity, rms };
}

/**
 * MPM 피치 검출 실행 (2의 거듭제곱 버퍼, outObj 전달 시 Zero-GC 무할당 동작)
 */
export function detectPitchMPM(buffer, sampleRate, options = {}, outObj = null) {
  const {
    minFreq = 58.0,
    maxFreq = 1100.0,
    rmsGate = 0.00018,
    minClarity = 0.74,
    lowVolumeRms = 0.0012,
    lowVolumeMinClarity = 0.80,
    peakThresholdRatio = 0.92,
  } = options;

  const n = buffer.length;
  let sumSq = 0;
  let mean = 0;
  for (let i = 0; i < n; i++) {
    mean += buffer[i];
  }
  mean /= n;

  for (let i = 0; i < n; i++) {
    const v = buffer[i] - mean;
    sumSq += v * v;
  }

  const rms = Math.sqrt(sumSq / n);
  if (rms < rmsGate || !Number.isFinite(rms)) {
    return writeMpmResult(outObj, false, 0, 0, 0);
  }

  // 2*N zero-padded FFT로 선형 자기상관 r[tau] O(N log N) 정확 계산
  let fftSize = 1;
  while (fftSize < n * 2) fftSize <<= 1;
  const plan = getFftPlan(fftSize);
  const re = plan.re;
  const im = plan.im;

  for (let i = 0; i < n; i++) {
    re[i] = buffer[i] - mean;
    im[i] = 0;
  }
  for (let i = n; i < fftSize; i++) {
    re[i] = 0;
    im[i] = 0;
  }

  fftInPlace(re, im, plan, false);
  for (let i = 0; i < fftSize; i++) {
    re[i] = re[i] * re[i] + im[i] * im[i];
    im[i] = 0;
  }
  fftInPlace(re, im, plan, true);

  // NSDF[tau] = 2 * r[tau] / m[tau] (진폭 불변, [-1, 1] 범위)
  if (!nsdfCache || nsdfCache.length < n) {
    nsdfCache = new Float32Array(n);
  }
  const neededPeaks = Math.max(512, n >> 1);
  if (peakTausBuf.length < neededPeaks) {
    peakTausBuf = new Int32Array(neededPeaks);
    peakValsBuf = new Float32Array(neededPeaks);
  }
  const nsdf = nsdfCache;

  const maxTau = Math.min(n - 32, Math.ceil(sampleRate / minFreq));
  const minTau = Math.max(8, Math.floor(sampleRate / maxFreq));

  let m = 2 * sumSq;
  const minEnergy = Math.max(1e-12, sumSq * 1e-4);
  nsdf[0] = 1.0;
  for (let tau = 1; tau <= maxTau; tau++) {
    const a = buffer[n - tau] - mean;
    const b = buffer[tau - 1] - mean;
    m -= a * a + b * b;
    if (m > minEnergy) {
      const val = (2 * re[tau]) / m;
      nsdf[tau] = val > 1 ? 1 : val < -1 ? -1 : val;
    } else {
      nsdf[tau] = 0;
    }
  }

  // 첫 번째 양->음 zero-crossing 이후부터 양수 구간별 최대 피크(key maximum) 수집 (GC 0건)
  let tau = 1;
  while (tau < maxTau && nsdf[tau] > 0) {
    tau++;
  }

  let maxPeakVal = -1;
  let peakCount = 0;

  while (tau < maxTau) {
    // 음수 구간 스킵
    while (tau < maxTau && nsdf[tau] <= 0) {
      tau++;
    }
    if (tau >= maxTau) break;

    let bestTau = tau;
    let bestVal = nsdf[tau];
    while (tau < maxTau && nsdf[tau] > 0) {
      if (nsdf[tau] > bestVal) {
        bestVal = nsdf[tau];
        bestTau = tau;
      }
      tau++;
    }

    if (
      bestTau >= minTau &&
      bestTau < maxTau - 1 &&
      nsdf[bestTau] >= nsdf[bestTau - 1] &&
      nsdf[bestTau] >= nsdf[bestTau + 1] &&
      peakCount < peakTausBuf.length
    ) {
      peakTausBuf[peakCount] = bestTau;
      peakValsBuf[peakCount] = bestVal;
      peakCount++;
      if (bestVal > maxPeakVal) {
        maxPeakVal = bestVal;
      }
    }
  }

  if (peakCount === 0 || maxPeakVal <= 0) {
    return writeMpmResult(outObj, false, 0, 0, rms);
  }

  // MPM 핵심 규칙: 전체 최대 피크의 peakThresholdRatio(0.92) 이상인 첫 피크 선택
  const peakCutoff = maxPeakVal * peakThresholdRatio;
  let chosenIdx = -1;
  for (let i = 0; i < peakCount; i++) {
    if (peakValsBuf[i] >= peakCutoff) {
      chosenIdx = i;
      break;
    }
  }

  // 기음 물리 보정: 2배음이 압도적인 감쇠 구간에서 반주기(tau)는 기음 역위상으로 NSDF가 깎이고,
  // 온주기(2*tau)는 기음 동위상으로 보강되어 NSDF가 유의미하게(+0.020 이상) 더 큼 -> 온주기 채택
  if (chosenIdx >= 0) {
    const baseTau = peakTausBuf[chosenIdx];
    const baseVal = peakValsBuf[chosenIdx];
    for (let j = chosenIdx + 1; j < peakCount; j++) {
      const ratio = peakTausBuf[j] / baseTau;
      if (ratio >= 1.92 && ratio <= 2.08 && peakValsBuf[j] > baseVal + 0.020) {
        chosenIdx = j;
        break;
      }
    }
  }

  const chosenTau = chosenIdx >= 0 ? peakTausBuf[chosenIdx] : -1;

  if (chosenTau < 1 || chosenTau >= maxTau) {
    return writeMpmResult(outObj, false, 0, 0, rms);
  }

  // 3점 포물선 보간(Parabolic Interpolation)으로 서브샘플 정밀도 확보
  const y0 = nsdf[chosenTau - 1];
  const y1 = nsdf[chosenTau];
  const y2 = nsdf[chosenTau + 1];
  const denom = 2 * (y0 - 2 * y1 + y2);
  let refinedTau = chosenTau;
  let clarity = y1;

  if (Math.abs(denom) > 1e-12) {
    const delta = (y0 - y2) / denom;
    if (Math.abs(delta) < 1.0) {
      refinedTau = chosenTau + delta;
      clarity = y1 - 0.25 * (y0 - y2) * delta;
    }
  }

  clarity = Math.max(0, Math.min(1, clarity));

  // ★ 모든 음량에서 clarity 게이트 무조건 적용 (절대 바이패스 없음!)
  const requiredClarity = rms < lowVolumeRms ? Math.max(minClarity, lowVolumeMinClarity) : minClarity;
  if (clarity < requiredClarity) {
    return writeMpmResult(outObj, false, 0, clarity, rms);
  }

  const frequency = sampleRate / refinedTau;
  if (frequency < minFreq || frequency > maxFreq) {
    return writeMpmResult(outObj, false, 0, clarity, rms);
  }

  return writeMpmResult(outObj, true, frequency, clarity, rms);
}
