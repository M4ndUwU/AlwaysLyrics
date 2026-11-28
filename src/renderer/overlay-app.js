const rootEl = document.getElementById('overlay-root');
const titleEl = document.getElementById('overlay-title');
const timeEl = document.getElementById('overlay-time');
const artistEl = document.getElementById('overlay-artist');
const matchMetaEl = document.getElementById('overlay-match-meta');
const coverEl = document.getElementById('overlay-cover');
const linesEl = document.getElementById('lines');
const statusEl = document.getElementById('overlay-status');

let lyricProgress = 0;
let timeline = [];
let lyricRows = [];
let activeIndex = -1;
let scrollFrame = 0;

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function hexToRgba(hex, alpha) {
  const h = String(hex || '#000000').replace('#', '');
  if (h.length !== 6) return `rgba(12, 14, 22, ${alpha})`;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function applyOverlayStylePayload(p) {
  if (!p || typeof p !== 'object') return;
  const head = Number(p.overlayHeadFontPx);
  const lyric = Number(p.overlayLyricFontPx);
  const headPx = Number.isFinite(head) ? Math.min(40, Math.max(10, head)) : 17;
  const lyricPx = Number.isFinite(lyric) ? Math.min(40, Math.max(10, lyric)) : 16;
  const root = document.documentElement;
  root.style.setProperty('--overlay-head-font', `${headPx}px`);
  root.style.setProperty('--overlay-lyric-font', `${lyricPx}px`);
  const bg = typeof p.overlayPanelBgColor === 'string' ? p.overlayPanelBgColor : '#0c0e16';
  const headC = typeof p.overlayHeadTextColor === 'string' ? p.overlayHeadTextColor : '#f2f2f2';
  const headBg = typeof p.overlayHeadBgColor === 'string' ? p.overlayHeadBgColor : '#1a2234';
  const lyricC = typeof p.overlayLyricTextColor === 'string' ? p.overlayLyricTextColor : '#ffffff';
  const lyricBg = typeof p.overlayLyricBgColor === 'string' ? p.overlayLyricBgColor : '#1a1f2f';
  root.style.setProperty('--overlay-bg-a', hexToRgba(bg, 0.92));
  root.style.setProperty('--overlay-bg-b', hexToRgba(bg, 0.84));
  root.style.setProperty('--overlay-head-fg', headC);
  root.style.setProperty('--overlay-head-bg', hexToRgba(headBg, 0.46));
  root.style.setProperty('--overlay-head-muted', hexToRgba(headC, 0.62));
  root.style.setProperty('--overlay-lyric-fg', lyricC);
  root.style.setProperty('--overlay-lyric-dim', hexToRgba(lyricC, 0.42));
  root.style.setProperty('--overlay-lyric-bg', hexToRgba(lyricBg, 0.38));
  root.style.setProperty('--overlay-lyric-active-bg', hexToRgba(lyricBg, 0.62));
  root.style.setProperty('--overlay-lyric-active-border', hexToRgba(lyricC, 0.35));
  const headRgbSpeed = Number(p.overlayHeadRgbSpeedSec);
  root.style.setProperty(
    '--overlay-rgb-head-speed',
    `${Number.isFinite(headRgbSpeed) ? Math.min(8, Math.max(0.4, headRgbSpeed)) : 3.2}s`
  );
  if (rootEl) {
    const fill = p.overlayFillWindowBackground !== false;
    rootEl.classList.toggle('overlay-root--fill', fill);
    rootEl.classList.toggle('overlay-rgb-head', p.overlayHeadTextRgb === true);
  }
  scheduleScroll();
}

function updateTimeLabel(progress, duration) {
  const label = duration > 0 ? `${formatMs(progress)} / ${formatMs(duration)}` : formatMs(progress);
  if (timeEl.textContent !== label) timeEl.textContent = label;
}

function renderMatchMeta(payload) {
  if (!matchMetaEl) return;
  const tuna = payload?.metaTuna;
  const mm = payload?.metaMatch;
  if (!mm || !tuna) {
    matchMetaEl.textContent = '';
    matchMetaEl.classList.add('hidden');
    return;
  }
  const same =
    (mm.title || '') === (tuna.title || '') && (mm.artist || '') === (tuna.artist || '');
  if (same) {
    matchMetaEl.textContent = '';
    matchMetaEl.classList.add('hidden');
    return;
  }
  matchMetaEl.textContent = `적용 가사 · ${mm.title || '—'} · ${mm.artist || '—'}`;
  matchMetaEl.classList.remove('hidden');
}

function renderHeadFromPayload(payload) {
  const tuna = payload?.metaTuna;
  const m = payload?.meta;
  const cover = typeof payload?.coverUrl === 'string' ? payload.coverUrl.trim() : '';
  if (coverEl) {
    if (cover) {
      if (coverEl.getAttribute('src') !== cover) {
        coverEl.src = cover;
        coverEl.classList.remove('hidden');
      }
    } else {
      coverEl.removeAttribute('src');
      coverEl.classList.add('hidden');
    }
  }
  if (tuna) {
    if (titleEl) titleEl.textContent = tuna.title || '';
    if (artistEl) artistEl.textContent = tuna.artist || '';
  } else if (m) {
    if (titleEl) titleEl.textContent = m.title || '';
    if (artistEl) artistEl.textContent = m.artist || '';
  } else {
    if (titleEl) titleEl.textContent = 'AlwaysLyrics';
    if (artistEl) artistEl.textContent = '';
  }
  renderMatchMeta(payload);
}

function renderLines(lyric) {
  timeline = buildLyricTimeline(lyric);
  const fragment = document.createDocumentFragment();
  lyricRows = timeline.map(({ lines }) => {
    const row = document.createElement('div');
    row.className = 'line dim';
    const [main, ...extras] = lines;
    row.textContent = main || '';
    for (const extra of extras) {
      const sub = document.createElement('div');
      sub.className = 'line-extra';
      sub.textContent = extra;
      row.appendChild(sub);
    }
    fragment.appendChild(row);
    return row;
  });
  linesEl.replaceChildren(fragment);
  linesEl.scrollTo({ top: 0, behavior: 'instant' });
  activeIndex = -1;
  updateActiveLine();
}

function updateActiveLine() {
  const nextIndex = findActiveLyricIndex(timeline, lyricProgress);
  if (nextIndex === activeIndex) return;
  const previous = lyricRows[activeIndex];
  previous?.classList.replace('active', 'dim');
  previous?.removeAttribute('aria-current');
  activeIndex = nextIndex;
  const active = lyricRows[activeIndex];
  active?.classList.replace('dim', 'active');
  active?.setAttribute('aria-current', 'true');
  scheduleScroll();
}

function scheduleScroll() {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    const line = lyricRows[activeIndex - 1];
    linesEl.scrollTop = line?.offsetTop || 0;
  });
}

const api = window.overlayApi;

(async function bootstrapOverlayStyle() {
  let receivedStyle = false;
  api?.onOverlayStyle?.((payload) => {
    receivedStyle = true;
    applyOverlayStylePayload(payload);
  });
  try {
    const style = await api?.getOverlayStyle?.();
    if (!receivedStyle) applyOverlayStylePayload(style);
  } catch {
    /* ignore */
  }
})();

coverEl.addEventListener('error', () => coverEl.classList.add('hidden'));
window.addEventListener('resize', scheduleScroll);

if (api?.onLyric) {
  api.onLyric((payload) => {
    renderHeadFromPayload(payload);
    renderLines(payload?.lyric);
  });
}
api?.onLyricStatus?.(({ state }) => {
  const labels = {
    idle: '재생 대기 중',
    loading: '가사 불러오는 중…',
  };
  statusEl.textContent = labels[state] || '';
  statusEl.classList.toggle('hidden', !labels[state]);
  timeEl.classList.toggle('hidden', state === 'idle');
  scheduleScroll();
});
if (api?.onPlayback) {
  api.onPlayback((p) => {
    lyricProgress = p.lyricProgress;
    updateTimeLabel(p.progress, p.duration);
    updateActiveLine();
  });
}
