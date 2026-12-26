/**
 * 전용 AudioWorklet 실시간 피치 검출 프로세서 (v8)
 * - 메인 스레드(UI 60fps)와 완전 분리된 오디오 스레드에서 실행
 * - 2048샘플 슬라이딩 링버퍼(42.6ms @48kHz)를 매 512샘플(10.67ms)마다 겹쳐서 갱신
 * - 페그를 돌리는 순간 지연 없이 실시간 피치 스트림 전송
 */

import { detectPitchMPM } from './mpm-core.js?v=20261226_8';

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

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.type === 'setMode' && data.mode) {
        this.mode = data.mode;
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

      // 링버퍼 -> 연속 배열 복사 (oldest -> newest)
      const tailLen = win - this.writeIndex;
      this.linear.set(this.ring.subarray(this.writeIndex), 0);
      if (this.writeIndex > 0) {
        this.linear.set(this.ring.subarray(0, this.writeIndex), tailLen);
      }

      const rmsGate = this.mode === 'electric' ? 0.00025 : 0.00045;
      const minFreq = this.mode === 'chromatic' ? 58.0 : 68.0;
      const maxFreq = this.mode === 'chromatic' ? 1100 : 750;
      const res = detectPitchMPM(this.linear, sampleRate, {
        minFreq,
        maxFreq,
        rmsGate,
        minClarity: 0.84,
        lowVolumeRms: 0.0025,
        lowVolumeMinClarity: 0.90,
        peakThresholdRatio: 0.93,
      });

      this.port.postMessage({
        detected: res.detected,
        frequency: res.frequency,
        confidence: res.clarity,
        rms: res.rms,
      });
    }

    return true;
  }
}

registerProcessor('guitar-pitch-processor', GuitarPitchWorkletProcessor);
