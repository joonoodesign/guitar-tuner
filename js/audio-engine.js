/**
 * Web Audio 마이크 입력 & 실제 기타 줄 소리(Karplus-Strong) 합성 엔진
 * - 스마트폰 OS 자동 노이즈 억제 해제(서스테인 끊김 방지)
 * - 일렉기타 언플러그드 초고감도 프리앰프 증폭 (4.5x)
 * - 외부 MP3 없이 순수 물리 모델링 기타 줄 기준음 & '띵!' 완료 차임벨 합성
 */

export class TunerAudioEngine {
  constructor() {
    this.audioCtx = null;
    this.mediaStream = null;
    this.sourceNode = null;
    this.highpassNode = null;
    this.lowpassNode = null;
    this.preampNode = null;
    this.analyserNode = null;
    this.timeBuffer = null;
    this.isListening = false;
    this.mode = 'acoustic';
    this.soundEnabled = true;
  }

  ensureContext() {
    if (!this.audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioContextClass();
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

    // 스마트폰 OS가 기타 울림을 배경 소음으로 오인해 깎아버리지 않도록 Raw 오디오 제약 요청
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

    // 에어컨·발소리 초저역 험(<52Hz) 차단 + 스마트폰 소형 마이크 저역 기본파(E2~D3) 보강 + 고차 배음 억제
    this.highpassNode = ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 52;

    this.bassBoostNode = ctx.createBiquadFilter();
    this.bassBoostNode.type = 'lowshelf';
    this.bassBoostNode.frequency.value = 165;
    this.bassBoostNode.gain.value = 7.5;

    this.lowpassNode = ctx.createBiquadFilter();
    this.lowpassNode.type = 'lowpass';
    this.lowpassNode.frequency.value = this.mode === 'chromatic' ? 1400 : 720;

    this.preampNode = ctx.createGain();
    this.updateModePreamp(this.mode);

    this.analyserNode = ctx.createAnalyser();
    this.analyserNode.fftSize = 4096;
    this.analyserNode.smoothingTimeConstant = 0.0;

    this.sourceNode.connect(this.highpassNode);
    this.highpassNode.connect(this.bassBoostNode);
    this.bassBoostNode.connect(this.lowpassNode);
    this.lowpassNode.connect(this.preampNode);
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
    // 일렉기타 앰프 미연결 생소리는 진폭이 매우 작으므로 4.5배 프리앰프 증폭
    const targetGain = mode === 'electric' ? 4.5 : 1.35;
    this.preampNode.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.03);
    if (this.lowpassNode) {
      this.lowpassNode.frequency.setTargetAtTime(mode === 'chromatic' ? 1400 : 720, this.audioCtx.currentTime, 0.03);
    }
  }

  setSoundEnabled(enabled) {
    this.soundEnabled = Boolean(enabled);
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

  /**
   * Karplus-Strong 물리 모델링 기반 실제 기타 현 튕김 기준음 합성
   * 줄 원형 버튼(D·A·E / G·B·E) 터치 시 귀로도 음정을 맞출 수 있도록 재생
   */
  playStringReference(freq, durationSec = 2.2) {
    if (!this.soundEnabled) return;
    const ctx = this.ensureContext();
    const sampleRate = ctx.sampleRate;
    const totalSamples = Math.floor(sampleRate * durationSec);
    const audioBuffer = ctx.createBuffer(1, totalSamples, sampleRate);
    const out = audioBuffer.getChannelData(0);

    const period = Math.max(4, Math.round(sampleRate / freq));
    const ring = new Float32Array(period);

    // 피크 탄성 초기 버스트 (부드러운 로우패스 스무딩으로 따스한 원목 통기타 톤 구현)
    let prev = 0;
    for (let i = 0; i < period; i++) {
      const white = Math.random() * 2 - 1;
      ring[i] = 0.55 * white + 0.45 * prev;
      prev = ring[i];
    }

    // 저음현일수록 서스테인이 길게 남도록 감쇠 계수 보정
    const damping = freq < 130 ? 0.9965 : freq < 220 ? 0.995 : 0.9935;
    let idx = 0;

    for (let i = 0; i < totalSamples; i++) {
      const nextIdx = (idx + 1) % period;
      const current = ring[idx];
      out[i] = current * 0.48;
      ring[idx] = damping * 0.5 * (current + ring[nextIdx]);
      idx = nextIdx;
    }

    // 끝단 페이드아웃으로 클릭 노이즈 방지
    const fadeLen = Math.floor(sampleRate * 0.08);
    for (let i = 0; i < fadeLen; i++) {
      out[totalSamples - 1 - i] *= i / fadeLen;
    }

    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;

    // 바디 공명감 보강 필터
    const bodyFilter = ctx.createBiquadFilter();
    bodyFilter.type = 'peaking';
    bodyFilter.frequency.value = this.mode === 'electric' ? 820 : 210;
    bodyFilter.Q.value = 1.6;
    bodyFilter.gain.value = 4.5;

    src.connect(bodyFilter);
    bodyFilter.connect(ctx.destination);
    src.start();
  }

  /**
   * 정음 도달 시 GuitarTuna 스타일 맑은 '띵!' 크리스탈 완료 효과음
   */
  playInTuneChime() {
    if (!this.soundEnabled) return;
    const ctx = this.ensureContext();
    const now = ctx.currentTime;

    const notes = [1046.5, 1567.98]; // C6 -> G6 맑은 5도 화음 벨
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.045);

      gain.gain.setValueAtTime(0.0001, now + i * 0.045);
      gain.gain.exponentialRampToValueAtTime(i === 0 ? 0.22 : 0.16, now + i * 0.045 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.045 + 0.52);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.045);
      osc.stop(now + i * 0.045 + 0.55);
    });
  }
}
