/**
 * 0-위상 스펙트럼 위너 디노이저 · 고음현(1·2번줄) 역창 클린 복원 · 스케일 불변 배음 빗살 계측 모듈 (v12)
 * - 1) 비정규화 FFT 스케일 초기 시딩 부트스트랩 + 적응 상한 타임아웃으로 모든 마이크 바닥소음 즉시 수렴
 * - 2) 215~3300Hz 0-위상 소프트 위너 필터링 + 중앙 절반(hann>=0.5) 역창 무왜곡 파형 복원
 * - 3) 주파수 스케일 불변(82Hz~1100Hz 동일 척도) 배음 대 골짜기 집중도(combRatio, HVR, subHarmonicRatio) 산출
 * - AudioWorklet 오디오 스레드 무할당(Zero-GC) 고정 버퍼 및 사전 할당 출력 설계
 */

const TWO_PI = Math.PI * 2;
const SUB_RATIOS = new Float64Array([0.5, 1.25, 1.3333333, 1.5, 1.6666667, 1.75]);
const specPlanCache = new Map();

export function getSpectrumPlan(size) {
  let plan = specPlanCache.get(size);
  if (plan) return plan;

  const half = size >> 1;
  const qSize = size >> 2;
  const cos = new Float32Array(half);
  const sin = new Float32Array(half);
  for (let i = 0; i < half; i++) {
    const ang = (-TWO_PI * i) / size;
    cos[i] = Math.cos(ang);
    sin[i] = Math.sin(ang);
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
  const hann = new Float32Array(size);
  const invCenterHann = new Float32Array(half);
  const scale = TWO_PI / Math.max(1, size - 1);
  for (let i = 0; i < size; i++) {
    hann[i] = 0.5 * (1 - Math.cos(scale * i));
  }
  for (let i = 0; i < half; i++) {
    invCenterHann[i] = 1.0 / Math.max(0.45, hann[qSize + i]);
  }

  plan = {
    size,
    half,
    qSize,
    cos,
    sin,
    bitRev,
    hann,
    invCenterHann,
    re: new Float32Array(size),
    im: new Float32Array(size),
    wienerRe: new Float32Array(size),
    wienerIm: new Float32Array(size),
  };
  specPlanCache.set(size, plan);
  return plan;
}

export function fftTransform(re, im, plan, inverse) {
  const n = plan.size;
  const bitRev = plan.bitRev;
  const cos = plan.cos;
  const sin = plan.sin;

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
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
    const invN = 1.0 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
    }
  }
}

function sampleCleanBin(cleanSpec, maxBin, binPos) {
  if (binPos < 1 || binPos >= maxBin - 1) return 0;
  const i0 = Math.floor(binPos);
  const frac = binPos - i0;
  return cleanSpec[i0] * (1 - frac) + cleanSpec[i0 + 1] * frac;
}

function sampleMainLobe(cleanSpec, maxBin, binPos) {
  if (binPos < 1 || binPos >= maxBin - 1) return 0;
  const c = Math.round(binPos);
  let sum = cleanSpec[c];
  if (c > 1) sum += cleanSpec[c - 1] * 0.65;
  if (c + 1 < maxBin) sum += cleanSpec[c + 1] * 0.65;
  return Math.max(sum * 0.55, sampleCleanBin(cleanSpec, maxBin, binPos));
}

/**
 * 저음(82Hz)부터 크로매틱 고음(1100Hz)까지 빈 간격에 무관(Scale-Invariant)한 배음 빗살 지표 산출
 */
export function computeHarmonicCombMetrics(cleanSpec, maxBin, binHz, freq, outObj = null) {
  const out = outObj || { combRatio: 0, hvr: 0, subHarmonicRatio: 0, oddRatio: 0, f1Ratio: 0 };
  if (!Number.isFinite(freq) || freq <= 0 || binHz <= 0) {
    out.combRatio = 0;
    out.hvr = 0;
    out.subHarmonicRatio = 0;
    out.oddRatio = 0;
    out.f1Ratio = 0;
    return out;
  }
  const maxHarmFreq = Math.min(3350, maxBin * binHz * 0.96);
  const maxM = Math.min(7, Math.max(1, Math.floor(maxHarmFreq / freq)));

  let peakSum = 0;
  let oddSum = 0;
  let oddCnt = 0;
  let p1Val = 0;
  let valleySum = 0;
  let valleyCount = 0;

  for (let m = 1; m <= maxM; m++) {
    const hmFreq = freq * m * Math.sqrt(1 + 0.00012 * m * m);
    const bPeak = hmFreq / binHz;
    const pVal = sampleMainLobe(cleanSpec, maxBin, bPeak);
    peakSum += pVal;
    if (m === 1) p1Val = pVal;
    if ((m & 1) === 1) {
      oddSum += pVal;
      oddCnt++;
    }

    const offsets = m < maxM ? 2 : 1;
    for (let v = 0; v < offsets; v++) {
      const fracOff = v === 0 ? 0.5 : 0.34;
      const hvFreq = freq * (m + (v === 0 ? 0.5 : -0.36));
      const bVal = hvFreq / binHz;
      if (bVal >= 2 && bVal < maxBin - 1 && (m > 1 || v === 0)) {
        valleySum += sampleCleanBin(cleanSpec, maxBin, bVal) * (fracOff === 0.5 ? 1.0 : 0.8);
        valleyCount += (fracOff === 0.5 ? 1.0 : 0.8);
      }
    }
  }

  const meanPeak = peakSum / maxM;
  const meanValley = valleyCount > 0 ? valleySum / valleyCount : meanPeak * 0.5;
  const hvr = meanPeak / (meanValley + 1e-12);
  // 주파수 스케일 불변 배음 집중도: 백색소음(meanPeak≈meanValley)은 ~0.35, 순수 현 배음은 82~1100Hz 모두 0.75~0.99
  const combRatio = meanPeak / (meanPeak + 1.85 * meanValley + 1e-12);

  let subPeakMax = 0;
  if (freq > 205) {
    for (let r = 0; r < SUB_RATIOS.length; r++) {
      const sb = (freq * SUB_RATIOS[r]) / binHz;
      if (sb >= 2.5 && sb < maxBin - 2) {
        const val = sampleCleanBin(cleanSpec, maxBin, sb);
        if (val > subPeakMax) subPeakMax = val;
      }
    }
  }
  out.combRatio = combRatio;
  out.hvr = hvr;
  out.subHarmonicRatio = subPeakMax / (meanPeak + 1e-12);
  out.oddRatio = (oddCnt > 0 ? oddSum / oddCnt : 0) / (meanPeak + 1e-12);
  out.f1Ratio = p1Val / (meanPeak + 1e-12);
  return out;
}

export class SpectralWienerCleaner {
  constructor(windowSize = 2048) {
    const safeWin = Math.max(256, windowSize);
    this.windowSize = safeWin;
    this.highWinSize = safeWin >> 1;
    this.highLinear = new Float32Array(this.highWinSize);
    this.plan = getSpectrumPlan(safeWin);
    this.specBins = this.plan.half;
    this.rawPower = new Float32Array(this.specBins);
    this.noisePower = new Float32Array(this.specBins);
    this.cleanPower = new Float32Array(this.specBins);
    this._out = {
      highGateOpen: false,
      highSnrDb: 0,
      highHopRms: 0,
      highNoiseFloorRms: 0,
      hasCleanBassOnset: false,
      highOnsetNow: false,
      totalCleanE: 0,
      binHz: 23.4375,
      maxBin: 120,
      highBuffer: this.highLinear,
    };
    this.reset();
  }

  reset() {
    this.highLinear.fill(0);
    this.noisePower.fill(1e-9);
    this.cleanPower.fill(0);
    this.noiseAdaptSteps = 0;
    this.idleFreezeStreak = 0;
    this.prevRawHighSpecE = 0;
  }

  analyzeAndClean(linearWindow, sampleRate, opts = {}) {
    const {
      totalGain = 2.2,
      isTracking = false,
      isAttack = false,
      recentPluck = false,
      lockedFreq = 0,
      mode = 'acoustic',
    } = opts;

    const safeGain = Number.isFinite(totalGain) && totalGain > 0.15 ? totalGain : 2.2;
    const invGainSq = 1.0 / (safeGain * safeGain);
    const plan = this.plan;
    const n = plan.size;
    const re = plan.re;
    const im = plan.im;
    const hann = plan.hann;

    for (let i = 0; i < n; i++) {
      const v = linearWindow[i];
      re[i] = (Number.isFinite(v) ? v : 0) * hann[i];
      im[i] = 0;
    }
    fftTransform(re, im, plan, false);

    const binHz = sampleRate / n;
    const upperHz = mode === 'chromatic' ? 3400 : 2950;
    const maxBin = Math.min(this.specBins - 2, Math.ceil(upperHz / Math.max(1, binHz)));
    const bassMaxBin = Math.min(maxBin, Math.floor(210 / Math.max(1, binHz)));
    const highMinBin = Math.max(bassMaxBin + 1, Math.ceil(215 / Math.max(1, binHz)));

    let rawHighSpecE = 0;
    let noiseHighSpecE = 1e-12;
    for (let b = highMinBin; b <= maxBin; b++) {
      const p = (re[b] * re[b] + im[b] * im[b]) * invGainSq;
      if (Number.isFinite(p)) rawHighSpecE += p;
      noiseHighSpecE += this.noisePower[b];
    }

    // 초기 부트스트랩(noiseAdaptSteps < 6) 동안에는 동결 없이 실제 FFT 파워 스케일로 즉시 시딩 (Deadlock 원천 차단)
    const bootstrapped = this.noiseAdaptSteps >= 6;
    const highOnsetNow = bootstrapped &&
      rawHighSpecE > noiseHighSpecE * 3.2 &&
      rawHighSpecE > this.prevRawHighSpecE * 2.1;
    this.prevRawHighSpecE = rawHighSpecE;

    let freezeNoise = false;
    if (isTracking || isAttack || recentPluck || highOnsetNow) {
      freezeNoise = bootstrapped;
      this.idleFreezeStreak = 0;
    } else if (bootstrapped && rawHighSpecE > noiseHighSpecE * 3.2) {
      this.idleFreezeStreak++;
      // 비추적 상태에서 주변 배경소음 자체가 커진 경우 45홉(~0.48초) 후 동결을 풀어 새 소음 바닥에 정상 적응
      freezeNoise = this.idleFreezeStreak < 45;
    } else {
      this.idleFreezeStreak = 0;
    }

    const wRe = plan.wienerRe;
    const wIm = plan.wienerIm;
    wRe.fill(0);
    wIm.fill(0);

    let bassCleanSum = 0;
    let trebleCleanSum = 0;
    let top1 = 0;
    let top2 = 0;
    let top3 = 0;
    let trackedHarmPeakPost = 0;
    // 새 줄 어택/고역 급등 시에는 이전 줄의 combMask를 즉시 해제해 줄 전환 억압 방지
    const useCombMask = isTracking && !isAttack && !highOnsetNow && lockedFreq >= 195;

    for (let b = 1; b <= maxBin; b++) {
      const p = (re[b] * re[b] + im[b] * im[b]) * invGainSq;
      const safeP = Number.isFinite(p) ? p : 0;
      this.rawPower[b] = safeP;

      if (!freezeNoise) {
        if (this.noiseAdaptSteps === 0) {
          this.noisePower[b] = Math.max(1e-11, isAttack ? safeP * 0.15 : safeP);
        } else if (this.noiseAdaptSteps < 14) {
          this.noisePower[b] = 0.65 * this.noisePower[b] + 0.35 * Math.min(safeP, this.noisePower[b] * 6.0);
        } else {
          const capP = Math.min(safeP, this.noisePower[b] * 2.2);
          this.noisePower[b] = 0.88 * this.noisePower[b] + 0.12 * capP;
        }
      } else if (safeP < this.noisePower[b]) {
        this.noisePower[b] = 0.88 * this.noisePower[b] + 0.12 * safeP;
      }

      const post = safeP / Math.max(1e-12, this.noisePower[b]);
      if (b >= highMinBin) {
        if (post > top1) { top3 = top2; top2 = top1; top1 = post; }
        else if (post > top2) { top3 = top2; top2 = post; }
        else if (post > top3) { top3 = post; }
      }

      let inLockedHarmonic = false;
      if (useCombMask && b >= highMinBin) {
        const fBin = b * binHz;
        const harmOrder = Math.max(1, Math.round(fBin / lockedFreq));
        const relErr = Math.abs(fBin - harmOrder * lockedFreq) / (harmOrder * lockedFreq);
        if (harmOrder <= 6 && relErr <= 0.085) {
          inLockedHarmonic = true;
          if (harmOrder <= 3 && post > trackedHarmPeakPost) trackedHarmPeakPost = post;
        }
      }

      // 락온된 고음현 배음 빈은 약한 감쇠 꼬리까지 보존(0.72)하고 비배음 노이즈 빈은 강하게 차감(1.35)
      const alpha = inLockedHarmonic ? 0.72 : 1.35;
      const floorG = inLockedHarmonic ? 0.24 : 0.025;
      const g = Math.max(floorG, 1.0 - alpha / Math.max(alpha, post));
      const cleanP = safeP * g * g;
      this.cleanPower[b] = cleanP;

      if (b >= 3 && b <= bassMaxBin) {
        bassCleanSum += cleanP;
      } else if (b >= highMinBin) {
        trebleCleanSum += cleanP;
        const combMask = useCombMask ? (inLockedHarmonic ? 1.0 : 0.16) : 1.0;
        const hGain = g * combMask;
        wRe[b] = re[b] * hGain;
        wIm[b] = im[b] * hGain;
        wRe[n - b] = wRe[b];
        wIm[n - b] = -wIm[b];
      }
    }

    if (!freezeNoise) {
      this.noiseAdaptSteps++;
    }

    fftTransform(wRe, wIm, plan, true);
    const qSize = plan.qSize;
    const invHann = plan.invCenterHann;
    const hWin = this.highWinSize;
    let cleanHighSq = 0;
    for (let i = 0; i < hWin; i++) {
      const sample = wRe[qSize + i] * invHann[i];
      const safeS = Number.isFinite(sample) ? sample : 0;
      this.highLinear[i] = safeS;
      cleanHighSq += safeS * safeS;
    }

    let updatedNoiseHighE = 1e-12;
    for (let b = highMinBin; b <= maxBin; b++) updatedNoiseHighE += this.noisePower[b];

    const cleanHighRms = Math.sqrt(cleanHighSq / Math.max(1, hWin));
    const rawHighBandSnr = (rawHighSpecE + 1e-12) / updatedNoiseHighE;
    const meanTopPost = (top1 + top2 + top3) / 3.0;
    const effHighLinSnr = isTracking
      ? Math.max(rawHighBandSnr, trackedHarmPeakPost * 0.72, meanTopPost * 0.45)
      : Math.max(rawHighBandSnr, meanTopPost * 0.22);
    const highSnrDb = 10 * Math.log10(Math.max(1e-4, effHighLinSnr));

    const baseMinCleanRms = mode === 'electric' ? 0.000028 : 0.000040;
    const minCleanRms = isTracking ? baseMinCleanRms * 0.52 : baseMinCleanRms;
    const reqHighSnrDb = isTracking ? 1.4 : 4.6;
    const out = this._out;
    out.highGateOpen = cleanHighRms >= minCleanRms && highSnrDb >= reqHighSnrDb;
    out.highSnrDb = highSnrDb;
    out.highHopRms = cleanHighRms;
    out.highNoiseFloorRms = minCleanRms * 0.6;
    out.hasCleanBassOnset = bassCleanSum > trebleCleanSum * 0.34 && bassCleanSum > updatedNoiseHighE * 1.6;
    out.highOnsetNow = highOnsetNow;
    out.totalCleanE = bassCleanSum + trebleCleanSum;
    out.binHz = binHz;
    out.maxBin = maxBin;
    return out;
  }
}
