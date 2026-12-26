/**
 * 상단 실시간 튜닝 게이지 캔버스 렌더러 (60fps)
 * - 다크 미세 격자 + 좌/우 ♭·♯ + 중앙 수직 타겟선
 * - 좌우 부드럽게 이동하는 원형 숫자 버블(-25 ~ +25)
 * - 아래로 실시간 흘러내리는 음정 궤적(꼬리선)
 * - 버블 옆 한글 직관 코칭('음조 올리기(조임)' / '음조 낮추기(풀림)')
 * - 정음 도달 시 초록 체크(✓) + 에메랄드 파동 링 애니메이션
 */

export class TunerPitchCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.width = 360;
    this.height = 210;

    // 스무딩 상태
    this.active = false;
    this.currentNormX = 0; // -1.0 (좌측 끝) ~ +1.0 (우측 끝)
    this.targetNormX = 0;
    this.displayValue = 0;
    this.inTune = false;
    this.lockedSuccess = false;
    this.coachingText = '';
    this.lastSignalTime = 0;

    // 아래로 흐르는 꼬리선 이력 [{ xNorm, time, inTune }]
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

  /**
   * 센트(-120c ~ +120c)를 화면 가로 정규 좌표(-1 ~ +1)로 부드럽게 매핑
   */
  centsToNormX(cents) {
    const scaled = cents / 52;
    return Math.tanh(scaled * 1.15);
  }

  pushReading(reading, lockedSuccess = false) {
    const now = performance.now();
    if (!reading || !reading.detected) {
      // 1.1초 이상 신호가 없을 때만 대기 상태로 서서히 복귀 (타현 사이 흔들림 방지)
      if (now - this.lastSignalTime > 1100) {
        this.active = false;
        this.lockedSuccess = false;
      }
      return;
    }

    this.lastSignalTime = now;
    this.active = true;
    // 정음(inTune) 구간에서는 중앙 수직선(0)에 자석처럼 착 붙도록 고정
    this.targetNormX = (reading.inTune || lockedSuccess) ? 0 : this.centsToNormX(reading.cents);
    this.displayValue = reading.displayValue;
    this.inTune = reading.inTune;
    this.lockedSuccess = lockedSuccess;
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

    // 1) 미세 스튜디오 격자 그리기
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
    const isGreen = this.active && (this.inTune || this.lockedSuccess);
    ctx.save();
    if (isGreen) {
      ctx.shadowColor = '#16e06f';
      ctx.shadowBlur = 14;
      ctx.strokeStyle = '#18e874';
      ctx.lineWidth = 2.4;
    } else {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.lineWidth = 1.5;
    }
    ctx.beginPath();
    ctx.moveTo(centerX, 10);
    ctx.lineTo(centerX, h - 12);
    ctx.stroke();
    ctx.restore();

    // 4) 유압식 관성 스무딩 및 꼬리선 샘플 기록
    if (this.active) {
      if (isGreen) {
        // 정음(초록 체크) 도달 시 중앙 수직선에 빠르게 안착해 파동 링과 1:1 정중앙 일치
        this.currentNormX += (0 - this.currentNormX) * 0.42;
        if (Math.abs(this.currentNormX) < 0.015) this.currentNormX = 0;
      } else {
        const diffX = Math.abs(this.targetNormX - this.currentNormX);
        const lerpRate = diffX > 0.35 ? 0.28 : diffX > 0.15 ? 0.15 : 0.095;
        this.currentNormX += (this.targetNormX - this.currentNormX) * lerpRate;
      }
      this.trail.unshift({
        x: centerX + this.currentNormX * maxOffsetX,
        time: now,
        green: isGreen,
      });
    } else {
      this.currentNormX += (0 - this.currentNormX) * 0.08;
    }

    // 1.35초 지난 꼬리선 포인트 정리
    const trailDuration = 1350;
    while (this.trail.length > 0 && now - this.trail[this.trail.length - 1].time > trailDuration) {
      this.trail.pop();
    }

    // 5) 아래로 흐르는 실시간 음정 궤적(꼬리선) 렌더링
    if (this.trail.length > 1) {
      this.drawPitchTrail(ctx, bubbleY, h - 16, now, trailDuration);
    }

    // 6) 정음 완료 시 에메랄드 파동 링 (버블 실제 중심과 일치)
    const bubbleX = isGreen ? centerX : centerX + this.currentNormX * maxOffsetX;
    if (this.rippleAlpha > 0.02) {
      ctx.save();
      ctx.strokeStyle = `rgba(24, 232, 116, ${this.rippleAlpha.toFixed(3)})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(centerX, bubbleY, this.rippleRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      this.rippleRadius += 1.35;
      this.rippleAlpha *= 0.92;
    }

    // 7) 중앙/이동 원형 버블 & 옆 한글 코칭 텍스트
    this.drawBubbleAndCoaching(ctx, bubbleX, bubbleY, centerX, isGreen, now);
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

  drawBubbleAndCoaching(ctx, x, y, centerX, isGreen, now) {
    const radius = 21;
    ctx.save();

    if (!this.active) {
      // 대기 상태: 은은하게 숨 쉬는 중앙 화이트 원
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
    let mainColor = '#ff5a52'; // 많이 벗어남 (코랄 레드)
    if (isGreen) {
      mainColor = '#18e874'; // 정음 (에메랄드 그린)
    } else if (absVal <= 5) {
      mainColor = '#ffb545'; // 근접 (앰버 골드)
    }

    // 원형 버블 배경 & 발광 테두리
    ctx.shadowColor = mainColor;
    ctx.shadowBlur = isGreen ? 18 : 10;
    ctx.fillStyle = isGreen ? '#16d96b' : 'rgba(20, 22, 27, 0.92)';
    ctx.strokeStyle = mainColor;
    ctx.lineWidth = 2.4;

    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.shadowBlur = 0;

    if (isGreen) {
      // 정음 체크마크(✓)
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
      // 숫자 표시 (-18, +24 등)
      const label = this.displayValue > 0 ? `+${this.displayValue}` : `${this.displayValue === 0 ? (this.currentNormX < 0 ? '-1' : '+1') : this.displayValue}`;
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y + 0.5);

      // 버블 옆 한글 코칭 문구 (화면 밖 잘림 방지 자동 좌/우 배치)
      if (this.coachingText) {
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
