/**
 * Web Audio 마이크 입력 & 0.00센트 정밀 기타 기준음(PeriodicWave) 합성 엔진 (v6)
 * - 스마트폰 OS 자동 노이즈 억제 해제(서스테인 끊김 방지)
 * - 기존 Karplus-Strong 정수 주기 반올림(+3센트 오차) 폐기 -> 하드웨어 클럭 PeriodicWave 배음 오실레이터(0.000센트 정음)
 * - 줄 버튼 연속 터치 시 이전 기준음을 즉시 정리해 화음 간섭 원천 차단
 */

export class TunerAudioEngine {
  constructor() {
    this.audioCtx = null;
    this.mediaStream = null;
    this.sourceNode = null;
    this.highpassNode = null;
    this.lowpassNode = null;
    this.lowpassNode2 = null;
    this.preampNode = null;
    this.analyserNode = null;
    this.timeBuffer = null;
    this.isListening = false;
    this.mode = 'acoustic';
    this.soundEnabled = true;
    this.activeRefNodes = null;
    this.waveCache = null;
  }

  ensureContext() {
    if (!this.audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioContextClass();
      this.waveCache = null;
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  async startMicrophone() {
    if (this.isListening && this.mediaStream) {
      this.ensureContext();
      return true;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('이 브라우저는 마이크 입력을 지원하지 않습니다. HTTPS 주소로 접속해 주세요.');
    }

    const ctx = this.ensureContext();

    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: { ideal: false },
        noiseSuppression: { ideal: false },
        autoGainControl: { ideal: false },
        channelCount: { ideal: 1 },
      },
      video: false,
    });

    this.sourceNode = ctx.createMediaStreamSource(this.mediaStream);

    // 40Hz 미만 초저역 진동 제거 + 1500Hz 2단 로우패스(1번줄 E4의 1~4배음 330~1320Hz 온전 보존, 2kHz+ 차임벨 차단)
    this.highpassNode = ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 40;

    const lpFreq = this.mode === 'chromatic' ? 1850 : 1500;
    this.lowpassNode = ctx.createBiquadFilter();
    this.lowpassNode.type = 'lowpass';
    this.lowpassNode.frequency.value = lpFreq;

    this.lowpassNode2 = ctx.createBiquadFilter();
    this.lowpassNode2.type = 'lowpass';
    this.lowpassNode2.frequency.value = lpFreq;

    this.preampNode = ctx.createGain();
    this.updateModePreamp(this.mode);

    this.analyserNode = ctx.createAnalyser();
    this.analyserNode.fftSize = 4096;
    this.analyserNode.smoothingTimeConstant = 0.0;

    this.sourceNode.connect(this.highpassNode);
    this.highpassNode.connect(this.lowpassNode);
    this.lowpassNode.connect(this.lowpassNode2);
    this.lowpassNode2.connect(this.preampNode);
    this.preampNode.connect(this.analyserNode);

    this.timeBuffer = new Float32Array(this.analyserNode.fftSize);
    this.isListening = true;
    return true;
  }

  stopMicrophone() {
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch (_) {
        // ignore
      }
      this.sourceNode = null;
    }
    this.isListening = false;
  }

  setMode(mode) {
    this.mode = mode;
    this.updateModePreamp(mode);
  }

  updateModePreamp(mode) {
    if (!this.preampNode || !this.audioCtx) return;
    // 스마트폰 Raw 마이크(autoGainControl:false) 저출력 보상을 위해 통기타 3.5배, 일렉 생소리 7.5배 증폭
    const targetGain = mode === 'electric' ? 7.5 : 3.5;
    this.preampNode.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.03);
    const lpFreq = mode === 'chromatic' ? 1850 : 1500;
    if (this.lowpassNode) {
      this.lowpassNode.frequency.setTargetAtTime(lpFreq, this.audioCtx.currentTime, 0.03);
    }
    if (this.lowpassNode2) {
      this.lowpassNode2.frequency.setTargetAtTime(lpFreq, this.audioCtx.currentTime, 0.03);
    }
  }

  setSoundEnabled(enabled) {
    this.soundEnabled = Boolean(enabled);
    if (!this.soundEnabled) {
      this.stopReferenceTone();
    }
  }

  readTimeDomainBuffer() {
    if (!this.isListening || !this.analyserNode || !this.timeBuffer) {
      return null;
    }
    this.analyserNode.getFloatTimeDomainData(this.timeBuffer);
    return {
      buffer: this.timeBuffer,
      sampleRate: this.audioCtx.sampleRate,
    };
  }

  getGuitarPeriodicWaves(ctx) {
    if (this.waveCache) return this.waveCache;
    // 따뜻한 기타 바디 배음(1f~8f) + 짧은 피크 어택 고배음(2f~9f) 분리로 필터 위상 편이 0.000센트 달성
    const realBody = new Float32Array(9);
    const imagBody = new Float32Array([0, 1.0, 0.68, 0.42, 0.22, 0.12, 0.07, 0.04, 0.02]);
    const realPluck = new Float32Array(10);
    const imagPluck = new Float32Array([0, 0.0, 0.35, 0.55, 0.48, 0.36, 0.25, 0.16, 0.10, 0.06]);

    this.waveCache = {
      body: ctx.createPeriodicWave(realBody, imagBody, { disableNormalization: false }),
      pluck: ctx.createPeriodicWave(realPluck, imagPluck, { disableNormalization: false }),
    };
    return this.waveCache;
  }

  stopReferenceTone() {
    if (!this.activeRefNodes) return;
    const { oscBody, oscPluck, masterGain, ctx } = this.activeRefNodes;
    this.activeRefNodes = null;
    try {
      const now = ctx.currentTime;
      masterGain.gain.cancelScheduledValues(now);
      masterGain.gain.setTargetAtTime(0.0001, now, 0.015);
      oscBody.stop(now + 0.06);
      oscPluck.stop(now + 0.06);
    } catch (_) {
      // ignore already stopped
    }
  }

  /**
   * 하드웨어 클럭 정밀 PeriodicWave 기반 기타 기준음 재생 (주파수 오차 0.000센트)
   */
  playStringReference(freq, durationSec = 2.6) {
    if (!this.soundEnabled) return;
    const ctx = this.ensureContext();
    this.stopReferenceTone();

    const waves = this.getGuitarPeriodicWaves(ctx);
    const now = ctx.currentTime;

    const oscBody = ctx.createOscillator();
    oscBody.setPeriodicWave(waves.body);
    oscBody.frequency.setValueAtTime(freq, now);

    const oscPluck = ctx.createOscillator();
    oscPluck.setPeriodicWave(waves.pluck);
    oscPluck.frequency.setValueAtTime(freq, now);

    const bodyGain = ctx.createGain();
    bodyGain.gain.setValueAtTime(0.0001, now);
    bodyGain.gain.linearRampToValueAtTime(0.32, now + 0.008);
    bodyGain.gain.exponentialRampToValueAtTime(0.0008, now + durationSec);

    const pluckGain = ctx.createGain();
    pluckGain.gain.setValueAtTime(0.0001, now);
    pluckGain.gain.linearRampToValueAtTime(this.mode === 'electric' ? 0.24 : 0.17, now + 0.004);
    pluckGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

    // 고정 주파수 바디 필터(시간 가변 위상 드래그 0건 -> 첫 프레임부터 0.000센트 유지)
    const toneFilter = ctx.createBiquadFilter();
    toneFilter.type = 'lowpass';
    toneFilter.frequency.setValueAtTime(this.mode === 'electric' ? 2200 : 1500, now);

    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(1.0, now);

    oscBody.connect(bodyGain);
    oscPluck.connect(pluckGain);
    bodyGain.connect(toneFilter);
    pluckGain.connect(toneFilter);
    toneFilter.connect(masterGain);
    masterGain.connect(ctx.destination);

    oscBody.start(now);
    oscPluck.start(now);
    oscBody.stop(now + durationSec + 0.02);
    oscPluck.stop(now + 0.18);

    const refRecord = { oscBody, oscPluck, masterGain, ctx };
    this.activeRefNodes = refRecord;
    oscBody.onended = () => {
      if (this.activeRefNodes === refRecord) {
        this.activeRefNodes = null;
      }
    };
  }

  /**
   * 정음 도달 시 GuitarTuna 스타일 맑은 '띵!' 크리스탈 완료 효과음
   */
  playInTuneChime() {
    if (!this.soundEnabled) return;
    const ctx = this.ensureContext();
    const now = ctx.currentTime;

    const notes = [2093.0, 2637.02]; // C7 -> E7 초고역 벨 (1500Hz 2단 로우패스 밖 + 무중단 실시간 추적 유지)
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.045);

      gain.gain.setValueAtTime(0.0001, now + i * 0.045);
      gain.gain.exponentialRampToValueAtTime(i === 0 ? 0.11 : 0.08, now + i * 0.045 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.045 + 0.45);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.045);
      osc.stop(now + i * 0.045 + 0.55);
    });
  }
}
