/**
 * 전용 AudioWorklet 실시간 소음측정(SPL) + 아날로그 위상 비교 + MPM 하이브리드 프로세서 (v11)
 * - 초기 링버퍼 충전 완료 전 홉 누적 방지 -> 초기 5연속 양자 폭주 및 위상 dt 왜곡 0%
 * - 프리앰프 30ms 지수 램프와 currentGain 시정수 동기화 -> 게인 하향/모드 전환 과도기 가짜 클리핑 차단
 * - 마이크 기동 전 수동 선택된 lockedStringNumber 초기 동기화 지원
 */

import { detectPitchMPM } from './mpm-core.js?v=20261226_11';
import { AnalogPhaseTracker } from './phase-tracker.js?v=20261226_11';
import { SplNoiseAnalyzer } from './spl-meter.js?v=20261226_11';

const GUITAR_FREQS = [82.4069, 110.0, 146.8324, 195.9977, 246.9417, 329.6276];
const A4_FREQ = 440.0;

function nearestReferenceFreq(freq, mode, lockedStringNumber) {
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

class GuitarPitchWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.windowSize = opts.windowSize || 2048;
    this.hopSize = opts.hopSize || 512;
    this.ring = new Float32Array(this.windowSize);
    this.linear = new Float32Array(this.windowSize);
    this.writeIndex = 0;
    this.samplesSinceHop = 0;
    this.filled = 0;
    this.mode = opts.mode || 'acoustic';
    const initGain = typeof opts.totalGain === 'number' && opts.totalGain > 0 ? opts.totalGain : 2.2;
    this.targetGain = initGain;
    this.currentGain = initGain;
    this.lockedStringNumber = opts.lockedStringNumber || 0;
    this.isTracking = false;
    this.dropStreak = 0;
    this.phaseTracker = new AnalogPhaseTracker(this.windowSize, this.hopSize);
    this.splAnalyzer = new SplNoiseAnalyzer(this.hopSize);
    this._splOpts = { totalGain: initGain, isTracking: false, mode: this.mode };
    this._mpmOpts = {
      minFreq: 68,
      maxFreq: 750,
      rmsGate: 0.00018,
      minClarity: 0.74,
      lowVolumeRms: 0.0012,
      lowVolumeMinClarity: 0.80,
      peakThresholdRatio: 0.92,
    };
    this._trackOpts = { isClipped: false };
    this._msg = {
      detected: false,
      frequency: 0,
      confidence: 0,
      rms: 0,
      snrDb: 0,
      meterLevel: 0,
      noiseFloorNorm: 0.1,
      isAttack: false,
      isClipped: false,
      phaseLocked: false,
    };

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'setMode' && data.mode) {
        this.mode = data.mode;
        if (typeof data.totalGain === 'number' && data.totalGain > 0) {
          this.targetGain = Math.max(0.2, data.totalGain);
        }
        this.phaseTracker.reset(0);
      } else if (data.type === 'setGain' && typeof data.totalGain === 'number') {
        this.targetGain = Math.max(0.2, data.totalGain);
      } else if (data.type === 'setTargetString') {
        this.lockedStringNumber = data.stringNumber || 0;
        this.phaseTracker.reset(0);
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    const len = channel.length;
    const win = this.windowSize;

    for (let i = 0; i < len; i++) {
      this.ring[this.writeIndex] = channel[i];
      this.writeIndex = (this.writeIndex + 1) % win;
    }

    const wasFull = this.filled >= win;
    this.filled = Math.min(win, this.filled + len);
    if (!wasFull) {
      if (this.filled < win) {
        return true;
      }
      // 링버퍼가 처음 2048샘플로 꽉 찬 순간 정확히 1회만 트리거되도록 홉 카운터 정렬
      this.samplesSinceHop = this.hopSize;
    } else {
      this.samplesSinceHop += len;
    }

    if (this.samplesSinceHop >= this.hopSize) {
      this.samplesSinceHop -= this.hopSize;

      // Web Audio setTargetAtTime(..., 0.03) 프리앰프 램프와 동일 시정수로 currentGain 추적
      const dt = this.hopSize / Math.max(8000, sampleRate);
      const gainAlpha = 1.0 - Math.exp(-dt / 0.032);
      this.currentGain += (this.targetGain - this.currentGain) * gainAlpha;

      const tailLen = win - this.writeIndex;
      for (let i = 0; i < tailLen; i++) {
        this.linear[i] = this.ring[this.writeIndex + i];
      }
      for (let i = 0; i < this.writeIndex; i++) {
        this.linear[tailLen + i] = this.ring[i];
      }

      this._splOpts.totalGain = this.currentGain;
      this._splOpts.isTracking = this.isTracking;
      this._splOpts.mode = this.mode;
      const spl = this.splAnalyzer.analyze(this.linear, sampleRate, this._splOpts);

      const msg = this._msg;
      msg.snrDb = spl.snrDb;
      msg.meterLevel = spl.meterLevel;
      msg.noiseFloorNorm = spl.noiseFloorNorm;
      msg.isAttack = spl.isAttack;
      msg.isClipped = spl.isClipped;

      if (!spl.gateOpen) {
        this.dropStreak++;
        if (this.dropStreak >= 8) {
          this.isTracking = false;
          this.phaseTracker.reset(0);
        }
        msg.detected = false;
        msg.frequency = 0;
        msg.confidence = 0;
        msg.rms = spl.hopRms;
        msg.phaseLocked = false;
        this.port.postMessage(msg);
        return true;
      }

      const mpmOpts = this._mpmOpts;
      mpmOpts.minFreq = this.mode === 'chromatic' ? 58.0 : 68.0;
      mpmOpts.maxFreq = this.mode === 'chromatic' ? 1100.0 : 750.0;
      mpmOpts.rmsGate = Math.max(
        this.mode === 'electric' ? 0.00010 : 0.00016,
        spl.noiseFloorRms * (this.isTracking ? 1.35 : 1.95)
      );
      mpmOpts.minClarity = this.isTracking ? 0.68 : 0.74;
      mpmOpts.lowVolumeRms = Math.max(0.0012, spl.noiseFloorRms * 2.8);
      mpmOpts.lowVolumeMinClarity = this.isTracking ? 0.73 : 0.80;

      const res = detectPitchMPM(this.linear, sampleRate, mpmOpts);

      if (!res.detected) {
        this.dropStreak++;
        if (this.dropStreak >= 8) {
          this.isTracking = false;
          this.phaseTracker.reset(0);
        }
        msg.detected = false;
        msg.frequency = 0;
        msg.confidence = res.clarity;
        msg.rms = res.rms;
        msg.phaseLocked = false;
        this.port.postMessage(msg);
        return true;
      }

      this.isTracking = true;
      this.dropStreak = 0;

      const refFreq = nearestReferenceFreq(res.frequency, this.mode, this.lockedStringNumber);
      this._trackOpts.isClipped = spl.isClipped;
      const tracked = this.phaseTracker.track(this.linear, sampleRate, refFreq, res.frequency, this._trackOpts);

      msg.detected = true;
      msg.frequency = tracked.locked ? tracked.frequency : res.frequency;
      msg.confidence = res.clarity;
      msg.rms = res.rms;
      msg.phaseLocked = tracked.locked;
      this.port.postMessage(msg);
    }

    return true;
  }
}

registerProcessor('guitar-pitch-processor', GuitarPitchWorkletProcessor);
