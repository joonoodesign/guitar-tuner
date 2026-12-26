/**
 * Web Audio 마이크 입력 (AudioWorklet + 2048 슬라이딩 링버퍼) & 0.000센트 정밀 기준음 엔진 (v8)
 * - 스마트폰 OS 전처리(AEC/NS/AGC) 강제 OFF -> 서스테인 끊김 방지
 * - 65Hz 하이패스(50/60Hz 전원 험 차단) + 1600Hz 1단 로우패스 + 안전한 프리앰프(1.5x/3.5x)
 * - 전용 AudioWorklet 오디오 스레드에서 매 512샘플(10.6ms)마다 MPM 검출 (미지원 시 AnalyserNode 자동 폴백)
 * - 정음 완료 차임벨 재생 직후 260ms 역유입 보호(isChimeActive) 복원
 */

export class TunerAudioEngine {
  constructor() {
    this.audioCtx = null;
    this.mediaStream = null;
    this.sourceNode = null;
    this.highpassNode = null;
    this.humNotchNode = null;
    this.lowpassNode = null;
    this.preampNode = null;
    this.analyserNode = null;
    this.workletNode = null;
    this.silentGainNode = null;
    this.timeBuffer = null;
    this.isListening = false;
    this.useWorklet = false;
    this.mode = 'acoustic';
    this.soundEnabled = true;
    this.activeRefNodes = null;
    this.waveCache = null;
    this.chimeMuteUntil = 0;
    this.onPitchCallback = null;
    this.workletLoaded = false;
  }

  async ensureContext() {
    if (!this.audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioContextClass();
      this.waveCache = null;
      this.workletLoaded = false;
    }
    if (this.audioCtx.state !== 'running') {
      try {
        await this.audioCtx.resume();
      } catch (_) {
        // 사용자 제스처 전 자동 호출 시 예외 무시
      }
    }
    return this.audioCtx;
  }

  async startMicrophone(onPitch = null) {
    if (onPitch) {
      this.onPitchCallback = onPitch;
    }

    if (this.isListening && this.mediaStream) {
      await this.ensureContext();
      return true;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('이 브라우저는 마이크 입력을 지원하지 않습니다. HTTPS 주소로 접속해 주세요.');
    }

    const ctx = await this.ensureContext();

    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: { ideal: false },
        noiseSuppression: { ideal: false },
        autoGainControl: { ideal: false },
        channelCount: { ideal: 1 },
      },
      video: false,
    });

    // iOS Safari는 권한 팝업 종료 직후 AudioContext가 interrupted/suspended 될 수 있어 즉시 재개
    await this.ensureContext();

    this.sourceNode = ctx.createMediaStreamSource(this.mediaStream);

    // 68Hz 하이패스 + 60Hz 노치 필터: 6번줄 E2(82.4Hz)와 온음 내림(D2 73.4Hz)은 보존하면서 60Hz 전원 험과 진동 차단
    this.highpassNode = ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 68;

    this.humNotchNode = ctx.createBiquadFilter();
    this.humNotchNode.type = 'notch';
    this.humNotchNode.frequency.value = 60;
    this.humNotchNode.Q.value = 5.0;

    // 단일 1600Hz 로우패스: 1번줄 E4(329.6Hz)의 1~4배음 온전 보존 + 초고역 노이즈 감쇠 (위상 왜곡 최소화)
    const lpFreq = this.mode === 'chromatic' ? 2000 : 1600;
    this.lowpassNode = ctx.createBiquadFilter();
    this.lowpassNode.type = 'lowpass';
    this.lowpassNode.frequency.value = lpFreq;

    this.preampNode = ctx.createGain();
    this.updateModePreamp(this.mode);

    this.analyserNode = ctx.createAnalyser();
    this.analyserNode.fftSize = 2048;
    this.analyserNode.smoothingTimeConstant = 0.0;

    this.sourceNode.connect(this.highpassNode);
    this.highpassNode.connect(this.humNotchNode);
    this.humNotchNode.connect(this.lowpassNode);
    this.lowpassNode.connect(this.preampNode);
    this.preampNode.connect(this.analyserNode);

    this.timeBuffer = new Float32Array(this.analyserNode.fftSize);

    // 전용 AudioWorklet 연결 (실패 시 자동으로 AnalyserNode 폴백)
    this.useWorklet = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        if (!this.workletLoaded) {
          await ctx.audioWorklet.addModule('./js/pitch-worklet.js?v=20261226_10');
          this.workletLoaded = true;
        }
        this.workletNode = new AudioWorkletNode(ctx, 'guitar-pitch-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          processorOptions: {
            windowSize: 2048,
            hopSize: 512,
            mode: this.mode,
          },
        });
        this.workletNode.port.onmessage = (event) => {
          if (this.onPitchCallback && event.data) {
            this.onPitchCallback(event.data);
          }
        };
        // 오디오 그래프 활성 유지를 위해 무음 게인(0.0)을 거쳐 destination 연결 (하울링 0%)
        this.silentGainNode = ctx.createGain();
        this.silentGainNode.gain.value = 0.0;

        this.preampNode.connect(this.workletNode);
        this.workletNode.connect(this.silentGainNode);
        this.silentGainNode.connect(ctx.destination);
        this.useWorklet = true;
      } catch (err) {
        console.warn('AudioWorklet 초기화 실패 -> AnalyserNode 폴백 사용:', err);
        this.useWorklet = false;
      }
    }

    this.isListening = true;
    return true;
  }

  stopMicrophone() {
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch (_) {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.silentGainNode) {
      try {
        this.silentGainNode.disconnect();
      } catch (_) {
        // ignore
      }
      this.silentGainNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch (_) {
        // ignore
      }
      this.sourceNode = null;
    }
    this.useWorklet = false;
    this.isListening = false;
  }

  setMode(mode) {
    this.mode = mode;
    this.updateModePreamp(mode);
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'setMode', mode });
    }
  }

  setTargetString(stringNumber = 0) {
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'setTargetString', stringNumber });
    }
  }

  updateModePreamp(mode) {
    if (!this.preampNode || !this.audioCtx) return;
    // MPM NSDF는 진폭 불변이므로 안전한 범위(통기타 2.4x, 일렉 5.0x)만 증폭해 1번줄 저음량 SNR 확보
    const targetGain = mode === 'electric' ? 5.0 : 2.4;
    this.preampNode.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.03);
    const lpFreq = mode === 'chromatic' ? 2000 : 1600;
    if (this.lowpassNode) {
      this.lowpassNode.frequency.setTargetAtTime(lpFreq, this.audioCtx.currentTime, 0.03);
    }
  }

  setSoundEnabled(enabled) {
    this.soundEnabled = Boolean(enabled);
    if (!this.soundEnabled) {
      this.stopReferenceTone();
    }
  }

  isChimeActive(now = performance.now()) {
    return now < this.chimeMuteUntil;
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
  async playStringReference(freq, durationSec = 2.6) {
    if (!this.soundEnabled) return;
    const ctx = await this.ensureContext();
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
   * 정음 도달 시 GuitarTuna 스타일 맑은 '띵!' 크리스탈 완료 효과음 + 260ms 역유입 보호
   */
  async playInTuneChime() {
    if (!this.soundEnabled) return;
    const ctx = await this.ensureContext();
    const now = ctx.currentTime;
    this.chimeMuteUntil = performance.now() + 260;

    const notes = [2093.0, 2637.02]; // C7 -> E7
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.045);

      gain.gain.setValueAtTime(0.0001, now + i * 0.045);
      gain.gain.exponentialRampToValueAtTime(i === 0 ? 0.11 : 0.08, now + i * 0.045 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.045 + 0.42);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.045);
      osc.stop(now + i * 0.045 + 0.5);
    });
  }
}
