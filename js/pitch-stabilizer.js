/**
 * 기타 튜너 5단계 떨림 방지 안정화 엔진 (GuitarTuna급 유압 댐핑)
 * 1) 자동 줄 전환 4프레임 연속 디바운스 (배음으로 인한 줄 번호 순간 튐 차단)
 * 2) 5프레임 중앙값(Median) 필터 (피크 어택 노이즈·1~2프레임 이상치 완전 제거)
 * 3) 속도 적응형 유압 EMA 필터 (페그 크게 돌릴 땐 즉시 추적, 미세 조정 시 묵직한 감쇠)
 * 4) 정음 히스테리시스(진입 ±4.5c / 유지 ±7.2c) & 중앙 자석 스냅(Magnetic Deadzone)
 * 5) 숫자·주파수 표시 180ms 스로틀링 & 경계 깜빡임 방지(Deadband)
 */

import { GUITAR_STRINGS, centsBetween } from './pitch-detector.js';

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
    this.candidateMidi = -1;
    this.candidateMidiCount = 0;

    this.recentCents = [];
    this.smoothedCents = null;
    this.smoothedFreq = 0;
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
    this.recentCents = [];
    this.smoothedCents = null;
    this.inTuneState = false;
  }

  process(rawReading, now = performance.now(), config = {}) {
    const { mode = 'acoustic', autoString = true, lockedStringNumber = 6 } = config;

    if (!rawReading || !rawReading.detected) {
      // 480ms 이상 무음 지속 시 다음 줄 튕김을 위해 필터 창 초기화
      if (this.lastValidTime > 0 && now - this.lastValidTime > 480) {
        this.clearPitchWindow();
      }
      return { detected: false, rms: rawReading ? rawReading.rms : 0 };
    }

    // 무음 이후 새로 줄을 튕긴 경우 이전 잔상 없이 즉시 새 음에서 출발
    if (this.lastValidTime > 0 && now - this.lastValidTime > 480) {
      this.clearPitchWindow();
    }
    this.lastValidTime = now;

    if (mode === 'chromatic') {
      return this.processChromatic(rawReading, now);
    }

    // 1) 자동/수동 타겟 줄 결정 (자동 모드 4프레임 연속 확인 디바운스)
    let targetStringObj;
    if (!autoString) {
      if (this.activeStringNumber !== lockedStringNumber) {
        this.activeStringNumber = lockedStringNumber;
        this.clearPitchWindow();
      }
      targetStringObj = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
    } else {
      const detectedNum = rawReading.stringInfo.number;
      if (this.smoothedCents === null && this.recentCents.length === 0) {
        // 첫 타현 시에는 신뢰도가 충분하면 빠르게 줄 선택
        if (rawReading.confidence >= 0.84) {
          this.activeStringNumber = detectedNum;
          this.candidateStringNumber = detectedNum;
          this.candidateCount = 0;
        }
      } else if (detectedNum !== this.activeStringNumber) {
        if (detectedNum === this.candidateStringNumber && rawReading.confidence >= 0.85) {
          this.candidateCount++;
          if (this.candidateCount >= 4) {
            this.activeStringNumber = detectedNum;
            this.candidateCount = 0;
            this.clearPitchWindow();
          }
        } else {
          this.candidateStringNumber = detectedNum;
          this.candidateCount = 1;
        }
      } else {
        this.candidateCount = 0;
      }
      targetStringObj = GUITAR_STRINGS.find((s) => s.number === this.activeStringNumber) || GUITAR_STRINGS[0];
    }

    const rawCents = centsBetween(rawReading.frequency, targetStringObj.freq);
    const stabilized = this.stabilizeCentsAndFreq(rawCents, rawReading.frequency, now);
    if (!stabilized) {
      return { detected: false, rms: rawReading.rms, warmingUp: true, stringInfo: targetStringObj };
    }

    return {
      ...rawReading,
      stringInfo: targetStringObj,
      frequency: stabilized.displayFreq,
      cents: stabilized.visualCents,
      rawSmoothedCents: stabilized.smoothedCents,
      displayValue: stabilized.displayValue,
      inTune: stabilized.inTune,
      direction: stabilized.direction,
      coachingText: stabilized.coachingText,
    };
  }

  processChromatic(rawReading, now) {
    const chr = rawReading.chromatic;
    if (this.activeMidi === -1) {
      this.activeMidi = chr.midi;
    } else if (chr.midi !== this.activeMidi) {
      if (chr.midi === this.candidateMidi && rawReading.confidence >= 0.85) {
        this.candidateMidiCount++;
        if (this.candidateMidiCount >= 3) {
          this.activeMidi = chr.midi;
          this.candidateMidiCount = 0;
          this.clearPitchWindow();
        }
      } else {
        this.candidateMidi = chr.midi;
        this.candidateMidiCount = 1;
      }
    } else {
      this.candidateMidiCount = 0;
    }

    const targetFreq = 440 * Math.pow(2, (this.activeMidi - 69) / 12);
    const noteNames = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
    const noteIndex = ((this.activeMidi % 12) + 12) % 12;
    const octave = Math.floor(this.activeMidi / 12) - 1;
    const rawCents = centsBetween(rawReading.frequency, targetFreq);
    const stabilized = this.stabilizeCentsAndFreq(rawCents, rawReading.frequency, now);
    if (!stabilized) {
      return { detected: false, rms: rawReading.rms, warmingUp: true, stringInfo: targetStringObj };
    }

    return {
      ...rawReading,
      frequency: stabilized.displayFreq,
      cents: stabilized.visualCents,
      rawSmoothedCents: stabilized.smoothedCents,
      displayValue: stabilized.displayValue,
      inTune: stabilized.inTune,
      direction: stabilized.direction,
      coachingText: stabilized.coachingText,
      chromatic: {
        noteName: noteNames[noteIndex],
        noteIndex,
        octave,
        midi: this.activeMidi,
        targetFreq,
        cents: stabilized.smoothedCents,
      },
    };
  }

  stabilizeCentsAndFreq(rawCents, rawFreq, now) {
    // 2) 5프레임 진정 중앙값(True Median) 필터 + 첫 타현 3프레임(약 0.1초) 피크 어택 스파이크 무시
    this.recentCents.push(rawCents);
    if (this.recentCents.length > 5) {
      this.recentCents.shift();
    }

    if (this.recentCents.length < 3) {
      return null; // 피크가 줄을 때리는 첫 70ms 어택 노이즈 구간은 표시 보류
    }

    const sorted = [...this.recentCents].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const medianCents =
      sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;

    // 3) 속도 적응형 유압 EMA 필터
    if (this.smoothedCents === null) {
      this.smoothedCents = medianCents;
      this.smoothedFreq = rawFreq;
      this.heldDisplayValue = Math.round(medianCents / 2);
      this.heldDisplayFreq = rawFreq;
      this.lastDisplayUpdateTime = now;
    } else {
      const delta = Math.abs(medianCents - this.smoothedCents);
      // 크게 돌릴 때(>18c)는 빠르게 추적, 정음 근처(<=8c)에서는 강한 유압 감쇠 적용
      const alpha = delta > 22 ? 0.36 : delta > 10 ? 0.17 : 0.08;
      this.smoothedCents += (medianCents - this.smoothedCents) * alpha;
      this.smoothedFreq += (rawFreq - this.smoothedFreq) * alpha;
    }

    // 4) 슈미트 트리거 정음 히스테리시스 (진입 ±4.5c / 이탈 ±7.2c)
    const absCents = Math.abs(this.smoothedCents);
    if (!this.inTuneState && absCents <= ENTER_IN_TUNE_CENTS) {
      this.inTuneState = true;
    } else if (this.inTuneState && absCents > EXIT_IN_TUNE_CENTS) {
      this.inTuneState = false;
    }

    // 중앙 자석 스냅(Magnetic Deadzone): 정음 상태이거나 ±3.6c 안쪽이면 바늘을 중앙선에 차분히 흡착
    let visualCents = this.smoothedCents;
    if (this.inTuneState) {
      visualCents = this.smoothedCents * 0.12;
    } else if (absCents <= DEADZONE_CENTS) {
      visualCents = this.smoothedCents * 0.25;
    } else {
      const sign = this.smoothedCents < 0 ? -1 : 1;
      visualCents = sign * (DEADZONE_CENTS * 0.25 + (absCents - DEADZONE_CENTS) * 0.94);
    }

    // 5) 숫자 및 주파수 표시 180ms 스로틀링 + 경계 깜빡임 방지(Deadband)
    const candidateVal = Math.round(this.smoothedCents / 2);
    if (now - this.lastDisplayUpdateTime >= 180) {
      if (Math.abs(this.smoothedCents / 2 - this.heldDisplayValue) >= 0.75) {
        this.heldDisplayValue = candidateVal;
      }
      this.heldDisplayFreq = this.smoothedFreq;
      this.lastDisplayUpdateTime = now;
    }

    const direction = this.inTuneState ? 'ok' : this.smoothedCents < 0 ? 'up' : 'down';
    const strong = absCents > 36;
    const coachingText =
      direction === 'ok'
        ? '정확합니다!'
        : direction === 'up'
          ? strong ? '음조 올리기 (조임)' : '조금 올리기 (조임)'
          : strong ? '음조 낮추기 (풀림)' : '조금 낮추기 (풀림)';

    return {
      smoothedCents: this.smoothedCents,
      visualCents,
      inTune: this.inTuneState,
      displayValue: this.inTuneState ? 0 : (this.heldDisplayValue === 0 ? (this.smoothedCents < 0 ? -1 : 1) : this.heldDisplayValue),
      displayFreq: this.heldDisplayFreq,
      direction,
      coachingText,
    };
  }
}
