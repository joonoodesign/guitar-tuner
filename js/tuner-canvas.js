/**
 * 실시간 튜닝 게이지 캔버스 렌더러 (v9)
 * - 기본 모드('analog'): 클래식 스튜디오 아날로그 부채꼴 바늘 계기판(-50c ~ 0 ~ +50c)
 *   · 물리 임계감쇠 스프링-댐퍼(ζ=0.92, ω=15) 바늘로 잔떨림 흡수 + 페그 회전 즉각 추종
 *   · 상단 아날로그 정음 LED 램프 + 중앙 ±3.5c 에메랄드 존 + 한글 코칭
 * - 전환 모드('bubble'): 기존 GuitarTuna 스타일 좌우 이동 원형 버블 + 꼬리선
 */

export class TunerPitchCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.width = 360;
    this.height = 210;

    this.displayStyle = 'analog'; // 'analog' | 'bubble'
    this.active = false;
    this.targetNormX = -0.96; // 대기 시 좌측 휴식 위치(0으로 빨려가는 착시 원천 차단)
    this.currentNormX = 0;
    this.springPos = -0.96;
    this.springVel = 0;
    this.lastRenderTime = 0;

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
   * 아날로그 계기판 매핑: ±50c 이내 1:1 선형, ±50c 초과 시 끝벽 포화 없이 부드럽게 압축
   */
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
        this.lockedSuccess = false;
      }
      return;
    }

    this.lastSignalTime = now;
    this.active = true;
    this.targetNormX = this.displayStyle === 'analog'
      ? this.centsToAnalogNorm(reading.cents)
      : this.centsToBubbleNorm(reading.cents);
    this.displayValue = reading.displayValue;

    // 보조 숫자 표시는 90ms 주기로 갱신해 눈 피로(숫자 깜빡임) 제거
    if (now - this.lastLabelUpdate >= 90 || Math.abs(this.displayValue - this.stableDisplayValue) >= 4) {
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
    const omega = this.active ? 15.5 : 8.0;
    const zeta = 0.92;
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
    const maxAngle = (52 * Math.PI) / 180; // ±52도 부채꼴

    ctx.clearRect(0, 0, w, h);

    // 대기 중에는 중앙 0이 아니라 좌측 휴식 위치(-0.96)로 자연스럽게 복귀 -> 0에 갖다 붙는 착시 제거
    const target = this.active ? this.targetNormX : -0.96;
    this.stepSpring(target, dt);

    const showCheck = this.active && this.lockedSuccess;
    const nearZero = this.active && this.inTune;

    // 1) 배경 미세 원호 트랙
    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, pivotY, radius, -Math.PI / 2 - maxAngle, -Math.PI / 2 + maxAngle);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    ctx.stroke();

    // 중앙 ±2.5c 정음 존 하이라이트 호
    const okHalfAngle = (2.5 / 50) * 0.88 * maxAngle;
    ctx.beginPath();
    ctx.arc(centerX, pivotY, radius, -Math.PI / 2 - okHalfAngle, -Math.PI / 2 + okHalfAngle);
    ctx.strokeStyle = showCheck ? '#18e874' : 'rgba(24, 232, 116, 0.48)';
    ctx.lineWidth = 9;
    ctx.stroke();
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

    // 좌우 ♭ / ♯ 기호
    ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
    ctx.textAlign = 'center';
    ctx.fillText('♭', centerX - radius * 0.96, pivotY - radius * 0.36);
    ctx.fillText('♯', centerX + radius * 0.96, pivotY - radius * 0.36);
    ctx.restore();

    // 3) 상단 정음 LED 램프 & 파동 링
    const ledY = Math.max(16, pivotY - radius - 26);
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

    // 4) 아날로그 물리 스프링 바늘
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

    // 하단 금속 피벗 허브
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
      ctx.fillText('아날로그 위상 튜너 대기 중', centerX, pivotY - radius * 0.34);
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

    // 1) 격자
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
      this.currentNormX += (this.targetNormX - this.currentNormX) * 0.55;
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
