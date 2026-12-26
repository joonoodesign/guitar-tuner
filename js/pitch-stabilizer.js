/**
 * 기타 튜너 실시간 페그 추적 + 제자리 잔떨림 억제 + 배음 옥타브 점프 차단 엔진 (v4)
 * - 자석 강제 스냅(Deadzone 고정) 완전 제거: 페그 회전 시 -5c -> -3c -> -1c -> 0c -> +2c 1:1 실시간 이동
 * - 1-Euro 방향성 속도 필터: 제자리 앞뒤 잔떨림(추세≈0)은 차분히 흡수, 한 방향 페그 회전은 지연 없이 즉시 추적
 * - 배음 폴드백(÷2, ÷3, ÷4): 감쇠 후반부 2·3배음 우세 구간에서도 고음으로 튀지 않고 기본음 유지
 * - 정음 판정: ±2.5c 진입 / ±3.6c 즉시 해제로 OK에 억지로 붙어있지 않음
 */

import { GUITAR_STRINGS, NOTE_NAMES_SHARP, A4_FREQ, centsBetween, findNearestGuitarString } from './pitch-detector.js';

export const ENTER_IN_TUNE_CENTS = 1.8;
export const EXIT_IN_TUNE_CENTS = 2.8;

export class PitchStabilizer {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeStringNumber = 6;
    this.activeMidi = -1;
    this.recentFreqs = [];
    this.trendHistory = [];
    this.altFreqBuffer = [];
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
    this.trendHistory = [];
    this.altFreqBuffer = [];
    this.smoothedFreq = 0;
    this.prevRms = 0;
    this.inTuneState = false;
  }

  /**
   * 울림 감쇠 중 기본파가 소멸하고 2·3·4배음만 남은 경우 기본파로 환산
   */
  foldHarmonic(freq, refFreq, toleranceCents = 130) {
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

    const silenceReset = this.lastValidTime > 0 && now - this.lastValidTime > 600;
    if (silenceReset) {
      this.clearPitchWindow();
    }

    // 대기 상태에서 새로 소리가 시작될 때는 최소 음량(0.0030) & 명확도(0.78)를 요구해 말소리 잔향/숨소리 차단
    // 일단 줄이 울리기 시작하면(smoothedFreq > 0) 소리가 0.0018까지 작아져도 끝까지 추적 유지!
    if (this.smoothedFreq === 0 && mode !== 'electric') {
      if (rawReading.rms < 0.0030 || rawReading.confidence < 0.78) {
        return { detected: false, rms: rawReading.rms };
      }
    }

    const isFreshPluck =
      silenceReset ||
      this.smoothedFreq === 0 ||
      (this.prevRms > 0.002 && rawReading.rms > this.prevRms * 1.75);

    this.prevRms = rawReading.rms;
    this.lastValidTime = now;

    // 1) 배음 폴드백: 수동 잠금 모드이거나, 자동 모드에서 감쇠 후반부(RMS가 줄어드는 중)에
    // 정확히 현재 추적 주파수의 2배(±45c 이내)로 튄 경우에만 기본파로 복원! (진짜 고음줄 타현을 절반으로 잘못 나누는 현상 차단)
    let effectiveFreq = rawReading.frequency;
    if (!autoString && mode !== 'chromatic') {
      const lockedObj = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
      const refF = this.smoothedFreq > 0 ? this.smoothedFreq : lockedObj.freq;
      effectiveFreq = this.foldHarmonic(effectiveFreq, refF, 220).freq;
    } else if (!isFreshPluck && this.smoothedFreq > 0) {
      const foldedRes = this.foldHarmonic(effectiveFreq, this.smoothedFreq, 50);
      if (foldedRes.folded) {
        effectiveFreq = foldedRes.freq;
        this.altFreqBuffer = [];
      } else if (Math.abs(centsBetween(effectiveFreq, this.smoothedFreq)) > 150) {
        // 이전 줄이 울리는 도중 다른 줄을 새로 튕긴 경우: 3프레임 연속 일관된 주파수면 즉시 새 줄로 전환
        if (
          rawReading.confidence >= 0.78 &&
          (this.altFreqBuffer.length === 0 ||
            Math.abs(centsBetween(effectiveFreq, this.altFreqBuffer[this.altFreqBuffer.length - 1])) <= 35)
        ) {
          this.altFreqBuffer.push(effectiveFreq);
          if (this.altFreqBuffer.length >= 3) {
            this.recentFreqs = [...this.altFreqBuffer];
            this.trendHistory = [...this.altFreqBuffer];
            this.altFreqBuffer = [];
            this.smoothedFreq = 0;
            this.inTuneState = false;
          } else {
            const curObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || GUITAR_STRINGS[0];
            return { detected: false, rms: rawReading.rms, warmingUpNewString: true, stringInfo: curObj };
          }
        } else {
          this.altFreqBuffer = rawReading.confidence >= 0.78 ? [effectiveFreq] : [];
          const curObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || GUITAR_STRINGS[0];
          return { detected: false, rms: rawReading.rms, rejectedOutlier: true, stringInfo: curObj };
        }
      } else {
        this.altFreqBuffer = [];
      }
    }

    // 2) 3프레임 일관성 & 중앙값(3-Tap Median) 필터:
    // 사람 말소리처럼 프레임마다 음정이 급변(>40c)하는 소리는 대기 중에 걸러내고, 현 진동만 통과!
    if (
      this.smoothedFreq === 0 &&
      this.recentFreqs.length > 0 &&
      Math.abs(centsBetween(effectiveFreq, this.recentFreqs[this.recentFreqs.length - 1])) > 45
    ) {
      this.recentFreqs = [effectiveFreq];
      return { detected: false, rms: rawReading.rms, unstableOnset: true };
    }

    this.recentFreqs.push(effectiveFreq);
    if (this.recentFreqs.length > 3) {
      this.recentFreqs.shift();
    }
    // 첫 타현 직후 2프레임(70ms) 어택 노이즈/말소리 자음 구간을 검증 후 3번째 프레임(105ms)부터 깔끔하게 표시
    if (this.recentFreqs.length < 3) {
      return { detected: false, rms: rawReading.rms, warmingUp: true };
    }

    const sorted = [...this.recentFreqs].sort((a, b) => a - b);
    const medianFreq = sorted[1];

    // 3) 1-Euro 방향성 속도 감지 스무딩:
    // 최근 4프레임의 순이동량(방향성 추세) vs 총진동량(앞뒤 흔들림) 비율로 '페그 회전'과 '제자리 떨림'을 구분!
    this.trendHistory.push(medianFreq);
    if (this.trendHistory.length > 4) {
      this.trendHistory.shift();
    }

    if (this.smoothedFreq === 0) {
      this.smoothedFreq = medianFreq;
    } else {
      const diffCents = centsBetween(medianFreq, this.smoothedFreq);
      const absDiff = Math.abs(diffCents);

      if (absDiff > 150) {
        // 다른 줄 전환 시 중앙을 가로지르지 않고 즉시 스냅
        this.smoothedFreq = medianFreq;
        this.inTuneState = false;
      } else {
        let netTrendCents = absDiff;
        if (this.trendHistory.length >= 2) {
          netTrendCents = Math.abs(
            centsBetween(this.trendHistory[this.trendHistory.length - 1], this.trendHistory[0])
          );
        }
        // 한 방향으로 2.2센트 이상 꾸준히 움직이면(페그 조절 중!) alpha를 0.45~0.68로 높여 실시간 1:1 추적
        // 제자리에서 앞뒤로만 흔들리면(netTrend < 1.8c) alpha=0.14로 잔떨림 억제
        let alpha;
        if (netTrendCents > 3.5 || absDiff > 10) {
          alpha = 0.74; // 한 방향 페그 회전 시 지연 0.05초 미만으로 손끝 1:1 즉각 추적
        } else if (netTrendCents > 1.8 || absDiff > 3.5) {
          alpha = 0.48;
        } else {
          alpha = 0.14; // 제자리 잔떨림 구간만 부드럽게 흡수
        }
        this.smoothedFreq = this.smoothedFreq * Math.pow(2, (diffCents * alpha) / 1200);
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
        if ((this.recentFreqs.length <= 3 && isFreshPluck) || distNew + 40 < distCur) {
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
      cents: smoothedCents, // ★ 자석 왜곡 없이 실제 연속 센트 그대로 전달하여 1:1 실시간 바늘 이동!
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
    if (this.activeMidi === -1 || Math.abs(midiFloat - this.activeMidi) > 0.6) {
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

  computeFinalUIState(smoothedCents, now) {
    const absCents = Math.abs(smoothedCents);
    if (!this.inTuneState && absCents <= ENTER_IN_TUNE_CENTS) {
      this.inTuneState = true;
    } else if (this.inTuneState && absCents > EXIT_IN_TUNE_CENTS) {
      this.inTuneState = false;
    }

    // 1센트 단위 정밀 표시 (-50 ~ +50, ±50 이상은 클램프 없이 표시) + 90ms 빠른 갱신
    const candidateVal = Math.round(smoothedCents);
    if (this.heldDisplayFreq === 0 || now - this.lastDisplayUpdateTime >= 90) {
      this.heldDisplayValue = candidateVal;
      this.heldDisplayFreq = this.smoothedFreq;
      this.lastDisplayUpdateTime = now;
    }

    const direction = this.inTuneState ? 'ok' : smoothedCents < 0 ? 'up' : 'down';
    const strong = absCents > 25;
    const coachingText =
      direction === 'ok'
        ? '정확합니다!'
        : direction === 'up'
          ? strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)'
          : strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';

    return {
      inTune: this.inTuneState,
      displayValue: this.heldDisplayValue,
      displayFreq: this.heldDisplayFreq,
      direction,
      coachingText,
    };
  }
}
