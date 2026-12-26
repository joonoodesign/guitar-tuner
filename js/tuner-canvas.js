/**
 * 실시간 튜닝 게이지 캔버스 렌더러 (v12)
 * - 1) 3.2초 스마트 바늘 홀드(Pitch Hold):
 *      줄 소리가 감쇠해 감지가 멈춰도 바늘이 바닥으로 추락하지 않고 마지막 측정된 낮은 음(예: -28¢) 위치를
 *      3.2초 동안 그대로 유지해 연주자가 바늘을 보며 여유 있게 페그를 조절하고 다음 탄현과 자연스럽게 연결
 * - 2) 완전 대기(Idle) 시 중앙(0) 반투명 대기 바늘:
 *      기존 좌측 바닥(-0.96) 대기 위치를 폐기해 '좌측 활성 바늘 = 무조건 음이 낮음'으로 혼동 0% 달성
 * - 3) 듀얼 레인지 광역 비선형 눈금(중앙 ±30¢ 정밀 62% + 바깥 ±30~±250¢ 연속 매핑) 및 ±299¢ 실제 숫자 표시:
 *      많이 풀린 줄(-150¢ 등)을 감아 올릴 때도 처음부터 바늘과 숫자가 멈추지 않고 실시간 상승
 */

import { drawBubbleGaugeFrame } from './ui-controls.js?v=20261226_12';

export const PITCH_HOLD_MS = 3200;
const ANALOG_TICKS = [-100, -60, -30, -20, -10, -5, 0, 5, 10, 20, 30, 60, 100];
const ANALOG_LABELS = [-100, -30, 0, 30, 100];

export class TunerPitchCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.width = 360;
    this.height = 210;

    this.displayStyle = 'analog';
    this.active = false;
    this.isHolding = false;
    this.trendRatio = 0;
    this.isPegTurning = false;
    this.deltaHz = 0;
    this.strobePhase = 0;
    this.targetNormX = 0;
    this.currentNormX = 0;
    this.springPos = 0;
    this.springVel = 0;
    this.lastRenderTime = 0;

    this.rawCents = 0;
    this.displayValue = 0;
    this.stableDisplayValue = 0;
    this.lastLabelUpdate = 0;
    this.inTune = false;
    this.lockedSuccess = false;
    this.coachingText = '';
    this.lastSignalTime = 0;

    this.trail = [];
    this.rippleAlpha = 0;
    this.rippleRadius = 16;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas);
    this.resize();
  }

  setDisplayStyle(style) {
    this.displayStyle = style === 'bubble' ? 'bubble' : 'analog';
    this.trail = [];
    const visible = this.active || this.isHolding;
    if (this.displayStyle === 'analog') {
      this.targetNormX = visible ? this.centsToAnalogNorm(this.rawCents) : 0;
      this.springPos = this.targetNormX;
      this.springVel = 0;
    } else {
      this.targetNormX = visible ? this.centsToBubbleNorm(this.rawCents) : 0;
      this.currentNormX = this.targetNormX;
    }
  }

  reset() {
    this.active = false;
    this.isHolding = false;
    this.trendRatio = 0;
    this.isPegTurning = false;
    this.deltaHz = 0;
    this.targetNormX = 0;
    this.springPos = 0;
    this.springVel = 0;
    this.lastSignalTime = 0;
    this.inTune = false;
    this.lockedSuccess = false;
    this.trail = [];
    this.rippleAlpha = 0;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  /**
   * 중앙 ±30c 정밀 구간(62%) + ±30~±100c 조절 구간(24%) + ±100~±250c 광역 구간(12%) 연속 매핑
   */
  centsToAnalogNorm(cents) {
    const sign = cents < 0 ? -1 : 1;
    const absC = Math.abs(cents);
    if (absC <= 30) {
      return (cents / 30) * 0.62;
    }
    if (absC <= 100) {
      return sign * (0.62 + ((absC - 30) / 70) * 0.24);
    }
    const extra = Math.min(1, (absC - 100) / 150);
    return sign * (0.86 + extra * 0.12);
  }

  centsToBubbleNorm(cents) {
    const sign = cents < 0 ? -1 : 1;
    const absC = Math.abs(cents);
    return sign * (absC / (absC + 42));
  }

  pushReading(reading, lockedSuccess = false, now = performance.now()) {
    if (!reading || !reading.detected) {
      const elapsed = this.lastSignalTime > 0 ? now - this.lastSignalTime : Infinity;
      if (elapsed <= PITCH_HOLD_MS) {
        // 3.2초 스마트 홀드: 마지막 측정 위치·숫자·코칭을 그대로 유지하되 외부 잠금 해제 시 정음 체크도 동기화
        this.active = false;
        this.isHolding = true;
        this.trendRatio = 0;
        this.isPegTurning = false;
        this.deltaHz = 0;
        this.lockedSuccess = Boolean(lockedSuccess && this.inTune);
      } else {
        this.active = false;
        this.isHolding = false;
        this.trendRatio = 0;
        this.isPegTurning = false;
        this.deltaHz = 0;
        this.lockedSuccess = false;
      }
      return;
    }

    const wasCompletelyIdle = !this.active && !this.isHolding;
    this.lastSignalTime = now;
    this.active = true;
    this.isHolding = false;
    this.trendRatio = typeof reading.trendRatio === 'number' ? reading.trendRatio : 0;
    this.isPegTurning = Boolean(reading.isPegTurning);
    this.deltaHz = typeof reading.deltaHz === 'number' ? reading.deltaHz : 0;
    this.rawCents = reading.cents;
    this.targetNormX = this.displayStyle === 'analog'
      ? this.centsToAnalogNorm(reading.cents)
      : this.centsToBubbleNorm(reading.cents);

    if (wasCompletelyIdle) {
      // 완전 대기 상태에서 첫 타현 감지 시 스윙 지연 없이 측정 위치로 즉시 안착
      this.springPos = this.targetNormX;
      this.currentNormX = this.targetNormX;
      this.springVel = 0;
      this.stableDisplayValue = reading.displayValue;
      this.lastLabelUpdate = now;
    }
    this.displayValue = reading.displayValue;

    const interval = this.isPegTurning ? 65 : 135;
    const nearExactZero = Math.abs(reading.cents) < 0.45 && this.stableDisplayValue !== 0;
    const hysteresisOk = nearExactZero || Math.abs(reading.cents - this.stableDisplayValue) >= 0.62;
    if (
      (now - this.lastLabelUpdate >= interval && hysteresisOk) ||
      Math.abs(this.displayValue - this.stableDisplayValue) >= 2
    ) {
      this.stableDisplayValue = this.displayValue;
      this.lastLabelUpdate = now;
    }

    this.inTune = reading.inTune;
    this.lockedSuccess = lockedSuccess && reading.inTune;
    if (!this.inTune) {
      this.rippleAlpha = 0;
    }
    this.coachingText = reading.coachingText;
  }

  triggerSuccessRipple() {
    this.rippleAlpha = 0.95;
    this.rippleRadius = 14;
  }

  stepSpring(target, dt) {
    const omega = this.active
      ? (12.2 + 11.5 * this.trendRatio)
      : (this.isHolding ? 10.0 : 6.5);
    const zeta = 1.06;
    const acc = omega * omega * (target - this.springPos) - 2 * zeta * omega * this.springVel;
    this.springVel += acc * dt;
    this.springPos += this.springVel * dt;
    if (Math.abs(this.springPos) > 1.04) {
      this.springPos = Math.sign(this.springPos) * 1.04;
      this.springVel *= 0.2;
    }
  }

  render(now = performance.now()) {
    // 렌더 루프에서도 홀드 만료 시간을 점검하여 정확히 3.2초 후 대기 복귀
    if (!this.active && this.isHolding && this.lastSignalTime > 0 && now - this.lastSignalTime > PITCH_HOLD_MS) {
      this.isHolding = false;
      this.lockedSuccess = false;
    }

    const dt = this.lastRenderTime > 0
      ? Math.min(0.05, Math.max(0.004, (now - this.lastRenderTime) / 1000))
      : 0.016;
    this.lastRenderTime = now;

    if (this.displayStyle === 'analog') {
      this.renderAnalogGauge(now, dt);
    } else {
      drawBubbleGaugeFrame(this, now, dt);
    }
  }

  renderAnalogGauge(now, dt) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const centerX = w * 0.5;
    const pivotY = h * 0.88;
    const radius = Math.min(w * 0.44, h * 0.72);
    const maxAngle = (52 * Math.PI) / 180;

    ctx.clearRect(0, 0, w, h);

    const hasPitch = this.active || this.isHolding;
    const target = hasPitch ? this.targetNormX : 0.0;
    this.stepSpring(target, dt);

    const showCheck = hasPitch && this.lockedSuccess;
    const nearZero = hasPitch && this.inTune;

    // 1) 배경 원호 트랙 및 중앙 ±2.5c 정음 호
    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, pivotY, radius, -Math.PI / 2 - maxAngle, -Math.PI / 2 + maxAngle);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    ctx.stroke();

    const okHalfAngle = Math.abs(this.centsToAnalogNorm(2.5)) * maxAngle;
    ctx.beginPath();
    ctx.arc(centerX, pivotY, radius, -Math.PI / 2 - okHalfAngle, -Math.PI / 2 + okHalfAngle);
    ctx.strokeStyle = showCheck ? '#18e874' : 'rgba(24, 232, 116, 0.50)';
    ctx.lineWidth = 9;
    ctx.stroke();

    // 1-1) 맥놀이 주파수(ΔHz) 감속 스트로브 도트 아크 (실시간 울림 중 회전, 홀드 중 정지 표시)
    if (hasPitch) {
      if (this.active) {
        const effHz = showCheck ? 0 : Math.max(-6.5, Math.min(6.5, this.deltaHz));
        this.strobePhase = (this.strobePhase + effHz * dt * 1.15) % 1.0;
        if (this.strobePhase < 0) this.strobePhase += 1.0;
      }
      const strobeR = radius - 19;
      const dotCount = 11;
      const holdFade = this.active ? 1.0 : 0.55;
      for (let i = 0; i < dotCount; i++) {
        const u = ((i + this.strobePhase) / dotCount) * 2 - 1;
        if (Math.abs(u) > 0.92) continue;
        const ang = -Math.PI / 2 + u * maxAngle;
        const edgeFade = (1 - Math.pow(Math.abs(u) / 0.92, 2)) * holdFade;
        ctx.beginPath();
        ctx.arc(
          centerX + Math.cos(ang) * strobeR,
          pivotY + Math.sin(ang) * strobeR,
          showCheck || nearZero ? 2.1 : 1.7,
          0,
          Math.PI * 2
        );
        ctx.fillStyle = showCheck || nearZero
          ? `rgba(24, 232, 116, ${(0.75 * edgeFade).toFixed(3)})`
          : `rgba(255, 255, 255, ${(0.34 * edgeFade).toFixed(3)})`;
        ctx.fill();
      }
    }
    ctx.restore();

    // 2) 듀얼 레인지 아날로그 눈금 (-100 ~ -30 ~ 0 ~ +30 ~ +100)
    ctx.save();
    for (let i = 0; i < ANALOG_TICKS.length; i++) {
      const c = ANALOG_TICKS[i];
      const norm = this.centsToAnalogNorm(c);
      const angle = -Math.PI / 2 + norm * maxAngle;
      const isZero = c === 0;
      const isMajor = c === -100 || c === -30 || c === 0 || c === 30 || c === 100;
      const outerR = radius + (isZero ? 8 : isMajor ? 5 : 2);
      const innerR = radius - (isZero ? 14 : isMajor ? 11 : 6);

      ctx.beginPath();
      ctx.moveTo(centerX + Math.cos(angle) * innerR, pivotY + Math.sin(angle) * innerR);
      ctx.lineTo(centerX + Math.cos(angle) * outerR, pivotY + Math.sin(angle) * outerR);
      ctx.strokeStyle = isZero
        ? (showCheck ? '#18e874' : 'rgba(24, 232, 116, 0.9)')
        : isMajor
          ? 'rgba(255, 255, 255, 0.55)'
          : 'rgba(255, 255, 255, 0.24)';
      ctx.lineWidth = isZero ? 2.6 : isMajor ? 1.6 : 1.0;
      ctx.stroke();

      if (ANALOG_LABELS.includes(c)) {
        const labelR = radius + 18;
        ctx.font = isZero
          ? '700 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
          : '600 9.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = isZero ? '#18e874' : 'rgba(255, 255, 255, 0.45)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const txt = c === 0 ? '0' : (c > 0 ? `+${c}` : `${c}`);
        ctx.fillText(txt, centerX + Math.cos(angle) * labelR, pivotY + Math.sin(angle) * labelR);
      }
    }

    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
    ctx.textAlign = 'center';
    ctx.fillText('♭', centerX - radius * 0.96, pivotY - radius * 0.36);
    ctx.fillText('♯', centerX + radius * 0.96, pivotY - radius * 0.36);
    ctx.restore();

    // 3) 상단 정음 LED 램프 & 파동 링
    const ledY = Math.max(15, pivotY - radius - 25);
    ctx.save();
    if (this.rippleAlpha > 0.02) {
      ctx.strokeStyle = `rgba(24, 232, 116, ${this.rippleAlpha.toFixed(3)})`;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(centerX, ledY, this.rippleRadius, 0, Math.PI * 2);
      ctx.stroke();
      this.rippleRadius += 1.2;
      this.rippleAlpha *= 0.91;
    }

    ctx.beginPath();
    ctx.arc(centerX, ledY, 7, 0, Math.PI * 2);
    if (showCheck) {
      ctx.shadowColor = '#18e874';
      ctx.shadowBlur = 16;
      ctx.fillStyle = '#18e874';
    } else if (nearZero) {
      ctx.fillStyle = 'rgba(24, 232, 116, 0.45)';
    } else {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    }
    ctx.fill();
    ctx.restore();

    // 4) 아날로그 과감쇠 물리 바늘 (홀드 중 위치 고정 및 은은한 투명도, 대기 중 중앙 반투명)
    const needleAngle = -Math.PI / 2 + this.springPos * maxAngle;
    const absVal = Math.abs(this.stableDisplayValue);
    let needleColor = 'rgba(255, 255, 255, 0.22)';
    if (hasPitch) {
      if (showCheck || nearZero) needleColor = '#18e874';
      else if (absVal <= 8) needleColor = '#ffb545';
      else needleColor = '#ff5a52';
    }

    const tipR = radius - 3;
    const tipX = centerX + Math.cos(needleAngle) * tipR;
    const tipY = pivotY + Math.sin(needleAngle) * tipR;
    const perpX = -Math.sin(needleAngle);
    const perpY = Math.cos(needleAngle);

    ctx.save();
    ctx.globalAlpha = this.active ? 1.0 : (this.isHolding ? 0.78 : 0.65);
    if (hasPitch) {
      ctx.shadowColor = needleColor;
      ctx.shadowBlur = showCheck ? 16 : (this.active ? 8 : 4);
    }
    ctx.fillStyle = needleColor;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(centerX + perpX * 3.4, pivotY + perpY * 3.4);
    ctx.lineTo(centerX - perpX * 3.4, pivotY - perpY * 3.4);
    ctx.closePath();
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(centerX, pivotY, 9, 0, Math.PI * 2);
    ctx.fillStyle = '#242934';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = needleColor;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(centerX, pivotY, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.restore();

    // 5) 코칭 문구 및 센트 표시 (홀드 상태 안내 포함)
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (hasPitch) {
      const clamped = Math.max(-299, Math.min(299, this.stableDisplayValue));
      const baseLabel = showCheck ? '✓ 정음' : (clamped > 0 ? `+${clamped}¢` : `${clamped}¢`);
      const centsLabel = (!this.active && this.isHolding && !showCheck) ? `${baseLabel} · 유지` : baseLabel;
      ctx.font = '700 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillStyle = needleColor;
      ctx.globalAlpha = this.active ? 1.0 : 0.85;
      ctx.fillText(centsLabel, centerX, pivotY - radius * 0.42);

      if (this.coachingText) {
        ctx.font = '600 13px "Pretendard", -apple-system, BlinkMacSystemFont, "Malgun Gothic", sans-serif';
        ctx.fillStyle = showCheck ? '#18e874' : 'rgba(255, 255, 255, 0.88)';
        ctx.fillText(this.coachingText, centerX, pivotY - radius * 0.24);
      }
    } else {
      const pulse = 0.42 + 0.14 * Math.sin(now * 0.003);
      ctx.font = '500 12.5px "Pretendard", -apple-system, BlinkMacSystemFont, "Malgun Gothic", sans-serif';
      ctx.fillStyle = `rgba(255, 255, 255, ${pulse.toFixed(3)})`;
      ctx.fillText('기타 음색 전용 · 줄을 튕겨 주세요', centerX, pivotY - radius * 0.34);
    }
    ctx.restore();
  }
}
