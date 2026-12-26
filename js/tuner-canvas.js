/**
 * 상단 실시간 튜닝 게이지 캔버스 렌더러 (60fps, v8)
 * - One-Euro Filter가 속도 적응형 스무딩을 담당하므로 캔버스 이중 지연 제거(고속 0.65 추종)
 * - 신호 소실 타임아웃 550ms로 단축해 소리 끊김 시 깔끔히 대기 복귀
 */

export class TunerPitchCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.width = 360;
    this.height = 210;

    this.active = false;
    this.currentNormX = 0;
    this.targetNormX = 0;
    this.displayValue = 0;
    this.inTune = false;
    this.lockedSuccess = false;
    this.coachingText = '';
    this.lastSignalTime = 0;

    this.trail = [];
    this.rippleAlpha = 0;
    this.rippleRadius = 22;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.canvas);
    this.resize();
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

  centsToNormX(cents) {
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
    this.targetNormX = this.centsToNormX(reading.cents);
    this.displayValue = reading.displayValue;
    this.inTune = reading.inTune;
    this.lockedSuccess = lockedSuccess && reading.inTune;
    if (!this.inTune) {
      this.rippleAlpha = 0;
    }
    this.coachingText = reading.coachingText;
  }

  triggerSuccessRipple() {
    this.rippleAlpha = 0.95;
    this.rippleRadius = 20;
  }

  render(now = performance.now()) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const centerX = w * 0.5;
    const bubbleY = Math.round(h * 0.34);
    const maxOffsetX = Math.min(w * 0.39, 155);

    ctx.clearRect(0, 0, w, h);

    // 1) 미세 스튜디오 격자
    this.drawGrid(ctx, w, h, centerX);

    // 2) 좌우 ♭ / ♯ 기호
    ctx.save();
    ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('♭', 22, h * 0.5);
    ctx.fillText('♯', w - 22, h * 0.5);
    ctx.restore();

    // 3) 중앙 수직 타겟 라인
    const showCheck = this.active && this.lockedSuccess;
    const nearZero = this.active && this.inTune;
    ctx.save();
    if (showCheck) {
      ctx.shadowColor = '#16e06f';
      ctx.shadowBlur = 14;
      ctx.strokeStyle = '#18e874';
      ctx.lineWidth = 2.4;
    } else if (nearZero) {
      ctx.strokeStyle = 'rgba(24, 232, 116, 0.65)';
      ctx.lineWidth = 1.9;
    } else {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.lineWidth = 1.5;
    }
    ctx.beginPath();
    ctx.moveTo(centerX, 10);
    ctx.lineTo(centerX, h - 12);
    ctx.stroke();
    ctx.restore();

    // 4) 고속 추종 (One-Euro Filter와 이중 지연 방지: 0.65)
    if (this.active) {
      this.currentNormX += (this.targetNormX - this.currentNormX) * 0.65;
      this.trail.unshift({
        x: centerX + this.currentNormX * maxOffsetX,
        time: now,
        green: showCheck || nearZero,
      });
    } else {
      this.currentNormX += (0 - this.currentNormX) * 0.14;
    }

    const trailDuration = 1300;
    while (this.trail.length > 0 && now - this.trail[this.trail.length - 1].time > trailDuration) {
      this.trail.pop();
    }

    // 5) 실시간 음정 궤적(꼬리선)
    if (this.trail.length > 1) {
      this.drawPitchTrail(ctx, bubbleY, h - 16, now, trailDuration);
    }

    // 6) 원형 버블 & 정음 파동 링
    const bubbleX = centerX + this.currentNormX * maxOffsetX;
    if (this.rippleAlpha > 0.02) {
      ctx.save();
      ctx.strokeStyle = `rgba(24, 232, 116, ${this.rippleAlpha.toFixed(3)})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(bubbleX, bubbleY, this.rippleRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      this.rippleRadius += 1.35;
      this.rippleAlpha *= 0.92;
    }

    this.drawBubbleAndCoaching(ctx, bubbleX, bubbleY, centerX, showCheck, nearZero, now);
  }

  drawGrid(ctx, w, h, centerX) {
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
  }

  drawPitchTrail(ctx, startY, endY, now, duration) {
    const spanY = endY - startY;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let i = 0; i < this.trail.length - 1; i++) {
      const p0 = this.trail[i];
      const p1 = this.trail[i + 1];
      const age0 = (now - p0.time) / duration;
      const age1 = (now - p1.time) / duration;
      const y0 = startY + 20 + age0 * (spanY - 20);
      const y1 = startY + 20 + age1 * (spanY - 20);
      const alpha = Math.max(0, (1 - age1) * 0.72);

      ctx.strokeStyle = p0.green
        ? `rgba(24, 232, 116, ${alpha.toFixed(3)})`
        : `rgba(255, 118, 98, ${alpha.toFixed(3)})`;
      ctx.lineWidth = Math.max(1.2, 2.8 * (1 - age0 * 0.55));
      ctx.beginPath();
      ctx.moveTo(p0.x, y0);
      ctx.lineTo(p1.x, y1);
      ctx.stroke();
    }
    ctx.restore();
  }

  drawBubbleAndCoaching(ctx, x, y, centerX, showCheck, nearZero, now) {
    const radius = 21;
    ctx.save();

    if (!this.active) {
      const pulse = 0.48 + 0.16 * Math.sin(now * 0.0032);
      ctx.strokeStyle = `rgba(255, 255, 255, ${pulse.toFixed(3)})`;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(centerX, y, 18, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const absVal = Math.abs(this.displayValue);
    let mainColor = '#ff5a52';
    if (showCheck || nearZero) {
      mainColor = '#18e874';
    } else if (absVal <= 8) {
      mainColor = '#ffb545';
    }

    ctx.shadowColor = mainColor;
    ctx.shadowBlur = showCheck ? 18 : 10;
    ctx.fillStyle = showCheck ? '#16d96b' : 'rgba(20, 22, 27, 0.92)';
    ctx.strokeStyle = mainColor;
    ctx.lineWidth = 2.4;

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.shadowBlur = 0;

    if (showCheck) {
      ctx.strokeStyle = '#091f12';
      ctx.lineWidth = 3.2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(x - 7, y + 0.5);
      ctx.lineTo(x - 1.8, y + 6);
      ctx.lineTo(x + 8, y - 5.5);
      ctx.stroke();
    } else {
      const clampedVal = Math.max(-99, Math.min(99, this.displayValue));
      const label = clampedVal > 0 ? `+${clampedVal}` : `${clampedVal}`;
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y + 0.5);

      if (this.coachingText && !nearZero) {
        const placeOnRight = x <= centerX;
        const textX = placeOnRight ? x + radius + 10 : x - radius - 10;
        ctx.font = '600 13px "Pretendard", -apple-system, BlinkMacSystemFont, "Malgun Gothic", sans-serif';
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.textAlign = placeOnRight ? 'left' : 'right';
        ctx.fillText(this.coachingText, textX, y + 0.5);
      }
    }

    ctx.restore();
  }
}
