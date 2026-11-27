(function () {
  'use strict';
  if (window.__lampaPortableMpv || location.protocol !== 'file:' || typeof window.require !== 'function') return;
  window.__lampaPortableMpv = true;

  const recentKey = 'desktop_torrent_resume';
  const fileKey = 'local_torrent_last_file';
  const sessions = new Map();
  let list;
  let requestedPlayer;
  let listOnly = false;
  let opener;
  let autoOpen;
  let openingAutoTorrent = false;
  let detectedPlayer;

  const mediaKey = (movie) => {
    const title = movie && (movie.original_name || movie.original_title);
    return title ? String(Lampa.Utils.hash(title)) : '';
  };
  const read = (key) => {
    const value = Lampa.Storage.get(key, '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  };
  const recent = (movie) => read(recentKey)[mediaKey(movie)];
  const identity = (hash) => /^[a-f0-9]{40}$/i.test(hash || '') ? hash.toLowerCase() : '';
  const fileIndex = (value) => /^\d{1,10}$/.test(String(value)) ? String(Number(value)) : '';

  function focusLast() {
    if (!list?.last?.[0]?.isConnected || Lampa.Controller.enabled().name !== 'modal') return;
    const scroll = Lampa.Modal.scroll();
    if (!scroll?.render()[0].contains(list.last[0])) return;
    Lampa.Controller.collectionFocus(list.last[0], scroll.render());
    scroll.update(list.last, true);
  }

  function saveLast(hash, file) {
    if (!hash || file == null) return;
    const all = read(fileKey);
    delete all[hash];
    all[hash] = file;
    const keys = Object.keys(all);
    if (keys.length > 200) delete all[keys[0]];
    Lampa.Storage.set(fileKey, all);
  }

  function playerPath() {
    const value = Lampa.Storage.field('player_nw_path');
    if (typeof value !== 'string' || !/^[a-z]:[\\/](?:[^<>:"|?*\x00-\x1f]+[\\/])?mpv(?:net)?\.exe$/i.test(value)) return null;
    const segments = value.replace(/\\/g, '/').split('/');
    if (segments.slice(1).some((part) => !part || part === '.' || part === '..')) return null;
    const drive = segments.shift();
    segments.pop();
    const directory = ('file:///' + drive + '/' + segments.map(encodeURIComponent).join('/')).replace(/\/$/, '');
    return {value, progress: directory + '/portable_config/lampa-progress/'};
  }

  async function detectPlayer() {
    const player = playerPath();
    detectedPlayer = player;
    if (!player) return;
    try {
      const response = await fetch(player.progress + 'protocol.json', {cache: 'no-store', credentials: 'omit'});
      player.ready = response.ok && (await response.json()).version === 1;
    } catch {
      player.ready = false;
    }
  }

  function torrentStream(data, hash, file) {
    try {
      const server = new URL(Lampa.Torserver.url());
      const stream = new URL(Lampa.Torserver.toPlayUrl(data.url));
      if (!/^https?:$/.test(stream.protocol) || stream.origin !== server.origin || stream.hash) return null;
      const prefix = server.pathname.replace(/\/+$/, '');
      const pathname = stream.pathname;
      if (fileIndex(stream.searchParams.get('index')) !== file) return null;
      if (pathname === prefix + '/gst/' + hash + '/master.m3u8' ||
          (pathname.startsWith(prefix + '/stream/') && identity(stream.searchParams.get('link')) === hash)) {
        return stream;
      }
    } catch {
      return null;
    }
    return null;
  }

  const text = (value) => typeof value === 'string'
    ? value.replace(/<[^>]*>/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim()
    : '';

  function displayTitle(data) {
    const card = data.card || Lampa.Activity.active()?.movie || {};
    const series = text(data.first_title || card.name || card.title);
    const episode = Number(data.episode);
    if (!series || !Number.isInteger(episode) || episode < 1) return series || text(data.title);

    const season = Number(data.season);
    const number = Number.isInteger(season) && season > 0
      ? 'S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0')
      : Lampa.Lang.translate('torrent_serial_episode') + ' ' + episode;
    const name = text(data.lampa_episode_title || data.fname || data.title);
    const episodeTitle = name && name !== series && name !== data.path_human &&
      !/^\d+\s*\/|[\\/]|[.](?:mkv|mp4|avi|m4v|ts|webm)$/i.test(name) ? name : '';
    return [series, number, episodeTitle].filter(Boolean).join(' · ');
  }

  function stopSession(session) {
    clearInterval(session.timer);
    if (sessions.get(session.key) === session) sessions.delete(session.key);
  }

  async function pollProgress(session) {
    if (session.loading || sessions.get(session.key) !== session) return;
    session.loading = true;
    try {
      const response = await fetch(session.status + '?t=' + Date.now(), {cache: 'no-store', credentials: 'omit'});
      const value = await response.json();
      if (sessions.get(session.key) !== session || !response.ok || value?.token !== session.token) return;
      const {time, duration, final} = value;
      if (!Number.isInteger(time) || !Number.isInteger(duration) || duration < 1 || duration > 604800 ||
          time < 0 || time > duration || typeof final !== 'boolean') return;
      const view = session.timeline;
      const percent = time > 0 ? Math.min(100, Math.max(1, Math.round(time / duration * 100))) : 0;
      if (view.time !== time || view.duration !== duration || view.percent !== percent) {
        Object.assign(view, {time, duration, percent});
        view.handler(percent, time, duration);
      }
      if (final) {
        stopSession(session);
        focusLast();
      }
    } catch {
      // The file appears after playback begins and may be replaced between reads.
    } finally {
      session.loading = false;
      if (session.closed && ++session.closeReads >= 4) stopSession(session);
    }
  }

  function playMpv(event) {
    const override = requestedPlayer || event.data?.launch_player;
    requestedPlayer = null;
    const data = event.data;
    const hash = identity(data?.torrent_hash);
    const file = fileIndex(data?.id);
    if (override || !hash || !file || typeof event.abort !== 'function' ||
        Lampa.Storage.field('player_torrent') !== 'other' || !data.timeline?.handler) return;

    const player = playerPath();
    if (!player || detectedPlayer?.value !== player.value || !detectedPlayer.ready) return;
    const stream = torrentStream(data, hash, file);
    if (!stream) return;
    const key = hash + '-' + file;
    event.abort();
    const previous = sessions.get(key);
    if (previous && !previous.closed) return Lampa.Noty.show('Этот файл уже открыт в mpv');
    if (previous) stopSession(previous);

    const token = crypto.randomUUID().replace(/-/g, '');
    const saved = Lampa.Timeline.view(data.timeline.hash, data.timeline);
    const start = saved.percent < 90 && Number.isFinite(saved.time)
      ? Math.min(604800, Math.max(0, Math.round(saved.time))) : 0;
    const title = Array.from(displayTitle(data).toWellFormed()).slice(0, 240).join('');
    stream.hash = 'lampa-mpv=' + token + '&start=' + start + '&title=' + encodeURIComponent(title);
    const args = [stream.href];
    if (Lampa.Storage.field('player_external_fullscreen') !== false) args.push('--fullscreen');
    try {
      const process = window.require('child_process').spawn(player.value, args);
      const session = {
        key, token, timeline: data.timeline, closeReads: 0,
        status: player.progress + key + '.json'
      };
      sessions.set(key, session);
      session.timer = setInterval(() => pollProgress(session), 1200);
      process.on('error', () => {
        stopSession(session);
        Lampa.Noty.show('Проверьте путь к mpv и разрешение на запуск в Lampa');
      });
      process.on('close', () => {
        session.closed = true;
        pollProgress(session);
        focusLast();
      });
    } catch {
      Lampa.Noty.show('Не удалось запустить mpv через Lampa Desktop');
    }
  }

  function onFile(event) {
    if (event.type === 'list_close') {
      list = null;
      listOnly = false;
      return;
    }
    if (event.type === 'list_open') {
      list = { listOnly };
      listOnly = false;
      return;
    }
    const element = event.element;
    if (!element) return;
    const hash = identity(element.torrent_hash);
    if (event.type === 'render' && list && hash) {
      const record = recent(event.params?.movie);
      const file = read(fileKey)[hash] ?? (identity(record?.torrent_hash) === hash ? record.file_id : null);
      if (file != null && String(file) === String(element.id)) list.last = event.item;
    }
    if (event.type === 'onenter') {
      if (list) list.last = event.item;
      saveLast(hash, element.id);
    }
  }

  function cancelAutoOpen() {
    if (!autoOpen) return;
    autoOpen.observer?.disconnect();
    autoOpen = null;
    opener.clear();
  }

  function finishAutoOpen(request, open) {
    if (autoOpen !== request) return;
    autoOpen = null;
    request.observer?.disconnect();
    if (Lampa.Activity.active() !== request.page || Lampa.Modal.opened() ||
        Lampa.Controller.enabled().name !== 'content') return;
    listOnly = true;
    openingAutoTorrent = true;
    try {
      open();
    } finally {
      openingAutoTorrent = false;
    }
  }

  function openLast(request) {
    const { movie, record } = request;
    if (request.row?.[0]?.isConnected) {
      finishAutoOpen(request, () => request.row.trigger('hover:enter'));
      return;
    }
    const base = Lampa.Torserver.url();
    if (!base) return cancelAutoOpen();
    opener.timeout(12000);
    opener.silent(base + '/stream?link=' + request.hash + '&stat', function () {
      finishAutoOpen(request, () => Lampa.Torrent.open(record.torrent_hash, movie));
    }, function () {
      if (autoOpen !== request) return;
      if (!record.link) return cancelAutoOpen();
      finishAutoOpen(request, () => Lampa.Torrent.start({
        title: record.title || movie.name || movie.title || '',
        MagnetUri: record.link,
        poster: record.poster || ''
      }, movie));
    });
  }

  function enterTorrentPage(header, movie, record) {
    const hash = identity(record.torrent_hash);
    const source = header.html?.find('.view--torrent.selector:not(.hide)').first();
    if (!hash || !source?.length) return false;
    cancelAutoOpen();
    const origin = Lampa.Activity.active();
    const request = { movie, record, hash };
    autoOpen = request;
    source.trigger('hover:enter');
    const page = Lampa.Activity.active();
    if (page === origin || page?.component !== 'torrents') {
      cancelAutoOpen();
      return page !== origin;
    }
    request.page = page;
    const slide = page.activity.render(true);
    const ready = () => {
      if (autoOpen !== request) return;
      if (Lampa.Activity.active() !== page) return cancelAutoOpen();
      if (slide.classList.contains('activity--load')) return;
      request.observer.disconnect();
      if (Lampa.Modal.opened() || Lampa.Controller.enabled().name !== 'content') return cancelAutoOpen();
      openLast(request);
    };
    request.observer = new MutationObserver(ready);
    request.observer.observe(slide, { attributes: true, attributeFilter: ['class'] });
    queueMicrotask(ready);
    return true;
  }

  function onTorrent(event) {
    const request = autoOpen;
    if (!request) return;
    if (event.type === 'onenter') return cancelAutoOpen();
    const page = Lampa.Activity.active();
    if (event.type !== 'render' || page?.component !== 'torrents' ||
        (request.page && request.page !== page) || request.row) return;
    const element = event.element;
    const link = element.MagnetUri || element.Link;
    const magnet = typeof link === 'string' && link.match(/[?&]xt=urn:btih:([a-f0-9]{40})(?:&|$)/i);
    if ((request.record.link && request.record.link === link) ||
        identity(element.hash) === request.hash || (magnet && identity(magnet[1]) === request.hash)) {
      request.row = event.item;
    }
  }

  function onFull(event) {
    if (event.type !== 'complite' || !event.data?.movie) return;
    const header = event.link?.items?.[0];
    if (!header || header.__localTorrentWatch || typeof header.emit !== 'function') return;
    header.__localTorrentWatch = true;
    const movie = event.data.movie;
    const emit = header.emit;
    header.emit = function (...args) {
      const original = () => emit.apply(this, args);
      if (args[0] !== 'watch' || (args[1] && Object.keys(args[1]).length)) return original();
      const record = recent(movie);
      if (!record?.torrent_hash || !enterTorrentPage(this, movie, record)) return original();
    };
  }

  function init() {
    if (!window.Lampa?.Modal?.listener || !Lampa.Player?.listener) return setTimeout(init, 200);
    opener = new Lampa.Reguest();
    const runas = Lampa.Player.runas;
    if (typeof runas === 'function') {
      Lampa.Player.runas = function (provider) {
        requestedPlayer = provider;
        return runas.apply(this, arguments);
      };
    }
    Lampa.Player.listener.follow('create', playMpv);
    Lampa.Storage.listener.follow('change', (event) => {
      if (event.name === 'player_nw_path') detectPlayer();
    });
    detectPlayer();
    Lampa.Listener.follow('torrent_file', onFile);
    Lampa.Listener.follow('torrent', onTorrent);
    Lampa.Listener.follow('activity', function (event) {
      if (autoOpen?.page && event.type === 'start' && event.object !== autoOpen.page) cancelAutoOpen();
    });
    Lampa.Listener.follow('full', onFull);
    Lampa.Modal.listener.follow('fullshow', function (event) {
      const modal = event.html?.[0];
      if (!openingAutoTorrent || !modal || typeof event.active?.onBack !== 'function') return;
      modal.addEventListener('mousedown', function (mouse) {
        if (mouse.button !== 0 || mouse.target.closest('.modal__content') ||
            Lampa.Modal.render()[0] !== modal) return;
        mouse.preventDefault();
        mouse.stopImmediatePropagation();
        event.active.onBack();
      }, true);
    });
    Lampa.Modal.listener.follow('update', function (event) {
      if (!list || !event.new_html?.hasClass('torrent-files')) return;
      if (list.listOnly && event.new_html.find('.torrent-serial__progress').length) {
        Lampa.Keypad.listener.send('keydown', { code: 0, event: new Event('keydown') });
      }
      setTimeout(focusLast, 0);
    });
    Lampa.Player.listener.follow('close', focusLast);
    window.addEventListener('focus', () => {
      sessions.forEach(pollProgress);
      focusLast();
    });
  }

  init();
})();
