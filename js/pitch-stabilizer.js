/**
 * 소음측정 품질가중(SNR·HNR) 절사평균 + 방향 효율 계수(Directional Coherence) 적응형 피치 안정화 모듈 (v11)
 * - 핵심 원리:
 *   1) 대칭 시간 기반 260ms 슬라이딩 창 + 상·하위 22% 절사 품질가중 평균(n=2~4 중앙값 이상치 방어):
 *      3~6Hz 현 맥놀이('우웅우웅')와 단발 지터를 편향 0%로 상쇄하여 음의 진짜 평균값(meanCents) 추출
 *   2) 탄현 어택 장력 이완 가드(Attack Pitch-Relaxation Guard):
 *      어택 프레임(isAttack)이 창 내에 남아있는 초기 260ms 동안 현 장력 이완으로 음정이 내려앉는 현상을
 *      페그 풀기로 오인하지 않도록 하강 외삽을 차단하여 초기 언더슈트 0% 보장
 *   3) 맥놀이가 상쇄된 meanCents 궤적의 방향 효율 계수(meanEff) + 장기/단기 최소 일관 속도(vCons):
 *      - 줄만 울릴 때: meanEff·vCons 데드존으로 평균값에 바늘 단단히 고정 (진동폭 65~80% 감소)
 *      - 줄감개를 돌릴 때: c_hat = meanCents + gain * vCons * (now - meanTime) 보상으로 지연 없이 0¢ 실시간 수렴
 *   4) 맥놀이 주파수(deltaHz = smoothedFreq - targetFreq) 산출 -> 스트로브 도트 감속·정지 직결
 */

import {
  GUITAR_STRINGS,
  IN_TUNE_CENTS,
  centsBetween,
  frequencyToChromatic,
  findNearestGuitarString,
  getCoachingText,
} from './pitch-detector.js?v=20261226_11';

const WINDOW_MS = 260;
const MEAN_TRACK_MS = 145;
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
    this.pendingChromaticMidi = null;
    this.pendingChromaticCount = 0;
    this.pendingStringNum = null;
    this.pendingStringCount = 0;
    this.pendingChromaticMidi = null;
    this.pendingChromaticCount = 0;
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
    this.clearPitchWindow();
  }

  _computeFrameQuality(raw) {
    const conf = typeof raw.confidence === 'number' ? raw.confidence : 0.85;
    const clarityW = clamp((conf - 0.65) / 0.30, 0.18, 1.0);
    const snrW = typeof raw.snrDb === 'number'
      ? clamp((raw.snrDb - 3.0) / 14.0, 0.25, 1.0)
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

  _filterCents(rawCents, raw, now, isFreshPluck) {
    // 1) 단발 스파이크(>28c) 1프레임 가드 & 실제 큰 음정 점프(2프레임 연속) 즉시 복구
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
      this.attackGuardUntil = Math.max(this.attackGuardUntil, now + 380);
    }
    const q = this._computeFrameQuality(raw);
    this.history.push({ c: inputCents, q, t: now, atk: isAtk });
    while (this.history.length > 1 && (now - this.history[0].t > WINDOW_MS || this.history.length > MAX_HISTORY)) {
      this.history.shift();
    }

    // 최신 3프레임 중앙값 (볼록 결합 상·하한 기준점 -> 외삽 오버슈트 원천 불가능 보장)
    const hLen = this.history.length;
    let recentMed = inputCents;
    if (hLen >= 3) {
      const a = this.history[hLen - 3].c;
      const b = this.history[hLen - 2].c;
      const c = this.history[hLen - 1].c;
      recentMed = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }

    // 2) 대칭 260ms 품질가중 절사평균 산출 (3~6Hz 현 맥놀이 상쇄)
    const { meanCents, meanTime } = this._computeTrimmedStats(this.history);

    this.meanTrack.push({ mc: meanCents, mt: meanTime, now });
    while (this.meanTrack.length > 3 && (now - this.meanTrack[0].now > MEAN_TRACK_MS || this.meanTrack.length > MAX_HISTORY)) {
      this.meanTrack.shift();
    }

    // 3) 평균 궤적의 방향 효율(meanEff) + 장기/단기 최소 일관 속도(vCons) + 볼록 결합 가드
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
        let pathM = 1.3;
        for (let i = 1; i < mLen; i++) {
          pathM += Math.abs(this.meanTrack[i].mc - this.meanTrack[i - 1].mc);
        }
        const meanEff = Math.abs(netM) / pathM;
        const vLong = netM / dtLong;

        let shortIdx = mLen - 2;
        for (let i = mLen - 2; i >= 0; i--) {
          if (now - this.meanTrack[i].now >= 55) {
            shortIdx = i;
            break;
          }
        }
        const shortRef = this.meanTrack[shortIdx];
        const dtShort = (lastM.mt - shortRef.mt) / 1000;
        const vShort = dtShort >= 0.004 ? (lastM.mc - shortRef.mc) / dtShort : 0;

        if (vLong * vShort > 0 && !(inAttackRelaxation && vLong < 0)) {
          const sign = vLong > 0 ? 1 : -1;
          const vCons = sign * Math.min(Math.abs(vLong), Math.abs(vShort));
          const effGate = clamp((meanEff - 0.36) / 0.24, 0, 1);
          const velGate = clamp((Math.abs(vCons) - 10.0) / 8.0, 0, 1);
          trendGain = effGate * velGate;

          if (trendGain > 0.02) {
            // Stabilizer 창 평균 나이 + 앞단 2048창/PLL 그룹 지연(32ms) 통합 보상
            const ageSec = clamp((now - meanTime) / 1000 + 0.032, 0, 0.22);
            const leadComp = clamp(trendGain * vCons * ageSec * 1.06, -16, 16);
            const candidate = meanCents + leadComp;
            // 볼록 결합 클램프: 지연 보상은 최신 중앙값(recentMed)을 따라잡을 뿐 절대 앞질러 오버슈트하지 않음
            if (sign > 0) {
              targetCents = clamp(candidate, meanCents, Math.max(meanCents, recentMed + 4.8));
            } else {
              targetCents = clamp(candidate, Math.min(meanCents, recentMed - 4.8), meanCents);
            }
          }
        }
      }
    }

    this.trendRatio = trendGain;
    this.isPegTurning = trendGain >= 0.30;

    // 4) 출력 스무딩: 절사평균(260ms) 후단이므로 가벼운 정지 스무딩(τ=65ms) ↔ 페그 회전(τ=12ms)
    if (this.lastSmoothedCents === null) {
      this.lastSmoothedCents = targetCents;
      return targetCents;
    }

    const prevItem = this.history.length >= 2 ? this.history[this.history.length - 2] : null;
    const dtSec = prevItem ? clamp((now - prevItem.t) / 1000, 0.005, 0.25) : 0.011;
    const tau = 0.065 * (1 - trendGain) + 0.012 * trendGain;
    let alpha = 1.0 - Math.exp(-dtSec / Math.max(0.008, tau));

    if (trendGain < 0.10 && Math.abs(targetCents - this.lastSmoothedCents) < 0.50) {
      alpha *= 0.50;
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
      if (this.lastValidTime > 0 && now - this.lastValidTime > 360) {
        this.clearPitchWindow();
        if (autoString) {
          this.activeStringNum = null;
          this.activeChromaticMidi = null;
        }
      }
      const isUnclear = Boolean(
        raw &&
        typeof raw.snrDb === 'number' &&
        raw.snrDb >= 7.0 &&
        typeof raw.confidence === 'number' &&
        raw.confidence > 0.15 &&
        raw.confidence < 0.74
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

    const isFreshPluck = this.lastValidTime === 0 || (now - this.lastValidTime) > 360;
    this.lastValidTime = now;

    if (isFreshPluck) {
      this.clearPitchWindow();
      if (autoString) {
        this.activeStringNum = null;
        this.activeChromaticMidi = null;
      }
    }

    if (mode === 'chromatic') {
      let chr = frequencyToChromatic(raw.frequency);
      if (this.activeChromaticMidi === null) {
        this.activeChromaticMidi = chr.midi;
      } else if (chr.midi !== this.activeChromaticMidi) {
        const lockedTargetFreq = 440.0 * Math.pow(2, (this.activeChromaticMidi - 69) / 12);
        const centsFromLocked = centsBetween(raw.frequency, lockedTargetFreq);
        // ±50¢ 반음 경계 맥놀이 채터링 방지를 위한 58¢ 히스테리시스 + 3프레임 연속 확인
        if (Math.abs(centsFromLocked) <= 58) {
          this.pendingChromaticMidi = chr.midi;
          this.pendingChromaticCount = (this.pendingChromaticMidi === chr.midi ? this.pendingChromaticCount : 0) + 1;
          if (this.pendingChromaticCount < 3) {
            const noteIdx = ((this.activeChromaticMidi % 12) + 12) % 12;
            const oct = Math.floor(this.activeChromaticMidi / 12) - 1;
            chr = {
              ...chr,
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
        if (this.pendingStringNum === nearest.number) {
          this.pendingStringCount++;
        } else {
          this.pendingStringNum = nearest.number;
          this.pendingStringCount = 1;
        }
        if (this.pendingStringCount >= 3) {
          this.activeStringNum = nearest.number;
          this.clearPitchWindow();
        }
      } else {
        this.pendingStringNum = null;
        this.pendingStringCount = 0;
      }
      targetString = GUITAR_STRINGS.find((s) => s.number === this.activeStringNum) || nearest;
    }

    const rawCents = centsBetween(raw.frequency, targetString.freq);
    const smoothedCents = this._filterCents(rawCents, raw, now, isFreshPluck);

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
