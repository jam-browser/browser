// E2E: 🎞 숏폼 모아보기 — 흉내 페이지(릴스 · 쇼츠 · 틱톡)를 세 칸에 띄우고 확인
//   1) 세 칸이 보통 탭과 같은 웹페이지 처리(Chrome 모양 UA · Sec-CH-UA 브랜드)를 받는지 → 로그인 대책이 그대로 적용됨
//   2) 소리 크기: 기본 100 = 실제 25% · 화면마다 슬라이더 · 제한 풀기
//   3) 소리 켜기: 여러 칸 동시에 (webview 음소거 상태)
//   4) 영상이 끝나면 다음으로: 쇼츠는 "다음" 버튼, 릴스는 스크롤, 틱톡은 진짜 ↓ 키 입력 · 두 번 넘기지 않음
//   5) 자리 비움이면 멈추고, 마우스를 움직이면 다시
//   6) 숨기면 멈춤 + 모두 음소거 · 탭을 누르면 숨겨짐
const http = require('http');
const P = require('./ports');
const WebSocket = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SITE_PORT = Number(process.env.JAM_E2E_SHORT_PORT) > 0 ? Number(process.env.JAM_E2E_SHORT_PORT) : 8767;
const BASE = `http://127.0.0.1:${SITE_PORT}`;

// ---------- 흉내 페이지 ----------
// 영상은 페이지가 캔버스를 2초 녹화해서 만듦 (반복 재생 · 음소거 자동재생, 실제 사이트처럼)
const COMMON = `
window.__adv = [];
async function makeClip(sec) {
  const c = document.createElement('canvas'); c.width = 240; c.height = 400;
  const g = c.getContext('2d');
  const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm' });
  const chunks = []; rec.ondataavailable = (e) => chunks.push(e.data);
  const t0 = performance.now();
  const draw = () => { g.fillStyle = '#246'; g.fillRect(0, 0, 240, 400); g.fillStyle = '#fff'; g.font = '30px sans-serif'; g.fillText(((performance.now() - t0) / 1000).toFixed(1), 70, 200); if (rec.state === 'recording') setTimeout(draw, 33); };
  rec.start(); draw();
  await new Promise((r) => setTimeout(r, sec * 1000));
  rec.stop(); await new Promise((r) => (rec.onstop = r));
  return URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
}
// MediaRecorder 영상은 길이가 Infinity 로 나와서 실제 길이를 알아냄
function fixDuration(v) {
  return new Promise((res) => {
    const go = () => {
      if (v.duration !== Infinity) return res();
      v.currentTime = 1e101;
      v.addEventListener('durationchange', function f() { if (v.duration === Infinity) return; v.removeEventListener('durationchange', f); v.currentTime = 0; res(); });
    };
    if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
  });
}
function makeVideo(src) {
  const v = document.createElement('video');
  v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true; v.src = src;
  fixDuration(v).then(() => v.play().catch(() => {}));
  return v;
}
`;
const page = (title, body, script) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;height:100%;background:#000;color:#fff;font-family:sans-serif;overflow:hidden}
.stage{height:100vh;display:flex;align-items:center;justify-content:center}video{width:240px;height:400px;background:#123}
#wrap{height:100vh;overflow-y:scroll;scroll-snap-type:y mandatory}.item{height:100vh;scroll-snap-align:center;display:flex;align-items:center;justify-content:center}</style>
</head><body>${body}<script>${COMMON}${script}</script></body></html>`;

const PAGES = {
  // 쇼츠: 영상 하나 + "다음 동영상" 버튼 → 주소 /shorts/N+1
  shorts: page('shorts', '<div class="stage" id="stage"></div><div id="navigation-button-down" style="position:fixed;right:10px;top:50%"><button>▼</button></div>', `
    (async () => {
      const src = await makeClip(2);
      let n = Number(location.pathname.split('/')[2]) || 1;
      const show = () => document.getElementById('stage').replaceChildren(makeVideo(src));
      show();
      document.querySelector('#navigation-button-down button').onclick = () => { n++; history.pushState(null, '', '/shorts/' + n); window.__adv.push(['button', Date.now()]); show(); };
    })();`),
  // 릴스: 스크롤 컨테이너에 영상 여러 개 → 가운데 영상이 바뀌면 주소 /reels/N
  reels: page('reels', '<div id="wrap"></div>', `
    (async () => {
      const src = await makeClip(2);
      const wrap = document.getElementById('wrap');
      for (let i = 1; i <= 12; i++) { const d = document.createElement('div'); d.className = 'item'; d.dataset.n = i; d.append(makeVideo(src)); wrap.append(d); }
      let cur = 1;
      setInterval(() => {
        const mid = innerHeight / 2;
        const it = [...wrap.children].find((x) => { const r = x.getBoundingClientRect(); return r.top <= mid && r.bottom >= mid; });
        const n = it ? Number(it.dataset.n) : cur;
        if (n !== cur) { cur = n; history.replaceState(null, '', '/reels/' + n + '/'); window.__adv.push(['scroll', Date.now()]); }
      }, 100);
    })();`),
  // 틱톡: 버튼 없음, ↓ 키(진짜 입력만)로 다음 → 주소 /@u/video/N
  foryou: page('foryou', '<div class="stage" id="stage"></div>', `
    (async () => {
      const src = await makeClip(2);
      let n = 1;
      const show = () => document.getElementById('stage').replaceChildren(makeVideo(src));
      show();
      window.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' || !e.isTrusted) return;
        n++; history.pushState(null, '', '/@u/video/' + n); window.__adv.push(['key', Date.now()]); show();
      });
    })();`),
};
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  const html = p.startsWith('/shorts') ? PAGES.shorts : p.startsWith('/reels') ? PAGES.reels : p.startsWith('/foryou') || p.startsWith('/@u/') ? PAGES.foryou : null;
  if (!html) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});

// ---------- CDP ----------
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    ws.once('error', reject);
    ws.once('open', () => resolve({
      ev: (e) => new Promise((r) => {
        const i = ++id;
        pending.set(i, (m) => r(m.result?.exceptionDetails ? { __error: m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text } : m.result?.result?.value));
        ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } }));
      }),
      close: () => ws.close(),
    }));
  });
}
async function appPage(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const t = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page' && /renderer[\\/]index\.html/.test(x.url));
      if (t) return connect(t.webSocketDebuggerUrl);
    } catch {}
    await sleep(500);
  }
  throw new Error('no app page');
}
// 숏폼 칸(webview) 안: 주소에 이 글자가 들어간 대상
async function panePage(port, re) {
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const t = list.find((x) => x.type === 'webview' && re.test(x.url));
    if (t) return connect(t.webSocketDebuggerUrl);
    await sleep(500);
  }
  throw new Error(`no webview for ${re}`);
}
const step = (s) => console.log('✓', s);
function expect(cond, msg) { if (!cond) throw new Error(msg); }
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last && !last.__error) return last;
    await sleep(300);
  }
  throw new Error(`timed out: ${what} (last: ${JSON.stringify(last)})`);
}

(async () => {
  await new Promise((r) => server.listen(SITE_PORT, '127.0.0.1', r));
  const A = await appPage(P.host);
  for (let i = 0; i < 40; i++) {
    if (await A.ev(`typeof account==='object' && !document.querySelector('#ls-welcome').hidden`)) break;
    await sleep(500);
  }
  await A.ev(`document.querySelector('#ls-skip').click(); 1`);
  await sleep(1500);
  expect(await A.ev(`!!document.querySelector('#shortform-btn')`), 'no 🎞 button in the toolbar');

  // 흉내 페이지로 열기 (설정은 처음 상태: 세 칸 · 인스타만 소리 · 소리 100 = 실제 25%)
  await A.ev(`localStorage.removeItem('jam-shortform'); shortform._setHomes({ instagram: '${BASE}/reels/', youtube: '${BASE}/shorts/1', tiktok: '${BASE}/foryou' }); document.querySelector('#shortform-btn').click(); 1`);
  await waitFor(() => A.ev(`(() => { const d = shortform.debug(); return Object.values(d).length === 3 && Object.values(d).every((p) => p.ready && p.status.startsWith('🎬')) && d; })()`), 30000, 'three panes playing');
  step('🎞 opens three panes (reels · shorts · tiktok) and each reports the playing video');

  // 1) 보통 탭과 같은 처리: UA 에 Electron 없음 · 브랜드에 Google Chrome (로그인 대책이 이 칸에도 적용)
  const yt = await panePage(P.host, /\/shorts\//);
  const ig = await panePage(P.host, /\/reels\//);
  const tt = await panePage(P.host, /\/(foryou|@u\/)/);
  const ua = await yt.ev(`({ ua: navigator.userAgent, brands: (navigator.userAgentData && navigator.userAgentData.brands || []).map((b) => b.brand) })`);
  expect(!/Electron|jam-browser/i.test(ua.ua), `pane UA still shows Electron: ${ua.ua}`);
  expect(ua.brands.includes('Google Chrome'), `pane brands miss Google Chrome: ${ua.brands}`);
  step('panes get the same web identity as normal tabs (Chrome UA + Google Chrome brand) → same login handling');

  // 2) 소리 크기
  const vol = (c) => c.ev(`(() => { const v = document.querySelector('video'); return v ? Math.round(v.volume * 100) : -1; })()`);
  await waitFor(async () => (await vol(yt)) === 25 && (await vol(ig)) === 25 && (await vol(tt)) === 25, 5000, 'default volume 25%');
  step('default volume: slider 100 = real 25% on every video');
  await A.ev(`(() => { const r = document.querySelector('.sf-pane[data-site="youtube"] .sf-vol'); r.value = 40; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); return 1; })()`);
  await waitFor(async () => (await vol(yt)) === 10 && (await vol(ig)) === 25, 5000, 'youtube slider 40 → 10%');
  await A.ev(`document.querySelector('#sf-uncap').click(); 1`);
  await waitFor(async () => (await vol(yt)) === 40 && (await vol(ig)) === 100, 5000, 'uncapped → 40% / 100%');
  await A.ev(`document.querySelector('#sf-uncap').click(); 1`);
  await waitFor(async () => (await vol(yt)) === 10, 5000, 'capped again');
  // 사이트가 소리를 바꿔도 앱이 정한 값으로 돌아옴
  await yt.ev(`document.querySelector('video').volume = 1; 1`);
  await waitFor(async () => (await vol(yt)) === 10, 3000, 'site volume change overridden');
  step('per-pane slider · "소리 제한 풀기" (100 = real 100%) · site volume changes snap back');

  // 3) 소리 여러 칸 동시에
  const muted = () => A.ev(`(() => { const o = {}; document.querySelectorAll('.sf-pane').forEach((p) => { o[p.dataset.site] = p.querySelector('webview').isAudioMuted(); }); return o; })()`);
  let m = await muted();
  expect(m.instagram === false && m.youtube === true && m.tiktok === true, `default mute state wrong: ${JSON.stringify(m)}`);
  await A.ev(`document.querySelector('.sf-pane[data-site="youtube"] [data-a="sound"]').click(); document.querySelector('.sf-pane[data-site="tiktok"] [data-a="sound"]').click(); 1`);
  m = await waitFor(async () => { const x = await muted(); return !x.instagram && !x.youtube && !x.tiktok && x; }, 3000, 'three panes with sound');
  // 🔊 를 누르면 사이트가 음소거로 시작한 영상도 소리가 켜짐 (칸 안을 한 번도 누르지 않았어도)
  await waitFor(async () => (await yt.ev(`document.querySelector('video').muted`)) === false && (await tt.ev(`document.querySelector('video').muted`)) === false, 5000, 'site-muted video unmuted by 🔊');
  await A.ev(`document.querySelector('.sf-pane[data-site="tiktok"] [data-a="sound"]').click(); 1`);
  m = await waitFor(async () => { const x = await muted(); return !x.instagram && !x.youtube && x.tiktok && x; }, 3000, 'tiktok muted again');
  step('sound on in 2–3 panes at once, each toggled on its own; 🔊 also unmutes the site’s muted video');

  // 칸 하나 숨기기: 그 칸은 음소거 + 멈춤, 다시 보이면 이어서
  await A.ev(`document.querySelector('#shortform .sf-checks input[data-id="instagram"]').click(); 1`);
  await waitFor(async () => (await muted()).instagram === true, 3000, 'hidden pane muted');
  await waitFor(async () => (await ig.ev(`[...document.querySelectorAll('video')].every((v) => v.paused)`)) === true, 3000, 'hidden pane paused');
  await A.ev(`document.querySelector('#shortform .sf-checks input[data-id="instagram"]').click(); 1`);
  await waitFor(async () => (await muted()).instagram === false && (await ig.ev(`[...document.querySelectorAll('video')].some((v) => !v.paused)`)) === true, 5000, 'pane shown again plays');
  step('hiding one pane mutes and pauses it; showing it again resumes');

  // 4) 다 보면 다음으로 (2초 영상 · 넘기기 전 0.6~2.2초 · 넘긴 뒤 1.5초 쉼 → 한 번에 약 4~6초)
  const advs = async () => ({ yt: await yt.ev('window.__adv.length'), ig: await ig.ev('window.__adv.length'), tt: await tt.ev('window.__adv.length') });
  const before = await advs();
  const t0 = Date.now();
  await waitFor(async () => { const a = await advs(); return a.yt > before.yt + 1 && a.ig > before.ig + 1 && a.tt > before.tt + 1 && a; }, 30000, 'each pane advanced twice');
  const secs = (Date.now() - t0) / 1000;
  const after = await advs();
  const kinds = { yt: await yt.ev('window.__adv.map((a) => a[0]).join()'), ig: await ig.ev('window.__adv.map((a) => a[0]).join()'), tt: await tt.ev('window.__adv.map((a) => a[0]).join()') };
  expect(/^(button,?)+$/.test(kinds.yt), `shorts should use the next button: ${kinds.yt}`);
  expect(/^(scroll,?)+$/.test(kinds.ig), `reels should scroll: ${kinds.ig}`);
  expect(/^(key,?)+$/.test(kinds.tt), `tiktok should get a real ↓ key: ${kinds.tt}`);
  // 두 번씩 넘기지 않음: 2초 영상이면 넘김 사이가 최소 ~3초
  const gaps = async (c) => c.ev(`window.__adv.slice(1).map((a, i) => a[1] - window.__adv[i][1])`);
  for (const [k, c] of [['yt', yt], ['ig', ig], ['tt', tt]]) {
    const g = await gaps(c);
    expect(g.every((x) => x > 2800), `${k} advanced twice in a row: gaps ${g}`);
  }
  step(`videos advance after they finish (${secs.toFixed(0)}s for 2+ each · shorts=button · reels=scroll · tiktok=real ↓ key · no double skips) ${JSON.stringify(after)}`);

  // 반복하지 않는 영상: 끝나서 멈춰 있으면 넘김
  const n0 = await tt.ev('window.__adv.length');
  await tt.ev(`(() => { const v = document.querySelector('video'); v.loop = false; v.currentTime = 0; return 1; })()`);
  await waitFor(async () => (await tt.ev('window.__adv.length')) > n0, 10000, 'non-looping video advances after it ends');
  step('a non-looping video that ends also advances');

  // ⏭ 바로 다음
  const s0 = await yt.ev('window.__adv.length');
  await A.ev(`document.querySelector('.sf-pane[data-site="youtube"] [data-a="skip"]').click(); 1`);
  await waitFor(async () => (await yt.ev('window.__adv.length')) > s0, 3000, '⏭ skip');
  step('⏭ skips right away');

  // 5) 자리 비움
  await A.ev(`shortform._setLastActivity(Date.now() - 31 * 60000); 1`);
  await waitFor(() => A.ev(`shortform.isIdle() && Object.values(shortform.debug()).every((p) => p.status.includes('자리 비움'))`), 3000, 'idle pause');
  const idleBefore = await advs();
  await waitFor(async () => (await yt.ev(`document.querySelector('video').paused`)) === true && (await muted()).youtube === true, 3000, 'idle pauses + mutes');
  await sleep(7000);
  const idleAfter = await advs();
  expect(JSON.stringify(idleBefore) === JSON.stringify(idleAfter), `advanced while idle: ${JSON.stringify(idleBefore)} → ${JSON.stringify(idleAfter)}`);
  await A.ev(`document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); 1`);
  await waitFor(() => A.ev(`!shortform.isIdle() && Object.values(shortform.debug()).every((p) => p.status.startsWith('🎬'))`), 5000, 'resume after input');
  await waitFor(async () => (await yt.ev(`document.querySelector('video').paused`)) === false, 3000, 'video plays again after idle');
  step('no input for the set minutes → all panes stop advancing, pause and mute ("자리 비움"); moving the mouse resumes');

  // 6) 숨기기: 멈춤 + 모두 음소거, 다시 열면 이어서 · 탭을 누르면 숨겨짐
  await A.ev(`document.querySelector('#shortform .sf-top button:last-child').click(); 1`);
  await waitFor(async () => { const x = await muted(); return x.instagram && x.youtube && x.tiktok; }, 3000, 'all muted when hidden');
  await waitFor(async () => (await yt.ev(`document.querySelector('video').paused`)) === true && (await ig.ev(`[...document.querySelectorAll('video')].every((v) => v.paused || v.getBoundingClientRect().bottom < 0 || v.getBoundingClientRect().top > innerHeight)`)) === true, 3000, 'videos paused when hidden');
  expect(await A.ev(`document.querySelector('#shortform').hidden`), 'shortform still visible after close');
  await A.ev(`document.querySelector('#shortform-btn').click(); 1`);
  await waitFor(async () => (await yt.ev(`document.querySelector('video').paused`)) === false, 3000, 'resumes when shown again');
  await A.ev(`activateTab(activeTab); 1`);
  expect(await A.ev(`document.querySelector('#shortform').hidden`), 'clicking a tab did not hide shortform');
  // Ctrl+W (닫기 단축키)는 숏폼만 닫고 뒤의 탭은 그대로
  await A.ev(`document.querySelector('#shortform-btn').click(); 1`);
  const tabCount = await A.ev('tabs.length');
  expect(await A.ev(`shortform.onShortcut('close-tab') && document.querySelector('#shortform').hidden`), 'close-tab shortcut did not close shortform');
  expect((await A.ev('tabs.length')) === tabCount, 'close-tab shortcut closed a hidden tab');
  expect((await A.ev(`shortform.onShortcut('reload')`)) === false, 'shortcuts should go to tabs when shortform is closed');
  step('closing (✕, picking a tab or Ctrl+W) pauses and mutes all panes without touching tabs; 🎞 resumes');

  // 설정 저장
  const saved = await A.ev(`JSON.parse(localStorage.getItem('jam-shortform'))`);
  expect(saved && saved.panes.youtube.volume === 40 && saved.panes.youtube.sound === true && saved.uncapped === false, `settings not saved: ${JSON.stringify(saved)}`);
  step('settings are remembered');

  for (const c of [A, yt, ig, tt]) c.close();
  server.close();
  console.log('\nE2E shortform OK');
  process.exit(0);
})().catch((e) => {
  console.error('E2E FAILED:', e.message || e);
  process.exit(1);
});
