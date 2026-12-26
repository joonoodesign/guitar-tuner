/**
 * 센트(cents) 도메인 One-Euro Filter 기반 경량 실시간 피치 안정화 모듈 (v8)
 * - Casiez et al. (CHI 2012) One-Euro Filter 단일 적용:
 *   · 정지 상태(변화율≈0) -> 컷오프가 낮아져(minCutoff) 잔떨림을 단단히 고정
 *   · 페그 회전(변화율↑) -> 컷오프가 즉시 상승(beta)해 지연 없이 1:1 실시간 추종
 * - 기존의 5겹 지연·3프레임 차단벽·강제 옥타브 왜곡 전면 제거
 */

import {
  GUITAR_STRINGS,
  IN_TUNE_CENTS,
  centsBetween,
  frequencyToChromatic,
  findNearestGuitarString,
  getCoachingText,
} from './pitch-detector.js?v=20261226_10';

class OneEuroFilter {
  constructor(minCutoff = 1.4, beta = 0.08, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  reset() {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  alpha(cutoff, dt) {
    const tau = 1.0 / (2 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / dt);
  }

  filter(x, timestampMs) {
    if (this.xPrev === null || this.tPrev === null) {
      this.xPrev = x;
      this.dxPrev = 0;
      this.tPrev = timestampMs;
      return x;
    }

    const dt = Math.max(0.005, Math.min(0.25, (timestampMs - this.tPrev) / 1000));
    this.tPrev = timestampMs;

    const dx = (x - this.xPrev) / dt;
    const aD = this.alpha(this.dCutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    this.dxPrev = dxHat;

    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const aX = this.alpha(cutoff, dt);
    const xHat = aX * x + (1 - aX) * this.xPrev;
    this.xPrev = xHat;
    return xHat;
  }
}

export class PitchStabilizer {
  constructor() {
    // 10.6ms 고속 갱신에서 실물 기타 미세떨림(±2c)을 페그 회전으로 오인하지 않도록
    // dCutoff=0.6Hz, beta=0.012, minCutoff=0.95Hz로 튜닝 + 3점 가중 중앙값 전처리로 떨림 원천 억제
    this.centsFilter = new OneEuroFilter(0.95, 0.012, 0.6);
    this.reset();
  }

  reset() {
    this.activeStringNum = null;
    this.activeChromaticMidi = null;
    this.pendingStringNum = null;
    this.pendingStringCount = 0;
    this.lastValidTime = 0;
    this.isInTuneState = false;
    this.lastSmoothedCents = null;
    this.pendingJumpCents = null;
    this.recentCents = [];
    this.centsFilter.reset();
  }

  clearPitchWindow() {
    this.pendingStringNum = null;
    this.pendingStringCount = 0;
    this.isInTuneState = false;
    this.lastSmoothedCents = null;
    this.pendingJumpCents = null;
    this.recentCents = [];
    this.centsFilter.reset();
  }

  setManualString(stringNumber) {
    this.activeStringNum = stringNumber;
    this.clearPitchWindow();
  }

  process(raw, now = performance.now(), options = {}) {
    const {
      mode = 'acoustic',
      autoString = true,
      lockedStringNumber = 6,
      inTuneEnter = IN_TUNE_CENTS,
      inTuneExit = 4.0,
    } = options;

    if (!raw || !raw.detected) {
      if (this.lastValidTime > 0 && now - this.lastValidTime > 360) {
        this.clearPitchWindow();
        if (autoString) {
          this.activeStringNum = null;
          this.activeChromaticMidi = null;
        }
      }
      return { detected: false, rms: raw ? raw.rms : 0 };
    }

    const isFreshPluck = this.lastValidTime === 0 || (now - this.lastValidTime) > 360;
    this.lastValidTime = now;

    if (isFreshPluck) {
      this.clearPitchWindow();
      if (autoString) {
        this.activeStringNum = null;
        this.activeChromaticMidi = null;
      }
    }

    // 1) 크로매틱 모드
    if (mode === 'chromatic') {
      const chr = frequencyToChromatic(raw.frequency);
      if (this.activeChromaticMidi !== chr.midi) {
        this.activeChromaticMidi = chr.midi;
        this.centsFilter.reset();
        this.isInTuneState = false;
      }
      const smoothedCents = this.centsFilter.filter(chr.cents, now);
      this.lastSmoothedCents = smoothedCents;
      return this.buildOutput({
        mode,
        targetFreq: chr.targetFreq,
        smoothedCents,
        confidence: raw.confidence,
        rms: raw.rms,
        chromatic: chr,
        stringInfo: null,
        inTuneEnter,
        inTuneExit,
      });
    }

    // 2) 기타 6현 모드 (자동/수동)
    let targetString = null;
    if (!autoString) {
      if (this.activeStringNum !== lockedStringNumber) {
        this.activeStringNum = lockedStringNumber;
        this.clearPitchWindow();
      }
      targetString = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
    } else {
      const nearest = findNearestGuitarString(raw.frequency);
      if (this.activeStringNum === null) {
        this.activeStringNum = nearest.number;
        this.pendingStringNum = null;
        this.pendingStringCount = 0;
      } else if (nearest.number !== this.activeStringNum) {
        // 울림 도중 일시 간섭(1~2프레임)만 거르고, 3프레임 연속 일치 시 즉시 새 줄 전환 (Worklet 10.6ms 기준 ~32ms)
        if (this.pendingStringNum === nearest.number) {
          this.pendingStringCount++;
        } else {
          this.pendingStringNum = nearest.number;
          this.pendingStringCount = 1;
        }
        if (this.pendingStringCount >= 3) {
          this.activeStringNum = nearest.number;
          this.pendingStringNum = null;
          this.pendingStringCount = 0;
          this.centsFilter.reset();
          this.isInTuneState = false;
        }
      } else {
        this.pendingStringNum = null;
        this.pendingStringCount = 0;
      }
      targetString = GUITAR_STRINGS.find((s) => s.number === this.activeStringNum) || nearest;
    }

    const rawCents = centsBetween(raw.frequency, targetString.freq);

    // 1프레임 피크 어택 스파이크 검증기
    let inputCents = rawCents;
    if (!isFreshPluck && this.lastSmoothedCents !== null && Math.abs(rawCents - this.lastSmoothedCents) > 28) {
      if (this.pendingJumpCents !== null && Math.abs(rawCents - this.pendingJumpCents) < 20) {
        this.centsFilter.reset();
        this.recentCents = [];
        this.pendingJumpCents = null;
        inputCents = rawCents;
      } else {
        this.pendingJumpCents = rawCents;
        inputCents = this.lastSmoothedCents;
      }
    } else {
      this.pendingJumpCents = null;
    }

    // 3점 중앙값(10.6ms 기준 단 10ms)으로 실물 마이크 단발 지터를 걸러 One-Euro 속도 오인 차단
    this.recentCents.push(inputCents);
    if (this.recentCents.length > 3) this.recentCents.shift();
    let medianCents = inputCents;
    if (this.recentCents.length === 3) {
      const a = this.recentCents[0];
      const b = this.recentCents[1];
      const c = this.recentCents[2];
      // 단방향 페그 회전(a<b<c 또는 a>b>c)이면 지연 없이 최신값 c 직통, 진동일 때만 중앙값 적용
      if ((a < b && b < c) || (a > b && b > c)) {
        medianCents = c;
      } else {
        medianCents = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
      }
    }

    const smoothedCents = this.centsFilter.filter(medianCents, now);
    this.lastSmoothedCents = smoothedCents;

    return this.buildOutput({
      mode,
      targetFreq: targetString.freq,
      smoothedCents,
      confidence: raw.confidence,
      rms: raw.rms,
      chromatic: null,
      stringInfo: targetString,
      inTuneEnter,
      inTuneExit,
    });
  }

  buildOutput({ mode, targetFreq, smoothedCents, confidence, rms, chromatic, stringInfo, inTuneEnter, inTuneExit }) {
    const absC = Math.abs(smoothedCents);
    if (this.isInTuneState) {
      if (absC > inTuneExit) this.isInTuneState = false;
    } else if (absC <= inTuneEnter) {
      this.isInTuneState = true;
    }

    const inTune = this.isInTuneState;
    const direction = inTune ? 'ok' : smoothedCents < 0 ? 'up' : 'down';
    const rounded = Math.round(smoothedCents);
    const displayValue = Object.is(rounded, -0) ? 0 : rounded;
    const smoothedFreq = targetFreq * Math.pow(2, smoothedCents / 1200);

    return {
      detected: true,
      mode,
      frequency: smoothedFreq,
      confidence,
      rms,
      cents: smoothedCents,
      rawSmoothedCents: smoothedCents,
      displayValue,
      inTune,
      direction,
      coachingText: getCoachingText(direction, smoothedCents),
      stringInfo,
      chromatic: chromatic
        ? { ...chromatic, cents: smoothedCents }
        : null,
    };
  }
}
