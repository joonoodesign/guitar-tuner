/**
 * v11 소음측정(SPL) · 맥놀이 평균 고정 · 페그 실시간 0 수렴 · Breaker 적발 방어 영구 회귀 테스트 모듈
 */

import {
  GUITAR_STRINGS,
  analyzeGuitarPitch,
  formatPitchReading,
} from '../js/pitch-detector.js?v=20261226_12';
import { PitchStabilizer } from '../js/pitch-stabilizer.js?v=20261226_12';
import { TunerAudioEngine } from '../js/audio-engine.js?v=20261226_12';
import { AnalogPhaseTracker } from '../js/phase-tracker.js?v=20261226_12';
import { SplNoiseAnalyzer } from '../js/spl-meter.js?v=20261226_12';
import { detectPitchMPM } from '../js/mpm-core.js?v=20261226_12';

export function runV11RegressionCases(logs, assert, generateGuitarWave) {
  // 13. [회귀 #15] 소음측정 표준 L90/MMSE-SPP 바닥소음 추정·고게인(6.6x) 배경험 차단·ADC 클리핑 감지
  {
    const spl = new SplNoiseAnalyzer(512);
    const totalGain = 6.6;
    let seed = 314159;
    const rand = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647) * 2 - 1; };
    let idleOpenAfterAdapt = 0;
    const win = new Float32Array(2048);
    for (let step = 0; step < 30; step++) {
      for (let i = 0; i < 2048; i++) {
        const t = (step * 512 + i) / 48000;
        win[i] = totalGain * (0.0045 * rand() + 0.0035 * Math.sin(2 * Math.PI * 115 * t));
      }
      const st = spl.analyze(win, 48000, { totalGain, isTracking: false, mode: 'acoustic' });
      // 초기 부트스트랩 보강으로 고소음 실내에서도 15홉(~160ms) 이내 즉시 게이트 안정 폐쇄 확인
      if (step >= 15 && st.gateOpen) idleOpenAfterAdapt++;
    }
    assert(idleOpenAfterAdapt === 0, `고게인(6.6x) 고소음 배경에서 바닥소음 게이트 열림 (${idleOpenAfterAdapt}회)`);

    const pluckWin = generateGuitarWave(110.0, 48000, 2048, { amp: 0.09 * totalGain, noiseLevel: 0.004 * totalGain });
    const pluckSt = spl.analyze(pluckWin, 48000, { totalGain, isTracking: false, mode: 'acoustic' });
    assert(pluckSt.gateOpen && pluckSt.isAttack, '바닥소음 적응 후 실제 기타 타현 시 게이트/어택 즉시 개방 실패');
    logs.push('PASS SPL L90/MMSE Fast High-Noise Adaptation & 6.6x Background Hum Gate');
  }

  // 14. [회귀 #16] 실물 현 맥놀이(±5.5c @ 3.8Hz) + 어택 장력 샤프(+14c) 환경 평균값 유지·진동폭 억제
  {
    const sr = 48000;
    const len = sr * 2;
    const sig = new Float32Array(len);
    let ph = 0;
    let seed = 77777;
    const rand = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647) * 2 - 1; };
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const c = -8.0 + 14.0 * Math.exp(-t / 0.045) + 5.5 * Math.sin(2 * Math.PI * 3.8 * t);
      const f = 110.0 * Math.pow(2, c / 1200);
      ph += (2 * Math.PI * f) / sr;
      const env = Math.min(1, t / 0.004) * 0.35 * Math.exp(-t * 1.1);
      sig[i] = env * (0.55 * Math.sin(ph) + 0.9 * Math.sin(2 * ph + 0.3) + 0.4 * Math.sin(3 * ph + 0.7)) + 0.010 * rand();
    }
    const spl = new SplNoiseAnalyzer(512);
    const tracker = new AnalogPhaseTracker(2048, 512);
    const beatStab = new PitchStabilizer();
    const susCents = [];
    for (let pos = 0; pos + 2048 <= len; pos += 512) {
      const win = sig.subarray(pos, pos + 2048);
      const tSec = (pos + 1024) / sr;
      const sp = spl.analyze(win, sr, { totalGain: 2.2, isTracking: true, mode: 'acoustic' });
      const mpm = detectPitchMPM(win, sr, { minFreq: 68, maxFreq: 750, rmsGate: 0.0002, minClarity: 0.70 });
      if (mpm.detected) {
        const tr = tracker.track(win, sr, 110.0, mpm.frequency, { isClipped: sp.isClipped });
        const fmt = formatPitchReading({
          detected: true,
          frequency: tr.locked ? tr.frequency : mpm.frequency,
          confidence: mpm.clarity,
          rms: mpm.rms,
          snrDb: sp.snrDb,
          isAttack: sp.isAttack,
          isClipped: sp.isClipped,
          phaseLocked: tr.locked,
        }, { mode: 'acoustic', autoString: true });
        const out = beatStab.process(fmt, 30000 + tSec * 1000, { mode: 'acoustic', autoString: true });
        if (out.detected && tSec >= 0.28 && tSec <= 1.8) susCents.push(out.cents);
      }
    }
    const mean = susCents.reduce((a, b) => a + b, 0) / susCents.length;
    const std = Math.sqrt(susCents.reduce((a, b) => a + (b - mean) ** 2, 0) / susCents.length);
    const p2p = Math.max(...susCents) - Math.min(...susCents);
    assert(Math.abs(mean - (-8.0)) < 0.7, `평균 음정(-8.0c) 이탈: ${mean.toFixed(2)}c`);
    assert(p2p < 3.2 && std < 0.65, `맥놀이 진동폭 억제 부족 (p2p=${p2p.toFixed(2)}c, std=${std.toFixed(2)}c)`);
    logs.push(`PASS Beating(±5.5c) + Attack(+14c) Mean Hold: mean=${mean.toFixed(2)}c, p2p=${p2p.toFixed(2)}c, std=${std.toFixed(2)}c`);
  }

  // 15. [회귀 #17] 맥놀이(±4.2c) 속 페그 조절(-28c -> 0c) 실시간 추종 및 0c 정지 시 무오버슈트 안착
  {
    const sr = 48000;
    const len = Math.floor(sr * 2.4);
    const sig = new Float32Array(len);
    let ph = 0;
    let seed = 88888;
    const rand = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647) * 2 - 1; };
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const baseC = t < 0.5 ? -28.0 : (t < 1.5 ? -28.0 + 28.0 * ((t - 0.5) / 1.0) : 0.0);
      const beat = 4.2 * Math.sin(2 * Math.PI * 4.1 * t);
      const f = 146.8324 * Math.pow(2, (baseC + beat) / 1200);
      ph += (2 * Math.PI * f) / sr;
      sig[i] = 0.24 * Math.exp(-t * 0.4) * (0.5 * Math.sin(ph) + 0.85 * Math.sin(2 * ph + 0.2) + 0.4 * Math.sin(3 * ph + 0.5)) + 0.008 * rand();
    }
    const tracker = new AnalogPhaseTracker(2048, 512);
    const pegStab = new PitchStabilizer();
    let cornerMaxLag = 0;
    let lagSum = 0;
    let lagCount = 0;
    const zeroHold = [];
    for (let pos = 0; pos + 2048 <= len; pos += 512) {
      const win = sig.subarray(pos, pos + 2048);
      const tSec = (pos + 1024) / sr;
      const mpm = detectPitchMPM(win, sr, { minFreq: 68, maxFreq: 750, rmsGate: 0.0002, minClarity: 0.70 });
      if (mpm.detected) {
        const tr = tracker.track(win, sr, 146.8324, mpm.frequency);
        const fmt = formatPitchReading({
          detected: true,
          frequency: tr.locked ? tr.frequency : mpm.frequency,
          confidence: mpm.clarity,
          rms: mpm.rms,
          phaseLocked: tr.locked,
        }, { mode: 'acoustic', autoString: true });
        const out = pegStab.process(fmt, 40000 + tSec * 1000, { mode: 'acoustic', autoString: true });
        if (tSec >= 0.6 && tSec <= 1.5) {
          const trueMean = -28.0 + 28.0 * ((tSec - 0.5) / 1.0);
          const lag = Math.abs(out.cents - trueMean);
          cornerMaxLag = Math.max(cornerMaxLag, lag);
          lagSum += lag;
          lagCount++;
        }
        if (tSec >= 1.75 && tSec <= 2.35) {
          zeroHold.push(out.cents);
        }
      }
    }
    const meanTurnLag = lagSum / Math.max(1, lagCount);
    const zeroP2p = Math.max(...zeroHold) - Math.min(...zeroHold);
    const zeroMaxOvershoot = Math.max(...zeroHold.map((c) => Math.abs(c)));
    assert(cornerMaxLag < 5.0 && meanTurnLag < 2.8, `맥놀이 중 페그 회전 지연 초과: corner=${cornerMaxLag.toFixed(2)}c, mean=${meanTurnLag.toFixed(2)}c`);
    assert(zeroP2p < 1.6 && zeroMaxOvershoot < 1.5, `0c 안착 후 진동/오버슈트 초과: p2p=${zeroP2p.toFixed(2)}c, max=${zeroMaxOvershoot.toFixed(2)}c`);
    logs.push(`PASS Peg-to-Zero Real-Time Convergence & Zero Hold: meanLag=${meanTurnLag.toFixed(2)}c, zeroHoldP2p=${zeroP2p.toFixed(2)}c`);
  }

  // 16. [회귀 #18] 초기 진입 n=2~4 프레임 중간 스파이크(+22c) 중앙값 방어 & 맥놀이 ΔHz 감속 산출
  {
    const earlyStab = new PitchStabilizer();
    const a2Str = GUITAR_STRINGS.find((s) => s.number === 5);
    const seq = [-6.0, 16.0, -6.2, -5.8];
    let out3 = null;
    seq.forEach((c, idx) => {
      const f = a2Str.freq * Math.pow(2, c / 1200);
      const raw = analyzeGuitarPitch(generateGuitarWave(f), 48000, { mode: 'acoustic', autoString: true });
      out3 = earlyStab.process(raw, 50000 + idx * 11, { mode: 'acoustic', autoString: true });
    });
    assert(Math.abs(out3.cents - (-6.0)) < 1.2, `초기 n=2~4 스파이크 방어 실패: cents=${out3.cents.toFixed(2)}c`);
    assert(typeof out3.deltaHz === 'number' && out3.deltaHz < -0.25 && out3.deltaHz > -0.50, `맥놀이 ΔHz 산출 오차: ${out3.deltaHz}`);
    logs.push(`PASS Early-Frame (n=2..4) Median Outlier Rejection & Beat ΔHz (${out3.deltaHz.toFixed(3)}Hz)`);
  }

  // 17. [회귀 #19 - Breaker P1-4/P1-5/P1-7/P2-2] NaN 무오염·미감지 불명확(isUnclear)·게인 과다/하향 해소·크로매틱 경계 히스테리시스
  {
    // (a) 미감지 프레임 confidence 보존 -> isUnclear 정상 점등
    const unclearFmt = formatPitchReading({ detected: false, rms: 0.02, confidence: 0.48, snrDb: 14.0 }, { mode: 'acoustic' });
    const stUnclear = new PitchStabilizer().process(unclearFmt, 60000, { mode: 'acoustic' });
    assert(stUnclear.isUnclear === true, '미감지 저명확도 프레임에서 isUnclear=true가 전달되어야 함');

    // (b) NaN 샘플 유입 시 SplNoiseAnalyzer 상태 무오염 방어
    const splNan = new SplNoiseAnalyzer(512);
    const badBuf = new Float32Array(2048);
    badBuf[1900] = NaN;
    const nanRes = splNan.analyze(badBuf, 48000, { totalGain: 2.2 });
    assert(nanRes.gateOpen === false && Number.isFinite(splNan.rawEnergyFast), 'NaN 유입으로 SPL IIR 상태 오염 발생');
    const cleanAfterNan = splNan.analyze(generateGuitarWave(110.0), 48000, { totalGain: 2.2 });
    assert(cleanAfterNan.gateOpen === true && Number.isFinite(cleanAfterNan.snrDb), 'NaN 이후 정상 프레임 복구 실패');

    // (c) 과도한 게인 슬라이더(6.6x)로 증폭 포화 시 클리핑 점등 -> 게인 하향(1.1x) 시 클리핑 해소
    const splGain = new SplNoiseAnalyzer(512);
    const rawGuitar = generateGuitarWave(110.0, 48000, 2048, { amp: 0.42, noiseLevel: 0.001 }); // raw peak ~0.42 (<0.96)
    const highBuf = Float32Array.from(rawGuitar, (x) => x * 6.6); // scaled peak > 2.5 (>=0.985)
    const lowBuf = Float32Array.from(rawGuitar, (x) => x * 1.1);  // scaled peak ~0.46 (<0.985)
    assert(splGain.analyze(highBuf, 48000, { totalGain: 6.6 }).isClipped === true, '게인 과다 시 클리핑 경보가 떠야 함');
    assert(splGain.analyze(lowBuf, 48000, { totalGain: 1.1 }).isClipped === false, '게인을 낮추면 클리핑 경보가 해소되어야 함');

    // (d) 크로매틱 ±50¢ 반음 경계 교번 진동(+49c <-> +52c) 시 MIDI 채터링 차단 + 마이크 시작 전 targetStringNumber 보존
    const chrStab = new PitchStabilizer();
    const baseA4 = 440.0;
    const o1 = chrStab.process(formatPitchReading({ detected: true, frequency: baseA4 * Math.pow(2, 48 / 1200), confidence: 0.95, rms: 0.1 }, { mode: 'chromatic' }), 70000, { mode: 'chromatic' });
    const o2 = chrStab.process(formatPitchReading({ detected: true, frequency: baseA4 * Math.pow(2, 52 / 1200), confidence: 0.95, rms: 0.1 }, { mode: 'chromatic' }), 70011, { mode: 'chromatic' });
    assert(o1.chromatic.midi === 69 && o2.chromatic.midi === 69, '크로매틱 반음 경계 1프레임 흔들림에서 음이름이 튀면 안 됨');
    assert(o2.chromatic.noteName === 'A' && o2.cents > 45, `크로매틱 반음 경계 히스테리시스 noteName/부호 불일치: ${o2.chromatic.noteName} ${o2.cents}`);

    const eng = new TunerAudioEngine();
    eng.setTargetString(4);
    assert(eng.targetStringNumber === 4, '마이크 시작 전 수동 선택 줄 번호 보존 실패');
    logs.push('PASS Breaker Defenses: isUnclear Propagation, NaN Immunity, Gain Clip Relief & Chromatic Hysteresis');
  }
}
