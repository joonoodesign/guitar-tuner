/**
 * 게인 슬라이더 · 실시간 소음/신호(SNR·명확도) 레벨 바 · 버블 게이지 렌더러 · 가이드 모달 · 서비스워커 UI 보조 모듈 (v12)
 * - app.js 및 tuner-canvas.js 모듈 분할(전 파일 500줄 미만 SRP 엄수) 전담
 */

const GAIN_STORAGE_KEY = 'joonoo_guitar_tuner_user_gain';
const GUIDE_STORAGE_KEY = 'joonoo_guitar_tuner_seen_guide';

export function loadInitialUserGain() {
  try {
    const saved = parseFloat(localStorage.getItem(GAIN_STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= 0.3 && saved <= 3.0) {
      return Math.round(saved * 10) / 10;
    }
  } catch (_) {
    // ignore
  }
  return 1.0;
}

export function saveUserGain(val) {
  try {
    localStorage.setItem(GAIN_STORAGE_KEY, val.toFixed(1));
  } catch (_) {
    // ignore
  }
}

export function formatDeltaHzLabel(deltaHz, isLockedNow) {
  if (!Number.isFinite(deltaHz)) return '';
  if (isLockedNow || Math.abs(deltaHz) < 0.05) {
    return ' · Δ0.0Hz 정음';
  }
  const sign = deltaHz > 0 ? '+' : '';
  return ` · Δ${sign}${deltaHz.toFixed(1)}Hz`;
}

export class LevelMeterController {
  constructor(elements) {
    this.fillEl = elements.levelFillBar;
    this.floorEl = elements.levelFloorBar;
    this.statusEl = elements.levelStatusText;
    this.lastUiAt = 0;
    this.clipHoldUntil = 0;
    this.unclearHoldUntil = 0;
  }

  update(reading, now) {
    if (!this.fillEl || now - this.lastUiAt < 45) return;
    this.lastUiAt = now;

    if (reading && reading.isClipped) {
      this.clipHoldUntil = now + 450;
    }
    if (reading && reading.isUnclear) {
      this.unclearHoldUntil = now + 260;
    }

    const isClip = now < this.clipHoldUntil;
    const isUnclear = !isClip && !(reading && reading.detected) && now < this.unclearHoldUntil;
    const meter = reading && typeof reading.meterLevel === 'number' ? reading.meterLevel : 0;
    const floor = reading && typeof reading.noiseFloorNorm === 'number' ? reading.noiseFloorNorm : 0.12;
    const snrDb = reading && typeof reading.snrDb === 'number' ? reading.snrDb : 0;

    const fillPct = Math.round(Math.max(2, Math.min(100, meter * 100)));
    const floorPct = Math.round(Math.max(4, Math.min(86, floor * 100)));

    this.fillEl.style.width = `${fillPct}%`;
    if (this.floorEl) this.floorEl.style.left = `${floorPct}%`;

    this.fillEl.classList.toggle('is-clip', isClip);
    this.fillEl.classList.toggle('is-low', !isClip && (isUnclear || Boolean(reading && reading.detected && snrDb < 8.5)));

    if (!this.statusEl) return;
    this.statusEl.classList.remove('is-good', 'is-low', 'is-clip');

    if (isClip) {
      this.statusEl.textContent = '과다!';
      this.statusEl.classList.add('is-clip');
    } else if (reading && reading.detected) {
      if (snrDb >= 8.5) {
        this.statusEl.textContent = '적정';
        this.statusEl.classList.add('is-good');
      } else {
        this.statusEl.textContent = '약함';
        this.statusEl.classList.add('is-low');
      }
    } else if (isUnclear) {
      this.statusEl.textContent = '소음차단';
      this.statusEl.classList.add('is-low');
    } else {
      this.statusEl.textContent = floor > 0.48 ? '소음↑' : '대기';
    }
  }
}

/**
 * 버블 모드 캔버스 프레임 렌더러 (3.2초 스마트 홀드 · dt 프레임레이트 독립 보간 · 코칭/대기 안내 지원)
 */
export function drawBubbleGaugeFrame(gauge, now, dt = 0.016) {
  const ctx = gauge.ctx;
  const w = gauge.width;
  const h = gauge.height;
  const centerX = w * 0.5;
  const bubbleY = Math.round(h * 0.34);
  const maxOffsetX = Math.min(w * 0.39, 155);
  const isVisible = gauge.active || gauge.isHolding;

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

  const showCheck = isVisible && gauge.lockedSuccess;
  const nearZero = isVisible && gauge.inTune;

  ctx.save();
  ctx.strokeStyle = showCheck ? '#18e874' : nearZero ? 'rgba(24, 232, 116, 0.65)' : 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = showCheck ? 2.4 : 1.6;
  ctx.beginPath();
  ctx.moveTo(centerX, 10);
  ctx.lineTo(centerX, h - 12);
  ctx.stroke();
  ctx.restore();

  if (gauge.active) {
    const tau = 0.055 / (1 + 1.4 * gauge.trendRatio);
    const rate = 1.0 - Math.exp(-dt / Math.max(0.012, tau));
    gauge.currentNormX += (gauge.targetNormX - gauge.currentNormX) * rate;
    gauge.trail.unshift({ x: centerX + gauge.currentNormX * maxOffsetX, time: now, green: showCheck || nearZero });
  } else if (!gauge.isHolding) {
    const idleRate = 1.0 - Math.exp(-dt / 0.11);
    gauge.currentNormX += (0 - gauge.currentNormX) * idleRate;
  }

  const trailDuration = 1200;
  while (gauge.trail.length > 0 && now - gauge.trail[gauge.trail.length - 1].time > trailDuration) {
    gauge.trail.pop();
  }

  if (gauge.trail.length > 1) {
    const spanY = (h - 16) - bubbleY;
    ctx.save();
    ctx.lineCap = 'round';
    for (let i = 0; i < gauge.trail.length - 1; i++) {
      const p0 = gauge.trail[i];
      const p1 = gauge.trail[i + 1];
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

  const bubbleX = centerX + gauge.currentNormX * maxOffsetX;
  const radius = 21;
  ctx.save();
  if (!isVisible) {
    ctx.strokeStyle = 'rgba(255,255,255,0.40)';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(centerX, bubbleY, 18, 0, Math.PI * 2);
    ctx.stroke();
    ctx.font = '500 12.5px "Pretendard", -apple-system, BlinkMacSystemFont, "Malgun Gothic", sans-serif';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.48)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('기타 음색 전용 · 줄을 튕겨 주세요', centerX, h * 0.66);
    ctx.restore();
    return;
  }

  ctx.globalAlpha = gauge.isHolding && !gauge.active ? 0.76 : 1.0;
  const color = (showCheck || nearZero) ? '#18e874' : Math.abs(gauge.stableDisplayValue) <= 8 ? '#ffb545' : '#ff5a52';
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
    const clamped = Math.max(-299, Math.min(299, gauge.stableDisplayValue));
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(clamped > 0 ? `+${clamped}` : `${clamped}`, bubbleX, bubbleY + 0.5);
  }
  if (gauge.coachingText) {
    const subTxt = (!gauge.active && gauge.isHolding && !showCheck)
      ? `${gauge.coachingText} · 유지`
      : gauge.coachingText;
    ctx.font = '600 12.5px "Pretendard", -apple-system, BlinkMacSystemFont, "Malgun Gothic", sans-serif';
    ctx.fillStyle = showCheck ? '#18e874' : 'rgba(255, 255, 255, 0.86)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(subTxt, centerX, h * 0.68);
  }
  ctx.restore();
}

export function initGuideModal({ guideModal, btnGuide, btnCloseGuide, btnConfirmGuide, onConfirm }) {
  const close = () => {
    guideModal.classList.add('is-hidden');
    try {
      localStorage.setItem(GUIDE_STORAGE_KEY, '1');
    } catch (_) {
      // ignore
    }
  };

  try {
    if (!localStorage.getItem(GUIDE_STORAGE_KEY)) {
      guideModal.classList.remove('is-hidden');
    }
  } catch (_) {
    // ignore
  }

  btnGuide.addEventListener('click', () => guideModal.classList.remove('is-hidden'));
  btnCloseGuide.addEventListener('click', close);
  btnConfirmGuide.addEventListener('click', () => {
    close();
    if (onConfirm) onConfirm();
  });
}

export function registerPwaServiceWorker(swUrl = './sw.js?v=20261226_12') {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker
      .register(swUrl)
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }
}
