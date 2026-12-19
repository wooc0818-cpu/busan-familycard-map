/* 부산 가족사랑카드 참여업체 지도
 * 데이터: data/merchants.json  ·  지도: Leaflet + MarkerCluster (API 키 필요 없음)
 */
(() => {
  'use strict';

  const DATA_URL = 'data/merchants.json';
  const QUICK_DISTRICTS = ['남구', '부산진구'];
  const PAGE = 60;                 // 목록을 한 번에 그리는 개수
  const LABEL_MIN_ZOOM = 17;       // 이 배율 이상 확대하면 지도 위 핀 아래에 업체명 표시
  const NEARBY_RADIUS_M = 25;      // 같은 건물·인접 위치로 묶어 넘겨볼 거리(m)
  const MOBILE = window.matchMedia('(max-width: 760px)');

  /* 업종별 표시 이름·색상·아이콘 */
  const CAT_DISPLAY = {
    '요식업등': '음식점·카페',
    '세탁, 목욕업': '세탁·목욕',
  };
  const CAT_ICONS = {
    food: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3v8M5 3v4a2 2 0 0 0 4 0V3M7 11v10M16 3v18M16 3c2.5 0 3.5 2 3.5 5s-1 5-3.5 5"/></svg>',
    med: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    kids: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M9 10h.01M15 10h.01M9.5 14.5a3.5 3.5 0 0 0 5 0"/></svg>',
    edu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4H12v16H6.5A2.5 2.5 0 0 0 4 21V6.5ZM20 6.5A2.5 2.5 0 0 0 17.5 4H12v16h5.5a2.5 2.5 0 0 1 2.5 1V6.5Z"/></svg>',
    etc: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.9L12 3Z"/></svg>',
  };
  function catDisplay(cat) {
    return CAT_DISPLAY[cat] || cat || '기타';
  }
  function catStyle(cat) {
    if (cat === '요식업등') return { color: '#F97316', icon: CAT_ICONS.food };
    if (cat === '병의원' || cat === '한의원') return { color: '#10B981', icon: CAT_ICONS.med };
    if (cat === '어린이집' || cat === '유치원') return { color: '#EC4899', icon: CAT_ICONS.kids };
    if (cat === '학원' || cat === '체육시설' || cat === '문화시설') return { color: '#3B82F6', icon: CAT_ICONS.edu };
    return { color: '#7B4AFF', icon: CAT_ICONS.etc };
  }

  const $ = (id) => document.getElementById(id);
  const el = {
    app: $('app'), topbar: $('topbar'), panel: $('panel'), grip: $('sheet-grip'),
    map: $('map'),
    q: $('q'), qClear: $('q-clear'), reset: $('reset'),
    activeChips: $('active-chips'),
    dChips: $('district-chips'), cChips: $('category-chips'),
    listView: $('list-view'), detailView: $('detail-view'), detailBar: $('detail-bar'),
    detail: $('detail'), back: $('back'), detailClose: $('detail-close'),
    nearbyNav: $('nearby-nav'), nearbyPrev: $('nearby-prev'), nearbyNext: $('nearby-next'), nearbyPos: $('nearby-pos'),
    list: $('list'), more: $('list-more'), count: $('count'), sort: $('sort'), inView: $('in-view'),
    notice: $('notice'), updated: $('updated'),
    locateTop: $('locate-top'), locateFab: $('locate-fab'),
    filterToggle: $('filter-toggle'), filterBadge: $('filter-badge'),
    toast: $('toast'), loading: $('loading'),
  };

  const state = {
    all: [],
    byId: new Map(),
    filtered: [],       // 구·업종·검색 조건을 통과한 업체
    shown: [],          // 목록에 실제로 보여 줄 업체 (지도 화면 안 조건·정렬 반영)
    rendered: 0,
    districts: new Set(),
    categories: new Set(),
    terms: [],          // 검색어 조각 (공백 제거·소문자)
    rawTerms: [],       // 강조 표시용 원래 검색어 조각
    sort: 'name',
    inView: true,       // 기본: 지도 화면 안 업체만 목록에
    me: null,           // { lat, lng, acc }
    selectedId: null,
    nearbyGroup: [],    // 같은 건물·인접 위치 업체 ID 목록
    sheet: 'peek',
    listScroll: 0,
  };

  /* ───────── 유틸 ───────── */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '');
  const hasGeo = (m) => Number.isFinite(m.lat) && Number.isFinite(m.lng);

  function haversine(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function fmtDist(m) {
    if (m == null) return '';
    if (m < 1000) return `${Math.round(m / 10) * 10 || 10}m`;
    return `${(m / 1000).toFixed(m < 10000 ? 1 : 0)}km`;
  }
  function highlight(text) {
    const safe = String(text ?? '');
    if (!state.rawTerms.length) return esc(safe);
    const pattern = state.rawTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const re = new RegExp(`(${pattern})`, 'gi');
    return safe.split(re).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
  }
  function telHref(phone) {
    const first = String(phone || '').split(/[,/]/)[0];
    const digits = first.replace(/[^\d+]/g, '');
    return digits.length >= 7 ? `tel:${digits}` : '';
  }
  function homepageHref(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/^홈페이지\s*/, '').replace(/^htpp/i, 'http');
    const m = s.match(/https?:\/\/\S+/i);
    if (m) return m[0];
    if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(s)) return `https://${s}`;
    return '';
  }
  // 주소 끝부분에 업체명이 중복으로 붙은 경우 화면 표기만 깔끔하게 정리
  function cleanDisplayAddress(m) {
    let addr = String(m.address || m.clean_address || '').trim();
    const name = String(m.name || '').trim();
    if (addr && name && addr.endsWith(name)) {
      const trimmed = addr.slice(0, -name.length).replace(/[\s,/-]+$/, '').trim();
      if (trimmed.length >= 8) addr = trimmed;
    }
    return addr;
  }
  let toastTimer;
  function toast(msg, ms = 3200) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms);
  }
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  /* ───────── 지도 ───────── */
  const map = L.map('map', {
    zoomControl: true,
    attributionControl: true,
    minZoom: 9,
    maxZoom: 19,
    maxBounds: [[34.6, 128.4], [35.8, 129.8]],
    maxBoundsViscosity: 0.8,
  }).setView([35.145, 129.075], 13);
  map.zoomControl.setPosition('bottomright');

  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 기여자',
  }).addTo(map);

  const cluster = L.markerClusterGroup({
    chunkedLoading: true,
    showCoverageOnHover: false,
    spiderfyOnMaxZoom: true,
    maxClusterRadius: (z) => (z >= 16 ? 34 : 54),
    disableClusteringAtZoom: 19,
    iconCreateFunction(c) {
      const n = c.getChildCount();
      const size = n < 10 ? 34 : n < 100 ? 40 : 48;
      const cls = n < 10 ? 'sm' : n < 100 ? 'md' : 'lg';
      return L.divIcon({
        html: `<div class="cluster ${cls}" style="width:${size}px;height:${size}px">${n}</div>`,
        className: '', iconSize: [size, size],
      });
    },
  });
  map.addLayer(cluster);

  function createPinIcon(item) {
    const st = catStyle(item.category);
    return L.divIcon({
      className: '',
      html: `<div class="pin-wrap" style="--pin-color:${st.color}">
        <div class="pin-dot">${st.icon}</div>
        <span class="pin-label">${esc(item.name)}</span>
      </div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
  }
  function createSelectedIcon(item) {
    const st = catStyle(item.category);
    return L.divIcon({
      className: '',
      html: `<div class="pin-selected" style="--pin-color:${st.color}">${st.icon}</div>`,
      iconSize: [36, 36],
      iconAnchor: [18, 18],
    });
  }

  const meIcon = L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  let selMarker = null, meMarker = null, meCircle = null;

  function syncZoomLabels() {
    el.map.classList.toggle('show-labels', map.getZoom() >= LABEL_MIN_ZOOM);
  }
  map.on('zoomend', syncZoomLabels);
  syncZoomLabels();

  /* 모바일에서 위쪽 막대와 아래 시트에 가리지 않는 지도 영역 */
  function visibleInsets() {
    if (!MOBILE.matches) return { top: 0, bottom: 0 };
    const topH = el.topbar.getBoundingClientRect().bottom;
    return { top: topH, bottom: sheetVisiblePx() };
  }
  function focusOn(latlng, zoom, animate = true) {
    const z = zoom ?? map.getZoom();
    const { top, bottom } = visibleInsets();
    const h = map.getSize().y;
    const offsetY = (top + (h - bottom)) / 2 - h / 2;
    const p = map.project(latlng, z).subtract(L.point(0, offsetY));
    map.setView(map.unproject(p, z), z, { animate });
  }
  function fitTo(latlngs, maxZoom = 16) {
    if (!latlngs.length) return;
    const { top, bottom } = visibleInsets();
    const pad = MOBILE.matches ? 24 : 40;
    map.fitBounds(L.latLngBounds(latlngs), {
      paddingTopLeft: [pad, top + pad],
      paddingBottomRight: [pad, bottom + pad],
      maxZoom,
    });
  }

  /* ───────── 데이터 ───────── */
  const dotDate = (s) => (s ? String(s).slice(0, 10).replace(/-/g, '.') : '');

  function showDataDate(meta) {
    const updated = dotDate(meta.updated_at);
    const checked = dotDate(meta.checked_at);
    let text = updated ? `최신 업데이트 ${updated}` : '업데이트 날짜 정보 없음';
    if (checked && checked !== updated) text += ` · 마지막 확인 ${checked}`;
    text += ' · 매달 1일 자동 확인';
    document.querySelectorAll('.js-data-date').forEach((n) => { n.textContent = text; });
  }

  async function load() {
    let json;
    try {
      const res = await fetch(DATA_URL, { cache: 'no-cache' });
      if (!res.ok) throw new Error(res.status);
      json = await res.json();
    } catch (err) {
      el.loading.innerHTML = '참여업체 자료를 불러오지 못했어요.<br><small style="font-weight:500">파일을 직접 열었다면 로컬 서버로 실행해 주세요 (README 참고).</small>';
      console.error(err);
      return;
    }
    el.updated.textContent = json.meta?.updated_at ?? '-';
    showDataDate(json.meta || {});

    state.all = json.merchants.map((m) => {
      const item = {
        ...m,
        lat: m.lat == null ? null : Number(m.lat),
        lng: m.lng == null ? null : Number(m.lng),
        hay: norm(`${m.name} ${m.address} ${m.clean_address} ${m.benefit} ${m.category} ${catDisplay(m.category)} ${m.district}`),
        dist: null,
        marker: null,
      };
      if (hasGeo(item)) {
        item.marker = L.marker([item.lat, item.lng], { icon: createPinIcon(item), title: item.name, keyboard: false });
        item.marker.bindTooltip(item.name, { direction: 'top', offset: [0, -14], className: 'name-tip' });
        item.marker.on('click', () => select(item.id, { from: 'map' }));
      }
      state.byId.set(item.id, item);
      return item;
    });

    buildChips();
    apply({ fit: false });
    el.loading.hidden = true;

    requestAnimationFrame(() => {
      const quick = state.all.filter((m) => hasGeo(m) && QUICK_DISTRICTS.includes(m.district));
      fitTo(quick.map((m) => [m.lat, m.lng]), 14);
    });
  }

  /* ───────── 필터 칩 ───────── */
  function countBy(list, key) {
    const c = new Map();
    for (const m of list) c.set(m[key], (c.get(m[key]) || 0) + 1);
    return c;
  }
  function chipHTML(value, label, { quick = false, all = false, dotColor = '' } = {}) {
    const dot = dotColor ? `<span class="cat-dot" style="background:${dotColor}" aria-hidden="true"></span>` : '';
    return `<button type="button" class="chip${quick ? ' quick' : ''}" data-value="${esc(value)}"${all ? ' data-all="1"' : ''} aria-pressed="false">${dot}${esc(label)} <span class="n"></span></button>`;
  }
  function buildChips() {
    const dCount = countBy(state.all, 'district');
    const others = [...dCount.keys()].filter((d) => d && !QUICK_DISTRICTS.includes(d)).sort((a, b) => dCount.get(b) - dCount.get(a));
    el.dChips.innerHTML =
      chipHTML('', '전체', { all: true }) +
      QUICK_DISTRICTS.map((d) => chipHTML(d, d, { quick: true })).join('') +
      '<span class="chip-sep" aria-hidden="true"></span>' +
      others.map((d) => chipHTML(d, d)).join('');

    const cCount = countBy(state.all, 'category');
    const cats = [...cCount.keys()].filter(Boolean).sort((a, b) => cCount.get(b) - cCount.get(a));
    el.cChips.innerHTML =
      chipHTML('', '전체', { all: true }) +
      cats.map((c) => chipHTML(c, catDisplay(c), { dotColor: catStyle(c).color })).join('');

    el.dChips.addEventListener('click', (e) => onChip(e, state.districts, true));
    el.cChips.addEventListener('click', (e) => onChip(e, state.categories, false));

    for (const row of [el.dChips, el.cChips]) {
      row.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && row.scrollWidth > row.clientWidth) {
          row.scrollLeft += e.deltaY;
          e.preventDefault();
        }
      }, { passive: false });
    }
  }
  function onChip(e, set, isDistrict) {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    if (chip.dataset.all) set.clear();
    else {
      const v = chip.dataset.value;
      set.has(v) ? set.delete(v) : set.add(v);
    }
    closeDetail({ silent: true });
    apply({ fit: isDistrict });
    if (MOBILE.matches && (state.sheet === 'peek' || state.sheet === 'min')) setSheet('half');
  }
  function renderActiveChips() {
    const chips = [];
    for (const d of state.districts) {
      chips.push(`<button type="button" class="active-chip" data-kind="district" data-value="${esc(d)}">${esc(d)} <span class="x" aria-hidden="true">×</span></button>`);
    }
    for (const c of state.categories) {
      chips.push(`<button type="button" class="active-chip" data-kind="category" data-value="${esc(c)}">${esc(catDisplay(c))} <span class="x" aria-hidden="true">×</span></button>`);
    }
    el.activeChips.innerHTML = chips.join('');
    el.activeChips.hidden = chips.length === 0;
  }
  el.activeChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.active-chip');
    if (!btn) return;
    const { kind, value } = btn.dataset;
    if (kind === 'district') state.districts.delete(value);
    else if (kind === 'category') state.categories.delete(value);
    closeDetail({ silent: true });
    apply({ fit: kind === 'district' });
  });

  function syncChips() {
    const byQuery = state.all.filter(matchQuery);
    const dCount = countBy(byQuery.filter((m) => !state.categories.size || state.categories.has(m.category)), 'district');
    const cCount = countBy(byQuery.filter((m) => !state.districts.size || state.districts.has(m.district)), 'category');
    paintChips(el.dChips, state.districts, dCount);
    paintChips(el.cChips, state.categories, cCount);
    const active = state.districts.size || state.categories.size || state.terms.length;
    el.reset.hidden = !active;
    const picked = state.districts.size + state.categories.size;
    el.filterBadge.textContent = String(picked);
    el.filterBadge.hidden = picked === 0;
    el.filterToggle.classList.toggle('active', picked > 0);
    renderActiveChips();
  }

  /* ───────── 모바일 필터 접기 ───────── */
  function setFilters(open) {
    el.topbar.classList.toggle('open', open);
    el.filterToggle.setAttribute('aria-expanded', String(open));
    el.filterToggle.setAttribute('aria-label', open ? '필터 접기' : '필터 펼치기');
  }
  el.filterToggle.addEventListener('click', () => setFilters(!el.topbar.classList.contains('open')));
  function collapseFilters() { if (MOBILE.matches) setFilters(false); }
  function paintChips(row, set, counts) {
    let total = 0;
    counts.forEach((n) => { total += n; });
    for (const chip of row.querySelectorAll('.chip')) {
      const isAll = !!chip.dataset.all;
      const n = isAll ? total : counts.get(chip.dataset.value) || 0;
      chip.querySelector('.n').textContent = n.toLocaleString('ko-KR');
      chip.setAttribute('aria-pressed', String(isAll ? set.size === 0 : set.has(chip.dataset.value)));
      chip.classList.toggle('zero', !isAll && n === 0 && !set.has(chip.dataset.value));
    }
  }

  /* ───────── 필터 적용 ───────── */
  function matchQuery(m) {
    for (const t of state.terms) if (!m.hay.includes(t)) return false;
    return true;
  }
  function apply({ fit = false } = {}) {
    state.filtered = state.all.filter((m) =>
      (!state.districts.size || state.districts.has(m.district)) &&
      (!state.categories.size || state.categories.has(m.category)) &&
      matchQuery(m));

    cluster.clearLayers();
    cluster.addLayers(state.filtered.filter((m) => m.marker).map((m) => m.marker));

    syncChips();
    renderList();

    if (fit) {
      const pts = state.filtered.filter(hasGeo).map((m) => [m.lat, m.lng]);
      if (pts.length) fitTo(pts, 16);
    }
  }

  /* ───────── 목록 ───────── */
  function computeShown() {
    let list = state.filtered;
    if (state.inView) {
      const b = map.getBounds();
      list = list.filter((m) => hasGeo(m) && b.contains([m.lat, m.lng]));
    }
    list = list.slice();
    if (state.sort === 'distance' && state.me) {
      list.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity));
    } else {
      list.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    }
    return list;
  }
  function itemHTML(m) {
    const dist = state.me && m.dist != null ? `<span class="item-dist">${fmtDist(m.dist)}</span>` : '';
    const nogeo = hasGeo(m) ? '' : ' · <span class="nogeo">지도 위치 없음</span>';
    const st = catStyle(m.category);
    return `<li><button type="button" class="item${m.id === state.selectedId ? ' active' : ''}" data-id="${m.id}">
      <div class="item-top"><span class="item-name">${highlight(m.name)}</span>${dist}</div>
      <div class="item-meta"><span class="cat-dot" style="background:${st.color}" aria-hidden="true"></span><span>${esc(catDisplay(m.category))} · ${esc(m.district)}${nogeo}</span></div>
      <div class="item-benefit">${highlight(m.benefit || '혜택 정보 없음')}</div>
    </button></li>`;
  }
  function renderList() {
    state.shown = computeShown();
    state.rendered = 0;
    el.count.textContent = state.shown.length.toLocaleString('ko-KR');
    document.getElementById('mini-count').textContent = el.count.textContent;
    el.list.innerHTML = '';

    if (state.sort === 'distance' && !state.me) {
      el.notice.textContent = '‘내 위치’를 누르면 가까운 순으로 정렬해 드려요.';
      el.notice.hidden = false;
    } else el.notice.hidden = true;

    if (!state.shown.length) {
      el.list.innerHTML = `<li class="empty"><strong>조건에 맞는 업체가 없어요</strong>${
        state.inView ? '지도를 옮기거나 ‘지도 화면 안만’을 꺼 보세요.' : '검색어나 필터를 바꿔 보세요.'}</li>`;
      return;
    }
    renderMore();
    el.listView.scrollTop = 0;
  }
  function renderMore() {
    const next = state.shown.slice(state.rendered, state.rendered + PAGE);
    if (!next.length) return;
    el.list.insertAdjacentHTML('beforeend', next.map(itemHTML).join(''));
    state.rendered += next.length;
  }
  new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting) && state.rendered < state.shown.length) renderMore();
  }, { root: el.listView, rootMargin: '400px' }).observe(el.more);

  el.list.addEventListener('click', (e) => {
    const btn = e.target.closest('.item');
    if (btn) select(Number(btn.dataset.id), { from: 'list' });
  });

  /* ───────── 상세 카드 ───────── */
  function directionLinks(m) {
    const name = m.name.replace(/[,/]/g, ' ').trim();
    if (!hasGeo(m)) {
      const q = encodeURIComponent(m.clean_address || m.address || m.name);
      return {
        naver: `https://map.naver.com/p/search/${q}`,
        kakao: `https://map.kakao.com/?q=${q}`,
      };
    }
    const enc = encodeURIComponent(name);
    return {
      naver: `https://map.naver.com/p/search/${encodeURIComponent(m.clean_address || m.address || name)}`,
      naverApp: `nmap://route/public?dlat=${m.lat}&dlng=${m.lng}&dname=${enc}&appname=${encodeURIComponent(location.hostname || 'familycard-map')}`,
      kakao: state.me
        ? `https://map.kakao.com/link/from/${encodeURIComponent('내 위치')},${state.me.lat},${state.me.lng}/to/${enc},${m.lat},${m.lng}`
        : `https://map.kakao.com/link/to/${enc},${m.lat},${m.lng}`,
    };
  }
  function findNearbyGroup(m) {
    if (!hasGeo(m)) return [m.id];
    const near = state.filtered
      .filter((o) => hasGeo(o) && haversine(m, o) <= NEARBY_RADIUS_M)
      .sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    if (!near.some((o) => o.id === m.id)) near.unshift(m);
    return near.map((o) => o.id);
  }
  function syncNearbyNav() {
    const total = state.nearbyGroup.length;
    if (total <= 1) {
      el.nearbyNav.hidden = true;
      return;
    }
    const idx = Math.max(0, state.nearbyGroup.indexOf(state.selectedId));
    el.nearbyPos.textContent = `${idx + 1} / ${total}`;
    el.nearbyNav.hidden = false;
  }
  el.nearbyPrev.addEventListener('click', () => {
    const total = state.nearbyGroup.length;
    if (total <= 1) return;
    const idx = state.nearbyGroup.indexOf(state.selectedId);
    const nextId = state.nearbyGroup[(idx - 1 + total) % total];
    select(nextId, { from: 'nearby', keepGroup: true });
  });
  el.nearbyNext.addEventListener('click', () => {
    const total = state.nearbyGroup.length;
    if (total <= 1) return;
    const idx = state.nearbyGroup.indexOf(state.selectedId);
    const nextId = state.nearbyGroup[(idx + 1) % total];
    select(nextId, { from: 'nearby', keepGroup: true });
  });

  function renderDetail(m) {
    const tel = telHref(m.phone);
    const home = homepageHref(m.homepage);
    const dl = directionLinks(m);
    const st = catStyle(m.category);
    const distBadge = state.me && m.dist != null ? `<span class="badge distance">${fmtDist(m.dist)}</span>` : '';
    const addr = cleanDisplayAddress(m);
    el.detail.innerHTML = `
      <div class="d-body">
        <div class="d-badges">
          <span class="badge cat" style="background:${st.color}">${esc(catDisplay(m.category))}</span>
          <span class="badge dist">${esc(m.district)}</span>
          ${distBadge}
        </div>
        <h2 class="d-name">${esc(m.name)}</h2>
        <div class="benefit">
          <span class="lbl">가족사랑카드 우대혜택</span>
          <p>${esc(m.benefit || '혜택 정보가 등록되어 있지 않아요.')}</p>
        </div>
        <div class="d-actions-row">
          <a class="action-btn${tel ? ' primary' : ' disabled'}" ${tel ? `href="${tel}"` : 'aria-disabled="true"'}>
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>
            <span>전화</span>
          </a>
          <a class="action-btn" href="${esc(dl.kakao)}" target="_blank" rel="noopener">
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z"/><circle cx="12" cy="11" r="2.2"/></svg>
            <span>카카오맵</span>
          </a>
          <a class="action-btn" href="${esc(dl.naver)}" target="_blank" rel="noopener"${dl.naverApp ? ` data-app="${esc(dl.naverApp)}"` : ''}>
            <svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
            <span>네이버지도</span>
          </a>
        </div>
        <ul class="d-rows">
          <li class="d-row"><span class="k">주소</span><span class="v">${esc(addr)}${hasGeo(m) ? '' : '<br><small>지도 좌표가 없어 지도에는 표시되지 않아요.</small>'}</span>
            <button type="button" class="copy-btn" data-copy="${esc(m.clean_address || addr)}">복사</button></li>
          ${m.phone ? `<li class="d-row"><span class="k">전화</span><span class="v">${tel ? `<a href="${tel}">${esc(m.phone)}</a>` : esc(m.phone)}</span><span></span></li>` : ''}
          ${home ? `<li class="d-row"><span class="k">홈페이지</span><span class="v"><a href="${esc(home)}" target="_blank" rel="noopener">${esc(home.replace(/^https?:\/\//, '').replace(/\/$/, ''))}</a></span><span></span></li>` : ''}
        </ul>
        <p class="d-note">혜택 내용은 업체 사정에 따라 바뀔 수 있어요. 방문 전에 전화로 확인하고, 결제 전에 가족사랑카드를 보여 주세요.</p>
      </div>`;
  }
  const IS_PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  el.detail.addEventListener('click', async (e) => {
    const appLink = e.target.closest('a[data-app]');
    if (appLink && IS_PHONE) {
      e.preventDefault();
      const web = appLink.href;
      let left = false;
      const onHide = () => { if (document.hidden) left = true; };
      document.addEventListener('visibilitychange', onHide, { once: true });
      location.href = appLink.dataset.app;
      setTimeout(() => { if (!left && !document.hidden) location.href = web; }, 1500);
      return;
    }
    const btn = e.target.closest('.copy-btn');
    if (!btn) return;
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      toast('주소를 복사했어요.');
    } catch {
      toast('복사하지 못했어요. 주소를 길게 눌러 복사해 주세요.');
    }
  });

  function select(id, { from = 'list', keepGroup = false } = {}) {
    const m = state.byId.get(id);
    if (!m) return;
    collapseFilters();
    const wasDetail = !el.detailView.hidden;
    if (!wasDetail) state.listScroll = el.listView.scrollTop;
    state.selectedId = id;
    if (!keepGroup) state.nearbyGroup = findNearbyGroup(m);

    renderDetail(m);
    syncNearbyNav();
    el.listView.hidden = true;
    el.detailView.hidden = false;
    el.detailView.scrollTop = 0;
    el.list.querySelectorAll('.item.active').forEach((n) => n.classList.remove('active'));
    el.list.querySelector(`.item[data-id="${id}"]`)?.classList.add('active');

    if (wasDetail) history.replaceState({ detail: id }, '');
    else history.pushState({ detail: id }, '');

    if (MOBILE.matches && state.sheet !== 'half') setSheet('half');

    if (hasGeo(m)) {
      const ll = [m.lat, m.lng];
      const icon = createSelectedIcon(m);
      if (selMarker) {
        selMarker.setLatLng(ll);
        selMarker.setIcon(icon);
      } else {
        selMarker = L.marker(ll, { icon, interactive: false, zIndexOffset: 1000, keyboard: false }).addTo(map);
      }
      requestAnimationFrame(() => focusOn(ll, from === 'map' || from === 'nearby' ? Math.max(map.getZoom(), 15) : Math.max(map.getZoom(), 17)));
    } else if (selMarker) {
      map.removeLayer(selMarker); selMarker = null;
    }
    if (from !== 'nearby') el.back.focus({ preventScroll: true });
  }
  function closeDetail({ silent = false, foldSheet = false } = {}) {
    if (el.detailView.hidden) return;
    el.detailView.hidden = true;
    el.listView.hidden = false;
    el.listView.scrollTop = state.listScroll;
    state.selectedId = null;
    state.nearbyGroup = [];
    el.nearbyNav.hidden = true;
    el.list.querySelectorAll('.item.active').forEach((n) => n.classList.remove('active'));
    if (selMarker) { map.removeLayer(selMarker); selMarker = null; }
    if (foldSheet && MOBILE.matches) setSheet('peek');
    if (!silent && history.state?.detail) history.back();
    else if (history.state?.detail) history.replaceState(null, '');
  }
  el.back.addEventListener('click', () => {
    if (history.state?.detail) history.back();
    else closeDetail({ silent: true });
  });
  el.detailClose.addEventListener('click', () => {
    closeDetail({ silent: true, foldSheet: true });
  });
  window.addEventListener('popstate', () => {
    if (!el.detailView.hidden) closeDetail({ silent: true });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.detailView.hidden) el.back.click();
  });

  /* ───────── 검색 ───────── */
  const runSearch = debounce(() => {
    const raw = el.q.value.trim();
    state.rawTerms = raw ? raw.split(/\s+/).filter(Boolean) : [];
    state.terms = state.rawTerms.map(norm);
    closeDetail({ silent: true });
    apply({ fit: false });
  }, 150);
  el.q.addEventListener('input', () => {
    el.qClear.hidden = !el.q.value;
    runSearch();
    if (MOBILE.matches && (state.sheet === 'peek' || state.sheet === 'min') && el.q.value) setSheet('half');
  });
  el.q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el.q.blur();
      setTimeout(() => {
        const pts = state.filtered.filter(hasGeo).map((m) => [m.lat, m.lng]);
        if (pts.length && state.terms.length) fitTo(pts, 16);
        if (MOBILE.matches) setSheet('half');
      }, 180);
    }
  });
  el.qClear.addEventListener('click', () => {
    el.q.value = '';
    el.qClear.hidden = true;
    runSearch();
    el.q.focus();
  });
  el.reset.addEventListener('click', () => {
    state.districts.clear();
    state.categories.clear();
    el.q.value = '';
    el.qClear.hidden = true;
    state.terms = []; state.rawTerms = [];
    closeDetail({ silent: true });
    apply({ fit: false });
  });

  /* ───────── 정렬 · 지도 화면 안만 ───────── */
  el.sort.addEventListener('change', () => {
    state.sort = el.sort.value;
    if (state.sort === 'distance' && !state.me) locate();
    renderList();
  });
  el.inView.addEventListener('change', () => {
    state.inView = el.inView.checked;
    renderList();
  });
  map.on('dragstart click', collapseFilters);
  map.on('moveend', debounce(() => { if (state.inView && el.detailView.hidden) renderList(); }, 120));

  /* ───────── 내 위치 ───────── */
  let locating = false;
  function setBusy(on) {
    locating = on;
    el.locateTop.classList.toggle('busy', on);
    el.locateFab.classList.toggle('busy', on);
  }
  function locate() {
    if (locating) return;
    if (!('geolocation' in navigator)) { toast('이 브라우저는 위치 확인을 지원하지 않아요.'); return; }
    if (!window.isSecureContext) { toast('위치 확인은 https 주소나 localhost에서만 돼요.'); return; }
    setBusy(true);
    navigator.geolocation.getCurrentPosition(onLocated, (err) => {
      setBusy(false);
      const msg = {
        1: '위치 권한이 꺼져 있어요. 브라우저 설정에서 이 사이트의 위치 접근을 허용해 주세요.',
        2: '현재 위치를 찾지 못했어요. 잠시 뒤 다시 시도해 주세요.',
        3: '위치 확인 시간이 초과됐어요. 다시 시도해 주세요.',
      }[err.code] || '위치를 확인하지 못했어요.';
      toast(msg, 4500);
      if (state.sort === 'distance') { state.sort = 'name'; el.sort.value = 'name'; renderList(); }
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  }
  function onLocated(pos) {
    setBusy(false);
    const me = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy };
    state.me = me;
    for (const m of state.all) m.dist = hasGeo(m) ? haversine(me, m) : null;

    const ll = [me.lat, me.lng];
    if (meMarker) { meMarker.setLatLng(ll); meCircle.setLatLng(ll).setRadius(me.acc); }
    else {
      meCircle = L.circle(ll, { radius: me.acc, color: '#1A73E8', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
      meMarker = L.marker(ll, { icon: meIcon, zIndexOffset: 900, keyboard: false, title: '내 위치' }).addTo(map);
    }

    state.sort = 'distance';
    el.sort.value = 'distance';
    closeDetail({ silent: true });
    renderList();

    const nearest = state.shown.find((m) => m.dist != null);
    if (nearest && nearest.dist > 50000) {
      toast(`부산에서 먼 곳에 계신 것 같아요. 가장 가까운 참여업체까지 ${fmtDist(nearest.dist)}예요.`, 5000);
      focusOn(ll, 11);
    } else {
      if (MOBILE.matches) setSheet('half');
      requestAnimationFrame(() => focusOn(ll, 16));
      toast('내 위치에서 가까운 순으로 정렬했어요.');
    }
  }
  el.locateTop.addEventListener('click', locate);
  el.locateFab.addEventListener('click', locate);

  /* ───────── 모바일 아래 시트 ───────── */
  function snapHeights() {
    const full = el.panel.getBoundingClientRect().height || window.innerHeight - 40;
    return {
      min: 48,
      peek: 154, // 개수·정렬 줄 + 첫 번째 참여업체 카드가 살짝 보이게
      half: Math.round(Math.min(window.innerHeight * 0.50, full)),
      full: Math.round(full),
    };
  }
  function sheetVisiblePx() {
    return MOBILE.matches ? snapHeights()[state.sheet] : 0;
  }
  function setSheet(name) {
    state.sheet = name;
    const h = snapHeights()[name];
    document.documentElement.style.setProperty('--sheet-visible', `${h}px`);
    el.locateFab.classList.toggle('hidden-by-sheet', name === 'full');
    el.panel.classList.toggle('is-min', name === 'min');
  }
  const sheetMini = $('sheet-mini');
  $('sheet-min-btn').addEventListener('click', () => setSheet('min'));
  sheetMini.addEventListener('click', (e) => { if (e.detail === 0) setSheet('half'); });
  (function sheetDrag() {
    let startY = 0, startVisible = 0, lastY = 0, lastT = 0, vel = 0, moved = false, active = false;
    const handles = [el.grip, sheetMini, el.listView.querySelector('.list-toolbar'), el.detailBar];
    const onDown = (e) => {
      if (!MOBILE.matches) return;
      if (e.target.closest('select, input, label, .sheet-min-btn, .nearby-nav, .detail-close, .back-btn') && e.currentTarget !== el.grip) return;
      active = true; moved = false;
      startY = lastY = e.clientY; lastT = performance.now(); vel = 0;
      startVisible = snapHeights()[state.sheet];
      el.panel.classList.add('dragging');
      e.currentTarget.setPointerCapture?.(e.pointerId);
    };
    const onMove = (e) => {
      if (!active) return;
      const dy = e.clientY - startY;
      if (Math.abs(dy) > 4) moved = true;
      const now = performance.now();
      vel = (e.clientY - lastY) / Math.max(1, now - lastT);
      lastY = e.clientY; lastT = now;
      const s = snapHeights();
      const vis = Math.max(s.min - 10, Math.min(s.full, startVisible - dy));
      document.documentElement.style.setProperty('--sheet-visible', `${vis}px`);
    };
    const onUp = (e) => {
      if (!active) return;
      active = false;
      el.panel.classList.remove('dragging');
      const s = snapHeights();
      if (!moved) {
        if (e.currentTarget === sheetMini) setSheet('half');
        else if (e.currentTarget === el.grip) setSheet(state.sheet === 'peek' ? 'half' : state.sheet === 'half' ? 'full' : 'half');
        else setSheet(state.sheet);
        return;
      }
      const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sheet-visible'));
      let target;
      if (vel < -0.5) target = cur > s.half ? 'full' : 'half';
      else if (vel > 0.5) target = cur < s.peek ? 'min' : cur < s.half ? 'peek' : 'half';
      else target = ['min', 'peek', 'half', 'full'].reduce((best, k) => (Math.abs(s[k] - cur) < Math.abs(s[best] - cur) ? k : best), 'peek');
      setSheet(target);
    };
    for (const h of handles) {
      if (!h) continue;
      h.addEventListener('pointerdown', onDown);
      h.addEventListener('pointermove', onMove);
      h.addEventListener('pointerup', onUp);
      h.addEventListener('pointercancel', onUp);
    }
  })();

  new ResizeObserver(() => {
    const b = el.topbar.getBoundingClientRect().bottom;
    document.documentElement.style.setProperty('--top-h', MOBILE.matches ? `${Math.round(b)}px` : '0px');
  }).observe(el.topbar);

  function onLayoutChange() {
    setSheet(state.sheet);
    map.invalidateSize();
  }
  MOBILE.addEventListener?.('change', onLayoutChange);
  window.addEventListener('resize', debounce(onLayoutChange, 150));
  setSheet('peek');

  load();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
