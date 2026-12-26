/**
 * 전용 AudioWorklet 실시간 기타 음색 판별 · 고음현 듀얼밴드 · 위상비교 프로세서 (v12)
 * - RealtimeGuitarPipeline 단일 공유 코어로 Zero-GC 무할당 구동 및 AnalyserNode 폴백과 100% 동작 일치 보장
 */

import { RealtimeGuitarPipeline } from './guitar-timbre.js?v=20261226_12';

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

    this.pipeline = new RealtimeGuitarPipeline(this.windowSize, this.hopSize);
    this._pipeParams = {
      totalGain: initGain,
      mode: this.mode,
      lockedStringNumber: this.lockedStringNumber,
      elapsedSec: 0,
      advanceSamples: this.hopSize,
    };

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'setMode' && data.mode) {
        this.mode = data.mode;
        if (typeof data.totalGain === 'number' && data.totalGain > 0) {
          this.targetGain = Math.max(0.2, data.totalGain);
        }
        this.pipeline.resetLock();
      } else if (data.type === 'setGain' && typeof data.totalGain === 'number') {
        this.targetGain = Math.max(0.2, data.totalGain);
      } else if (data.type === 'setTargetString') {
        this.lockedStringNumber = data.stringNumber || 0;
        this.pipeline.resetLock();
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
      if (this.filled < win) return true;
      this.samplesSinceHop = this.hopSize;
    } else {
      this.samplesSinceHop += len;
    }

    if (this.samplesSinceHop >= this.hopSize) {
      this.samplesSinceHop -= this.hopSize;

      const dt = this.hopSize / Math.max(8000, sampleRate);
      const gainAlpha = 1.0 - Math.exp(-dt / 0.032);
      this.currentGain += (this.targetGain - this.currentGain) * gainAlpha;

      const tailLen = win - this.writeIndex;
      for (let i = 0; i < tailLen; i++) this.linear[i] = this.ring[this.writeIndex + i];
      for (let i = 0; i < this.writeIndex; i++) this.linear[tailLen + i] = this.ring[i];

      const p = this._pipeParams;
      p.totalGain = this.currentGain;
      p.mode = this.mode;
      p.lockedStringNumber = this.lockedStringNumber;
      p.elapsedSec = dt;
      p.advanceSamples = this.hopSize;

      const msg = this.pipeline.processWindow(this.linear, sampleRate, p);
      this.port.postMessage(msg);
    }

    return true;
  }
}

registerProcessor('guitar-pitch-processor', GuitarPitchWorkletProcessor);
