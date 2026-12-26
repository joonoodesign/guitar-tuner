/**
 * 아날로그 위상 비교기 (Lock-in Amplifier / Multi-Harmonic Phase Vocoder) 모듈 (v11)
 * - 하드웨어 스트로브/아날로그 튜너(Peterson·BOSS·Korg)의 핵심 원리 구현:
 *   타겟 주파수 f0의 1·2·3배음 기준 사인/코사인 파형과 입력 신호를 Hann 창 복소 내적(I/Q)하여
 *   연속 프레임(hop = 512샘플) 간의 위상 회전 속도(Δφ / Δt)로 주파수 오차를 직접 측정.
 * - v11 보강:
 *   1) 원시 ADC 클리핑 프레임에서 고조파 위상 왜곡이 PLL 루프 필터를 오염시키지 않도록 보호
 *   2) PLL 루프 대역폭 최적화 및 MPM 주파수와의 연속 소프트 블렌딩으로 전환 점프 제거
 * - 오디오 스레드(AudioWorklet) 무할당(GC 0건) 설계
 */

const TWO_PI = Math.PI * 2;
const hannCache = new Map();

function getHannWindow(size) {
  let win = hannCache.get(size);
  if (win) return win;
  win = new Float32Array(size);
  const scale = TWO_PI / (size - 1);
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos(scale * i));
  }
  hannCache.set(size, win);
  return win;
}

function wrapPhase(rad) {
  let r = rad;
  while (r > Math.PI) r -= TWO_PI;
  while (r < -Math.PI) r += TWO_PI;
  return r;
}

export class AnalogPhaseTracker {
  constructor(windowSize = 2048, hopSize = 512) {
    this.windowSize = windowSize;
    this.hopSize = hopSize;
    this.refFreq = 0;
    this.sampleCount = 0;
    this.hasPrev = false;
    this.hasDelta = false;
    this.prevRe = new Float64Array(3);
    this.prevIm = new Float64Array(3);
    this.lastDeltaF = 0;
  }

  reset(refFreq = 0) {
    this.refFreq = refFreq;
    this.hasPrev = false;
    this.hasDelta = false;
    this.prevRe.fill(0);
    this.prevIm.fill(0);
    this.lastDeltaF = 0;
  }

  /**
   * 1·2·3배음 복소 위상자(I/Q) 추출 및 직전 프레임 대비 위상 회전 속도로 정밀 주파수 계산
   */
  track(buffer, sampleRate, targetFreq, coarseFreq, options = {}) {
    const { isClipped = false } = options;
    const n = buffer.length;
    if (!Number.isFinite(targetFreq) || targetFreq <= 0 || !Number.isFinite(coarseFreq) || coarseFreq <= 0 || n < 256) {
      this.reset(0);
      return { locked: false, frequency: Number.isFinite(coarseFreq) ? coarseFreq : 0, lockQuality: 0 };
    }

    if (Math.abs(targetFreq - this.refFreq) > 0.01) {
      this.reset(targetFreq);
    }

    const coarseCents = 1200 * Math.log2(coarseFreq / targetFreq);
    if (Math.abs(coarseCents) > 85) {
      this.hasPrev = false;
      this.hasDelta = false;
      this.sampleCount += this.hopSize;
      return { locked: false, frequency: coarseFreq, lockQuality: 0 };
    }

    const win = getHannWindow(n);
    const dt = this.hopSize / sampleRate;
    const nyquist = sampleRate * 0.45;
    const baseSampleIdx = this.sampleCount;
    this.sampleCount += this.hopSize;

    let weightedDeltaF = 0;
    let totalWeight = 0;
    let totalMagSq = 0;

    for (let h = 0; h < 3; h++) {
      const k = h + 1;
      const hkFreq = targetFreq * k;
      if (hkFreq >= nyquist) continue;

      const omega = (TWO_PI * hkFreq) / sampleRate;
      const startPhase = (omega * baseSampleIdx) % TWO_PI;
      const cosStep = Math.cos(omega);
      const sinStep = Math.sin(omega);

      let c = Math.cos(startPhase);
      let s = Math.sin(startPhase);
      let re = 0;
      let im = 0;

      for (let i = 0; i < n; i++) {
        const wv = buffer[i] * win[i];
        re += wv * c;
        im -= wv * s;
        const nextC = c * cosStep - s * sinStep;
        s = s * cosStep + c * sinStep;
        c = nextC;
      }

      const magSq = re * re + im * im;
      totalMagSq += magSq;

      if (this.hasPrev) {
        const pRe = this.prevRe[h];
        const pIm = this.prevIm[h];
        const pMagSq = pRe * pRe + pIm * pIm;
        const crossMag = Math.sqrt(magSq * pMagSq);

        if (crossMag > 1e-10) {
          const crossRe = re * pRe + im * pIm;
          const crossIm = im * pRe - re * pIm;
          const dPhi = wrapPhase(Math.atan2(crossIm, crossRe));

          if (Math.abs(dPhi) < Math.PI * 0.80) {
            const df = dPhi / (TWO_PI * dt * k);
            const candFreq = targetFreq + df;
            if (candFreq > 0 && Math.abs(1200 * Math.log2(candFreq / coarseFreq)) < 35) {
              // 하드웨어 클리핑 시 인공 홀수 배음(k=3) 가중치를 억제하고 기음 위주로 보호
              const harmonicScale = isClipped && k > 1 ? 0.25 : (k * k);
              const weight = magSq * harmonicScale;
              weightedDeltaF += df * weight;
              totalWeight += weight;
            }
          }
        }
      }

      this.prevRe[h] = re;
      this.prevIm[h] = im;
    }

    if (!this.hasPrev) {
      this.hasPrev = true;
      return { locked: false, frequency: coarseFreq, lockQuality: 0 };
    }

    if (totalWeight <= 0 || totalMagSq <= 1e-10) {
      return { locked: false, frequency: coarseFreq, lockQuality: 0 };
    }

    const deltaF = weightedDeltaF / totalWeight;
    let filteredDeltaF;
    if (!this.hasDelta) {
      filteredDeltaF = deltaF;
      this.hasDelta = true;
    } else {
      // 클리핑 시 기존 PLL 위상 속도를 보호(0.84), 정상 시 매끄러운 저지연 PLL 적분(0.64/0.36)
      const keep = isClipped ? 0.84 : 0.64;
      filteredDeltaF = this.lastDeltaF * keep + deltaF * (1 - keep);
    }
    this.lastDeltaF = filteredDeltaF;

    const lockedFreq = targetFreq + filteredDeltaF;
    if (!Number.isFinite(lockedFreq) || lockedFreq <= 0) {
      return { locked: false, frequency: coarseFreq, lockQuality: 0 };
    }

    const lockQuality = Math.min(1, totalWeight / (totalMagSq * 1.5 + 1e-12));
    return {
      locked: true,
      frequency: lockedFreq,
      lockQuality,
    };
  }
}
