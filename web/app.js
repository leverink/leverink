// LEVERINK web client. Vanilla JS, no build step.
//
// Two data sources, never mixed up and never mocked:
//   * LEVERINK API (same origin): accounts, watchlist, leaderboard, profiles,
//     referrals, risk tools.
//   * Public market data feed (FEED below): live prices, funding, volume and
//     candles for perpetual markets. Read-only; no orders are sent anywhere.
(() => {
  'use strict';

  const FEED = {
    http: 'https://api.hyperliquid.xyz/info',
    ws: 'wss://api.hyperliquid.xyz/ws',
    label: 'Hyperliquid public market data',
  };
  const LINKS = { x: 'https://x.com', github: 'https://github.com' };

  // ------------------------------------------------------------- utilities
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const app = $('#app');
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } },
    del(key) { try { localStorage.removeItem(key); } catch { /* private mode */ } },
  };

  const state = {
    token: store.get('lv_token', null),
    address: store.get('lv_addr', null),
    providers: [],
    timer: null,
    renderId: 0,
  };

  // Account values arrive as decimal strings and are formatted as text
  // (truncated, never rounded through floats).
  function num(value, dp = 2) {
    if (value === null || value === undefined || value === '') return '—';
    let s = String(value);
    const neg = s.startsWith('-');
    if (neg) s = s.slice(1);
    const [whole, frac = ''] = s.split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const f = dp > 0 ? '.' + (frac + '0'.repeat(dp)).slice(0, dp) : '';
    return (neg ? '-' : '') + grouped + f;
  }
  const isNeg = (v) => String(v ?? '').startsWith('-');
  const isZero = (v) => /^-?0*(\.0*)?$/.test(String(v ?? '0'));
  const signCls = (v) => (v === null || v === undefined || isZero(v) ? '' : isNeg(v) ? 'neg' : 'pos');
  const signed = (v, dp = 2, suffix = '') =>
    v === null || v === undefined ? '—' : `<span class="${signCls(v)}">${!isNeg(v) && !isZero(v) ? '+' : ''}${num(v, dp)}${suffix}</span>`;
  const pct = (v, dp = 2) => (v === null || v === undefined ? '—' : num(v, dp) + '%');
  const priceDp = (v) => (v === null || v === undefined ? 2 : Number(v) >= 100 ? 2 : Number(v) >= 1 ? 4 : 6);
  const short = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
  const when = (ms) => (ms ? new Date(ms).toLocaleString() : '—');

  // Market-feed values are display-only numbers.
  const pxDp = (n) => (n >= 1000 ? 1 : n >= 100 ? 2 : n >= 1 ? 4 : n >= 0.01 ? 5 : 8);
  const fmtPx = (n) => (Number.isFinite(n) && n > 0 ? n.toLocaleString('en-US', { minimumFractionDigits: pxDp(n), maximumFractionDigits: pxDp(n) }) : '—');
  const fmtUsd = (n) => {
    if (!Number.isFinite(n)) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + n.toFixed(0);
  };
  const fmtPct = (n, dp = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(dp) + '%' : '—');
  const numCls = (n) => (!Number.isFinite(n) || n === 0 ? '' : n > 0 ? 'pos' : 'neg');
  const symbolOf = (coin) => coin + '-PERP';
  const coinOf = (symbol) => String(symbol).replace(/-PERP$/, '');

  function toast(message, bad = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (bad ? ' bad' : '');
    el.textContent = message;
    $('#toast').append(el);
    setTimeout(() => el.remove(), 4200);
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); } catch { toast('Could not copy', true); }
  }

  // ---------------------------------------------------------- LEVERINK API
  async function api(method, path, body) {
    const headers = {};
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || `Request failed (${res.status})`);
      err.status = res.status;
      if (res.status === 401 && state.token) { signOut(true); }
      throw err;
    }
    return data;
  }

  // ------------------------------------------------------ live market feed
  const feed = {
    coins: [],            // top 100 by 24h volume
    map: new Map(),       // every listed coin by name
    status: 'connecting', // connecting | live | reconnecting | down
    ws: null,
    retry: 0,
    subs: new Map(),      // candle subscriptions
    ready: null,
  };

  async function feedPost(body) {
    const res = await fetch(FEED.http, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Market data request failed (${res.status})`);
    return res.json();
  }

  async function loadUniverse() {
    const [meta, ctxs] = await feedPost({ type: 'metaAndAssetCtxs' });
    const all = [];
    meta.universe.forEach((u, i) => {
      const c = ctxs[i];
      if (!c || u.isDelisted) return;
      const mark = Number(c.markPx);
      if (!(mark > 0)) return;
      const old = feed.map.get(u.name);
      all.push({
        name: u.name,
        symbol: symbolOf(u.name),
        maxLeverage: u.maxLeverage,
        price: old ? old.price : Number(c.midPx) || mark,
        mark,
        prev: Number(c.prevDayPx),
        funding: Number(c.funding),
        volume: Number(c.dayNtlVlm),
        oi: Number(c.openInterest) * mark,
      });
    });
    all.sort((a, b) => b.volume - a.volume);
    all.forEach((c, i) => { c.rank = i + 1; });
    feed.map = new Map(all.map((c) => [c.name, c]));
    feed.coins = all.slice(0, 100);
    if (feed.status === 'connecting' || feed.status === 'down') setFeedStatus(feed.ws && feed.ws.readyState === 1 ? 'live' : 'reconnecting');
  }

  function setFeedStatus(status) {
    feed.status = status;
    const el = $('#feedstatus');
    if (!el) return;
    const text = { live: 'Live', connecting: 'Connecting…', reconnecting: 'Reconnecting…', down: 'Market data unavailable' }[status];
    el.className = 'feed ' + status;
    el.textContent = `${text} · ${FEED.label}`;
  }

  const wsSend = (msg) => { if (feed.ws && feed.ws.readyState === 1) feed.ws.send(JSON.stringify(msg)); };

  function wsConnect() {
    let ws;
    try { ws = new WebSocket(FEED.ws); } catch { setFeedStatus('reconnecting'); return; }
    feed.ws = ws;
    ws.onopen = () => {
      feed.retry = 0;
      wsSend({ method: 'subscribe', subscription: { type: 'allMids' } });
      for (const s of feed.subs.values()) wsSend({ method: 'subscribe', subscription: s.sub });
      if (feed.map.size) setFeedStatus('live');
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.channel === 'allMids' && m.data && m.data.mids) {
        applyMids(m.data.mids);
      } else if (m.channel === 'candle' && m.data) {
        const s = feed.subs.get(m.data.s + '|' + m.data.i);
        if (s) s.cb(m.data);
      }
    };
    ws.onerror = () => { try { ws.close(); } catch { /* already closed */ } };
    ws.onclose = () => {
      if (feed.ws === ws) feed.ws = null;
      if (feed.map.size) setFeedStatus('reconnecting');
      setTimeout(wsConnect, Math.min(15000, 1000 * 2 ** feed.retry++));
    };
  }

  function applyMids(mids) {
    for (const c of feed.map.values()) {
      const v = Number(mids[c.name]);
      if (v > 0) c.price = v;
    }
  }

  function subscribeCandle(coin, interval, cb) {
    const key = coin + '|' + interval;
    const sub = { type: 'candle', coin, interval };
    feed.subs.set(key, { sub, cb });
    wsSend({ method: 'subscribe', subscription: sub });
    return key;
  }
  function unsubscribeCandle(key) {
    const s = feed.subs.get(key);
    if (!s) return;
    feed.subs.delete(key);
    wsSend({ method: 'unsubscribe', subscription: s.sub });
  }

  // Repaints every live cell on the page. Cells opt in with data attributes.
  function paintLive() {
    for (const el of $$('[data-px]')) {
      const c = feed.map.get(el.dataset.px);
      if (!c) continue;
      const text = fmtPx(c.price);
      if (el.textContent === text) continue;
      const last = Number(el.dataset.last);
      el.textContent = text;
      el.dataset.last = String(c.price);
      if (last > 0 && last !== c.price) {
        el.classList.remove('tick-up', 'tick-down');
        void el.offsetWidth; // restart the flash animation
        el.classList.add(c.price > last ? 'tick-up' : 'tick-down');
      }
    }
    for (const el of $$('[data-chg]')) {
      const c = feed.map.get(el.dataset.chg);
      if (!c) continue;
      const change = c.prev > 0 ? ((c.price - c.prev) / c.prev) * 100 : NaN;
      el.textContent = fmtPct(change);
      el.className = numCls(change);
    }
    for (const el of $$('[data-stat]')) {
      const [kind, name] = el.dataset.stat.split(':');
      const c = feed.map.get(name);
      if (!c) continue;
      if (kind === 'vol') el.textContent = fmtUsd(c.volume);
      else if (kind === 'oi') el.textContent = fmtUsd(c.oi);
      else if (kind === 'mark') el.textContent = fmtPx(c.mark);
      else if (kind === 'fund') { el.textContent = fmtPct(c.funding * 100, 4); el.className = numCls(c.funding); }
    }
  }

  function startFeed() {
    feed.ready = loadUniverse().catch(() => { setFeedStatus('down'); });
    feed.ready.then(buildTape);
    wsConnect();
    setInterval(paintLive, 400);
    // Volume, funding and the 24h reference price change slowly.
    setInterval(() => { loadUniverse().then(() => { if (!$('#tape .track')) buildTape(); }).catch(() => { if (!feed.map.size) setFeedStatus('down'); }); }, 30000);
    // If the stream is down, keep prices moving by polling.
    setInterval(() => {
      if (feed.ws && feed.ws.readyState === 1) { wsSend({ method: 'ping' }); return; }
      if (feed.map.size) feedPost({ type: 'allMids' }).then(applyMids).catch(() => {});
    }, 5000);
  }

  function buildTape() {
    const el = $('#tape');
    if (!el || !feed.coins.length) return;
    const items = feed.coins.slice(0, 24).map((c) =>
      `<a href="/trade/${esc(c.symbol)}" data-link><b>${esc(c.name)}</b> <span data-px="${esc(c.name)}">${fmtPx(c.price)}</span> <span data-chg="${esc(c.name)}"></span></a>`).join('');
    el.innerHTML = `<div class="track">${items}${items}</div>`;
    paintLive();
  }

  // ----------------------------------------------------------------- chart
  const TIMEFRAMES = [['1m', 60], ['5m', 300], ['15m', 900], ['1h', 3600], ['4h', 14400], ['1d', 86400]];
  let chartCtl = null;
  function destroyChart() { if (chartCtl) { chartCtl.dispose(); chartCtl = null; } }

  async function mountChart(el, coin, tf, alive) {
    destroyChart();
    if (!window.LightweightCharts) { el.innerHTML = '<div class="empty"><b>Chart unavailable</b>The chart library did not load.</div>'; return; }
    const secs = TIMEFRAMES.find((t) => t[0] === tf)[1];
    const end = Date.now();
    let rows;
    try {
      rows = await feedPost({ type: 'candleSnapshot', req: { coin: coin.name, interval: tf, startTime: end - 320 * secs * 1000, endTime: end } });
    } catch {
      if (alive()) el.innerHTML = '<div class="empty"><b>No chart data</b>Candles could not be loaded right now.</div>';
      return;
    }
    if (!alive() || !el.isConnected) return;
    el.innerHTML = '';
    const tz = -new Date().getTimezoneOffset() * 60; // show local time on the axis
    const dp = pxDp(coin.price);
    const chart = window.LightweightCharts.createChart(el, {
      autoSize: true,
      layout: { background: { color: '#0a0613' }, textColor: '#9a8cc2', fontFamily: 'VT323, "Courier New", monospace', fontSize: 16 },
      grid: { vertLines: { color: 'rgba(59,29,115,0.35)' }, horzLines: { color: 'rgba(59,29,115,0.35)' } },
      rightPriceScale: { borderColor: '#3b1d73' },
      timeScale: { borderColor: '#3b1d73', timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    const candles = chart.addCandlestickSeries({
      upColor: '#4ade80', downColor: '#fb7185', borderUpColor: '#4ade80', borderDownColor: '#fb7185',
      wickUpColor: '#4ade80', wickDownColor: '#fb7185',
      priceFormat: { type: 'price', precision: dp, minMove: 1 / 10 ** dp },
    });
    const volume = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: '' });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    const bar = (r) => ({ time: Math.floor(r.t / 1000) + tz, open: +r.o, high: +r.h, low: +r.l, close: +r.c });
    const vol = (r) => ({ time: Math.floor(r.t / 1000) + tz, value: +r.v, color: +r.c >= +r.o ? 'rgba(74,222,128,0.35)' : 'rgba(251,113,133,0.35)' });
    candles.setData(rows.map(bar));
    volume.setData(rows.map(vol));
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, rows.length - 110), to: rows.length + 4 });
    const key = subscribeCandle(coin.name, tf, (d) => {
      try { candles.update(bar(d)); volume.update(vol(d)); } catch { /* out-of-order tick */ }
    });
    chartCtl = { dispose() { unsubscribeCandle(key); chart.remove(); } };
  }

  // ---------------------------------------------------------- UI fragments
  const panel = (title, body, extra = '') => `<section class="panel">${title ? `<h2>${title}${extra}</h2>` : ''}${body}</section>`;
  const empty = (title, text) => `<div class="empty"><b>${esc(title)}</b>${esc(text)}</div>`;
  const stat = (label, valueHtml) => `<div class="stat"><small>${esc(label)}</small><b>${valueHtml}</b></div>`;
  // A heading that starts with "<" is left-aligned.
  const table = (heads, rowsHtml, bodyId = '') =>
    `<div class="scroll"><table><thead><tr>${heads.map((h) => `<th${h.startsWith('<') ? ' class="l"' : ''}>${h.replace(/^</, '')}</th>`).join('')}</tr></thead><tbody${bodyId ? ` id="${bodyId}"` : ''}>${rowsHtml}</tbody></table></div>`;

  function dataStatusTag(ds) {
    if (!ds) return '';
    return ds.complete
      ? '<span class="tag ok">Verified data</span>'
      : `<span class="tag warn" title="${esc(ds.note || '')}">Incomplete data</span>`;
  }

  function pager(page, totalPages, total) {
    if (!total) return '';
    return `<div class="pager"><span>${num(total, 0)} total · page ${page} of ${Math.max(totalPages, 1)}</span>
      <button class="ghost small" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Prev</button>
      <button class="ghost small" data-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}>Next</button></div>`;
  }

  // Deterministic pixel avatar generated from the address (not a user upload).
  function blockie(address, big = false) {
    const hex = (address || '').replace(/^0x/, '').padEnd(40, '0');
    let cells = '';
    for (let i = 0; i < 16; i++) {
      const col = i % 4 < 2 ? i % 4 : 3 - (i % 4); // mirror left/right
      const v = parseInt(hex[(Math.floor(i / 4) * 2 + col) * 2 + 1], 16);
      const hue = 255 + (parseInt(hex[0], 16) - 8) * 4;
      const color = v < 5 ? '#1a0b33' : v < 11 ? `hsl(${hue} 80% 55%)` : `hsl(${hue} 90% 80%)`;
      cells += `<i style="background:${color}"></i>`;
    }
    return `<span class="avatar blockie${big ? ' big' : ''}" aria-hidden="true">${cells}</span>`;
  }
  const avatar = (identity, address, big = false) =>
    identity && identity.avatar_url
      ? `<img class="avatar${big ? ' big' : ''}" src="${esc(identity.avatar_url)}" alt="" referrerpolicy="no-referrer" loading="lazy">`
      : blockie(address, big);

  function modal(html, wide = false) {
    const root = $('#modal');
    root.innerHTML = `<div class="dialog${wide ? ' wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
    root.onclick = (e) => { if (e.target === root || e.target.closest('[data-close]')) closeModal(); };
    return root.firstElementChild;
  }
  function closeModal() { $('#modal').innerHTML = ''; }

  // ---------------------------------------------------------------- wallet
  // Wallets installed in this browser announce themselves (EIP-6963).
  window.addEventListener('eip6963:announceProvider', (e) => {
    const d = e.detail;
    if (d && d.info && d.provider && !state.providers.some((p) => p.info.uuid === d.info.uuid)) state.providers.push(d);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));

  const POPULAR_WALLETS = [
    ['MetaMask', 'https://metamask.io'],
    ['Rabby', 'https://rabby.io'],
    ['OKX Wallet', 'https://www.okx.com/web3'],
    ['Phantom', 'https://phantom.com'],
    ['Rainbow', 'https://rainbow.me'],
    ['Coinbase Wallet', 'https://www.coinbase.com/wallet'],
  ];

  function wallets() {
    const list = [...state.providers];
    if (!list.length && window.ethereum) list.push({ info: { name: 'Browser wallet', uuid: 'injected' }, provider: window.ethereum });
    return list;
  }

  function renderWallet() {
    const el = $('#wallet');
    if (!state.token) {
      el.innerHTML = '<button id="connect">Connect wallet</button>';
      $('#connect').onclick = openConnect;
      return;
    }
    el.innerHTML = `<button id="acct" aria-haspopup="true">${esc(short(state.address))}</button>`;
    $('#acct').onclick = (e) => {
      e.stopPropagation();
      const open = $('.menu', el);
      if (open) { open.remove(); return; }
      const menu = document.createElement('div');
      menu.className = 'menu';
      menu.innerHTML = `<a href="/trader/${esc(state.address)}" data-link>My profile</a>
        <a href="/portfolio" data-link>Portfolio</a>
        <a href="/rewards" data-link>Referrals</a>
        <button id="signout">Disconnect</button>`;
      el.append(menu);
      $('#signout').onclick = () => signOut(false);
    };
  }
  document.addEventListener('click', () => { const m = $('#wallet .menu'); if (m) m.remove(); });

  function openConnect() {
    const installed = wallets();
    const have = installed.map((w) => w.info.name.toLowerCase());
    const others = POPULAR_WALLETS.filter(([name]) => !have.some((h) => h.includes(name.toLowerCase().split(' ')[0])));
    const dlg = modal(`<div class="wallets">
        <div class="wl">
          <h2>Connect a wallet</h2>
          <h3>Installed</h3>
          ${installed.length
            ? installed.map((w, i) => `<button class="witem" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : '<i class="wdot"></i>'}<span>${esc(w.info.name)}</span></button>`).join('')
            : '<p class="dim">No wallet found in this browser.</p>'}
          ${others.length ? `<h3>Get a wallet</h3>${others.map(([name, url]) => `<a class="witem" href="${esc(url)}" target="_blank" rel="noopener noreferrer"><i class="wdot"></i><span>${esc(name)}</span><em>Install</em></a>`).join('')}` : ''}
        </div>
        <div class="wr">
          <h2>What is a wallet?</h2>
          <p><b>A home for your digital assets.</b><br><span class="dim">Wallets hold, send and receive assets like ETH.</span></p>
          <p><b>A new way to log in.</b><br><span class="dim">Instead of a password, you sign a free message with your wallet. No transaction is sent and LEVERINK never sees your keys.</span></p>
          <div class="row" style="justify-content:flex-end;margin-top:auto"><button class="ghost" data-close>Close</button></div>
        </div>
      </div>`, true);
    $$('[data-wallet]', dlg).forEach((btn) => {
      btn.onclick = () => signIn(installed[Number(btn.dataset.wallet)].provider, btn);
    });
  }

  async function signIn(provider, btn) {
    btn.disabled = true;
    try {
      const accounts = await provider.request({ method: 'eth_requestAccounts' });
      const address = accounts && accounts[0];
      if (!address) throw new Error('The wallet returned no account');
      const challenge = await api('POST', '/v1/auth/challenge', { address });
      const hex = '0x' + [...new TextEncoder().encode(challenge.message)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const signature = await provider.request({ method: 'personal_sign', params: [hex, address] });
      const session = await api('POST', '/v1/auth/verify', { address, signature, message: challenge.message, ticket: challenge.ticket || '' });
      state.token = session.token;
      state.address = session.address;
      store.set('lv_token', state.token);
      store.set('lv_addr', state.address);
      closeModal();
      await mergeLocalWatchlist();
      toast('Wallet connected');
      renderWallet();
      render();
    } catch (err) {
      btn.disabled = false;
      toast(err && err.code === 4001 ? 'Request rejected in wallet' : (err && err.message) || 'Could not connect', true);
    }
  }

  function signOut(expired) {
    const token = state.token;
    state.token = null;
    state.address = null;
    store.del('lv_token');
    store.del('lv_addr');
    if (token && !expired) {
      fetch('/v1/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }).catch(() => {});
    }
    if (expired) toast('Session expired — connect your wallet again', true);
    renderWallet();
    if (!expired) render();
  }

  const needWallet = (what) =>
    `<div class="empty"><b>Wallet required</b>Connect your wallet to ${esc(what)}.<div style="margin-top:14px"><button data-connect>Connect wallet</button></div></div>`;

  // ------------------------------------------------------------- watchlist
  // Signed in: stored on the account. Signed out: stored in this browser and
  // merged into the account on the next sign-in.
  async function favourites() {
    if (state.token) {
      const w = await api('GET', '/v1/watchlist');
      return { set: new Set(w.favorites.map((m) => m.symbol)), recent: w.recently_viewed.map((m) => m.symbol) };
    }
    return { set: new Set(store.get('lv_watch', [])), recent: store.get('lv_recent', []) };
  }

  async function setFavourite(symbol, on) {
    if (state.token) { await api(on ? 'PUT' : 'DELETE', '/v1/watchlist/' + symbol); return; }
    const list = store.get('lv_watch', []).filter((s) => s !== symbol);
    if (on) list.push(symbol);
    store.set('lv_watch', list);
  }

  function recordView(symbol) {
    if (state.token) { api('POST', '/v1/watchlist/recent/' + symbol).catch(() => {}); return; }
    const list = store.get('lv_recent', []).filter((s) => s !== symbol);
    list.unshift(symbol);
    store.set('lv_recent', list.slice(0, 12));
  }

  async function mergeLocalWatchlist() {
    for (const symbol of store.get('lv_watch', [])) {
      try { await api('PUT', '/v1/watchlist/' + symbol); } catch { /* not accepted */ }
    }
    store.del('lv_watch');
    store.del('lv_recent');
  }

  const MARKET_HEADS = ['<#', '<Market', 'Price', '24h', 'Funding / 1h', '24h volume', 'Max lev.', ''];

  function coinRows(coins, favs) {
    return coins.map((c) => {
      const n = esc(c.name);
      const on = favs.has(c.symbol);
      return `<tr data-coin="${n}">
        <td class="l dim">${c.rank}</td>
        <td class="l"><button class="star${on ? ' on' : ''}" data-star="${esc(c.symbol)}" aria-pressed="${on}" aria-label="Toggle ${n} in watchlist">★</button>
          <a href="/trade/${esc(c.symbol)}" data-link>${n}<span class="dim">-PERP</span></a></td>
        <td class="px" data-px="${n}">${fmtPx(c.price)}</td>
        <td><span data-chg="${n}"></span></td>
        <td><span data-stat="fund:${n}"></span></td>
        <td><span data-stat="vol:${n}"></span></td>
        <td>${esc(c.maxLeverage)}x</td>
        <td><a class="btn small ghost" href="/trade/${esc(c.symbol)}" data-link>Trade</a></td></tr>`;
    }).join('');
  }

  function bindStars(root, favs, after) {
    $$('[data-star]', root).forEach((btn) => {
      btn.onclick = async () => {
        const symbol = btn.dataset.star;
        const on = !favs.has(symbol);
        try {
          await setFavourite(symbol, on);
          if (on) favs.add(symbol); else favs.delete(symbol);
          btn.classList.toggle('on', on);
          btn.setAttribute('aria-pressed', String(on));
          toast(on ? `${coinOf(symbol)} added to watchlist` : `${coinOf(symbol)} removed from watchlist`);
          if (after) after();
        } catch (err) { toast(err.message, true); }
      };
    });
  }

  const feedDown = () => panel('Markets', empty('Live market data is unavailable', 'The price feed could not be reached from this browser. Check your connection and reload.'));

  // ----------------------------------------------------------------- views
  async function viewMarkets(alive) {
    const [favs] = await Promise.all([favourites(), feed.ready]);
    if (!alive()) return;
    if (!feed.coins.length) { app.innerHTML = `<div class="view"><div class="head"><div><h1>Markets</h1></div></div>${feedDown()}</div>`; return; }
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Markets</h1><p>Top 100 perpetual markets by 24h volume. Prices update live.</p></div>
        <label class="search">Search<input id="msearch" placeholder="BTC, ETH, SOL…" autocomplete="off"></label></div>
      ${panel('', table(MARKET_HEADS, coinRows(feed.coins, favs.set), 'mrows') + '<div class="empty" id="mnone" hidden><b>No match</b>No market matches that search.</div>')}
    </div>`;
    paintLive();
    bindStars(app, favs.set);
    $('#msearch').oninput = (e) => {
      const q = e.target.value.trim().toUpperCase();
      let shown = 0;
      for (const tr of $$('#mrows tr')) {
        const hit = tr.dataset.coin.toUpperCase().includes(q);
        tr.hidden = !hit;
        if (hit) shown++;
      }
      $('#mnone').hidden = shown > 0;
    };
  }

  async function viewWatchlist(alive) {
    const [favs] = await Promise.all([favourites(), feed.ready]);
    if (!alive()) return;
    const resolve = (symbols) => symbols.map((s) => feed.map.get(coinOf(s))).filter(Boolean);
    const favList = resolve([...favs.set]).sort((a, b) => a.rank - b.rank);
    const recent = resolve(favs.recent);
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Watchlist</h1><p>${state.token ? 'Saved to your account.' : 'Saved in this browser. Connect a wallet to sync it to your account.'}</p></div>
        <a class="btn ghost" href="/markets" data-link>Browse markets</a></div>
      ${feed.map.size ? '' : feedDown()}
      ${panel('Favourites', favList.length ? table(MARKET_HEADS, coinRows(favList, favs.set)) : empty('Nothing here yet', 'Press the star next to a market to add it.'))}
      ${panel('Recently viewed', recent.length ? table(MARKET_HEADS, coinRows(recent, favs.set)) : empty('No recent markets', 'Markets you open in the trading terminal appear here.'))}
    </div>`;
    paintLive();
    bindStars(app, favs.set, () => render());
  }

  // ---- risk calculators (shared by Trade and Portfolio)
  const CALCS = {
    liquidation: {
      label: 'Liquidation', path: 'liquidation',
      fields: [['direction', 'Direction', 'dir'], ['entry_price', 'Entry price'], ['size', 'Position size'], ['leverage', 'Leverage'], ['margin', 'or margin']],
      hint: 'Enter leverage or margin, not both.',
      out: [['estimated_liquidation_price', 'Est. liquidation price'], ['distance_from_entry_pct', 'Distance from entry', '%'], ['margin', 'Margin'], ['leverage', 'Leverage', 'x'], ['notional', 'Notional']],
    },
    size: {
      label: 'Position size', path: 'position-size',
      fields: [['equity', 'Account equity'], ['risk_pct', 'Risk %'], ['entry_price', 'Entry price'], ['stop_price', 'Stop-loss price']],
      out: [['suggested_size', 'Suggested size'], ['direction', 'Direction'], ['risk_amount', 'Amount at risk'], ['stop_distance_pct', 'Stop distance', '%'], ['notional', 'Notional'], ['required_leverage', 'Leverage needed', 'x'], ['exceeds_max_leverage', 'Exceeds max leverage']],
    },
    margin: {
      label: 'Margin', path: 'margin',
      fields: [['entry_price', 'Entry price'], ['size', 'Position size'], ['leverage', 'Leverage'], ['equity', 'Account equity']],
      out: [['initial_margin', 'Initial margin'], ['maintenance_margin', 'Maintenance margin'], ['available_margin', 'Available margin'], ['margin_utilization_pct', 'Margin utilization', '%'], ['sufficient_equity', 'Equity sufficient']],
    },
    pnl: {
      label: 'PnL', path: 'pnl',
      fields: [['direction', 'Direction', 'dir'], ['entry_price', 'Entry price'], ['exit_price', 'Exit price'], ['size', 'Position size'], ['leverage', 'Leverage'], ['entry_is_maker', 'Entry is a maker order', 'bool'], ['exit_is_maker', 'Exit is a maker order', 'bool']],
      out: [['estimated_net_pnl', 'Est. net PnL', 'pnl'], ['gross_pnl', 'Gross PnL', 'pnl'], ['total_fees', 'Trading fees'], ['margin', 'Margin'], ['return_on_margin_pct', 'Return on margin', '%']],
    },
  };

  function calculators(markets, symbol) {
    if (!markets.length) return '';
    const covered = markets.some((m) => m.symbol === symbol);
    const options = markets.map((m) => `<option${m.symbol === symbol ? ' selected' : ''}>${esc(m.symbol)}</option>`).join('');
    return `<section class="panel" id="calc"><h2>Risk calculators <span class="tag warn">Estimates</span></h2>
      <div class="tabs">${Object.entries(CALCS).map(([k, c], i) => `<button class="ghost small${i === 0 ? ' on' : ''}" data-calc="${k}">${c.label}</button>`).join('')}</div>
      <form id="calcform" autocomplete="off"><div class="form"><label>Market<select name="market">${options}</select></label><span id="calcfields" style="display:contents"></span>
      <button type="submit">Calculate</button></div><p class="dim" id="calchint" style="margin-top:10px"></p></form>
      ${covered ? '' : `<p class="note">The calculators currently cover ${markets.map((m) => esc(m.base)).join(', ')}.</p>`}
      <div id="calcout"></div></section>`;
  }

  function bindCalculators() {
    const root = $('#calc');
    if (!root) return;
    let active = 'liquidation';
    const paintFields = () => {
      const c = CALCS[active];
      $('#calcfields').innerHTML = c.fields.map(([name, label, kind]) => {
        if (kind === 'dir') return `<label>${label}<select name="${name}"><option value="long">Long</option><option value="short">Short</option></select></label>`;
        if (kind === 'bool') return `<label class="check"><input type="checkbox" name="${name}">${label}</label>`;
        return `<label>${label}<input name="${name}" inputmode="decimal" placeholder="0.00"></label>`;
      }).join('');
      $('#calchint').textContent = c.hint || '';
      $('#calcout').innerHTML = '';
      $$('[data-calc]', root).forEach((b) => b.classList.toggle('on', b.dataset.calc === active));
    };
    $$('[data-calc]', root).forEach((b) => { b.onclick = () => { active = b.dataset.calc; paintFields(); }; });
    paintFields();

    $('#calcform').onsubmit = async (e) => {
      e.preventDefault();
      const c = CALCS[active];
      const form = new FormData(e.target);
      const body = { market: form.get('market') };
      for (const [name, , kind] of c.fields) {
        if (kind === 'bool') { body[name] = form.get(name) === 'on'; continue; }
        const v = String(form.get(name) || '').trim().replace(/,/g, '');
        if (v !== '') body[name] = v;
      }
      const out = $('#calcout');
      try {
        const r = await api('POST', '/v1/risk/calc/' + c.path, body);
        const placeholder = String(r.spec_used.source || '').startsWith('EXAMPLE');
        const cells = c.out.map(([key, label, kind]) => {
          const v = r.result[key];
          let html;
          if (v === null || v === undefined) html = '<span class="dim">none</span>';
          else if (typeof v === 'boolean') html = v ? 'Yes' : 'No';
          else if (kind === 'pnl') html = signed(v, 4);
          else if (kind === '%') html = pct(v, 2);
          else if (kind === 'x') html = num(v, 2) + 'x';
          else if (/^-?\d/.test(String(v))) html = num(v, 4);
          else html = esc(v);
          return stat(label, html);
        }).join('');
        out.innerHTML = `<div class="stats" style="margin-top:14px">${cells}</div>
          ${placeholder ? '<p class="note bad">These numbers use PLACEHOLDER contract specs, not a real exchange\'s. Do not rely on them for trading decisions.</p>' : ''}
          <div class="note warn">Estimate only (model: ${esc(r.model)}).<ul>${r.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></div>
          <p class="note">Specs used — max leverage ${esc(r.spec_used.max_leverage)}x · maintenance margin ${esc(r.spec_used.maintenance_margin_rate)} · taker fee ${esc(r.spec_used.taker_fee_rate)} · maker fee ${esc(r.spec_used.maker_fee_rate)}<br>Source: ${esc(r.spec_used.source)}</p>`;
      } catch (err) {
        out.innerHTML = `<p class="note bad">${esc(err.message)}</p>`;
      }
    };
  }

  // ---- stop-loss / take-profit
  async function triggersPanel(markets, symbol) {
    if (!markets.length) return '';
    if (!state.token) return panel('Stop-loss / take-profit', needWallet('configure stop-loss and take-profit'));
    const data = await api('GET', '/v1/risk/triggers');
    const options = markets.map((m) => `<option${m.symbol === symbol ? ' selected' : ''}>${esc(m.symbol)}</option>`).join('');
    const rows = data.triggers.map((t) => `<tr>
      <td class="l">${esc(t.market)}</td><td>${t.kind === 'stop_loss' ? 'Stop-loss' : 'Take-profit'}</td><td>${esc(t.direction)}</td>
      <td>${num(t.trigger_price, priceDp(t.trigger_price))}</td><td>${t.size === null ? 'Whole position' : num(t.size, 4)}</td>
      <td><span class="tag ${t.status === 'armed' ? 'ok' : t.status === 'not_armed' ? 'warn' : 'mute'}">${esc(t.status.replace('_', ' '))}</span></td>
      <td><button class="ghost small" data-edit="${t.id}" data-price="${esc(t.trigger_price)}" data-size="${esc(t.size ?? '')}">Edit</button>
          <button class="ghost small" data-cancel="${t.id}">Cancel</button></td></tr>`).join('');
    return `<section class="panel" id="triggers"><h2>Stop-loss / take-profit</h2>
      ${data.execution.supported ? '' : `<p class="note bad" style="margin:0 0 14px">${esc(data.execution.warning)}</p>`}
      ${data.triggers.length ? table(['<Market', 'Type', 'Position', 'Trigger price', 'Size', 'Status', ''], rows) : empty('No triggers', 'Nothing configured yet.')}
      <form id="trigform" autocomplete="off" style="margin-top:14px"><div class="form">
        <label>Market<select name="market">${options}</select></label>
        <label>Type<select name="kind"><option value="stop_loss">Stop-loss</option><option value="take_profit">Take-profit</option></select></label>
        <label>Position<select name="direction"><option value="long">Long</option><option value="short">Short</option></select></label>
        <label>Trigger price<input name="trigger_price" inputmode="decimal" placeholder="0.00" required></label>
        <label>Size (blank = all)<input name="size" inputmode="decimal" placeholder="whole position"></label>
        <button type="submit">Save trigger</button></div></form></section>`;
  }

  function bindTriggers() {
    const root = $('#triggers');
    if (!root) return;
    const form = $('#trigform');
    if (form) form.onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(form);
      const body = { market: f.get('market'), kind: f.get('kind'), direction: f.get('direction'), trigger_price: String(f.get('trigger_price')).trim() };
      const size = String(f.get('size') || '').trim();
      if (size) body.size = size;
      try {
        const r = await api('POST', '/v1/risk/triggers', body);
        toast(r.execution.supported ? 'Trigger armed' : 'Trigger saved — not armed, it will not execute', !r.execution.supported);
        render();
      } catch (err) { toast(err.message, true); }
    };
    $$('[data-cancel]', root).forEach((b) => {
      b.onclick = async () => {
        try { await api('DELETE', '/v1/risk/triggers/' + b.dataset.cancel); toast('Trigger cancelled'); render(); } catch (err) { toast(err.message, true); }
      };
    });
    $$('[data-edit]', root).forEach((b) => {
      b.onclick = () => {
        const dlg = modal(`<h2>Edit trigger</h2><form id="editform" autocomplete="off">
          <label>Trigger price<input name="trigger_price" inputmode="decimal" value="${esc(b.dataset.price)}" required></label>
          <label style="margin-top:10px">Size (blank = whole position)<input name="size" inputmode="decimal" value="${esc(b.dataset.size)}"></label>
          <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="ghost" data-close>Close</button><button type="submit">Save</button></div></form>`);
        $('#editform', dlg).onsubmit = async (e) => {
          e.preventDefault();
          const f = new FormData(e.target);
          const size = String(f.get('size') || '').trim();
          try {
            await api('PATCH', '/v1/risk/triggers/' + b.dataset.edit, { trigger_price: String(f.get('trigger_price')).trim(), size: size || null });
            closeModal(); toast('Trigger updated'); render();
          } catch (err) { toast(err.message, true); }
        };
      };
    });
  }

  async function viewTrade(alive, symbolArg) {
    const [{ markets }] = await Promise.all([api('GET', '/v1/markets'), feed.ready]);
    if (!alive()) return;
    if (!feed.coins.length) { app.innerHTML = `<div class="view"><div class="head"><div><h1>Trade</h1></div></div>${feedDown()}${calculators(markets, markets[0] && markets[0].symbol)}</div>`; bindCalculators(); return; }
    const coin = symbolArg ? feed.map.get(coinOf(symbolArg)) : feed.coins[0];
    if (!coin) { app.innerHTML = `<div class="view">${panel('Trade', empty('Unknown market', symbolArg + ' is not listed.') + '<div class="row" style="justify-content:center"><a class="btn" href="/markets" data-link>See all markets</a></div>')}</div>`; return; }
    recordView(coin.symbol);
    const trig = await triggersPanel(markets, coin.symbol);
    if (!alive()) return;
    const n = esc(coin.name);
    let tf = store.get('lv_tf', '15m');
    if (!TIMEFRAMES.some((t) => t[0] === tf)) tf = '15m';
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>${n}<span class="dim">-PERP</span></h1>
          <p class="bigpx"><span class="px" data-px="${n}">${fmtPx(coin.price)}</span> <span data-chg="${n}"></span></p></div>
        <label class="search">Market<select id="mkt">${feed.coins.concat(coin.rank > 100 ? [coin] : []).map((c) => `<option value="${esc(c.symbol)}"${c.name === coin.name ? ' selected' : ''}>${esc(c.name)}-PERP</option>`).join('')}</select></label></div>
      <div class="panel"><div class="stats">
        ${stat('Mark price', `<span data-stat="mark:${n}"></span>`)}
        ${stat('24h volume', `<span data-stat="vol:${n}"></span>`)}
        ${stat('Open interest', `<span data-stat="oi:${n}"></span>`)}
        ${stat('Funding / 1h', `<span data-stat="fund:${n}"></span>`)}
        ${stat('Max leverage', esc(coin.maxLeverage) + 'x')}
      </div></div>
      <section class="panel"><div class="tabs" id="tfs">${TIMEFRAMES.map(([k]) => `<button class="ghost small${k === tf ? ' on' : ''}" data-tf="${k}">${k}</button>`).join('')}</div>
        <div id="chart"><div class="loading">Loading chart</div></div>
        <p class="dim chartnote">Times are in your local time zone. Chart by <a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer">TradingView Lightweight Charts</a>.</p></section>
      ${panel('Place an order', `<div class="empty"><b>Trading is not switched on yet</b>Prices and charts on this page are live, but LEVERINK is not yet connected to an exchange that can accept orders, so nothing can be bought or sold here.</div>`)}
      ${calculators(markets, coin.symbol)}
      ${trig}
    </div>`;
    paintLive();
    bindCalculators();
    bindTriggers();
    $('#mkt').onchange = (e) => go('/trade/' + e.target.value);
    $$('[data-tf]').forEach((b) => {
      b.onclick = () => {
        tf = b.dataset.tf;
        store.set('lv_tf', tf);
        $$('[data-tf]').forEach((x) => x.classList.toggle('on', x === b));
        mountChart($('#chart'), coin, tf, alive);
      };
    });
    mountChart($('#chart'), coin, tf, alive);
  }

  async function viewPortfolio(alive) {
    const { markets } = await api('GET', '/v1/markets');
    const first = markets[0] && markets[0].symbol;
    if (!state.token) {
      if (!alive()) return;
      app.innerHTML = `<div class="view"><div class="head"><div><h1>Portfolio</h1><p>Positions, risk alerts and protection settings.</p></div></div>
        ${panel('Your account', needWallet('see your positions and risk alerts'))}${calculators(markets, first)}</div>`;
      bindCalculators();
      return;
    }
    const [risk, trig] = await Promise.all([api('GET', '/v1/risk/alerts'), triggersPanel(markets, first)]);
    if (!alive()) return;
    const a = risk.account;
    const alerts = risk.alerts.map((x) => `<p class="note ${x.severity === 'critical' ? 'bad' : 'warn'}"><b>${esc(x.type.replace(/_/g, ' ').toUpperCase())}</b> — ${esc(x.message)}${x.is_estimate ? ' <span class="tag warn">Estimate</span>' : ''}</p>`).join('');
    const positions = risk.positions.map((p) => `<tr><td class="l"><a href="/trade/${esc(p.market)}" data-link>${esc(p.market)}</a></td><td>${esc(p.direction)}</td>
      <td>${num(p.size, 4)}</td><td>${num(p.entry_price, priceDp(p.entry_price))}</td><td>${num(p.mark_price, priceDp(p.mark_price))}</td><td>${num(p.margin, 2)}</td>
      <td>${signed(p.unrealized_pnl_estimate, 2)}</td>
      <td>${p.liquidation_price ? num(p.liquidation_price, priceDp(p.liquidation_price)) + (p.liquidation_price_source === 'estimate' ? '<span class="tag warn">Est.</span>' : '') : '—'}</td></tr>`).join('');
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Portfolio</h1><p>Positions, risk alerts and protection settings.</p></div>
        <a class="btn ghost" href="/trader/${esc(state.address)}" data-link>My public profile</a></div>
      ${panel('Account', a ? `<div class="stats">${stat('Equity', num(a.equity, 2))}${stat('Margin used', num(a.margin_used, 2))}${stat('Margin utilization', pct(a.margin_utilization_pct, 2))}${stat('Effective leverage', a.effective_leverage ? num(a.effective_leverage, 2) + 'x' : '—')}</div><p class="dim" style="margin-top:10px">Snapshot from ${esc(when(a.updated_at))}</p>` : empty('No account yet', 'Balances and positions appear here once trading is switched on.'))}
      ${panel('Risk alerts', (alerts || empty('No alerts', 'Nothing is currently over a threshold.')) +
        (risk.unevaluated.length ? `<p class="note">Not evaluated (no live price): ${risk.unevaluated.map((u) => esc(u.market)).join(', ')}</p>` : '') +
        `<p class="note">${esc(risk.disclaimer)}</p>`)}
      ${panel('Open positions', positions ? table(['<Market', 'Side', 'Size', 'Entry', 'Mark', 'Margin', 'Unrealized PnL (est.)', 'Liq. price'], positions) : empty('No open positions', 'You have no open positions.'))}
      ${trig}
      ${calculators(markets, first)}
    </div>`;
    bindCalculators();
    bindTriggers();
  }

  async function viewLeaderboard(alive) {
    const q = new URLSearchParams(location.search);
    const period = q.get('period') || 'weekly';
    const sort = q.get('sort') || 'pnl';
    const market = q.get('market') || '';
    const minTrades = q.get('min_trades') || '1';
    const page = Number(q.get('page') || 1);
    const params = new URLSearchParams({ period, sort, min_trades: minTrades, page: String(page), page_size: '25' });
    if (market) params.set('market', market);
    const [lb, { markets }] = await Promise.all([api('GET', '/v1/leaderboard?' + params), api('GET', '/v1/markets')]);
    if (!alive()) return;

    const link = (changes) => {
      const next = new URLSearchParams({ period, sort, min_trades: minTrades });
      if (market) next.set('market', market);
      for (const [k, v] of Object.entries(changes)) { if (v === '' || v === null) next.delete(k); else next.set(k, v); }
      return '/leaderboard?' + next;
    };
    const rows = lb.rows.map((r) => {
      const s = r.stats;
      const who = r.hidden
        ? `${blockie('')}<span class="dim">Hidden trader</span>`
        : `${avatar(r.identity, r.address)}${r.identity && r.identity.username ? esc(r.identity.username) + ' <span class="dim">' + esc(short(r.address)) + '</span>' : esc(short(r.address))}`;
      return `<tr${r.hidden ? '' : ` class="click" data-href="${esc(r.profile_path)}"`}>
        <td class="rank l">#${r.rank}</td><td class="l">${who}</td>
        <td>${signed(s.realized_pnl, 2)}</td><td>${num(s.volume, 0)}</td>
        <td>${s.roi_pct === null ? '<span class="dim" title="' + esc(s.roi_status.replace(/_/g, ' ')) + '">n/a</span>' : signed(s.roi_pct, 2, '%')}</td>
        <td>${pct(s.win_rate_pct, 1)}</td><td>${num(s.trades, 0)}</td></tr>`;
    }).join('');
    const tab = (value, label) => `<a class="btn small ghost${period === value ? ' on' : ''}" href="${link({ period: value })}" data-link>${label}</a>`;
    const started = lb.data_status.sources.length > 0;
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Leaderboard ${started ? dataStatusTag(lb.data_status) : ''}</h1><p>Ranked from real, verified LEVERINK trades only.</p></div>
        <div class="row">${tab('weekly', 'Weekly')}${tab('monthly', 'Monthly')}${tab('all', 'All-time')}</div></div>
      <div class="panel"><div class="form">
        <label>Rank by<select id="f-sort">${[['pnl', 'Realized PnL'], ['volume', 'Trading volume'], ['roi', 'ROI'], ['win_rate', 'Win rate'], ['trades', 'Number of trades']].map(([v, l]) => `<option value="${v}"${sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Market<select id="f-market"><option value="">All markets</option>${markets.map((m) => `<option${market === m.symbol ? ' selected' : ''}>${esc(m.symbol)}</option>`).join('')}</select></label>
        <label>Min. trades<select id="f-min">${['1', '10', '50', '100'].map((v) => `<option${minTrades === v ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      </div></div>
      ${panel('', lb.rows.length
        ? table(['<Rank', '<Trader', 'Realized PnL', 'Volume', 'ROI', 'Win rate', 'Trades'], rows) + pager(lb.page, lb.total_pages, lb.total)
        : empty('No ranked traders yet', started ? 'No trades match these filters in this period.' : 'Nobody has traded on LEVERINK yet. Rankings appear once trading is switched on — they are never filled with sample data.'))}
      ${lb.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
      ${started && !lb.data_status.complete ? `<p class="note warn">${esc(lb.data_status.note || 'Statistics are incomplete.')}</p>` : ''}
      <p class="dim" style="margin-top:12px">Usernames and avatars are self-reported.${lb.window_start ? ' Period started ' + esc(when(lb.window_start)) + '.' : ''}</p>
    </div>`;
    $('#f-sort').onchange = (e) => go(link({ sort: e.target.value }));
    $('#f-market').onchange = (e) => go(link({ market: e.target.value }));
    $('#f-min').onchange = (e) => go(link({ min_trades: e.target.value }));
    $$('tr[data-href]').forEach((tr) => { tr.onclick = () => go(tr.dataset.href); });
    $$('[data-page]').forEach((b) => { b.onclick = () => go(link({ page: b.dataset.page })); });
  }

  async function viewTrader(alive, address) {
    const page = Number(new URLSearchParams(location.search).get('page') || 1);
    let p;
    try {
      p = await api('GET', '/v1/traders/' + address);
    } catch (err) {
      if (err.status !== 404) throw err;
      app.innerHTML = `<div class="view">${panel('Trader profile', empty('Profile not available', 'This profile does not exist or its owner has made it private.'))}</div>`;
      return;
    }
    const trades = await api('GET', `/v1/traders/${address}/trades?page=${page}&page_size=20`);
    if (!alive()) return;
    const own = state.address && state.address === p.address;
    const sr = p.self_reported;
    const s = p.verified.stats;
    const url = location.origin + '/trader/' + p.address;
    const started = p.verified.data_status.sources.length > 0;
    const tradeRows = trades.rows.map((t) => `<tr><td class="l">${esc(when(t.executed_at))}</td><td>${esc(t.market)}</td>
      <td class="${t.side === 'buy' ? 'pos' : 'neg'}">${esc(t.side)}</td><td>${num(t.price, priceDp(t.price))}</td><td>${num(t.size, 4)}</td>
      <td>${num(t.notional, 2)}</td><td>${num(t.fee, 4)}</td><td>${t.is_close ? signed(t.realized_pnl, 2) : '<span class="dim">—</span>'}</td></tr>`).join('');
    app.innerHTML = `<div class="view">
      <div class="panel"><div class="who">
        ${avatar(sr, p.address, true)}
        <div style="flex:1;min-width:220px"><h1>${sr.username ? esc(sr.username) : esc(short(p.address))}${sr.username ? '<span class="tag mute">Self-reported</span>' : ''}${p.is_public ? '' : '<span class="tag bad">Private</span>'}</h1>
          <p class="dim mono" style="margin-top:8px">${esc(p.address)}</p></div>
        <div class="row"><button id="share">Share profile</button>${own ? '<button class="ghost" id="edit">Edit profile</button>' : ''}</div>
      </div></div>
      ${panel('Verified statistics', `<div class="stats">
        ${stat('Realized PnL', signed(s.realized_pnl, 2))}${stat('Trading volume', num(s.volume, 0))}${stat('Win rate', pct(s.win_rate_pct, 1))}
        ${stat('Total trades', num(s.trades, 0))}${stat('ROI', s.roi_pct === null ? '<span class="dim">n/a</span>' : signed(s.roi_pct, 2, '%'))}${stat('Fees paid', num(s.fees_paid, 2))}</div>
        ${started && !p.verified.data_status.complete ? `<p class="note warn">${esc(p.verified.data_status.note || 'Statistics are incomplete.')}</p>` : ''}`, started ? dataStatusTag(p.verified.data_status) : '')}
      <div class="grid two">
        ${panel('Favourite markets', p.verified.favorite_markets.length
          ? table(['<Market', 'Volume', 'Trades'], p.verified.favorite_markets.map((m) => `<tr><td class="l"><a href="/trade/${esc(m.market)}" data-link>${esc(m.market)}</a></td><td>${num(m.volume, 0)}</td><td>${num(m.trades, 0)}</td></tr>`).join(''))
          : empty('No markets yet', 'Based on real traded volume.'))}
        ${panel('Achievements', p.verified.achievements.length
          ? `<div class="badges">${p.verified.achievements.map((b) => `<div class="badge"><b>${esc(b.name)}</b><span>${esc(b.description)}</span></div>`).join('')}</div>`
          : empty('No badges yet', 'Badges are earned from real trading activity.'))}
      </div>
      ${panel('Trading history', trades.rows.length
        ? table(['<Time', 'Market', 'Side', 'Price', 'Size', 'Notional', 'Fee', 'Realized PnL'], tradeRows) + pager(trades.page, trades.total_pages, trades.total)
        : empty('No trades', 'This wallet has not traded on LEVERINK.'))}
    </div>`;
    $('#share').onclick = () => copy(url);
    $$('[data-page]').forEach((b) => { b.onclick = () => go(`/trader/${p.address}?page=${b.dataset.page}`); });
    if (own) $('#edit').onclick = () => {
      const dlg = modal(`<h2>Edit profile</h2><form id="pform" autocomplete="off">
        <label>Username<input name="username" maxlength="20" value="${esc(sr.username || '')}" placeholder="3-20 letters, digits or _"></label>
        <label style="margin-top:10px">Avatar URL (https)<input name="avatar_url" maxlength="512" value="${esc(sr.avatar_url || '')}" placeholder="https://…"></label>
        <label class="check" style="margin-top:12px"><input type="checkbox" name="is_public"${p.is_public ? ' checked' : ''}>Show my profile publicly</label>
        <p class="dim" style="margin-top:8px">When off, your profile page is hidden and your leaderboard entry shows no address or name.</p>
        <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="ghost" data-close>Close</button><button type="submit">Save</button></div></form>`);
      $('#pform', dlg).onsubmit = async (e) => {
        e.preventDefault();
        const f = new FormData(e.target);
        const username = String(f.get('username') || '').trim();
        const avatarUrl = String(f.get('avatar_url') || '').trim();
        try {
          await api('PATCH', '/v1/me/profile', { username: username || null, avatar_url: avatarUrl || null, is_public: f.get('is_public') === 'on' });
          closeModal(); toast('Profile saved'); render();
        } catch (err) { toast(err.message, true); }
      };
    };
  }

  async function viewRewards(alive) {
    const headHtml = `<div class="head"><div><h1>Rewards</h1><p>Invite traders with your referral link.</p></div></div>`;
    if (!state.token) { app.innerHTML = `<div class="view">${headHtml}${panel('Referral program', needWallet('get your referral link'))}</div>`; return; }
    const page = Number(new URLSearchParams(location.search).get('page') || 1);
    const [r, h] = await Promise.all([api('GET', '/v1/referrals/me'), api('GET', `/v1/referrals/history?page=${page}&page_size=20`)]);
    if (!alive()) return;
    const linkUrl = location.origin + '/?ref=' + r.code;
    const pending = store.get('lv_ref', '');
    const active = r.rebates.status === 'active';
    const histRows = h.rows.map((x) => `<tr><td class="l"><a href="/trader/${esc(x.referee)}" data-link>${esc(short(x.referee))}</a></td><td>${esc(when(x.bound_at))}</td><td>${num(x.volume, 0)}</td><td>${num(x.fees_paid, 2)}</td><td>${num(x.trades, 0)}</td></tr>`).join('');
    app.innerHTML = `<div class="view">${headHtml}
      ${panel('Your referral link', `<div class="copy"><input readonly value="${esc(linkUrl)}" aria-label="Referral link"><button id="cplink">Copy</button></div>
        <p class="dim" style="margin-top:10px">Referral code: <b>${esc(r.code)}</b> <button class="ghost small" id="cpcode">Copy code</button></p>`)}
      ${panel('Referral activity', `<div class="stats">${stat('Referred users', num(r.referred_users, 0))}${stat('Referral volume', num(r.referral_volume, 0))}${stat('Fees paid by referrals', num(r.referral_fees_paid, 2))}${stat('Referral trades', num(r.referral_trades, 0))}</div>
        <p class="dim" style="margin-top:10px">Counts ${esc(r.activity_basis)}.</p>`)}
      ${panel('Fee rebates', `<div class="stats">${stat('Eligible fee rebates', active ? num(r.rebates.eligible_fee_rebates, 2) : '<span class="dim">—</span>')}${stat('Referral earnings', active ? num(r.rebates.earnings, 2) : '<span class="dim">—</span>')}${stat('Payable', active ? num(r.rebates.payable, 2) : '<span class="dim">—</span>')}</div>
        ${active ? '' : `<p class="note warn">${esc(r.rebates.note)}</p>`}`, active ? '<span class="tag ok">Active</span>' : '<span class="tag warn">Not active</span>')}
      ${panel('Referral history', h.rows.length ? table(['<Trader', 'Joined', 'Volume', 'Fees paid', 'Trades'], histRows) + pager(h.page, h.total_pages, h.total) : empty('No referrals yet', 'Traders who join with your link appear here.'))}
      ${panel('Were you referred?', r.referred_by
        ? `<p>Referred by <a href="/trader/${esc(r.referred_by.referrer)}" data-link>${esc(short(r.referred_by.referrer))}</a> on ${esc(when(r.referred_by.bound_at))}.</p>`
        : `<form id="bindform" autocomplete="off"><div class="form"><label>Referral code<input name="code" maxlength="8" value="${esc(pending)}" placeholder="8 characters" required></label><button type="submit">Apply code</button></div>
           <p class="dim" style="margin-top:10px">A referrer can be set once and cannot be changed afterwards.</p></form>`)}
    </div>`;
    $('#cplink').onclick = () => copy(linkUrl);
    $('#cpcode').onclick = () => copy(r.code);
    $$('[data-page]').forEach((b) => { b.onclick = () => go('/rewards?page=' + b.dataset.page); });
    const bind = $('#bindform');
    if (bind) bind.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/v1/referrals/bind', { code: String(new FormData(bind).get('code')).trim() });
        store.del('lv_ref'); toast('Referral code applied'); render();
      } catch (err) { toast(err.message, true); }
    };
  }

  const DOCS = [
    ['start', 'Getting started', `<p>LEVERINK is a perpetual trading ecosystem: live markets and charts, a watchlist, trader leaderboards and profiles, a referral program and risk tools.</p>
      <ol><li>Open <a href="/markets" data-link>Markets</a> to see live prices for the top 100 perpetual markets.</li>
      <li>Press <b>Connect wallet</b> and sign the free message to create your account.</li>
      <li>Star markets to build your <a href="/watchlist" data-link>Watchlist</a>, and open any market to see its chart.</li></ol>`],
    ['wallet', 'Connecting a wallet', `<ul><li>Any EVM wallet installed in your browser works (for example MetaMask, Rabby, OKX Wallet, Phantom or Rainbow).</li>
      <li>Signing in means signing a text message. It is free, sends no transaction and cannot move funds.</li>
      <li>LEVERINK never sees your private key or seed phrase and will never ask for them.</li>
      <li>You stay signed in on this browser for 7 days, or until you press <b>Disconnect</b>.</li></ul>`],
    ['markets', 'Markets and charts', `<ul><li>The Markets page lists the 100 perpetual markets with the highest 24-hour volume. Prices tick live; a green or red flash marks each move.</li>
      <li>Each market page has a candlestick chart with 1m, 5m, 15m, 1h, 4h and 1d timeframes, plus mark price, volume, open interest, funding and maximum leverage.</li>
      <li>Market data comes from ${esc(FEED.label)}. The status line at the bottom of every page shows whether the feed is live.</li></ul>`],
    ['trading', 'Trading', `<p><b>Placing orders is not switched on yet.</b> A trading site needs an exchange behind it — the system that matches buyers with sellers, holds collateral and settles profit and loss. LEVERINK is not connected to one yet, so the Trade page shows live prices and charts but has no buy or sell buttons.</p>
      <p>Nothing on this site simulates trading, and no balances, fills or positions are shown unless they are real.</p>`],
    ['leaderboard', 'Leaderboard', `<ul><li>Weekly boards start Monday 00:00 UTC, monthly boards on the 1st, and all-time covers every trade.</li>
      <li>Rank by realized PnL, volume, ROI, win rate or number of trades; filter by market or minimum trades.</li>
      <li>Rankings are built only from real LEVERINK trades, so the board stays empty until trading is switched on.</li>
      <li>ROI is shown only when margin is known for every closed trade. Otherwise it reads <code>n/a</code> — it is never estimated.</li></ul>`],
    ['profiles', 'Trader profiles', `<ul><li>Every wallet has a shareable page at <code>/trader/0x…</code> with verified statistics, most-traded markets, badges and history.</li>
      <li>Usernames and avatars are chosen by the owner and marked <span class="tag mute">Self-reported</span>.</li>
      <li>Use <b>Edit profile</b> to hide your profile. Hidden traders keep their rank but show no address or name.</li></ul>`],
    ['watchlist', 'Watchlist', `<ul><li>Press ★ on any market to track it.</li>
      <li>Signed in, your list is saved to your account. Signed out, it is kept in this browser and merged when you connect.</li>
      <li>Markets you open are listed under Recently viewed.</li></ul>`],
    ['referrals', 'Referrals', `<ul><li>Each account has one referral code and link, found under <a href="/rewards" data-link>Rewards</a>.</li>
      <li>A referrer can be set once and cannot be changed. Only trades made afterwards count.</li>
      <li><b>Fee rebates are not active.</b> No reward rate has been set and nothing is payable until a fee-sharing mechanism is live.</li></ul>`],
    ['risk', 'Risk tools', `<ul><li><b>Calculators</b> — liquidation price, position size, margin and PnL. Results are estimates and list their assumptions and the contract specs used.</li>
      <li><b>Risk alerts</b> — near liquidation, high margin use, large unrealized loss and high exposure. Informational only.</li>
      <li><b>Stop-loss / take-profit</b> — settings are saved, but they only execute when the status reads <span class="tag ok">Armed</span>. A <span class="tag warn">Not armed</span> trigger does not protect a position.</li></ul>`],
    ['faq', 'FAQ', `<p><b>Why is the leaderboard empty?</b><br>It only counts real trades made on LEVERINK, and trading is not switched on yet.</p>
      <p><b>Are the prices real?</b><br>Yes. They are live market prices from ${esc(FEED.label)}, not generated by LEVERINK.</p>
      <p><b>Does connecting my wallet cost anything?</b><br>No. You sign a message; no transaction is sent.</p>
      <p><b>Is this financial advice?</b><br>No. Leveraged trading can lose more than you expect. Nothing here is a recommendation.</p>`],
  ];

  function viewDocs() {
    app.innerHTML = `<div class="view"><div class="head"><div><h1>Docs</h1><p>How LEVERINK works.</p></div></div>
      <div class="docsgrid">
        <nav class="panel toc" aria-label="Docs sections">${DOCS.map(([id, title]) => `<a href="#${id}" data-toc="${id}">${esc(title)}</a>`).join('')}</nav>
        <div class="panel docs">${DOCS.map(([id, title, body]) => `<section id="doc-${id}"><h2>${esc(title)}</h2>${body}</section>`).join('')}</div>
      </div></div>`;
    const jump = (id) => { const el = $('#doc-' + id); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    $$('[data-toc]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); history.replaceState({}, '', '/docs#' + a.dataset.toc); jump(a.dataset.toc); }; });
    if (location.hash) jump(location.hash.slice(1));
  }

  // ---------------------------------------------------------------- router
  const ROUTES = [
    [/^\/(?:markets)?$/, viewMarkets, 'markets'],
    [/^\/trade(?:\/([A-Za-z0-9-]{3,24}))?$/, viewTrade, 'trade'],
    [/^\/portfolio$/, viewPortfolio, 'portfolio'],
    [/^\/leaderboard$/, viewLeaderboard, 'leaderboard'],
    [/^\/watchlist$/, viewWatchlist, 'watchlist'],
    [/^\/rewards$/, viewRewards, 'rewards'],
    [/^\/docs$/, viewDocs, 'docs'],
    [/^\/trader\/(0x[0-9a-fA-F]{40})$/, viewTrader, 'leaderboard'],
  ];

  function go(path) {
    if (path !== location.pathname + location.search) history.pushState({}, '', path);
    window.scrollTo(0, 0);
    render();
  }

  async function render() {
    clearInterval(state.timer);
    state.timer = null;
    destroyChart();
    const id = ++state.renderId;
    const alive = () => id === state.renderId;
    const match = ROUTES.map(([re, view, nav]) => ({ m: location.pathname.match(re), view, nav })).find((r) => r.m);
    $$('#nav a[data-nav]').forEach((a) => a.classList.toggle('active', !!match && a.dataset.nav === match.nav));
    if (!match) {
      app.innerHTML = `<div class="view">${panel('Not found', empty('Page not found', 'This page does not exist.') + '<div class="row" style="justify-content:center"><a class="btn" href="/markets" data-link>Go to markets</a></div>')}</div>`;
      return;
    }
    if (!app.firstElementChild) app.innerHTML = '<div class="loading">Loading</div>';
    try {
      await match.view(alive, ...match.m.slice(1));
    } catch (err) {
      if (!alive()) return;
      app.innerHTML = `<div class="view">${panel('Something went wrong', `<p class="note bad">${esc(err.message || 'Unexpected error')}</p><div class="row" style="margin-top:12px"><button id="retry">Try again</button></div>`)}</div>`;
      $('#retry').onclick = render;
    }
    $$('[data-connect]', app).forEach((b) => { b.onclick = openConnect; });
  }

  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-link]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    go(a.getAttribute('href'));
  });
  window.addEventListener('popstate', render);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  // ------------------------------------------------------------------ boot
  const ref = new URLSearchParams(location.search).get('ref');
  if (ref && /^[A-Za-z0-9]{8}$/.test(ref)) store.set('lv_ref', ref.toUpperCase());

  $$('[data-ext]').forEach((a) => { a.href = LINKS[a.dataset.ext]; });
  setFeedStatus('connecting');
  startFeed();
  renderWallet();
  render();
})();
