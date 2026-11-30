(function () {
  'use strict';
  if (window.__lampaPortableMpv || location.protocol !== 'file:' || typeof window.require !== 'function') return;
  window.__lampaPortableMpv = true;

  const recentKey = 'desktop_torrent_resume';
  const fileKey = 'local_torrent_last_file';
  const trackerKey = 'local_torrent_trackers';
  const sessions = new Map();
  const launching = new Set();
  let list;
  let requestedPlayer;
  let listOnly = false;
  let opener;
  let autoOpen;
  let openingAutoTorrent = false;
  let detectedPlayer;
  let nextLaunch;
  let openingTrackers;
  let openingSeason;
  let torrentModal;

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
    saveReleaseValue(fileKey, hash, file);
  }

  function saveReleaseValue(storageKey, hash, value) {
    const all = read(storageKey);
    delete all[hash];
    all[hash] = value;
    const keys = Object.keys(all);
    if (keys.length > 200) delete all[keys[0]];
    Lampa.Storage.set(storageKey, all);
  }

  function trackers(value) {
    return String(value || '').split(/[,;]/).map((name) => {
      const key = name.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[\s/([]/)[0];
      if (/^(rutracker(?:\.(?:org|net))?|рутрекер)$/.test(key)) return 'rutracker';
      return key;
    }).filter(Boolean);
  }

  const releaseLink = (item) => item?.MagnetUri || item?.Link || '';
  const releaseHash = (item) => identity(item?.hash) ||
    identity(String(releaseLink(item)).match(/[?&]xt=urn:btih:([a-f0-9]{40})(?:&|$)/i)?.[1]);

  function includesSeason(title, season) {
    const range = title.match(/\bS(\d{1,2})\s*[-–]\s*S?(\d{1,2})(?!\d)/i) ||
      title.match(/(?:сезон|season)\s*(\d{1,2})\s*[-–]\s*(\d{1,2})/i) ||
      title.match(/(\d{1,2})\s*[-–]\s*(\d{1,2})\s*(?:сезон|season)/i);
    if (range) return Number(range[1]) <= season && season <= Number(range[2]);
    const one = title.match(/\bS(\d{1,2})(?:E\d|[^\da-z]|$)/i) ||
      title.match(/(?:сезон|season)\s*:?\s*(\d{1,2})/i) ||
      title.match(/(?:^|[^\d])(\d{1,2})\s*(?:сезон|season)/i) ||
      title.match(/\b(\d{1,2})x\d{1,3}/i);
    return Number(one?.[1]) === season;
  }

  function canContainFirstEpisode(title) {
    const explicit = title.match(/\bS\d{1,2}E(\d{1,3})/i) ||
      title.match(/\b\d{1,2}x(\d{1,3})/i) ||
      title.match(/(?:серии?|episodes?)\s*:?\s*(\d{1,3})/i) ||
      title.match(/[[(](\d{1,3})\s*(?:[–-]|из\b|of\b)/i) ||
      title.match(/\b(\d{1,3})(?:\s*[-–]\s*\d{1,3})?\s+(?:серия|серии|episodes?)/i);
    return !explicit || Number(explicit[1]) === 1;
  }

  function sameShow(title, movie) {
    const words = (value) => ' ' + String(value || '').normalize('NFKC').toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';
    const listing = words(title);
    return [movie.original_name, movie.name, movie.original_title, movie.title]
      .some((name) => name && listing.includes(words(name)));
  }

  function seasonPage(movie, season, generic = false) {
    const opening = movie.original_name || movie.original_title || movie.name || movie.title || '';
    const local = movie.name || movie.title || opening;
    const suffix = generic ? '' : ' S' + String(season).padStart(2, '0');
    const language = String(Lampa.Storage.field('parse_lang') || '');
    return {
      url: '', title: Lampa.Lang.translate('title_torrents'), component: 'torrents', movie, page: 1,
      search: (language.startsWith('lg') ? local : opening) + suffix,
      search_one: local + suffix, search_two: opening + suffix,
    };
  }

  function findReleases(params) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve([]), 4000);
      const finish = (value) => { clearTimeout(timer); resolve(Array.isArray(value?.Results) ? value.Results : []); };
      try { Lampa.Parser.get(params, finish, () => finish(null)); } catch { finish(null); }
    });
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
    const folders = [player.progress];
    try {
      const core = new URL(window.__lampaAssets?.js);
      if (core.protocol === 'file:' && /\/Lampa\/lampa-core\/[\d.]+\/app\.js$/i.test(core.pathname)) {
        folders.push(new URL('../../../mpv/lampa-progress/', core).href,
          new URL('../../../mpv.net/lampa-progress/', core).href);
      }
    } catch {
      // A bundled core uses the portable player directory.
    }
    const checks = await Promise.allSettled(folders.map(async (folder) => {
      const response = await fetch(folder + 'protocol.json', {cache: 'no-store', credentials: 'omit'});
      return response.ok && (await response.json()).version === 1 ? folder : null;
    }));
    player.folders = checks.flatMap((check) => check.status === 'fulfilled' && check.value ? [check.value] : []);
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

    const season = Number(data.season) || 0;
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

  function nextEpisode(data, hash) {
    const season = Number(data.season) || 0;
    const episode = Number(data.episode);
    if (!Number.isInteger(episode) || episode < 1 || !Array.isArray(data.playlist)) return null;
    const index = data.playlist.findIndex((item) => fileIndex(item.id) === fileIndex(data.id));
    if (index < 0) return null;
    return data.playlist.slice(index + 1).find((item) => {
      const nextSeason = Number(item.season) || 0;
      const nextNumber = Number(item.episode);
      if (identity(item.torrent_hash) !== hash || !Number.isInteger(nextNumber) || nextNumber < 1) return false;
      if (nextSeason !== season || nextNumber !== episode + 1) return false;
      const file = fileIndex(item.id);
      return file && torrentStream(item, hash, file);
    });
  }

  function seasonInfo(data, releaseList) {
    const movie = data.card || releaseList?.params?.movie;
    const season = Number(data.season);
    const episode = Number(data.episode);
    if (!movie || !Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1) return;
    const seasons = Array.isArray(movie.seasons) ? movie.seasons : [];
    const count = Number(seasons.find((item) => Number(item.season_number) === season)?.episode_count);
    const info = releaseList?.params?.seasons?.[season]?.episodes;
    const lastAired = movie.last_episode_to_air;
    const knownLast = count > 0 ? count : Array.isArray(info) && info.length
      ? Math.max(...info.map((item) => Number(item.episode_number) || 0))
      : Number(lastAired?.season_number) === season && /^(?:ended|canceled|cancelled)$/i.test(movie.status)
        ? Number(lastAired.episode_number) : 0;
    if (episode !== knownLast) return;
    const later = seasons.map((item) => Number(item.season_number)).filter((number) => number > season);
    const total = Number(movie.number_of_seasons);
    if (later.length || total > season) return {movie, season: later.length ? Math.min(...later) : season + 1};
    if ((total === season || seasons.some((item) => Number(item.season_number) === season)) &&
        /^(?:ended|canceled|cancelled)$/i.test(movie.status)) return {mode: 'end'};
  }

  async function seasonPlan(hash, info) {
    if (info.mode === 'end') return info;
    const {movie, season} = info;
    const lookup = seasonPage(movie, season);
    const broaderLookup = seasonPage(movie, season, true);
    const fallback = {mode: 'source', movie, season};
    const record = recent(movie);
    const currentLink = identity(record?.torrent_hash) === hash ? record.link : '';
    const [seasonReleases, broaderReleases] = await Promise.all([findReleases(lookup), findReleases(broaderLookup)]);
    const releases = [...seasonReleases, ...broaderReleases];
    let knownTrackers = read(trackerKey)[hash] || [];
    if (!knownTrackers.length) {
      const current = releases.find((item) => releaseHash(item) === hash || (currentLink && releaseLink(item) === currentLink));
      knownTrackers = trackers(current?.Tracker);
    }
    if (!knownTrackers.length) return fallback;
    const release = releases.filter((item) => {
      const title = String(item.Title || item.title || '');
      const link = releaseLink(item);
      return /^(?:magnet:\?|https?:\/\/)/i.test(link) && link !== currentLink && releaseHash(item) !== hash &&
        knownTrackers.some((name) => trackers(item.Tracker).includes(name)) &&
        sameShow(title, movie) && includesSeason(title, season) && canContainFirstEpisode(title);
    }).sort((a, b) => (Number(b.Seeders) || 0) - (Number(a.Seeders) || 0))[0];
    return release ? {...fallback, mode: 'season', release, query: seasonReleases.includes(release) ? lookup : broaderLookup} : fallback;
  }

  function playNext(session, fullscreen) {
    if (!session.next) return;
    const file = fileIndex(session.next.id);
    const key = session.hash + '-' + file;
    nextLaunch = {key, fullscreen, expires: Date.now() + 15000};
    const row = list?.rows.get(key);
    if (row?.[0]?.isConnected) {
      row.trigger('hover:enter');
    } else {
      saveLast(session.hash, file);
      Lampa.Player.play({...session.next, playlist: session.playlist});
    }
  }

  function continueSeries(session, fullscreen) {
    const plan = session.plan;
    if (!plan || plan.mode === 'end') return;
    if (session.next) return playNext(session, fullscreen);
    if (Lampa.Modal.opened()) {
      if (list?.hash !== session.hash || list.modal?.element !== Lampa.Modal.render()?.[0]) {
        Lampa.Noty.show('Закройте текущее окно Lampa, чтобы выбрать сезон');
        return;
      }
      list.modal.back();
    }
    if (plan.mode === 'source') {
      Lampa.Activity.push(seasonPage(plan.movie, plan.season));
      return;
    }
    cancelAutoOpen();
    const request = {movie: plan.movie, season: plan.season, release: plan.release, fullscreen};
    autoOpen = request;
    Lampa.Activity.push(plan.query);
    trackTorrentPage(request, Lampa.Activity.active());
  }

  async function pollProgress(session) {
    if (session.loading || sessions.get(session.key) !== session) return;
    session.loading = true;
    try {
      const readings = await Promise.allSettled(session.status.map(async (status) => {
        const response = await fetch(status + '?t=' + Date.now(), {cache: 'no-store', credentials: 'omit'});
        return response.ok ? response.json() : null;
      }));
      const value = readings.find((reading) => reading.status === 'fulfilled' && reading.value?.token === session.token)?.value;
      if (sessions.get(session.key) !== session || !value) return;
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
        if (value.next_episode === true) continueSeries(session, value.fullscreen === true);
      }
    } catch {
      // The file appears after playback begins and may be replaced between reads.
    } finally {
      session.loading = false;
      if (session.closed && ++session.closeReads >= 4) stopSession(session);
    }
  }

  async function playMpv(event) {
    const override = requestedPlayer || event.data?.launch_player;
    requestedPlayer = null;
    const data = event.data;
    const hash = identity(data?.torrent_hash);
    const file = fileIndex(data?.id);
    if (override || !hash || !file || typeof event.abort !== 'function' ||
        Lampa.Storage.field('player_torrent') !== 'other' || !data.timeline?.handler) return;

    const player = playerPath();
    if (!player || detectedPlayer?.value !== player.value || !detectedPlayer.folders?.length) return;
    const stream = torrentStream(data, hash, file);
    if (!stream) return;
    const key = hash + '-' + file;
    const carriedWindow = nextLaunch?.key === key && nextLaunch.expires >= Date.now() ? nextLaunch.fullscreen : null;
    nextLaunch = null;
    event.abort();
    const previous = sessions.get(key);
    if (launching.has(key) || (previous && !previous.closed)) return Lampa.Noty.show('Этот файл уже открыт в mpv');
    if (previous) stopSession(previous);
    launching.add(key);

    const token = crypto.randomUUID().replace(/-/g, '');
    const saved = Lampa.Timeline.view(data.timeline.hash, data.timeline);
    const start = saved.percent < 90 && Number.isFinite(saved.time)
      ? Math.min(604800, Math.max(0, Math.round(saved.time))) : 0;
    const title = Array.from(displayTitle(data).toWellFormed()).slice(0, 240).join('');
    try {
      const nextInSeason = nextEpisode(data, hash);
      const info = !nextInSeason && seasonInfo(data, list?.hash === hash ? list : null);
      const plan = nextInSeason ? {mode: '1', episode: nextInSeason} : info ? await seasonPlan(hash, info) : null;
      stream.hash = 'lampa-mpv=' + token + '&start=' + start + (plan ? '&next=' + plan.mode : '') +
        '&title=' + encodeURIComponent(title);
      const args = [stream.href];
      if (carriedWindow ?? (Lampa.Storage.field('player_external_fullscreen') !== false)) args.push('--fullscreen');
      const process = window.require('child_process').spawn(player.value, args);
      const session = {
        key, hash, token, plan, next: plan?.episode, playlist: data.playlist, timeline: data.timeline, closeReads: 0,
        status: detectedPlayer.folders.map((folder) => folder + key + '.json')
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
    } finally {
      launching.delete(key);
    }
  }

  function onFile(event) {
    if (event.type === 'list_close') {
      list = null;
      listOnly = false;
      openingSeason = null;
      openingTrackers = null;
      return;
    }
    if (event.type === 'list_open') {
      list = {listOnly, rows: new Map(), params: event.params, modal: torrentModal, seasonStart: openingSeason,
        trackers: openingTrackers};
      listOnly = false;
      openingSeason = null;
      openingTrackers = null;
      return;
    }
    const element = event.element;
    if (!element) return;
    const hash = identity(element.torrent_hash);
    if (event.type === 'render' && list && hash) {
      if (!list.hash) {
        list.hash = hash;
        if (list.trackers?.length) saveReleaseValue(trackerKey, hash, list.trackers);
      }
      const index = fileIndex(element.id);
      if (index) list.rows.set(hash + '-' + index, event.item);
      if (list.seasonStart && Number(element.season) === list.seasonStart.season && Number(element.episode) === 1 &&
          !list.seasonStart.row && index) {
        list.seasonStart.row = event.item;
        list.seasonStart.key = hash + '-' + index;
      }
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
    if (request.release) {
      finishAutoOpen(request, () => {
        openingSeason = request;
        openingTrackers = trackers(request.release.Tracker);
        Lampa.Torrent.start({...request.release, title: request.release.title || request.release.Title,
          poster: movie.img || request.release.poster || ''}, movie);
      });
      return;
    }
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
    trackTorrentPage(request, page);
    return true;
  }

  function trackTorrentPage(request, page) {
    if (page?.component !== 'torrents' || !page.activity?.render) return cancelAutoOpen();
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
  }

  function onTorrent(event) {
    if (event.type === 'onenter') {
      openingTrackers = trackers(event.element?.Tracker || event.element?.tracker);
      cancelAutoOpen();
      return;
    }
    const request = autoOpen;
    if (!request || !request.record) return;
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
      if (modal && typeof event.active?.onBack === 'function') {
        torrentModal = {element: modal, back: event.active.onBack};
      }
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
      const readyList = list;
      const start = readyList.seasonStart;
      if (start) {
        readyList.seasonStart = null;
        setTimeout(() => {
          if (list !== readyList || Lampa.Modal.render()?.[0] !== readyList.modal?.element) return;
          if (!start.row?.[0]?.isConnected) {
            readyList.modal.back();
            Lampa.Noty.show('В раздаче не найдена первая серия следующего сезона');
            return;
          }
          nextLaunch = {key: start.key, fullscreen: start.fullscreen, expires: Date.now() + 15000};
          start.row.trigger('hover:enter');
        }, 0);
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
