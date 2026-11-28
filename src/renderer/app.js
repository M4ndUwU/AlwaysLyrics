function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function init() {
  const api = window.alwaysLyrics;
  if (!api?.onNowPlaying) {
    const el = $('connect-server-error');
    if (el) {
      el.textContent = 'preload 연결 실패 — 앱을 다시 시작해 주세요.';
      el.classList.remove('hidden');
    }
    return;
  }

  const idlePanel = $('idle-panel');
  const trackPanel = $('track-panel');
  const coverEl = $('cover');
  const titleEl = $('track-title');
  const artistsEl = $('track-artists');
  const progressEl = $('track-progress');
  const stateEl = $('track-state');
  const startupEl = $('startup-login');
  const lyricTabStatus = $('lyric-tab-status');
  const trackSourceWrap = $('track-source-wrap');
  const trackUrlBtn = $('track-url-btn');
  const progressBar = $('track-progress-bar');
  const connectionStatus = $('connection-status');
  const lyricMain = $('live-lyric-main');
  const lyricExtra = $('live-lyric-extra');
  let activeTab = 'connect';
  let playbackProgress = 0;
  let lyricState = 'idle';
  let lyricTimeline = [];
  let activeLyricIndex = -2;
  let lastCoverUrl = '';
  let serverState = 'waiting';
  let tunaStats = null;

  const tabs = [...document.querySelectorAll('.tab-btn[data-tab]')];
  function showTab(id) {
    if (activeTab === id) return;
    activeTab = id;
    for (const button of tabs) {
      const active = button.dataset.tab === id;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      $(button.getAttribute('aria-controls')).classList.toggle('is-active', active);
    }
    if (id === 'lyrics') scheduleLyricsCurrentRefresh();
  }

  function initTabs() {
    const nav = document.querySelector('.tabs-nav');
    nav.addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn[data-tab]');
      if (!btn) return;
      showTab(btn.dataset.tab);
    });
    nav.addEventListener('keydown', (e) => {
      const index = tabs.indexOf(e.target);
      if (index < 0) return;
      const destinations = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (!Object.hasOwn(destinations, e.key)) return;
      e.preventDefault();
      const next = tabs[destinations[e.key]];
      showTab(next.dataset.tab);
      next.focus();
    });
    $('open-lyrics-settings').addEventListener('click', () => {
      showTab('lyrics');
      $('tab-btn-lyrics').focus();
    });
  }

  function renderLiveLyric() {
    const index = findActiveLyricIndex(lyricTimeline, playbackProgress);
    if (index === activeLyricIndex) return;
    activeLyricIndex = index;
    const labels = {
      idle: '동기 가사 대기 중',
      loading: '가사 불러오는 중…',
      ok: '첫 가사를 기다리는 중…',
      empty: '동기 가사를 찾지 못했어요.',
      error: '가사를 불러오지 못했어요.',
      'no-provider': '가사 모듈을 사용할 수 없어요.',
    };
    const [line, ...extras] = lyricTimeline[index]?.lines || [];
    lyricMain.textContent = line || labels[lyricState];
    lyricMain.classList.toggle('lyric-placeholder', !line);
    lyricExtra.textContent = extras.join('\n');
    lyricExtra.classList.toggle('hidden', extras.length === 0);
  }

  function renderProgress(progress, duration, lyricProgress) {
    const knownDuration = duration > 0;
    const label = knownDuration ? `${formatMs(progress)} / ${formatMs(duration)}` : formatMs(progress);
    if (progressEl.textContent !== label) progressEl.textContent = label;
    progressBar.classList.toggle('hidden', !knownDuration);
    const value = knownDuration ? Math.min(1, Math.max(0, progress / duration)) : 0;
    if (progressBar.value !== value) progressBar.value = value;
    if (Number.isFinite(lyricProgress)) playbackProgress = lyricProgress;
    renderLiveLyric();
  }

  /** @param {'idle'|'ok'|'loading'|'empty'|'error'|'no-provider'} state @param {string} [detail] */
  function setLyricStatusUi(state, detail) {
    lyricState = state;
    activeLyricIndex = -2;
    renderLiveLyric();
    if (!lyricTabStatus) return;
    if (state === 'idle' || state === 'ok') {
      lyricTabStatus.textContent = '';
      lyricTabStatus.classList.add('hidden');
      return;
    }
    const labels = {
      loading: '가사 불러오는 중…',
      empty: '동기 가사 없음',
      error: '가사 오류',
      'no-provider': 'MusixMatch 모듈 오류',
    };
    let t = labels[state] || state;
    if (detail && (state === 'empty' || state === 'error' || state === 'no-provider')) {
      t += ` — ${detail}`;
    }
    lyricTabStatus.textContent = t;
    lyricTabStatus.classList.remove('hidden');
  }

  function setServerPill(kind, text) {
    serverState = kind;
    const errEl = $('connect-server-error');
    if (errEl.textContent !== text) errEl.textContent = text;
    errEl.classList.toggle('hidden', kind !== 'error');
    renderConnection();
  }

  function renderConnection() {
    const state = serverState === 'ready'
      ? tunaStats?.lastReject ? 'invalid' : tunaStats?.validTunaPosts ? 'connected' : 'waiting'
      : serverState;
    const labels = {
      waiting: serverState === 'ready' ? 'Tuna 수신 대기' : '서버 확인 중',
      invalid: 'Tuna 형식 확인 필요',
      connected: 'Tuna 연결됨',
      error: '수신 서버 오류',
    };
    if (connectionStatus.textContent !== labels[state]) connectionStatus.textContent = labels[state];
    connectionStatus.dataset.state = state;
    const stats = $('connection-stats');
    const label = tunaStats?.httpHits
      ? `HTTP 요청 ${tunaStats.httpHits}건 · 유효 Tuna ${tunaStats.validTunaPosts}건`
      : '아직 HTTP 요청이 없어요.';
    if (stats.textContent !== label) stats.textContent = label;
    const reject = $('connection-reject');
    const problem = tunaStats?.lastReject || '';
    if (reject.textContent !== problem) reject.textContent = problem;
    reject.classList.toggle('hidden', !problem);
  }

  function updateAnchorButtons(anchor) {
    document.querySelectorAll('#overlay-anchor-grid .anchor-btn').forEach((b) => {
      const selected = b.dataset.anchor === anchor;
      b.classList.toggle('active', selected);
      b.setAttribute('aria-pressed', String(selected));
    });
  }

  /** @param {any} s */
  function applyOverlayFields(s) {
    const disp = $('overlay-display');
    if (disp) {
      disp.value = s.overlayDisplayId == null || s.overlayDisplayId === '' ? '' : String(s.overlayDisplayId);
    }
    const ow = $('overlay-width');
    const oh = $('overlay-height');
    if (ow && s.overlayWidth != null) ow.value = String(s.overlayWidth);
    if (oh && s.overlayHeight != null) oh.value = String(s.overlayHeight);
    const mt = $('overlay-mt');
    const ml = $('overlay-ml');
    const mr = $('overlay-mr');
    const mb = $('overlay-mb');
    if (mt && s.overlayMarginTop != null) mt.value = String(s.overlayMarginTop);
    if (ml && s.overlayMarginLeft != null) ml.value = String(s.overlayMarginLeft);
    if (mr && s.overlayMarginRight != null) mr.value = String(s.overlayMarginRight);
    if (mb && s.overlayMarginBottom != null) mb.value = String(s.overlayMarginBottom);
    const ohf = $('overlay-head-font');
    const olf = $('overlay-lyric-font');
    if (ohf && s.overlayHeadFontPx != null) ohf.value = String(s.overlayHeadFontPx);
    if (olf && s.overlayLyricFontPx != null) olf.value = String(s.overlayLyricFontPx);
    const fill = $('opt-overlay-fill-bg');
    if (fill) fill.checked = s.overlayFillWindowBackground !== false;
    const ho = $('overlay-hover-opacity');
    const hol = $('overlay-hover-label');
    const hop = Number(s.overlayHoverOpacity);
    if (ho && Number.isFinite(hop)) {
      ho.value = String(Math.min(1, Math.max(0.25, hop)));
      if (hol) hol.textContent = Number(ho.value).toFixed(2);
    }
    const cbg = $('overlay-color-bg');
    const ch = $('overlay-color-head');
    const chbg = $('overlay-color-head-bg');
    const cl = $('overlay-color-lyric');
    const clbg = $('overlay-color-lyric-bg');
    const rgbHead = $('overlay-rgb-head');
    const rgbHeadSpeed = $('overlay-rgb-head-speed');
    const rgbHeadSpeedLabel = $('overlay-rgb-head-speed-label');
    if (cbg && typeof s.overlayPanelBgColor === 'string') cbg.value = s.overlayPanelBgColor;
    if (ch && typeof s.overlayHeadTextColor === 'string') ch.value = s.overlayHeadTextColor;
    if (chbg && typeof s.overlayHeadBgColor === 'string') chbg.value = s.overlayHeadBgColor;
    if (cl && typeof s.overlayLyricTextColor === 'string') cl.value = s.overlayLyricTextColor;
    if (clbg && typeof s.overlayLyricBgColor === 'string') clbg.value = s.overlayLyricBgColor;
    if (rgbHead) rgbHead.checked = !!s.overlayHeadTextRgb;
    const hs = Number(s.overlayHeadRgbSpeedSec);
    if (rgbHeadSpeed && Number.isFinite(hs)) {
      rgbHeadSpeed.value = String(Math.min(8, Math.max(0.4, hs)));
      if (rgbHeadSpeedLabel) rgbHeadSpeedLabel.textContent = `${Number(rgbHeadSpeed.value).toFixed(1)}s`;
    }
    updateAnchorButtons(s.overlayAnchor || 'bottom');
  }

  async function refreshOverlayDisplaySelect() {
    const sel = $('overlay-display');
    if (!sel || typeof api.getOverlayDisplays !== 'function') return;
    let list = [];
    try {
      list = await api.getOverlayDisplays();
    } catch {
      return;
    }
    const keep = sel.value;
    sel.innerHTML = '';
    const opt0 = document.createElement('option');
    opt0.value = '';
    opt0.textContent = '주 모니터 (기본)';
    sel.appendChild(opt0);
    for (const d of list) {
      const opt = document.createElement('option');
      opt.value = String(d.id);
      opt.textContent = d.primary ? `${d.label} (주)` : d.label;
      sel.appendChild(opt);
    }
    if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  }

  async function applySettingsToUi() {
    if (typeof api.getSettings !== 'function' || typeof api.setSettings !== 'function') return;
    try {
      const s = await api.getSettings();
      const pron = $('opt-korean-pron');
      const extract = $('opt-extract-original');
      const trans = $('opt-translation');
      const overlay = $('opt-overlay');
      const tray = $('opt-tray');
      const lang = $('opt-language');
      const token = $('musixmatch-token');
      if (pron) pron.checked = !!s.showKoreanPronunciation;
      if (extract) extract.checked = !!s.extractOriginalTrack;
      if (trans) trans.checked = !!s.useTranslationWhenNoKorean;
      if (overlay) overlay.checked = !!s.showOverlay;
      if (tray) tray.checked = !!s.minimizeToTray;
      if (lang && s.language) lang.value = s.language;
      if (token && typeof s.musixMatchToken === 'string') token.value = s.musixMatchToken;
      await refreshOverlayDisplaySelect();
      applyOverlayFields(s);
    } catch {
      /* ignore */
    }
  }

  function wireOverlayGeometry() {
    if (typeof api.setSettings !== 'function') return;
    const savePartial = (partial) => {
      api.setSettings(partial).catch(() => {});
    };
    document.querySelectorAll('#overlay-anchor-grid .anchor-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = btn.dataset.anchor;
        if (!a) return;
        savePartial({ overlayAnchor: a });
        updateAnchorButtons(a);
      });
    });

    $('overlay-display')?.addEventListener('change', (e) => {
      const v = /** @type {HTMLSelectElement} */ (e.target).value;
      savePartial({ overlayDisplayId: v === '' ? null : Number(v) });
    });

    const numMap = [
      ['overlay-width', 'overlayWidth'],
      ['overlay-height', 'overlayHeight'],
      ['overlay-mt', 'overlayMarginTop'],
      ['overlay-ml', 'overlayMarginLeft'],
      ['overlay-mr', 'overlayMarginRight'],
      ['overlay-mb', 'overlayMarginBottom'],
      ['overlay-head-font', 'overlayHeadFontPx'],
      ['overlay-lyric-font', 'overlayLyricFontPx'],
    ];
    for (const [id, key] of numMap) {
      const el = $(id);
      if (!el) continue;
      let timer;
      const commit = () => {
        clearTimeout(timer);
        const n = el.valueAsNumber;
        if (!Number.isFinite(n)) {
          api.getSettings().then((s) => {
            if (!el.value) el.value = String(s[key]);
          }).catch(() => {});
          return;
        }
        const value = Math.min(Number(el.max), Math.max(Number(el.min), Math.round(n)));
        el.value = String(value);
        savePartial({ [key]: value });
      };
      el.addEventListener('change', commit);
      el.addEventListener('blur', commit);
      el.addEventListener('input', () => {
        clearTimeout(timer);
        if (el.validity.valid && el.value) timer = setTimeout(commit, 320);
      });
    }

    $('overlay-refresh-displays')?.addEventListener('click', async () => {
      await refreshOverlayDisplaySelect();
      try {
        const s = await api.getSettings();
        applyOverlayFields(s);
      } catch {
        /* ignore */
      }
    });

    const ho = $('overlay-hover-opacity');
    const hol = $('overlay-hover-label');
    let hoTimer = null;
    ho?.addEventListener('input', () => {
      if (hol && ho) hol.textContent = Number(ho.value).toFixed(2);
      clearTimeout(hoTimer);
      hoTimer = setTimeout(() => {
        const v = Number(ho?.value);
        if (!Number.isFinite(v)) return;
        savePartial({ overlayHoverOpacity: Math.min(1, Math.max(0.25, v)) });
      }, 200);
    });

    $('opt-overlay-fill-bg')?.addEventListener('change', (e) => {
      const c = /** @type {HTMLInputElement} */ (e.target).checked;
      savePartial({ overlayFillWindowBackground: c });
    });

    const colorMap = [
      ['overlay-color-bg', 'overlayPanelBgColor'],
      ['overlay-color-head', 'overlayHeadTextColor'],
      ['overlay-color-lyric', 'overlayLyricTextColor'],
      ['overlay-color-head-bg', 'overlayHeadBgColor'],
      ['overlay-color-lyric-bg', 'overlayLyricBgColor'],
    ];
    for (const [id, key] of colorMap) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener('input', () => {
        const v = /** @type {HTMLInputElement} */ (el).value;
        if (/^#[0-9a-fA-F]{6}$/.test(v)) savePartial({ [key]: v });
      });
    }

    $('overlay-rgb-head')?.addEventListener('change', (e) => {
      const c = /** @type {HTMLInputElement} */ (e.target).checked;
      savePartial({ overlayHeadTextRgb: c });
    });

    const wireRgbSpeed = (id, labelId, key) => {
      const rangeEl = $(id);
      const labelEl = $(labelId);
      if (!rangeEl) return;
      let t = null;
      rangeEl.addEventListener('input', () => {
        if (labelEl) labelEl.textContent = `${Number(rangeEl.value).toFixed(1)}s`;
        clearTimeout(t);
        t = setTimeout(() => {
          const v = Number(rangeEl.value);
          if (!Number.isFinite(v)) return;
          savePartial({ [key]: Math.min(8, Math.max(0.4, v)) });
        }, 140);
      });
    };
    wireRgbSpeed('overlay-rgb-head-speed', 'overlay-rgb-head-speed-label', 'overlayHeadRgbSpeedSec');
  }

  function wireSettings() {
    if (typeof api.getSettings !== 'function' || typeof api.setSettings !== 'function') return;
    const pron = $('opt-korean-pron');
    const extract = $('opt-extract-original');
    const trans = $('opt-translation');
    const overlay = $('opt-overlay');
    const tray = $('opt-tray');
    const lang = $('opt-language');
    const token = $('musixmatch-token');

    const savePartial = (partial) => {
      api.setSettings(partial).catch(() => {});
    };

    if (pron) {
      pron.addEventListener('change', () => savePartial({ showKoreanPronunciation: pron.checked }));
    }
    if (extract) {
      extract.addEventListener('change', () => savePartial({ extractOriginalTrack: extract.checked }));
    }
    if (trans) {
      trans.addEventListener('change', () => savePartial({ useTranslationWhenNoKorean: trans.checked }));
    }
    if (overlay) {
      overlay.addEventListener('change', () => {
        savePartial({ showOverlay: overlay.checked });
      });
    }
    if (tray) {
      tray.addEventListener('change', () => savePartial({ minimizeToTray: tray.checked }));
    }
    if (lang) {
      lang.addEventListener('change', () => savePartial({ language: lang.value }));
    }
    if (token) {
      let t = null;
      token.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(() => savePartial({ musixMatchToken: token.value.trim() }), 450);
      });
      token.addEventListener('blur', () => {
        clearTimeout(t);
        savePartial({ musixMatchToken: token.value.trim() });
      });
    }
  }

  /** @param {any} payload */
  function applyPayload(payload) {
    if (payload?.meta?.server === 'stats') {
      tunaStats = payload.meta.stats;
      renderConnection();
      return;
    }
    if (payload?.meta?.server === 'listening') {
      setServerPill('ready', '');
      return;
    }
    if (payload?.meta?.server === 'error') {
      const p = Number(payload.meta.port) || 1608;
      const msg =
        payload.meta.code === 'EADDRINUSE'
          ? `다른 프로그램이 포트 ${p}을 사용 중입니다. 해당 프로그램을 종료한 뒤 AlwaysLyrics를 다시 실행해 주세요.`
          : `서버 오류: ${payload.meta.message || '알 수 없음'}`;
      setServerPill('error', msg);
      return;
    }

    const d = payload?.data;
    if (!d || d.type === 'idle') {
      idlePanel.classList.remove('hidden');
      trackPanel.classList.add('hidden');
      stateEl.textContent = '대기 중';
      if (trackSourceWrap) trackSourceWrap.classList.add('hidden');
      return;
    }

    idlePanel.classList.add('hidden');
    trackPanel.classList.remove('hidden');

    const title = d.title || '제목 없음';
    const artists = d.artists?.join(', ') || '아티스트 없음';
    const state = d.type === 'playing' ? '재생 중' : '일시정지';
    if (titleEl.textContent !== title) titleEl.textContent = title;
    if (artistsEl.textContent !== artists) artistsEl.textContent = artists;
    if (stateEl.textContent !== state) stateEl.textContent = state;
    stateEl.dataset.playing = String(d.type === 'playing');
    renderProgress(d.progress, d.duration);

    const cover = d.coverUrl || '';
    if (cover !== lastCoverUrl) {
      lastCoverUrl = cover;
      if (cover) coverEl.src = cover;
      else coverEl.removeAttribute('src');
      coverEl.classList.toggle('hidden', !cover);
    }

    if (trackSourceWrap && trackUrlBtn) {
      const u = typeof d.sourceUrl === 'string' ? d.sourceUrl.trim() : '';
      if (u) {
        trackUrlBtn.dataset.url = u;
        trackSourceWrap.classList.remove('hidden');
      } else {
        trackSourceWrap.classList.add('hidden');
      }
    }
  }

  /**
   * @param {any} s
   */
  function applySnapshot(s) {
    if (!s) return;
    tunaStats = s.stats;
    if (s.lastListenError && !s.listeningOk) {
      applyPayload({
        meta: {
          server: 'error',
          message: s.lastListenError.message,
          code: s.lastListenError.code,
          port: s.port || 1608,
        },
      });
      return;
    }
    if (s.listeningOk) {
      applyPayload({ meta: { server: 'listening', port: s.port || 1608 } });
    }
    if (s.lastUpdate) {
      handleNowPlaying(s.lastUpdate);
      const d = s.lastUpdate.data;
      if (d && d.type !== 'idle') renderProgress(d.progress, d.duration, s.lyricProgress);
    }
  }

  let lastCacheTrackId = '';
  let lyricCurrentTimer = null;
  let offsetCommitTimer = null;
  let pendingOffset = null;
  let currentPanelRequest = 0;
  let cacheListRequest = 0;
  let cachePage = 0;
  let cacheFilterTimer;
  let openCacheKey;
  let relatedCacheTitle = '';
  let manualRequest = 0;
  let manualSearchId;
  const cachePageSize = 20;

  function formatBytes(n) {
    const x = Number(n);
    if (!Number.isFinite(x) || x < 0) return '—';
    if (x < 1024) return `${Math.round(x)} B`;
    if (x < 1024 * 1024) return `${(x / 1024).toFixed(1)} KB`;
    return `${(x / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshLyricsCacheStats() {
    const el = $('lyrics-cache-size');
    if (!el || typeof api.getLyricsCacheStats !== 'function') return;
    try {
      const st = await api.getLyricsCacheStats();
      el.textContent = `로컬 저장 공간 ${formatBytes(st?.bytesOnDisk ?? 0)}`;
    } catch {
      el.textContent = '';
    }
  }

  function applyOffsetUi(ms) {
    const o = Math.min(15000, Math.max(-8000, Math.round(Number(ms) || 0)));
    const lr = $('lyric-offset-ms');
    const ll = $('lyric-offset-label');
    if (lr) lr.value = String(o);
    if (ll) ll.textContent = `${o} ms`;
  }

  function flushOffset() {
    clearTimeout(offsetCommitTimer);
    const offset = pendingOffset;
    if (!offset) return;
    api.setLyricOffsetMs(offset.ms, offset.trackId).then((result) => {
      if (pendingOffset !== offset) return;
      pendingOffset = null;
      if (result?.ok) {
        scheduleLyricsCurrentRefresh();
      } else {
        refreshLyricsCurrentPanel();
      }
    }).catch(() => {
      if (pendingOffset === offset) {
        pendingOffset = null;
        refreshLyricsCurrentPanel();
      }
    });
  }

  function commitOffsetMs(ms) {
    if (!lastCacheTrackId || typeof api.setLyricOffsetMs !== 'function') return;
    clearTimeout(offsetCommitTimer);
    pendingOffset = { ms: Math.round(ms), trackId: lastCacheTrackId };
    offsetCommitTimer = setTimeout(flushOffset, 220);
  }

  function wireOffsetRange(el) {
    if (!el) return;
    el.addEventListener('input', () => {
      const v = Number(el.value);
      applyOffsetUi(v);
      commitOffsetMs(v);
    });
    el.addEventListener('change', flushOffset);
  }

  async function refreshLyricsCurrentPanel() {
    const emptyEl = $('lyrics-current-empty');
    const bodyEl = $('lyrics-current-body');
    const lineEl = $('lyrics-current-track-line');
    const prevEl = $('lyrics-cache-preview');
    if (!emptyEl || !bodyEl || typeof api.getLyricsCacheCurrent !== 'function') return;
    const request = ++currentPanelRequest;
    try {
      const data = await api.getLyricsCacheCurrent();
      if (request !== currentPanelRequest || (data.playing && data.trackId !== lastCacheTrackId)) return;
      if (!data.playing) {
        emptyEl.classList.remove('hidden');
        bodyEl.classList.add('hidden');
        return;
      }
      emptyEl.classList.add('hidden');
      bodyEl.classList.remove('hidden');
      if (lineEl) lineEl.textContent = trackLine(data.tunaTitle, data.tunaArtist);
      $('lyrics-current-duration').textContent = data.duration > 0 ? formatMs(data.duration) : '';
      const entry = data.entry;
      relatedCacheTitle = data.suggestedTitle || '';
      $('lyrics-current-match').textContent = entry
        ? trackLine(entry.matchTitle, entry.matchArtist) : '적용된 가사 없음';
      $('lyrics-current-match-detail').textContent = entry ? matchDetails(entry) : '';
      $('lyrics-current-query').textContent = entry && (entry.searchTitle || entry.searchArtist)
        ? `검색어 · ${trackLine(entry.searchTitle, entry.searchArtist)}` : '';
      if (prevEl) {
        const p = data.preview && String(data.preview).trim();
        if (p) {
          prevEl.textContent = p;
          prevEl.classList.remove('empty');
        } else {
          prevEl.textContent = '캐시 없음 (재생 시 자동 검색되거나 수동 검색을 사용하세요)';
          prevEl.classList.add('empty');
        }
      }
      const o = typeof data.offsetMs === 'number' ? data.offsetMs : 0;
      if (pendingOffset?.trackId !== data.trackId) applyOffsetUi(o);
    } catch {
      if (request !== currentPanelRequest) return;
      if (prevEl) prevEl.textContent = '정보를 불러오지 못했습니다.';
    }
  }

  function trackLine(title, artist) {
    return [title, artist].filter(Boolean).join(' · ') || '곡 정보 없음';
  }

  function matchDetails(entry) {
    const methods = {
      automatic: '자동 매칭',
      'cover-title': '커버 제목으로 매칭',
      manual: '직접 선택',
      cache: '캐시에서 선택',
      legacy: '기존 캐시',
    };
    return [
      methods[entry.method],
      entry.matchAlbum,
      entry.matchDuration > 0 ? formatMs(entry.matchDuration) : '',
    ].filter(Boolean).join(' · ');
  }

  async function loadCachePreview(card) {
    const preview = card.querySelector('pre');
    if (preview.dataset.loaded) return;
    preview.dataset.loaded = 'true';
    try {
      preview.textContent = await api.getLyricsCachePreview(card.dataset.cacheKey) || '저장된 미리보기가 없어요.';
    } catch {
      preview.textContent = '미리보기를 불러오지 못했어요.';
      delete preview.dataset.loaded;
    }
  }

  async function refreshLyricsCacheListPanel() {
    const emptyEl = $('lyrics-cache-list-empty');
    const bodyEl = $('lyrics-cache-list-body');
    const status = $('lyrics-cache-list-status');
    const pagination = $('lyrics-cache-pagination');
    const q = $('lyrics-cache-filter').value.trim();
    const request = ++cacheListRequest;
    try {
      const data = await api.getLyricsCacheList({ q, offset: cachePage * cachePageSize, limit: cachePageSize });
      if (request !== cacheListRequest) return;
      const entries = data.entries || [];
      const total = data.totalFiltered || 0;
      const pages = Math.max(1, Math.ceil(total / cachePageSize));
      if (cachePage >= pages) {
        cachePage = pages - 1;
        return refreshLyricsCacheListPanel();
      }
      status.textContent = q ? `검색 결과 ${total}곡 · 전체 ${data.count}곡` : `저장된 가사 ${data.count}곡`;
      if (pages > 1) status.textContent += ` · ${cachePage + 1}/${pages} 페이지`;
      emptyEl.textContent = q ? '검색어와 일치하는 캐시가 없어요.' : '저장된 가사 캐시가 없어요.';
      emptyEl.classList.toggle('hidden', entries.length > 0);
      bodyEl.classList.toggle('hidden', !entries.length);
      pagination.classList.toggle('hidden', pages <= 1);
      $('lyrics-cache-prev').disabled = cachePage === 0;
      $('lyrics-cache-next').disabled = cachePage + 1 >= pages;
      bodyEl.innerHTML = entries.map((entry) => {
        const playback = entry.playbackTitle || entry.playbackArtist
          ? trackLine(entry.playbackTitle, entry.playbackArtist) : '저장된 재생 곡 정보 없음';
        const matched = trackLine(entry.matchTitle, entry.matchArtist);
        const query = trackLine(entry.searchTitle, entry.searchArtist);
        const details = matchDetails(entry);
        const isOpen = entry.key === openCacheKey;
        return `<details class="cache-entry${entry.isCurrent ? ' is-current' : ''}" data-cache-key="${escapeHtml(entry.key)}"${isOpen ? ' open' : ''}>
          <summary>
            <span class="cache-entry-summary">
              <span>
                <span class="lyrics-current-label">재생 곡</span><strong>${escapeHtml(playback)}</strong>
                ${entry.videoId ? `<code class="cache-video-id">영상 ${escapeHtml(entry.videoId)}</code>` : ''}
              </span>
              <span><span class="lyrics-current-label">적용 가사</span><strong>${escapeHtml(matched)}</strong></span>
            </span>
            ${entry.isCurrent ? '<span class="cache-entry-badge">현재 곡</span>' : ''}
          </summary>
          <div class="cache-entry-content">
            <p class="hint small">검색어 · ${escapeHtml(query)}</p>
            <p class="hint small">${escapeHtml(details)} · 싱크 ${escapeHtml(String(entry.offsetMs))} ms</p>
            <pre class="lyrics-preview-box">미리보기 불러오는 중…</pre>
            <div class="cache-entry-actions">
              ${lastCacheTrackId && !entry.isCurrent ? '<button type="button" class="btn-ghost cache-entry-apply">현재 곡에 적용</button>' : ''}
              ${entry.videoId ? `<button type="button" class="btn-link cache-video-open" data-video-id="${escapeHtml(entry.videoId)}">재생 영상 열기 ↗</button>` : ''}
            </div>
          </div>
        </details>`;
      }).join('');
      const opened = bodyEl.querySelector('details[open]');
      if (opened) loadCachePreview(opened);
    } catch {
      if (request !== cacheListRequest) return;
      emptyEl.classList.remove('hidden');
      bodyEl.classList.add('hidden');
      pagination.classList.add('hidden');
      status.textContent = '';
      emptyEl.textContent = '가사 캐시 목록을 불러오지 못했어요.';
    }
  }

  function scheduleLyricsCurrentRefresh() {
    clearTimeout(lyricCurrentTimer);
    if (activeTab !== 'lyrics' || document.hidden) return;
    lyricCurrentTimer = setTimeout(() => {
      if (activeTab !== 'lyrics' || document.hidden) return;
      refreshLyricsCurrentPanel().catch(() => {});
      refreshLyricsCacheStats().catch(() => {});
      refreshLyricsCacheListPanel().catch(() => {});
    }, 300);
  }

  initTabs();

  if (typeof api.onLyricStatus === 'function') {
    api.onLyricStatus((p) => {
      if (!p?.state) return;
      setLyricStatusUi(p.state, p.detail);
    });
  }

  function handleNowPlaying(payload) {
    const d = payload?.data;
    const trackId = d?.type !== 'idle' ? d?.id || '' : '';
    if (!payload?.meta && trackId !== lastCacheTrackId) {
      lastCacheTrackId = trackId;
      relatedCacheTitle = '';
      currentPanelRequest += 1;
      clearTimeout(offsetCommitTimer);
      pendingOffset = null;
      lyricTimeline = [];
      playbackProgress = d?.progress || 0;
      setLyricStatusUi(trackId ? 'loading' : 'idle');
      $('lyrics-current-body').classList.add('hidden');
      $('lyrics-current-empty').textContent = trackId ? '곡 정보를 불러오는 중…' : idleLyricsMessage;
      $('lyrics-current-empty').classList.remove('hidden');
      $('manual-search-title').value = d?.title || '';
      $('manual-search-artist').value = d?.artists?.[0] || '';
      $('manual-search-status').textContent = '';
      manualRequest += 1;
      manualSearchId = undefined;
      $('manual-search-apply').disabled = false;
      $('manual-result-apply').disabled = false;
      $('manual-match-result').classList.add('hidden');
      scheduleLyricsCurrentRefresh();
    }
    applyPayload(payload);
  }

  const idleLyricsMessage = $('lyrics-current-empty').textContent;
  let lastPlaybackEvent = -Infinity;
  api.onNowPlaying((payload) => {
    if (payload?.data) lastPlaybackEvent = performance.now();
    handleNowPlaying(payload);
  });
  api.onPlaybackTick?.((payload) => {
    lastPlaybackEvent = performance.now();
    renderProgress(payload.progress, payload.duration, payload.lyricProgress);
  });
  api.onLyricUpdate?.((payload) => {
    lyricTimeline = buildLyricTimeline(payload?.lyric);
    activeLyricIndex = -2;
    renderLiveLyric();
    if (payload?.lyric) scheduleLyricsCurrentRefresh();
  });

  let copyTimer;
  $('copy-endpoint').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    let text;
    try {
      await api.copyTunaEndpoint();
      text = '복사됨';
    } catch {
      text = '복사 실패';
    }
    button.textContent = text;
    $('copy-status').textContent = text;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      button.textContent = '복사';
      $('copy-status').textContent = '';
    }, 1600);
  });
  coverEl.addEventListener('error', () => coverEl.classList.add('hidden'));
  api.onOverlayVisibility?.((visible) => {
    $('opt-overlay').checked = visible;
  });

  await applySettingsToUi();
  wireSettings();
  wireOverlayGeometry();

  $('lyrics-current-refresh')?.addEventListener('click', () => {
    refreshLyricsCurrentPanel().catch(() => {});
    refreshLyricsCacheStats().catch(() => {});
    refreshLyricsCacheListPanel().catch(() => {});
  });

  $('lyric-cache-clear-current')?.addEventListener('click', async () => {
    if (typeof api.clearLyricsCacheCurrent !== 'function') return;
    if (!window.confirm('이 곡의 로컬 가사 캐시를 지우고 다시 불러올까요?')) return;
    try {
      const result = await api.clearLyricsCacheCurrent(lastCacheTrackId);
      if (result?.ok) scheduleLyricsCurrentRefresh();
    } catch {
      /* ignore */
    }
  });

  const offRange = $('lyric-offset-ms');
  wireOffsetRange(offRange);

  function nudgeOffset(delta) {
    const el = offRange;
    if (!el) return;
    const min = Number(el.min);
    const max = Number(el.max);
    const step = Number(el.step) || 50;
    const d = delta * step;
    let v = Number(el.value) + d;
    v = Math.min(max, Math.max(min, v));
    el.value = String(v);
    applyOffsetUi(v);
    commitOffsetMs(v);
  }

  $('lyric-offset-minus')?.addEventListener('click', () => nudgeOffset(-1));
  $('lyric-offset-plus')?.addEventListener('click', () => nudgeOffset(1));
  $('lyric-offset-reset')?.addEventListener('click', () => {
    applyOffsetUi(0);
    commitOffsetMs(0);
    flushOffset();
  });
  for (const id of ['lyric-offset-minus', 'lyric-offset-plus']) {
    $(id)?.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      nudgeOffset(e.key === 'ArrowRight' ? 1 : -1);
    });
  }

  $('lyrics-cache-list-refresh')?.addEventListener('click', () => {
    refreshLyricsCacheListPanel().catch(() => {});
  });

  $('lyrics-cache-filter').addEventListener('input', () => {
    cachePage = 0;
    cacheListRequest += 1;
    clearTimeout(cacheFilterTimer);
    cacheFilterTimer = setTimeout(refreshLyricsCacheListPanel, 200);
  });
  $('lyrics-find-related-cache').addEventListener('click', () => {
    const filter = $('lyrics-cache-filter');
    filter.value = relatedCacheTitle;
    cachePage = 0;
    clearTimeout(cacheFilterTimer);
    refreshLyricsCacheListPanel();
    filter.focus();
  });
  $('lyrics-cache-prev').addEventListener('click', () => {
    if (!cachePage) return;
    cachePage -= 1;
    refreshLyricsCacheListPanel();
  });
  $('lyrics-cache-next').addEventListener('click', () => {
    cachePage += 1;
    refreshLyricsCacheListPanel();
  });

  const cacheList = $('lyrics-cache-list-body');
  cacheList.addEventListener('toggle', (event) => {
    const card = event.target;
    if (!card.matches('details[data-cache-key]')) return;
    if (card.open) {
      if (openCacheKey !== card.dataset.cacheKey) {
        const previous = [...cacheList.querySelectorAll('details[open]')].find((row) => row !== card);
        if (previous) previous.open = false;
        openCacheKey = card.dataset.cacheKey;
      }
      loadCachePreview(card);
    } else if (openCacheKey === card.dataset.cacheKey) {
      openCacheKey = undefined;
    }
  }, true);
  cacheList.addEventListener('click', async (event) => {
    const video = event.target.closest('.cache-video-open')?.dataset.videoId;
    if (video) {
      await api.openExternal(`https://music.youtube.com/watch?v=${encodeURIComponent(video)}`).catch(() => {});
      return;
    }
    const button = event.target.closest('.cache-entry-apply');
    if (!button || !lastCacheTrackId) return;
    const card = button.closest('details');
    const trackId = lastCacheTrackId;
    button.disabled = true;
    try {
      const result = await api.applyLyricsMatch({ cacheKey: card.dataset.cacheKey, trackId });
      if (trackId !== lastCacheTrackId) return;
      if (!result?.ok) {
        button.textContent = '적용 실패 · 다시 시도';
        return;
      }
      cachePage = 0;
      openCacheKey = trackId;
      scheduleLyricsCurrentRefresh();
      button.textContent = '적용됨';
    } catch {
      button.textContent = '적용 실패 · 다시 시도';
    } finally {
      button.disabled = false;
    }
  });

  const prevToggle = $('lyrics-preview-toggle');
  const prevColl = $('lyrics-preview-collapsible');
  prevToggle?.addEventListener('click', () => {
    if (!prevColl) return;
    prevColl.classList.toggle('hidden');
    const expanded = !prevColl.classList.contains('hidden');
    prevToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    prevToggle.textContent = expanded ? '가사 미리보기 접기' : '가사 미리보기 펼치기';
  });

  $('manual-search-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('manual-search-apply');
    const status = $('manual-search-status');
    const title = $('manual-search-title').value.trim();
    const artist = $('manual-search-artist').value.trim();
    if (!title && !artist) {
      status.textContent = '제목이나 가수를 입력하세요.';
      return;
    }
    const trackId = lastCacheTrackId;
    const request = ++manualRequest;
    manualSearchId = undefined;
    $('manual-match-result').classList.add('hidden');
    $('manual-result-apply').disabled = false;
    button.disabled = true;
    status.textContent = 'MusixMatch에서 검색 중…';
    try {
      const result = await api.searchManualLyrics({ title, artist, trackId });
      if (request !== manualRequest) return;
      if (!result?.ok) {
        status.textContent = result?.error ? '검색을 완료하지 못했어요. 다시 검색해 주세요.'
          : '입력한 제목과 가수에 맞는 동기 가사를 찾지 못했어요.';
        return;
      }
      manualSearchId = result.searchId;
      const entry = result.entry;
      $('manual-result-track').textContent = trackLine(entry.matchTitle, entry.matchArtist);
      $('manual-result-detail').textContent = [entry.matchAlbum, entry.matchDuration > 0 ? formatMs(entry.matchDuration) : '']
        .filter(Boolean).join(' · ');
      $('manual-result-preview').textContent = result.preview;
      $('manual-match-result').classList.remove('hidden');
      status.textContent = '가사를 확인한 뒤 현재 곡에 적용할 수 있어요.';
    } catch {
      if (request === manualRequest) status.textContent = '검색 요청을 보내지 못했어요.';
    } finally {
      if (request === manualRequest) button.disabled = false;
    }
  });

  $('manual-result-apply').addEventListener('click', async (event) => {
    if (manualSearchId == null) return;
    const trackId = lastCacheTrackId;
    const request = manualRequest;
    const button = event.currentTarget;
    const status = $('manual-search-status');
    button.disabled = true;
    try {
      const result = await api.applyLyricsMatch({ trackId, searchId: manualSearchId });
      if (request !== manualRequest) return;
      if (result?.ok) {
        status.textContent = '현재 곡에 가사를 저장했어요.';
        $('manual-match-result').classList.add('hidden');
        manualSearchId = undefined;
        cachePage = 0;
        scheduleLyricsCurrentRefresh();
      } else {
        status.textContent = '가사를 적용하지 못했어요. 다시 검색해 주세요.';
      }
    } catch {
      if (request === manualRequest) status.textContent = '가사 적용 요청을 보내지 못했어요.';
    } finally {
      if (request === manualRequest) button.disabled = false;
    }
  });

  $('credits-github')?.addEventListener('click', (e) => {
    e.preventDefault();
    const u = $('credits-github')?.getAttribute('data-url');
    if (u && api.openExternal) api.openExternal(u).catch(() => {});
  });

  if (trackUrlBtn && typeof api.openExternal === 'function') {
    trackUrlBtn.addEventListener('click', () => {
      const u = trackUrlBtn.dataset.url;
      if (u) api.openExternal(u).catch(() => {});
    });
  }

  async function refreshTunaSnapshot(reportError = false) {
    if (typeof api.getTunaState !== 'function') return;
    const receivedAt = lastPlaybackEvent;
    try {
      const snap = await api.getTunaState();
      if (receivedAt === lastPlaybackEvent) applySnapshot(snap);
    } catch {
      if (reportError) setServerPill('error', '서버 상태를 읽지 못했습니다.');
    }
  }

  await refreshTunaSnapshot(true);
  await api.rendererReady?.().catch(() => {});
  setInterval(() => {
    if (!document.hidden && performance.now() - lastPlaybackEvent > 5000) refreshTunaSnapshot();
  }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    refreshTunaSnapshot();
    scheduleLyricsCurrentRefresh();
  });

  if (startupEl && api.getOpenAtLogin && api.setOpenAtLogin) {
    try {
      startupEl.checked = await api.getOpenAtLogin();
      startupEl.addEventListener('change', () => {
        api.setOpenAtLogin(startupEl.checked).then((enabled) => {
          startupEl.checked = enabled;
        }).catch(() => {});
      });
    } catch {
      startupEl.disabled = true;
    }
  }
}

init();
