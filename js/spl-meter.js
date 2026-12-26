/**
 * 소음측정 국제 표준 기반 실시간 레벨·바닥소음·어택·클리핑 계측 모듈 (v12)
 * - IEC 61672-1 시간가중 Fast(125ms) / Slow(1000ms) 듀얼 지수 RMS
 * - ISO 1996-1 L90 백분위 배경소음 히스토그램(96-bin, O(1) 갱신) +
 *   Gerkmann & Hendriks (2012, IEEE TASLP) 1-pass MMSE-SPP 비정상 바닥소음 추정
 * - 280Hz 선형 고역 셸프(+3.5dB) 이득을 보정한 원시 ADC 포화 + 증폭 포화 이중 클리핑 감지 및 96ms 어택 마스킹
 */

const HIST_BINS = 96; // -96 dBFS ~ -1 dBFS (1 dB 간격)
const HIST_WINDOW = 240; // ~2.56초 슬라이딩 창
const MIN_ENERGY = 1e-12;
const PRIOR_SNR_H1 = 31.6228; // 15 dB
const PRIOR_RATIO = PRIOR_SNR_H1 / (1 + PRIOR_SNR_H1);

function energyToDb(energy) {
  return 10 * Math.log10(Math.max(MIN_ENERGY, energy));
}

function dbToBin(db) {
  if (!Number.isFinite(db)) return 0;
  const idx = Math.floor(db + 96);
  return idx < 0 ? 0 : idx >= HIST_BINS ? HIST_BINS - 1 : idx;
}

function binToEnergy(bin) {
  const db = bin - 95.5;
  return Math.pow(10, db / 10);
}

export class SplNoiseAnalyzer {
  constructor(hopSize = 512) {
    this.hopSize = hopSize;
    this.histCounts = new Int32Array(HIST_BINS);
    this.histRing = new Uint8Array(HIST_WINDOW);
    this._out = {
      gateOpen: false,
      hopRms: 0,
      rawHopRms: 0,
      rmsFast: 0,
      rmsSlow: 0,
      noiseFloorRms: 0,
      snrDb: 0,
      levelDb: -96,
      floorDb: -83,
      meterLevel: 0,
      noiseFloorNorm: 0.1,
      isAttack: false,
      isClipped: false,
    };
    this.reset();
  }

  reset() {
    this.histCounts.fill(0);
    this.histRing.fill(0);
    this.histWrite = 0;
    this.histFilled = 0;

    const initRawEnergy = 0.00007 * 0.00007;
    this.rawEnergyFast = initRawEnergy;
    this.rawEnergySlow = initRawEnergy;
    this.onsetBaselineEnergy = initRawEnergy;
    this.sppNoiseEnergy = initRawEnergy;
    this.l90NoiseEnergy = initRawEnergy;
    this.freezeFrames = 0;
    this.attackFramesLeft = 0;
    this.initialized = false;
  }

  _pushHistogram(rawEnergy) {
    if (!Number.isFinite(rawEnergy) || rawEnergy < 0) return;
    const bin = dbToBin(energyToDb(rawEnergy));
    if (this.histFilled >= HIST_WINDOW) {
      const oldBin = this.histRing[this.histWrite];
      if (this.histCounts[oldBin] > 0) {
        this.histCounts[oldBin]--;
      }
    } else {
      this.histFilled++;
    }
    this.histRing[this.histWrite] = bin;
    this.histCounts[bin]++;
    this.histWrite = (this.histWrite + 1) % HIST_WINDOW;

    const targetRank = Math.max(1, Math.floor(this.histFilled * 0.12));
    let acc = 0;
    let chosenBin = 0;
    for (let b = 0; b < HIST_BINS; b++) {
      acc += this.histCounts[b];
      if (acc >= targetRank) {
        chosenBin = b;
        break;
      }
    }
    this.l90NoiseEnergy = binToEnergy(chosenBin);
  }

  analyze(buffer, sampleRate, opts = {}) {
    const {
      totalGain = 2.2,
      isTracking = false,
      mode = 'acoustic',
      elapsedSec = 0,
    } = opts;

    const out = this._out;
    const n = buffer.length;
    const hop = Math.min(n, this.hopSize);
    const start = n - hop;
    const safeGain = Number.isFinite(totalGain) && totalGain > 0.15 ? totalGain : 2.2;
    const invGain = 1.0 / safeGain;
    // 프리앰프 앞단 280Hz +3.5dB(~1.50x, 과도 응답 포함 ~1.58x) 고역 셸프로 인해 고주파 정상 신호가 게인을 낮춰도 영구 ADC 클리핑으로 오판되지 않도록 역산 보정
    const invAdcPeakGain = invGain / 1.58;

    let hopSumSq = 0;
    let rawHopSumSq = 0;
    let rawAdcPeak = 0;
    let scaledPeak = 0;
    let rawClipSamples = 0;
    let scaledClipSamples = 0;

    for (let i = start; i < n; i++) {
      const s = buffer[i];
      const absS = s < 0 ? -s : s;
      const absRaw = absS * invGain;
      const absAdc = absS * invAdcPeakGain;
      hopSumSq += s * s;
      rawHopSumSq += absRaw * absRaw;
      if (absS > scaledPeak) scaledPeak = absS;
      if (absAdc > rawAdcPeak) rawAdcPeak = absAdc;
      if (absAdc >= 0.96) rawClipSamples++;
      if (absS >= 0.97) scaledClipSamples++;
    }

    if (!Number.isFinite(hopSumSq) || !Number.isFinite(rawHopSumSq)) {
      out.gateOpen = false;
      out.hopRms = 0;
      out.rawHopRms = 0;
      out.snrDb = 0;
      out.meterLevel = 0;
      out.isAttack = false;
      out.isClipped = false;
      return out;
    }

    const hopEnergy = hopSumSq / hop;
    const rawHopEnergy = Math.max(MIN_ENERGY, rawHopSumSq / hop);
    const hopRms = Math.sqrt(hopEnergy);
    const rawHopRms = Math.sqrt(rawHopEnergy);
    // 원시 ADC 하드웨어 포화 또는 과도한 게인 슬라이더로 인한 증폭 포화 모두 감지 (게인 하향 시 해소 가능)
    const isClipped = rawAdcPeak >= 0.97 || rawClipSamples >= 3 || scaledPeak >= 0.985 || scaledClipSamples >= 4;

    const dt = elapsedSec > 0.002 && elapsedSec < 0.25
      ? elapsedSec
      : hop / Math.max(8000, sampleRate || 48000);
    const alphaFast = Math.exp(-dt / 0.125);
    const alphaSlow = Math.exp(-dt / 1.000);

    if (!this.initialized) {
      this.initialized = true;
      this.rawEnergyFast = rawHopEnergy;
      this.rawEnergySlow = rawHopRms < 0.003 ? rawHopEnergy : rawHopEnergy * 0.25;
      this.onsetBaselineEnergy = rawHopEnergy;
      if (rawHopRms > 0.004) {
        this.attackFramesLeft = 9;
      } else if (!isTracking) {
        // 첫 프레임이 배경소음이면 즉시 바닥소음 시드로 반영해 고소음 실내 초기 적응 지연 제거
        this.sppNoiseEnergy = Math.max(this.sppNoiseEnergy, rawHopEnergy * 0.85);
      }
    } else {
      this.rawEnergyFast = alphaFast * this.rawEnergyFast + (1 - alphaFast) * rawHopEnergy;
      this.rawEnergySlow = alphaSlow * this.rawEnergySlow + (1 - alphaSlow) * rawHopEnergy;
    }

    const currentFloor = Math.max(
      0.000040 * 0.000040,
      Math.max(this.sppNoiseEnergy, this.histFilled >= 16 ? this.l90NoiseEnergy * 0.85 : 0)
    );

    if (
      rawHopEnergy > currentFloor * 18.0 &&
      rawHopEnergy > this.onsetBaselineEnergy * 4.2
    ) {
      this.attackFramesLeft = 9;
      this.onsetBaselineEnergy = rawHopEnergy;
    } else {
      const alphaBase = rawHopEnergy < this.onsetBaselineEnergy ? 0.80 : 0.94;
      this.onsetBaselineEnergy = alphaBase * this.onsetBaselineEnergy + (1 - alphaBase) * rawHopEnergy;
    }

    const isAttack = this.attackFramesLeft > 0;
    if (this.attackFramesLeft > 0) {
      this.attackFramesLeft--;
    }

    if (!isTracking && !isAttack) {
      this.freezeFrames = 0;
    }

    const postSnr = rawHopEnergy / Math.max(MIN_ENERGY, this.sppNoiseEnergy);
    const freezeNoise = (isTracking && postSnr > 4.0 && this.freezeFrames < 300) || isAttack;

    if (freezeNoise) {
      this.freezeFrames++;
      if (rawHopEnergy < this.sppNoiseEnergy) {
        this.sppNoiseEnergy = 0.82 * this.sppNoiseEnergy + 0.18 * rawHopEnergy;
      }
    } else {
      const expArg = Math.min(40, postSnr * PRIOR_RATIO);
      let spp = 1.0 / (1.0 + (1.0 + PRIOR_SNR_H1) * Math.exp(-expArg));
      if (spp > 0.98) spp = 0.98;
      // 초기 부트스트랩(비추적 첫 20홉)에는 고소음 실내에도 0.25초 내 수렴하도록 상한을 넓힘
      const slewCap = (!isTracking && this.histFilled < 20)
        ? Math.max(rawHopEnergy, this.sppNoiseEnergy * 6.0)
        : this.sppNoiseEnergy * 2.4;
      const cappedEnergy = Math.min(rawHopEnergy, slewCap);
      const estNoise = (1.0 - spp) * cappedEnergy + spp * this.sppNoiseEnergy;
      this.sppNoiseEnergy = 0.82 * this.sppNoiseEnergy + 0.18 * estNoise;

      if (!isTracking) {
        const histCap = Math.max(this.sppNoiseEnergy * 8.0, this.rawEnergySlow * 3.0, 0.006 * 0.006);
        this._pushHistogram(Math.min(rawHopEnergy, histCap));
      }
    }

    const minRawFloor = mode === 'electric' ? 0.000035 : 0.000050;
    const rawFloorRms = Math.max(
      minRawFloor,
      Math.sqrt(Math.max(this.sppNoiseEnergy, this.histFilled >= 16 ? this.l90NoiseEnergy * 0.85 : 0))
    );
    const scaledFloorRms = rawFloorRms * safeGain;

    const effectiveRawRms = Math.max(rawHopRms, Math.sqrt(this.rawEnergyFast) * 0.82);
    const snrDb = 20 * Math.log10(Math.max(1e-7, effectiveRawRms) / rawFloorRms);

    const minAbsScaledGate = mode === 'electric' ? 0.00010 : 0.00017;
    const requiredSnrDb = isTracking ? 2.8 : 6.8;
    const gateOpen = hopRms >= minAbsScaledGate && snrDb >= requiredSnrDb;

    const scaledFastRms = Math.sqrt(this.rawEnergyFast) * safeGain;
    const levelDb = 20 * Math.log10(Math.max(1e-5, Math.max(hopRms, scaledFastRms)));
    const floorDb = 20 * Math.log10(Math.max(1e-5, scaledFloorRms));

    out.gateOpen = gateOpen;
    out.hopRms = hopRms;
    out.rawHopRms = rawHopRms;
    out.rmsFast = scaledFastRms;
    out.rmsSlow = Math.sqrt(this.rawEnergySlow) * safeGain;
    out.noiseFloorRms = scaledFloorRms;
    out.snrDb = snrDb;
    out.levelDb = levelDb;
    out.floorDb = floorDb;
    out.meterLevel = Math.max(0, Math.min(1, (levelDb + 68) / 64));
    out.noiseFloorNorm = Math.max(0, Math.min(0.85, (floorDb + 68) / 64));
    out.isAttack = isAttack;
    out.isClipped = isClipped;
    return out;
  }
}
