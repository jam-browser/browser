'use strict';
/* global el, $ */
// 🎞 숏폼 모아보기: 인스타 릴스 · 유튜브 쇼츠 · 틱톡을 한 화면에 나란히 띄우고, 영상이 끝나면 저절로 다음 영상으로
//  - 각 화면은 보통 탭과 같은 webview (partition persist:jam) → 로그인 · Google 로그인 대책 · 패스키 설정 · 사이트 보호가 탭과 똑같이 적용되고 로그인도 탭과 같이 씀
//  - 넘기기 · 소리 크기는 webview-preload.js 의 '숏폼 모아보기' 부분이 함 (이 화면이 보낸 설정을 받은 webview 에서만)
//  - 소리: 화면마다 따로 켜고 끔 (여러 개 동시에 가능). 크기는 화면마다 0~100, 기본은 "100 = 실제 25%" 이고 설정에서 제한을 풀 수 있음
//  - 숏폼 화면을 닫거나 탭을 누르면 숨겨지고(영상 멈춤 · 소리 끔), 🎞 를 다시 누르면 이어서

const shortform = (() => {
  const SITES = [
    { id: 'instagram', name: 'Instagram 릴스', home: 'https://www.instagram.com/reels/', host: /(^|\.)instagram\.com$/ },
    { id: 'youtube', name: 'YouTube 쇼츠', home: 'https://www.youtube.com/shorts', host: /(^|\.)youtube\.com$/ },
    { id: 'tiktok', name: 'TikTok', home: 'https://www.tiktok.com/foryou', host: /(^|\.)tiktok\.com$/ },
  ];
  const CAP = 0.25; // 기본 최대 소리: 화면 소리 100 = 실제 25%
  const DEFAULTS = {
    auto: true, // 전체 자동 넘김
    noVideoSec: 8, // 영상 없는 게시물(사진 등)은 몇 초 뒤 넘길지
    uncapped: false, // 소리 제한 풀기 (100 = 실제 100%)
    idleMin: 30, // 이 시간 동안 아무 입력이 없으면 자리 비움으로 보고 멈춤 (계정 보호: 사람이 없을 때 몇 시간씩 돌지 않게)
    panes: Object.fromEntries(SITES.map((s) => [s.id, { show: true, auto: true, sound: s.id === 'instagram', volume: 100 }])),
  };
  const KEY = 'jam-shortform';
  const load = () => {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY)) || {}; } catch {}
    const panes = {};
    for (const s of SITES) {
      const p = { ...DEFAULTS.panes[s.id], ...((saved.panes || {})[s.id] || {}) };
      p.volume = Math.min(100, Math.max(0, Math.round(Number(p.volume))));
      if (!Number.isFinite(p.volume)) p.volume = 100;
      panes[s.id] = p;
    }
    const noVideoSec = Math.min(60, Math.max(2, Math.round(Number(saved.noVideoSec) || DEFAULTS.noVideoSec)));
    const idleMin = Math.min(240, Math.max(5, Math.round(Number(saved.idleMin) || DEFAULTS.idleMin)));
    return { auto: saved.auto !== false, noVideoSec, uncapped: saved.uncapped === true, idleMin, panes };
  };
  const settings = load();
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {}
  };

  let shown = false;
  let idle = false; // 자리 비움으로 멈춘 상태
  let lastActivity = Date.now();
  const panes = {}; // id → { site, node, wv, ready, statusEl, btn }
  let built = false;
  const testSites = {}; // 자동 테스트: 흉내 페이지를 어느 사이트로 다룰지 (127.0.0.1 에서만 받아 줌)

  // ---------- 화면 ----------
  const root = el('div', { id: 'shortform', hidden: true });
  const top = el('div', { class: 'sf-top' });
  const grid = el('div', { class: 'sf-grid' });
  root.append(top, grid);
  $('#views').append(root);

  const allBtn = el('button', { class: 'sf-btn', id: 'sf-auto', title: '세 화면 모두 자동 넘김 켜기/끄기' });
  const noVideo = el('input', { type: 'number', min: '2', max: '60', id: 'sf-novideo' });
  const uncap = el('input', { type: 'checkbox', id: 'sf-uncap' });
  const idleInput = el('input', { type: 'number', min: '5', max: '240', id: 'sf-idle' });
  const showBoxes = SITES.map((s) => {
    const cb = el('input', { type: 'checkbox', 'data-id': s.id });
    cb.addEventListener('change', () => {
      settings.panes[s.id].show = cb.checked;
      save();
      if (cb.checked) ensurePane(s);
      render();
      pushAll();
    });
    return el('label', { class: 'sf-check' }, cb, s.name);
  });
  top.append(
    el('b', { class: 'sf-title' }, '🎞 숏폼 모아보기'),
    allBtn,
    el('span', { class: 'sf-checks' }, showBoxes),
    el('label', { class: 'sf-check', title: '사진 게시물처럼 영상이 없으면 이 시간 뒤에 넘겨요' }, '영상 없으면', noVideo, '초 뒤 넘김'),
    el('label', { class: 'sf-check', title: '기본은 화면 소리 100 이 실제 25% 예요. 켜면 100 = 실제 100%' }, uncap, '소리 제한 풀기'),
    el('label', { class: 'sf-check', title: '자리를 비운 채 몇 시간씩 넘기지 않게 (계정 보호). 마우스를 움직이면 다시 시작해요' }, '입력 없으면', idleInput, '분 뒤 멈춤'),
    el('span', { class: 'sf-hint' }, '처음 한 번은 각 화면에서 로그인 (탭과 같은 로그인) · 소리는 화면마다 🔊'),
    el('button', { class: 'sf-btn', title: '숏폼 화면 닫기 (영상 멈춤)', onclick: () => hide() }, '✕ 닫기')
  );
  allBtn.addEventListener('click', () => {
    settings.auto = !settings.auto;
    save();
    render();
    pushAll();
  });
  noVideo.addEventListener('change', () => {
    settings.noVideoSec = Math.min(60, Math.max(2, Math.round(Number(noVideo.value) || DEFAULTS.noVideoSec)));
    noVideo.value = settings.noVideoSec; // 범위 밖 값은 고친 값으로 보여 줌
    save();
    render();
    pushAll();
  });
  idleInput.addEventListener('change', () => {
    settings.idleMin = Math.min(240, Math.max(5, Math.round(Number(idleInput.value) || DEFAULTS.idleMin)));
    idleInput.value = settings.idleMin;
    save();
    render();
    checkIdle();
  });
  uncap.addEventListener('change', () => {
    settings.uncapped = uncap.checked;
    save();
    render();
    pushAll();
  });

  // 실제 소리 크기 (0~1)
  const realVolume = (id) => (settings.panes[id].volume / 100) * (settings.uncapped ? 1 : CAP);

  function ensurePane(site) {
    if (panes[site.id]) return panes[site.id];
    const statusEl = el('span', { class: 'sf-status' }, '불러오는 중…');
    const mk = (a, title, text) => el('button', { class: 'sf-btn', 'data-a': a, title }, text);
    const btn = {
      auto: mk('auto', '이 화면 자동 넘김 켜기/끄기', ''),
      sound: mk('sound', '이 화면 소리 켜기/끄기 (여러 화면 동시에 켤 수 있어요)', ''),
      skip: mk('skip', '지금 바로 다음 영상', '⏭'),
      back: mk('back', '뒤로', '←'),
      home: mk('home', '처음 화면으로 (릴스 · 쇼츠 · 추천)', '⌂'),
      reload: mk('reload', '새로고침', '↻'),
    };
    const vol = el('input', { type: 'range', min: '0', max: '100', step: '1', class: 'sf-vol', 'data-a': 'volume' });
    const volText = el('span', { class: 'sf-vol-text' });
    const wv = document.createElement('webview');
    wv.setAttribute('partition', 'persist:jam'); // 탭과 같은 로그인
    wv.setAttribute('allowpopups', ''); // 로그인 팝업 등은 main 이 새 탭으로 엶
    wv.setAttribute('src', site.home);
    const node = el(
      'div',
      { class: 'sf-pane', 'data-site': site.id },
      el('div', { class: 'sf-bar' }, el('span', { class: 'sf-name' }, site.name), statusEl, btn.auto, btn.sound, vol, volText, btn.skip, btn.back, btn.home, btn.reload),
      wv
    );
    const p = { site, node, wv, ready: false, statusEl, btn, vol, volText };
    panes[site.id] = p;

    wv.addEventListener('dom-ready', () => {
      p.ready = true;
      applyMute(p);
      push(p);
    });
    wv.addEventListener('did-navigate', () => push(p)); // 새 문서마다 설정 다시 보냄
    wv.addEventListener('ipc-message', (e) => {
      if (e.channel === 'shortform:status') statusEl.textContent = String(e.args[0] || '');
      else if (e.channel === 'shortform:activity') noteActivity();
      else if (e.channel === 'shortform:key') onKeyRequest(p, e.args[0]);
    });
    btn.auto.addEventListener('click', () => {
      settings.panes[site.id].auto = !settings.panes[site.id].auto;
      save();
      render();
      push(p);
    });
    btn.sound.addEventListener('click', () => {
      settings.panes[site.id].sound = !settings.panes[site.id].sound;
      save();
      render();
      applyMute(p);
      // 소리를 켜면: 이 버튼 클릭을 칸 안의 사용자 동작으로 넘겨 줌 → 사이트가 음소거로 시작한 영상도 소리를 켤 수 있음
      //  (브라우저는 사용자 동작이 없던 페이지에서 소리 켜기를 막음). 웹페이지 쪽 코드는 실행하지 않음
      if (settings.panes[site.id].sound && p.ready) p.wv.executeJavaScript('0', true).catch(() => {}).finally(() => push(p));
      else push(p);
    });
    vol.addEventListener('input', () => {
      settings.panes[site.id].volume = Math.min(100, Math.max(0, Math.round(Number(vol.value))));
      render();
      push(p);
    });
    vol.addEventListener('change', save);
    btn.skip.addEventListener('click', () => p.ready && wv.send('shortform:skip'));
    btn.back.addEventListener('click', () => p.ready && wv.canGoBack() && wv.goBack());
    btn.home.addEventListener('click', () => (p.ready ? wv.loadURL(site.home).catch(() => {}) : wv.setAttribute('src', site.home)));
    btn.reload.addEventListener('click', () => p.ready && wv.reload());
    // 화면 순서는 SITES 순서대로
    const after = SITES.slice(SITES.indexOf(site) + 1).map((s) => panes[s.id]?.node).find(Boolean);
    grid.insertBefore(node, after || null);
    return p;
  }

  // 페이지가 ↓ 키를 요청함 (사이트의 "다음" 버튼이 없을 때): 진짜 키 입력이라 사용자 동작으로 취급되므로 엄격하게 확인
  //  - 페이지가 보낼 수 있는 키는 ↓ 하나 · 숏폼 화면과 이 칸이 보이고 자동 넘김 중 · 자리 비움 아님
  //  - 이 칸의 사이트 주소일 때만 (테스트 흉내 페이지는 127.0.0.1) · 0.8초에 한 번까지
  function onKeyRequest(p, key) {
    const s = settings.panes[p.site.id];
    if (key !== 'Down' || !p.ready || !shown || idle || !s.show || !settings.auto || !s.auto) return;
    let host = '';
    try { host = new URL(p.wv.getURL()).hostname; } catch {}
    if (!(p.site.host.test(host) || (testSites[p.site.id] && host === '127.0.0.1'))) return;
    const now = Date.now();
    if (now - (p.lastKeyAt || 0) < 800) return;
    p.lastKeyAt = now;
    p.wv.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
    p.wv.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
  }

  function applyMute(p) {
    if (!p.ready) return;
    const s = settings.panes[p.site.id];
    try { p.wv.setAudioMuted(!shown || idle || !s.show || !s.sound); } catch {}
  }
  function push(p) {
    if (!p.ready) return;
    const s = settings.panes[p.site.id];
    try {
      p.wv.send('shortform:config', {
        on: true,
        auto: settings.auto && s.auto,
        sound: s.sound,
        volume: realVolume(p.site.id),
        noVideoSec: settings.noVideoSec,
        paused: !shown || !s.show,
        idle,
        ...(testSites[p.site.id] ? { testSite: testSites[p.site.id] } : {}),
      });
    } catch {}
  }
  function pushAll() {
    for (const p of Object.values(panes)) {
      applyMute(p);
      push(p);
    }
  }

  function render() {
    allBtn.textContent = settings.auto ? '▶ 자동 넘김 ON' : '⏸ 자동 넘김 OFF';
    allBtn.classList.toggle('on', settings.auto);
    if (document.activeElement !== noVideo) noVideo.value = settings.noVideoSec;
    if (document.activeElement !== idleInput) idleInput.value = settings.idleMin;
    uncap.checked = settings.uncapped;
    for (const box of showBoxes) {
      const cb = box.querySelector('input');
      cb.checked = settings.panes[cb.dataset.id].show;
    }
    for (const p of Object.values(panes)) {
      const s = settings.panes[p.site.id];
      p.node.hidden = !s.show;
      p.node.classList.toggle('sound', s.sound);
      p.btn.auto.textContent = s.auto ? '자동' : '수동';
      p.btn.auto.classList.toggle('on', s.auto && settings.auto);
      p.btn.sound.textContent = s.sound ? '🔊' : '🔇';
      p.btn.sound.classList.toggle('on', s.sound);
      if (document.activeElement !== p.vol) p.vol.value = s.volume;
      p.volText.textContent = `${Math.round(realVolume(p.site.id) * 100)}%`;
      p.vol.title = `소리 크기 ${s.volume} (실제 ${Math.round(realVolume(p.site.id) * 100)}%${settings.uncapped ? '' : ' · 100 = 실제 25%, 위에서 제한 풀기'})`;
    }
    grid.dataset.count = String(SITES.filter((s) => settings.panes[s.id].show).length);
    $('#shortform-btn')?.classList.toggle('active', shown);
  }

  function show() {
    lastActivity = Date.now();
    idle = false;
    if (!built) {
      built = true;
      for (const s of SITES) if (settings.panes[s.id].show) ensurePane(s);
    }
    shown = true;
    root.hidden = false;
    render();
    pushAll();
  }
  function hide() {
    if (!shown) return;
    shown = false;
    root.hidden = true;
    render();
    pushAll(); // 영상 멈춤 · 소리 끔
  }

  // ---------- 자리 비움 ----------
  //  숏폼 화면 · 앱 화면에서의 마우스 · 키보드 입력(사이트가 알려 줌, 넘기려고 보낸 ↓ 키는 빼고)이 settings.idleMin 분 동안 없으면 멈춤
  function noteActivity() {
    lastActivity = Date.now();
    if (idle) checkIdle();
  }
  function checkIdle() {
    const now = shown && Date.now() - lastActivity > settings.idleMin * 60000;
    if (now === idle) return;
    idle = now;
    pushAll();
  }
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel']) document.addEventListener(ev, noteActivity, { capture: true, passive: true });
  setInterval(checkIdle, 5000);

  $('#shortform-btn')?.addEventListener('click', () => (shown ? hide() : show()));
  render();

  // 숏폼 화면이 보일 때 단축키는 뒤에 숨은 탭이 아니라 숏폼 칸에 (F5 · Alt+← · Alt+→ · F12) · Ctrl+W 는 숏폼 닫기
  function onShortcut(action) {
    if (!shown) return false;
    const p = Object.values(panes).find((x) => x.wv === document.activeElement && x.ready);
    switch (action) {
      case 'close-tab': hide(); return true;
      case 'reload': if (p) p.wv.reload(); return true;
      case 'back': if (p && p.wv.canGoBack()) p.wv.goBack(); return true;
      case 'forward': if (p && p.wv.canGoForward()) p.wv.goForward(); return true;
      case 'devtools': if (p) p.wv.openDevTools(); return true;
      case 'find': case 'zoom-in': case 'zoom-out': case 'zoom-reset': case 'bookmark': return true; // 숨은 탭에 적용되지 않게
      default: return false;
    }
  }

  return {
    show,
    hide,
    onShortcut,
    isShown: () => shown,
    // 테스트용: 각 화면 상태
    debug: () => Object.fromEntries(Object.values(panes).map((p) => [p.site.id, { ready: p.ready, status: p.statusEl.textContent, url: p.ready ? p.wv.getURL() : p.wv.getAttribute('src'), volume: realVolume(p.site.id), sound: settings.panes[p.site.id].sound, show: settings.panes[p.site.id].show }])),
    // 테스트용: 마지막 입력 시각을 옮겨 자리 비움 확인
    _setLastActivity: (t) => { lastActivity = t; checkIdle(); },
    isIdle: () => idle,
    // 테스트용: 다른 주소로 (테스트 사이트)
    _setHomes: (map) => {
      for (const s of SITES) {
        if (!map[s.id]) continue;
        s.home = map[s.id];
        testSites[s.id] = s.id;
      }
    },
  };
})();
window.shortform = shortform;
