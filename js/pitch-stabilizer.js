/**
 * 심플하고 정직한 바늘 안정화 모듈 (v6 — 과잉 5겹 보정 완전 제거)
 * - 3점 중앙값(1프레임 스파이크 제거) + 단일 로그 주파수 지수평활(EMA)만 사용
 * - 자석 스냅·표시 홀드·온셋 차단 없이 페그를 돌리는 그대로 -3 -> -2 -> -1 -> 0 -> +1 실시간 반영
 */

import {
  GUITAR_STRINGS,
  NOTE_NAMES_SHARP,
  A4_FREQ,
  centsBetween,
  findNearestGuitarString,
  getCoachingText,
} from './pitch-detector.js?v=20261226_7';

export const ENTER_IN_TUNE_CENTS = 3.5;
export const EXIT_IN_TUNE_CENTS = 5.0;

export class PitchStabilizer {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeStringNumber = 6;
    this.activeMidi = -1;
    this.recentFreqs = [];
    this.smoothedFreq = 0;
    this.prevRms = 0;
    this.pendingSwitchFreqs = [];
    this.inTuneState = false;
    this.lastValidTime = 0;
  }

  setManualString(stringNumber) {
    if (this.activeStringNumber !== stringNumber) {
      this.activeStringNumber = stringNumber;
      this.clearPitchWindow();
    }
  }

  clearPitchWindow() {
    this.recentFreqs = [];
    this.smoothedFreq = 0;
    this.prevRms = 0;
    this.pendingSwitchFreqs = [];
    this.inTuneState = false;
  }

  process(rawReading, now = performance.now(), config = {}) {
    const { mode = 'acoustic', autoString = true, lockedStringNumber = 6 } = config;

    if (!rawReading || !rawReading.detected) {
      if (this.lastValidTime > 0 && now - this.lastValidTime > 420) {
        this.clearPitchWindow();
      }
      this.prevRms = rawReading ? rawReading.rms : 0;
      return { detected: false, rms: this.prevRms };
    }

    const silenceReset = this.lastValidTime > 0 && now - this.lastValidTime > 450;
    if (silenceReset) {
      this.clearPitchWindow();
    }

    const isFreshPluck =
      silenceReset ||
      this.smoothedFreq === 0 ||
      (this.prevRms > 0.0015 && rawReading.rms > this.prevRms * 1.65);

    this.prevRms = rawReading.rms;
    this.lastValidTime = now;

    let freq = rawReading.frequency;

    // 이미 울리고 있는 같은 줄의 감쇠 후반부에 2배음(옥타브 위)이나 1/2 서브옥타브가 튄 경우 현재 추적 현 기준으로 연속 유지
    if (!isFreshPluck && this.smoothedFreq > 0) {
      if (Math.abs(centsBetween(freq * 0.5, this.smoothedFreq)) <= 45) {
        freq = freq * 0.5;
      } else if (this.smoothedFreq > 220 && Math.abs(centsBetween(freq * 2.0, this.smoothedFreq)) <= 45) {
        freq = freq * 2.0;
      }
    }

    // 다른 줄 전환 vs 페그 조작 중 1~2프레임 잡음 튀는 현상 분리
    if (this.smoothedFreq > 0 && Math.abs(centsBetween(freq, this.smoothedFreq)) > 140) {
      const prevCand = this.pendingSwitchFreqs[this.pendingSwitchFreqs.length - 1];
      if (!prevCand || Math.abs(centsBetween(freq, prevCand)) <= 45) {
        this.pendingSwitchFreqs.push(freq);
      } else {
        this.pendingSwitchFreqs = [freq];
      }
      // 새로 강하게 튕긴 줄은 2프레임(70ms), 울림 중 전환은 3프레임(105ms) 일관성 확인 후 전환하여 페그 마찰음 튐 완전 차단
      const needed = isFreshPluck ? 2 : 3;
      if (this.pendingSwitchFreqs.length < needed) {
        return this.buildCurrentOutput(rawReading, mode, autoString, lockedStringNumber);
      }
      const switchedFreq = this.pendingSwitchFreqs[this.pendingSwitchFreqs.length - 1];
      this.recentFreqs = [...this.pendingSwitchFreqs];
      this.smoothedFreq = switchedFreq;
      this.pendingSwitchFreqs = [];
      this.inTuneState = false;
    } else {
      this.pendingSwitchFreqs = [];
      this.recentFreqs.push(freq);
      if (this.recentFreqs.length > 3) {
        this.recentFreqs.shift();
      }

      let targetFreq = freq;
      let isMonotonicTurn = false;
      if (this.recentFreqs.length === 3) {
        const [f0, f1, f2] = this.recentFreqs;
        if ((f0 < f1 && f1 < f2) || (f0 > f1 && f1 > f2)) {
          // 한 방향으로 페그를 감거나 푸는 중일 때는 중앙값 지연을 없애 손끝을 즉시 따라감
          isMonotonicTurn = true;
          targetFreq = 0.35 * f1 + 0.65 * f2;
        } else {
          const sorted = [f0, f1, f2].sort((a, b) => a - b);
          targetFreq = sorted[1];
        }
      } else if (this.recentFreqs.length === 2) {
        const d = Math.abs(centsBetween(this.recentFreqs[1], this.recentFreqs[0]));
        targetFreq = d > 20
          ? Math.min(this.recentFreqs[0], this.recentFreqs[1])
          : 0.5 * (this.recentFreqs[0] + this.recentFreqs[1]);
      }

      if (this.smoothedFreq === 0) {
        this.smoothedFreq = targetFreq;
      } else {
        const diffCents = centsBetween(targetFreq, this.smoothedFreq);
        const alpha = isMonotonicTurn
          ? 0.72
          : Math.min(0.68, 0.24 + Math.abs(diffCents) * 0.042);
        this.smoothedFreq = this.smoothedFreq * Math.pow(2, (diffCents * alpha) / 1200);
      }
    }

    return this.buildCurrentOutput(rawReading, mode, autoString, lockedStringNumber);
  }

  buildCurrentOutput(rawReading, mode, autoString, lockedStringNumber) {
    if (mode === 'chromatic') {
      const midiFloat = 69 + 12 * Math.log2(this.smoothedFreq / A4_FREQ);
      const nearestMidi = Math.round(midiFloat);
      if (this.activeMidi === -1 || Math.abs(midiFloat - this.activeMidi) > 0.58) {
        this.activeMidi = nearestMidi;
        this.inTuneState = false;
      }
      const targetFreq = A4_FREQ * Math.pow(2, (this.activeMidi - 69) / 12);
      const noteIndex = ((this.activeMidi % 12) + 12) % 12;
      const octave = Math.floor(this.activeMidi / 12) - 1;
      const smoothedCents = centsBetween(this.smoothedFreq, targetFreq);
      const ui = this.computeUI(smoothedCents);

      return {
        ...rawReading,
        detected: true,
        frequency: this.smoothedFreq,
        cents: smoothedCents,
        rawSmoothedCents: smoothedCents,
        displayValue: ui.displayValue,
        inTune: ui.inTune,
        direction: ui.direction,
        coachingText: ui.coachingText,
        chromatic: {
          noteName: NOTE_NAMES_SHARP[noteIndex],
          noteIndex,
          octave,
          midi: this.activeMidi,
          targetFreq,
          cents: smoothedCents,
        },
      };
    }

    let targetStringObj;
    if (!autoString) {
      this.activeStringNumber = lockedStringNumber;
      targetStringObj = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
    } else {
      const nearest = findNearestGuitarString(this.smoothedFreq);
      if (nearest.number !== this.activeStringNumber) {
        const curStr = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || nearest;
        const distCur = Math.abs(centsBetween(this.smoothedFreq, curStr.freq));
        const distNew = Math.abs(centsBetween(this.smoothedFreq, nearest.freq));
        if (distNew + 35 < distCur) {
          this.activeStringNumber = nearest.number;
          this.inTuneState = false;
        }
      }
      targetStringObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || nearest;
    }

    const smoothedCents = centsBetween(this.smoothedFreq, targetStringObj.freq);
    const ui = this.computeUI(smoothedCents);

    return {
      ...rawReading,
      detected: true,
      stringInfo: targetStringObj,
      frequency: this.smoothedFreq,
      cents: smoothedCents,
      rawSmoothedCents: smoothedCents,
      displayValue: ui.displayValue,
      inTune: ui.inTune,
      direction: ui.direction,
      coachingText: ui.coachingText,
    };
  }

  computeUI(smoothedCents) {
    const absCents = Math.abs(smoothedCents);
    if (!this.inTuneState && absCents <= ENTER_IN_TUNE_CENTS) {
      this.inTuneState = true;
    } else if (this.inTuneState && absCents > EXIT_IN_TUNE_CENTS) {
      this.inTuneState = false;
    }

    const rounded = Math.round(smoothedCents);
    const displayValue = Object.is(rounded, -0) ? 0 : rounded;
    const direction = this.inTuneState ? 'ok' : smoothedCents < 0 ? 'up' : 'down';

    return {
      inTune: this.inTuneState,
      displayValue,
      direction,
      coachingText: getCoachingText(direction, smoothedCents),
    };
  }
}
