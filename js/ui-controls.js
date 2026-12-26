/**
 * 게인 슬라이더 · 실시간 소음/신호(SNR·명확도) 레벨 바 · 가이드 모달 · 서비스워커 UI 보조 모듈 (v11)
 * - app.js 모듈 분할(500줄 이하 SRP 엄수) 및 입력 감도·명확도 직관 피드백 전담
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
    this.fillEl.classList.toggle('is-low', !isClip && (isUnclear || Boolean(reading && reading.detected && snrDb < 9)));

    if (!this.statusEl) return;
    this.statusEl.classList.remove('is-good', 'is-low', 'is-clip');

    if (isClip) {
      this.statusEl.textContent = '과다!';
      this.statusEl.classList.add('is-clip');
    } else if (reading && reading.detected) {
      if (snrDb >= 9.5) {
        this.statusEl.textContent = '적정';
        this.statusEl.classList.add('is-good');
      } else {
        this.statusEl.textContent = '약함';
        this.statusEl.classList.add('is-low');
      }
    } else if (isUnclear) {
      this.statusEl.textContent = '불명확';
      this.statusEl.classList.add('is-low');
    } else {
      this.statusEl.textContent = floor > 0.48 ? '소음↑' : '대기';
    }
  }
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

export function registerPwaServiceWorker(swUrl = './sw.js?v=20261226_11') {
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
