(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem('vdp_' + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set(k, v) {
      try { localStorage.setItem('vdp_' + k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ }
    },
  };

  const state = {
    format: store.get('format', 'mp4'),
    queue: [],
    groups: {}, // listas en la cola: id → { id, title, open, shown }
    folder: '', // carpeta elegida a mano; vacía = automática
    running: false,
    ready: false,
    updating: false,
    engineError: '',
    tab: 'new',
  };
  let history = store.get('history', []);
  let YtDlp = null;
  let seq = 0;

  // ----------------------------------------------------------- utilidades
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  const icon = (name) => '<svg class="ico"><use href="#i-' + name + '"/></svg>';

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  const consoleEl = $('#console');
  function log(line) {
    if (!line) return;
    consoleEl.textContent += line + '\n';
    const lines = consoleEl.textContent.split('\n');
    if (lines.length > 300) consoleEl.textContent = lines.slice(-300).join('\n');
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }

  function fmtEta(sec) {
    if (!sec || sec < 0) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    return h > 0
      ? h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
      : m + ':' + String(s).padStart(2, '0');
  }

  function ago(ts) {
    if (!ts) return 'nunca';
    const min = Math.floor((Date.now() - ts) / 60000);
    if (min < 2) return 'hace un momento';
    if (min < 60) return 'hace ' + min + ' min';
    const h = Math.floor(min / 60);
    if (h < 24) return 'hace ' + h + (h === 1 ? ' hora' : ' horas');
    const d = Math.floor(h / 24);
    return 'hace ' + d + (d === 1 ? ' día' : ' días');
  }

  function extractUrls(text) {
    const found = (text || '').match(/https?:\/\/[^\s"'<>]+/gi) || [];
    return Array.from(new Set(found.map((u) => u.replace(/[),.;]+$/, ''))));
  }

  // Clave estable por video para el historial.
  function videoKey(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^(www|m)\./, '');
      if (host === 'youtu.be') return 'yt:' + u.pathname.slice(1).split('/')[0];
      if (host.endsWith('youtube.com')) {
        const v = u.searchParams.get('v');
        if (v) return 'yt:' + v;
        const m = u.pathname.match(/^\/(shorts|embed|live)\/([\w-]{6,})/);
        if (m) return 'yt:' + m[2];
      }
      return u.origin + u.pathname + u.search;
    } catch (e) { return url; }
  }

  // ------------------------------------------------------ carpetas y listas
  const SITE_NAMES = [
    [/(^|\.)(youtube\.com|youtu\.be)$/, 'YouTube'],
    [/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/, 'Facebook'],
    [/(^|\.)tiktok\.com$/, 'TikTok'],
    [/(^|\.)instagram\.com$/, 'Instagram'],
    [/(^|\.)(x|twitter)\.com$/, 'X'],
    [/(^|\.)vimeo\.com$/, 'Vimeo'],
  ];

  // Nombre de carpeta para un sitio: www.dailymotion.com → Dailymotion, tv.unam.mx → Unam.
  function siteName(url) {
    let host;
    try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return 'Otros'; }
    const known = SITE_NAMES.find((s) => s[0].test(host));
    if (known) return known[1];
    const parts = host.split('.');
    parts.pop();
    if (parts.length > 1 && /^(com?|org|net|gob|gov|edu|ac)$/.test(parts[parts.length - 1])) parts.pop();
    const name = parts.pop() || '';
    return name ? name[0].toUpperCase() + name.slice(1) : 'Otros';
  }

  // Quita lo que Android no acepta en el nombre de una carpeta.
  function cleanFolder(name) {
    const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ');
    return Array.from(s).slice(0, 60).join('').replace(/^[ .]+|[ .]+$/g, '');
  }

  const typeFolder = (fmt) => (fmt === 'mp3' ? 'Audio' : 'Videos');
  const joinPath = (...parts) => parts.filter(Boolean).join('/');

  // Dónde se guarda un video suelto: la carpeta elegida a mano o la automática.
  function looseFolder(url, fmt) {
    const type = typeFolder(fmt);
    if (state.folder) return { folder: joinPath(type, state.folder) };
    const by = store.get('sortBy', 'site');
    if (by === 'channel') return { folder: type, byChannel: true };
    return { folder: by === 'site' ? joinPath(type, siteName(url)) : type };
  }

  // Reconoce los enlaces de listas. «video» es el video suelto que venía en el mismo enlace.
  function listOf(raw) {
    let u;
    try { u = new URL(raw); } catch (e) { return null; }
    const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    const path = u.pathname.replace(/\/+$/, '');
    if (host === 'youtube.com' || host === 'youtu.be') {
      const id = u.searchParams.get('list');
      const v = host === 'youtu.be' ? path.slice(1) : (path === '/watch' ? u.searchParams.get('v') : '');
      // Los mixes (RD…) los arma YouTube y no tienen fin: se toma solo el video.
      const mix = /^RD(?!CLAK)/.test(id || '');
      if (id && !(mix && v)) {
        return {
          url: 'https://www.youtube.com/playlist?list=' + encodeURIComponent(id),
          video: v ? 'https://www.youtube.com/watch?v=' + v : '',
        };
      }
      const ch = path.match(/^(\/@[^/]+|\/(?:channel|c|user)\/[^/]+)(\/(?:videos|shorts|streams))?$/);
      if (ch) return { url: 'https://www.youtube.com' + ch[1] + (ch[2] || '/videos'), video: '', channel: true };
      return null;
    }
    if (host === 'tiktok.com' && /^\/@[^/]+$/.test(path)) return { url: raw, video: '', channel: true };
    if (/\/(playlists?|sets|albums?|showcase|channels|collections?)\/[^/]+/.test(path)) return { url: raw, video: '' };
    return null;
  }

  // yt-dlp explica las fallas en inglés; estas son las que más se repiten.
  const ERRORS = [
    [/private video/i, 'Video privado'],
    [/members[- ]only|join this channel/i, 'Solo para miembros del canal'],
    [/confirm your age|age-restricted/i, 'El sitio pide confirmar la edad'],
    [/not a bot/i, 'El sitio pide comprobar que no eres un robot. Espera un rato y reintenta.'],
    [/rate-limited|HTTP Error 429|too many requests/i, 'Demasiadas descargas seguidas. Espera un rato y reintenta.'],
    [/in your country/i, 'No está disponible en tu país'],
    [/playlist does not exist|unviewable/i, 'La lista no existe o es privada'],
    [/no space left|ENOSPC/i, 'Ya no hay espacio en el teléfono'],
    [/video unavailable|removed by the uploader|account associated|HTTP Error 4(04|10)/i, 'El video ya no está disponible'],
    [/HTTP Error 403/i, 'El sitio rechazó la descarga. Reintenta en un rato.'],
    [/unsupported url/i, 'Ese enlace no es compatible'],
    [/unable to (download|connect)|urlopen|timed out|resolve|unreachable|no address/i, 'Sin conexión, o el sitio no responde'],
  ];
  function friendly(msg) {
    const hit = ERRORS.find((e) => e[0].test(msg));
    return hit ? hit[1] : msg;
  }
  // Con estas fallas no tiene caso seguir con el resto de la cola.
  const STOP_ALL = /no space left|ENOSPC|not a bot|rate-limited|HTTP Error 429|too many requests/i;
  const isOffline = (msg) => /unable to (download|connect)|urlopen|timed out|resolve|unreachable|no address/i.test(msg) &&
    !/HTTP Error 4\d\d/i.test(msg);

  function parseTitle(line) {
    let m = line.match(/Destination:\s*(.+)$/);
    if (!m) m = line.match(/Merging formats into\s+"?(.+?)"?$/);
    if (!m) return null;
    let name = m[1].split('/').pop();
    name = name.replace(/\.[A-Za-z0-9]{2,4}$/, '').replace(/\.f\d+$/, '');
    return name || null;
  }

  function nativePlugin(name) {
    const c = window.Capacitor;
    if (!c) return null;
    if (c.Plugins && c.Plugins[name]) return c.Plugins[name];
    return null;
  }

  // ----------------------------------------------------------------- tema
  function isDark() {
    const t = store.get('theme', 'auto');
    if (t === 'dark') return true;
    if (t === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function syncSystemBars() {
    const sb = nativePlugin('StatusBar');
    if (!sb) return;
    const dark = isDark();
    try {
      sb.setBackgroundColor({ color: dark ? '#0e1218' : '#f2f4f8' });
      sb.setStyle({ style: dark ? 'DARK' : 'LIGHT' });
    } catch (e) { /* sin barra de estado */ }
  }

  function applyTheme() {
    const t = store.get('theme', 'auto');
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    $$('[data-theme]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.theme === t)));
    syncSystemBars();
  }
  $$('[data-theme]').forEach((b) => b.addEventListener('click', () => {
    store.set('theme', b.dataset.theme);
    applyTheme();
  }));
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemBars();
    if (mq.addEventListener) mq.addEventListener('change', onChange);
  }

  // ----------------------------------------------------------- pestañas
  function showTab(name) {
    state.tab = name;
    $$('.screen').forEach((s) => s.classList.toggle('active', s.id === 's-' + name));
    $$('.tab').forEach((t) => {
      const on = t.dataset.tab === name;
      t.classList.toggle('active', on);
      if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
    });
    if (name === 'lib') libOpen();
  }
  $$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  $('#goNew').addEventListener('click', () => { showTab('new'); $('#urls').focus(); });

  // El botón «atrás» del sistema vuelve a Nuevo y, desde ahí, cierra la app.
  const AppPlugin = nativePlugin('App');
  if (AppPlugin && AppPlugin.addListener) {
    AppPlugin.addListener('backButton', () => {
      if (!$('#sheet').hidden) closeSheet();
      else if (!$('#fSheet').hidden) closeFolders();
      else if (lv.open) nextList();
      else if (state.tab === 'lib' && lib.folder) openFolder('');
      else if (state.tab !== 'new') showTab('new');
      else if (AppPlugin.exitApp) AppPlugin.exitApp();
    });
  }

  // ---------------------------------------------------------------- motor
  function renderEngine() {
    const banner = $('#banner');
    let text = '';
    let isErr = false;
    if (state.engineError) { text = state.engineError; isErr = true; }
    else if (state.updating) text = 'Actualizando el motor de descarga…';
    else if (!state.ready) text = 'Preparando el motor de descarga…';
    banner.hidden = !text;
    banner.classList.toggle('error', isErr);
    $('#bannerText').textContent = text;

    let sub;
    if (state.engineError) sub = 'No disponible';
    else if (state.updating) sub = 'Actualizando…';
    else if (!state.ready) sub = 'Preparando…';
    else sub = 'Listo · actualizado ' + ago(store.get('lastUpdate', 0));
    $('#engineText').textContent = sub;
    updateButtons();
  }

  function humanStatus(s) {
    const v = String(s || '').toUpperCase();
    if (v.includes('ALREADY')) return 'Ya tienes la última versión';
    if (v.includes('DONE')) return 'Motor actualizado';
    return 'Motor actualizado';
  }

  async function updateEngine(manual) {
    if (!YtDlp || state.updating || !state.ready) return;
    state.updating = true;
    renderEngine();
    try {
      const r = await YtDlp.updateEngine();
      store.set('lastUpdate', Date.now());
      if (manual) toast(humanStatus(r && r.status));
    } catch (e) {
      log('No se pudo actualizar: ' + (e && e.message ? e.message : e));
      if (manual) toast('No se pudo actualizar. Revisa tu conexión.');
    } finally {
      state.updating = false;
      renderEngine();
    }
  }
  $('#updateBtn').addEventListener('click', () => updateEngine(true));

  async function init() {
    YtDlp = nativePlugin('YtDlp');
    if (!YtDlp) {
      state.engineError = 'Esta app solo funciona instalada en Android.';
      renderEngine();
      return;
    }
    renderEngine();
    try {
      await YtDlp.prepare();
      state.ready = true;
      store.set('lastUpdate', store.get('lastUpdate', 0));
      renderEngine();
    } catch (e) {
      state.engineError = (e && e.message) || 'No se pudo iniciar el motor.';
      renderEngine();
      return;
    }
    await recover();
    // yt-dlp envejece rápido: se actualiza si pasaron más de 2 días (y nada se está bajando).
    if (!state.running && Date.now() - store.get('lastUpdate', 0) > 2 * 24 * 3600 * 1000) await updateEngine(false);
    checkShared();
  }

  // ------------------------------------------------ enlaces compartidos
  async function checkShared() {
    if (!YtDlp) return;
    try {
      const r = await YtDlp.getSharedText();
      const urls = extractUrls(r && r.text);
      if (urls.length) {
        const cur = extractUrls($('#urls').value);
        urls.forEach((u) => { if (!cur.includes(u)) cur.push(u); });
        $('#urls').value = cur.join('\n');
        showTab('new');
        syncField();
        toast(urls.length === 1 ? 'Enlace recibido' : urls.length + ' enlaces recibidos');
      }
    } catch (e) { /* nada compartido */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    checkPending();
    checkShared();
  });

  // ----------------------------------------------------------- formulario
  function syncField() {
    const ta = $('#urls');
    const urls = extractUrls(ta.value);
    const n = urls.length;
    const hasText = ta.value.trim().length > 0;
    const tool = $('#pasteBtn');
    tool.classList.toggle('has-text', hasText);
    tool.setAttribute('aria-label', hasText ? 'Borrar texto' : 'Pegar enlace');
    tool.innerHTML = icon(hasText ? 'close' : 'paste');
    const btn = $('#startBtn');
    if (n === 0) btn.textContent = 'Descargar';
    else if (n === 1 && asList(urls[0])) btn.textContent = 'Ver los videos de la lista';
    else btn.textContent = 'Descargar ' + n + (n === 1 ? ' enlace' : ' enlaces');
    updateButtons();
  }
  $('#urls').addEventListener('input', syncField);

  $('#pasteBtn').addEventListener('click', async () => {
    const ta = $('#urls');
    if (ta.value.trim()) { ta.value = ''; syncField(); return; }
    try {
      const text = await navigator.clipboard.readText();
      const urls = extractUrls(text);
      if (!urls.length) { toast('No hay enlaces en el portapapeles'); return; }
      ta.value = urls.join('\n');
      syncField();
    } catch (e) {
      ta.focus();
      toast('Mantén presionado el cuadro para pegar');
    }
  });

  function applyFormat() {
    $$('[data-fmt]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.fmt === state.format)));
    $$('.only-video').forEach((r) => { r.hidden = state.format === 'mp3'; });
  }
  $$('[data-fmt]').forEach((b) => b.addEventListener('click', () => {
    state.format = b.dataset.fmt;
    store.set('format', state.format);
    applyFormat();
    lvFormatChanged();
  }));

  // La calidad se elige en Nuevo o al ver una lista: es el mismo ajuste en los dos lugares.
  const quality = $('#quality');
  $('#lvQuality').innerHTML = quality.innerHTML;
  const qualities = [quality, $('#lvQuality')];
  function setQuality(v) {
    qualities.forEach((q) => { q.value = v; });
    const opt = quality.options[quality.selectedIndex];
    const label = opt ? opt.textContent.replace(/\s*\(.*\)/, '') : '';
    $$('.quality-label').forEach((l) => { l.textContent = label; });
  }
  qualities.forEach((q) => q.addEventListener('change', () => {
    store.set('quality', q.value);
    setQuality(q.value);
  }));
  setQuality(store.get('quality', '1080'));

  function bindSwitch(sel, key, def, onChange) {
    $(sel).checked = store.get(key, def);
    $(sel).addEventListener('change', (e) => {
      store.set(key, e.target.checked);
      if (onChange) onChange();
    });
  }
  bindSwitch('#skipHist', 'skipHist', true);
  bindSwitch('#findLists', 'findLists', true, syncField);
  bindSwitch('#numberLists', 'numberLists', true);

  const SORTS = {
    site: ['Por sitio', 'YouTube, TikTok, Facebook…'],
    channel: ['Por canal o autor', 'una carpeta por cada canal'],
    none: ['Sin subcarpetas', 'todos juntos'],
  };
  const sortBy = $('#sortBy');
  function syncSort() {
    $('#sortLabel').textContent = SORTS[sortBy.value][0];
    const loose = { site: 'YouTube/', channel: 'Nombre del canal/', none: '' }[sortBy.value];
    $('#sortHint').textContent = 'Un video suelto queda en Videos/' + loose +
      ', y una lista en Videos/Nombre de la lista/. El MP3 va igual, dentro de Audio.';
  }
  sortBy.value = store.get('sortBy', 'site');
  sortBy.addEventListener('change', () => { store.set('sortBy', sortBy.value); syncSort(); });
  syncSort();

  // ------------------------------------------------------------ historial
  function renderHistory() {
    const n = history.length;
    $('#histText').textContent = n + (n === 1 ? ' video' : ' videos');
    $('#clearHist').disabled = n === 0;
  }
  // El MP3 y el MP4 de un mismo video cuentan aparte. Los registros viejos no dicen cuál era: valen por ambos.
  const sameFile = (h, key, fmt) => h.key === key && (!h.fmt || h.fmt === fmt);
  const inHistory = (key, fmt) => history.find((h) => sameFile(h, key, fmt));
  function addHistory(item) {
    const fmt = item.opts.format;
    history = history.filter((h) => !sameFile(h, item.key, fmt));
    history.push({ key: item.key, url: item.url, title: item.title || '', date: Date.now(), fmt });
    if (history.length > 5000) history = history.slice(-5000);
    store.set('history', history);
    renderHistory();
  }
  $('#clearHist').addEventListener('click', () => {
    if (!history.length) return;
    if (!confirm('¿Borrar el historial de descargas?')) return;
    history = [];
    store.set('history', history);
    renderHistory();
    toast('Historial borrado');
  });

  // ----------------------------------------------------------------- cola
  const isActive = (i) => i.status === 'pending' || i.status === 'running';
  const isOpen = (i) => isActive(i) || i.status === 'paused'; // todavía le falta terminar
  const canRetry = (i) => i.status === 'paused' || i.status === 'error' || i.status === 'cancelled';
  const byId = (id) => state.queue.filter((i) => i.id === id);
  const inGroup = (gid) => state.queue.filter((i) => i.group === gid).sort((a, b) => a.n - b.n);
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');
  const noun = (fmt) => (fmt === 'mp3' ? 'audio' : 'video');

  // «Limpiar» quita lo terminado, pero no toca las listas que siguen a medias.
  function clearable() {
    const busy = new Set(state.queue.filter((i) => i.group && isOpen(i)).map((i) => i.group));
    return state.queue.filter((i) => !isOpen(i) && !busy.has(i.group));
  }

  function updateButtons() {
    const n = extractUrls($('#urls').value).length;
    $('#startBtn').disabled = !state.ready || state.updating || n === 0;
    $('#updateBtn').disabled = !state.ready || state.updating || state.running;

    const active = state.queue.filter(isActive).length;
    const paused = state.queue.filter((i) => i.status === 'paused').length;
    const badge = $('#badge');
    badge.hidden = active === 0;
    badge.textContent = active;
    $('#queueBar').hidden = active + paused === 0;
    $('#resumeBtn').hidden = paused === 0 || active > 0;
    $('#resumeBtn').disabled = !state.ready || state.updating;
    $('#resumeBtn').textContent = 'Reanudar ' + plural(paused, 'descarga');
    $('#clearDone').hidden = clearable().length === 0;
  }

  function statusText(i) {
    switch (i.status) {
      case 'pending': return 'En espera';
      case 'running': {
        if (!(i.progress > 0)) return 'Preparando…';
        const eta = fmtEta(i.eta);
        return eta ? 'Faltan ' + eta : 'Descargando';
      }
      case 'done': return i.uri ? 'Listo · toca para abrir o eliminar' : 'Listo';
      case 'paused': return i.error ? 'En pausa · ' + i.error : 'En pausa';
      case 'error': return i.error || 'Error desconocido';
      case 'cancelled': return 'Cancelada';
      case 'skipped': return 'Ya estaba en el historial';
      default: return '';
    }
  }

  const roundBtn = (attr, id, label, name) =>
    '<button class="dl-x" type="button" data-' + attr + '="' + id + '" aria-label="' + label + '">' + icon(name) + '</button>';

  function endControl(i) {
    if (isActive(i)) {
      const pct = i.status === 'running' && i.progress > 0
        ? '<span class="dl-pct">' + Math.floor(i.progress) + '%</span>' : '';
      return pct + roundBtn('cancel', i.id, 'Cancelar', 'close');
    }
    if (canRetry(i)) return roundBtn('retry', i.id, i.status === 'paused' ? 'Reanudar' : 'Reintentar', 'retry');
    if (i.status === 'done') return '<span class="dl-end">' + icon('check') + '</span>';
    if (i.status === 'skipped') return '<span class="dl-end">' + icon('skip') + '</span>';
    return '';
  }

  function rowHtml(i) {
    const p = i.status === 'done' ? 100 : Math.max(0, Math.min(100, i.progress || 0));
    const open = i.status === 'done' && i.uri ? ' data-open="' + i.id + '" role="button" tabindex="0"' : '';
    const lead = i.group ? '<span class="dl-num">' + i.n + '</span>'
      : '<span class="dl-ico">' + icon(i.opts.format === 'mp3' ? 'music' : 'film') + '</span>';
    return '<li class="dl ' + i.status + '" data-id="' + i.id + '"' + open + ' style="--p:' + p + '%">' + lead +
      '<div class="dl-body"><span class="dl-t">' + esc(i.title || i.url) + '</span>' +
      '<span class="dl-s">' + esc(statusText(i)) + '</span></div>' +
      endControl(i) + '</li>';
  }

  // Resumen de una lista: cuántos van, qué se está bajando y en qué estado quedó.
  function groupStats(items) {
    const s = { total: items.length, done: 0, waiting: 0, paused: 0, error: 0, cancelled: 0, cur: null };
    items.forEach((i) => {
      if (i.status === 'running') s.cur = i;
      else if (i.status === 'pending') s.waiting++;
      else s[i.status]++;
    });
    const over = s.done + s.error + s.cancelled;
    s.pos = Math.min(s.total, over + 1);
    s.pct = ((over + (s.cur ? (s.cur.peak || 0) / 100 : 0)) * 100) / s.total;
    s.status = s.cur ? 'running' : s.waiting ? 'pending' : s.paused ? 'paused'
      : s.done === s.total ? 'done' : s.error ? 'error' : 'cancelled';
    s.fmt = items[0].opts.format;
    return s;
  }

  function groupText(s) {
    const ready = s.done + ' de ' + s.total + ' listos';
    if (s.cur) {
      const eta = s.cur.progress > 0 ? fmtEta(s.cur.eta) : '';
      return s.pos + ' de ' + s.total + (eta ? ' · a este le faltan ' + eta : '');
    }
    if (s.waiting) return (s.done ? ready : plural(s.total, noun(s.fmt))) + ' · En espera';
    if (s.paused) return ready + ' · En pausa';
    if (s.status === 'done') return plural(s.total, noun(s.fmt)) + ' · Listo';
    return [ready, s.error && s.error + ' con error', s.cancelled && plural(s.cancelled, 'cancelado')]
      .filter(Boolean).join(' · ');
  }

  function groupHtml(g, items) {
    const s = groupStats(items);
    const end = s.cur || s.waiting ? roundBtn('gcancel', g.id, 'Cancelar la lista', 'close')
      : s.status === 'done' ? '<span class="dl-end">' + icon('check') + '</span>'
        : roundBtn('gretry', g.id, s.paused ? 'Reanudar la lista' : 'Reintentar los que faltan', 'retry');
    let html = '<li class="grp"><div class="dl ' + s.status + '" data-gid="' + g.id + '" data-gopen="' + g.id +
      '" role="button" tabindex="0" aria-expanded="' + !!g.open + '" style="--p:' + s.pct + '%">' +
      '<span class="dl-ico">' + icon('folder') + '</span>' +
      '<div class="dl-body"><span class="dl-t">' + esc(g.title) + '</span>' +
      '<span class="dl-s">' + esc(groupText(s)) + '</span>' +
      '<span class="dl-n">' + esc(s.cur ? s.cur.title : '') + '</span></div>' +
      end + '<span class="dl-fold">' + icon('chevron') + '</span></div>';
    if (g.open) {
      const shown = g.shown || 50;
      if (s.done > 1) {
        html += '<button class="tonal wide" type="button" data-gplay="' + g.id + '">Reproducir los ' + s.done + ' en orden</button>';
      }
      html += '<ul class="queue sub">' + items.slice(0, shown).map(rowHtml).join('') + '</ul>';
      if (items.length > shown) {
        html += '<button class="tonal wide" type="button" data-gmore="' + g.id + '">Mostrar más (' + (items.length - shown) + ')</button>';
      }
    }
    return html + '</li>';
  }

  // Reconstruye toda la cola (cambios de estado): lo más nuevo arriba y una sola tarjeta por lista.
  function renderQueue() {
    const seen = new Set();
    const rows = [];
    state.queue.forEach((i) => {
      if (!i.group) rows.push(rowHtml(i));
      else if (!seen.has(i.group)) {
        seen.add(i.group);
        rows.push(groupHtml(state.groups[i.group], inGroup(i.group)));
      }
    });
    $('#queue').innerHTML = rows.reverse().join('');
    $('#empty').hidden = state.queue.length > 0;
    updateButtons();
  }

  // Solo actualiza lo que avanza, para no interrumpir toques.
  function updateRow(item) {
    if (item.group) {
      const card = $('#queue [data-gid="' + item.group + '"]');
      if (!card) return renderQueue();
      const s = groupStats(inGroup(item.group));
      card.style.setProperty('--p', s.pct + '%');
      card.querySelector('.dl-s').textContent = groupText(s);
      card.querySelector('.dl-n').textContent = item.title;
    }
    const li = $('#queue [data-id="' + item.id + '"]');
    if (!li) return item.group ? undefined : renderQueue();
    const p = Math.max(0, Math.min(100, item.progress || 0));
    li.style.setProperty('--p', p + '%');
    li.querySelector('.dl-t').textContent = item.title || item.url;
    li.querySelector('.dl-s').textContent = statusText(item);
    const pct = li.querySelector('.dl-pct');
    if (pct) pct.textContent = Math.floor(item.progress) + '%';
    else if (item.progress > 0) renderQueue();
  }

  function newItem(url, opts, extra) {
    return Object.assign({
      id: 'dl_' + Date.now() + '_' + (seq++), url, key: videoKey(url), title: '',
      status: 'pending', progress: 0, eta: 0, logIdx: 0, opts,
    }, extra);
  }

  function addToQueue(items) {
    state.queue.push(...items);
    persist();
    renderQueue();
    showTab('dl');
    runQueue();
  }

  // ¿Este enlace se abre como lista? Si trae un video suelto, depende del ajuste «Detectar listas».
  function asList(url) {
    const l = listOf(url);
    return l && (!l.video || $('#findLists').checked) ? l : null;
  }

  // Reparte los enlaces: los videos van directo a la cola; las listas se abren para elegir qué bajar.
  // Cada entrada es un enlace o {url, format, maxHeight, title} elegidos en el navegador.
  function submit(entries) {
    const loose = [];
    const lists = [];
    entries.forEach((e) => {
      const l = asList(e.url || e);
      if (l) lists.push(l); else loose.push(e);
    });
    if (loose.length) enqueueUrls(loose);
    if (lists.length) openLists(lists);
  }

  // Agrega videos sueltos a la cola con los ajustes actuales y arranca las descargas.
  function enqueueUrls(urls) {
    const skip = $('#skipHist').checked;
    let added = 0;
    const items = urls.map((entry) => {
      const pick = typeof entry === 'object' ? entry : { url: entry };
      const format = pick.format || state.format;
      const opts = Object.assign({
        format, maxHeight: pick.maxHeight != null ? pick.maxHeight : parseInt(quality.value, 10) || 0,
      }, looseFolder(pick.url, format));
      const item = newItem(pick.url, opts, { title: pick.title || '' });
      const seen = skip && inHistory(item.key, format);
      if (seen) return Object.assign(item, { status: 'skipped', title: seen.title || item.title });
      added++;
      return item;
    });
    if (added) rememberFolder();
    addToQueue(items);
    if (!added) toast(urls.length === 1 ? 'Ese video ya estaba descargado' : 'Todos esos videos ya estaban descargados');
  }

  $('#startBtn').addEventListener('click', () => {
    const urls = extractUrls($('#urls').value);
    if (!urls.length) return;
    $('#urls').value = '';
    syncField();
    submit(urls);
  });

  // ------------------------------------------- elegir videos de una lista
  const lv = { open: false, id: '', src: null, info: null, sel: new Set(), touched: false, shown: 0, waiting: [] };
  const LV_PAGE = 100;
  const BLOCKED = {
    private: 'Privado',
    deleted: 'Eliminado',
    members: 'Solo para miembros',
    upcoming: 'Aún no se estrena',
    live: 'En vivo ahora',
  };

  function openLists(lists) {
    lv.waiting.push(...lists);
    if (!lv.open) nextList();
  }

  // Cierra la lista abierta y sigue con la próxima, por si se pegaron varias.
  function nextList() {
    if (lv.id) YtDlp.cancel({ id: lv.id }).catch(() => {});
    lv.id = '';
    lv.info = null;
    lv.src = lv.waiting.shift() || null;
    lv.open = !!lv.src;
    $('#listView').hidden = !lv.open;
    if (lv.open) loadList();
  }

  async function loadList() {
    const id = 'list_' + Date.now() + '_' + (seq++);
    lv.id = id;
    showStep('wait');
    try {
      const r = await YtDlp.listInfo({ id, url: lv.src.url });
      if (lv.id !== id) return; // se cerró mientras se leía
      lv.id = '';
      if (!r.list) justVideo(lv.src.video || lv.src.url);
      else if (!r.entries.length) showStep('fail', 'La lista está vacía.');
      else showList(r);
    } catch (e) {
      if (lv.id !== id) return;
      lv.id = '';
      const raw = (e && e.message) || String(e);
      log('No se pudo leer la lista: ' + raw);
      showStep('fail', friendly(raw));
    }
  }

  function justVideo(url) {
    nextList();
    enqueueUrls([url]);
  }

  function showStep(step, msg) {
    $('#lvWait').hidden = step !== 'wait';
    $('#lvFail').hidden = step !== 'fail';
    $('#lvMain').hidden = step !== 'ready';
    $('#lvBar').hidden = step !== 'ready';
    $('#lvOnly').hidden = !lv.src.video;
    $('#lvFailText').textContent = msg || '';
  }

  function showList(r) {
    let title = (r.title || 'Lista').replace(/^Album - /, '');
    if (lv.src.channel) title = title.replace(/ - (Videos|Shorts|Live)$/, '');
    lv.info = {
      title,
      by: r.by && r.by !== title ? r.by : '',
      cut: !!r.cut,
      entries: r.entries.map((e) => Object.assign({}, e, {
        key: e.url ? videoKey(e.url) : lv.src.url + '#' + (e.id || e.n),
        title: e.block === 'private' || e.block === 'deleted' ? 'Video no disponible' : e.title || 'Video ' + e.n,
      })),
    };
    lv.touched = false;
    lv.shown = LV_PAGE;
    $('#lvFolder').value = cleanFolder(title) || 'Lista';
    showStep('ready');
    renderList();
    $('#listView .scroll').scrollTop = 0;
  }

  // Marca lo que ya se tiene en ese formato y, mientras no se toque la selección, elige todo lo demás.
  function markList() {
    const fmt = state.format;
    const have = new Set(history.filter((h) => !h.fmt || h.fmt === fmt).map((h) => h.key));
    const queued = new Set(state.queue.filter((i) => isOpen(i) && i.opts.format === fmt).map((i) => i.key));
    lv.info.entries.forEach((e) => { e.have = have.has(e.key); e.queued = queued.has(e.key); });
    if (lv.touched) return;
    const skip = $('#skipHist').checked;
    lv.sel = new Set(lv.info.entries
      .filter((e) => !e.block && !e.queued && !(skip && e.have)).map((e) => e.n));
  }

  function fmtTotal(sec) {
    const min = Math.round(sec / 60);
    return min < 60 ? min + ' min' : Math.floor(min / 60) + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
  }

  function pickRow(e) {
    const tag = BLOCKED[e.block] || (e.queued ? 'Ya está en la cola' : e.have ? 'Ya descargado' : '');
    return '<li><label class="pk' + (e.block ? ' off' : '') + '">' +
      '<input class="chk" type="checkbox" data-n="' + e.n + '"' +
      (lv.sel.has(e.n) ? ' checked' : '') + (e.block ? ' disabled' : '') + '>' +
      '<span class="pk-n">' + e.n + '</span>' +
      '<span class="pk-b"><span class="pk-t">' + esc(e.title) + '</span>' +
      '<span class="pk-s">' + esc([e.duration ? fmtEta(e.duration) : '', tag].filter(Boolean).join(' · ')) + '</span></span>' +
      '</label></li>';
  }

  function renderList() {
    markList();
    const { title, by, cut, entries } = lv.info;
    const have = entries.filter((e) => e.have).length;
    const secs = entries.reduce((t, e) => t + (e.duration || 0), 0);
    $('#lvTitle').textContent = title;
    $('#lvSub').textContent = [
      (cut ? 'Los primeros ' : '') + plural(entries.length, 'video'),
      secs ? fmtTotal(secs) : '', by,
      have ? (have === 1 ? '1 ya descargado' : have + ' ya descargados') : '',
    ].filter(Boolean).join(' · ');
    $('#lvItems').innerHTML = entries.slice(0, lv.shown).map(pickRow).join('');
    $('#lvMore').hidden = entries.length <= lv.shown;
    $('#lvMore').textContent = 'Mostrar más (' + (entries.length - lv.shown) + ')';
    syncPick();
  }

  const listFolder = () =>
    joinPath(typeFolder(state.format), state.folder, cleanFolder($('#lvFolder').value) || 'Lista');

  function syncPick() {
    const n = lv.sel.size;
    const can = lv.info.entries.filter((e) => !e.block).length;
    const all = $('#lvAll');
    all.checked = n > 0 && n === can;
    all.indeterminate = n > 0 && n < can;
    all.disabled = can === 0;
    $('#lvCount').textContent = n + ' de ' + lv.info.entries.length;
    $('#lvGo').disabled = n === 0;
    $('#lvGo').textContent = n ? 'Descargar ' + plural(n, noun(state.format)) : 'Elige al menos un video';
    $('#lvPath').textContent = 'Se guarda en ' + listFolder() + '/';
  }

  function lvFormatChanged() {
    if (lv.info) renderList();
  }

  $('#lvClose').addEventListener('click', nextList);
  $('#lvRetry').addEventListener('click', loadList);
  $('#lvOnly').addEventListener('click', () => justVideo(lv.src.video));
  $('#lvFolder').addEventListener('input', syncPick);
  $('#lvMore').addEventListener('click', () => { lv.shown += LV_PAGE; renderList(); });
  $('#lvItems').addEventListener('change', (e) => {
    const n = Number(e.target.dataset.n);
    if (e.target.checked) lv.sel.add(n); else lv.sel.delete(n);
    lv.touched = true;
    syncPick();
  });
  $('#lvAll').addEventListener('change', (e) => {
    lv.sel = new Set(e.target.checked ? lv.info.entries.filter((x) => !x.block).map((x) => x.n) : []);
    lv.touched = true;
    renderList();
  });

  // Cada video entra por separado: se guarda en cuanto termina y, si uno falla, los demás siguen.
  $('#lvGo').addEventListener('click', () => {
    const { title, entries } = lv.info;
    const picked = entries.filter((e) => lv.sel.has(e.n));
    if (!picked.length) return;
    const gid = 'g_' + Date.now() + '_' + (seq++);
    const typed = cleanFolder($('#lvFolder').value);
    state.groups[gid] = { id: gid, title: typed && typed !== cleanFolder(title) ? typed : title };
    // En un canal, el número cambiaría con cada video nuevo: ahí no se numera.
    const digits = $('#numberLists').checked && !lv.src.channel
      ? Math.max(2, String(entries[entries.length - 1].n).length) : 0;
    const base = { format: state.format, maxHeight: parseInt(quality.value, 10) || 0, folder: listFolder() };
    const items = picked.map((e) => newItem(
      e.url || lv.src.url,
      Object.assign({ prefix: digits ? String(e.n).padStart(digits, '0') + ' - ' : '' }, base),
      { key: e.key, title: e.title, group: gid, n: e.n, pick: e.url ? 0 : e.n }
    ));
    rememberFolder();
    nextList();
    addToQueue(items);
  });

  // ------------------------------------------------- elegir la carpeta
  // Las que ya se usaron y las que hay en el teléfono; las de los sitios son automáticas.
  function knownFolders() {
    const sites = SITE_NAMES.map((s) => s[1]);
    const found = lib.all.video.concat(lib.all.audio).filter(isMine)
      .map((x) => x.path.slice(HOME.length).split('/')[1]);
    const names = [state.folder].concat(store.get('folders', []), found).filter((n) => n && !sites.includes(n));
    return Array.from(new Set(names)).slice(0, 40);
  }

  function rememberFolder() {
    if (!state.folder) return;
    const rest = store.get('folders', []).filter((n) => n !== state.folder);
    store.set('folders', [state.folder].concat(rest).slice(0, 20));
  }

  function renderFolders() {
    const row = (value, label, sub) =>
      '<li><button type="button" class="opt" role="radio" aria-checked="' + (state.folder === value) +
      '" data-folder="' + esc(value) + '"><span class="row-main"><span class="row-t">' + esc(label) + '</span>' +
      (sub ? '<span class="row-s">' + esc(sub) + '</span>' : '') + '</span>' + icon('check') + '</button></li>';
    const sort = SORTS[sortBy.value];
    $('#fList').innerHTML = row('', 'Automática', sort[0] + ': ' + sort[1]) +
      knownFolders().map((n) => row(n, n)).join('');
  }

  function setFolder(name) {
    state.folder = name;
    $('#folderPick').textContent = name || 'Automática';
    closeFolders();
  }

  function closeFolders() {
    $('#fSheet').hidden = true;
    $('#fName').blur();
  }

  $('#folderRow').addEventListener('click', async () => {
    $('#fName').value = '';
    renderFolders();
    $('#fSheet').hidden = false;
    // Las carpetas que ya existen salen de la biblioteca, si se le dio acceso.
    if (lib.loadedAt || !YtDlp) return;
    try {
      const r = await YtDlp.mediaAccess();
      if (!r || !r.granted) return;
      await loadLibrary();
      if (!$('#fSheet').hidden) renderFolders();
    } catch (e) { /* solo se ven las usadas */ }
  });
  $('#fScrim').addEventListener('click', closeFolders);
  $('#fList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-folder]');
    if (b) setFolder(b.dataset.folder);
  });
  $('#fNew').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = cleanFolder($('#fName').value);
    if (name) setFolder(name);
    else toast('Escribe el nombre de la carpeta');
  });

  // -------------------------------------------------- navegador por sitio
  const SITES = [
    { id: 'youtube', name: 'YouTube', letter: 'Y', h: 2 },
    { id: 'facebook', name: 'Facebook', letter: 'f', h: 214 },
    { id: 'tiktok', name: 'TikTok', letter: 'T', h: 172 },
    { id: 'instagram', name: 'Instagram', letter: 'I', h: 322 },
    { id: 'x', name: 'X', letter: 'X', h: 220, s: 10 },
    { id: 'vimeo', name: 'Vimeo', letter: 'V', h: 196 },
  ];

  // Si existe www/icons/<sitio>.png se muestra encima de la letra.
  $('#sites').innerHTML = SITES.map((s) =>
    '<button class="site" type="button" role="listitem" data-site="' + s.id + '">' +
    '<span class="site-ico" style="--h:' + s.h + (s.s != null ? ';--s:' + s.s + '%' : '') + '">' +
    '<b>' + s.letter + '</b><img src="icons/' + s.id + '.png" alt="" onerror="this.remove()"></span>' +
    '<span class="site-l">' + s.name + '</span></button>'
  ).join('');

  $('#sites').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-site]');
    if (!btn) return;
    if (!YtDlp) { toast('Solo está disponible en la app de Android'); return; }
    try {
      await YtDlp.openBrowser({ site: btn.dataset.site });
    } catch (err) {
      toast((err && err.message) || 'No se pudo abrir el navegador');
    }
  });

  // Recoge los videos agregados desde el navegador al volver a la app.
  async function checkPending() {
    if (!YtDlp || !state.ready) return;
    try {
      const r = await YtDlp.takePending();
      const items = (r && r.items) || [];
      if (items.length) submit(items);
    } catch (e) { /* nada pendiente */ }
  }
  setInterval(() => {
    if (document.hidden) return;
    checkPending();
    checkShared();
  }, 1500);

  // Mientras haya videos en espera, Android mantiene viva la app aunque esté en segundo plano.
  async function holdService(active, note) {
    try { await YtDlp.setQueueActive(Object.assign({ active }, note)); } catch (e) { /* sigue sin servicio */ }
  }

  function doneNote(items) {
    const ok = items.filter((i) => i.status === 'done').length;
    const bad = items.filter((i) => i.status === 'error' || i.status === 'paused').length;
    if (!document.hidden || !(ok + bad)) return {};
    const gid = items[0].group;
    const one = gid && items.every((i) => i.group === gid);
    return {
      doneTitle: one ? state.groups[gid].title : 'Descargas terminadas',
      doneText: plural(ok, 'archivo listo', 'archivos listos') + (bad ? ' · ' + bad + ' sin descargar' : ''),
    };
  }

  async function runQueue() {
    if (state.running || !state.ready || !state.queue.some((i) => i.status === 'pending')) return;
    state.running = true;
    updateButtons();
    const ran = [];
    let offline = []; // fallas de conexión seguidas
    await holdService(true);
    try {
      for (;;) {
        // Un video suelto se adelanta a lo que falte de una lista: no tiene que esperar a que acabe.
        const item = state.queue.find((i) => i.status === 'pending' && !i.group) ||
          state.queue.find((i) => i.status === 'pending');
        if (!item) break;
        const prev = ran[ran.length - 1];
        await downloadItem(item, prev && prev.group && prev.group === item.group);
        ran.push(item);

        const raw = item.status === 'error' ? item.raw : '';
        offline = isOffline(raw) ? offline.concat(item) : [];
        const halt = STOP_ALL.test(raw) ? [item] : offline.length >= 3 ? offline : null;
        const rest = state.queue.filter((i) => i.status === 'pending');
        // Seguir solo llenaría la cola de errores: se pausa lo que falta.
        if (halt && rest.length) {
          halt.concat(rest).forEach((i) => { i.status = 'paused'; });
          toast('Pausé la cola. ' + item.error);
          persist();
          renderQueue();
        }
      }
    } finally {
      state.running = false;
      holdService(false, doneNote(ran));
      updateButtons();
    }
  }

  // Lee el avance nativo de una descarga y lo refleja en pantalla.
  async function poll(item) {
    const s = await YtDlp.getProgress({ id: item.id, since: item.logIdx });
    item.progress = s.progress || 0;
    item.peak = Math.max(item.peak || 0, item.progress);
    item.eta = s.eta || 0;
    (s.logs || []).forEach((l) => {
      log(l);
      const t = item.group ? null : parseTitle(l);
      if (t) item.title = t;
    });
    item.logIdx = s.logCount || item.logIdx;
    if (item.status === 'running') updateRow(item);
    return s;
  }

  // Textos de la notificación; en una lista, la barra muestra el avance total.
  function noteFor(item) {
    if (!item.group) return { noteTitle: item.title || 'Descargando', noteText: '', noteFrom: 0, noteSpan: 100 };
    const s = groupStats(inGroup(item.group));
    return {
      noteTitle: state.groups[item.group].title,
      noteText: s.pos + ' de ' + s.total + ' · ' + item.title,
      noteFrom: ((s.pos - 1) * 100) / s.total,
      noteSpan: 100 / s.total,
    };
  }

  async function downloadItem(item, sameList) {
    Object.assign(item, { status: 'running', progress: 0, peak: 0, eta: 0, logIdx: 0, error: '', raw: '', stop: false });
    persist();
    renderQueue();
    log('▶ ' + (item.title || item.url));

    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await poll(item); } catch (e) { /* siguiente ciclo */ }
      busy = false;
    }, 500);

    try {
      const res = await YtDlp.download(Object.assign({
        id: item.id,
        url: item.url,
        pick: item.pick || 0,
        // Un respiro entre los videos de una lista: los sitios bloquean a quien pide demasiado seguido.
        wait: sameList ? Math.round(1500 + Math.random() * 2000) : 0,
      }, item.opts, noteFor(item)));
      if (res && res.cancelled) item.status = 'cancelled';
      else finishItem(item, res);
    } catch (e) {
      failItem(item, (e && e.message) || String(e));
    } finally {
      clearInterval(timer);
      persist();
      renderQueue();
    }
  }

  function finishItem(item, res) {
    const outs = (res && res.items) || [];
    item.status = 'done';
    item.progress = 100;
    item.files = (res && res.files) || [];
    if (outs[0]) applyOut(item, outs[0]);
    // Una publicación con varios videos: cada archivo adicional queda como su propia fila.
    if (!item.group) {
      outs.slice(1).forEach((o) => {
        const extra = newItem(item.url, item.opts, { key: item.key + '#' + o.name, status: 'done', progress: 100 });
        applyOut(extra, o);
        state.queue.push(extra);
      });
    }
    addHistory(item);
    lib.loadedAt = 0; // la biblioteca se vuelve a leer al abrirla
    log('Listo: ' + (item.title || item.url));
  }

  function failItem(item, raw) {
    item.status = 'error';
    item.raw = raw;
    item.error = friendly(raw);
    log('Error: ' + raw);
  }

  function retry(items) {
    if (!state.ready) { toast('Espera a que el motor termine de prepararse'); return; }
    items.forEach((i) => { i.status = 'pending'; i.error = ''; });
    persist();
    renderQueue();
    runQueue();
  }

  async function cancelItems(items) {
    const running = items.find((i) => i.status === 'running');
    items.forEach((i) => { if (i.status === 'pending' || i.status === 'paused') i.status = 'cancelled'; });
    persist();
    renderQueue();
    if (!running) return;
    running.stop = true;
    try { await YtDlp.cancel({ id: running.id }); } catch (e) { /* ya terminó */ }
  }

  async function playGroup(gid) {
    const items = inGroup(gid).filter((i) => i.status === 'done' && i.uri);
    try {
      await YtDlp.playMedia({
        kind: items[0].opts.format === 'mp3' ? 'audio' : 'video',
        index: 0,
        items: items.map((i) => ({ uri: i.uri, title: i.title })),
      });
    } catch (e) {
      toast((e && e.message) || 'No se pudo abrir el reproductor');
    }
  }

  $('#queue').addEventListener('click', (e) => {
    const el = e.target.closest(
      '[data-cancel],[data-retry],[data-gcancel],[data-gretry],[data-gplay],[data-gmore],[data-gopen],[data-open]'
    );
    if (!el) return;
    const d = el.dataset;
    if (d.cancel) cancelItems(byId(d.cancel));
    else if (d.retry) retry(byId(d.retry));
    else if (d.gcancel) cancelItems(inGroup(d.gcancel));
    else if (d.gretry) retry(inGroup(d.gretry).filter(canRetry));
    else if (d.gplay) playGroup(d.gplay);
    else if (d.gmore) { state.groups[d.gmore].shown = (state.groups[d.gmore].shown || 50) + 100; renderQueue(); }
    else if (d.gopen) { state.groups[d.gopen].open = !state.groups[d.gopen].open; renderQueue(); }
    else openSheet(byId(d.open)[0]);
  });
  $('#queue').addEventListener('keydown', (e) => {
    if ((e.key !== 'Enter' && e.key !== ' ') || e.target.getAttribute('role') !== 'button') return;
    e.preventDefault();
    e.target.click();
  });

  $('#cancelAllBtn').addEventListener('click', () => cancelItems(state.queue.filter(isOpen)));
  $('#resumeBtn').addEventListener('click', () => retry(state.queue.filter((i) => i.status === 'paused')));

  $('#clearDone').addEventListener('click', () => {
    const gone = new Set(clearable());
    state.queue = state.queue.filter((i) => !gone.has(i));
    persist();
    renderQueue();
  });

  // ------------------------------------------- archivos descargados
  function applyOut(it, o) {
    it.uri = o.uri;
    it.mime = o.mime;
    it.path = o.path;
    it.files = [o.path];
    const name = String(o.name || '').replace(/\.[^.]+$/, '');
    if (name && !(it.group && it.title)) it.title = name;
  }

  // Se recuerda la cola: lo descargado, para abrirlo o borrarlo, y lo que falta, para reanudarlo.
  function persist() {
    const keep = state.queue.filter((i) =>
      isOpen(i) || i.status === 'error' || (i.status === 'done' && i.uri) || (i.status === 'cancelled' && i.group));
    let drop = keep.length - 800; // si son demasiadas, se olvidan las terminadas más viejas
    const items = [];
    const groups = {};
    keep.forEach((i) => {
      if (drop > 0 && i.status === 'done') { drop--; return; }
      items.push({
        id: i.id, url: i.url, key: i.key, title: i.title, status: i.status, error: i.error || undefined, opts: i.opts,
        uri: i.uri, mime: i.mime, path: i.path, group: i.group, n: i.n, pick: i.pick,
      });
      if (i.group) groups[i.group] = { id: i.group, title: state.groups[i.group].title };
    });
    store.set('queue', { items, groups });
  }

  function restoreQueue() {
    const saved = store.get('queue', null) || {
      // Versiones anteriores a la 1.8 solo guardaban lo terminado.
      items: store.get('library', []).filter((l) => l && l.uri)
        .map((l) => Object.assign({ status: 'done', opts: { format: l.format || 'mp4' } }, l)),
      groups: {},
    };
    state.groups = saved.groups || {};
    state.queue = (saved.items || [])
      .filter((i) => i && i.id && (!i.group || state.groups[i.group]))
      .map((i) => Object.assign({ url: '', key: '', title: '', eta: 0, logIdx: 0 }, i, {
        // Lo que quedó a medias espera a que el usuario lo reanude.
        status: isOpen(i) ? 'paused' : i.status,
        progress: i.status === 'done' ? 100 : 0,
        files: i.path ? [i.path] : [],
      }));
  }

  // Si la app se cerró a media descarga, esa siguió sola: se recoge su resultado o se retoma.
  async function recover() {
    let r;
    try { r = await YtDlp.recover(); } catch (e) { return; }
    const done = (r && r.done) || {};
    const alive = (r && r.running) || [];
    const mine = state.queue.filter((i) => i.status === 'paused');
    mine.forEach((i) => { if (done[i.id]) finishItem(i, done[i.id]); });
    const item = mine.find((i) => alive.includes(i.id));
    if (item && !state.running) follow(item);
    else if (mine.length) { persist(); renderQueue(); }
  }

  async function follow(item) {
    state.running = true;
    state.queue.forEach((i) => { if (i.status === 'paused') i.status = 'pending'; });
    item.status = 'running';
    renderQueue();
    await holdService(true);
    try {
      while (!(await poll(item)).over) await new Promise((ok) => setTimeout(ok, 600));
      const r = await YtDlp.recover();
      if (r.done[item.id]) finishItem(item, r.done[item.id]);
      else if (item.stop) item.status = 'cancelled';
      else failItem(item, 'La descarga se interrumpió');
    } catch (e) {
      failItem(item, (e && e.message) || String(e));
    }
    state.running = false;
    persist();
    renderQueue();
    if (state.queue.some((i) => i.status === 'pending')) runQueue();
    else holdService(false, doneNote([item]));
  }

  function removeItem(item) {
    state.queue = state.queue.filter((i) => i !== item);
    persist();
    renderQueue();
  }

  const sheet = { item: null, step: 'main' };

  function openSheet(item) {
    if (!item) return;
    sheet.item = item;
    sheet.step = 'main';
    renderSheet();
    $('#sheet').hidden = false;
  }
  function closeSheet() {
    $('#sheet').hidden = true;
    sheet.item = null;
  }
  function renderSheet() {
    const it = sheet.item;
    if (!it) return;
    $('#sheetTitle').textContent = it.title || 'Video';
    const acts = $('#sheetActions');
    if (sheet.step === 'main') {
      $('#sheetSub').textContent = it.path || '';
      acts.innerHTML =
        '<button class="primary" type="button" data-act="play">Reproducir en la app</button>' +
        '<button class="primary quiet" type="button" data-act="open">Abrir con otra app</button>' +
        '<button class="primary danger" type="button" data-act="ask">Eliminar del teléfono</button>';
    } else {
      $('#sheetSub').textContent = 'Se borrará el archivo del teléfono. Esta acción no se puede deshacer.';
      acts.innerHTML =
        '<button class="primary solid-danger" type="button" data-act="del">Eliminar</button>' +
        '<button class="primary quiet" type="button" data-act="back">Cancelar</button>';
    }
  }

  $('#scrim').addEventListener('click', closeSheet);
  $('#sheetActions').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    const it = sheet.item;
    if (!btn || !it) return;
    const act = btn.dataset.act;

    if (act === 'ask') { sheet.step = 'confirm'; renderSheet(); return; }
    if (act === 'back') { sheet.step = 'main'; renderSheet(); return; }

    if (act === 'play') {
      closeSheet();
      try {
        await YtDlp.playMedia({
          kind: it.opts && it.opts.format === 'mp3' ? 'audio' : 'video',
          index: 0,
          items: [{ uri: it.uri, title: it.title }],
        });
      } catch (err) {
        toast((err && err.message) || 'No se pudo abrir el reproductor');
      }
      return;
    }

    if (act === 'open') {
      try {
        await YtDlp.openFile({ uri: it.uri, mime: it.mime });
        closeSheet();
      } catch (err) {
        const msg = (err && err.message) || 'No se pudo abrir el archivo';
        toast(msg);
        if (/ya no existe/i.test(msg)) { closeSheet(); removeItem(it); }
      }
      return;
    }

    if (act === 'del') {
      try {
        const r = await YtDlp.deleteFile({ uri: it.uri });
        closeSheet();
        removeItem(it);
        history = history.filter((h) => !sameFile(h, it.key, it.opts.format));
        store.set('history', history);
        renderHistory();
        toast(r && r.deleted === false ? 'El archivo ya no estaba en el teléfono' : 'Video eliminado');
      } catch (err) {
        toast((err && err.message) || 'No se pudo eliminar');
        sheet.step = 'main';
        renderSheet();
      }
    }
  });

  // ------------------------------------------------------------ biblioteca
  const lib = {
    kind: store.get('libKind', 'video'),
    all: { video: [], audio: [] },
    view: [],
    folder: '', // clave de la carpeta abierta
    folders: new Map(),
    q: '',
    shown: 0,
    loadedAt: 0,
    loading: false,
  };
  const PAGE = 120;

  function fmtDur(ms) {
    const s = Math.round((ms || 0) / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const x = s % 60;
    return h > 0
      ? h + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0')
      : m + ':' + String(x).padStart(2, '0');
  }
  function fmtSize(b) {
    if (!b) return '';
    return b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
  }
  const cleanArtist = (a) => (a && a !== '<unknown>' ? a : '');

  // Las carpetas de esta app se distinguen por su ruta; las de otras, por su nombre.
  const HOME = 'Download/VideoDownloaderPro/';
  const isMine = (x) => (x.path || '').startsWith(HOME);
  const folderKey = (x) => (isMine(x) ? x.path : 'n:' + x.folder);
  // Videos/Medicina/Curso de ECG/ → «Medicina / Curso de ECG»
  function folderName(x) {
    if (!isMine(x)) return x.folder;
    const parts = x.path.slice(HOME.length).split('/').filter(Boolean);
    if (!parts.length) return 'Sin clasificar';
    return parts.length > 1 ? parts.slice(1).join(' / ') : parts[0];
  }

  function showGate(title, text, canAsk) {
    $('#libGate').hidden = false;
    $('#libMain').hidden = true;
    $('#libGateT').textContent = title;
    $('#libGateS').textContent = text;
    $('#libGrant').hidden = !canAsk;
  }

  async function libOpen() {
    if (!YtDlp) {
      showGate('Solo en Android', 'La biblioteca funciona dentro de la app instalada en el teléfono.', false);
      return;
    }
    let granted = false;
    try {
      const r = await YtDlp.mediaAccess();
      granted = !!(r && r.granted);
    } catch (e) { /* sin permiso */ }
    if (!granted) {
      showGate(
        'Da acceso a tus archivos',
        'Para mostrar tus videos y tu música, Android necesita que lo permitas una vez.',
        true
      );
      return;
    }
    $('#libGate').hidden = true;
    $('#libMain').hidden = false;
    if (Date.now() - lib.loadedAt > 30000) loadLibrary();
  }

  $('#libGrant').addEventListener('click', async () => {
    try {
      const r = await YtDlp.requestMediaAccess();
      if (r && r.granted) libOpen();
      else toast('Sin ese permiso no puedo mostrar tus archivos');
    } catch (e) {
      toast('No se pudo pedir el permiso');
    }
  });

  async function loadLibrary() {
    if (lib.loading) return;
    lib.loading = true;
    $('#libStatus').hidden = false;
    try {
      const r = await YtDlp.listMedia();
      if (r && r.granted === false) { lib.loading = false; $('#libStatus').hidden = true; libOpen(); return; }
      lib.all.video = (r && r.videos) || [];
      lib.all.audio = (r && r.audios) || [];
      lib.loadedAt = Date.now();
    } catch (e) {
      toast((e && e.message) || 'No se pudo leer la biblioteca');
    } finally {
      lib.loading = false;
      $('#libStatus').hidden = true;
      refreshLib();
    }
  }

  function refreshLib() {
    // pestañas con conteo
    $$('[data-kind]').forEach((b) => {
      const k = b.dataset.kind;
      b.textContent = (k === 'video' ? 'Videos' : 'Audio') + ' (' + lib.all[k].length + ')';
      b.setAttribute('aria-checked', String(k === lib.kind));
    });
    // carpetas del tipo actual: primero las de esta app
    const folders = new Map();
    lib.all[lib.kind].forEach((x) => {
      const k = folderKey(x);
      const f = folders.get(k) || { key: k, name: folderName(x), mine: isMine(x), n: 0 };
      f.n++;
      folders.set(k, f);
    });
    if (lib.folder && !folders.has(lib.folder)) lib.folder = '';
    lib.folders = folders;
    const mine = Array.from(folders.values()).filter((f) => f.mine); // la más reciente primero
    const rest = Array.from(folders.values()).filter((f) => !f.mine).sort((x, y) => y.n - x.n);
    const opts = (label, list) => (list.length ? '<optgroup label="' + label + '">' +
      list.map((f) => '<option value="' + esc(f.key) + '">' + esc(f.name) + ' (' + f.n + ')</option>').join('') +
      '</optgroup>' : '');
    $('#folderSel').innerHTML = '<option value="">Todas las carpetas (' + lib.all[lib.kind].length + ')</option>' +
      opts('Video Downloader Pro', mine) + opts('Otras carpetas', rest);
    $('#libMine').innerHTML = mine.map((f) =>
      '<button type="button" class="tile" data-key="' + esc(f.key) + '">' + icon('folder') +
      '<span class="tile-b"><span class="tile-t">' + esc(f.name) + '</span>' +
      '<span class="tile-s">' + plural(f.n, lib.kind) + '</span></span></button>').join('');
    applyLibFilter();
  }

  function openFolder(key) {
    lib.folder = key;
    applyLibFilter();
    $('#s-lib .scroll').scrollTop = 0;
  }

  function applyLibFilter() {
    const q = lib.q.trim().toLowerCase();
    $('#folderSel').value = lib.folder;
    $('#folderLabel').textContent = lib.folder ? lib.folders.get(lib.folder).name : 'Todas';
    $('#libMineBox').hidden = !!(lib.folder || q) || !$('#libMine').firstChild;
    lib.view = lib.all[lib.kind].filter((x) =>
      (!lib.folder || folderKey(x) === lib.folder) &&
      (!q || (x.title + ' ' + x.name + ' ' + (x.artist || '')).toLowerCase().includes(q))
    );
    // La carpeta de una lista se ve en el orden de la lista, no por fecha.
    const numbered = lib.view.filter((x) => /^\d{2,} - /.test(x.name)).length;
    if (lib.folder && numbered > lib.view.length / 2) {
      lib.view.sort((x, y) => x.name.localeCompare(y.name, 'es', { numeric: true }));
    }
    renderLib(false);
  }

  function mediaRow(x, i) {
    if (lib.kind === 'video') {
      return '<li class="m" data-i="' + i + '" role="button" tabindex="0">' +
        '<span class="m-th"><img data-uri="' + esc(x.uri) + '" alt="">' +
        '<span class="m-dur">' + fmtDur(x.duration) + '</span></span>' +
        '<div class="m-body"><span class="m-t">' + esc(x.title) + '</span>' +
        '<span class="m-s">' + esc([folderName(x), fmtSize(x.size)].filter(Boolean).join(' · ')) + '</span></div></li>';
    }
    const artist = cleanArtist(x.artist);
    return '<li class="m" data-i="' + i + '" role="button" tabindex="0">' +
      '<span class="m-ic">' + icon('music') + '</span>' +
      '<div class="m-body"><span class="m-t">' + esc(x.title) + '</span>' +
      '<span class="m-s">' + esc([artist, folderName(x), fmtDur(x.duration)].filter(Boolean).join(' · ')) + '</span></div></li>';
  }

  function renderLib(more) {
    const ul = $('#libList');
    if (!more) { lib.shown = 0; ul.innerHTML = ''; }
    const next = lib.view.slice(lib.shown, lib.shown + PAGE);
    ul.insertAdjacentHTML('beforeend', next.map((x, k) => mediaRow(x, lib.shown + k)).join(''));
    lib.shown += next.length;
    $('#libMore').hidden = lib.shown >= lib.view.length;
    $('#libMore').textContent = 'Mostrar más (' + (lib.view.length - lib.shown) + ')';
    const empty = lib.view.length === 0 && !lib.loading;
    $('#libEmpty').hidden = !empty;
    $('#libEmpty').textContent = lib.q || lib.folder
      ? 'No hay resultados con ese filtro.'
      : (lib.kind === 'video' ? 'No hay videos en el teléfono.' : 'No hay audios en el teléfono.');
    if (lib.kind === 'video') {
      ul.querySelectorAll('img[data-uri]:not([data-obs])').forEach((img) => {
        img.dataset.obs = '1';
        thumbObserver.observe(img);
      });
    }
  }

  // Miniaturas: se piden solo cuando la fila aparece en pantalla.
  const thumbCache = new Map();
  const thumbQueue = [];
  let thumbBusy = 0;
  const thumbObserver = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      thumbObserver.unobserve(en.target);
      wantThumb(en.target);
    });
  }, { rootMargin: '200px' });

  function wantThumb(img) {
    const uri = img.dataset.uri;
    if (thumbCache.has(uri)) { img.src = thumbCache.get(uri); return; }
    thumbQueue.push(img);
    pumpThumbs();
  }
  function pumpThumbs() {
    while (thumbBusy < 3 && thumbQueue.length) {
      const img = thumbQueue.shift();
      if (!img.isConnected) continue;
      const uri = img.dataset.uri;
      thumbBusy++;
      YtDlp.getThumbnail({ uri }).then((r) => {
        if (r && r.data) {
          const src = 'data:image/jpeg;base64,' + r.data;
          thumbCache.set(uri, src);
          if (thumbCache.size > 400) thumbCache.delete(thumbCache.keys().next().value);
          img.src = src;
        }
      }).catch(() => {}).finally(() => { thumbBusy--; pumpThumbs(); });
    }
  }

  async function playAt(i) {
    const start = Math.max(0, i - 30);
    const slice = lib.view.slice(start, start + 300);
    try {
      await YtDlp.playMedia({
        kind: lib.kind,
        index: i - start,
        items: slice.map((x) => ({ uri: x.uri, title: x.title, artist: cleanArtist(x.artist) })),
      });
    } catch (e) {
      toast((e && e.message) || 'No se pudo abrir el reproductor');
    }
  }

  $('#libList').addEventListener('click', (e) => {
    const li = e.target.closest('[data-i]');
    if (li) playAt(parseInt(li.dataset.i, 10));
  });
  $('#libList').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const li = e.target.closest('[data-i]');
    if (li) { e.preventDefault(); playAt(parseInt(li.dataset.i, 10)); }
  });
  $('#libMore').addEventListener('click', () => renderLib(true));

  $$('[data-kind]').forEach((b) => b.addEventListener('click', () => {
    lib.kind = b.dataset.kind;
    store.set('libKind', lib.kind);
    lib.folder = '';
    refreshLib();
  }));
  $('#folderSel').addEventListener('change', (e) => openFolder(e.target.value));
  $('#libMine').addEventListener('click', (e) => {
    const b = e.target.closest('[data-key]');
    if (b) openFolder(b.dataset.key);
  });
  let searchTimer = null;
  $('#libSearch').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { lib.q = e.target.value; applyLibFilter(); }, 180);
  });

  // -------------------------------------------------------------- arranque
  applyTheme();
  applyFormat();
  restoreQueue();
  renderHistory();
  renderEngine();
  renderQueue();
  syncField();
  init();
})();
