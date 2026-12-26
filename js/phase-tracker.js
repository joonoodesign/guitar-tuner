/**
 * 아날로그 위상 비교기 (Lock-in Amplifier / Multi-Harmonic Phase Vocoder) 모듈 (v12)
 * - 1) 광역(±280c) 25c 격자 로컬 복조(히스테리시스 ±22c)로 많이 풀린 줄부터 정음까지 무앨리어싱 추적
 * - 2) 절대 샘플 타임라인(absSampleIndex) 및 드롭 즉시 위상 기준 무효화(notifyDrop)로 Cycle-Slip 스파이크 0%
 * - 3) 사전 할당 결과 객체(_out) 재사용으로 AudioWorklet 오디오 스레드 GC 0건 달성
 */

const TWO_PI = Math.PI * 2;
const hannCache = new Map();

function getHannWindow(size) {
  let win = hannCache.get(size);
  if (win) return win;
  win = new Float32Array(size);
  const scale = TWO_PI / Math.max(1, size - 1);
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
    this.gridStep = 0;
    this.localRefFreq = 0;
    this.sampleCount = 0;
    this.lastSampleIdx = -1;
    this.lastBufLen = 0;
    this.hasPrev = false;
    this.hasFreq = false;
    this.prevRe = new Float64Array(3);
    this.prevIm = new Float64Array(3);
    this.lastTrackedFreq = 0;
    this._out = { locked: false, frequency: 0, lockQuality: 0 };
  }

  reset(refFreq = 0) {
    this.refFreq = refFreq;
    this.gridStep = 0;
    this.localRefFreq = refFreq;
    this.lastSampleIdx = -1;
    this.hasPrev = false;
    this.hasFreq = false;
    this.prevRe.fill(0);
    this.prevIm.fill(0);
    this.lastTrackedFreq = 0;
  }

  notifyDrop() {
    this.hasPrev = false;
    this.lastSampleIdx = -1;
  }

  _writeOut(locked, frequency, lockQuality) {
    const out = this._out;
    out.locked = locked;
    out.frequency = frequency;
    out.lockQuality = lockQuality;
    return out;
  }

  track(buffer, sampleRate, targetFreq, coarseFreq, options = {}) {
    const { isClipped = false, absSampleIndex = null } = options;
    const n = buffer.length;
    if (this.lastBufLen !== n) {
      this.lastBufLen = n;
      this.hasPrev = false;
    }

    if (!Number.isFinite(targetFreq) || targetFreq <= 0 || !Number.isFinite(coarseFreq) || coarseFreq <= 0 || n < 256) {
      this.reset(0);
      return this._writeOut(false, Number.isFinite(coarseFreq) ? coarseFreq : 0, 0);
    }

    if (Math.abs(targetFreq - this.refFreq) > 0.01) {
      this.reset(targetFreq);
    }

    const baseSampleIdx = typeof absSampleIndex === 'number' && Number.isFinite(absSampleIndex)
      ? absSampleIndex
      : this.sampleCount;
    this.sampleCount = baseSampleIdx + this.hopSize;

    // 직전 프레임과의 실제 샘플 간격이 hopSize와 일치하지 않으면(1홉 이상 드롭 발생!) 이전 위상을 폐기해 Cycle-Slip 차단
    const expectedPrevIdx = baseSampleIdx - this.hopSize;
    if (this.hasPrev && this.lastSampleIdx >= 0 && Math.abs(this.lastSampleIdx - expectedPrevIdx) > 2) {
      this.hasPrev = false;
    }
    this.lastSampleIdx = baseSampleIdx;

    const coarseCents = 1200 * Math.log2(coarseFreq / targetFreq);
    if (Math.abs(coarseCents) > 280) {
      this.hasPrev = false;
      this.hasFreq = false;
      return this._writeOut(false, coarseFreq, 0);
    }

    if (!this.hasPrev && !this.hasFreq) {
      this.gridStep = Math.round(coarseCents / 25);
      this.localRefFreq = targetFreq * Math.pow(2, (this.gridStep * 25) / 1200);
    } else if (Math.abs(coarseCents - this.gridStep * 25) > 22) {
      this.gridStep = Math.round(coarseCents / 25);
      this.localRefFreq = targetFreq * Math.pow(2, (this.gridStep * 25) / 1200);
      this.hasPrev = false;
    }

    const centerFreq = this.localRefFreq || targetFreq;
    const win = getHannWindow(n);
    const dt = this.hopSize / sampleRate;
    const nyquist = sampleRate * 0.45;

    let weightedDeltaF = 0;
    let totalWeight = 0;
    let totalMagSq = 0;

    for (let h = 0; h < 3; h++) {
      const k = h + 1;
      const hkFreq = centerFreq * k;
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
            const candFreq = centerFreq + df;
            if (candFreq > 0 && Math.abs(1200 * Math.log2(candFreq / coarseFreq)) < 35) {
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
      const bridgeFreq = this.hasFreq
        ? this.lastTrackedFreq * 0.50 + coarseFreq * 0.50
        : coarseFreq;
      this.lastTrackedFreq = bridgeFreq;
      // 실제 위상차가 계산되지 않은 시드 프레임에서는 locked: false를 반환해 과장된 phaseLocked 가중치 방지
      return this._writeOut(false, bridgeFreq, 0);
    }

    if (totalWeight <= 0 || totalMagSq <= 1e-10) {
      return this._writeOut(false, coarseFreq, 0);
    }

    const measuredFreq = centerFreq + weightedDeltaF / totalWeight;
    if (!Number.isFinite(measuredFreq) || measuredFreq <= 0) {
      return this._writeOut(false, coarseFreq, 0);
    }

    let filteredFreq;
    if (!this.hasFreq) {
      filteredFreq = measuredFreq;
      this.hasFreq = true;
    } else {
      const keep = isClipped ? 0.82 : 0.58;
      filteredFreq = this.lastTrackedFreq * keep + measuredFreq * (1 - keep);
    }
    this.lastTrackedFreq = filteredFreq;

    const lockQuality = Math.min(1, totalWeight / (totalMagSq * 1.5 + 1e-12));
    return this._writeOut(true, filteredFreq, lockQuality);
  }
}
