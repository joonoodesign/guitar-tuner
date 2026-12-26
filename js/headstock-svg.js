/**
 * 기타 헤드(통기타 원목 3+3 / 일렉기타 모던 메탈릭 3+3) 순수 SVG & 크로매틱 음계 뷰어
 * - 영상 원본과 동일한 좌(D·A·E) / 우(G·B·E) 페그 정렬
 * - 활성 현 진동/발광 및 완료 현 에메랄드 하이라이트
 */

import { NOTE_NAMES_SHARP } from './pitch-detector.js?v=20261226_11';

// 각 줄(6번~1번)의 너트 슬롯 X좌표 및 튜닝 포스트(기둥) 좌표
const PEG_GEOMETRY = [
  { number: 6, nutX: 147, postX: 128, postY: 204, pegX: 84, pegY: 204, width: 2.8, wound: true },  // 좌하 E2
  { number: 5, nutX: 160, postX: 126, postY: 140, pegX: 82, pegY: 140, width: 2.35, wound: true }, // 좌중 A2
  { number: 4, nutX: 173, postX: 128, postY: 76,  pegX: 84, pegY: 76,  width: 1.95, wound: true }, // 좌상 D3
  { number: 3, nutX: 187, postX: 232, postY: 76,  pegX: 276, pegY: 76, width: 1.6,  wound: true }, // 우상 G3
  { number: 2, nutX: 200, postX: 234, postY: 140, pegX: 278, pegY: 140, width: 1.25, wound: false }, // 우중 B3
  { number: 1, nutX: 213, postX: 232, postY: 204, pegX: 276, pegY: 204, width: 1.0,  wound: false }, // 우하 E4
];

export function renderHeadstockSVG(mode = 'acoustic') {
  const isElectric = mode === 'electric';

  // 통기타(따뜻한 마호가니 원목) vs 일렉기타(다크 메탈릭 차콜 플레임) 스타일 정의
  const bodyGrad = isElectric
    ? `<linearGradient id="headWood" x1="0" y1="0" x2="1" y2="1">
         <stop offset="0%" stop-color="#2c313c"/>
         <stop offset="45%" stop-color="#181b22"/>
         <stop offset="100%" stop-color="#0e1015"/>
       </linearGradient>`
    : `<linearGradient id="headWood" x1="0.15" y1="0" x2="0.85" y2="1">
         <stop offset="0%" stop-color="#8b4322"/>
         <stop offset="48%" stop-color="#6b2e14"/>
         <stop offset="100%" stop-color="#481c0a"/>
       </linearGradient>`;

  const headOutline = isElectric
    ? `M 140 270 L 106 232 L 99 54 Q 138 30 180 12 Q 222 30 261 54 L 254 232 L 220 270 Z`
    : `M 140 270 C 122 252 103 236 103 215 L 98 54 C 122 48 152 34 180 18 C 208 34 238 48 262 54 L 257 215 C 257 236 238 252 220 270 Z`;

  const innerBinding = isElectric
    ? `M 143 266 L 111 229 L 104 58 Q 140 35 180 18 Q 220 35 256 58 L 249 229 L 217 266 Z`
    : `M 143 266 C 126 249 108 234 108 214 L 103 58 C 126 52 154 39 180 24 C 206 39 234 52 257 58 L 252 214 C 252 234 234 249 217 266 Z`;

  const pegButtons = PEG_GEOMETRY.map((p) => {
    const isLeft = p.pegX < 180;
    const shaftX1 = isLeft ? p.pegX + 10 : p.pegX - 10;
    const shaftX2 = isLeft ? 103 : 257;
    const btnFill = isElectric ? 'url(#chromeMetal)' : 'url(#silverMetal)';

    return `
      <g class="svg-peg" data-string="${p.number}">
        <rect x="${Math.min(shaftX1, shaftX2)}" y="${p.pegY - 3.5}" width="${Math.abs(shaftX2 - shaftX1)}" height="7" rx="2" fill="url(#silverMetal)" />
        <ellipse cx="${p.pegX}" cy="${p.pegY}" rx="10.5" ry="15" fill="${btnFill}" stroke="rgba(255,255,255,0.35)" stroke-width="0.9" />
        <circle cx="${p.postX}" cy="${p.postY}" r="7.5" fill="#1b1d22" stroke="#d4d8e0" stroke-width="2.2" />
        <circle cx="${p.postX}" cy="${p.postY}" r="2.6" fill="#eef1f6" />
      </g>`;
  }).join('');

  const stringsMarkup = PEG_GEOMETRY.map((p) => {
    const baseColor = !isElectric && p.wound ? '#d7a56e' : '#dfe4ec';
    return `
      <g class="svg-string-group" data-string="${p.number}">
        <path class="svg-string-glow" d="M ${p.nutX} 325 L ${p.nutX} 270 L ${p.postX} ${p.postY}"
              stroke="transparent" stroke-width="${p.width + 5}" fill="none" stroke-linecap="round" />
        <path class="svg-string-line" d="M ${p.nutX} 325 L ${p.nutX} 270 L ${p.postX} ${p.postY}"
              stroke="${baseColor}" stroke-width="${p.width}" fill="none" stroke-linecap="round" />
      </g>`;
  }).join('');

  const trussCover = isElectric
    ? `<polygon points="180,218 167,255 193,255" fill="#12141a" stroke="rgba(255,255,255,0.22)" stroke-width="1"/>`
    : `<ellipse cx="180" cy="244" rx="11" ry="16" fill="rgba(25,10,4,0.42)" stroke="rgba(255,235,210,0.16)" stroke-width="0.8"/>`;

  return `
    <svg class="headstock-svg" viewBox="0 0 360 325" aria-hidden="true">
      <defs>
        ${bodyGrad}
        <linearGradient id="fretboardGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#221712"/>
          <stop offset="50%" stop-color="#33231c"/>
          <stop offset="100%" stop-color="#1b120e"/>
        </linearGradient>
        <linearGradient id="silverMetal" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f5f7fa"/>
          <stop offset="45%" stop-color="#b8c0cc"/>
          <stop offset="100%" stop-color="#6e7684"/>
        </linearGradient>
        <linearGradient id="chromeMetal" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#9aa3b2"/>
          <stop offset="50%" stop-color="#3d4452"/>
          <stop offset="100%" stop-color="#1e222b"/>
        </linearGradient>
        <filter id="headShadow" x="-15%" y="-10%" width="130%" height="125%">
          <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000000" flood-opacity="0.62"/>
        </filter>
      </defs>

      <!-- 지판(Fretboard) 하단 연결부 -->
      <polygon points="140,270 220,270 227,325 133,325" fill="url(#fretboardGrad)" stroke="rgba(255,255,255,0.22)" stroke-width="1.2"/>
      <line x1="136" y1="304" x2="224" y2="304" stroke="#b9c0cb" stroke-width="2.2" opacity="0.7"/>

      <!-- 6개 튜닝 머신(페그) -->
      ${pegButtons}

      <!-- 기타 헤드 본체 -->
      <path d="${headOutline}" fill="url(#headWood)" stroke="${isElectric ? '#5f687a' : '#ead9c5'}" stroke-width="2.2" filter="url(#headShadow)"/>
      <path d="${innerBinding}" fill="none" stroke="${isElectric ? 'rgba(130,180,255,0.22)' : 'rgba(255,235,210,0.34)'}" stroke-width="1"/>

      <!-- 포스트 다시 전면 표시 -->
      ${PEG_GEOMETRY.map((p) => `
        <circle cx="${p.postX}" cy="${p.postY}" r="7.5" fill="#181a1f" stroke="#d9dee7" stroke-width="2.1"/>
        <circle cx="${p.postX}" cy="${p.postY}" r="2.5" fill="#f3f5f8"/>
      `).join('')}

      ${trussCover}

      <!-- 상현주(Nut) -->
      <rect x="139" y="265" width="82" height="7.5" rx="2" fill="${isElectric ? '#cfd5e0' : '#f4ead8'}" stroke="rgba(0,0,0,0.45)" stroke-width="0.9"/>

      <!-- 기타 줄 6가닥 -->
      ${stringsMarkup}
    </svg>
  `;
}

/**
 * 크로매틱 모드용 12반음 버튼 그리드 마크업 생성
 */
export function renderChromaticWheelHTML(activeNoteIndex = -1) {
  const items = NOTE_NAMES_SHARP.map((note, idx) => {
    const isSharp = note.includes('♯');
    const activeClass = idx === activeNoteIndex ? 'is-active' : '';
    const sharpClass = isSharp ? 'is-sharp' : '';
    return `
      <button type="button" class="chromatic-note-btn ${sharpClass} ${activeClass}" data-note-index="${idx}" aria-label="${note} 기준음 듣기">
        <span class="chr-name">${note}</span>
      </button>`;
  }).join('');

  return `
    <div class="chromatic-panel">
      <div class="chromatic-hint">모든 반음을 자동 감지합니다 · 음표를 누르면 기준음이 울립니다</div>
      <div class="chromatic-grid">${items}</div>
    </div>
  `;
}
