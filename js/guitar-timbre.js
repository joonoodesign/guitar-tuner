/**
 * 기타 고유 음색 판별(Guitar Timbre Gate) & Worklet·폴백 통합 실시간 DSP 파이프라인 모듈 (v12)
 * - 1) SpectralWienerCleaner 연동: 빈별 위너 배경소음 차감 + 1·2번줄(높은 E·B) 전용 0-위상 클린 서브밴드
 * - 2) 발현 포락선 법칙(크레센도 거부 + 배음 빗살 집중도 + 억양 글라이드 차단)으로 말소리·충격음 원천 차단
 * - 3) 크로매틱 모드(관악기·보컬·고음 1100Hz) 발현 제약 자동 해제 및 빠른 페그 회전(~550 ¢/s) 무중단 추적
 * - 4) RealtimeGuitarPipeline: AudioWorklet과 AnalyserNode 폴백 및 회귀 테스트가 100% 동일 로직을 공유(Zero-GC)
 */

import { detectPitchMPM } from './mpm-core.js?v=20261226_12';
import { AnalogPhaseTracker } from './phase-tracker.js?v=20261226_12';
import { SplNoiseAnalyzer } from './spl-meter.js?v=20261226_12';
import { SpectralWienerCleaner, computeHarmonicCombMetrics } from './spectrum-wiener.js?v=20261226_12';

const GUITAR_FREQS = new Float64Array([82.4069, 110.0, 146.8324, 195.9977, 246.9417, 329.6276]);
const A4_FREQ = 440.0;

export function nearestReferenceFreq(freq, mode, lockedStringNumber) {
  if (mode === 'chromatic') {
    const midi = Math.round(69 + 12 * Math.log2(freq / A4_FREQ));
    return A4_FREQ * Math.pow(2, (midi - 69) / 12);
  }
  if (lockedStringNumber >= 1 && lockedStringNumber <= 6) {
    return GUITAR_FREQS[6 - lockedStringNumber];
  }
  let best = GUITAR_FREQS[0];
  let minDiff = Infinity;
  for (let i = 0; i < GUITAR_FREQS.length; i++) {
    const diff = Math.abs(Math.log2(freq / GUITAR_FREQS[i]));
    if (diff < minDiff) {
      minDiff = diff;
      best = GUITAR_FREQS[i];
    }
  }
  return best;
}

export class GuitarTimbreProcessor {
  constructor(windowSize = 2048, hopSize = 512) {
    this.windowSize = windowSize;
    this.hopSize = hopSize;
    this.cleaner = new SpectralWienerCleaner(windowSize);
    this.energyHist = new Float32Array(6);
    this.entryFreqs = new Float32Array(6);
    this.entryEnergies = new Float32Array(6);
    this.smoothHist = new Float32Array(6);
    this._cleanOpts = {
      totalGain: 2.2,
      isTracking: false,
      isAttack: false,
      recentPluck: false,
      lockedFreq: 0,
      mode: 'acoustic',
    };
    this._lowTimbre = { combRatio: 0, hvr: 0, subHarmonicRatio: 0, oddRatio: 0, f1Ratio: 0 };
    this._highTimbre = { combRatio: 0, hvr: 0, subHarmonicRatio: 0, oddRatio: 0, f1Ratio: 0 };
    this.reset();
  }

  reset() {
    this.cleaner.reset();
    this.energyHist.fill(0);
    this.energyWrite = 0;
    this.prevTotalCleanE = 0;
    this._lastTotalCleanE = 0;
    this._isSwellingWithoutPluck = false;
    this.recentPluckFrames = 0;
    this.glideCooldown = 0;
    this.clearLock();
  }

  clearLock() {
    this.entryCount = 0;
    this.lockedFreq = 0;
    this.smoothTrackFreq = 0;
    this.smoothCount = 0;
    this.framesSinceLock = 0;
  }

  pushHop(linearWindow, sampleRate, opts = {}) {
    const {
      totalGain = 2.2,
      isTracking = false,
      isAttack = false,
      mode = 'acoustic',
    } = opts;

    const co = this._cleanOpts;
    co.totalGain = totalGain;
    co.isTracking = isTracking;
    co.isAttack = isAttack;
    co.recentPluck = this.recentPluckFrames > 0;
    co.lockedFreq = this.lockedFreq;
    co.mode = mode;

    const sub = this.cleaner.analyzeAndClean(linearWindow, sampleRate, co);

    if (isAttack || sub.highOnsetNow) {
      this.recentPluckFrames = 18;
      if (sub.highOnsetNow && sub.totalCleanE > this.prevTotalCleanE * 2.6) {
        this.glideCooldown = 0;
      }
    } else if (this.recentPluckFrames > 0) {
      this.recentPluckFrames--;
    }
    if (this.glideCooldown > 0) {
      this.glideCooldown--;
    }

    const totalCleanE = sub.totalCleanE;
    const oldIdx = this.energyWrite;
    const fourHopsAgoE = this.energyHist[(oldIdx + 2) % 6];
    this.energyHist[oldIdx] = totalCleanE;
    this.energyWrite = (oldIdx + 1) % 6;
    this._isSwellingWithoutPluck = mode !== 'chromatic' &&
      !isAttack &&
      this.recentPluckFrames === 0 &&
      fourHopsAgoE > 1e-10 &&
      totalCleanE > fourHopsAgoE * 1.24;
    this.prevTotalCleanE = totalCleanE;
    this._lastTotalCleanE = totalCleanE;
    this._lastBinHz = sub.binHz;
    this._lastMaxBin = sub.maxBin;
    return sub;
  }

  evaluateCandidate(freq, targetSlot = null) {
    return computeHarmonicCombMetrics(
      this.cleaner.cleanPower,
      this._lastMaxBin || 120,
      this._lastBinHz || 23.4375,
      freq,
      targetSlot || this._lowTimbre
    );
  }

  verifyGuitarSignal(freq, clarity, timbre, opts = {}) {
    const {
      isTracking = false,
      isAttack = false,
      snrDb = 0,
      mode = 'acoustic',
    } = opts;

    const isChromatic = mode === 'chromatic';
    if (!isChromatic && this.glideCooldown > 0 && !isTracking) {
      return false;
    }

    const hasRecentPluck = isChromatic || isAttack || this.recentPluckFrames > 0;
    const minComb = isTracking ? 0.36 : (isChromatic ? 0.46 : (hasRecentPluck ? 0.48 : 0.62));
    const minHvr = isTracking ? 1.9 : (isChromatic ? 2.8 : (hasRecentPluck ? 3.2 : 7.5));
    if (timbre.combRatio < minComb || timbre.hvr < minHvr) {
      if (!isTracking) this.entryCount = 0;
      return false;
    }
    if (!isTracking && !isChromatic && !hasRecentPluck && (clarity < 0.86 || this._isSwellingWithoutPluck)) {
      this.entryCount = 0;
      return false;
    }

    if (isTracking && this.lockedFreq > 0) {
      const diffCents = Math.abs(1200 * Math.log2(freq / this.lockedFreq));
      if (diffCents <= (isChromatic ? 110 : 85)) {
        this.framesSinceLock++;
        this.smoothTrackFreq = this.smoothTrackFreq > 0
          ? this.smoothTrackFreq * 0.76 + freq * 0.24
          : freq;
        if (this.smoothCount < 6) {
          this.smoothHist[this.smoothCount++] = this.smoothTrackFreq;
        } else {
          for (let i = 1; i < 6; i++) this.smoothHist[i - 1] = this.smoothHist[i];
          this.smoothHist[5] = this.smoothTrackFreq;
        }
        // 기타 모드에서 성대 억양 급변은 차단하되, 선명한 배음(hvr>=7, clarity>=0.84)을 유지한 빠른 페그 감기(~540c/s)는 허용
        if (!isChromatic && this.framesSinceLock >= 6 && this.smoothCount >= 6) {
          const drift = 1200 * Math.log2(this.smoothHist[5] / Math.max(1e-6, this.smoothHist[0]));
          const cleanPegTurn = clarity >= 0.85 && timbre.hvr >= 7.5 && !this._isSwellingWithoutPluck;
          const maxDrift = cleanPegTurn ? 29.0 : ((this.framesSinceLock <= 11 && drift < 0) ? 16.5 : 12.0);
          if (Math.abs(drift) > maxDrift) {
            this.clearLock();
            this.recentPluckFrames = 0;
            this.glideCooldown = 16;
            return false;
          }
        }
        this.lockedFreq = this.lockedFreq * 0.35 + freq * 0.65;
        return true;
      }
      if (isAttack && freq < this.lockedFreq && clarity >= 0.76 && timbre.hvr >= 4.5) {
        const ratio = this.lockedFreq / freq;
        const nearInt = Math.round(ratio);
        if (nearInt >= 2 && nearInt <= 4 && Math.abs(ratio - nearInt) / nearInt < 0.035) {
          this.lockedFreq = freq;
          return true;
        }
      }
      if (!isChromatic && !isAttack && (clarity < 0.80 || snrDb < 9.5 || timbre.hvr < 6.0)) {
        return false;
      }
      this.entryCount = 0;
    }

    if (this.entryCount > 0) {
      const prevF = this.entryFreqs[this.entryCount - 1];
      const stepCents = Math.abs(1200 * Math.log2(freq / prevF));
      const maxStep = isChromatic ? 45 : (hasRecentPluck ? 34 : 18);
      if (stepCents > maxStep) {
        this.entryFreqs[0] = freq;
        this.entryEnergies[0] = this._lastTotalCleanE;
        this.entryCount = 1;
        return false;
      }
    }

    const curE = this._lastTotalCleanE;
    if (this.entryCount < this.entryFreqs.length) {
      this.entryFreqs[this.entryCount] = freq;
      this.entryEnergies[this.entryCount] = curE;
      this.entryCount++;
    } else {
      for (let i = 1; i < this.entryFreqs.length; i++) {
        this.entryFreqs[i - 1] = this.entryFreqs[i];
        this.entryEnergies[i - 1] = this.entryEnergies[i];
      }
      this.entryFreqs[this.entryFreqs.length - 1] = freq;
      this.entryEnergies[this.entryEnergies.length - 1] = curE;
    }

    if (isChromatic) {
      if (this.entryCount < 2) return false;
    } else {
      if (this.entryCount >= 5) {
        const ePrev2 = this.entryEnergies[this.entryCount - 3];
        const ePrev1 = this.entryEnergies[this.entryCount - 2];
        const eNow = this.entryEnergies[this.entryCount - 1];
        if (ePrev2 > 1e-10 && eNow > ePrev1 * 1.06 && ePrev1 > ePrev2 * 1.08) {
          this.recentPluckFrames = 0;
          this.glideCooldown = 16;
          this.entryCount = 0;
          return false;
        }
      }

      const fastSwell = this.entryCount >= 3 &&
        this.entryEnergies[this.entryCount - 3] > 1e-10 &&
        this.entryEnergies[this.entryCount - 1] > this.entryEnergies[this.entryCount - 2] * 1.18 &&
        this.entryEnergies[this.entryCount - 2] > this.entryEnergies[this.entryCount - 3] * 1.35;
      const requiredFrames = hasRecentPluck
        ? (fastSwell ? 5 : ((clarity >= 0.88 && timbre.hvr >= 8.5) ? 3 : 4))
        : 6;
      if (this.entryCount < requiredFrames) return false;

      if (this.entryCount >= 3) {
        const winLen = Math.min(this.entryCount, hasRecentPluck ? 4 : 6);
        const firstF = this.entryFreqs[this.entryCount - winLen];
        const lastF = this.entryFreqs[this.entryCount - 1];
        let minF = firstF;
        let maxF = firstF;
        for (let i = this.entryCount - winLen + 1; i < this.entryCount; i++) {
          const fi = this.entryFreqs[i];
          if (fi < minF) minF = fi;
          if (fi > maxF) maxF = fi;
        }
        const rangeCents = 1200 * Math.log2(maxF / Math.max(1e-6, minF));
        const netEntryCents = 1200 * Math.log2(lastF / Math.max(1e-6, firstF));
        const maxRange = hasRecentPluck ? 12.5 : 4.2;
        if (rangeCents > maxRange || netEntryCents > 4.8) return false;
      }
    }

    this.lockedFreq = freq;
    this.smoothTrackFreq = freq;
    this.smoothHist[0] = freq;
    this.smoothCount = 1;
    this.framesSinceLock = 0;
    return true;
  }
}

/**
 * Worklet · AnalyserNode 폴백 · 회귀 테스트가 100% 공유하는 무할당(Zero-GC) 단일 DSP 파이프라인
 */
export class RealtimeGuitarPipeline {
  constructor(windowSize = 2048, hopSize = 512) {
    this.windowSize = windowSize;
    this.hopSize = hopSize;
    this.splAnalyzer = new SplNoiseAnalyzer(hopSize);
    this.timbreProc = new GuitarTimbreProcessor(windowSize, hopSize);
    this.phaseTracker = new AnalogPhaseTracker(windowSize, hopSize);
    this.isTracking = false;
    this.dropStreak = 0;
    this.absSampleIndex = 0;

    this._splOpts = { totalGain: 2.2, isTracking: false, mode: 'acoustic', elapsedSec: 0 };
    this._timbreOpts = { totalGain: 2.2, isTracking: false, isAttack: false, mode: 'acoustic' };
    this._mpmLowOpts = { minFreq: 66, maxFreq: 465, rmsGate: 0.00014, minClarity: 0.70, lowVolumeRms: 0, lowVolumeMinClarity: 0.70, peakThresholdRatio: 0.92 };
    this._mpmHighOpts = { minFreq: 195, maxFreq: 465, rmsGate: 0.00010, minClarity: 0.63, lowVolumeRms: 0, lowVolumeMinClarity: 0.63, peakThresholdRatio: 0.91 };
    this._lowOut = { detected: false, frequency: 0, clarity: 0, rms: 0 };
    this._highOut = { detected: false, frequency: 0, clarity: 0, rms: 0 };
    this._verifyOpts = { isTracking: false, isAttack: false, snrDb: 0, mode: 'acoustic' };
    this._trackOpts = { isClipped: false, absSampleIndex: 0 };
    this._msg = {
      detected: false, frequency: 0, confidence: 0, rms: 0,
      snrDb: 0, meterLevel: 0, noiseFloorNorm: 0.1,
      isAttack: false, isClipped: false, phaseLocked: false,
    };
  }

  resetLock() {
    this.isTracking = false;
    this.dropStreak = 0;
    this.phaseTracker.reset(0);
    this.timbreProc.clearLock();
  }

  processWindow(linearBuf, sampleRate, params = {}) {
    const {
      totalGain = 2.2,
      mode = 'acoustic',
      lockedStringNumber = 0,
      elapsedSec = 0,
      advanceSamples = this.hopSize,
    } = params;

    const currentSampleIdx = this.absSampleIndex;
    this.absSampleIndex += advanceSamples;

    const so = this._splOpts;
    so.totalGain = totalGain;
    so.isTracking = this.isTracking;
    so.mode = mode;
    so.elapsedSec = elapsedSec;
    const spl = this.splAnalyzer.analyze(linearBuf, sampleRate, so);

    const to = this._timbreOpts;
    to.totalGain = totalGain;
    to.isTracking = this.isTracking;
    to.isAttack = spl.isAttack;
    to.mode = mode;
    const sub = this.timbreProc.pushHop(linearBuf, sampleRate, to);

    const msg = this._msg;
    msg.snrDb = Math.max(spl.snrDb, sub.highSnrDb);
    msg.meterLevel = spl.meterLevel;
    msg.noiseFloorNorm = spl.noiseFloorNorm;
    msg.isAttack = spl.isAttack;
    msg.isClipped = spl.isClipped;

    const isChromatic = mode === 'chromatic';
    const effLockedStr = isChromatic ? 0 : lockedStringNumber;

    if (!spl.gateOpen && !sub.highGateOpen) {
      return this._recordDrop(msg, spl.hopRms, 0, true);
    }

    let minF = isChromatic ? 58.0 : 66.0;
    let maxF = isChromatic ? 1100.0 : 465.0;
    if (!isChromatic && effLockedStr >= 1 && effLockedStr <= 6) {
      const lockF = GUITAR_FREQS[6 - effLockedStr];
      minF = Math.max(62.0, lockF * 0.71);
      maxF = Math.min(480.0, lockF * 1.38);
    }

    const lowRes = this._lowOut;
    lowRes.detected = false; lowRes.frequency = 0; lowRes.clarity = 0; lowRes.rms = spl.hopRms;
    const preferHighOnly = !isChromatic && effLockedStr === 1 && !spl.gateOpen && sub.highGateOpen;
    if (spl.gateOpen && !preferHighOnly) {
      const lo = this._mpmLowOpts;
      lo.minFreq = minF;
      lo.maxFreq = maxF;
      lo.rmsGate = Math.max(mode === 'electric' ? 0.00009 : 0.00014, spl.noiseFloorRms * (this.isTracking ? 1.12 : 1.75));
      const baseLo = this.isTracking ? 0.52 : 0.70;
      lo.minClarity = baseLo;
      lo.lowVolumeMinClarity = baseLo;
      detectPitchMPM(linearBuf, sampleRate, lo, lowRes);
    }

    const highRes = this._highOut;
    highRes.detected = false; highRes.frequency = 0; highRes.clarity = 0; highRes.rms = sub.highHopRms;
    if (sub.highGateOpen && maxF >= 210 && (effLockedStr === 0 || effLockedStr <= 3)) {
      const hi = this._mpmHighOpts;
      hi.minFreq = Math.max(minF, 195.0);
      hi.maxFreq = maxF;
      hi.rmsGate = Math.max(mode === 'electric' ? 0.00007 : 0.00010, sub.highNoiseFloorRms * (this.isTracking ? 1.08 : 1.65));
      const baseHi = this.isTracking ? 0.45 : 0.63;
      hi.minClarity = baseHi;
      hi.lowVolumeMinClarity = baseHi;
      detectPitchMPM(sub.highBuffer, sampleRate, hi, highRes);
    }

    let chosen = lowRes;
    let chosenTimbre = lowRes.detected
      ? this.timbreProc.evaluateCandidate(lowRes.frequency, this.timbreProc._lowTimbre)
      : null;
    let usedHighBand = false;

    if (highRes.detected) {
      const hiTimbre = this.timbreProc.evaluateCandidate(highRes.frequency, this.timbreProc._highTimbre);
      const notSubHarm = hiTimbre.subHarmonicRatio < 0.58;
      // 유령 서브하모닉(325Hz의 f/2=162.5Hz, f/3=108.4Hz: 기음 f1Ratio≈0 또는 홀수배음 oddRatio≈0)은 저음현이 아니므로 배제
      const lowIsRealBassFundamental = lowRes.detected &&
        lowRes.frequency < 205 &&
        lowRes.clarity >= 0.66 &&
        chosenTimbre &&
        chosenTimbre.hvr >= 3.8 &&
        chosenTimbre.oddRatio >= 0.22 &&
        chosenTimbre.f1Ratio >= 0.06;
      const trackingHighString = this.isTracking &&
        !spl.isAttack &&
        this.timbreProc.lockedFreq >= 205 &&
        Math.abs(1200 * Math.log2(highRes.frequency / this.timbreProc.lockedFreq)) <= 85;
      const lowHasStrongBass = !trackingHighString && (
        (spl.isAttack && sub.hasCleanBassOnset) || lowIsRealBassFundamental
      );

      const acceptHigh = trackingHighString || notSubHarm;
      if (effLockedStr === 1 || effLockedStr === 2) {
        if (acceptHigh && (!lowRes.detected || highRes.clarity >= lowRes.clarity - 0.06)) {
          chosen = highRes; chosenTimbre = hiTimbre; usedHighBand = true;
        }
      } else if (!lowHasStrongBass && acceptHigh) {
        if (!lowRes.detected || trackingHighString || (highRes.frequency >= 220 && highRes.clarity > lowRes.clarity - 0.02)) {
          chosen = highRes; chosenTimbre = hiTimbre; usedHighBand = true;
        }
      }
    }

    if (!chosen.detected || !chosenTimbre) {
      return this._recordDrop(msg, Math.max(lowRes.rms, highRes.rms), Math.max(lowRes.clarity, highRes.clarity), true);
    }

    const vo = this._verifyOpts;
    vo.isTracking = this.isTracking;
    vo.isAttack = spl.isAttack;
    vo.snrDb = usedHighBand ? sub.highSnrDb : spl.snrDb;
    vo.mode = mode;
    if (!this.timbreProc.verifyGuitarSignal(chosen.frequency, chosen.clarity, chosenTimbre, vo)) {
      return this._recordDrop(msg, chosen.rms, chosen.clarity, false);
    }

    this.isTracking = true;
    this.dropStreak = 0;

    // 위상 비교기는 항상 동일 길이(linearBuf) + 절대 샘플 타임라인을 사용해 L/H 버퍼 전환 채터링 및 드롭 Cycle-Slip 원천 제거
    const refFreq = nearestReferenceFreq(chosen.frequency, mode, effLockedStr);
    const tro = this._trackOpts;
    tro.isClipped = spl.isClipped;
    tro.absSampleIndex = currentSampleIdx;
    const tracked = this.phaseTracker.track(linearBuf, sampleRate, refFreq, chosen.frequency, tro);

    msg.detected = true;
    msg.frequency = tracked.locked ? tracked.frequency : chosen.frequency;
    msg.confidence = chosen.clarity;
    msg.rms = chosen.rms;
    msg.phaseLocked = tracked.locked;
    return msg;
  }

  _recordDrop(msg, rms, clarity, clearEntry) {
    // 1홉이라도 미감지되면 직전 I/Q 위상 기준을 무효화하여 재감지 시 Cycle-Slip 오차 스파이크 차단
    this.phaseTracker.notifyDrop();
    if (!this.isTracking) {
      if (clearEntry) this.timbreProc.clearLock();
    } else {
      this.dropStreak++;
      if (this.dropStreak >= 10) {
        this.resetLock();
      }
    }
    msg.detected = false;
    msg.frequency = 0;
    msg.confidence = clarity;
    msg.rms = rms;
    msg.phaseLocked = false;
    return msg;
  }
}
