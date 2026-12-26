/**
 * 소음측정 품질가중(SNR·HNR) 절사평균 + 저속 페그 즉각 추종 + 3.2초 홀드 연속성 피치 안정화 모듈 (v12)
 * - 1) 대칭 시간 기반 260ms 슬라이딩 창 + 상·하위 22% 절사 품질가중 평균:
 *      3~6Hz 현 맥놀이('우웅우웅')와 단발 지터를 편향 0%로 상쇄하여 음의 평균값(meanCents) 고정
 * - 2) 저속 미세 페그 회전(3.2 ¢/s ~) 감도 대폭 향상:
 *      조심스럽게 천천히 줄감개를 돌릴 때도 지연 없이(~85ms) 실시간으로 0¢에 수렴하고 정지 시 무오버슈트 고정
 * - 3) 3.2초 홀드 연속성(Hold Continuity) 및 많이 풀린 줄(-235c ~ +180c) 줄 바뀜 보호:
 *      낮은 음 조절 중 잠시 소리가 끊겼다 다시 튕겨도 직전 줄과 낮은 음 맥락을 매끄럽게 이어받아 요요 점프 방지
 */

import {
  GUITAR_STRINGS,
  IN_TUNE_CENTS,
  NOTE_NAMES_SHARP,
  centsBetween,
  frequencyToChromatic,
  findNearestGuitarString,
  getCoachingText,
} from './pitch-detector.js?v=20261226_12';

const WINDOW_MS = 260;
const MEAN_TRACK_MS = 185;
const SHORT_PAUSE_MS = 380;
const HOLD_CONTINUITY_MS = 3200;
const MAX_HISTORY = 32;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export class PitchStabilizer {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeStringNum = null;
    this.activeChromaticMidi = null;
    this.heldStringNum = null;
    this.heldCents = null;
    this.lastValidTime = 0;
    this.isInTuneState = false;
    this.clearPitchWindow();
  }

  clearPitchWindow() {
    this.pendingStringNum = null;
    this.pendingStringCount = 0;
    this.pendingChromaticMidi = null;
    this.pendingChromaticCount = 0;
    this.isInTuneState = false;
    this.lastSmoothedCents = null;
    this.pendingJumpCents = null;
    this.history = [];
    this.meanTrack = [];
    this.attackGuardUntil = -1000;
    this.trendRatio = 0;
    this.isPegTurning = false;
  }

  setManualString(stringNumber) {
    this.activeStringNum = stringNumber;
    this.heldStringNum = stringNumber;
    this.heldCents = null;
    this.lastValidTime = 0;
    this.clearPitchWindow();
  }

  clearHoldState() {
    this.heldStringNum = null;
    this.heldCents = null;
    this.lastValidTime = 0;
    this.clearPitchWindow();
  }

  _computeFrameQuality(raw) {
    const conf = typeof raw.confidence === 'number' ? raw.confidence : 0.85;
    const clarityW = clamp((conf - 0.50) / 0.42, 0.16, 1.0);
    const snrW = typeof raw.snrDb === 'number'
      ? clamp((raw.snrDb - 2.5) / 14.0, 0.24, 1.0)
      : 1.0;
    const clipW = raw.isClipped ? 0.14 : 1.0;
    const atkW = raw.isAttack ? 0.08 : 1.0;
    const lockW = raw.phaseLocked ? 1.12 : 1.0;
    return clamp(clarityW * snrW * clipW * atkW * lockW, 0.05, 1.12);
  }

  _computeTrimmedStats(items) {
    const n = items.length;
    let sumAllW = 0;
    let sumAllWT = 0;
    let hasAttack = false;
    for (let i = 0; i < n; i++) {
      sumAllW += items[i].q;
      sumAllWT += items[i].t * items[i].q;
      if (items[i].atk) hasAttack = true;
    }
    const meanTime = sumAllW > 1e-9 ? sumAllWT / sumAllW : items[n - 1].t;

    if (n === 1) {
      return { meanCents: items[0].c, meanTime, hasAttack };
    }
    if (n === 2) {
      if (Math.abs(items[1].c - items[0].c) > 10.0) {
        const pick = items[0].q >= items[1].q * 0.85 ? items[0] : items[1];
        return { meanCents: pick.c, meanTime: pick.t, hasAttack };
      }
      return {
        meanCents: (items[0].c * items[0].q + items[1].c * items[1].q) / sumAllW,
        meanTime,
        hasAttack,
      };
    }

    const sorted = items.slice().sort((a, b) => a.c - b.c);
    const trim = n >= 5 ? Math.max(1, Math.floor(n * 0.22)) : 1;
    const lo = trim;
    const hi = Math.max(lo + 1, n - trim);

    let sumWC = 0;
    let sumW = 0;
    for (let i = lo; i < hi; i++) {
      const w = sorted[i].q;
      sumWC += sorted[i].c * w;
      sumW += w;
    }

    if (sumW <= 1e-9) {
      const mid = sorted[n >> 1];
      return { meanCents: mid.c, meanTime, hasAttack };
    }
    return {
      meanCents: sumWC / sumW,
      meanTime,
      hasAttack,
    };
  }

  _filterCents(rawCents, raw, now, isFreshPluck, resumeSeedCents = null) {
    let inputCents = rawCents;
    if (!isFreshPluck && this.lastSmoothedCents !== null && Math.abs(rawCents - this.lastSmoothedCents) > 28) {
      if (this.pendingJumpCents !== null && Math.abs(rawCents - this.pendingJumpCents) < 20) {
        this.history = [];
        this.meanTrack = [];
        this.lastSmoothedCents = null;
        this.pendingJumpCents = null;
        inputCents = rawCents;
      } else {
        this.pendingJumpCents = rawCents;
        inputCents = this.lastSmoothedCents;
      }
    } else {
      this.pendingJumpCents = null;
    }

    const isAtk = Boolean(raw.isAttack);
    if (isAtk) {
      this.attackGuardUntil = Math.max(this.attackGuardUntil, now + 360);
    }
    const q = this._computeFrameQuality(raw);
    this.history.push({ c: inputCents, q, t: now, atk: isAtk });
    while (this.history.length > 1 && (now - this.history[0].t > WINDOW_MS || this.history.length > MAX_HISTORY)) {
      this.history.shift();
    }

    const hLen = this.history.length;
    let recentMed = inputCents;
    if (hLen >= 3) {
      const a = this.history[hLen - 3].c;
      const b = this.history[hLen - 2].c;
      const c = this.history[hLen - 1].c;
      recentMed = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }

    const { meanCents, meanTime } = this._computeTrimmedStats(this.history);

    this.meanTrack.push({ mc: meanCents, mt: meanTime, now });
    while (this.meanTrack.length > 3 && (now - this.meanTrack[0].now > MEAN_TRACK_MS || this.meanTrack.length > MAX_HISTORY)) {
      this.meanTrack.shift();
    }

    let targetCents = meanCents;
    let trendGain = 0;
    const mLen = this.meanTrack.length;
    const inAttackRelaxation = now < this.attackGuardUntil;

    if (mLen >= 3) {
      const firstM = this.meanTrack[0];
      const lastM = this.meanTrack[mLen - 1];
      const dtLong = (lastM.mt - firstM.mt) / 1000;

      if (dtLong >= 0.015) {
        const netM = lastM.mc - firstM.mc;
        let pathM = 0.32;
        for (let i = 1; i < mLen; i++) {
          pathM += Math.abs(this.meanTrack[i].mc - this.meanTrack[i - 1].mc);
        }
        const meanEff = Math.abs(netM) / pathM;
        const vLong = netM / dtLong;

        let shortIdx = mLen - 2;
        for (let i = mLen - 2; i >= 0; i--) {
          if (now - this.meanTrack[i].now >= 60) {
            shortIdx = i;
            break;
          }
        }
        const shortRef = this.meanTrack[shortIdx];
        const dtShort = (lastM.mt - shortRef.mt) / 1000;
        const vShort = dtShort >= 0.004 ? (lastM.mc - shortRef.mc) / dtShort : 0;

        if (vLong * vShort > 0 && !(inAttackRelaxation && vLong < 0)) {
          const sign = vLong > 0 ? 1 : -1;
          const absLong = Math.abs(vLong);
          const absShort = Math.abs(vShort);
          const vCons = sign * Math.min(absLong, absShort);
          // 등속 저속 회전(vShort≈vLong, >=3.8c/s)은 개방하고, 목표 도착 후 정지·감속(vShort<<vLong) 및 잔여 맥놀이(|netM|<0.95c)는 즉시 제동
          const decelRatio = absShort / Math.max(0.1, absLong);
          const decelGate = clamp((decelRatio - 0.55) / 0.25, 0, 1);
          const netGate = clamp((Math.abs(netM) - 0.95) / 0.65, 0, 1);
          const effGate = clamp((meanEff - 0.40) / 0.24, 0, 1);
          const velGate = clamp((Math.abs(vCons) - 3.8) / 5.5, 0, 1);
          trendGain = decelGate * netGate * effGate * velGate;

          if (trendGain > 0.02) {
            const ageSec = clamp((now - meanTime) / 1000 + 0.036, 0, 0.25);
            const leadComp = clamp(trendGain * vCons * ageSec * 1.15, -18, 18);
            const candidate = meanCents + leadComp;
            const brakingNearZero = decelRatio < 0.85 || absShort < 18.0;
            if (sign > 0) {
              let hiBound = Math.max(meanCents, recentMed + 4.8);
              if (brakingNearZero && firstM.mc < -0.6 && meanCents < 1.6) {
                hiBound = Math.min(hiBound, Math.max(meanCents, 0.45));
              }
              targetCents = clamp(candidate, meanCents, hiBound);
            } else {
              let loBound = Math.min(meanCents, recentMed - 4.8);
              if (brakingNearZero && firstM.mc > 0.6 && meanCents > -1.6) {
                loBound = Math.max(loBound, Math.min(meanCents, -0.45));
              }
              targetCents = clamp(candidate, loBound, meanCents);
            }
          }
        }
      }
    }

    this.trendRatio = trendGain;
    this.isPegTurning = trendGain >= 0.25;

    if (this.lastSmoothedCents === null) {
      if (resumeSeedCents !== null && Math.abs(targetCents - resumeSeedCents) <= 36) {
        this.lastSmoothedCents = resumeSeedCents * 0.22 + targetCents * 0.78;
      } else {
        this.lastSmoothedCents = targetCents;
      }
      return this.lastSmoothedCents;
    }

    const prevItem = this.history.length >= 2 ? this.history[this.history.length - 2] : null;
    const dtSec = prevItem ? clamp((now - prevItem.t) / 1000, 0.005, 0.25) : 0.011;
    const tau = 0.058 * (1 - trendGain) + 0.010 * trendGain;
    let alpha = 1.0 - Math.exp(-dtSec / Math.max(0.007, tau));

    if (trendGain < 0.08 && Math.abs(targetCents - this.lastSmoothedCents) < 0.45) {
      alpha *= 0.52;
    }

    const smoothed = this.lastSmoothedCents + alpha * (targetCents - this.lastSmoothedCents);
    this.lastSmoothedCents = smoothed;
    return smoothed;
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
      const gap = this.lastValidTime > 0 ? now - this.lastValidTime : 0;
      if (gap > SHORT_PAUSE_MS && this.history.length > 0) {
        this.clearPitchWindow();
      }
      if (gap > HOLD_CONTINUITY_MS) {
        if (autoString) {
          this.activeStringNum = null;
          this.activeChromaticMidi = null;
        }
        this.heldStringNum = null;
        this.heldCents = null;
      }
      const isUnclear = Boolean(
        raw &&
        typeof raw.snrDb === 'number' &&
        raw.snrDb >= 6.5 &&
        typeof raw.confidence === 'number' &&
        raw.confidence > 0.15 &&
        raw.confidence < 0.70
      );
      return {
        detected: false,
        rms: raw ? raw.rms : 0,
        snrDb: raw ? raw.snrDb : undefined,
        meterLevel: raw ? raw.meterLevel : undefined,
        noiseFloorNorm: raw ? raw.noiseFloorNorm : undefined,
        isClipped: Boolean(raw && raw.isClipped),
        isUnclear,
      };
    }

    const gapMs = this.lastValidTime > 0 ? now - this.lastValidTime : Infinity;
    const isFreshPluck = gapMs > SHORT_PAUSE_MS;
    const withinHoldWindow = gapMs <= HOLD_CONTINUITY_MS;
    this.lastValidTime = now;

    let resumeSeedCents = null;
    if (isFreshPluck) {
      this.clearPitchWindow();
      if (!withinHoldWindow && autoString) {
        this.activeStringNum = null;
        this.activeChromaticMidi = null;
        this.heldStringNum = null;
        this.heldCents = null;
      }
    }

    if (mode === 'chromatic') {
      let chr = frequencyToChromatic(raw.frequency);
      if (this.activeChromaticMidi === null) {
        this.activeChromaticMidi = chr.midi;
      } else if (chr.midi !== this.activeChromaticMidi) {
        const lockedTargetFreq = 440.0 * Math.pow(2, (this.activeChromaticMidi - 69) / 12);
        const centsFromLocked = centsBetween(raw.frequency, lockedTargetFreq);
        if (Math.abs(centsFromLocked) <= 58) {
          if (this.pendingChromaticMidi === chr.midi) {
            this.pendingChromaticCount++;
          } else {
            this.pendingChromaticMidi = chr.midi;
            this.pendingChromaticCount = 1;
          }
          if (this.pendingChromaticCount < 3) {
            const noteIdx = ((this.activeChromaticMidi % 12) + 12) % 12;
            const oct = Math.floor(this.activeChromaticMidi / 12) - 1;
            chr = {
              ...chr,
              noteName: NOTE_NAMES_SHARP[noteIdx],
              midi: this.activeChromaticMidi,
              noteIndex: noteIdx,
              octave: oct,
              targetFreq: lockedTargetFreq,
              cents: centsFromLocked,
            };
          } else {
            this.activeChromaticMidi = chr.midi;
            this.clearPitchWindow();
          }
        } else {
          this.activeChromaticMidi = chr.midi;
          this.clearPitchWindow();
        }
      } else {
        this.pendingChromaticMidi = null;
        this.pendingChromaticCount = 0;
      }
      const smoothedCents = this._filterCents(chr.cents, raw, now, isFreshPluck);
      this.heldCents = smoothedCents;
      return this.buildOutput({
        mode,
        targetFreq: chr.targetFreq,
        smoothedCents,
        raw,
        chromatic: chr,
        stringInfo: null,
        inTuneEnter,
        inTuneExit,
      });
    }

    let targetString = null;
    let holdPrevCentsWhilePending = false;
    if (!autoString) {
      if (this.activeStringNum !== lockedStringNumber) {
        this.activeStringNum = lockedStringNumber;
        this.clearPitchWindow();
      }
      targetString = GUITAR_STRINGS.find((s) => s.number === lockedStringNumber) || GUITAR_STRINGS[0];
    } else {
      const nearest = findNearestGuitarString(raw.frequency);
      if (isFreshPluck && withinHoldWindow && this.heldStringNum !== null) {
        const heldStr = GUITAR_STRINGS.find((s) => s.number === this.heldStringNum);
        if (heldStr) {
          const centsFromHeld = centsBetween(raw.frequency, heldStr.freq);
          const closeToPrev = this.heldCents !== null && Math.abs(centsFromHeld - this.heldCents) <= 55;
          if (nearest.number === heldStr.number || (centsFromHeld >= -235 && centsFromHeld <= 175 && closeToPrev)) {
            this.activeStringNum = heldStr.number;
            resumeSeedCents = this.heldCents;
          } else {
            this.activeStringNum = nearest.number;
          }
        }
      } else if (this.activeStringNum === null) {
        this.activeStringNum = nearest.number;
      } else if (nearest.number !== this.activeStringNum) {
        const curStr = GUITAR_STRINGS.find((s) => s.number === this.activeStringNum);
        const centsFromCur = curStr ? centsBetween(raw.frequency, curStr.freq) : 999;
        const nearOtherCenter = Math.abs(centsBetween(raw.frequency, nearest.freq)) <= 115;
        if (nearOtherCenter || centsFromCur < -235 || centsFromCur > 175) {
          if (this.pendingStringNum === nearest.number) {
            this.pendingStringCount++;
          } else {
            this.pendingStringNum = nearest.number;
            this.pendingStringCount = 1;
          }
          if (this.pendingStringCount >= (isFreshPluck ? 1 : 3)) {
            this.activeStringNum = nearest.number;
            this.clearPitchWindow();
          } else if (Math.abs(centsFromCur) > 260 && this.lastSmoothedCents !== null) {
            // 줄 전환 3프레임 확인 대기 중 옛날 줄 대비 +1200c/-1200c 오차 스파이크가 바늘로 노출되지 않도록 직전 값 홀드
            holdPrevCentsWhilePending = true;
          }
        }
      } else {
        this.pendingStringNum = null;
        this.pendingStringCount = 0;
      }
      targetString = GUITAR_STRINGS.find((s) => s.number === this.activeStringNum) || nearest;
    }

    const rawCents = centsBetween(raw.frequency, targetString.freq);
    const smoothedCents = holdPrevCentsWhilePending
      ? this.lastSmoothedCents
      : this._filterCents(rawCents, raw, now, isFreshPluck, resumeSeedCents);
    this.heldStringNum = targetString.number;
    this.heldCents = smoothedCents;

    return this.buildOutput({
      mode,
      targetFreq: targetString.freq,
      smoothedCents,
      raw,
      chromatic: null,
      stringInfo: targetString,
      inTuneEnter,
      inTuneExit,
    });
  }

  buildOutput({ mode, targetFreq, smoothedCents, raw, chromatic, stringInfo, inTuneEnter, inTuneExit }) {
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
    const deltaHz = smoothedFreq - targetFreq;

    return {
      detected: true,
      mode,
      frequency: smoothedFreq,
      targetFreq,
      deltaHz,
      confidence: raw.confidence,
      rms: raw.rms,
      snrDb: raw.snrDb,
      meterLevel: raw.meterLevel,
      noiseFloorNorm: raw.noiseFloorNorm,
      isClipped: Boolean(raw.isClipped),
      isUnclear: false,
      trendRatio: this.trendRatio,
      isPegTurning: this.isPegTurning,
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
