/**
 * 실시간 튜닝 게이지 캔버스 렌더러 (v11)
 * - 기본 모드('analog'): 클래식 스튜디오 아날로그 부채꼴 바늘 계기판(-50c ~ 0 ~ +50c)
 *   · IEC 60268-10 PPM 과감쇠(ζ=1.08) + 연속 추세 비례 ω(8.4 ~ 17.5) -> 모드 전환 덜컥거림 0%, 오버슈트 0%
 *   · 아날로그 맥놀이 감속 스트로브 도트 아크(Δf = f - f_target Hz):
 *     줄감개를 돌려 0 Hz에 가까워질수록 도트 흐름이 실시간 감속하다가 정음 순간 완전히 정지
 *   · 대기 시 좌측 휴식 위치(-0.96) 복귀
 * - 전환 모드('bubble'): GuitarTuna 스타일 좌우 이동 원형 버블 + 꼬리선
 */

export class TunerPitchCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.width = 360;
    this.height = 210;

    this.displayStyle = 'analog';
    this.active = false;
    this.trendRatio = 0;
    this.isPegTurning = false;
    this.deltaHz = 0;
    this.strobePhase = 0;
    this.targetNormX = -0.96;
    this.currentNormX = 0;
    this.springPos = -0.96;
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
    if (this.displayStyle === 'analog') {
      this.targetNormX = this.active ? this.centsToAnalogNorm(this.rawCents) : -0.96;
      this.springPos = this.targetNormX;
      this.springVel = 0;
    } else {
      this.targetNormX = this.active ? this.centsToBubbleNorm(this.rawCents) : 0;
      this.currentNormX = this.targetNormX;
    }
  }

  reset() {
    this.active = false;
    this.trendRatio = 0;
    this.isPegTurning = false;
    this.deltaHz = 0;
    this.targetNormX = -0.96;
    this.springVel = 0;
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

  centsToAnalogNorm(cents) {
    const sign = cents < 0 ? -1 : 1;
    const absC = Math.abs(cents);
    if (absC <= 50) {
      return (cents / 50) * 0.88;
    }
    const extra = Math.min(1, (absC - 50) / 100);
    return sign * (0.88 + extra * 0.12);
  }

  centsToBubbleNorm(cents) {
    const sign = cents < 0 ? -1 : 1;
    const absC = Math.abs(cents);
    return sign * (absC / (absC + 38));
  }

  pushReading(reading, lockedSuccess = false) {
    const now = performance.now();
    if (!reading || !reading.detected) {
      if (now - this.lastSignalTime > 550) {
        this.active = false;
        this.trendRatio = 0;
        this.isPegTurning = false;
        this.deltaHz = 0;
        this.lockedSuccess = false;
      }
      return;
    }

    const wasActive = this.active;
    this.lastSignalTime = now;
    this.active = true;
    this.trendRatio = typeof reading.trendRatio === 'number' ? reading.trendRatio : 0;
    this.isPegTurning = Boolean(reading.isPegTurning);
    this.deltaHz = typeof reading.deltaHz === 'number' ? reading.deltaHz : 0;
    this.rawCents = reading.cents;
    this.targetNormX = this.displayStyle === 'analog'
      ? this.centsToAnalogNorm(reading.cents)
      : this.centsToBubbleNorm(reading.cents);
    if (!wasActive) {
      // 대기 좌측 휴식(-0.96)에서 첫 타현 감지 시 바늘 소프트 시드 및 라벨 즉시 동기화
      this.springPos = this.springPos * 0.28 + this.targetNormX * 0.72;
      this.springVel = 0;
      this.stableDisplayValue = reading.displayValue;
      this.lastLabelUpdate = now;
    }
    this.displayValue = reading.displayValue;

    const interval = this.isPegTurning ? 80 : 160;
    const nearExactZero = Math.abs(reading.cents) < 0.45 && this.stableDisplayValue !== 0;
    const hysteresisOk = nearExactZero || Math.abs(reading.cents - this.stableDisplayValue) >= 0.68;
    if (
      (now - this.lastLabelUpdate >= interval && hysteresisOk) ||
      Math.abs(this.displayValue - this.stableDisplayValue) >= 3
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
    // 연속 비례 고유진동수(8.4 ~ 17.4): 토글 점프 없이 정지 시 묵직한 평균 고정 + 페그 회전 시 즉각 추종
    const omega = !this.active ? 6.6 : (8.4 + 9.0 * this.trendRatio);
    const zeta = 1.08;
    const acc = omega * omega * (target - this.springPos) - 2 * zeta * omega * this.springVel;
    this.springVel += acc * dt;
    this.springPos += this.springVel * dt;
    if (Math.abs(this.springPos) > 1.05) {
      this.springPos = Math.sign(this.springPos) * 1.05;
      this.springVel *= 0.2;
    }
  }

  render(now = performance.now()) {
    const dt = this.lastRenderTime > 0
      ? Math.min(0.05, Math.max(0.004, (now - this.lastRenderTime) / 1000))
      : 0.016;
    this.lastRenderTime = now;

    if (this.displayStyle === 'analog') {
      this.renderAnalogGauge(now, dt);
    } else {
      this.renderBubbleGauge(now);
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

    const target = this.active ? this.targetNormX : -0.96;
    this.stepSpring(target, dt);

    const showCheck = this.active && this.lockedSuccess;
    const nearZero = this.active && this.inTune;

    // 1) 배경 원호 트랙 및 중앙 ±2.5c 정음 호
    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, pivotY, radius, -Math.PI / 2 - maxAngle, -Math.PI / 2 + maxAngle);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    ctx.stroke();

    const okHalfAngle = (2.5 / 50) * 0.88 * maxAngle;
    ctx.beginPath();
    ctx.arc(centerX, pivotY, radius, -Math.PI / 2 - okHalfAngle, -Math.PI / 2 + okHalfAngle);
    ctx.strokeStyle = showCheck ? '#18e874' : 'rgba(24, 232, 116, 0.48)';
    ctx.lineWidth = 9;
    ctx.stroke();

    // 1-1) 맥놀이 주파수(ΔHz) 감속 스트로브 도트 아크 (0.0Hz에 가까워질수록 느려지다 정음 시 정지)
    if (this.active) {
      const effHz = showCheck ? 0 : Math.max(-6.5, Math.min(6.5, this.deltaHz));
      this.strobePhase = (this.strobePhase + effHz * dt * 1.15) % 1.0;
      if (this.strobePhase < 0) this.strobePhase += 1.0;

      const strobeR = radius - 19;
      const dotCount = 11;
      for (let i = 0; i < dotCount; i++) {
        const u = ((i + this.strobePhase) / dotCount) * 2 - 1; // -1 .. +1
        if (Math.abs(u) > 0.92) continue;
        const ang = -Math.PI / 2 + u * maxAngle;
        const edgeFade = 1 - Math.pow(Math.abs(u) / 0.92, 2);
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

    // 2) 아날로그 눈금 (-50 ~ +50, 5c 단위)
    ctx.save();
    for (let c = -50; c <= 50; c += 5) {
      const norm = (c / 50) * 0.88;
      const angle = -Math.PI / 2 + norm * maxAngle;
      const isZero = c === 0;
      const isMajor = c % 10 === 0;
      const outerR = radius + (isZero ? 8 : isMajor ? 5 : 2);
      const innerR = radius - (isZero ? 14 : isMajor ? 11 : 6);

      ctx.beginPath();
      ctx.moveTo(centerX + Math.cos(angle) * innerR, pivotY + Math.sin(angle) * innerR);
      ctx.lineTo(centerX + Math.cos(angle) * outerR, pivotY + Math.sin(angle) * outerR);
      ctx.strokeStyle = isZero
        ? (showCheck ? '#18e874' : 'rgba(24, 232, 116, 0.9)')
        : isMajor
          ? 'rgba(255, 255, 255, 0.55)'
          : 'rgba(255, 255, 255, 0.22)';
      ctx.lineWidth = isZero ? 2.6 : isMajor ? 1.6 : 1.0;
      ctx.stroke();

      if (c === -50 || c === -25 || c === 0 || c === 25 || c === 50) {
        const labelR = radius + 18;
        ctx.font = isZero
          ? '700 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
          : '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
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

    // 4) 아날로그 과감쇠 물리 바늘
    const needleAngle = -Math.PI / 2 + this.springPos * maxAngle;
    const absVal = Math.abs(this.stableDisplayValue);
    let needleColor = 'rgba(255, 255, 255, 0.35)';
    if (this.active) {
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
    if (this.active) {
      ctx.shadowColor = needleColor;
      ctx.shadowBlur = showCheck ? 16 : 8;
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

    // 5) 코칭 문구 및 보조 센트 표시
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (this.active) {
      const clamped = Math.max(-99, Math.min(99, this.stableDisplayValue));
      const centsLabel = showCheck ? '✓ 정음' : (clamped > 0 ? `+${clamped}¢` : `${clamped}¢`);
      ctx.font = '700 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillStyle = needleColor;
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
      ctx.fillText('소음 차폐 · 평균 안정 튜너 대기 중', centerX, pivotY - radius * 0.34);
    }
    ctx.restore();
  }

  renderBubbleGauge(now) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const centerX = w * 0.5;
    const bubbleY = Math.round(h * 0.34);
    const maxOffsetX = Math.min(w * 0.39, 155);

    ctx.clearRect(0, 0, w, h);

    const step = 24;
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.042)';
    ctx.lineWidth = 1;
    for (let dx = step; dx < w * 0.5 - 28; dx += step) {
      ctx.beginPath();
      ctx.moveTo(centerX - dx, 12);
      ctx.lineTo(centerX - dx, h - 14);
      ctx.moveTo(centerX + dx, 12);
      ctx.lineTo(centerX + dx, h - 14);
      ctx.stroke();
    }
    for (let y = 22; y < h - 14; y += step) {
      ctx.beginPath();
      ctx.moveTo(36, y);
      ctx.lineTo(w - 36, y);
      ctx.stroke();
    }
    ctx.restore();

    const showCheck = this.active && this.lockedSuccess;
    const nearZero = this.active && this.inTune;

    ctx.save();
    ctx.strokeStyle = showCheck ? '#18e874' : nearZero ? 'rgba(24, 232, 116, 0.65)' : 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = showCheck ? 2.4 : 1.6;
    ctx.beginPath();
    ctx.moveTo(centerX, 10);
    ctx.lineTo(centerX, h - 12);
    ctx.stroke();
    ctx.restore();

    if (this.active) {
      const rate = 0.22 + 0.35 * this.trendRatio;
      this.currentNormX += (this.targetNormX - this.currentNormX) * rate;
      this.trail.unshift({ x: centerX + this.currentNormX * maxOffsetX, time: now, green: showCheck || nearZero });
    } else {
      this.currentNormX += (0 - this.currentNormX) * 0.14;
    }

    const trailDuration = 1200;
    while (this.trail.length > 0 && now - this.trail[this.trail.length - 1].time > trailDuration) {
      this.trail.pop();
    }

    if (this.trail.length > 1) {
      const spanY = (h - 16) - bubbleY;
      ctx.save();
      ctx.lineCap = 'round';
      for (let i = 0; i < this.trail.length - 1; i++) {
        const p0 = this.trail[i];
        const p1 = this.trail[i + 1];
        const y0 = bubbleY + 20 + ((now - p0.time) / trailDuration) * (spanY - 20);
        const y1 = bubbleY + 20 + ((now - p1.time) / trailDuration) * (spanY - 20);
        const alpha = Math.max(0, (1 - (now - p1.time) / trailDuration) * 0.7);
        ctx.strokeStyle = p0.green ? `rgba(24,232,116,${alpha.toFixed(3)})` : `rgba(255,118,98,${alpha.toFixed(3)})`;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(p0.x, y0);
        ctx.lineTo(p1.x, y1);
        ctx.stroke();
      }
      ctx.restore();
    }

    const bubbleX = centerX + this.currentNormX * maxOffsetX;
    const radius = 21;
    ctx.save();
    if (!this.active) {
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(centerX, bubbleY, 18, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const color = (showCheck || nearZero) ? '#18e874' : Math.abs(this.stableDisplayValue) <= 8 ? '#ffb545' : '#ff5a52';
    ctx.fillStyle = showCheck ? '#16d96b' : 'rgba(20, 22, 27, 0.92)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(bubbleX, bubbleY, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (showCheck) {
      ctx.strokeStyle = '#091f12';
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.moveTo(bubbleX - 7, bubbleY + 0.5);
      ctx.lineTo(bubbleX - 1.8, bubbleY + 6);
      ctx.lineTo(bubbleX + 8, bubbleY - 5.5);
      ctx.stroke();
    } else {
      const clamped = Math.max(-99, Math.min(99, this.stableDisplayValue));
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(clamped > 0 ? `+${clamped}` : `${clamped}`, bubbleX, bubbleY + 0.5);
    }
    ctx.restore();
  }
}
