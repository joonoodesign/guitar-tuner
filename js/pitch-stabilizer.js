/**
 * 기타 튜너 주파수 기반 5단계 떨림 방지 + 배음 옥타브 점프 원천 차단 엔진
 * - 줄 선택과 무관한 물리 주파수(Hz) 단위로 먼저 배음 폴드백 & 5프레임 중앙값 추출
 * - 새 줄 전환(>150c 이동) 시 OK 중앙선을 가로질러 쓸고 지나가지 않도록 즉시 스냅
 * - 동일 줄 미세 튜닝 중에는 유압식 EMA 감쇠 + 정음 히스테리시스(±4.5c 진입 / ±7.2c 유지)
 */

import { GUITAR_STRINGS, NOTE_NAMES_SHARP, A4_FREQ, centsBetween, findNearestGuitarString } from './pitch-detector.js';

export const ENTER_IN_TUNE_CENTS = 4.5;
export const EXIT_IN_TUNE_CENTS = 7.2;
const DEADZONE_CENTS = 3.6;

export class PitchStabilizer {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeStringNumber = 6;
    this.candidateStringNumber = -1;
    this.candidateCount = 0;

    this.activeMidi = -1;
    this.recentFreqs = [];
    this.smoothedFreq = 0;
    this.prevRms = 0;
    this.inTuneState = false;
    this.lastValidTime = 0;

    this.heldDisplayValue = 0;
    this.heldDisplayFreq = 0;
    this.lastDisplayUpdateTime = 0;
  }

  setManualString(stringNumber) {
    if (this.activeStringNumber !== stringNumber) {
      this.activeStringNumber = stringNumber;
      this.clearPitchWindow();
    }
  }

  clearPitchWindow() {
    this.recentFreqs = [];
    this.altFreqBuffer = [];
    this.smoothedFreq = 0;
    this.prevRms = 0;
    this.inTuneState = false;
    this.candidateCount = 0;
  }

  /**
   * 울림 감쇠 중 기본파가 소멸하고 2·3·4배음(2*f0, 3*f0, 4*f0)만 남은 경우 기본파로 환산
   */
  foldHarmonic(freq, refFreq, toleranceCents = 125) {
    if (refFreq <= 0) return { freq, folded: false };
    const ratio = freq / refFreq;
    for (const h of [2, 3, 4]) {
      if (ratio > h * 0.88 && ratio < h * 1.13) {
        const candidate = freq / h;
        if (Math.abs(centsBetween(candidate, refFreq)) <= toleranceCents) {
          return { freq: candidate, folded: true };
        }
      }
    }
    return { freq, folded: false };
  }

  process(rawReading, now = performance.now(), config = {}) {
    const { mode = 'acoustic', autoString = true, lockedStringNumber = 6 } = config;

    if (!rawReading || !rawReading.detected) {
      if (this.lastValidTime > 0 && now - this.lastValidTime > 550) {
        this.clearPitchWindow();
      }
      this.prevRms = rawReading ? rawReading.rms : 0;
      return { detected: false, rms: this.prevRms };
    }

    const silenceReset = this.lastValidTime > 0 && now - this.lastValidTime > 550;
    if (silenceReset) {
      this.clearPitchWindow();
    }

    const isFreshPluck =
      silenceReset ||
      this.smoothedFreq === 0 ||
      (this.prevRms > 0.002 && rawReading.rms > this.prevRms * 1.75);

    this.prevRms = rawReading.rms;
    this.lastValidTime = now;

    // 1) 배음 폴드백: 수동 모드거나 울림 감쇠 도중(새 타현 아님) 2·3·4배음이 들어오면 기본파로 즉시 환산
    let effectiveFreq = rawReading.frequency;
    if (!autoString && mode !== 'chromatic') {
      const lockedObj = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
      const refF = this.smoothedFreq > 0 ? this.smoothedFreq : lockedObj.freq;
      effectiveFreq = this.foldHarmonic(effectiveFreq, refF, 240).freq;
    } else if (!isFreshPluck && this.smoothedFreq > 0) {
      const foldedRes = this.foldHarmonic(effectiveFreq, this.smoothedFreq, 125);
      if (foldedRes.folded) {
        effectiveFreq = foldedRes.freq;
      } else if (Math.abs(centsBetween(effectiveFreq, this.smoothedFreq)) > 150) {
        // 이전 줄 잔향이 남은 채 사용자가 곧바로 다른 줄을 새로 튕긴 경우:
        // 4프레임(약 0.14초) 연속으로 일관된 새 주파수(±35c 이내)가 들어오면 새 줄 타현으로 즉시 전환!
        if (
          rawReading.confidence >= 0.84 &&
          (this.altFreqBuffer.length === 0 ||
            Math.abs(centsBetween(effectiveFreq, this.altFreqBuffer[this.altFreqBuffer.length - 1])) <= 35)
        ) {
          this.altFreqBuffer.push(effectiveFreq);
          if (this.altFreqBuffer.length >= 4) {
            this.recentFreqs = [...this.altFreqBuffer];
            this.altFreqBuffer = [];
            this.smoothedFreq = 0; // 아래 단계에서 새 줄 주파수로 즉시 스냅
            this.inTuneState = false;
          } else {
            const curObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || GUITAR_STRINGS[0];
            return { detected: false, rms: rawReading.rms, warmingUpNewString: true, stringInfo: curObj };
          }
        } else {
          this.altFreqBuffer = rawReading.confidence >= 0.84 ? [effectiveFreq] : [];
          const curObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || GUITAR_STRINGS[0];
          return { detected: false, rms: rawReading.rms, rejectedOutlier: true, stringInfo: curObj };
        }
      } else {
        this.altFreqBuffer = [];
      }
    }

    // 2) 물리 주파수(Hz) 5프레임 중앙값(Median) 필터 (첫 3프레임 워밍업으로 피크 타격 노이즈 제거)
    this.recentFreqs.push(effectiveFreq);
    if (this.recentFreqs.length > 5) {
      this.recentFreqs.shift();
    }
    if (this.recentFreqs.length < 3) {
      return { detected: false, rms: rawReading.rms, warmingUp: true };
    }

    const sorted = [...this.recentFreqs].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const medianFreq = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;

    // 3) 로그 주파수(센트) 공간 유압 스무딩 (다른 줄로 새로 옮길 때는 중앙을 가로지르지 않고 즉시 스냅!)
    if (this.smoothedFreq === 0) {
      this.smoothedFreq = medianFreq;
    } else {
      const moveCents = centsBetween(medianFreq, this.smoothedFreq);
      const absMove = Math.abs(moveCents);
      if (absMove > 150) {
        // 다른 줄을 새로 튕긴 경우: OK를 가로질러 날아가지 않도록 새 주파수로 즉시 점프
        this.smoothedFreq = medianFreq;
        this.inTuneState = false;
      } else {
        const alpha = absMove > 22 ? 0.34 : absMove > 10 ? 0.16 : 0.085;
        this.smoothedFreq = this.smoothedFreq * Math.pow(2, (moveCents * alpha) / 1200);
      }
    }

    if (mode === 'chromatic') {
      return this.buildChromaticOutput(rawReading, now);
    }

    // 4) 타겟 기타 줄 매칭
    let targetStringObj;
    if (!autoString) {
      this.activeStringNumber = lockedStringNumber;
      targetStringObj = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
    } else {
      const nearest = findNearestGuitarString(this.smoothedFreq);
      if (isFreshPluck || nearest.number !== this.activeStringNumber) {
        const curStr = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || nearest;
        const distCur = Math.abs(centsBetween(this.smoothedFreq, curStr.freq));
        const distNew = Math.abs(centsBetween(this.smoothedFreq, nearest.freq));
        if ((this.recentFreqs.length <= 4 && isFreshPluck) || distNew + 45 < distCur) {
          this.activeStringNumber = nearest.number;
          this.inTuneState = false;
        }
      }
      targetStringObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || nearest;
    }

    const smoothedCents = centsBetween(this.smoothedFreq, targetStringObj.freq);
    const ui = this.computeFinalUIState(smoothedCents, now);

    return {
      ...rawReading,
      stringInfo: targetStringObj,
      frequency: ui.displayFreq,
      cents: ui.visualCents,
      rawSmoothedCents: smoothedCents,
      displayValue: ui.displayValue,
      inTune: ui.inTune,
      direction: ui.direction,
      coachingText: ui.coachingText,
    };
  }

  buildChromaticOutput(rawReading, now) {
    const midiFloat = 69 + 12 * Math.log2(this.smoothedFreq / A4_FREQ);
    const nearestMidi = Math.round(midiFloat);
    if (this.activeMidi === -1 || Math.abs(midiFloat - this.activeMidi) > 0.62) {
      this.activeMidi = nearestMidi;
      this.inTuneState = false;
    }
    const targetFreq = A4_FREQ * Math.pow(2, (this.activeMidi - 69) / 12);
    const noteIndex = ((this.activeMidi % 12) + 12) % 12;
    const octave = Math.floor(this.activeMidi / 12) - 1;
    const smoothedCents = centsBetween(this.smoothedFreq, targetFreq);
    const ui = this.computeFinalUIState(smoothedCents, now);

    return {
      ...rawReading,
      frequency: ui.displayFreq,
      cents: ui.visualCents,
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

  computeFinalUIState(smoothedCents, now) {
    const absCents = Math.abs(smoothedCents);
    if (!this.inTuneState && absCents <= ENTER_IN_TUNE_CENTS) {
      this.inTuneState = true;
    } else if (this.inTuneState && absCents > EXIT_IN_TUNE_CENTS) {
      this.inTuneState = false;
    }

    let visualCents = smoothedCents;
    if (this.inTuneState) {
      visualCents = smoothedCents * 0.12;
    } else if (absCents <= DEADZONE_CENTS) {
      visualCents = smoothedCents * 0.25;
    } else {
      const sign = smoothedCents < 0 ? -1 : 1;
      visualCents = sign * (DEADZONE_CENTS * 0.25 + (absCents - DEADZONE_CENTS) * 0.94);
    }

    const candidateVal = Math.round(smoothedCents / 2);
    if (this.heldDisplayFreq === 0 || now - this.lastDisplayUpdateTime >= 180) {
      if (this.heldDisplayFreq === 0 || Math.abs(smoothedCents / 2 - this.heldDisplayValue) >= 0.75) {
        this.heldDisplayValue = candidateVal;
      }
      this.heldDisplayFreq = this.smoothedFreq;
      this.lastDisplayUpdateTime = now;
    }

    const direction = this.inTuneState ? 'ok' : smoothedCents < 0 ? 'up' : 'down';
    const strong = absCents > 36;
    const coachingText =
      direction === 'ok'
        ? '정확합니다!'
        : direction === 'up'
          ? strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)'
          : strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';

    return {
      visualCents,
      inTune: this.inTuneState,
      displayValue: this.inTuneState ? 0 : (this.heldDisplayValue === 0 ? (smoothedCents < 0 ? -1 : 1) : this.heldDisplayValue),
      displayFreq: this.heldDisplayFreq,
      direction,
      coachingText,
    };
  }
}
