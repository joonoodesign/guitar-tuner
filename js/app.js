/**
 * 휴대폰 기타 튜너 메인 앱 컨트롤러 (v12)
 * - AudioWorklet(기타 고유 배음 빗살 판별 + 고음현 235Hz 듀얼밴드 + MPM + 광역 위상비교) 연동
 * - 3.2초 스마트 바늘 홀드(Pitch Hold)와 하단 주파수/줄 표시 동기화로 낮은 음 조절 중 바늘 시인성 극대화
 * - 모바일 통화/백그라운드 트랙 종료 복구, Autoplay suspended 감지, 기준음 스피커 역유입 가드 내장
 */

import {
  GUITAR_STRINGS,
  formatPitchReading,
  ensurePitchEngine,
  A4_FREQ,
} from './pitch-detector.js?v=20261226_12';
import { PitchStabilizer } from './pitch-stabilizer.js?v=20261226_12';
import { TunerAudioEngine } from './audio-engine.js?v=20261226_12';
import { TunerPitchCanvas, PITCH_HOLD_MS } from './tuner-canvas.js?v=20261226_12';
import { RealtimeGuitarPipeline } from './guitar-timbre.js?v=20261226_12';
import { renderHeadstockSVG, renderChromaticWheelHTML } from './headstock-svg.js?v=20261226_12';
import {
  loadInitialUserGain,
  saveUserGain,
  formatDeltaHzLabel,
  LevelMeterController,
  initGuideModal,
  registerPwaServiceWorker,
} from './ui-controls.js?v=20261226_12';

const APP_VERSION = 'v12';

const state = {
  mode: 'acoustic',
  displayStyle: 'analog',
  userGain: 1.0,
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
  lastActiveNoteKey: '',
  lastFallbackAt: 0,
  wakeLock: null,
};

const audio = new TunerAudioEngine();
const stabilizer = new PitchStabilizer();
let fallbackPipeline = null;
let pitchCanvas = null;
let levelMeter = null;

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
  btnGainReset: document.getElementById('btnGainReset'),
  gainValueText: document.getElementById('gainValueText'),
  gainSlider: document.getElementById('gainSlider'),
  levelFillBar: document.getElementById('levelFillBar'),
  levelFloorBar: document.getElementById('levelFloorBar'),
  levelStatusText: document.getElementById('levelStatusText'),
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
  levelMeter = new LevelMeterController(el);
  applyUserGain(loadInitialUserGain(), false);
  pitchCanvas = new TunerPitchCanvas(el.canvas);

  audio.onTrackEnded = () => {
    syncMicBadgeAndButton('마이크 일시중단 · 터치하여 다시 켜기', '일시정지');
  };

  renderCurrentStage();
  updateStringSelectionUI();
  bindEvents();
  initGuideModal({
    ...el,
    onConfirm: () => activateMicrophone(),
  });
  tryAutoStartIfPermitted();
  registerPwaServiceWorker('./sw.js?v=20261226_12');
  setInterval(runFallbackDspTick, 25);
  requestAnimationFrame(renderLoop);
}

function syncMicBadgeAndButton(promptText = '', fallbackBadge = '대기중') {
  const running = audio.isListening && audio.hasLiveTrack() && audio.isContextRunning();
  if (running) {
    el.btnStartMic.classList.add('is-hidden');
    el.micBadge.textContent = 'LIVE';
    el.micBadge.classList.add('is-live');
  } else {
    el.btnStartMic.classList.remove('is-hidden');
    el.micBadge.classList.remove('is-live');
    if (audio.isListening && audio.hasLiveTrack() && !audio.isContextRunning()) {
      el.micStartText.textContent = '화면을 터치하여 튜닝 시작';
      el.micBadge.textContent = '터치대기';
    } else {
      if (promptText) el.micStartText.textContent = promptText;
      el.micBadge.textContent = fallbackBadge;
    }
  }
}

function applyUserGain(val, persist = true) {
  const rounded = Math.round(Math.max(0.3, Math.min(3.0, Number(val) || 1.0)) * 10) / 10;
  state.userGain = rounded;
  audio.setUserGain(rounded);
  if (el.gainSlider) el.gainSlider.value = rounded.toFixed(1);
  if (el.gainValueText) el.gainValueText.textContent = `${rounded.toFixed(1)}x`;
  if (persist) saveUserGain(rounded);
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
    syncMicBadgeAndButton();
    if (audio.isContextRunning()) requestWakeLock();
  } catch (err) {
    syncMicBadgeAndButton('마이크 권한을 허용해 주세요 (다시 터치)', '권한필요');
    console.warn('마이크 활성화 안내:', err);
  }
}

async function tryAutoStartIfPermitted() {
  if (!navigator.permissions || !navigator.permissions.query) return;
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    if (status.state === 'granted') await activateMicrophone();
  } catch (_) {
    // ignore
  }
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    if (!state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    }
  } catch (_) {
    // ignore
  }
}

function bindEvents() {
  el.btnStartMic.addEventListener('click', () => activateMicrophone());

  document.body.addEventListener('pointerdown', async () => {
    if (audio.isListening && audio.hasLiveTrack()) {
      await audio.ensureContext();
      syncMicBadgeAndButton();
    }
  }, { passive: true });

  if (el.gainSlider) el.gainSlider.addEventListener('input', () => applyUserGain(el.gainSlider.value, true));
  if (el.btnGainReset) el.btnGainReset.addEventListener('click', () => applyUserGain(1.0, true));

  el.chkAuto.addEventListener('change', () => {
    state.autoString = el.chkAuto.checked;
    state.inTuneSince = 0;
    state.lockedForCurrentPluck = false;
    state.lastDetectedAt = 0;
    audio.setTargetString(state.autoString ? 0 : state.selectedString);
    if (fallbackPipeline) fallbackPipeline.resetLock();
    stabilizer.clearHoldState();
    pitchCanvas.reset();
    if (!audio.isReferencePlaying()) el.freqDisplay.textContent = '줄을 튕겨 주세요';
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
      state.lastDetectedAt = 0;
      audio.setTargetString(num);
      if (fallbackPipeline) fallbackPipeline.resetLock();
      stabilizer.setManualString(num);
      pitchCanvas.reset();
      updateStringSelectionUI(false);

      const strObj = GUITAR_STRINGS.find((s) => s.number === num);
      if (strObj) {
        audio.playStringReference(strObj.freq);
        el.freqDisplay.textContent = `${num}번줄 기준음 ${strObj.freq.toFixed(1)} Hz`;
      }
      if (!audio.isListening || !audio.hasLiveTrack() || !audio.isContextRunning()) {
        activateMicrophone();
      }
    });
  });

  el.modeTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const nextMode = tab.dataset.mode;
      if (nextMode === state.mode) return;
      state.mode = nextMode;
      audio.stopReferenceTone();
      audio.setTargetString(nextMode === 'chromatic' ? 0 : (state.autoString ? 0 : state.selectedString));
      audio.setMode(nextMode);
      if (fallbackPipeline) fallbackPipeline.resetLock();
      el.modeTabs.forEach((t) => t.classList.toggle('is-active', t === tab));
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
      state.lastDetectedAt = 0;
      state.lastActiveNoteKey = '';
      el.freqDisplay.textContent = '줄을 튕겨 주세요';
      stabilizer.reset();
      pitchCanvas.reset();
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
    if (state.vibrateEnabled && navigator.vibrate) navigator.vibrate(25);
  });

  el.btnResetTuned.addEventListener('click', () => {
    state.tunedStrings.clear();
    state.inTuneSince = 0;
    state.lockedForCurrentPluck = false;
    state.lastDetectedAt = 0;
    pitchCanvas.reset();
    el.completeToast.classList.add('is-hidden');
    updateStringSelectionUI(false);
  });

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible') {
      if (audio.isListening && audio.hasLiveTrack()) {
        await audio.ensureContext();
        syncMicBadgeAndButton();
        requestWakeLock();
      } else if (audio.isListening && !audio.hasLiveTrack()) {
        audio.stopMicrophone();
        syncMicBadgeAndButton('마이크 일시중단 · 터치하여 다시 켜기', '일시정지');
      }
    }
  });
}

function handleWorkletPitch(rawPitch) {
  if (!audio.isListening) return;
  const now = performance.now();
  // 차임벨 또는 자체 스피커 기준음 재생 중에는 내장 마이크 역유입으로 인한 가짜 0¢ 3.2초 유령 홀드를 원천 차단
  if (audio.isChimeActive(now) || audio.isReferencePlaying(now)) return;

  const opts = {
    mode: state.mode,
    autoString: state.autoString,
    lockedStringNumber: state.selectedString,
  };
  const formatted = formatPitchReading(rawPitch, opts);
  const reading = stabilizer.process(formatted, now, opts);
  levelMeter.update(reading, now);
  handlePitchReading(reading, now);
}

function runFallbackDspTick() {
  if (!audio.isListening || audio.useWorklet) return;
  const now = performance.now();
  if (audio.isChimeActive(now) || audio.isReferencePlaying(now)) return;

  const frame = audio.readTimeDomainBuffer();
  if (!frame) return;
  const elapsedSec = state.lastFallbackAt > 0
    ? Math.min(0.12, Math.max(0.005, (now - state.lastFallbackAt) / 1000))
    : 0.025;
  state.lastFallbackAt = now;

  const winLen = frame.buffer.length;
  if (!fallbackPipeline || fallbackPipeline.windowSize !== winLen) {
    fallbackPipeline = new RealtimeGuitarPipeline(winLen, Math.max(256, winLen >> 2));
  }
  const rawPitch = fallbackPipeline.processWindow(frame.buffer, frame.sampleRate, {
    totalGain: audio.getTotalPreampGain(state.mode),
    mode: state.mode,
    lockedStringNumber: state.autoString ? 0 : state.selectedString,
    elapsedSec,
    advanceSamples: Math.round(elapsedSec * frame.sampleRate),
  });
  const opts = {
    mode: state.mode,
    autoString: state.autoString,
    lockedStringNumber: state.selectedString,
  };
  const formatted = formatPitchReading(rawPitch, opts);
  const reading = stabilizer.process(formatted, now, opts);
  levelMeter.update(reading, now);
  handlePitchReading(reading, now);
}

function renderLoop(now) {
  pitchCanvas.render(now);
  requestAnimationFrame(renderLoop);
}

function handlePitchReading(reading, now) {
  if (!reading.detected) {
    if (state.lastDetectedAt > 0 && now - state.lastDetectedAt > 380) {
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
    }
    if (state.lastDetectedAt > 0 && now - state.lastDetectedAt > PITCH_HOLD_MS) {
      state.lastDetectedAt = 0;
      if (!audio.isReferencePlaying(now)) {
        el.freqDisplay.textContent = '줄을 튕겨 주세요';
      }
      el.targetNoteDisplay.classList.remove('is-tuned');
      if (state.mode !== 'chromatic') updateStringSelectionUI(false);
    }
    pitchCanvas.pushReading(reading, state.lockedForCurrentPluck, now);
    return;
  }

  state.lastDetectedAt = now;

  let currentKey = '';
  if (state.mode === 'chromatic') {
    const chr = reading.chromatic;
    currentKey = `${chr.noteName}${chr.octave}`;
  } else {
    const str = reading.stringInfo;
    currentKey = str.id;
    if (state.autoString && state.selectedString !== str.number) {
      state.selectedString = str.number;
      state.inTuneSince = 0;
      state.lockedForCurrentPluck = false;
    }
  }
  if (state.lastActiveNoteKey && state.lastActiveNoteKey !== currentKey) {
    state.inTuneSince = 0;
    state.lockedForCurrentPluck = false;
  }
  state.lastActiveNoteKey = currentKey;

  const refPlaying = audio.isReferencePlaying(now);
  if (reading.inTune && !refPlaying) {
    if (state.inTuneSince === 0) state.inTuneSince = now;
  } else {
    state.inTuneSince = 0;
    if (!reading.inTune) state.lockedForCurrentPluck = false;
  }

  const heldMs = state.inTuneSince > 0 ? now - state.inTuneSince : 0;
  const isLockedNow = !refPlaying && reading.inTune && (heldMs >= 280 || state.lockedForCurrentPluck);
  const deltaText = formatDeltaHzLabel(reading.deltaHz, isLockedNow);

  if (state.mode === 'chromatic') {
    const chr = reading.chromatic;
    el.noteMain.textContent = chr.noteName;
    el.noteSup.textContent = `${chr.octave}`;
    el.freqDisplay.textContent = `${reading.frequency.toFixed(1)} Hz${deltaText}`;
    el.chromaticStage.querySelectorAll('.chromatic-note-btn').forEach((btn) => {
      btn.classList.toggle('is-active', Number(btn.dataset.noteIndex) === chr.noteIndex);
    });
  } else {
    const str = reading.stringInfo;
    el.freqDisplay.textContent = `${str.number}번줄 · ${reading.frequency.toFixed(1)} Hz${deltaText}`;
  }

  if (isLockedNow && (!state.lockedForCurrentPluck || currentKey !== state.lastLockedKey || now - state.lastLockedAt > 2400)) {
    state.lockedForCurrentPluck = true;
    state.lastLockedKey = currentKey;
    state.lastLockedAt = now;
    pitchCanvas.triggerSuccessRipple();
    audio.playInTuneChime();

    if (state.vibrateEnabled && navigator.vibrate) navigator.vibrate([35, 40, 55]);

    if (state.mode !== 'chromatic' && reading.stringInfo) {
      state.tunedStrings.add(reading.stringInfo.number);
      if (state.tunedStrings.size === 6) el.completeToast.classList.remove('is-hidden');
    }
  }

  if (state.mode === 'chromatic') {
    el.targetNoteDisplay.classList.toggle('is-tuned', isLockedNow);
  } else {
    updateStringSelectionUI(isLockedNow);
  }

  pitchCanvas.pushReading(reading, isLockedNow, now);
}

init();
