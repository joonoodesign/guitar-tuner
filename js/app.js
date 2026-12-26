/**
 * 휴대폰 기타 튜너 메인 앱 컨트롤러 (v8)
 * - AudioWorklet(10.6ms 슬라이딩 MPM) + 센트 도메인 One-Euro Filter 직결
 * - 시간 기반 정음 확정(180ms 안정 유지 시 체크마크 + '띵!' + 진동)
 * - 서비스 워커 업데이트 시 자동 리로드(controllerchange)로 모바일 구버전 고착 차단
 */

import {
  GUITAR_STRINGS,
  analyzeGuitarPitch,
  formatPitchReading,
  ensurePitchEngine,
  A4_FREQ,
} from './pitch-detector.js?v=20261226_10';
import { PitchStabilizer } from './pitch-stabilizer.js?v=20261226_10';
import { TunerAudioEngine } from './audio-engine.js?v=20261226_10';
import { TunerPitchCanvas } from './tuner-canvas.js?v=20261226_10';
import { renderHeadstockSVG, renderChromaticWheelHTML } from './headstock-svg.js?v=20261226_10';

const APP_VERSION = 'v10';

const state = {
  mode: 'acoustic',
  displayStyle: 'analog',
  autoString: true,
  selectedString: 6,
  soundEnabled: true,
  vibrateEnabled: true,
  tunedStrings: new Set(),
  inTuneSince: 0,
  lockedForCurrentPluck: false,
  lastLockedKey: '',
  lastLockedAt: 0,
  lastDetectedAt: 0,
  wakeLock: null,
};

const audio = new TunerAudioEngine();
const stabilizer = new PitchStabilizer();
let pitchCanvas = null;

const el = {
  micBadge: document.getElementById('micBadge'),
  tuningSubLabel: document.getElementById('tuningSubLabel'),
  btnSound: document.getElementById('btnSound'),
  btnVibrate: document.getElementById('btnVibrate'),
  btnStyleToggle: document.getElementById('btnStyleToggle'),
  btnGuide: document.getElementById('btnGuide'),
  chkAuto: document.getElementById('chkAuto'),
  autoSwitchWrap: document.getElementById('autoSwitchWrap'),
  modeTabs: document.querySelectorAll('.mode-tab'),
  canvas: document.getElementById('pitchCanvas'),
  btnStartMic: document.getElementById('btnStartMic'),
  micStartText: document.getElementById('micStartText'),
  targetNoteDisplay: document.getElementById('targetNoteDisplay'),
  noteMain: document.getElementById('noteMain'),
  noteSup: document.getElementById('noteSup'),
  freqDisplay: document.getElementById('freqDisplay'),
  guitarStage: document.getElementById('guitarStage'),
  headstockArt: document.getElementById('headstockArt'),
  chromaticStage: document.getElementById('chromaticStage'),
  stringBtns: document.querySelectorAll('.string-btn'),
  completeToast: document.getElementById('completeToast'),
  btnResetTuned: document.getElementById('btnResetTuned'),
  guideModal: document.getElementById('guideModal'),
  btnCloseGuide: document.getElementById('btnCloseGuide'),
  btnConfirmGuide: document.getElementById('btnConfirmGuide'),
};

function init() {
  ensurePitchEngine();
  pitchCanvas = new TunerPitchCanvas(el.canvas);
  renderCurrentStage();
  updateStringSelectionUI();
  bindEvents();
  checkInitialTutorial();
  tryAutoStartIfPermitted();
  registerServiceWorker();
  // AudioWorklet 미지원 브라우저 전용 폴백 타이머 (Worklet 활성 시 즉시 리턴)
  setInterval(runFallbackDspTick, 25);
  requestAnimationFrame(renderLoop);
}

function renderCurrentStage() {
  if (state.mode === 'chromatic') {
    el.guitarStage.classList.add('is-hidden');
    el.chromaticStage.classList.remove('is-hidden');
    el.autoSwitchWrap.classList.add('is-hidden');
    el.tuningSubLabel.textContent = `크로매틱 12반음 · A4 440Hz · ${APP_VERSION}`;
    el.noteMain.textContent = 'A';
    el.noteSup.textContent = '4';
    el.targetNoteDisplay.classList.remove('is-tuned');
    el.chromaticStage.innerHTML = renderChromaticWheelHTML(-1);
    bindChromaticButtons();
  } else {
    el.chromaticStage.classList.add('is-hidden');
    el.guitarStage.classList.remove('is-hidden');
    el.autoSwitchWrap.classList.remove('is-hidden');
    el.tuningSubLabel.textContent =
      state.mode === 'electric'
        ? `일렉 6현 표준 · 언플러그드 고감도 · ${APP_VERSION}`
        : `기타 6현 표준 · EADGBE · ${APP_VERSION}`;
    el.headstockArt.innerHTML = renderHeadstockSVG(state.mode);
    updateStringSelectionUI();
  }
}

function bindChromaticButtons() {
  el.chromaticStage.querySelectorAll('.chromatic-note-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.noteIndex);
      const midi = 60 + idx;
      const freq = A4_FREQ * Math.pow(2, (midi - 69) / 12);
      audio.playStringReference(freq, 1.8);
      el.chromaticStage.querySelectorAll('.chromatic-note-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
  });
}

function updateStringSelectionUI(activeLocking = false) {
  const strObj = GUITAR_STRINGS.find((s) => s.number === state.selectedString) || GUITAR_STRINGS[0];

  if (state.mode !== 'chromatic') {
    el.noteMain.textContent = strObj.displayNote;
    el.noteSup.textContent = strObj.displaySub;
    el.targetNoteDisplay.classList.toggle('is-tuned', activeLocking);
  }

  el.stringBtns.forEach((btn) => {
    const num = Number(btn.dataset.string);
    btn.classList.toggle('is-selected', num === state.selectedString);
    btn.classList.toggle('is-tuned', state.tunedStrings.has(num));
    btn.classList.toggle('is-locking', activeLocking && num === state.selectedString);
  });

  el.headstockArt.querySelectorAll('.svg-string-group').forEach((grp) => {
    const num = Number(grp.dataset.string);
    grp.classList.toggle('is-active', num === state.selectedString);
    grp.classList.toggle('is-tuned', state.tunedStrings.has(num));
  });
}

async function activateMicrophone() {
  try {
    await audio.startMicrophone(handleWorkletPitch);
    el.btnStartMic.classList.add('is-hidden');
    el.micBadge.textContent = 'LIVE';
    el.micBadge.classList.add('is-live');
    el.freqDisplay.textContent = '줄을 튕겨 주세요';
    requestWakeLock();
  } catch (err) {
    el.btnStartMic.classList.remove('is-hidden');
    el.micStartText.textContent = '마이크 권한을 허용해 주세요 (다시 터치)';
    el.micBadge.textContent = '권한필요';
    console.warn('마이크 활성화 안내:', err);
  }
}

async function tryAutoStartIfPermitted() {
  if (!navigator.permissions || !navigator.permissions.query) return;
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    if (status.state === 'granted') {
      activateMicrophone();
    }
  } catch (_) {
    // iOS Safari 등 permissions.query 미지원 브라우저는 첫 터치로 시작
  }
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    if (!state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
      });
    }
  } catch (_) {
    // ignore
  }
}

function bindEvents() {
  el.btnStartMic.addEventListener('click', () => activateMicrophone());

  document.body.addEventListener('pointerdown', () => {
    if (audio.isListening) {
      audio.ensureContext();
    }
  }, { passive: true });

  el.chkAuto.addEventListener('change', () => {
    state.autoString = el.chkAuto.checked;
    state.inTuneSince = 0;
    audio.setTargetString(state.autoString ? 0 : state.selectedString);
    stabilizer.clearPitchWindow();
  });

  if (el.btnStyleToggle) {
    el.btnStyleToggle.addEventListener('click', () => {
      state.displayStyle = state.displayStyle === 'analog' ? 'bubble' : 'analog';
      pitchCanvas.setDisplayStyle(state.displayStyle);
      el.btnStyleToggle.textContent = state.displayStyle === 'analog' ? '바늘' : '버블';
      el.btnStyleToggle.classList.toggle('is-on', state.displayStyle === 'analog');
    });
  }

  el.stringBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const num = Number(btn.dataset.string);
      state.selectedString = num;
      state.autoString = false;
      el.chkAuto.checked = false;
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
      audio.setTargetString(num);
      stabilizer.setManualString(num);
      updateStringSelectionUI(false);

      const strObj = GUITAR_STRINGS.find((s) => s.number === num);
      if (strObj) {
        audio.playStringReference(strObj.freq);
        el.freqDisplay.textContent = `${num}번줄 기준음 ${strObj.freq.toFixed(1)} Hz`;
      }
      if (!audio.isListening) {
        activateMicrophone();
      }
    });
  });

  el.modeTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const nextMode = tab.dataset.mode;
      if (nextMode === state.mode) return;
      state.mode = nextMode;
      audio.setMode(nextMode);
      el.modeTabs.forEach((t) => t.classList.toggle('is-active', t === tab));
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
      stabilizer.reset();
      renderCurrentStage();
    });
  });

  el.btnSound.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    audio.setSoundEnabled(state.soundEnabled);
    el.btnSound.classList.toggle('is-on', state.soundEnabled);
  });

  el.btnVibrate.addEventListener('click', () => {
    state.vibrateEnabled = !state.vibrateEnabled;
    el.btnVibrate.classList.toggle('is-on', state.vibrateEnabled);
    if (state.vibrateEnabled && navigator.vibrate) {
      navigator.vibrate(25);
    }
  });

  el.btnResetTuned.addEventListener('click', () => {
    state.tunedStrings.clear();
    el.completeToast.classList.add('is-hidden');
    updateStringSelectionUI(false);
  });

  el.btnGuide.addEventListener('click', () => el.guideModal.classList.remove('is-hidden'));
  el.btnCloseGuide.addEventListener('click', () => closeGuide());
  el.btnConfirmGuide.addEventListener('click', () => {
    closeGuide();
    if (!audio.isListening) activateMicrophone();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && audio.isListening) {
      audio.ensureContext();
      requestWakeLock();
    }
  });
}

function closeGuide() {
  el.guideModal.classList.add('is-hidden');
  try {
    localStorage.setItem('joonoo_guitar_tuner_seen_guide', '1');
  } catch (_) {
    // ignore
  }
}

function checkInitialTutorial() {
  try {
    if (!localStorage.getItem('joonoo_guitar_tuner_seen_guide')) {
      el.guideModal.classList.remove('is-hidden');
    }
  } catch (_) {
    // ignore
  }
}

function handleWorkletPitch(rawPitch) {
  if (!audio.isListening) return;
  const now = performance.now();
  // 완료 차임벨('띵!') 재생 직후 260ms 역유입 구간은 기존 상태 유지
  if (audio.isChimeActive(now)) return;

  const opts = {
    mode: state.mode,
    autoString: state.autoString,
    lockedStringNumber: state.selectedString,
  };
  const formatted = formatPitchReading(rawPitch, opts);
  const reading = stabilizer.process(formatted, now, opts);
  handlePitchReading(reading, now);
  if (document.hidden) {
    pitchCanvas.render(now);
  }
}

function runFallbackDspTick() {
  if (!audio.isListening || audio.useWorklet) return;
  const now = performance.now();
  if (audio.isChimeActive(now)) return;

  const frame = audio.readTimeDomainBuffer();
  if (!frame) return;
  const opts = {
    mode: state.mode,
    autoString: state.autoString,
    lockedStringNumber: state.selectedString,
  };
  const rawReading = analyzeGuitarPitch(frame.buffer, frame.sampleRate, opts);
  const reading = stabilizer.process(rawReading, now, opts);
  handlePitchReading(reading, now);
  if (document.hidden) {
    pitchCanvas.render(now);
  }
}

function renderLoop(now) {
  pitchCanvas.render(now);
  requestAnimationFrame(renderLoop);
}

function handlePitchReading(reading, now) {
  if (!reading.detected) {
    if (state.lastDetectedAt > 0 && now - state.lastDetectedAt > 450) {
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
    }
    if (state.lastDetectedAt > 0 && now - state.lastDetectedAt > 650) {
      state.lastDetectedAt = 0;
      el.freqDisplay.textContent = '줄을 튕겨 주세요';
      el.targetNoteDisplay.classList.remove('is-tuned');
      if (state.mode !== 'chromatic') {
        updateStringSelectionUI(false);
      }
    }
    pitchCanvas.pushReading(reading, false);
    return;
  }

  state.lastDetectedAt = now;

  let currentKey = '';
  if (state.mode === 'chromatic') {
    const chr = reading.chromatic;
    currentKey = `${chr.noteName}${chr.octave}`;
    el.noteMain.textContent = chr.noteName;
    el.noteSup.textContent = `${chr.octave}`;
    el.freqDisplay.textContent = `${reading.frequency.toFixed(1)} Hz`;

    el.chromaticStage.querySelectorAll('.chromatic-note-btn').forEach((btn) => {
      btn.classList.toggle('is-active', Number(btn.dataset.noteIndex) === chr.noteIndex);
    });
  } else {
    const str = reading.stringInfo;
    currentKey = str.id;
    if (state.autoString && state.selectedString !== str.number) {
      state.selectedString = str.number;
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
    }
    el.freqDisplay.textContent = `${str.number}번줄 · ${reading.frequency.toFixed(1)} Hz`;
  }

  // 시간 기반 정음 확정: ±2.5c 안에 280ms 이상 steady하게 머물 때만 체크 확정 (스쳐 지나갈 때 0 붙음 방지)
  if (reading.inTune) {
    if (state.inTuneSince === 0) {
      state.inTuneSince = now;
    }
  } else {
    state.inTuneSince = 0;
    state.lockedForCurrentPluck = false;
  }

  const heldMs = state.inTuneSince > 0 ? now - state.inTuneSince : 0;
  const isLockedNow = reading.inTune && (heldMs >= 280 || state.lockedForCurrentPluck);

  if (isLockedNow && (!state.lockedForCurrentPluck || currentKey !== state.lastLockedKey || now - state.lastLockedAt > 2400)) {
    state.lockedForCurrentPluck = true;
    state.lastLockedKey = currentKey;
    state.lastLockedAt = now;
    pitchCanvas.triggerSuccessRipple();
    audio.playInTuneChime();

    if (state.vibrateEnabled && navigator.vibrate) {
      navigator.vibrate([35, 40, 55]);
    }

    if (state.mode !== 'chromatic' && reading.stringInfo) {
      state.tunedStrings.add(reading.stringInfo.number);
      if (state.tunedStrings.size === 6) {
        el.completeToast.classList.remove('is-hidden');
      }
    }
  }

  if (state.mode === 'chromatic') {
    el.targetNoteDisplay.classList.toggle('is-tuned', isLockedNow);
  } else {
    updateStringSelectionUI(isLockedNow);
  }

  pitchCanvas.pushReading(reading, isLockedNow);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker
      .register('./sw.js?v=10')
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }
}

init();
