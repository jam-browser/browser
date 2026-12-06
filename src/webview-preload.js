'use strict';
/**
 * 각 웹페이지 안에서 실행되는 스크립트 (페이지 JS와는 분리된 격리 환경)
 *  - 내 화면 영역(뷰포트) / 스크롤 / 마우스 / 클릭 / 동영상 상태를 앱(host)으로 보낸다
 *  - 다른 참여자의 커서, 보고 있는 영역(색 사각형 + 해상도), 클릭 표시를 페이지 위에 그린다
 *  - 다른 사이트 이동 권한이 없으면 다른 사이트로 가는 링크를 잠근다
 *  - 동영상 재생 위치를 맞춘다 (유튜브 광고 중에는 맞추지 않고, 광고가 끝나면 따라간다)
 *
 * 페이지의 CSP / Trusted Types에 막히지 않도록 innerHTML, <style> 없이 DOM API와 인라인 스타일만 쓴다.
 */
const { ipcRenderer, webFrame } = require('electron');

const send = (channel, data) => ipcRenderer.sendToHost(channel, data);

// ======================================================================
// 클립보드 감시: 사이트가 클립보드에 무언가를 넣으면 앱에 알린다
//  (가짜 "인증" 화면이 명령어를 복사시킨 뒤 Win+R 에 붙여넣게 하는 수법 대비)
// ======================================================================
// 페이지 쪽(main world)의 복사 함수를 감싸서, 호출되면 DOM 이벤트로 알려준다
webFrame
  .executeJavaScript(`(() => {
    if (window.__jamClipboardHooked) return; window.__jamClipboardHooked = true;
    const fire = (kind, text) => { try { document.dispatchEvent(new CustomEvent('__jam_clipboard__', { detail: JSON.stringify({ kind, text: typeof text === 'string' ? text.slice(0, 4000) : null }) })); } catch (e) {} };
    const c = navigator.clipboard;
    if (c && c.writeText) { const wt = c.writeText.bind(c); c.writeText = function (t) { fire('writeText', String(t)); return wt(t); }; }
    if (c && c.write) { const w = c.write.bind(c); c.write = function (items) { fire('write', null); return w(items); }; }
    const ex = Document.prototype.execCommand;
    Document.prototype.execCommand = function (cmd) { const k = String(cmd).toLowerCase(); if (k === 'copy' || k === 'cut') fire('execCommand', null); return ex.apply(this, arguments); };
  })()`)
  .catch(() => {});

function reportClipboard(kind, text) {
  const selection = String(window.getSelection ? window.getSelection() : '').slice(0, 4000);
  // 실제로 클립보드에 써진 뒤에 확인하도록 조금 기다린다
  setTimeout(() => send('jam:clipboard', { kind, text, selection }), 150);
}
document.addEventListener('__jam_clipboard__', (e) => {
  try {
    const d = JSON.parse(e.detail);
    reportClipboard(d.kind, d.text);
  } catch {}
});
// Ctrl+C 나 페이지의 copy 이벤트 → 앱이 "내가 선택한 글자와 클립보드 내용이 같은지" 비교한다
document.addEventListener('copy', () => reportClipboard('copy-event', null), true);
document.addEventListener('cut', () => reportClipboard('copy-event', null), true);

// 접속했을 때: 페이지 안에 클립보드 복사 코드가 있는지 훑어본다 (외부 스크립트는 위의 감시로 잡는다)
function scanForClipboardCode() {
  const re = /clipboard\s*\.\s*write(Text)?\s*\(|execCommand\s*\(\s*['"](copy|cut)['"]/i;
  for (const s of document.querySelectorAll('script:not([src])')) {
    if (re.test(s.textContent || '')) return send('jam:clipboard-site', { where: 'script' });
  }
  for (const el of document.querySelectorAll('[onclick],[onmousedown],[onmouseup],[onkeydown]')) {
    for (const attr of ['onclick', 'onmousedown', 'onmouseup', 'onkeydown']) {
      if (re.test(el.getAttribute(attr) || '')) return send('jam:clipboard-site', { where: 'attribute' });
    }
  }
}
window.addEventListener('load', () => setTimeout(scanForClipboardCode, 500));

function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  let lastArgs = null;
  return (...args) => {
    lastArgs = args;
    const wait = ms - (Date.now() - last);
    if (wait <= 0) {
      last = Date.now();
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        fn(...lastArgs);
      }, wait);
    }
  };
}

// shared/site.js 의 siteOf 와 같은 규칙 (샌드박스라 파일을 불러올 수 없어 복사)
const SECOND_LEVEL = new Set(['co', 'or', 'go', 'ac', 'ne', 're', 'pe', 'com', 'net', 'org', 'gov', 'edu', 'mil']);
function siteOf(u) {
  let host;
  try {
    const p = new URL(u, location.href);
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return null;
    host = p.hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':')) return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const n = parts.length;
  const take = parts[n - 1].length === 2 && SECOND_LEVEL.has(parts[n - 2]) ? 3 : 2;
  return parts.slice(-take).join('.');
}

const docEl = () => document.scrollingElement || document.documentElement;
const docSize = () => {
  const el = docEl();
  return { w: Math.max(el.scrollWidth, 1), h: Math.max(el.scrollHeight, 1) };
};

function css(el, styles) {
  for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v, 'important');
  return el;
}

// ======================================================================
// 앵커: 해상도·창 크기·확대 배율이 달라도 "같은 내용"을 가리키기 위한 좌표
//  - 화면의 한 점을 "그 점에 있는 페이지 요소(경로) + 요소 안에서의 위치(비율)"로 표현한다
//  - 받는 쪽은 자기 화면에서 같은 요소를 찾아 위치를 계산한다 (글줄이 다르게 접혀도 같은 내용을 가리킴)
//  - 요소를 못 찾으면 문서 전체 대비 비율(fallback)을 쓴다
// ======================================================================
function pathOf(el) {
  const parts = [];
  while (el && el.nodeType === 1 && el !== document.documentElement) {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) {
      parts.unshift('#' + el.id);
      break;
    }
    let i = 1;
    let sib = el;
    while ((sib = sib.previousElementSibling)) if (sib.tagName === el.tagName) i++;
    parts.unshift(`${el.tagName.toLowerCase()}:nth-of-type(${i})`);
    el = el.parentElement;
  }
  return parts.join('>');
}

function isPinned(el) {
  // 화면에 고정된 요소(상단 고정 메뉴 등)는 스크롤 위치를 나타내지 못하므로 제외
  for (let e = el; e && e !== document.body; e = e.parentElement) {
    const pos = getComputedStyle(e).position;
    if (pos === 'fixed' || pos === 'sticky') return true;
  }
  return false;
}

// 글자 하나의 화면 위치 (안 보이거나 폭이 0 이면 null)
function charRect(node, o) {
  const range = document.createRange();
  range.setStart(node, o);
  range.setEnd(node, Math.min(o + 1, node.data.length));
  const r = range.getClientRects()[0];
  return r && r.width > 0 && r.height > 0 ? r : null;
}

// 점 아래에 실제로 있는 글자. 창 폭이 달라 글줄이 다르게 접혀도 같은 글자를 가리킬 수 있다
function charAt(x, y) {
  const range = document.caretRangeFromPoint?.(x, y);
  const node = range?.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE || !node.data.length) return null;
  // 캐럿은 글자 사이에 놓이므로 앞뒤 글자 중 점을 덮는 쪽을 고른다
  for (const o of [range.startOffset, range.startOffset - 1]) {
    if (o < 0 || o >= node.data.length) continue;
    const r = charRect(node, o);
    if (r && x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) return { node, o, r };
  }
  return null;
}

function anchorAt(x, y, { skipPinned = false } = {}) {
  const el = document.elementFromPoint(x, y);
  if (!el || el === document.documentElement || el === document.body) return null;
  if (skipPinned && isPinned(el)) return null;
  // 글자 위면 "그 글자"를 기준으로 (요소 크기 비율은 창 폭이 다르면 다른 곳을 가리킨다)
  const c = charAt(x, y);
  const parent = c?.node.parentElement;
  if (parent && el.contains(c.node)) {
    const pr = parent.getBoundingClientRect();
    const p = pathOf(parent);
    if (p && p.length <= 600 && pr.width >= 1 && pr.height >= 1) {
      return {
        p, fx: (x - pr.left) / pr.width, fy: (y - pr.top) / pr.height,
        t: [...parent.childNodes].indexOf(c.node), o: c.o, ch: c.node.data[c.o],
        cx: (x - c.r.left) / c.r.width, cy: (y - c.r.top) / c.r.height,
      };
    }
  }
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  const p = pathOf(el);
  if (!p || p.length > 600) return null;
  return { p, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height };
}

function resolveOne(a) {
  if (!a || typeof a.p !== 'string') return null;
  let el;
  try {
    el = document.querySelector(a.p);
  } catch {
    return null;
  }
  if (!el) return null;
  // 같은 글자가 있으면 그 글자 위치
  if (Number.isInteger(a.t)) {
    const node = el.childNodes[a.t];
    if (node?.nodeType === Node.TEXT_NODE && a.o < node.data.length && (a.ch == null || node.data[a.o] === a.ch)) {
      const r = charRect(node, a.o);
      if (r) return { x: r.left + window.scrollX + (a.cx ?? 0.5) * r.width, y: r.top + window.scrollY + (a.cy ?? 0.5) * r.height };
    }
  }
  const r = el.getBoundingClientRect();
  if (r.width < 1 && r.height < 1) return null;
  return { x: r.left + window.scrollX + a.fx * r.width, y: r.top + window.scrollY + a.fy * r.height };
}

// 앵커 → 내 문서 좌표 (px) + 그 앵커의 off. 첫 앵커를 못 찾으면 예비 앵커(alt)를 차례로. 다 못 찾으면 null
function resolveAnchor(a) {
  if (!a) return null;
  for (const c of [a, ...(Array.isArray(a.alt) ? a.alt : [])]) {
    const pos = resolveOne(c);
    if (pos) return { ...pos, off: c.off || 0 };
  }
  return null;
}

// 내 화면 위/아래 가장자리를 가리키는 앵커 (가운데 열에서 고정 메뉴를 피해 찾는다).
// 상대 화면에는 같은 요소가 없을 수 있으므로 (창 폭에 따라 다른 배치, 사람마다 다른 추천 목록 등)
// 서로 다른 요소로 예비 앵커를 2개 더 붙인다
function edgeAnchor(edge) {
  const xs = [0.5, 0.35, 0.65, 0.2, 0.8].map((f) => window.innerWidth * f);
  const found = [];
  for (let step = 0; step < 12 && found.length < 3; step++) {
    const off = 4 + step * 24;
    const y = edge === 'top' ? off : window.innerHeight - off;
    if (y < 0 || y > window.innerHeight) break;
    for (const x of xs) {
      const a = anchorAt(x, y, { skipPinned: true });
      if (!a || found.some((f) => f.p === a.p)) continue;
      found.push({ ...a, off });
      if (found.length >= 3) break;
    }
  }
  if (!found.length) return null;
  const [first, ...alt] = found;
  return alt.length ? { ...first, alt } : first;
}

// ======================================================================
// 내 화면 영역 / 스크롤
// ======================================================================
let suppressScrollUntil = 0;

function viewport(user) {
  const el = docEl();
  const { w: W, h: H } = docSize();
  const maxX = el.scrollWidth - window.innerWidth;
  const maxY = el.scrollHeight - window.innerHeight;
  return {
    sx: maxX > 0 ? window.scrollX / maxX : 0, // 비율 (앵커를 못 쓸 때 대비)
    sy: maxY > 0 ? window.scrollY / maxY : 0,
    vx: window.scrollX / W,
    vy: window.scrollY / H,
    vw: Math.min(window.innerWidth / W, 1),
    vh: Math.min(window.innerHeight / H, 1),
    top: edgeAnchor('top'), // 내 화면 맨 위에 보이는 내용
    bot: edgeAnchor('bottom'), // 내 화면 맨 아래에 보이는 내용
    w: window.innerWidth, // 내 화면 해상도 (CSS 픽셀)
    h: window.innerHeight,
    z: Math.round(window.devicePixelRatio * 100) / 100, // 확대 배율 × 화면 배율
    user,
  };
}

let lastViewKey = '';
function sendViewport(user) {
  const v = viewport(user);
  const key = JSON.stringify([v.top, v.bot, v.vy, v.w, v.h, v.z]);
  if (!user && key === lastViewKey) return;
  lastViewKey = key;
  send('jam:viewport', v);
}

// "내가 직접 스크롤했는지"는 실제 입력(휠·키보드·스크롤바 클릭·터치)이 방금 있었는지로 판단한다.
// (시간만 보면, 따라가기 자동 스크롤과 내 스크롤이 겹칠 때 내 스크롤을 놓친다)
let lastUserInput = 0;
for (const type of ['wheel', 'keydown', 'mousedown', 'touchstart', 'touchmove']) {
  window.addEventListener(type, (e) => e.isTrusted && (lastUserInput = Date.now()), { capture: true, passive: true });
}
const isUserScroll = () => Date.now() - lastUserInput < 1000 && Date.now() >= suppressScrollUntil;

window.addEventListener('scroll', throttle(() => sendViewport(isUserScroll()), 100), { passive: true });
window.addEventListener('resize', throttle(() => sendViewport(false), 200));
window.addEventListener('DOMContentLoaded', () => sendViewport(false));
// 무한 스크롤 등으로 문서 길이가 바뀌는 경우
setInterval(() => sendViewport(false), 1500);

// 상대의 "화면 맨 위 내용"이 내 화면 맨 위에 오도록 스크롤 (못 찾으면 비율로)
function scrollToAnchor(top, x, y, behavior) {
  const el = docEl();
  suppressScrollUntil = Date.now() + (behavior === 'smooth' ? 900 : 400);
  const pos = resolveAnchor(top);
  window.scrollTo({
    left: x * Math.max(el.scrollWidth - window.innerWidth, 0),
    top: pos ? pos.y - pos.off : y * Math.max(el.scrollHeight - window.innerHeight, 0),
    behavior,
  });
}
ipcRenderer.on('jam:scroll-to', (_e, { x, y, top }) => scrollToAnchor(top, x, y, 'instant'));
// 사람 따라가기: 상대 화면 맨 위 내용이 내 화면 맨 위에 오도록 계속 맞춘다
ipcRenderer.on('jam:follow-view', (_e, d) => scrollToAnchor(d.top, 0, d.vy / Math.max(1 - (d.vh || 0), 0.0001), 'instant'));
// 다른 사람이 보는 곳으로 내 화면 옮기기 (나만 이동, 다른 사람에게 퍼지지 않음)
ipcRenderer.on('jam:scroll-to-view', (_e, v) => {
  const view = views_.get(v.id);
  const d = view ? view.data : v;
  scrollToAnchor(d.top, 0, d.vy / Math.max(1 - (d.vh || 0), 0.0001), 'smooth');
});

// ======================================================================
// 내 커서 / 클릭 (창 밖으로 나가면 숨김)
// ======================================================================
let pointerInside = false;
const sendCursor = throttle((e) => {
  const { w, h } = docSize();
  send('jam:cursor', { x: e.pageX / w, y: e.pageY / h, a: anchorAt(e.clientX, e.clientY) });
}, 40);
const hideCursor = () => {
  if (!pointerInside) return;
  pointerInside = false;
  send('jam:cursor', null);
};

document.addEventListener(
  'mousemove',
  (e) => {
    pointerInside = true;
    sendCursor(e);
  },
  { passive: true, capture: true }
);
document.addEventListener('mouseout', (e) => !e.relatedTarget && hideCursor(), { capture: true });
document.addEventListener('mouseleave', hideCursor, { capture: true });
window.addEventListener('blur', hideCursor);
document.addEventListener('visibilitychange', () => document.hidden && hideCursor());
window.addEventListener('pagehide', hideCursor);

document.addEventListener(
  'mousedown',
  (e) => {
    const { w, h } = docSize();
    send('jam:click', { x: e.pageX / w, y: e.pageY / h, a: anchorAt(e.clientX, e.clientY) });
  },
  { capture: true, passive: true }
);

// ======================================================================
// 오버레이 레이어 (다른 사람 커서 / 화면 사각형 / 클릭 / 잠금 안내)
// ======================================================================
const SVG_NS = 'http://www.w3.org/2000/svg';
let layer = null;

function getLayer() {
  if (layer && layer.host.isConnected) return layer;
  const host = css(document.createElement('jam-presence'), {
    position: 'absolute', top: '0', left: '0', width: '0', height: '0', overflow: 'visible',
    'z-index': '2147483647', 'pointer-events': 'none', display: 'block',
  });
  const root = host.attachShadow({ mode: 'closed' });
  const views = document.createElement('div'); // 사각형은 커서 아래에
  const cursorsBox = document.createElement('div');
  root.append(views, cursorsBox);
  (document.body || document.documentElement).appendChild(host);
  layer = { host, root, views, cursorsBox };
  if (typeof applyMirrorLayer === 'function') applyMirrorLayer();
  // 레이어가 새로 만들어지면 (페이지가 body를 갈아끼운 경우) 기존 요소를 다시 붙인다
  for (const c of cursors.values()) cursorsBox.appendChild(c.el);
  for (const v of views_.values()) views.appendChild(v.el);
  return layer;
}

// ---------- 다른 사람 커서 ----------
const cursors = new Map();

function buildCursor() {
  const el = css(document.createElement('div'), {
    position: 'absolute', left: '0', top: '0', transition: 'transform 80ms linear', 'will-change': 'transform',
  });
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '22');
  svg.setAttribute('viewBox', '0 0 18 22');
  css(svg, { display: 'block', filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.45))' });
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M1 1 L1 17 L5.5 13 L8.5 20.5 L11.5 19.2 L8.6 12 L15 12 Z');
  path.setAttribute('stroke', '#fff');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  const label = css(document.createElement('div'), {
    position: 'absolute', left: '14px', top: '16px', padding: '2px 8px', 'border-radius': '10px',
    font: '600 12px/1.4 "Segoe UI","Malgun Gothic",sans-serif', color: '#111', 'white-space': 'nowrap',
    'box-shadow': '0 1px 3px rgba(0,0,0,.3)',
  });
  el.append(svg, label);
  return { el, path, label, data: null };
}

function layoutCursor(c) {
  const { w, h } = docSize();
  const pos = resolveAnchor(c.data.a) || { x: c.data.x * w, y: c.data.y * h };
  c.pos = pos;
  css(c.el, { transform: `translate(${pos.x}px, ${pos.y}px)` });
}

function upsertCursor(data) {
  const { cursorsBox } = getLayer();
  let c = cursors.get(data.id);
  if (!c) {
    c = buildCursor();
    cursors.set(data.id, c);
  }
  if (!c.el.isConnected) cursorsBox.appendChild(c.el);
  c.data = data;
  c.path.setAttribute('fill', data.color);
  c.label.textContent = data.name;
  css(c.label, { background: data.color });
  layoutCursor(c);
}

function removeCursor(id) {
  const c = cursors.get(id);
  if (!c) return;
  c.el.remove();
  cursors.delete(id);
}

// ---------- 다른 사람이 보고 있는 영역 (사각형 + 해상도) ----------
const views_ = new Map();

function buildView() {
  const el = css(document.createElement('div'), {
    position: 'absolute', 'box-sizing': 'border-box', 'border-radius': '8px', 'border-width': '2px',
    'border-style': 'solid', transition: 'left 120ms, top 120ms, width 120ms, height 120ms',
  });
  const label = css(document.createElement('div'), {
    position: 'absolute', left: '-2px', top: '-2px', padding: '2px 8px', 'border-radius': '8px 0 8px 0',
    font: '600 11px/1.5 "Segoe UI","Malgun Gothic",sans-serif', color: '#111', 'white-space': 'nowrap',
  });
  el.appendChild(label);
  return { el, label, data: null };
}

function layoutView(v) {
  const { w, h } = docSize();
  const d = v.data;
  // 세로: 상대 화면 맨 위/맨 아래에 보이던 내용이 내 문서의 어디인지로 계산
  const t = resolveAnchor(d.top);
  const b = resolveAnchor(d.bot);
  // 한쪽만 찾았을 때 높이는 상대 화면 높이(px)를 쓴다. 문서 길이 비율은 창 폭이 다르면 크게 틀린다
  const screenH = d.h > 0 ? d.h : d.vh * h;
  let top = d.vy * h;
  let height = d.vh * h;
  const span = t && b ? b.y + b.off - (t.y - t.off) : 0;
  if (t && b && span > screenH / 3 && span < screenH * 3) {
    top = t.y - t.off;
    height = span;
  } else if (t) {
    top = t.y - t.off;
    height = screenH;
  } else if (b) {
    height = screenH;
    top = b.y + b.off - height;
  }
  // 가로: 상대에게 가로 스크롤이 없으면 페이지 전체 폭을 보고 있는 것
  const fullWidth = d.vw >= 0.99;
  const left = fullWidth ? 0 : d.vx * w;
  const width = fullWidth ? w : d.vw * w;
  v.pos = { top, height, left, width };
  css(v.el, {
    left: `${left}px`, top: `${top}px`,
    width: `${Math.max(width, 40)}px`, height: `${Math.max(height, 30)}px`,
  });
  // 미니맵이 내 문서 기준 위치를 쓰도록 앱에 알려준다
  const key = [top, height].map(Math.round).join(',');
  if (v.posKey !== key) {
    v.posKey = key;
    send('jam:view-pos', { id: d.id, vx: left / w, vy: top / h, vw: Math.min(width / w, 1), vh: Math.min(height / h, 1) });
  }
}

function upsertView(data) {
  const { views } = getLayer();
  let v = views_.get(data.id);
  if (!v) {
    v = buildView();
    views_.set(data.id, v);
  }
  if (!v.el.isConnected) views.appendChild(v.el);
  v.data = data;
  css(v.el, { 'border-color': data.color, background: `${data.color}14` });
  css(v.label, { background: data.color });
  v.label.textContent = `${data.name} · ${data.w}×${data.h}${data.z && data.z !== 1 ? ` · ${Math.round(data.z * 100)}%` : ''}`;
  layoutView(v);
}

function removeView(id) {
  const v = views_.get(id);
  if (!v) return;
  v.el.remove();
  views_.delete(id);
}

// 창 크기나 문서 길이가 바뀌면 비율 기준으로 다시 배치
const relayout = () => {
  for (const c of cursors.values()) layoutCursor(c);
  for (const v of views_.values()) layoutView(v);
};
window.addEventListener('resize', throttle(relayout, 100));
// 커서가 화면에 고정된 요소(상단 메뉴 등) 위에 있으면 내가 스크롤할 때 그 요소를 따라 움직여야 한다
window.addEventListener('scroll', throttle(() => { for (const c of cursors.values()) layoutCursor(c); }, 50), { passive: true });
setInterval(relayout, 1500);

ipcRenderer.on('jam:cursor', (_e, data) => upsertCursor(data));
ipcRenderer.on('jam:cursor-remove', (_e, id) => removeCursor(id));
ipcRenderer.on('jam:view', (_e, data) => upsertView(data));
ipcRenderer.on('jam:view-remove', (_e, id) => removeView(id));
ipcRenderer.on('jam:clear', () => {
  for (const id of [...cursors.keys()]) removeCursor(id);
  for (const id of [...views_.keys()]) removeView(id);
  locked = false;
});
// 테스트용: 다른 사람 사각형/커서가 내 문서의 어디에 그려졌는지 알려준다
ipcRenderer.on('jam:debug-req', () => {
  send('jam:debug', {
    views: [...views_.entries()].map(([id, v]) => ({ id, ...v.pos, top0: v.data.top, bot0: v.data.bot })),
    cursors: [...cursors.entries()].map(([id, c]) => ({ id, ...c.pos })),
    scrollY: window.scrollY,
  });
});

ipcRenderer.on('jam:click', (_e, { color, x, y, a }) => {
  const { root } = getLayer();
  const { w, h } = docSize();
  const pos = resolveAnchor(a) || { x: x * w, y: y * h };
  const p = css(document.createElement('div'), {
    position: 'absolute', left: `${pos.x}px`, top: `${pos.y}px`, width: '28px', height: '28px',
    margin: '-14px 0 0 -14px', 'border-radius': '50%', border: `3px solid ${color}`, 'box-sizing': 'border-box',
  });
  root.appendChild(p);
  p.animate(
    [
      { transform: 'scale(.3)', opacity: 1 },
      { transform: 'scale(1.8)', opacity: 0 },
    ],
    { duration: 700, easing: 'ease-out', fill: 'forwards' }
  );
  setTimeout(() => p.remove(), 750);
});

// ======================================================================
// 다른 사이트로 가는 링크 잠금 (권한이 없을 때)
// ======================================================================
let locked = false;
ipcRenderer.on('jam:policy', (_e, p) => {
  locked = !!p.locked;
});

function blockedLink(target) {
  if (!locked) return null;
  const a = target && target.closest ? target.closest('a[href]') : null;
  if (!a || a.target === '_blank') return null; // 새 탭(개인 탭)으로 여는 건 허용
  const s = siteOf(a.href);
  if (!s || s === siteOf(location.href)) return null;
  return a;
}

let tip = null;
function showTip(x, y) {
  const { root } = getLayer();
  if (!tip) {
    tip = css(document.createElement('div'), {
      position: 'absolute', padding: '5px 10px', 'border-radius': '8px', background: 'rgba(20,20,20,.92)',
      color: '#fff', font: '600 12px/1.4 "Segoe UI","Malgun Gothic",sans-serif', 'white-space': 'nowrap',
      'box-shadow': '0 4px 14px rgba(0,0,0,.3)',
    });
    tip.textContent = '🔒 다른 사이트 이동은 호스트의 권한이 필요해요';
  }
  if (!tip.isConnected) root.appendChild(tip);
  css(tip, { left: `${x + 14}px`, top: `${y + 18}px` });
}
const hideTip = () => tip && tip.remove();

document.addEventListener(
  'mouseover',
  (e) => {
    const a = blockedLink(e.target);
    if (!a) return;
    if (!a.dataset.jamCursor) a.dataset.jamCursor = a.style.cursor || 'unset';
    a.style.setProperty('cursor', 'not-allowed', 'important');
  },
  { capture: true, passive: true }
);
document.addEventListener(
  'mousemove',
  (e) => {
    if (blockedLink(e.target)) showTip(e.pageX, e.pageY);
    else hideTip();
  },
  { capture: true, passive: true }
);
document.addEventListener(
  'click',
  (e) => {
    const a = blockedLink(e.target);
    if (!a) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    send('jam:blocked', a.href);
  },
  { capture: true }
);

// ======================================================================
// 동영상 재생 맞추기 (+ 유튜브 광고 예외)
// ======================================================================
let video = null;
let videoPage = null; // video 를 잡았을 때의 페이지 (영상이 바뀌었는지 판단)
let adShowing = false;
let ignoreLocalUntil = 0; // 이 시간 전에는 내 쪽 재생 이벤트를 보내지 않는다 (동기화로 생긴 이벤트, 자동재생 등)
let localTimer = null;
let initTimer = null;
const MEDIA_EVENTS = ['play', 'pause', 'seeked', 'ratechange'];

function isAd() {
  return !!document.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting');
}

function pickVideo() {
  let best = null;
  let bestArea = 40000; // 너무 작은 미리보기 영상은 무시
  for (const v of document.querySelectorAll('video')) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    if (area > bestArea) {
      best = v;
      bestArea = area;
    }
  }
  return best;
}

const mediaState = () => ({ playing: !video.paused && !video.ended, time: video.currentTime, rate: video.playbackRate });

function onLocalMedia() {
  if (Date.now() < ignoreLocalUntil) return;
  clearTimeout(localTimer);
  // 광고가 막 시작될 때의 이벤트를 걸러내려고 잠깐 기다렸다가 다시 확인한다
  localTimer = setTimeout(() => {
    if (!video || adShowing || isAd() || Date.now() < ignoreLocalUntil) return;
    send('jam:media', mediaState());
  }, 350);
}

// 지금 보는 영상 페이지. shared/site.js 의 docKey 와 같은 규칙 (샌드박스라 파일을 불러올 수 없어 복사)
// 유튜브는 다음 영상(재생목록 포함)으로 넘어가도 같은 <video> 요소를 다시 쓰므로, 요소가 아니라 페이지로 새 영상을 알아챈다
function pageKey() {
  const h = location.hostname;
  if (/(^|\.)youtube\.com$/.test(h) && location.pathname === '/watch') {
    const q = new URLSearchParams(location.search);
    if (q.get('v')) return `youtube:${q.get('v')}:${q.get('list') || ''}`;
  }
  return location.href.split('#')[0].replace(/\/$/, '');
}

// 새 영상이 준비되면(광고가 끝난 뒤 포함) 앱에 알린다:
//  media-ready → Jam 재생 위치가 이 영상 것이면 따라가고, 잠시 뒤 media-init → 아무도 기준이 없으면 내가 기준이 된다
function announceVideo(v) {
  ignoreLocalUntil = Date.now() + 2000; // 자동재생 · 광고 끝난 뒤 다시 트는 이벤트는 내 조작이 아니다
  send('jam:media-ready');
  clearTimeout(initTimer);
  initTimer = setTimeout(() => {
    if (video === v && !adShowing && !isAd()) send('jam:media-init', mediaState());
  }, 2200);
}

function attachVideo(v) {
  if (video) MEDIA_EVENTS.forEach((ev) => video.removeEventListener(ev, onLocalMedia));
  video = v;
  videoPage = pageKey();
  clearTimeout(initTimer);
  if (!v) return;
  MEDIA_EVENTS.forEach((ev) => v.addEventListener(ev, onLocalMedia));
  announceVideo(v);
}

setInterval(() => {
  const v = pickVideo();
  if (v !== video) attachVideo(v);
  else if (v && pageKey() !== videoPage) {
    // 같은 <video> 요소로 다른 영상이 시작됨 (유튜브 다음 영상 · 재생목록)
    videoPage = pageKey();
    announceVideo(v);
  }
  const ad = !!video && isAd();
  if (ad !== adShowing) {
    adShowing = ad;
    send('jam:ad', ad);
    // 광고가 끝나면 유튜브가 영상을 다시 트는 이벤트는 무시하고, Jam 재생 위치로 따라간다
    // (새 영상 앞 광고였으면 아직 기준이 없을 수 있으므로 media-init 도 다시 보낸다)
    if (!ad && video) announceVideo(video);
  }
  if (video && !adShowing && !video.paused) send('jam:media-tick', mediaState());
}, 1000);

ipcRenderer.on('jam:media-apply', (_e, s) => {
  if (!video || adShowing || isAd()) return; // 광고 중이면 무시 → 광고가 끝나면 media-ready로 다시 받는다
  ignoreLocalUntil = Date.now() + 800;
  const tolerance = s.playing ? 1.0 : 0.3;
  if (Math.abs(video.currentTime - s.time) > tolerance) video.currentTime = s.time;
  if (s.rate && video.playbackRate !== s.rate) video.playbackRate = s.rate;
  if (s.playing && video.paused) video.play().catch(() => {});
  if (!s.playing && !video.paused) video.pause();
});

// ======================================================================
// 비밀번호 뱅크: 로그인 칸 찾기 · 🔑 버튼 · 직접 눌렀을 때만 채우기 · 저장 제안
//  - 메인 프로세스와 바로 주고받고, 앱 화면에는 비밀번호가 가지 않는다
//  - 채우기는 지금 사이트와 저장된 사이트의 출처(https://host:port)가 정확히 같을 때만 (메인이 확인)
//  - 진짜 사용자 클릭(isTrusted)일 때만 채운다 → 페이지가 몰래 채우게 만들 수 없음
// ======================================================================
let pwFields = null; // { pw, user, form }
let pwState = { unlocked: false, locked: false, accounts: [] };
let pwBubble = null;
let pwMenu = null;
let lastCaptureKey = '';
let lastCaptureAt = 0;

const isVisible = (el) => {
  if (!el || !el.isConnected) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const st = getComputedStyle(el);
  return st.visibility !== 'hidden' && st.display !== 'none';
};

function findLoginFields() {
  const pw = [...document.querySelectorAll('input[type="password"]')].find(isVisible);
  if (!pw) return null;
  const scope = pw.form || pw.closest('form') || document;
  const before = [...scope.querySelectorAll('input:not([type]), input[type="text"], input[type="email"], input[type="tel"]')]
    .filter((i) => isVisible(i) && i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
  return { pw, user: before.pop() || null, form: pw.form || pw.closest('form') };
}

function setFieldValue(el, value) {
  if (!el) return;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, value); // React 같은 프레임워크도 값이 바뀐 걸 알게
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function hidePwUi() {
  if (pwBubble) pwBubble.remove();
  if (pwMenu) pwMenu.remove();
  const had = !!pwMenu;
  pwMenu = null;
  if (had && typeof reportFocus === 'function') setTimeout(reportFocus, 0);
}

function showPwBubble() {
  hidePwUi();
  if (!pwFields || !isVisible(pwFields.pw)) return;
  const n = pwState.accounts.length;
  if (!n && !pwState.locked && !pwState.warn) return; // 저장된 게 없으면 조용히
  const { root } = getLayer();
  const r = pwFields.pw.getBoundingClientRect();
  pwBubble = css(document.createElement('div'), {
    position: 'absolute', left: `${r.right + window.scrollX - 30}px`, top: `${r.top + window.scrollY + (r.height - 24) / 2}px`,
    width: '24px', height: '24px', 'border-radius': '6px', background: '#2ee6a6', color: '#062a1f',
    display: 'grid', 'place-items': 'center', font: '14px/1 "Segoe UI Emoji",sans-serif', cursor: 'pointer',
    'pointer-events': 'auto', 'box-shadow': '0 1px 4px rgba(0,0,0,.35)',
  });
  pwBubble.textContent = pwState.warn ? '⚠️' : pwState.locked ? '🔒' : '🔑';
  pwBubble.title = pwState.locked ? 'Jam Browser 계정이 잠겨 있어요 (잠금을 풀면 저장된 로그인을 쓸 수 있어요)' : `저장된 로그인 ${n}개`;
  if (pwState.warn) {
    css(pwBubble, { background: '#ffd43b' });
    pwBubble.title = `주의: 저장한 로그인 사이트 ${pwState.warn} 와 비슷한 다른 주소예요. 피싱일 수 있어요 (자동 입력 안 함)`;
  }
  pwBubble.addEventListener('mousedown', (e) => e.preventDefault(), true);
  pwBubble.addEventListener('click', (e) => {
    if (!e.isTrusted || pwState.locked || pwState.warn) return;
    e.preventDefault();
    e.stopPropagation();
    showPwMenu();
  });
  root.appendChild(pwBubble);
}

function showPwMenu() {
  if (pwMenu) pwMenu.remove();
  const { root } = getLayer();
  const r = pwFields.pw.getBoundingClientRect();
  pwMenu = css(document.createElement('div'), {
    position: 'absolute', left: `${r.left + window.scrollX}px`, top: `${r.bottom + window.scrollY + 4}px`, 'min-width': `${Math.max(200, r.width)}px`,
    background: '#1b1b1b', color: '#f2f2f2', 'border-radius': '8px', padding: '4px', 'box-shadow': '0 8px 24px rgba(0,0,0,.4)',
    font: '13px/1.4 "Segoe UI","Malgun Gothic",sans-serif', 'pointer-events': 'auto',
  });
  const head = css(document.createElement('div'), { padding: '4px 8px', color: '#a7a7a7', 'font-size': '11px' });
  head.textContent = 'Jam Browser 비밀번호 뱅크';
  pwMenu.appendChild(head);
  for (const acc of pwState.accounts) {
    const item = css(document.createElement('div'), { padding: '7px 10px', 'border-radius': '6px', cursor: 'pointer' });
    item.textContent = `🔑 ${acc.username || '(아이디 없음)'}`;
    item.addEventListener('mouseenter', () => css(item, { background: '#2e2e2e' }));
    item.addEventListener('mouseleave', () => css(item, { background: 'transparent' }));
    item.addEventListener('mousedown', (e) => e.preventDefault(), true);
    item.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.send('pw:fill-request', { id: acc.id });
      hidePwUi();
    });
    pwMenu.appendChild(item);
  }
  root.appendChild(pwMenu);
  if (typeof reportFocus === 'function') reportFocus(); // 미러링 중이면 영상을 잠시 멈추도록
}

document.addEventListener('mousedown', (e) => {
  // 닫힌 shadow 안의 요소는 document 쪽에서 보면 host 로만 보인다 → host 를 눌렀으면 메뉴(또는 🔑) 안쪽
  if (pwMenu && e.target !== layer?.host) {
    pwMenu.remove();
    pwMenu = null;
    if (typeof reportFocus === 'function') setTimeout(reportFocus, 0);
  }
}, true);

ipcRenderer.on('pw:available', (_e, s) => {
  pwState = { unlocked: !!s.unlocked, locked: !!s.locked, accounts: Array.isArray(s.accounts) ? s.accounts : [], warn: typeof s.warn === 'string' ? s.warn : null };
  showPwBubble();
});
ipcRenderer.on('pw:fill', (_e, { username, password }) => {
  if (!pwFields) return;
  if (pwFields.user && username) setFieldValue(pwFields.user, username);
  setFieldValue(pwFields.pw, password);
});

// 로그인할 때(제출 · Enter · 버튼) 아이디/비밀번호를 메인으로 보내 저장을 제안 (계정이 열려 있을 때만)
function captureLogin() {
  if (!pwFields || !pwState.unlocked) return;
  if (remoteTouched) return; // 다른 컴퓨터의 입력(화면 미러링 조작)이 들어온 페이지면 저장 제안 안 함
  const password = pwFields.pw.value;
  if (!password) return;
  const username = pwFields.user ? pwFields.user.value : '';
  const key = `${username}\u0000${password}`;
  if (key === lastCaptureKey && Date.now() - lastCaptureAt < 3000) return;
  lastCaptureKey = key;
  lastCaptureAt = Date.now();
  ipcRenderer.send('pw:captured', { username, password });
}

function watchLoginFields(f) {
  if (f.form) f.form.addEventListener('submit', captureLogin, true);
  f.pw.addEventListener('keydown', (e) => e.key === 'Enter' && captureLogin(), true);
  const scope = f.form || f.pw.parentElement?.parentElement || document;
  for (const b of scope.querySelectorAll('button, input[type="submit"]')) b.addEventListener('click', captureLogin, true);
}

const scanLoginFields = throttle(() => {
  const f = findLoginFields();
  if (!f) {
    pwFields = null;
    hidePwUi();
    return;
  }
  if (!pwFields || f.pw !== pwFields.pw) {
    pwFields = f;
    watchLoginFields(f);
    ipcRenderer.send('pw:form-found');
  } else showPwBubble();
}, 600);
window.addEventListener('DOMContentLoaded', () => {
  scanLoginFields();
  new MutationObserver(scanLoginFields).observe(document.documentElement, { childList: true, subtree: true });
});
window.addEventListener('resize', scanLoginFields);

// ======================================================================
// 화면 미러링 (호스트 쪽 탭)
//  - 메인이 원격 조작을 넣기 전에 "그 자리에 뭐가 있나"를 물어보면, 요소 정보만 알려 준다 (입력값은 절대 안 보냄)
//    판단은 메인이 shared/mirror.js 로 한다. 넣기로 하면 그 요소에 대해서만 잠깐 허락(arm)해 두고,
//    그 사이 다른 요소로 가는 누르기 · 키는 막는다 (페이지가 그 사이 바뀐 경우 대비)
//  - 다른 컴퓨터의 입력이 한 번이라도 들어온 페이지에서는 비밀번호 저장을 제안하지 않는다
//  - 호스트가 글자 칸에 입력하거나 비밀 칸 · 🔑 메뉴에 있으면 앱에 알린다 → 앱이 영상을 잠시 멈춤
// ======================================================================
let mirrorMode = false;
let remoteTouched = false;
let armed = null; // { kind: 'mouse' | 'key', el, until }

const ACT_SEL = 'a[href],button,input,select,textarea,label,summary,option,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="switch"],[role="option"],[onclick],[contenteditable=""],[contenteditable="true"]';
const NON_TEXT_INPUT = /^(button|submit|reset|image|checkbox|radio|range|color|file|hidden)$/i;

function deepAt(x, y) {
  let el = document.elementFromPoint(x, y);
  for (let i = 0; i < 8 && el; i++) {
    if (el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (inner && inner !== el) {
        el = inner;
        continue;
      }
    }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let doc = null;
      try {
        doc = el.contentDocument; // 같은 출처 iframe 만 안을 볼 수 있음
      } catch {}
      if (doc) {
        const r = el.getBoundingClientRect();
        x -= r.left + el.clientLeft;
        y -= r.top + el.clientTop;
        const inner = doc.elementFromPoint(x, y);
        if (inner) {
          el = inner;
          continue;
        }
      }
    }
    break;
  }
  return el;
}
function deepActive() {
  let a = document.activeElement;
  for (let i = 0; i < 8 && a; i++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    else if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
      let d = null;
      try {
        d = a.contentDocument;
      } catch {}
      if (d && d.activeElement && d.activeElement !== d.body) a = d.activeElement;
      else break;
    } else break;
  }
  return a;
}
const cut = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');
/** 요소 정보 (입력칸의 값은 절대 담지 않음) */
function describe(el) {
  if (!el || !el.tagName) return null;
  if (layer && el === layer.host) return { pwLayer: true };
  const tag = el.tagName.toLowerCase();
  if (tag === 'iframe' || tag === 'frame' || tag === 'embed' || tag === 'object') {
    return { tag, frame: cut(`${el.src || el.data || ''} ${el.name || ''} ${el.title || ''}`, 400) };
  }
  let act = el.closest ? el.closest(ACT_SEL) : null;
  if (!act) {
    try {
      if (getComputedStyle(el).cursor === 'pointer') act = el;
    } catch {}
  }
  const t = act || el;
  const ttag = t.tagName.toLowerCase();
  const editable = !!(t.isContentEditable || (ttag === 'input' && !NON_TEXT_INPUT.test(t.type || '')) || ttag === 'textarea');
  const form = t.form || (t.closest && t.closest('form'));
  const inLogin = !!(form && form.querySelector('input[type="password"]')) || !!(pwFields && (t === pwFields.user || t === pwFields.pw));
  const attr = (n) => (t.getAttribute ? t.getAttribute(n) : '') || '';
  let text = '';
  if (!editable) {
    try {
      text = ttag === 'input' ? String(t.value || '') : String(t.innerText || t.textContent || '');
    } catch {}
  }
  const img = t.querySelector ? t.querySelector('img[alt]') : null;
  const link = t.closest ? t.closest('a[href]') : null;
  // 글자 없는 그림 · 아이콘 버튼도 알아보도록: 클래스 이름, 그림 파일 이름, SVG 제목, aria-labelledby, data-* 이름
  const words = (s) => String(s || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_./#:?=&]+/g, ' ');
  const clsOf = (e) => (e ? (typeof e.className === 'string' ? e.className : (e.className && e.className.baseVal) || '') : '');
  const fileOf = (u) => {
    const m = /([^/?#]+?)(?:\.[a-z0-9]{2,5})?(?:[?#].*)?$/i.exec(String(u || ''));
    return m ? m[1] : '';
  };
  const icons = [];
  try {
    for (const i of t.querySelectorAll ? [...t.querySelectorAll('img[src], svg title, svg use, i[class], span[class*="icon"]')].slice(0, 6) : []) {
      if (i.tagName === 'IMG') icons.push(fileOf(i.getAttribute('src')));
      else if (i.tagName.toLowerCase() === 'title') icons.push(i.textContent);
      else if (i.tagName.toLowerCase() === 'use') icons.push(fileOf(i.getAttribute('href') || i.getAttribute('xlink:href')));
      else icons.push(clsOf(i));
    }
    if (ttag === 'input' && String(t.type).toLowerCase() === 'image') icons.push(fileOf(t.getAttribute('src')));
    const bg = getComputedStyle(t).backgroundImage;
    if (bg && bg !== 'none') icons.push(fileOf(/url\(["']?([^"')]+)/.exec(bg)?.[1]));
  } catch {}
  let lab = '';
  try {
    for (const id of attr('aria-labelledby').split(/\s+/).filter(Boolean).slice(0, 3)) lab += ` ${document.getElementById(id)?.textContent || ''}`;
  } catch {}
  const data = ['data-testid', 'data-test', 'data-qa', 'data-action', 'data-track', 'data-name', 'data-id'].map(attr).join(' ');
  return {
    tag: ttag,
    type: cut(String(t.type || ''), 20).toLowerCase(),
    act: !!act,
    editable,
    ac: cut(attr('autocomplete'), 60),
    name: cut(attr('name'), 80),
    id: cut(String(t.id || ''), 80),
    ph: cut(attr('placeholder'), 80),
    aria: cut(attr('aria-label'), 120),
    title: cut(attr('title'), 120),
    alt: cut((img && img.alt) || attr('alt'), 80),
    text: cut(text.trim(), 200),
    href: cut(link ? link.href : '', 300),
    action: cut(form ? form.getAttribute('action') || '' : '', 200),
    formPw: inLogin,
    cls: cut(words(`${clsOf(t)} ${clsOf(t.parentElement)}`), 200),
    icon: cut(words(icons.join(' ')), 200),
    lab: cut(lab.trim(), 120),
    data: cut(words(data), 120),
  };
}

ipcRenderer.on('mirror:probe', (_e, q) => {
  let d = null;
  let el = null;
  const mouse = String(q.kind || '').startsWith('mouse');
  try {
    el = mouse ? deepAt(Number(q.x), Number(q.y)) : deepActive();
    d = describe(el);
  } catch {}
  armed = { kind: mouse ? 'mouse' : 'key', el, until: Date.now() + 300 };
  remoteTouched = true; // 이 페이지엔 다른 컴퓨터의 입력이 들어옴 → 비밀번호 저장 제안 안 함
  ipcRenderer.send('mirror:probe-result', { id: q.id, d });
});
ipcRenderer.on('mirror:disarm', () => (armed = null));

const related = (a, b) => !!a && !!b && (a === b || (a.contains && a.contains(b)) || (b.contains && b.contains(a)));
function armedFor(kind) {
  if (!armed || armed.kind !== kind) return null;
  if (Date.now() > armed.until) {
    armed = null;
    return null;
  }
  return armed;
}
// 원격 누르기 · 키가 허락된 요소가 아닌 곳으로 가면 막는다
function guardRemote(kind) {
  return (e) => {
    const a = armedFor(kind);
    if (!a || !e.isTrusted) return;
    const target = (e.composedPath && e.composedPath()[0]) || e.target;
    if (kind === 'key' ? target === a.el || related(a.el, target) : related(a.el, target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
}
for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick']) window.addEventListener(t, guardRemote('mouse'), true);
for (const t of ['keydown', 'keypress', 'keyup']) window.addEventListener(t, guardRemote('key'), true);

// ---- 호스트가 입력 중 · 비밀 칸에 있는지 앱에 알림 (미러링 중일 때만) ----
let lastFocusKey = '';
function reportFocus() {
  if (!mirrorMode) return;
  let d = null;
  try {
    const a = deepActive();
    d = a && a !== document.body && a !== document.documentElement ? describe(a) : null;
  } catch {}
  if (pwMenu) d = { pwMenu: true };
  const key = JSON.stringify(d);
  if (key === lastFocusKey) return;
  lastFocusKey = key;
  send('mirror:focus', d);
}
const reportFocusSoon = () => setTimeout(reportFocus, 0);
document.addEventListener('focusin', reportFocusSoon, true);
document.addEventListener('focusout', reportFocusSoon, true);
const sendTyping = throttle(() => send('mirror:typing', {}), 150);
window.addEventListener(
  'keydown',
  (e) => {
    if (!mirrorMode || !e.isTrusted || armedFor('key')) return; // 원격 키는 호스트 입력이 아님
    const a = deepActive();
    if (!a) return;
    const d = describe(a);
    if (d && d.editable) sendTyping();
  },
  true
);

ipcRenderer.on('jam:mirror-mode', (_e, on) => {
  mirrorMode = !!on;
  lastFocusKey = '';
  applyMirrorLayer();
  if (mirrorMode) reportFocus();
});
// 미러링 중엔 참여자 커서 · 화면 사각형을 숨긴다 (영상에 같이 찍히지 않게)
function applyMirrorLayer() {
  if (!layer) return;
  try {
    void mirrorMode;
  } catch {
    return; // 아직 초기화 전
  }
  layer.views.style.display = mirrorMode ? 'none' : '';
  layer.cursorsBox.style.display = mirrorMode ? 'none' : '';
}

// ======================================================================
// 핑: Alt+클릭(📍) · Alt+Shift+클릭(⚠️) 또는 앱의 📍 버튼 → 다음 클릭 자리
//  - 그 자리를 요소 기준(커서와 같은 앵커)으로 보내서, 창 크기가 달라도 같은 곳에 표시
//  - 받은 핑은 반짝이는 표시 + 이름, 화면 밖이면 가장자리에 화살표(누르면 그 자리로 스크롤)
//  - 화면 미러링 중에도 숨기지 않음 (영상에 같이 보여야 하므로)
// ======================================================================
// 핑 종류 · 그림 · 핑 휠 (Alt 또는 G 를 누른 채 드래그해서 방향으로 고르기)
const PING_ICON = { here: '📍', what: '❓', look: '👀', warn: '⚠️', omw: '🏃' };
const PING_LABEL = { here: '여기', what: '뭐지?', look: '이거 봐', warn: '조심', omw: '갈게요' };
// 휠 방향: 위 = 조심, 아래 = 뭐지?, 오른쪽 = 이거 봐, 왼쪽 = 갈게요, 안 움직이면 = 여기
const WHEEL_DIRS = { up: 'warn', down: 'what', right: 'look', left: 'omw' };
const WHEEL_DEAD = 22; // 이만큼(px) 안 움직이면 가운데(📍)
let pingCfg = { on: false, key: 'alt' }; // 앱이 알려 줌: Jam 탭일 때만 켜짐
let pingMode = null; // { k } — 앱의 📍 버튼을 누른 뒤 다음 클릭
let swallowClick = 0;
let pingBox = null;
let pingEdge = null;
let gHeld = false;
let wheel = null; // { x, y, page: {x, y}, a, el, slices, k, quick }
const pings = new Map(); // id → { el, edge, until, pos }

// 노란 물음표 (직접 그린 그림 — 윈도우의 ❓ 이모지는 빨간색이라서)
function whatIcon(size) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const set = (el, attrs) => {
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  set(svg, { viewBox: '0 0 32 32', width: size, height: size });
  const mk = (tag, attrs) => svg.appendChild(set(document.createElementNS(SVG_NS, tag), attrs));
  mk('circle', { cx: 16, cy: 16, r: 14, fill: '#ffd43b', stroke: '#1d1d1d', 'stroke-width': 2.4 });
  mk('ellipse', { cx: 11.5, cy: 9.5, rx: 6, ry: 3.2, fill: '#fff', opacity: 0.38 });
  mk('path', { d: 'M11.6 12.4c0-2.7 2-4.5 4.5-4.5 2.6 0 4.5 1.7 4.5 3.9 0 3.5-4.3 3.6-4.3 6.9', fill: 'none', stroke: '#1d1d1d', 'stroke-width': 3.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  mk('circle', { cx: 16.3, cy: 23.7, r: 2.1, fill: '#1d1d1d' });
  return svg;
}
/** 핑 종류의 그림 (물음표는 그린 그림, 나머지는 이모지) */
function pingIcon(k, size) {
  if (k === 'what') return whatIcon(size);
  const s = css(document.createElement('span'), { font: `${Math.round(size * 0.86)}px/1 "Segoe UI Emoji",sans-serif`, display: 'inline-block', 'line-height': `${size}px` });
  s.textContent = PING_ICON[k] || '📍';
  return s;
}

function pingLayer() {
  const l = getLayer();
  if (!pingBox || !l.root.contains(pingBox)) {
    pingBox = document.createElement('div');
    pingEdge = css(document.createElement('div'), { position: 'fixed', inset: '0', 'pointer-events': 'none', 'z-index': '3' });
    l.root.append(pingBox, pingEdge);
  }
  return l;
}
function setPingCursor(on) {
  try {
    document.documentElement.style.cursor = on ? 'crosshair' : '';
  } catch {}
}

// ---- 핑 휠 ----
function wheelKind(dx, dy) {
  if (Math.hypot(dx, dy) < WHEEL_DEAD) return 'here';
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? WHEEL_DIRS.right : WHEEL_DIRS.left;
  return dy < 0 ? WHEEL_DIRS.up : WHEEL_DIRS.down;
}
function openWheel(e, quick) {
  const { root } = pingLayer();
  const el = css(document.createElement('div'), {
    // 화면 가장자리에서 눌러도 휠이 잘리지 않게 (방향은 누른 자리 기준 그대로)
    position: 'fixed', left: `${Math.min(Math.max(e.clientX, 96), Math.max(96, window.innerWidth - 96))}px`, top: `${Math.min(Math.max(e.clientY, 96), Math.max(96, window.innerHeight - 96))}px`, width: '0', height: '0', 'z-index': '5', 'pointer-events': 'none',
  });
  const disc = css(document.createElement('div'), {
    position: 'absolute', left: '-92px', top: '-92px', width: '184px', height: '184px', 'border-radius': '50%',
    background: 'radial-gradient(circle, rgba(20,20,22,.55) 0 30%, rgba(20,20,22,.78) 31% 100%)', border: '2px solid rgba(255,255,255,.25)',
    'box-shadow': '0 6px 24px rgba(0,0,0,.45)', 'backdrop-filter': 'blur(2px)',
  });
  disc.animate([{ transform: 'scale(.6)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], { duration: 120, easing: 'ease-out' });
  el.appendChild(disc);
  const pos = { here: [0, 0], warn: [0, -60], what: [0, 60], look: [60, 0], omw: [-60, 0] };
  const slices = {};
  for (const [k, [x, y]] of Object.entries(pos)) {
    const b = css(document.createElement('div'), {
      position: 'absolute', left: `${x - 30}px`, top: `${y - 24}px`, width: '60px', height: '48px', display: 'flex', 'flex-direction': 'column',
      'align-items': 'center', 'justify-content': 'center', gap: '1px', 'border-radius': '12px', transition: 'transform .08s, background .08s',
      color: '#fff', font: '600 11px/1.1 "Segoe UI","Malgun Gothic",sans-serif', 'text-shadow': '0 1px 2px rgba(0,0,0,.8)',
    });
    b.append(pingIcon(k, 24));
    const t = document.createElement('span');
    t.textContent = PING_LABEL[k];
    b.appendChild(t);
    el.appendChild(b);
    slices[k] = b;
  }
  const dot = css(document.createElement('div'), { position: 'absolute', left: '-4px', top: '-4px', width: '8px', height: '8px', 'border-radius': '50%', background: '#fff', opacity: '.8' });
  el.appendChild(dot);
  root.appendChild(el);
  const { w, h } = docSize();
  wheel = { x: e.clientX, y: e.clientY, page: { x: e.pageX / w, y: e.pageY / h }, a: anchorAt(e.clientX, e.clientY), el, dot, slices, k: quick || 'here', quick };
  highlightWheel();
}
function highlightWheel() {
  for (const [k, b] of Object.entries(wheel.slices)) {
    const on = k === wheel.k;
    css(b, { transform: on ? 'scale(1.18)' : 'scale(1)', background: on ? 'rgba(255,212,59,.28)' : 'transparent' });
  }
}
function closeWheel(sendIt) {
  const wl = wheel;
  wheel = null;
  if (!wl) return;
  wl.el.remove();
  setPingCursor(false);
  if (sendIt) send('jam:ping', { x: wl.page.x, y: wl.page.y, a: wl.a, k: wl.k });
}

window.addEventListener(
  'mousedown',
  (e) => {
    if (!e.isTrusted) return;
    if (wheel) {
      // 휠이 열린 채 오른쪽 버튼 → 취소
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.button === 2) closeWheel(false);
      return;
    }
    if (e.button !== 0 || !pingCfg.on) return;
    const held = pingCfg.key === 'g' ? gHeld : e.altKey;
    if (!pingMode && !held) return;
    if (armedFor && armedFor('mouse')) return; // 화면 미러링 원격 조작은 핑이 아님
    e.preventDefault();
    e.stopImmediatePropagation();
    swallowClick = Date.now() + 1500; // 뒤따르는 click 도 페이지에 안 가게
    pingMode = null;
    openWheel(e, e.shiftKey ? 'warn' : null);
  },
  true
);
window.addEventListener(
  'mousemove',
  (e) => {
    if (!wheel) return;
    const dx = e.clientX - wheel.x;
    const dy = e.clientY - wheel.y;
    const k = Math.hypot(dx, dy) < WHEEL_DEAD && wheel.quick ? wheel.quick : wheelKind(dx, dy);
    const r = Math.min(70, Math.hypot(dx, dy));
    const ang = Math.atan2(dy, dx);
    css(wheel.dot, { transform: `translate(${Math.cos(ang) * r}px, ${Math.sin(ang) * r}px)` });
    if (k !== wheel.k) {
      wheel.k = k;
      highlightWheel();
    }
  },
  true
);
window.addEventListener(
  'mouseup',
  (e) => {
    if (!wheel || e.button !== 0) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    closeWheel(true);
  },
  true
);
window.addEventListener(
  'contextmenu',
  (e) => {
    if (!wheel && Date.now() > swallowClick) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true
);
window.addEventListener(
  'click',
  (e) => {
    if (Date.now() < swallowClick) {
      swallowClick = 0;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true
);
const typingTarget = (t) => !!t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName || ''));
window.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && (pingMode || wheel)) {
      pingMode = null;
      closeWheel(false);
      setPingCursor(false);
      send('jam:ping-mode-off', {});
      return;
    }
    // G 를 누른 채 클릭 (설정에서 고른 경우만, 글자 칸에서는 아님)
    if (pingCfg.on && pingCfg.key === 'g' && e.code === 'KeyG' && !e.ctrlKey && !e.altKey && !e.metaKey && !typingTarget(deepActive())) {
      gHeld = true;
      if (!e.repeat) setPingCursor(true);
    }
  },
  true
);
window.addEventListener(
  'keyup',
  (e) => {
    if (e.code === 'KeyG' && gHeld) {
      gHeld = false;
      if (!wheel && !pingMode) setPingCursor(false);
    }
  },
  true
);
window.addEventListener('blur', () => {
  gHeld = false;
  closeWheel(false);
});
ipcRenderer.on('jam:ping-mode', (_e, d) => {
  pingMode = d && d.on ? { k: 'here' } : null;
  setPingCursor(!!pingMode);
});
// 앱이 알려 주는 핑 설정: Jam 탭일 때만 켜짐 (다른 탭의 Alt+클릭은 그대로 페이지로)
ipcRenderer.on('jam:ping-config', (_e, c) => {
  pingCfg = { on: !!(c && c.on), key: c && c.key === 'g' ? 'g' : 'alt' };
  if (!pingCfg.on) {
    pingMode = null;
    closeWheel(false);
    setPingCursor(false);
  }
});
window.addEventListener('DOMContentLoaded', () => send('jam:ping-hello', {}));

function placePing(id, pos, d) {
  const { root } = pingLayer();
  void root;
  const old = pings.get(id);
  if (old) {
    old.el.remove();
    old.edge.remove();
  }
  const color = /^#[0-9a-f]{6}$/i.test(d.color) ? d.color : '#2ee6a6';
  const el = css(document.createElement('div'), { position: 'absolute', left: `${pos.x}px`, top: `${pos.y}px`, width: '0', height: '0' });
  const ring = (delay) => {
    const r = css(document.createElement('div'), {
      position: 'absolute', left: '-22px', top: '-22px', width: '44px', height: '44px', 'border-radius': '50%',
      border: `3px solid ${color}`, 'box-sizing': 'border-box', opacity: '0',
    });
    r.animate([{ transform: 'scale(.4)', opacity: 1 }, { transform: 'scale(1.9)', opacity: 0 }], { duration: 1100, delay, iterations: Infinity, easing: 'ease-out' });
    return r;
  };
  const kind = PING_ICON[d.k] ? d.k : 'here';
  const pin = css(document.createElement('div'), {
    position: 'absolute', left: '-15px', top: '-34px', width: '30px', height: '30px', display: 'flex', 'align-items': 'center', 'justify-content': 'center',
    filter: 'drop-shadow(0 2px 2px rgba(0,0,0,.45))',
  });
  pin.appendChild(pingIcon(kind, 30));
  pin.animate([{ transform: 'translateY(-14px)' }, { transform: 'translateY(0)' }], { duration: 320, easing: 'cubic-bezier(.3,1.6,.6,1)' });
  const label = css(document.createElement('div'), {
    position: 'absolute', left: '14px', top: '-30px', padding: '2px 8px', 'border-radius': '999px', 'white-space': 'nowrap',
    background: color, color: '#0b0b0b', font: '600 12px/18px "Segoe UI","Malgun Gothic",sans-serif', 'box-shadow': '0 1px 4px rgba(0,0,0,.35)',
  });
  label.textContent = `${String(d.name || '').slice(0, 24)} · ${PING_LABEL[kind]}`;
  el.append(ring(0), ring(450), pin, label);
  pingBox.appendChild(el);
  // 화면 밖이면 가장자리 화살표 (누르면 그 자리로)
  const edge = css(document.createElement('div'), {
    position: 'absolute', left: '50%', transform: 'translateX(-50%)', padding: '4px 12px', 'border-radius': '999px', display: 'none',
    background: color, color: '#0b0b0b', font: '600 13px/20px "Segoe UI","Malgun Gothic",sans-serif', cursor: 'pointer',
    'pointer-events': 'auto', 'box-shadow': '0 2px 8px rgba(0,0,0,.4)', 'white-space': 'nowrap',
  });
  edge.addEventListener('mousedown', (e) => e.preventDefault(), true);
  edge.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    window.scrollTo({ top: Math.max(0, pos.y - window.innerHeight / 2), left: Math.max(0, pos.x - window.innerWidth / 2), behavior: 'smooth' });
  });
  pingEdge.appendChild(edge);
  const sec = Math.min(30, Math.max(2, Number(d.sec) || 6));
  const rec = { el, edge, pos, kind, name: label.textContent, until: Date.now() + sec * 1000 };
  pings.set(id, rec);
  updatePingEdges();
  setTimeout(() => {
    if (pings.get(id) !== rec) return;
    pings.delete(id);
    el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: 'forwards' });
    setTimeout(() => {
      el.remove();
      edge.remove();
    }, 320);
  }, sec * 1000);
  const onscreen = pos.y >= window.scrollY && pos.y <= window.scrollY + window.innerHeight;
  send('jam:ping-shown', { id, onscreen, k: kind });
}
function updatePingEdges() {
  for (const p of pings.values()) {
    const vy = p.pos.y - window.scrollY;
    const fill = (arrow) => {
      if (p.edge.dataset.dir === arrow) return;
      p.edge.dataset.dir = arrow;
      const ic = pingIcon(p.kind, 18);
      css(ic, { 'vertical-align': '-4px', margin: '0 4px' });
      p.edge.replaceChildren(arrow, ic, p.name);
    };
    if (vy < 0) {
      css(p.edge, { display: 'block', top: '8px', bottom: '' });
      fill('▲');
    } else if (vy > window.innerHeight) {
      css(p.edge, { display: 'block', top: '', bottom: '8px' });
      fill('▼');
    } else p.edge.style.display = 'none';
  }
}
window.addEventListener('scroll', throttle(updatePingEdges, 80), { passive: true });

// 받은 핑 (같은 페이지): 앵커로 자리를 찾고, 못 찾으면 문서 비율로
ipcRenderer.on('jam:ping', (_e, d) => {
  if (!d) return;
  const { w, h } = docSize();
  const pos = resolveAnchor(d.a) || { x: Number(d.x) * w, y: Number(d.y) * h };
  placePing(String(d.id || Math.random()), pos, d);
});
// 화면 미러링 핑: 보는 사람이 찍은 자리 (보이는 화면 비율) → 이 탭 위에 그림 → 영상으로 모두에게
ipcRenderer.on('jam:ping-view', (_e, d) => {
  if (!d) return;
  const pos = { x: window.scrollX + Number(d.vx) * window.innerWidth, y: window.scrollY + Number(d.vy) * window.innerHeight };
  placePing(String(d.id || Math.random()), pos, d);
});

// ======================================================================
// 🎞 숏폼 모아보기 (릴스 · 쇼츠 · 틱톡): 앱의 숏폼 화면이 'shortform:config' 를 보낸 탭에서만 동작.
//  - 지금 보는 영상이 끝까지 재생되면(반복 재생이면 한 바퀴 돌면) 다음 영상으로
//  - 소리 크기: 앱이 정한 값으로 모든 영상에 적용 (기본 25%)
//  - 숨김 · 자리 비움이면 영상을 멈추고, 풀리면 이어서
//  - 일반 탭에는 아무 영향 없음 (설정을 받기 전에는 아무것도 하지 않음)
// ======================================================================
(() => {
  let cfg = null; // { on, auto, sound, volume (0~1), noVideoSec, paused, idle }
  const H = location.hostname;
  let SITE = /(^|\.)instagram\.com$/.test(H) ? 'instagram'
    : /(^|\.)youtube\.com$/.test(H) ? 'youtube'
    : /(^|\.)tiktok\.com$/.test(H) ? 'tiktok' : 'other';
  // 자동 넘김을 하는 화면 (프로필 · 검색 같은 다른 화면에서는 쉼)
  function activePage() {
    const p = location.pathname;
    if (SITE === 'instagram') return /^\/reels?(\/|$)/.test(p);
    if (SITE === 'youtube') return /^\/shorts(\/|$)/.test(p);
    if (SITE === 'tiktok') return /^\/(foryou|following|friends|explore)?\/?$/.test(p) || /^\/@[^/]+\/(video|photo)\//.test(p);
    return false;
  }
  const PAGE_HINT = { instagram: '릴스 화면에서 넘겨요 (⌂)', youtube: '쇼츠 화면에서 넘겨요 (⌂)', tiktok: '추천 피드에서 넘겨요 (⌂)', other: '릴스 · 쇼츠 · 틱톡에서만 넘겨요 (⌂)' };
  const NEXT_BUTTONS = {
    youtube: ['#navigation-button-down button', 'button[aria-label="Next video"]', 'button[aria-label="다음 동영상"]'],
    tiktok: ['button[data-e2e="arrow-right"]', 'button[aria-label="Go to next video"]', 'button[aria-label="다음 동영상으로 이동"]', 'button[aria-label="다음 동영상"]'],
  };
  // 넘기는 방법 순서: 앞 방법이 안 먹혔으면(같은 영상에서 또 넘기게 되면) 그다음 방법으로
  const METHODS = { instagram: ['scroll', 'key'], youtube: ['button', 'key', 'scroll'], tiktok: ['button', 'key', 'scroll'], other: ['scroll', 'key'] };
  const LOADING_MAX = 15000; // 처음 영상이 이 시간 안에 안 나오면 '영상 없음' 으로 다룸 (첫 게시물이 사진인 경우)

  // ---------- 사용자 입력 ----------
  let ownKeyUntil = 0; // 넘기려고 보낸 ↓ 키는 사용자 입력이 아님
  let lastUserInput = 0;
  let lastActivitySent = 0;
  const onUserInput = (e) => {
    if (!cfg || !e.isTrusted) return;
    if (e.type === 'keydown' && Date.now() < ownKeyUntil) return;
    const now = Date.now();
    if (e.type !== 'pointermove') lastUserInput = now; // 사용자가 직접 되감기 등을 했는지 판단용
    if (now - lastActivitySent < 10000) return; // 자리 비움 판단용 알림은 10초에 한 번까지
    lastActivitySent = now;
    send('shortform:activity', now);
  };
  for (const ev of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'touchstart']) window.addEventListener(ev, onUserInput, { capture: true, passive: true });

  // ---------- 다 봤는지: 'ended' 또는 끝부분 → 처음으로 돌아감(반복 재생) ----------
  //  페이지 스크립트가 만든 가짜 이벤트(isTrusted=false)는 무시 (가짜 'ended' 로 ↓ 키 입력을 일으키지 못하게)
  const vstate = new WeakMap();
  const vs = (v) => {
    let s = vstate.get(v);
    if (!s) vstate.set(v, (s = { last: 0, loops: 0 }));
    return s;
  };
  const isVideo = (t) => t instanceof HTMLVideoElement;
  const isMedia = (t) => t instanceof HTMLMediaElement;
  document.addEventListener('ended', (e) => { if (cfg && e.isTrusted && isVideo(e.target)) vs(e.target).loops++; }, true);
  document.addEventListener('timeupdate', (e) => {
    const v = e.target;
    if (!cfg || !e.isTrusted || !isVideo(v)) return;
    const s = vs(v);
    const t = v.currentTime;
    const d = v.duration;
    if (Number.isFinite(d) && d > 0 && s.last >= Math.max(d * 0.75, d - 1.5) && t <= Math.min(1.5, d * 0.25)) s.loops++;
    s.last = t;
  }, true);
  // 사용자가 직접 앞으로 되감으면 반복으로 세지 않음 (반복 재생이 처음으로 가는 것과 구분: 방금 사용자 입력이 있었는지)
  document.addEventListener('seeking', (e) => {
    if (cfg && isVideo(e.target) && Date.now() - lastUserInput < 1500) vs(e.target).last = 0;
  }, true);
  // 같은 video 에 다른 영상이 들어오면 기록 초기화
  document.addEventListener('loadstart', (e) => {
    if (!cfg || !isMedia(e.target)) return;
    if (isVideo(e.target)) vs(e.target).last = 0;
    unmutedGen.delete(e.target);
  }, true);

  // ---------- 소리 크기 · 소리 켜기 ----------
  //  🔊 를 켤 때마다(soundGen) 사이트가 음소거로 시작한 영상을 한 번 소리 켬 (그 뒤 사이트에서 직접 끄면 그대로 둠).
  //  이 화면에 사용자 동작이 한 번도 없으면 브라우저가 소리 있는 재생을 막으므로 건드리지 않음 (앱의 🔊 버튼이 동작을 넘겨 줌)
  let soundGen = 0;
  const unmutedGen = new WeakMap();
  function applyVolume(m) {
    if (!cfg || !isMedia(m)) return;
    const want = Math.min(1, Math.max(0, Number(cfg.volume)));
    if (Number.isFinite(want) && Math.abs(m.volume - want) > 0.005) {
      try { m.volume = want; } catch {}
    }
    if (cfg.sound && m.muted && unmutedGen.get(m) !== soundGen && navigator.userActivation && navigator.userActivation.hasBeenActive) {
      unmutedGen.set(m, soundGen);
      m.muted = false;
    }
  }
  // 숨김 · 자리 비움 동안 새로 재생을 시작하면(사이트 자동재생) 바로 멈춤
  const holding = () => !!(cfg && (cfg.paused || cfg.idle));
  const heldMedia = new Set(); // 멈춘 동안 우리가 세운 영상 → 풀리면 다시 재생
  document.addEventListener('play', (e) => {
    const m = e.target;
    if (!isMedia(m)) return;
    if (holding()) {
      heldMedia.add(m);
      m.pause();
      return;
    }
    applyVolume(m);
  }, true);
  for (const ev of ['loadedmetadata', 'volumechange']) document.addEventListener(ev, (e) => applyVolume(e.target), true);
  const allMedia = () => document.querySelectorAll('video, audio');
  const applyAllVolumes = () => allMedia().forEach(applyVolume);
  function hold(on) {
    if (on) {
      for (const m of allMedia()) {
        if (!m.paused) {
          heldMedia.add(m);
          m.pause();
        }
      }
    } else {
      for (const m of heldMedia) if (m.isConnected) m.play().catch(() => {});
      heldMedia.clear();
    }
  }

  // ---------- 지금 영상 ----------
  function visiblePx(r) {
    const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
    const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
    return h * w;
  }
  const bigVideos = () => [...document.querySelectorAll('video')].filter((v) => {
    const r = v.getBoundingClientRect();
    if (r.width <= 120 || r.height <= 120) return false;
    const st = getComputedStyle(v);
    return st.visibility !== 'hidden' && Number(st.opacity) > 0.05;
  });
  // 가장 많이 보이는 영상, 재생 중인 영상을 먼저 (미리 불러 둔 영상 · 배경용 영상보다)
  function mostVisibleVideo() {
    let best = null;
    let bestScore = 0;
    for (const v of bigVideos()) {
      const px = visiblePx(v.getBoundingClientRect());
      if (!px) continue;
      const score = px * (!v.paused ? 2 : 1) * (v.readyState > 0 ? 1 : 0.5);
      if (score > bestScore) { best = v; bestScore = score; }
    }
    return best;
  }
  const identity = (v) => location.href + '|' + (v ? v.currentSrc : '');

  const cur = { video: null, id: null, since: 0, base: 0, kicked: false };
  let cooldownUntil = 0;
  let lastAdvanceId = null;
  let methodIdx = 0;
  let noVideoSince = 0;
  let seenVideo = false; // 페이지를 불러오는 중에 '영상 없음' 으로 넘기지 않게
  let pageSince = 0; // 자동 넘김 화면에 들어온 때 (처음 불러오기 상한용)
  let pendingNextAt = 0; // 다 본 뒤 조금(무작위 0.6~2.2초) 있다가 넘김 — 기계처럼 딱딱 넘기지 않게
  const resetCurrent = () => { cur.video = null; cur.id = null; noVideoSince = 0; pendingNextAt = 0; };
  function setCurrent(v, now) {
    cur.video = v;
    cur.id = identity(v);
    cur.since = now;
    cur.kicked = false;
    cur.base = v ? vs(v).loops : 0;
    pendingNextAt = 0;
  }
  function pickCurrent(now) {
    const v = mostVisibleVideo();
    if (v !== cur.video || (v && identity(v) !== cur.id)) setCurrent(v, now);
    return v;
  }
  const isTyping = () => {
    const a = document.activeElement;
    return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  };
  function scrollParent(node) {
    for (let p = node && node.parentElement; p && p !== document.body; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight + 20) return p;
    }
    return null;
  }
  function tryMethod(m, v) {
    if (m === 'button') {
      for (const sel of NEXT_BUTTONS[SITE] || []) {
        for (const b of document.querySelectorAll(sel)) {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && !b.disabled) { b.click(); return true; }
        }
      }
      return false;
    }
    if (m === 'key') { ownKeyUntil = Date.now() + 1500; send('shortform:key', 'Down'); return true; } // 앱이 진짜 ↓ 키 입력을 보냄
    if (m === 'scroll') {
      // 기준: 지금 영상, 없으면(사진 게시물) 화면 가운데 요소
      const anchor = v || document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      if (anchor) {
        const r = anchor.getBoundingClientRect();
        const below = bigVideos()
          .filter((o) => o !== v && o.getBoundingClientRect().top > r.top + Math.min(r.height, innerHeight) * 0.5)
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        if (below.length) { below[0].scrollIntoView({ behavior: 'smooth', block: 'center' }); return true; }
      }
      const sc = scrollParent(anchor);
      if (sc) sc.scrollBy({ top: sc.clientHeight, behavior: 'smooth' });
      else window.scrollBy({ top: innerHeight, behavior: 'smooth' });
      return true;
    }
    return false;
  }
  function goNext(now) {
    const v = cur.video;
    const id = identity(v);
    const list = METHODS[SITE];
    // 같은 영상에서 또 넘기게 됐으면(지난 방법이 안 먹힘) 지난번에 실제로 쓴 방법의 다음부터
    const start = id === lastAdvanceId ? methodIdx + 1 : 0;
    lastAdvanceId = id;
    for (let i = 0; i < list.length; i++) {
      const k = (start + i) % list.length;
      if (tryMethod(list[k], v)) {
        methodIdx = k;
        send('shortform:next', list[k]);
        break;
      }
    }
    cooldownUntil = now + 1500;
    resetCurrent();
  }
  const fmt = (s) => {
    if (!Number.isFinite(s)) return '--:--';
    s = Math.floor(s);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  let lastStatus = '';
  const status = (t) => { if (t !== lastStatus) { lastStatus = t; send('shortform:status', t); } };

  function tick() {
    if (!cfg) return;
    applyAllVolumes();
    if (cfg.paused) return status('숨김 — 멈춤');
    if (cfg.idle) { pendingNextAt = 0; return status('💤 자리 비움 — 멈춤 (마우스를 움직이면 다시)'); }
    if (!cfg.on || !cfg.auto) { resetCurrent(); return status('자동 넘김 꺼짐'); }
    if (!activePage()) {
      resetCurrent();
      seenVideo = false;
      pageSince = 0;
      return status(PAGE_HINT[SITE]);
    }
    if (document.hidden) { pendingNextAt = 0; return status('창이 최소화돼서 멈춤'); }
    if (isTyping()) { pendingNextAt = 0; return status('입력 중이라 잠시 멈춤'); }
    const now = performance.now();
    if (!pageSince) pageSince = now;
    if (now < cooldownUntil) return;
    const v = pickCurrent(now);
    if (!v) {
      if (!seenVideo && now - pageSince < LOADING_MAX) return status('영상 불러오는 중…');
      if (!noVideoSince) noVideoSince = now;
      const left = cfg.noVideoSec - (now - noVideoSince) / 1000;
      if (left <= 0) { noVideoSince = 0; return goNext(now); }
      return status(`🖼 영상 없음 — ${Math.ceil(left)}초 후 다음`);
    }
    noVideoSince = 0;
    seenVideo = true;
    if (now - cur.since < 1000) cur.base = vs(v).loops; // 막 바뀐 직후의 반복 기록은 기준점으로만
    // 다 봄: 한 바퀴 돌았거나, 반복이 아닌 영상이 끝나 멈춰 있음 (넘기기가 안 먹혀 같은 영상에 남은 경우도)
    if (vs(v).loops > cur.base || (v.ended && !v.loop)) {
      if (!pendingNextAt) pendingNextAt = now + 600 + Math.random() * 1600;
      if (now >= pendingNextAt) return goNext(now);
    }
    // 자동재생이 막혀 처음에 멈춰 있으면 한 번 재생 시도
    if (!cur.kicked && v.paused && !v.ended && v.currentTime < 0.3 && now - cur.since > 3000) {
      cur.kicked = true;
      v.play().catch(() => {});
    }
    status(`🎬 ${fmt(v.currentTime)} / ${fmt(v.duration)}${v.paused && v.currentTime > 0.3 ? ' (일시정지됨)' : ''}`);
  }

  let timer = null;
  ipcRenderer.on('shortform:config', (_e, c) => {
    if (!c || typeof c !== 'object') return;
    // 자동 테스트: 내 PC 의 흉내 페이지(127.0.0.1 · localhost)에서만 어느 사이트처럼 다룰지 앱이 정할 수 있음
    if (typeof c.testSite === 'string' && Object.prototype.hasOwnProperty.call(METHODS, c.testSite) && /^(127\.0\.0\.1|localhost)$/.test(H)) SITE = c.testSite;
    const prev = cfg;
    const wasHolding = holding();
    cfg = {
      on: !!c.on,
      auto: c.auto !== false,
      sound: !!c.sound,
      volume: Number.isFinite(Number(c.volume)) ? Number(c.volume) : 0.25,
      noVideoSec: Math.min(60, Math.max(2, Number(c.noVideoSec) || 8)),
      paused: !!c.paused,
      idle: !!c.idle, // 자리 비움: 앱이 오래 아무 입력이 없다고 알려 줌
    };
    if (cfg.sound && !(prev && prev.sound)) soundGen++; // 🔊 를 켤 때마다 음소거된 영상을 다시 한 번 켬
    // 숨김 · 자리 비움이면 재생 중인 영상을 모두 멈추고, 풀리면 이어서
    if (holding() !== wasHolding) hold(holding());
    // 넘기기 상태는 켜고 끄기 · 숨김 · 자리 비움이 바뀔 때만 처음부터 (소리 크기 등을 바꿔도 기다리던 넘김은 그대로)
    if (!prev || prev.on !== cfg.on || prev.auto !== cfg.auto || prev.paused !== cfg.paused || prev.idle !== cfg.idle) resetCurrent();
    applyAllVolumes();
    if (!timer) timer = setInterval(tick, 400);
  });
  ipcRenderer.on('shortform:skip', () => {
    if (!cfg) return;
    const now = performance.now();
    pickCurrent(now);
    goNext(now);
  });
})();
