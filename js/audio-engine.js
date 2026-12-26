/**
 * Web Audio 마이크 입력 (AudioWorklet + 동시성 잠금 + 트랙 종료 복구 + 선형 게인 + 고역 셸프) & 기준음 엔진 (v12)
 * - startMicrophone() Promise 뮤텍스로 비제스처 자동 시작 vs 사용자 터치 동시 진입 경합 원천 차단
 * - 모바일 통화/잠금 복귀 시 MediaStreamTrack 'ended' 자동 감지 및 재연결 복구 지원
 * - 16kHz 블루투스 HFP ~ 384kHz 고샘플레이트 인터페이스 전 범위 자동 창 스케일링(E2 82.4Hz 주기 보존)
 * - 기준음 재생 중(isReferencePlaying) 및 완료 차임벨(isChimeActive) 역유입 보호 제공
 */

export class TunerAudioEngine {
  constructor() {
    this.audioCtx = null;
    this.mediaStream = null;
    this.sourceNode = null;
    this.highpassNode = null;
    this.humNotchNode = null;
    this.highshelfNode = null;
    this.lowpassNode = null;
    this.preampNode = null;
    this.analyserNode = null;
    this.workletNode = null;
    this.silentGainNode = null;
    this.timeBuffer = null;
    this.isListening = false;
    this.useWorklet = false;
    this.mode = 'acoustic';
    this.userGain = 1.0;
    this.targetStringNumber = 0;
    this.soundEnabled = true;
    this.activeRefNodes = null;
    this.refMuteUntil = 0;
    this.waveCache = null;
    this.chimeMuteUntil = 0;
    this.onPitchCallback = null;
    this.onTrackEnded = null;
    this.workletLoaded = false;
    this._startPromise = null;
  }

  getBaseModeGain(mode = this.mode) {
    return mode === 'electric' ? 4.8 : 2.2;
  }

  getTotalPreampGain(mode = this.mode) {
    return this.getBaseModeGain(mode) * this.userGain;
  }

  hasLiveTrack() {
    return Boolean(
      this.mediaStream &&
      this.mediaStream.getAudioTracks().some((t) => t.readyState === 'live')
    );
  }

  isContextRunning() {
    return Boolean(this.audioCtx && this.audioCtx.state === 'running');
  }

  async ensureContext() {
    if (!this.audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      try {
        this.audioCtx = new AudioContextClass({ sampleRate: 48000 });
      } catch (_) {
        this.audioCtx = new AudioContextClass();
      }
      this.waveCache = null;
      this.workletLoaded = false;
    }
    if (this.audioCtx.state !== 'running') {
      try {
        await this.audioCtx.resume();
      } catch (_) {
        // 사용자 제스처 전 자동 호출 시 예외 무시 (호출자가 isContextRunning()으로 상태 확인)
      }
    }
    return this.audioCtx;
  }

  async startMicrophone(onPitch = null) {
    if (onPitch) {
      this.onPitchCallback = onPitch;
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    this._startPromise = this._startMicrophoneInternal();
    try {
      return await this._startPromise;
    } finally {
      this._startPromise = null;
    }
  }

  async _startMicrophoneInternal() {
    if (this.isListening && this.hasLiveTrack()) {
      await this.ensureContext();
      return true;
    }
    if (this.isListening || this.mediaStream) {
      this.stopMicrophone();
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('이 브라우저는 마이크 입력을 지원하지 않습니다. HTTPS 주소로 접속해 주세요.');
    }

    const ctx = await this.ensureContext();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: { ideal: false },
        noiseSuppression: { ideal: false },
        autoGainControl: { ideal: false },
        channelCount: { ideal: 1 },
      },
      video: false,
    });

    this.mediaStream = stream;
    stream.getAudioTracks().forEach((track) => {
      track.addEventListener('ended', () => {
        if (this.mediaStream === stream) {
          this.stopMicrophone();
          if (typeof this.onTrackEnded === 'function') {
            this.onTrackEnded();
          }
        }
      });
    });

    await this.ensureContext();

    // 16kHz 블루투스 마이크 ~ 384kHz 오디오 인터페이스 전 영역에서 ~42.7ms 분석 창 비율을 보존하는 2의 거듭제곱 스케일링
    const sr = ctx.sampleRate || 48000;
    const srScale = sr >= 280000 ? 8 : sr >= 140000 ? 4 : sr >= 80000 ? 2 : sr < 28000 ? 0.5 : 1;
    const winSize = Math.round(2048 * srScale);
    const hopSize = Math.round(512 * srScale);

    this.sourceNode = ctx.createMediaStreamSource(this.mediaStream);

    this.highpassNode = ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 68;

    this.humNotchNode = ctx.createBiquadFilter();
    this.humNotchNode.type = 'notch';
    this.humNotchNode.frequency.value = 60;
    this.humNotchNode.Q.value = 5.0;

    // 1·2번줄(B3 247Hz · E4 330Hz)의 낮은 통기타 방사 음압을 보상하는 선형 고역 셸프(+3.5dB, 비선형 왜곡 0%)
    this.highshelfNode = ctx.createBiquadFilter();
    this.highshelfNode.type = 'highshelf';
    this.highshelfNode.frequency.value = 280;
    this.highshelfNode.gain.value = 3.5;

    const lpFreq = this.mode === 'chromatic' ? 3200 : 2600;
    this.lowpassNode = ctx.createBiquadFilter();
    this.lowpassNode.type = 'lowpass';
    this.lowpassNode.frequency.value = lpFreq;

    this.preampNode = ctx.createGain();
    this.preampNode.gain.value = this.getTotalPreampGain(this.mode);

    this.analyserNode = ctx.createAnalyser();
    this.analyserNode.fftSize = winSize;
    this.analyserNode.smoothingTimeConstant = 0.0;

    this.sourceNode.connect(this.highpassNode);
    this.highpassNode.connect(this.humNotchNode);
    this.humNotchNode.connect(this.highshelfNode);
    this.highshelfNode.connect(this.lowpassNode);
    this.lowpassNode.connect(this.preampNode);
    this.preampNode.connect(this.analyserNode);

    this.timeBuffer = new Float32Array(this.analyserNode.fftSize);

    this.useWorklet = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        if (!this.workletLoaded) {
          await ctx.audioWorklet.addModule('./js/pitch-worklet.js?v=20261226_12');
          this.workletLoaded = true;
        }
        this.workletNode = new AudioWorkletNode(ctx, 'guitar-pitch-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          processorOptions: {
            windowSize: winSize,
            hopSize,
            mode: this.mode,
            totalGain: this.getTotalPreampGain(this.mode),
            lockedStringNumber: this.targetStringNumber,
          },
        });
        this.workletNode.port.onmessage = (event) => {
          if (this.onPitchCallback && event.data) {
            this.onPitchCallback(event.data);
          }
        };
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
      this.workletNode.port.postMessage({
        type: 'setMode',
        mode,
        totalGain: this.getTotalPreampGain(mode),
      });
    }
  }

  setUserGain(multiplier) {
    const clamped = Math.max(0.3, Math.min(3.0, Number(multiplier) || 1.0));
    this.userGain = clamped;
    this.updateModePreamp(this.mode);
    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'setGain',
        totalGain: this.getTotalPreampGain(this.mode),
      });
    }
  }

  setTargetString(stringNumber = 0) {
    this.targetStringNumber = Number(stringNumber) || 0;
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'setTargetString', stringNumber: this.targetStringNumber });
    }
  }

  updateModePreamp(mode) {
    if (!this.preampNode || !this.audioCtx) return;
    const targetGain = this.getTotalPreampGain(mode);
    this.preampNode.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.03);
    const lpFreq = mode === 'chromatic' ? 3200 : 2600;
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

  isReferencePlaying(now = performance.now()) {
    return Boolean(this.activeRefNodes) || now < this.refMuteUntil;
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
    this.refMuteUntil = performance.now() + 140;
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

  async playStringReference(freq, durationSec = 2.6) {
    if (!this.soundEnabled) return;
    const ctx = await this.ensureContext();
    this.stopReferenceTone();

    const waves = this.getGuitarPeriodicWaves(ctx);
    const now = ctx.currentTime;
    this.refMuteUntil = performance.now() + durationSec * 1000 + 160;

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
        this.refMuteUntil = performance.now() + 140;
      }
    };
  }

  async playInTuneChime() {
    if (!this.soundEnabled) return;
    const ctx = await this.ensureContext();
    const now = ctx.currentTime;
    this.chimeMuteUntil = performance.now() + 260;

    const notes = [2093.0, 2637.02];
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
