/**
 * 전용 AudioWorklet 실시간 아날로그 위상 비교 + MPM 하이브리드 프로세서 (v9)
 * - 1단계: MPM으로 음 감지 및 가장 가까운 기준 주파수(기타 6현 또는 크로매틱 반음) 파악
 * - 2단계: 타겟 ±85c 이내 진입 시 AnalogPhaseTracker(1·2·3배음 복소 위상 비교기)로 ±0.1c 정밀 추적
 * - 2048샘플 슬라이딩 링버퍼를 매 512샘플(10.67ms)마다 갱신
 */

import { detectPitchMPM } from './mpm-core.js?v=20261226_10';
import { AnalogPhaseTracker } from './phase-tracker.js?v=20261226_10';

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
    this.lockedStringNumber = 0; // 0 = auto
    this.isTracking = false;
    this.dropStreak = 0;
    this.phaseTracker = new AnalogPhaseTracker(this.windowSize, this.hopSize);

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'setMode' && data.mode) {
        this.mode = data.mode;
        this.phaseTracker.reset(0);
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

    this.filled = Math.min(win, this.filled + len);
    this.samplesSinceHop += len;

    if (this.filled >= win && this.samplesSinceHop >= this.hopSize) {
      this.samplesSinceHop -= this.hopSize;

      const tailLen = win - this.writeIndex;
      this.linear.set(this.ring.subarray(this.writeIndex), 0);
      if (this.writeIndex > 0) {
        this.linear.set(this.ring.subarray(0, this.writeIndex), tailLen);
      }

      const rmsGate = this.mode === 'electric' ? 0.00010 : 0.00018;
      const minFreq = this.mode === 'chromatic' ? 58.0 : 68.0;
      const maxFreq = this.mode === 'chromatic' ? 1100 : 750;
      // 추적 중(isTracking)에는 히스테리시스(0.68)를 적용해 음이 뚝뚝 끊기는 현상 방지
      const minClarity = this.isTracking ? 0.68 : 0.74;
      const lowVolClarity = this.isTracking ? 0.72 : 0.80;
      const res = detectPitchMPM(this.linear, sampleRate, {
        minFreq,
        maxFreq,
        rmsGate,
        minClarity,
        lowVolumeRms: 0.0012,
        lowVolumeMinClarity: lowVolClarity,
        peakThresholdRatio: 0.92,
      });

      if (!res.detected) {
        this.dropStreak++;
        if (this.dropStreak >= 8) {
          this.isTracking = false;
          this.phaseTracker.reset(0);
        }
        this.port.postMessage({
          detected: false,
          frequency: 0,
          confidence: res.clarity,
          rms: res.rms,
          phaseLocked: false,
        });
        return true;
      }

      this.isTracking = true;
      this.dropStreak = 0;

      const refFreq = nearestReferenceFreq(res.frequency, this.mode, this.lockedStringNumber);
      const tracked = this.phaseTracker.track(this.linear, sampleRate, refFreq, res.frequency);

      this.port.postMessage({
        detected: true,
        frequency: tracked.locked ? tracked.frequency : res.frequency,
        confidence: res.clarity,
        rms: res.rms,
        phaseLocked: tracked.locked,
      });
    }

    return true;
  }
}

registerProcessor('guitar-pitch-processor', GuitarPitchWorkletProcessor);
