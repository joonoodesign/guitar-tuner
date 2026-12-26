import assert from 'node:assert/strict';
import {
  GUITAR_STRINGS,
  detectPitchYIN,
  analyzeGuitarPitch,
  frequencyToChromatic,
  centsBetween,
} from '../js/pitch-detector.js';

const SAMPLE_RATE = 48000;
const BUFFER_SIZE = 4096;

/**
 * 실제 기타 배음 구조(기본파가 약하고 2·3·4배음이 강한 파형) 시뮬레이션 생성
 */
function generateGuitarWave(freq, sampleRate = SAMPLE_RATE, length = BUFFER_SIZE, options = {}) {
  const {
    amp = 0.25,
    harmonics = [0.45, 1.0, 0.65, 0.35, 0.15], // 6번줄 소형 마이크 특성: 2배음이 기본파보다 더 큼
    noiseLevel = 0.005,
  } = options;

  const buf = new Float32Array(length);
  let seed = 1234567;
  const nextRand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };

  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    let sample = 0;
    for (let h = 0; h < harmonics.length; h++) {
      const hFreq = freq * (h + 1);
      if (hFreq < sampleRate * 0.45) {
        sample += harmonics[h] * Math.sin(2 * Math.PI * hFreq * t + (h * 0.3));
      }
    }
    buf[i] = amp * (sample / 2.2) + noiseLevel * nextRand();
  }
  return buf;
}

console.log('🧪 [1/5] 표준 6현(EADGBE) 강한 배음 환경 피치 정확도 검증...');
for (const str of GUITAR_STRINGS) {
  const wave = generateGuitarWave(str.freq, SAMPLE_RATE, BUFFER_SIZE);
  const result = detectPitchYIN(wave, SAMPLE_RATE, { rmsGate: 0.005 });

  assert.ok(result.detected, `${str.id}(${str.freq}Hz) 피치가 감지되어야 합니다.`);
  const errCents = Math.abs(centsBetween(result.frequency, str.freq));
  assert.ok(
    errCents < 0.35,
    `${str.id} 주파수 오차가 0.35센트 미만이어야 합니다. (실측: ${result.frequency.toFixed(3)}Hz, 오차: ${errCents.toFixed(3)}c)`
  );
  console.log(`  ✓ ${str.id} (${str.displayNote}): 목표 ${str.freq.toFixed(2)}Hz → 실측 ${result.frequency.toFixed(2)}Hz (오차 ${errCents.toFixed(2)}c)`);
}

console.log('🧪 [2/5] 디튠(낮음 -18c / 높음 +24c) 한글 코칭 및 자동 줄 매칭 검증...');
{
  const target = GUITAR_STRINGS[0]; // 6번줄 E2 (82.41Hz)
  const flatFreq = target.freq * Math.pow(2, -18 / 1200);
  const sharpFreq = target.freq * Math.pow(2, 24 / 1200);

  const flatRes = analyzeGuitarPitch(generateGuitarWave(flatFreq), SAMPLE_RATE, { mode: 'acoustic', autoString: true });
  assert.equal(flatRes.stringInfo.number, 6, '자동 모드에서 6번줄 E2로 매칭되어야 합니다.');
  assert.equal(flatRes.direction, 'up', '낮은 음일 때 direction은 up(음조 올리기)이어야 합니다.');
  assert.ok(Math.abs(flatRes.cents - (-18)) < 0.6, `센트 오차 실측 검증 (-18c vs ${flatRes.cents.toFixed(2)}c)`);

  const sharpRes = analyzeGuitarPitch(generateGuitarWave(sharpFreq), SAMPLE_RATE, { mode: 'acoustic', autoString: true });
  assert.equal(sharpRes.stringInfo.number, 6);
  assert.equal(sharpRes.direction, 'down', '높은 음일 때 direction은 down(음조 낮추기)이어야 합니다.');
  assert.ok(Math.abs(sharpRes.cents - 24) < 0.6, `센트 오차 실측 검증 (+24c vs ${sharpRes.cents.toFixed(2)}c)`);
}

console.log('🧪 [3/5] 수동 줄 고정(Manual Lock) 모드 검증...');
{
  // 2번줄 B3를 수동 선택한 상태에서 많이 풀린 B3(-140c, 약 A#3 근처)를 튕겨도 B3 기준으로 안내해야 함
  const b3 = GUITAR_STRINGS.find((s) => s.number === 2);
  const veryLooseB3 = b3.freq * Math.pow(2, -140 / 1200);
  const manualRes = analyzeGuitarPitch(generateGuitarWave(veryLooseB3), SAMPLE_RATE, {
    mode: 'acoustic',
    autoString: false,
    lockedStringNumber: 2,
  });
  assert.equal(manualRes.stringInfo.number, 2, '수동 모드에서는 잠긴 2번줄(B)을 유지해야 합니다.');
  assert.ok(manualRes.cents < -135, '많이 풀린 음도 선택된 줄 기준 음수 센트로 정확히 안내해야 합니다.');
}

console.log('🧪 [4/5] 일렉기타 언플러그드 미세 생소리(초저진폭) 감지 및 무음 노이즈 게이트 검증...');
{
  const quietWave = generateGuitarWave(196.0, SAMPLE_RATE, BUFFER_SIZE, { amp: 0.008, noiseLevel: 0.0004 });
  const electricRes = analyzeGuitarPitch(quietWave, SAMPLE_RATE, { mode: 'electric', autoString: true });
  assert.ok(electricRes.detected, '일렉기타 모드에서는 작은 생소리(amp 0.008)도 감지해야 합니다.');
  assert.equal(electricRes.stringInfo.number, 3, '3번줄 G3(196Hz)로 정확히 인식해야 합니다.');

  const silence = new Float32Array(BUFFER_SIZE).fill(0.0002);
  const silentRes = analyzeGuitarPitch(silence, SAMPLE_RATE, { mode: 'acoustic', autoString: true });
  assert.equal(silentRes.detected, false, '무음/미세 배경 소음은 노이즈 게이트로 차단해야 합니다.');
}

console.log('🧪 [5/5] 크로매틱(자유 12반음) 모드 검증...');
{
  const cSharp4 = 277.1826; // C#4
  const info = frequencyToChromatic(cSharp4);
  assert.equal(info.noteName, 'C♯');
  assert.equal(info.octave, 4);
  assert.ok(Math.abs(info.cents) < 0.2);
}

console.log('\n✅ [ALL PASS] 기타 피치 검출 DSP 엔진 5대 핵심 테스트 전량 통과!');
