/**
 * 휴대폰 기타 튜너 메인 앱 컨트롤러
 * - 자동/수동 줄 추적, 연속 안정 정음 판정(Lock), '띵!' 효과음 & 진동
 * - 테이블 거치 화면 꺼짐 방지(Screen Wake Lock API) 및 PWA 서비스 워커 등록
 */

import { GUITAR_STRINGS, analyzeGuitarPitch, ensurePitchEngine, A4_FREQ } from './pitch-detector.js?v=20261226_7';
import { PitchStabilizer } from './pitch-stabilizer.js?v=20261226_7';
import { TunerAudioEngine } from './audio-engine.js?v=20261226_7';
import { TunerPitchCanvas } from './tuner-canvas.js?v=20261226_7';
import { renderHeadstockSVG, renderChromaticWheelHTML } from './headstock-svg.js?v=20261226_7';

const state = {
  mode: 'acoustic',      // 'acoustic' | 'electric' | 'chromatic'
  autoString: true,
  selectedString: 6,     // 기본 6번줄 E2
  soundEnabled: true,
  vibrateEnabled: true,
  tunedStrings: new Set(),
  inTuneStreakFrames: 0,
  lockedForCurrentPluck: false,
  lastLockedKey: '',
  lastLockedAt: 0,
  lastDetectedAt: 0,
  wakeLock: null,
};

const audio = new TunerAudioEngine();
const stabilizer = new PitchStabilizer();
let pitchCanvas = null;

// DOM 참조
const el = {
  micBadge: document.getElementById('micBadge'),
  tuningSubLabel: document.getElementById('tuningSubLabel'),
  btnSound: document.getElementById('btnSound'),
  btnVibrate: document.getElementById('btnVibrate'),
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
  // 화면 렌더링(rAF)과 분리된 35ms 고정 주기로 오디오 DSP 판정 구동
  setInterval(runDspTick, 35);
  requestAnimationFrame(renderLoop);
}

function renderCurrentStage() {
  if (state.mode === 'chromatic') {
    el.guitarStage.classList.add('is-hidden');
    el.chromaticStage.classList.remove('is-hidden');
    el.autoSwitchWrap.classList.add('is-hidden');
    el.tuningSubLabel.textContent = '크로매틱 12반음 · A4 440Hz';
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
        ? '일렉 6현 표준 · 언플러그드 고감도 · v7'
        : '기타 6현 표준 · EADGBE · v7';
    el.headstockArt.innerHTML = renderHeadstockSVG(state.mode);
    updateStringSelectionUI();
  }
}

function bindChromaticButtons() {
  el.chromaticStage.querySelectorAll('.chromatic-note-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.noteIndex);
      // C4(MIDI 60) ~ B4(MIDI 71) 기준음 재생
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
    await audio.startMicrophone();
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
    // 저전력 모드 등 예외 무시
  }
}

function bindEvents() {
  el.btnStartMic.addEventListener('click', () => activateMicrophone());

  // 화면 어디든 첫 터치 시 오디오 컨텍스트 잠금 해제
  document.body.addEventListener('pointerdown', () => {
    if (audio.isListening) {
      audio.ensureContext();
    }
  }, { passive: true });

  // 자동(AUTO) 스위치
  el.chkAuto.addEventListener('change', () => {
    state.autoString = el.chkAuto.checked;
    state.inTuneStreakFrames = 0;
    stabilizer.clearPitchWindow();
  });

  // 6개 줄 원형 버튼 (D·A·E / G·B·E): 터치 시 수동 선택 + 실제 기타 기준음 재생
  el.stringBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const num = Number(btn.dataset.string);
      state.selectedString = num;
      state.autoString = false;
      el.chkAuto.checked = false;
      state.inTuneStreakFrames = 0;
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

  // 모드 전환 (통기타 / 일렉기타 / 크로매틱)
  el.modeTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const nextMode = tab.dataset.mode;
      if (nextMode === state.mode) return;
      state.mode = nextMode;
      audio.setMode(nextMode);
      el.modeTabs.forEach((t) => t.classList.toggle('is-active', t === tab));
      state.inTuneStreakFrames = 0;
      stabilizer.reset();
      renderCurrentStage();
    });
  });

  // 사운드 & 진동 토글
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

  // 6줄 완료 초기화
  el.btnResetTuned.addEventListener('click', () => {
    state.tunedStrings.clear();
    el.completeToast.classList.add('is-hidden');
    updateStringSelectionUI(false);
  });

  // 가이드 모달
  el.btnGuide.addEventListener('click', () => el.guideModal.classList.remove('is-hidden'));
  el.btnCloseGuide.addEventListener('click', () => closeGuide());
  el.btnConfirmGuide.addEventListener('click', () => {
    closeGuide();
    if (!audio.isListening) activateMicrophone();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && audio.isListening) {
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

function runDspTick() {
  if (!audio.isListening) return;
  const now = performance.now();
  const frame = audio.readTimeDomainBuffer();
  if (!frame) return;
  const rawReading = analyzeGuitarPitch(frame.buffer, frame.sampleRate, {
    mode: state.mode,
    autoString: state.autoString,
    lockedStringNumber: state.selectedString,
  });
  const reading = stabilizer.process(rawReading, now, {
    mode: state.mode,
    autoString: state.autoString,
    lockedStringNumber: state.selectedString,
  });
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
    state.inTuneStreakFrames = Math.max(0, state.inTuneStreakFrames - 1);
    if (state.inTuneStreakFrames === 0) {
      state.lockedForCurrentPluck = false;
    }
    // 1.1초 이상 소리가 멈추면 하단 주파수 문구도 굳어있지 않고 깔끔히 대기 안내로 복귀
    if (state.lastDetectedAt > 0 && now - state.lastDetectedAt > 1100) {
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
      state.inTuneStreakFrames = 0;
      state.lockedForCurrentPluck = false;
    }
    el.freqDisplay.textContent = `${str.number}번줄 · ${reading.frequency.toFixed(1)} Hz`;
  }

  // 정음(±3.5c) 범위 안에 머물면 부드럽게 체크마크(✓) 확정, 벗어나면 즉시 숫자로 복귀
  if (reading.inTune) {
    state.inTuneStreakFrames = Math.min(12, state.inTuneStreakFrames + 1);
  } else if (Math.abs(reading.cents) <= 5.2) {
    state.inTuneStreakFrames = Math.max(0, state.inTuneStreakFrames - 2);
  } else {
    state.inTuneStreakFrames = 0;
    state.lockedForCurrentPluck = false;
  }

  const isLockedNow = reading.inTune && (state.inTuneStreakFrames >= 6 || state.lockedForCurrentPluck);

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
    navigator.serviceWorker
      .register('./sw.js?v=7')
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }
}

init();
