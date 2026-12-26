/**
 * v12 기타 고유 음색 판별 · 높은 E(1번줄) 고역 서브밴드 · 3.2초 스마트 바늘 홀드 · Breaker 적발 방어 영구 회귀 테스트
 */

import {
  GUITAR_STRINGS,
  centsBetween,
  formatPitchReading,
} from '../js/pitch-detector.js?v=20261226_12';
import { PitchStabilizer } from '../js/pitch-stabilizer.js?v=20261226_12';
import { AnalogPhaseTracker } from '../js/phase-tracker.js?v=20261226_12';
import { SplNoiseAnalyzer } from '../js/spl-meter.js?v=20261226_12';
import { SpectralWienerCleaner } from '../js/spectrum-wiener.js?v=20261226_12';
import { RealtimeGuitarPipeline } from '../js/guitar-timbre.js?v=20261226_12';
import { TunerPitchCanvas, PITCH_HOLD_MS } from '../js/tuner-canvas.js?v=20261226_12';

function createRng(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s / 2147483647) * 2 - 1;
  };
}

// audio-engine.js 프리필터(68Hz HPF + 60Hz Notch + 280Hz +3.5dB HighShelf + 2600/3200Hz LPF) 동일 체인
async function applyEnginePreFilter(rawBuf, sr = 48000, gain = 2.2, mode = 'acoustic') {
  const off = new OfflineAudioContext(1, rawBuf.length, sr);
  const ab = off.createBuffer(1, rawBuf.length, sr);
  ab.copyToChannel(rawBuf, 0);
  const src = off.createBufferSource();
  src.buffer = ab;
  const hp = off.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 68;
  const notch = off.createBiquadFilter(); notch.type = 'notch'; notch.frequency.value = 60; notch.Q.value = 5.0;
  const hs = off.createBiquadFilter(); hs.type = 'highshelf'; hs.frequency.value = 280; hs.gain.value = 3.5;
  const lp = off.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = mode === 'chromatic' ? 3200 : 2600;
  const g = off.createGain(); g.gain.value = gain;
  src.connect(hp); hp.connect(notch); notch.connect(hs); hs.connect(lp); lp.connect(g); g.connect(off.destination);
  src.start(0);
  return (await off.startRendering()).getChannelData(0);
}

function runV12WorkletPipeline(buf, sr = 48000, opts = {}) {
  const { gain = 2.2, mode = 'acoustic', lockedStringNumber = 0 } = opts;
  const pipeline = new RealtimeGuitarPipeline(2048, 512);
  const stab = new PitchStabilizer();
  if (lockedStringNumber > 0) stab.setManualString(lockedStringNumber);

  const frames = [];
  for (let pos = 0; pos + 2048 <= buf.length; pos += 512) {
    const win = buf.subarray(pos, pos + 2048);
    const tSec = (pos + 2048) / sr;
    const nowMs = tSec * 1000;
    const msg = pipeline.processWindow(win, sr, {
      totalGain: gain,
      mode,
      lockedStringNumber,
      elapsedSec: 512 / sr,
      advanceSamples: 512,
    });
    const fmt = formatPitchReading(msg, {
      mode,
      autoString: lockedStringNumber === 0,
      lockedStringNumber: lockedStringNumber || 6,
    });
    const out = stab.process(fmt, nowMs, {
      mode,
      autoString: lockedStringNumber === 0,
      lockedStringNumber: lockedStringNumber || 6,
    });
    frames.push({ tSec, ...out });
  }
  return frames;
}

export async function runV12RegressionCases(logs, assert) {
  // 18. [회귀 #20] 실내 저역 공조 소음 속 1번줄(높은 E, 329.6Hz) 듀얼밴드 서스테인 향상 & 2배음(659Hz)/저음줄 오판 0건
  {
    const sr = 48000;
    const total = sr * 3;
    const rand = createRng(7131);
    const e4 = GUITAR_STRINGS.find((s) => s.number === 1);
    const buf = new Float32Array(total);
    let phase = 0;
    let lowN = 0;
    for (let i = 0; i < total; i++) {
      const t = i / sr;
      const w = rand();
      lowN = 0.965 * lowN + 0.035 * w;
      let v = 0.0018 * w + 0.0024 * lowN * 3.2;
      if (t >= 0.4) {
        const tp = t - 0.4;
        const c = -22 + 10 * Math.exp(-tp / 0.045) + 3.2 * Math.sin(2 * Math.PI * 3.9 * tp);
        const f = e4.freq * Math.pow(2, c / 1200);
        phase += (2 * Math.PI * f) / sr;
        const harms = [0.32, 1.00, 0.78, 0.60, 0.45, 0.32];
        let s = 0;
        for (let h = 0; h < harms.length; h++) {
          s += harms[h] * Math.exp(-tp * 3.1 * (1 + 0.18 * h)) * Math.sin((h + 1) * phase + h * 0.4);
        }
        v += 0.015 * Math.min(1, tp / 0.003) * s;
      }
      buf[i] = v;
    }

    const frs = runV12WorkletPipeline(await applyEnginePreFilter(buf, sr, 2.2), sr).filter((f) => f.tSec >= 0.42);
    const e4Frs = frs.filter((f) => f.detected && f.stringInfo && f.stringInfo.number === 1);
    const wrongFrs = frs.filter((f) => f.detected && (!f.stringInfo || f.stringInfo.number !== 1 || Math.abs(f.cents) > 120));
    const sustainSec = e4Frs.length >= 2 ? e4Frs[e4Frs.length - 1].tSec - e4Frs[0].tSec : 0;

    assert(
      sustainSec >= 0.80 && e4Frs.length >= 75,
      `1번줄(높은 E) 저역 소음 환경 서스테인 부족: ${sustainSec.toFixed(2)}s / ${e4Frs.length}프레임 (v11은 0.52s / 46프레임)`
    );
    assert(wrongFrs.length === 0, `1번줄 감쇠 중 타 현/옥타브/주변소음 점프 발생 (${wrongFrs.length}프레임)`);

    const a2 = GUITAR_STRINGS.find((s) => s.number === 5);
    const a2Buf = new Float32Array(sr * 1.2);
    let aPh = 0;
    for (let i = 0; i < a2Buf.length; i++) {
      const t = i / sr;
      let v = 0.0015 * rand();
      if (t >= 0.25) {
        const tp = t - 0.25;
        aPh += (2 * Math.PI * a2.freq) / sr;
        v += 0.05 * Math.min(1, tp / 0.003) * Math.exp(-tp * 1.3) * (
          0.35 * Math.sin(aPh) + 0.75 * Math.sin(2 * aPh) + 1.0 * Math.sin(3 * aPh) + 0.65 * Math.sin(4 * aPh)
        );
      }
      a2Buf[i] = v;
    }
    const a2Det = runV12WorkletPipeline(await applyEnginePreFilter(a2Buf, sr, 2.2), sr).filter((f) => f.detected);
    assert(a2Det.length > 30 && a2Det.every((f) => f.stringInfo.number === 5), '5번줄(3배음 330Hz)이 1번줄로 오판되면 안 됨');
    logs.push(`PASS High-E (E4) Dual-Band Sustain (${sustainSec.toFixed(2)}s / ${e4Frs.length}f vs v11 0.52s / 46f) & Sub-Harmonic Veto`);
  }

  // 19. [회귀 #21] 기타 고유 음색 판별기: 사람 말소리(모음 크레센도+억양 글라이드) 및 책상 충격음('탁!') 오감지 0건
  {
    const sr = 48000;
    const rand = createRng(55119);
    const envBuf = new Float32Array(sr * 2.4);
    let vPh = 0;
    for (let i = 0; i < envBuf.length; i++) {
      const t = i / sr;
      let s = 0.0015 * rand();
      for (const hitT of [0.35, 0.85]) {
        if (t >= hitT && t < hitT + 0.09) {
          const dt = t - hitT;
          s += 0.32 * Math.exp(-dt * 65) * (rand() * 0.8 + 0.4 * Math.sin(2 * Math.PI * 145 * dt));
        }
      }
      if (t >= 1.15 && t < 2.15) {
        const ts = t - 1.15;
        const syllEnv = Math.max(0, Math.sin(2 * Math.PI * 2.6 * ts));
        const glideCents = 240 * Math.sin(2 * Math.PI * 2.2 * ts) + 95 * Math.cos(2 * Math.PI * 5.3 * ts);
        const fVoice = 152.0 * Math.pow(2, glideCents / 1200);
        vPh += (2 * Math.PI * fVoice) / sr;
        const voiced = 0.6 * Math.sin(vPh) + 0.8 * Math.sin(2 * vPh) + 0.5 * Math.sin(3 * vPh);
        const unvoiced = 0.45 * rand();
        s += 0.045 * syllEnv * (voiced * 0.65 + unvoiced * 0.35);
      }
      envBuf[i] = s;
    }

    const noiseFrames = runV12WorkletPipeline(await applyEnginePreFilter(envBuf, sr, 2.2), sr);
    const falseDetects = noiseFrames.filter((f) => f.detected).length;
    assert(falseDetects === 0, `충격음/사람 말소리 오감지 발생: ${falseDetects}프레임`);
    logs.push('PASS Guitar Timbre Gate: 0 False Detections on Desk Knock Transients & Human Speech Glide');
  }

  // 20. [회귀 #22 & #23] 저속 미세 페그 조절(8 ¢/s) 실시간 추종(지연 < 1.65¢) 및 0¢ 정지 고정 검증
  {
    const sr = 48000;
    const raw = new Float32Array(Math.floor(sr * 3.4));
    const rand = createRng(424242);
    const str = GUITAR_STRINGS.find((s) => s.number === 4);
    let phase = 0;
    const trueC = (t) => (t < 0.4 ? -20 : Math.min(0, -20 + 8.0 * (t - 0.4)));
    for (let i = 0; i < raw.length; i++) {
      const t = i / sr;
      const beat = 3.2 * Math.sin(2 * Math.PI * 3.8 * t);
      const f = str.freq * Math.pow(2, (trueC(t) + beat) / 1200);
      phase += (2 * Math.PI * f) / sr;
      raw[i] = 0.045 * (0.7 * Math.sin(phase) + 0.85 * Math.sin(2 * phase) + 0.35 * Math.sin(3 * phase)) + 0.0018 * rand();
    }

    const frs = runV12WorkletPipeline(await applyEnginePreFilter(raw, sr, 2.2), sr, { lockedStringNumber: 4 });
    const dummyCanvas = document.createElement('canvas');
    dummyCanvas.width = 360;
    dummyCanvas.height = 210;
    const gauge = new TunerPitchCanvas(dummyCanvas);

    let maxTrend = 0;
    let sumLag = 0;
    let cnt = 0;
    for (const f of frs) {
      const nowMs = f.tSec * 1000;
      gauge.pushReading(f, false, nowMs);
      gauge.render(nowMs);
      if (f.tSec >= 0.75 && f.tSec <= 2.85 && f.detected) {
        maxTrend = Math.max(maxTrend, f.trendRatio || 0);
        const needleEquivCents = (gauge.springPos / 0.62) * 30;
        sumLag += Math.abs(needleEquivCents - trueC(f.tSec));
        cnt++;
      }
    }
    const avgLag = sumLag / Math.max(1, cnt);
    assert(maxTrend >= 0.35, `저속 페그 조절(8 c/s) 시 trendGain 미작동: maxTrend=${maxTrend.toFixed(3)}`);
    assert(avgLag < 1.65, `저속 페그 조절(8 c/s) 바늘 평균 지연 초과: ${avgLag.toFixed(2)}c`);
    logs.push(`PASS Fine Slow-Peg Tracking (8 c/s): maxTrend=${maxTrend.toFixed(2)}, avgNeedleLag=${avgLag.toFixed(2)}c (~${Math.round((avgLag / 8) * 1000)}ms)`);
  }

  // 21. [회귀 #24] 3.2초 스마트 바늘 홀드 · 완전 대기 중앙(0) 복귀 · 광역(-140c ~ -50c) 비선형 이동성 검증
  {
    const dummyCanvas = document.createElement('canvas');
    dummyCanvas.width = 360;
    dummyCanvas.height = 210;
    const gauge = new TunerPitchCanvas(dummyCanvas);

    assert(Math.abs(gauge.springPos) < 0.01, `대기 바늘 초기 위치가 중앙(0)이 아님: ${gauge.springPos}`);
    const spanWide = Math.abs(gauge.centsToAnalogNorm(-140) - gauge.centsToAnalogNorm(-50));
    assert(spanWide >= 0.19, `광역 낮은 음(-140c~-50c) 바늘 이동폭 부족: ${spanWide.toFixed(3)}`);

    gauge.pushReading({
      detected: true, cents: -28.0, displayValue: -28, inTune: false,
      coachingText: '음조 올리기 (조임)', trendRatio: 0, isPegTurning: false, deltaHz: -2.6,
    }, false, 1000);
    const targetAtMinus28 = gauge.targetNormX;

    gauge.pushReading({ detected: false }, false, 1650);
    gauge.render(1650);
    assert(gauge.isHolding === true && Math.abs(gauge.springPos - targetAtMinus28) < 0.03, '0.65초 홀드 유지 실패');

    gauge.pushReading({ detected: false }, false, 3600);
    gauge.render(3600);
    assert(gauge.isHolding === true && Math.abs(gauge.springPos - targetAtMinus28) < 0.03, '2.6초 홀드 유지 실패');

    gauge.pushReading({ detected: false }, false, 1000 + PITCH_HOLD_MS + 200);
    for (let t = 0; t < 40; t++) gauge.render(1000 + PITCH_HOLD_MS + 200 + t * 30);
    assert(!gauge.isHolding && !gauge.active && Math.abs(gauge.springPos) < 0.02, '3.2초 초과 후 중앙 대기 복귀 실패');
    logs.push(`PASS 3.2s Smart Pitch Hold, Center Idle Rest & Wide-Range (-140c..-50c span=${spanWide.toFixed(2)}) Gauge`);
  }

  // 22. [회귀 #25 - Breaker P0-1/P0-3/P1-4/P1-6] 위너 부트스트랩·크로매틱 C6(1046.5Hz) 크레센도·고속 페그(360c/s)·고역셸프 클립해소·드롭 Cycle-Slip 방어
  {
    // (a) P0-1: -60dBFS 실내 노이즈에서 위너 배경소음 부트스트랩이 Deadlock 없이 즉시 적응하는지 검증
    const cleaner = new SpectralWienerCleaner(2048);
    const rand = createRng(33117);
    const noiseWin = new Float32Array(2048);
    for (let step = 0; step < 8; step++) {
      for (let i = 0; i < 2048; i++) noiseWin[i] = 0.002 * rand();
      cleaner.analyzeAndClean(noiseWin, 48000, { totalGain: 2.2, isTracking: false, isAttack: false });
    }
    assert(cleaner.noiseAdaptSteps >= 6 && cleaner.noisePower[20] > 1e-6, `위너 배경소음 부트스트랩 동결 발생 (steps=${cleaner.noiseAdaptSteps})`);

    // (b) P0-3: 크로매틱 고음 C6(1046.5Hz) 크레센도 지속음 인식 & 기타 모드 빠른 페그 회전(360c/s: -150c -> 0c in 0.42s) 무중단 추적
    const sr = 48000;
    const c6Buf = new Float32Array(Math.floor(sr * 0.8));
    const fC6 = 1046.502;
    for (let i = 0; i < c6Buf.length; i++) {
      const t = i / sr;
      const swell = Math.min(1, t / 0.35);
      c6Buf[i] = 0.04 * swell * (Math.sin(2 * Math.PI * fC6 * t) + 0.55 * Math.sin(4 * Math.PI * fC6 * t) + 0.25 * Math.sin(6 * Math.PI * fC6 * t));
    }
    const c6Frs = runV12WorkletPipeline(await applyEnginePreFilter(c6Buf, sr, 2.2, 'chromatic'), sr, { mode: 'chromatic' });
    const c6Ok = c6Frs.filter((f) => f.detected && f.chromatic && f.chromatic.midi === 84);
    assert(c6Ok.length >= 25, `크로매틱 고음 C6(1046.5Hz) 크레센도 지속음 인식 실패 (ok=${c6Ok.length})`);

    const fastPegBuf = new Float32Array(sr * 1);
    let pFast = 0;
    const g3 = GUITAR_STRINGS.find((s) => s.number === 3);
    for (let i = 0; i < fastPegBuf.length; i++) {
      const t = i / sr;
      if (t >= 0.15) {
        const tp = t - 0.15;
        const c = tp < 0.15 ? -150 : Math.min(0, -150 + 360 * (tp - 0.15));
        pFast += (2 * Math.PI * g3.freq * Math.pow(2, c / 1200)) / sr;
        fastPegBuf[i] = 0.06 * Math.exp(-tp * 0.7) * (0.7 * Math.sin(pFast) + 0.9 * Math.sin(2 * pFast) + 0.45 * Math.sin(3 * pFast));
      }
    }
    const fastFrs = runV12WorkletPipeline(await applyEnginePreFilter(fastPegBuf, sr, 2.2), sr, { lockedStringNumber: 3 });
    const reachedNearZero = fastFrs.some((f) => f.detected && Math.abs(f.cents) < 6.0);
    assert(reachedNearZero, '빠른 페그 회전(360 c/s, -150c -> 0c) 도중 락 파괴로 0c 도달 실패');

    // (c) P1-4: 330Hz 고음현 큰 정상 입력(원시 피크 0.65)에 대해 게인을 0.4x(totalGain=0.88)로 낮추면 클리핑 경보가 꺼져야 함
    const highTone = new Float32Array(2048);
    for (let i = 0; i < 2048; i++) highTone[i] = 0.65 * Math.sin(2 * Math.PI * 330 * (i / sr));
    const filtLowGain = await applyEnginePreFilter(highTone, sr, 0.88);
    const splLow = new SplNoiseAnalyzer(512).analyze(filtLowGain.subarray(0, 2048), sr, { totalGain: 0.88 });
    assert(splLow.isClipped === false, '게인을 낮춘 정상 고역 신호(0.65 ADC)에서 가짜 클리핑 고착 발생');

    // (d) P1-6: 3홉 드롭 후 재감지 시 AnalogPhaseTracker Cycle-Slip 오차 스파이크 차단 검증
    const pt = new AnalogPhaseTracker(2048, 512);
    const fTrue = 196.0 * Math.pow(2, -9.0 / 1200);
    const longTone = new Float32Array(2048 + 512 * 10);
    for (let i = 0; i < longTone.length; i++) longTone[i] = 0.1 * (Math.sin(2 * Math.PI * fTrue * (i / sr)) + 0.8 * Math.sin(4 * Math.PI * fTrue * (i / sr)));
    pt.track(longTone.subarray(0, 2048), sr, 196.0, fTrue, { absSampleIndex: 0 });
    pt.track(longTone.subarray(512, 2560), sr, 196.0, fTrue, { absSampleIndex: 512 });
    pt.notifyDrop(); // 3홉 드롭 시뮬레이션
    const afterDrop = pt.track(longTone.subarray(512 * 5, 512 * 5 + 2048), sr, 196.0, fTrue, { absSampleIndex: 512 * 5 });
    const afterDrop2 = pt.track(longTone.subarray(512 * 6, 512 * 6 + 2048), sr, 196.0, fTrue, { absSampleIndex: 512 * 6 });
    assert(Math.abs(centsBetween(afterDrop.frequency, fTrue)) < 1.0 && Math.abs(centsBetween(afterDrop2.frequency, fTrue)) < 0.5, '드롭 직후 위상 Cycle-Slip 스파이크 발생');
    logs.push('PASS Breaker v12 Defenses: Wiener Bootstrap, Chromatic C6 Swell, Fast-Peg(360c/s), HighShelf Clip Relief & Drop Phase-Sync');
  }
}
