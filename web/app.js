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
    label: 'live market data',
  };
  const LINKS = { x: 'https://x.com/LeverInkX', github: 'https://github.com/leverink/leverink' };

  // Wallet balances and deposits use native USDC on Ink.
  // Addresses are from Circle's published contract lists (USDC contract
  // addresses, CCTP contract addresses, HyperCore CCTP contracts).
  const INK = {
    name: 'Ink',
    chainId: '0xdef1', // 57073
    rpc: 'https://rpc-gel.inkonchain.com',
    usdc: '0x2D270e6886d130D724215A266106e6832161EAEd', // native USDC (6 decimals)
    messenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d', // CCTP TokenMessengerV2 on Ink
    domain: 21, // CCTP domain of Ink
    // Deposits are burned on Ink and minted to this forwarder contract, which
    // credits the trading account. Both recipient and caller must be this
    // address or the funds cannot be recovered.
    forwarder: '0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757',
    forwarderDomain: 19,
    feeApi: 'https://iris-api.circle.com/v2/burn/USDC/fees/21/19?forward=true&hyperCoreDeposit=true',
    minDeposit: 5, // USDC
    params: {
      chainId: '0xdef1', chainName: 'Ink', rpcUrls: ['https://rpc-gel.inkonchain.com'],
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, blockExplorerUrls: ['https://explorer.inkonchain.com'],
    },
  };
  // Trading approvals and withdrawals are signed against Arbitrum One, and
  // withdrawals arrive there: that is fixed by the exchange.
  const ARBITRUM = {
    name: 'Arbitrum One',
    chainId: '0xa4b1',
    params: {
      chainId: '0xa4b1', chainName: 'Arbitrum One', rpcUrls: ['https://arb1.arbitrum.io/rpc'],
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, blockExplorerUrls: ['https://arbiscan.io'],
    },
  };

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
    return '$' + n.toFixed(2);
  };
  const fmtPct = (n, dp = 2) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(dp) + '%' : '—');
  const numCls = (n) => (!Number.isFinite(n) || n === 0 ? '' : n > 0 ? 'pos' : 'neg');
  const symbolOf = (coin) => coin + '-PERP';
  const coinOf = (symbol) => String(symbol).replace(/-PERP$/, '');

  function toast(message, bad = false) {
    for (const old of $$('#toast .toast')) if (old.textContent === message) old.remove();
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
    subs: new Map(),      // live subscriptions (candles, order book, trades)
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
        idx: i,
        szDecimals: Number(u.szDecimals) || 0,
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
    el.className = 'feed ' + status;
    el.textContent = { live: 'Live market data', connecting: 'Connecting to market data…', reconnecting: 'Reconnecting…', down: 'Market data unavailable' }[status];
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
      } else if (m.data) {
        const d = m.data;
        let key = null;
        if (m.channel === 'candle') key = 'candle|' + d.s + '|' + d.i;
        else if (m.channel === 'l2Book') key = 'l2Book|' + d.coin;
        else if (m.channel === 'trades' && d.length) key = 'trades|' + d[0].coin;
        const s = key && feed.subs.get(key);
        if (s) s.cb(d);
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

  function subscribe(sub, key, cb) {
    feed.subs.set(key, { sub, cb });
    wsSend({ method: 'subscribe', subscription: sub });
    return key;
  }
  function unsubscribe(key) {
    const s = feed.subs.get(key);
    if (!s) return;
    feed.subs.delete(key);
    wsSend({ method: 'unsubscribe', subscription: s.sub });
  }
  const subscribeCandle = (coin, interval, cb) => subscribe({ type: 'candle', coin, interval }, 'candle|' + coin + '|' + interval, cb);
  const unsubscribeCandle = unsubscribe;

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

  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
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
      layout: { background: { color: cssVar('--deep') }, textColor: cssVar('--dim'), fontFamily: 'VT323, "Courier New", monospace', fontSize: 16 },
      grid: { vertLines: { color: cssVar('--row') }, horzLines: { color: cssVar('--row') } },
      rightPriceScale: { borderColor: cssVar('--line') },
      timeScale: { borderColor: cssVar('--line'), timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    const candles = chart.addCandlestickSeries({
      upColor: cssVar('--pos'), downColor: cssVar('--neg'), borderUpColor: cssVar('--pos'), borderDownColor: cssVar('--neg'),
      wickUpColor: cssVar('--pos'), wickDownColor: cssVar('--neg'),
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
        <button id="signout">Disconnect</button>`;
      el.append(menu);
      $('#signout').onclick = () => signOut(false);
    };
  }
  document.addEventListener('click', () => { const m = $('#wallet .menu'); if (m) m.remove(); });

  const TERMS_VERSION = '2026-12-28';
  function openConnect() {
    if (store.get('lv_terms', null) === TERMS_VERSION) { openWalletList(); return; }
    const dlg = modal(`<h2>Terms of Use and Privacy</h2>
      <p class="dim">To continue, review and accept the following:</p>
      <label class="check" style="margin:12px 0;align-items:flex-start"><input type="checkbox" id="t1"><span>I have read and agree to the <a href="/terms" target="_blank" rel="noopener">Terms of Use</a> and <a href="/terms#privacy" target="_blank" rel="noopener">Privacy Notice</a>.</span></label>
      <label class="check" style="margin:12px 0;align-items:flex-start"><input type="checkbox" id="t2"><span>I understand this site stores a sign-in token and my preferences in this browser, and that trading with leverage can lose money.</span></label>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" data-close>Decline</button><button id="taccept" disabled>Accept</button></div>`);
    const sync = () => { $('#taccept', dlg).disabled = !($('#t1', dlg).checked && $('#t2', dlg).checked); };
    $('#t1', dlg).onchange = sync;
    $('#t2', dlg).onchange = sync;
    $('#taccept', dlg).onclick = () => { store.set('lv_terms', TERMS_VERSION); openWalletList(); };
  }

  function openWalletList() {
    const installed = wallets();
    const isTouch = window.matchMedia('(pointer: coarse)').matches;
    const have = installed.map((w) => w.info.name.toLowerCase());
    const others = POPULAR_WALLETS.filter(([name]) => !have.some((h) => h.includes(name.toLowerCase().split(' ')[0])));
    const dlg = modal(`<div class="wallets">
        <div class="wl">
          <h2>Connect a wallet</h2>
          <h3>Installed</h3>
          ${installed.length
            ? installed.map((w, i) => `<button class="witem" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : '<i class="wdot"></i>'}<span>${esc(w.info.name)}</span></button>`).join('')
            : `<p class="dim">No wallet found in this browser.</p>${isTouch ? `<p class="note">On a phone, open this site inside your wallet app's own browser (for example MetaMask, OKX Wallet, Rabby or Phantom), then press Connect wallet there.</p><a class="witem" href="https://metamask.app.link/dapp/${esc(location.host + location.pathname)}"><i class="wdot"></i><span>Open in MetaMask app</span></a>` : ''}`}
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
      const w = installed[Number(btn.dataset.wallet)];
      btn.onclick = () => signIn(w.provider, btn, w.info);
    });
  }

  async function signIn(provider, btn, info) {
    btn.disabled = true;
    try {
      const accounts = await provider.request({ method: 'eth_requestAccounts' });
      const address = accounts && accounts[0];
      if (!address) throw new Error('The wallet returned no account');
      await switchToInk(provider);
      const challenge = await api('POST', '/v1/auth/challenge', { address });
      const hex = '0x' + [...new TextEncoder().encode(challenge.message)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const signature = await provider.request({ method: 'personal_sign', params: [hex, address] });
      const session = await api('POST', '/v1/auth/verify', { address, signature, message: challenge.message, ticket: challenge.ticket || '' });
      state.token = session.token;
      state.address = session.address;
      store.set('lv_token', state.token);
      store.set('lv_addr', state.address);
      store.set('lv_wallet', (info && (info.rdns || info.name)) || null);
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
    if (!expired && state.address) store.del('lv_agent_' + state.address);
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

  // ------------------------------------------------- wallet balances (read-only)
  // The provider of the wallet used to sign in, if it is still available.
  function currentProvider() {
    const id = store.get('lv_wallet', null);
    const hit = state.providers.find((p) => (p.info.rdns || p.info.name) === id);
    return hit ? hit.provider : window.ethereum || null;
  }
  async function arbRpc(method, params) {
    const res = await fetch(INK.rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await res.json();
    if (!res.ok || j.error || typeof j.result !== 'string') throw new Error('rpc');
    return j.result;
  }
  // Public RPC first (with one retry), then the user's own wallet if it is on Ink.
  async function arbCall(method, params) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await arbRpc(method, params); } catch { await new Promise((r) => setTimeout(r, 700)); }
    }
    const provider = currentProvider();
    if (provider) {
      const chain = await provider.request({ method: 'eth_chainId' });
      if (String(chain).toLowerCase() === INK.chainId) return provider.request({ method, params });
    }
    throw new Error('Wallet balance lookup failed');
  }
  // Formats a hex integer with `decimals` as a decimal string, without floats.
  function unitsFromHex(hex, decimals, show) {
    const v = BigInt(hex === '0x' ? '0x0' : hex);
    const base = 10n ** BigInt(decimals);
    const frac = (v % base).toString().padStart(decimals, '0').slice(0, show);
    return (v / base).toString() + (show ? '.' + frac : '');
  }
  const walletCache = { address: null, at: 0, value: null };
  async function loadWallet(address) {
    if (walletCache.address === address && Date.now() - walletCache.at < 20000) return walletCache.value;
    const padded = '0x70a08231' + '0'.repeat(24) + address.slice(2).toLowerCase(); // balanceOf(address)
    const [usdc, eth] = await Promise.all([
      arbCall('eth_call', [{ to: INK.usdc, data: padded }, 'latest']),
      arbCall('eth_getBalance', [address, 'latest']),
    ]);
    const value = { usdc: unitsFromHex(usdc, 6, 2), eth: unitsFromHex(eth, 18, 5) };
    Object.assign(walletCache, { address, at: Date.now(), value });
    return value;
  }
  // Asks the wallet to move to a network. Never blocks sign-in if refused.
  async function switchTo(provider, chain) {
    try {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain.chainId }] });
    } catch (err) {
      if (err && err.code === 4902) {
        try { await provider.request({ method: 'wallet_addEthereumChain', params: [chain.params] }); } catch { /* declined */ }
      }
    }
  }
  const switchToInk = (provider) => switchTo(provider, INK);
  const switchToArbitrum = (provider) => switchTo(provider, ARBITRUM);

  // ---------------------------------------------------------------- deposit
  // Converts "7.71" to integer USDC units (6 decimals) without floats.
  function usdcUnits(text) {
    const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(text).trim());
    if (!m) throw new Error('Enter an amount like 7.5');
    return BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0') || '0');
  }
  const word = (hex) => String(hex).replace(/^0x/, '').toLowerCase().padStart(64, '0');
  // Bridge fee for an Ink deposit, quoted live by Circle. Returns the most the
  // bridge may deduct (in USDC units) and the finality level to request.
  async function depositQuote(units) {
    let rows;
    try {
      const res = await fetch(INK.feeApi);
      rows = await res.json();
      if (!res.ok || !Array.isArray(rows) || !rows.length) throw new Error('quote');
    } catch { throw new Error('Could not get the bridge fee right now. Nothing was sent. Try again in a minute.'); }
    const row = rows.find((r) => r.finalityThreshold === 1000) || rows.find((r) => r.finalityThreshold === 2000) || rows[0];
    const fwd = row.forwardFee && (row.forwardFee.high ?? row.forwardFee.med);
    const bps = Number(row.minimumFee);
    if (!Number.isFinite(Number(fwd)) || !Number.isFinite(bps) || bps < 0 || bps > 100) throw new Error('The bridge fee quote looked wrong. Nothing was sent.');
    // protocol fee: bps of the amount (bps may be fractional), plus a 20% buffer
    const protocol = (units * BigInt(Math.ceil(bps * 100)) + 999999n) / 1000000n;
    const maxFee = BigInt(Math.ceil(Number(fwd))) + (protocol * 12n + 9n) / 10n;
    return { maxFee, threshold: row.finalityThreshold === 2000 ? 2000 : 1000 };
  }
  // Call data for TokenMessengerV2.depositForBurnWithHook: burns USDC on Ink
  // and tells the forwarder to credit `recipient`'s perps trading balance.
  function depositCallData(units, recipient, maxFee, threshold) {
    const fwd = word(INK.forwarder);
    // hook: "cctp-forward" padded to 24 bytes, version 0, length 24, recipient (20 bytes), dex 0 = perps
    const hook = '636374702d666f72776172640000000000000000000000000000000000000018' + recipient.replace(/^0x/, '').toLowerCase() + '00000000';
    return '0x779b432d' + word(units.toString(16)) + word(INK.forwarderDomain.toString(16)) + fwd + word(INK.usdc) + fwd
      + word(maxFee.toString(16)) + word(threshold.toString(16)) + word('100') + word((hook.length / 2).toString(16)) + hook.padEnd(128, '0');
  }
  async function waitForReceipt(hash) {
    for (let i = 0; i < 45; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const res = await fetch(INK.rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }) });
        const j = await res.json();
        if (j.result) { if (j.result.status === '0x1') return; throw new Error('failed'); }
      } catch (e) { if (e.message === 'failed') throw new Error('The approval transaction failed. Nothing was deposited.'); }
    }
    throw new Error('The approval is taking too long to confirm. Nothing was deposited. Try again shortly.');
  }
  // Deposits USDC from the user's wallet on Ink into their trading account.
  // The user confirms an approval (only when needed, for the exact amount) and
  // then the deposit itself.
  async function sendDeposit(amountText, onStep = () => {}) {
    const provider = currentProvider();
    if (!provider) throw new Error('Wallet not found. Disconnect and connect your wallet again.');
    const units = usdcUnits(amountText);
    if (units < BigInt(INK.minDeposit) * 1000000n) throw new Error(`The minimum deposit is ${INK.minDeposit} USDC.`);
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    if (!accounts || String(accounts[0]).toLowerCase() !== state.address) throw new Error('Switch your wallet to the account you signed in with.');
    await switchToInk(provider);
    const chain = await provider.request({ method: 'eth_chainId' });
    if (String(chain).toLowerCase() !== INK.chainId) throw new Error('Switch your wallet to the Ink network, then try again.');
    walletCache.at = 0;
    const wallet = await loadWallet(state.address);
    if (units > usdcUnits(wallet.usdc)) throw new Error(`Your wallet holds ${wallet.usdc} USDC on Ink.`);
    if (Number(wallet.eth) <= 0) throw new Error('Your wallet has no ETH on Ink to pay the network fee. Add a small amount of ETH on Ink (a few cents is enough), then try again.');
    const quote = await depositQuote(units);
    if (quote.maxFee * 2n >= units) throw new Error('The bridge fee is too large compared with this amount. Deposit more.');
    const allowance = BigInt(await arbCall('eth_call', [{ to: INK.usdc, data: '0xdd62ed3e' + word(state.address) + word(INK.messenger) }, 'latest']));
    if (allowance < units) {
      onStep('Step 1 of 2: approve USDC in your wallet');
      const approval = await provider.request({ method: 'eth_sendTransaction', params: [{ from: accounts[0], to: INK.usdc, data: '0x095ea7b3' + word(INK.messenger) + word(units.toString(16)), value: '0x0' }] });
      onStep('Waiting for the approval to confirm');
      await waitForReceipt(approval);
    }
    onStep('Confirm the deposit in your wallet');
    const data = depositCallData(units, state.address, quote.maxFee, quote.threshold);
    const hash = await provider.request({ method: 'eth_sendTransaction', params: [{ from: accounts[0], to: INK.messenger, data, value: '0x0' }] });
    walletCache.at = 0;
    return hash;
  }

  function openDeposit(walletUsdc, onDone) {
    const max = (Math.floor((Number(walletUsdc) || 0) * 100) / 100).toFixed(2);
    const dlg = modal(`<h2>Deposit USDC</h2>
      <p>Move USDC from your wallet on Ink into your trading account. You confirm it in your wallet.</p>
      <p class="kv"><span>In your wallet (Ink)</span><b>$${esc(max)}</b></p>
      ${Number(max) < INK.minDeposit ? `<p class="note bad">Your wallet holds less than the ${INK.minDeposit} USDC minimum on Ink. Send USDC to your wallet on the Ink network first.</p>` : ''}
      <label>Amount (USDC) <button type="button" class="ghost small" id="d-max">Max ${esc(max)}</button><input id="d-amt" inputmode="decimal" value="${esc(max)}" autocomplete="off"></label>
      <div class="note warn"><ul>
        <li>Minimum ${INK.minDeposit} USDC.</li>
        <li>Needs a little ETH on Ink for the network fee.</li>
        <li>A small bridge fee is deducted from the amount<span id="d-fee"></span>.</li>
        <li>The first deposit asks for two confirmations: an approval, then the deposit.</li>
        <li>It usually arrives within a few minutes.</li></ul></div>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" data-close>Cancel</button><button id="d-go">Deposit</button></div>`);
    $('#d-max', dlg).onclick = () => { $('#d-amt', dlg).value = max; };
    depositQuote(1000000n).then((q) => { const el = $('#d-fee', dlg); if (el) el.textContent = ` (about $${(Number(q.maxFee) / 1e6).toFixed(2)} right now)`; }).catch(() => {});
    $('#d-go', dlg).onclick = async () => {
      const btn = $('#d-go', dlg);
      btn.disabled = true; btn.textContent = 'Confirm in wallet…';
      try {
        await sendDeposit($('#d-amt', dlg).value.replace(/,/g, ''), (step) => { btn.textContent = step; });
        closeModal();
        toast('Deposit sent. Your trading balance updates when it arrives, usually within a few minutes.');
        if (onDone) onDone();
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Deposit';
        toast(err && err.code === 4001 ? 'Request rejected in wallet' : (err && err.message) || 'Deposit failed', true);
      }
    };
  }

  // --------------------------------------------------------------- withdraw
  function openWithdraw(available, onDone) {
    const lib = window.LVTrade;
    const max = (Math.floor((Number(available) || 0) * 100) / 100).toFixed(2);
    let net = 'ink';
    const dlg = modal(`<h2>Withdraw USDC</h2>
      <p>Move USDC from your trading account back to your own wallet. You sign one free message; no network fee is needed.</p>
      <label>Send to network</label>
      <div class="seg" style="margin:4px 0 12px"><button type="button" class="on" data-net="ink">Ink</button><button type="button" data-net="arb">Arbitrum One</button></div>
      <p class="kv"><span>Available to withdraw</span><b>$${esc(max)}</b></p>
      <label>Amount (USDC) <button type="button" class="ghost small" id="w-max">Max ${esc(max)}</button><input id="w-amt" inputmode="decimal" value="${esc(max)}" autocomplete="off"></label>
      <p class="kv" style="margin-top:10px"><span>Goes to</span><b class="mono">${esc(short(state.address))} (your wallet) on <span id="w-net">Ink</span></b></p>
      <div class="note warn"><ul>
        <li id="w-fee"></li>
        <li>It usually arrives in a few minutes.</li>
        <li>Only money not tied up in open positions can be withdrawn.</li></ul></div>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" data-close>Cancel</button><button id="w-go">Withdraw</button></div>`);
    const MIN = { ink: 2, arb: 1 }; // must be more than the fees, or the transfer cannot complete
    const paintNet = () => {
      $$('[data-net]', dlg).forEach((b) => b.classList.toggle('on', b.dataset.net === net));
      $('#w-net', dlg).textContent = net === 'ink' ? 'Ink' : 'Arbitrum One';
      $('#w-fee', dlg).textContent = net === 'ink'
        ? `A bridge fee is deducted from the amount. A wallet's first withdrawal also has a one-time 1 USDC fee. Withdraw more than ${MIN.ink} USDC.`
        : 'The exchange deducts its withdrawal fee (about 1 USDC) from the amount.';
    };
    $$('[data-net]', dlg).forEach((b) => { b.onclick = () => { net = b.dataset.net; paintNet(); }; });
    paintNet();
    $('#w-max', dlg).onclick = () => { $('#w-amt', dlg).value = max; };
    $('#w-go', dlg).onclick = async () => {
      const btn = $('#w-go', dlg);
      try {
        if (!lib) throw new Error('The trading module did not load. Reload the page.');
        const text = $('#w-amt', dlg).value.trim().replace(/,/g, '');
        const units = usdcUnits(text);
        if (units <= BigInt(MIN[net]) * 1000000n) throw new Error(`Enter more than ${MIN[net]} USDC, to cover the fees.`);
        if (units > usdcUnits(max)) throw new Error(`You can withdraw up to ${max} USDC.`);
        const provider = currentProvider();
        if (!provider) throw new Error('Wallet not found. Disconnect and connect your wallet again.');
        const accounts = await provider.request({ method: 'eth_requestAccounts' });
        if (!accounts || String(accounts[0]).toLowerCase() !== state.address) throw new Error('Switch your wallet to the account you signed in with.');
        await switchToArbitrum(provider); // the exchange's withdrawal message is signed against Arbitrum One
        btn.disabled = true; btn.textContent = 'Sign in wallet…';
        if (net === 'ink') await lib.withdrawToChain(provider, state.address, String(Number(text)), INK.domain);
        else await lib.withdraw(provider, state.address, text);
        switchToInk(provider); // back to the network the site reads balances on
        closeModal();
        walletCache.at = 0;
        toast(`Withdrawal requested. It usually reaches your wallet on ${net === 'ink' ? 'Ink' : 'Arbitrum One'} in a few minutes.`);
        if (onDone) onDone();
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Withdraw';
        toast(err && err.code === 4001 ? 'Request rejected in wallet' : (err && err.message) || 'Withdrawal failed', true);
      }
    };
  }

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

  // ---- order book and recent trades (public market data, read-only)
  let bookCtl = null;
  function destroyBook() { if (bookCtl) { bookCtl.dispose(); bookCtl = null; } }
  const fmtSz = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: n >= 1000 ? 0 : n >= 1 ? 2 : 5 }) : '—');

  function bookHtml(book) {
    if (!book || !book.levels) return '<div class="loading">Loading order book</div>';
    const N = 11;
    const side = (levels) => {
      let total = 0;
      return (levels || []).slice(0, N).map((l) => { total += Number(l.sz); return { px: l.px, sz: Number(l.sz), total }; });
    };
    const bids = side(book.levels[0]);
    const asks = side(book.levels[1]);
    const max = Math.max(bids.length ? bids[bids.length - 1].total : 0, asks.length ? asks[asks.length - 1].total : 0) || 1;
    const row = (l, cls) => `<button class="brow ${cls}" data-setpx="${esc(l.px)}" style="--d:${((l.total / max) * 100).toFixed(1)}%"><span class="${cls === 'ask' ? 'neg' : 'pos'}">${esc(l.px)}</span><span>${fmtSz(l.sz)}</span><span>${fmtSz(l.total)}</span></button>`;
    let spread = '';
    if (bids.length && asks.length) {
      const b = Number(bids[0].px), a = Number(asks[0].px);
      spread = `<div class="bspread"><span>Spread</span><span>${fmtPx(a - b) === '—' ? '0' : (a - b).toPrecision(3)}</span><span>${(((a - b) / ((a + b) / 2)) * 100).toFixed(3)}%</span></div>`;
    }
    return `<div class="bhead"><span>Price</span><span>Size</span><span>Total</span></div>
      ${asks.slice().reverse().map((l) => row(l, 'ask')).join('')}${spread}${bids.map((l) => row(l, 'bid')).join('')}`;
  }

  function tradesHtml(trades) {
    if (!trades.length) return '<div class="loading">Waiting for trades</div>';
    return `<div class="bhead"><span>Price</span><span>Size</span><span>Time</span></div>` + trades.map((t) =>
      `<div class="brow"><span class="${t.side === 'B' ? 'pos' : 'neg'}">${esc(t.px)}</span><span>${fmtSz(Number(t.sz))}</span><span class="dim">${new Date(t.time).toLocaleTimeString()}</span></div>`).join('');
  }

  function mountBook(coin, onPrice) {
    destroyBook();
    const el = $('#book');
    let book = null, trades = [], dirty = true, tab = 'book';
    const addTrades = (list) => {
      const seen = new Set(trades.map((t) => t.tid));
      trades = (list || []).filter((t) => !seen.has(t.tid)).concat(trades).sort((a, b) => b.time - a.time).slice(0, 40);
      dirty = true;
    };
    const k1 = subscribe({ type: 'l2Book', coin: coin.name }, 'l2Book|' + coin.name, (d) => { book = d; dirty = true; });
    const k2 = subscribe({ type: 'trades', coin: coin.name }, 'trades|' + coin.name, addTrades);
    feedPost({ type: 'l2Book', coin: coin.name }).then((d) => { if (!book) { book = d; dirty = true; } }).catch(() => {});
    feedPost({ type: 'recentTrades', coin: coin.name }).then(addTrades).catch(() => {});
    const draw = () => {
      if (!dirty || !el.isConnected) return;
      dirty = false;
      el.innerHTML = tab === 'book' ? bookHtml(book) : tradesHtml(trades);
    };
    const timer = setInterval(draw, 250);
    el.onclick = (e) => { const b = e.target.closest('[data-setpx]'); if (b) onPrice(b.dataset.setpx); };
    $$('[data-bt]').forEach((b) => {
      b.onclick = () => { tab = b.dataset.bt; dirty = true; $$('[data-bt]').forEach((x) => x.classList.toggle('on', x === b)); draw(); };
    });
    draw();
    bookCtl = { dispose() { clearInterval(timer); unsubscribe(k1); unsubscribe(k2); } };
  }

  // ---- the connected wallet's trading account (public, read-only lookups)
  async function loadAccount(address) {
    const [perp, spot, orders, fills] = await Promise.all([
      feedPost({ type: 'clearinghouseState', user: address }),
      feedPost({ type: 'spotClearinghouseState', user: address }).catch(() => null),
      feedPost({ type: 'frontendOpenOrders', user: address }).catch(() => feedPost({ type: 'openOrders', user: address }).catch(() => [])),
      feedPost({ type: 'userFills', user: address }).catch(() => []),
    ]);
    return { perp: perp || {}, spot: spot || {}, orders: Array.isArray(orders) ? orders : [], fills: Array.isArray(fills) ? fills : [] };
  }
  const usd = (v, dp = 2) => (v === undefined || v === null || v === '' ? '—' : '$' + num(v, dp));

  // Take-profit / stop-loss orders currently attached to a coin's position.
  const tpslOrders = (acct, coin) => acct.orders.filter((o) => o.coin === coin && o.isTrigger && o.reduceOnly);
  const isTp = (o) => /take profit/i.test(o.orderType || '');
  function tpslText(acct, coin) {
    const list = tpslOrders(acct, coin);
    const tp = list.find(isTp), sl = list.find((o) => !isTp(o));
    return `${tp ? esc(tp.triggerPx) : '—'} / ${sl ? esc(sl.triggerPx) : '—'}`;
  }

  function positionsTable(acct, actions = false) {
    const rows = (acct.perp.assetPositions || []).map((ap) => ap.position).filter((p) => p && Number(p.szi) !== 0).map((p) => {
      const long = Number(p.szi) > 0;
      const c = feed.map.get(p.coin);
      return `<tr><td class="l"><a href="/trade/${esc(symbolOf(p.coin))}" data-link>${esc(p.coin)}<span class="dim">-PERP</span></a></td>
        <td class="${long ? 'pos' : 'neg'}">${long ? 'Long' : 'Short'}${p.leverage && p.leverage.value ? ' ' + esc(p.leverage.value) + 'x' : ''}</td>
        <td>${num(String(p.szi).replace('-', ''), 4)}</td><td>${usd(p.positionValue)}</td><td>${num(p.entryPx, priceDp(p.entryPx))}</td>
        <td>${c ? `<span data-px="${esc(p.coin)}">${fmtPx(c.price)}</span>` : '—'}</td>
        <td>${signed(p.unrealizedPnl, 2)}${p.returnOnEquity !== undefined ? ' <span class="dim">(' + (Number(p.returnOnEquity) * 100).toFixed(1) + '%)</span>' : ''}</td>
        <td>${p.liquidationPx ? num(p.liquidationPx, priceDp(p.liquidationPx)) : '<span class="dim" title="Your account balance covers this whole position, so there is no price at which it would be liquidated right now.">None</span>'}</td><td>${usd(p.marginUsed)}</td>
        <td>${tpslText(acct, p.coin)}</td>
        <td>${actions ? `<button class="ghost small" data-tpsl="${esc(p.coin)}">TP/SL</button> <button class="ghost small" data-closep="${esc(p.coin)}">Close</button>` : ''}</td></tr>`;
    }).join('');
    return rows ? table(['<Market', 'Side', 'Size', 'Value', 'Entry', 'Price', 'Unrealized PnL', 'Liq. price', 'Margin', 'TP / SL', ''], rows) : empty('No open positions', 'You have no open positions.');
  }

  function ordersTable(acct, actions = false) {
    const rows = acct.orders.map((o) => {
      const kind = o.isTrigger ? (o.orderType || 'Trigger') : 'Limit';
      return `<tr><td class="l">${esc(when(o.timestamp))}</td><td>${esc(o.coin)}<span class="dim">-PERP</span></td><td>${esc(kind)}${o.reduceOnly ? ' <span class="tag mute">Reduce</span>' : ''}</td>
      <td class="${o.side === 'B' ? 'pos' : 'neg'}">${o.side === 'B' ? 'Buy' : 'Sell'}</td><td>${esc(o.isTrigger && o.triggerPx ? o.triggerPx : o.limitPx)}</td><td>${esc(o.sz)}</td>
      <td>${actions ? `<button class="ghost small" data-cancelo="${esc(o.oid)}" data-coin="${esc(o.coin)}">Cancel</button>` : ''}</td></tr>`;
    }).join('');
    return rows ? table(['<Placed', 'Market', 'Type', 'Side', 'Price', 'Size', ''], rows) : empty('No open orders', 'You have no resting orders.');
  }

  function fillsTable(acct) {
    const rows = acct.fills.slice(0, 50).map((f) => `<tr><td class="l">${esc(when(f.time))}</td><td>${esc(f.coin)}</td>
      <td class="${f.side === 'B' ? 'pos' : 'neg'}">${esc(f.dir || (f.side === 'B' ? 'Buy' : 'Sell'))}</td><td>${esc(f.px)}</td><td>${esc(f.sz)}</td>
      <td>${num(f.fee, 4)}</td><td>${f.closedPnl !== undefined && !isZero(f.closedPnl) ? signed(f.closedPnl, 2) : '<span class="dim">—</span>'}</td></tr>`).join('');
    return rows ? table(['<Time', 'Market', 'Side', 'Price', 'Size', 'Fee', 'Closed PnL'], rows) : empty('No trades yet', 'Your fills appear here.');
  }

  // ---- trading key ("agent"): created in this browser, approved once by the
  // account owner's wallet. It can place and cancel orders, never withdraw.
  const agentStoreKey = () => 'lv_agent_' + state.address;
  const agentKey = () => (state.address ? store.get(agentStoreKey(), null) : null);
  const tradingLib = () => window.LVTrade || null;

  // ---- site fee. LEVERINK adds its own fee to each order through the
  // exchange's builder-fee system. The exchange only pays it while the fee
  // wallet holds at least 100 USDC in its trading account; until then orders
  // are sent without it, so trading never breaks.
  const BUILDER = {
    address: '0xc6569718f96fe08bc6c88841c9682af8debd392e',
    fee: 30, // in tenths of a basis point: 30 = 0.03% of the order's value (the exchange's cap is 100 = 0.1%)
  };
  const builderRate = () => (BUILDER.fee / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') + '%';
  const builder = { user: null, active: false, approved: false };
  async function loadBuilder() {
    const user = state.address;
    if (!user) return;
    try {
      const [acct, max] = await Promise.all([
        feedPost({ type: 'clearinghouseState', user: BUILDER.address }),
        feedPost({ type: 'maxBuilderFee', user, builder: BUILDER.address }),
      ]);
      const active = Number(acct && acct.marginSummary && acct.marginSummary.accountValue) >= 100;
      Object.assign(builder, { user, active, approved: Number(max) >= BUILDER.fee });
    } catch { Object.assign(builder, { user, active: false, approved: false }); } // cannot check: send orders without the fee
  }
  const feeLive = () => builder.user === state.address && builder.active;
  const feeNeedsApproval = () => feeLive() && !builder.approved;
  // Every order goes through here so the fee is attached the same way everywhere.
  function sendOrder(lib, params) {
    const withFee = feeLive() && builder.approved ? { ...params, builder: { b: BUILDER.address, f: BUILDER.fee } } : params;
    return lib.order(agentKey(), withFee);
  }

  async function agentStillApproved() {
    const key = agentKey();
    if (!key || !tradingLib()) return false;
    try {
      const list = await feedPost({ type: 'extraAgents', user: state.address });
      const mine = tradingLib().agentAddress(key).toLowerCase();
      return Array.isArray(list) ? list.some((a) => String(a.address).toLowerCase() === mine) : true;
    } catch { return true; } // cannot check right now: let the exchange decide on the next order
  }

  async function enableTrading(needKey = true) {
    const lib = tradingLib();
    const provider = currentProvider();
    if (!lib) throw new Error('The trading module did not load. Reload the page.');
    if (!provider) throw new Error('Wallet not found. Disconnect and connect your wallet again.');
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    if (!accounts || String(accounts[0]).toLowerCase() !== state.address) throw new Error('Switch your wallet to the account you signed in with.');
    await switchToArbitrum(provider);
    if (needKey) {
      const agent = lib.newAgent();
      await lib.approveAgent(provider, state.address, agent.address);
      store.set(agentStoreKey(), agent.privateKey);
    }
    if (feeNeedsApproval()) {
      await lib.approveBuilderFee(provider, state.address, BUILDER.address, builderRate());
      builder.approved = true;
    }
  }

  // Reads the first order status the exchange returned; throws on a rejection.
  function orderOutcome(res) {
    const statuses = res && res.response && res.response.data && res.response.data.statuses;
    const first = Array.isArray(statuses) ? statuses[0] : null;
    if (first && first.error) throw new Error(first.error);
    if (first && first.filled) return `Filled ${first.filled.totalSz} at ${first.filled.avgPx}`;
    if (first && first.resting) return 'Order placed';
    return 'Order sent';
  }
  const tradeError = (err) => {
    const msg = (err && err.message) || 'Order failed';
    if (/api wallet|agent|does not exist/i.test(msg) && agentKey()) { store.del(agentStoreKey()); return 'Trading needs to be enabled again. ' + msg; }
    if (err && err.code === 4001) return 'Request rejected in wallet';
    return msg;
  };

  async function viewTrade(alive, symbolArg) {
    await feed.ready;
    if (!alive()) return;
    if (!feed.coins.length) { app.innerHTML = `<div class="view"><div class="head"><div><h1>Trade</h1></div></div>${feedDown()}</div>`; return; }
    const coin = symbolArg ? feed.map.get(coinOf(symbolArg)) : feed.coins[0];
    if (!coin) { app.innerHTML = `<div class="view">${panel('Trade', empty('Unknown market', symbolArg + ' is not listed.') + '<div class="row" style="justify-content:center"><a class="btn" href="/markets" data-link>See all markets</a></div>')}</div>`; return; }
    recordView(coin.symbol);
    const n = esc(coin.name);
    const maxLev = Number(coin.maxLeverage) || 1;
    let tf = store.get('lv_tf', '15m');
    if (!TIMEFRAMES.some((t) => t[0] === tf)) tf = '15m';
    app.innerHTML = `<div class="view">
      <div class="tradehead panel">
        <label class="mktpick"><select id="mkt" aria-label="Market">${feed.coins.concat(coin.rank > 100 ? [coin] : []).map((c) => `<option value="${esc(c.symbol)}"${c.name === coin.name ? ' selected' : ''}>${esc(c.name)}-PERP</option>`).join('')}</select></label>
        <div class="bigpx"><span class="px" data-px="${n}">${fmtPx(coin.price)}</span> <span data-chg="${n}"></span></div>
        <div class="tstat"><small>Mark</small><span data-stat="mark:${n}"></span></div>
        <div class="tstat"><small>24h volume</small><span data-stat="vol:${n}"></span></div>
        <div class="tstat"><small>Open interest</small><span data-stat="oi:${n}"></span></div>
        <div class="tstat"><small>Funding / 1h</small><span data-stat="fund:${n}"></span></div>
      </div>
      <div class="tradegrid">
        <section class="panel chartbox"><div class="tabs" id="tfs">${TIMEFRAMES.map(([k]) => `<button class="ghost small${k === tf ? ' on' : ''}" data-tf="${k}">${k}</button>`).join('')}</div>
          <div id="chart"><div class="loading">Loading chart</div></div>
          <p class="dim chartnote">Local time. Chart by <a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer">TradingView Lightweight Charts</a>.</p></section>
        <section class="panel bookbox"><div class="tabs"><button class="ghost small on" data-bt="book">Order book</button><button class="ghost small" data-bt="trades">Trades</button></div>
          <div id="book"></div></section>
        <section class="panel order" id="order">
          <div class="seg"><button class="buy on" data-side="buy">Buy / Long</button><button class="sell" data-side="sell">Sell / Short</button></div>
          <div class="tabs"><button class="ghost small on" data-ot="market">Market</button><button class="ghost small" data-ot="limit">Limit</button></div>
          <div class="kv"><span>Available to trade</span><b id="o-avail">—</b></div>
          <div class="kv"><span>In wallet <small class="dim">(USDC, Ink)</small></span><b id="o-wallet">—</b></div>
          <div class="seg funds" id="o-funds" hidden><button type="button" class="ghost" id="o-dep">Deposit</button><button type="button" class="ghost" id="o-wd">Withdraw</button></div>
          <div class="kv"><span>Current position</span><b id="o-pos">—</b></div>
          <label>Leverage <b id="o-levtxt"></b><input type="range" id="o-lev" min="1" max="${maxLev}" step="1"></label>
          <label id="o-pricewrap" hidden>Limit price (USD)<input id="o-price" inputmode="decimal" placeholder="0.00" autocomplete="off"></label>
          <label>Size (${n}) <button type="button" class="ghost small" id="o-max">Max</button><button type="button" class="ghost small" id="o-min">Min</button><input id="o-size" inputmode="decimal" placeholder="0.00" autocomplete="off"></label>
          <div class="form two"><label>Take profit at<input id="o-tp" inputmode="decimal" placeholder="price" autocomplete="off"></label>
            <label>Stop loss at<input id="o-sl" inputmode="decimal" placeholder="price" autocomplete="off"></label></div>
          <label class="check"><input type="checkbox" id="o-reduce">Reduce only (close, never open)</label>
          <div class="kv"><span>Position size</span><b id="o-value">—</b></div>
          <div class="kv"><span>You put up (margin)</span><b id="o-margin">—</b></div>
          <button id="o-submit"></button>
          <p class="note" id="o-note"></p>
        </section>
      </div>
      <section class="panel" id="acct"><div class="tabs"><button class="ghost small on" data-at="pos">Positions</button><button class="ghost small" data-at="ord">Open orders</button><button class="ghost small" data-at="fill">Trade history</button></div>
        <div id="acctbody">${state.token ? '<div class="loading">Loading account</div>' : needWallet('see your positions and orders')}</div></section>
    </div>`;
    paintLive();

    // ---------------------------------------------------------- order ticket
    const ticket = {
      side: 'buy', type: 'market', trading: 0, wallet: 0, acct: null, approved: !!agentKey(), busy: false,
      lev: Math.min(maxLev, Math.max(1, Number(store.get('lv_lev_' + coin.name, Math.min(maxLev, 3))) || 1)),
    };
    const submit = $('#o-submit');
    const val = (id) => $(id).value.trim().replace(/,/g, '');
    const position = () => ((ticket.acct && ticket.acct.perp.assetPositions) || []).map((a) => a.position).find((p) => p && p.coin === coin.name && Number(p.szi) !== 0);
    const canDeposit = () => ticket.wallet >= INK.minDeposit;
    const mode = () => (!state.token ? 'connect' : !(ticket.trading > 0) && !position() ? (canDeposit() ? 'deposit' : 'empty') : !ticket.approved || feeNeedsApproval() ? 'enable' : 'trade');
    const refPrice = () => (ticket.type === 'limit' ? Number(val('#o-price')) : coin.price);

    const paintTicket = () => {
      const size = Number(val('#o-size'));
      const px = refPrice();
      const value = size > 0 && px > 0 ? size * px : 0;
      $('#o-lev').value = String(ticket.lev);
      $('#o-levtxt').textContent = ticket.lev + 'x (max ' + maxLev + 'x)';
      $('#o-value').textContent = value ? fmtUsd(value) : '—';
      $('#o-margin').textContent = value ? fmtUsd(value / ticket.lev) : '—';
      $('#o-pricewrap').hidden = ticket.type !== 'limit';
      submit.className = ticket.side;
      const m = mode();
      const label = ticket.side === 'buy' ? 'Buy / Long' : 'Sell / Short';
      submit.disabled = ticket.busy || m === 'empty';
      submit.textContent = ticket.busy ? 'Working…' : m === 'connect' ? 'Connect wallet' : m === 'empty' ? 'No trading balance' : m === 'deposit' ? 'Deposit to start trading' : m === 'enable' ? 'Enable trading' : label;
      $('#o-funds').hidden = !state.token; // Deposit and Withdraw are always available once signed in
      $('#o-note').hidden = m === 'trade';
      $('#o-note').textContent = m === 'connect' ? 'Connect a wallet to trade.'
        : m === 'empty' ? `Your trading account is empty. Add at least ${INK.minDeposit} USDC on Ink to your wallet, then press Deposit.`
        : m === 'deposit' ? 'Move your wallet USDC into your trading account with one confirmation, then trade.'
        : m === 'enable' ? (feeNeedsApproval() ? (ticket.approved ? `One free wallet signature approves the LEVERINK fee of ${builderRate()} of each order's value.` : `Two free wallet signatures: one lets this browser place orders for you (it cannot withdraw your funds), one approves the LEVERINK fee of ${builderRate()} of each order's value.`) : 'One free wallet signature lets this browser place orders for you. It cannot withdraw your funds.') : '';
    };

    async function placeOrder() {
      const lib = tradingLib();
      if (!lib) throw new Error('The trading module did not load. Reload the page.');
      const isBuy = ticket.side === 'buy';
      const reduceOnly = $('#o-reduce').checked;
      let size, px;
      try { size = lib.formatSize(val('#o-size'), coin.szDecimals); } catch { throw new Error('Enter a size. The smallest step for ' + coin.name + ' is ' + (1 / 10 ** coin.szDecimals)); }
      const ref = refPrice();
      if (!(ref > 0)) throw new Error('Enter a limit price.');
      try {
        px = ticket.type === 'limit' ? lib.formatPrice(val('#o-price'), coin.szDecimals) : lib.formatPrice(String(ref * (isBuy ? 1.05 : 0.95)), coin.szDecimals);
      } catch { throw new Error('That price is not valid for this market.'); }
      const value = Number(size) * ref;
      if (!reduceOnly && value < 10) throw new Error('The exchange only accepts orders of at least $10 position size. Press Min to fill the smallest size; with leverage it needs only ' + fmtUsd(10 / ticket.lev) + ' of your balance.');
      if (!reduceOnly && value / ticket.lev > ticket.trading) throw new Error('Not enough balance: this order needs ' + fmtUsd(value / ticket.lev) + ' and you have ' + fmtUsd(ticket.trading) + '.');
      const orders = [{ a: coin.idx, b: isBuy, p: px, s: size, r: reduceOnly, t: { limit: { tif: ticket.type === 'limit' ? 'Gtc' : 'Ioc' } } }];
      const lines = [`${isBuy ? 'Buy / Long' : 'Sell / Short'} ${size} ${coin.name}`,
        ticket.type === 'limit' ? `Limit price ${px}` : `Market order (fills near ${fmtPx(coin.price)}, worst accepted price ${px})`,
        `Position size ${fmtUsd(value)} at ${ticket.lev}x leverage · margin ${fmtUsd(value / ticket.lev)}`];
      for (const [id, kind, word] of [['#o-tp', 'tp', 'Take profit'], ['#o-sl', 'sl', 'Stop loss']]) {
        if (!val(id)) continue;
        let trig;
        try { trig = lib.formatPrice(val(id), coin.szDecimals); } catch { throw new Error(word + ' price is not valid.'); }
        const above = Number(trig) > ref;
        if ((kind === 'tp') === (isBuy ? !above : above)) throw new Error(`${word} must be ${(kind === 'tp') === isBuy ? 'above' : 'below'} the entry price for a ${isBuy ? 'long' : 'short'}.`);
        orders.push({ a: coin.idx, b: !isBuy, p: trig, s: size, r: true, t: { trigger: { isMarket: true, triggerPx: trig, tpsl: kind } } });
        lines.push(`${word} at ${trig}`);
      }
      const ok = await new Promise((resolve) => {
        const dlg = modal(`<h2>Confirm order</h2>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}
          ${feeLive() ? `<p>LEVERINK fee ${builderRate()} of the position size, about ${fmtUsd(value * BUILDER.fee / 100000)}. The exchange's own trading fee is charged as well.</p>` : ''}
          <p class="note warn">This places a real order with real funds. Leveraged positions can be liquidated.</p>
          <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" id="c-no">Cancel</button><button id="c-yes" class="${ticket.side}">Confirm</button></div>`);
        $('#c-no', dlg).onclick = () => { closeModal(); resolve(false); };
        $('#c-yes', dlg).onclick = () => { closeModal(); resolve(true); };
      });
      if (!ok) return null;
      if (!reduceOnly) await lib.updateLeverage(agentKey(), coin.idx, ticket.lev);
      return orderOutcome(await sendOrder(lib, { orders, grouping: orders.length > 1 ? 'normalTpsl' : 'na' }));
    }

    const run = async (fn) => {
      ticket.busy = true; paintTicket();
      try { const msg = await fn(); if (msg) toast(msg); } catch (err) { toast(tradeError(err), true); ticket.approved = !!agentKey(); }
      ticket.busy = false; paintTicket();
      setTimeout(refreshAcct, 1200);
    };
    submit.onclick = () => {
      const m = mode();
      if (m === 'connect') openConnect();
      else if (m === 'deposit') openDeposit(ticket.walletText, refreshWallet);
      else if (m === 'enable') run(async () => { await enableTrading(!ticket.approved); ticket.approved = true; return 'Trading enabled'; });
      else if (m === 'trade') run(placeOrder);
    };
    $$('[data-side]').forEach((b) => { b.onclick = () => { ticket.side = b.dataset.side; $$('[data-side]').forEach((x) => x.classList.toggle('on', x === b)); paintTicket(); }; });
    $$('[data-ot]').forEach((b) => {
      b.onclick = () => {
        ticket.type = b.dataset.ot;
        $$('[data-ot]').forEach((x) => x.classList.toggle('on', x === b));
        if (ticket.type === 'limit' && !$('#o-price').value) $('#o-price').value = String(coin.price);
        paintTicket();
      };
    });
    $('#o-lev').oninput = (e) => { ticket.lev = Math.min(maxLev, Math.max(1, Number(e.target.value) || 1)); store.set('lv_lev_' + coin.name, ticket.lev); paintTicket(); };
    $('#o-max').onclick = () => {
      const px = refPrice();
      const lib = tradingLib();
      if (!(px > 0) || !(ticket.trading > 0) || !lib) return;
      try { $('#o-size').value = lib.formatSize(String((ticket.trading * ticket.lev * 0.95) / px), coin.szDecimals); } catch { $('#o-size').value = ''; }
      paintTicket();
    };
    // Smallest size the exchange accepts: $10 of position value, rounded up to the lot size.
    $('#o-min').onclick = () => {
      const px = refPrice();
      if (!(px > 0)) return;
      const step = 10 ** coin.szDecimals;
      $('#o-size').value = (Math.ceil((10.1 / px) * step) / step).toFixed(coin.szDecimals);
      paintTicket();
    };
    $('#o-wd').onclick = () => openWithdraw(ticket.acct ? ticket.acct.perp.withdrawable : '0', () => { setTimeout(refreshAcct, 1500); setTimeout(refreshWallet, 60000); });
    $('#o-size').oninput = paintTicket;
    $('#o-price').oninput = paintTicket;
    paintTicket();

    mountBook(coin, (px) => {
      $('[data-ot="limit"]').click();
      $('#o-price').value = px;
      paintTicket();
    });

    // -------------------------------------------------------- account strip
    let tab = 'pos';
    const paintAcct = () => {
      const acct = ticket.acct;
      if (!acct || !alive()) return;
      if (!$('#acctbody').contains(document.activeElement)) {
        $('#acctbody').innerHTML = tab === 'pos' ? positionsTable(acct, ticket.approved) : tab === 'ord' ? ordersTable(acct, ticket.approved) : fillsTable(acct);
      }
      $('#o-avail').textContent = usd(acct.perp.withdrawable);
      const pos = position();
      $('#o-pos').textContent = pos ? `${pos.szi} ${coin.name}` : `0 ${coin.name}`;
      paintLive();
    };
    async function refreshAcct() {
      if (!state.token || !alive()) return;
      try {
        const a = await loadAccount(state.address);
        if (!alive()) return;
        ticket.acct = a;
        ticket.trading = Number(a.perp.withdrawable) || 0;
        paintAcct(); paintTicket();
      } catch { if (alive() && !ticket.acct) $('#acctbody').innerHTML = empty('Account unavailable', 'Your account could not be loaded right now.'); }
    }
    $$('[data-at]').forEach((b) => { b.onclick = () => { tab = b.dataset.at; $$('[data-at]').forEach((x) => x.classList.toggle('on', x === b)); paintAcct(); }; });
    $('#acctbody').onclick = (e) => {
      const lib = tradingLib();
      const cancel = e.target.closest('[data-cancelo]');
      const close = e.target.closest('[data-closep]');
      const tpsl = e.target.closest('[data-tpsl]');
      if (!lib || !agentKey()) return;
      if (cancel) {
        const c = feed.map.get(cancel.dataset.coin);
        if (c) run(async () => { const r = await lib.cancel(agentKey(), c.idx, Number(cancel.dataset.cancelo)); const st = r && r.response && r.response.data && r.response.data.statuses && r.response.data.statuses[0]; if (st && st.error) throw new Error(st.error); return 'Order cancelled'; });
      } else if (close || tpsl) {
        const name = (close || tpsl).dataset.closep || (close || tpsl).dataset.tpsl;
        const c = feed.map.get(name);
        const p = ((ticket.acct && ticket.acct.perp.assetPositions) || []).map((a) => a.position).find((x) => x && x.coin === name);
        if (!c || !p) return;
        const long = Number(p.szi) > 0;
        const full = String(p.szi).replace('-', '');
        if (close) {
          // Close all or part of the position, at market or at a limit price.
          const dlg = modal(`<h2>Close ${esc(c.name)} position</h2>
            <p class="kv"><span>${long ? 'Long' : 'Short'} size</span><b>${esc(full)} ${esc(c.name)}</b></p>
            <label>Size to close (${esc(c.name)})<input id="x-size" inputmode="decimal" value="${esc(full)}" autocomplete="off"></label>
            <div class="row" style="margin:8px 0">${[25, 50, 75, 100].map((q) => `<button type="button" class="ghost small" data-pct="${q}">${q}%</button>`).join('')}</div>
            <label>Limit price (leave blank to close at market)<input id="x-px" inputmode="decimal" placeholder="market" autocomplete="off"></label>
            <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" data-close>Cancel</button><button id="c-yes">Close position</button></div>`);
          $$('[data-pct]', dlg).forEach((b) => {
            b.onclick = () => { try { $('#x-size', dlg).value = Number(b.dataset.pct) === 100 ? full : lib.formatSize(String((Number(full) * Number(b.dataset.pct)) / 100), c.szDecimals); } catch { $('#x-size', dlg).value = full; } };
          });
          $('#c-yes', dlg).onclick = () => {
            const sizeText = $('#x-size', dlg).value.trim();
            const pxText = $('#x-px', dlg).value.trim().replace(/,/g, '');
            closeModal();
            run(async () => {
              let size;
              try { size = lib.formatSize(sizeText, c.szDecimals); } catch { throw new Error('Enter a size to close.'); }
              if (Number(size) > Number(full)) size = full;
              const px = pxText ? lib.formatPrice(pxText, c.szDecimals) : lib.formatPrice(String(c.price * (long ? 0.95 : 1.05)), c.szDecimals);
              return orderOutcome(await sendOrder(lib, { orders: [{ a: c.idx, b: !long, p: px, s: size, r: true, t: { limit: { tif: pxText ? 'Gtc' : 'Ioc' } } }], grouping: 'na' }));
            });
          };
        } else {
          // Set or replace the take-profit / stop-loss attached to the position.
          const existing = tpslOrders(ticket.acct, c.name);
          const curTp = existing.find(isTp), curSl = existing.find((o) => !isTp(o));
          const dlg = modal(`<h2>${esc(c.name)} take profit / stop loss</h2>
            <p class="kv"><span>${long ? 'Long' : 'Short'} ${esc(full)} ${esc(c.name)}</span><b>entry ${esc(p.entryPx)} · now ${fmtPx(c.price)}</b></p>
            <label>Take profit at<input id="t-tp" inputmode="decimal" value="${esc(curTp ? curTp.triggerPx : '')}" placeholder="no take profit" autocomplete="off"></label>
            <label style="margin-top:10px">Stop loss at<input id="t-sl" inputmode="decimal" value="${esc(curSl ? curSl.triggerPx : '')}" placeholder="no stop loss" autocomplete="off"></label>
            <p class="dim" style="margin-top:8px">When the price reaches a level, the whole position is closed at market. Clear a box to remove that level.</p>
            <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" data-close>Cancel</button><button id="c-yes">Save</button></div>`);
          $('#c-yes', dlg).onclick = () => {
            const want = { tp: $('#t-tp', dlg).value.trim().replace(/,/g, ''), sl: $('#t-sl', dlg).value.trim().replace(/,/g, '') };
            closeModal();
            run(async () => {
              const orders = [];
              for (const kind of ['tp', 'sl']) {
                if (!want[kind]) continue;
                let trig;
                try { trig = lib.formatPrice(want[kind], c.szDecimals); } catch { throw new Error((kind === 'tp' ? 'Take profit' : 'Stop loss') + ' price is not valid.'); }
                const above = Number(trig) > c.price;
                if ((kind === 'tp') === (long ? !above : above)) throw new Error(`${kind === 'tp' ? 'Take profit' : 'Stop loss'} must be ${(kind === 'tp') === long ? 'above' : 'below'} the current price for a ${long ? 'long' : 'short'}.`);
                orders.push({ a: c.idx, b: !long, p: trig, s: full, r: true, t: { trigger: { isMarket: true, triggerPx: trig, tpsl: kind } } });
              }
              for (const o of existing) await lib.cancel(agentKey(), c.idx, Number(o.oid)); // replace the old levels
              if (!orders.length) return 'Take profit and stop loss removed';
              orderOutcome(await sendOrder(lib, { orders, grouping: 'positionTpsl' }));
              return 'Take profit / stop loss saved';
            });
          };
        }
      }
    };
    function refreshWallet() {
      if (!state.token) return;
      loadWallet(state.address).then((w) => {
        if (!alive()) return;
        $('#o-wallet').textContent = '$' + num(w.usdc, 2);
        ticket.wallet = Number(w.usdc);
        ticket.walletText = w.usdc;
        paintTicket();
      }).catch(() => { if (alive()) $('#o-wallet').textContent = 'unavailable'; });
    }
    $('#o-dep').onclick = () => openDeposit(ticket.walletText || '0', refreshWallet);
    if (state.token) {
      refreshWallet();
      refreshAcct();
      loadBuilder().then(() => { if (alive()) paintTicket(); });
      if (agentKey()) agentStillApproved().then((ok) => { if (alive() && !ok) { ticket.approved = false; paintTicket(); } });
    }
    let ticks = 0;
    state.timer = setInterval(() => {
      if (ticket.type === 'market' && !ticket.busy) paintTicket();
      if (++ticks % 6 === 0) refreshAcct();
      if (ticks % 30 === 0) refreshWallet();
    }, 1000);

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
    const headHtml = (extra = '') => `<div class="head"><div><h1>Portfolio</h1><p>Your trading account, positions, orders and history.</p></div>${extra}</div>`;
    if (!state.token) {
      app.innerHTML = `<div class="view">${headHtml()}${panel('Your account', needWallet('see your balance, positions and orders'))}</div>`;
      return;
    }
    await feed.ready;
    let acct;
    let wallet = null;
    let ready = false;
    loadWallet(state.address).then((w) => { wallet = w; }, () => { wallet = false; }).then(() => { if (alive() && ready) paint(); });
    try {
      acct = await loadAccount(state.address);
    } catch {
      if (alive()) app.innerHTML = `<div class="view">${headHtml()}${panel('Your account', empty('Account unavailable', 'Your trading account could not be loaded right now. Reload to try again.'))}</div>`;
      return;
    }
    if (!alive()) return;
    function paint() {
      const ms = acct.perp.marginSummary || {};
      const walletHtml = wallet === null ? '<div class="loading">Loading wallet</div>'
        : wallet === false ? empty('Wallet balance unavailable', 'The Ink network could not be reached right now.')
        : `<div class="stats">${stat('USDC', '$' + num(wallet.usdc, 2))}${stat('ETH (for network fees)', num(wallet.eth, 5))}</div>
           <p class="note">What your wallet holds on Ink. Wallet funds are separate from your trading account below.${Number(wallet.usdc) === 0 ? ' If your wallet app shows USDC but this says $0.00, that USDC is on a different network.' : ''}</p>`;
      const balances = (acct.spot.balances || []).filter((b) => Number(b.total) !== 0);
      const hasAny = Number(ms.accountValue) > 0 || balances.length || acct.orders.length || acct.fills.length;
      app.innerHTML = `<div class="view">
        ${headHtml(`<a class="btn ghost" href="/trader/${esc(state.address)}" data-link>My public profile</a>`)}
        ${panel('Wallet <span class="tag mute">Ink</span>', walletHtml)}
        ${panel('Trading account', `<div class="row" style="margin-bottom:12px"><button id="p-dep">Deposit</button><button class="ghost" id="p-wd">Withdraw</button><a class="btn ghost" href="/trade" data-link>Trade</a></div><div class="stats">${stat('Account value', usd(ms.accountValue))}${stat('Available to trade', usd(acct.perp.withdrawable))}${stat('Position value', usd(ms.totalNtlPos))}${stat('Margin used', usd(ms.totalMarginUsed))}</div>
          ${hasAny ? '' : '<p class="note">This wallet has no trading balance, positions or history yet.</p>'}`)}
        ${balances.length ? panel('Balances', table(['<Asset', 'Total', 'In orders'], balances.map((b) => `<tr><td class="l">${esc(b.coin)}</td><td>${num(b.total, 4)}</td><td>${num(b.hold, 4)}</td></tr>`).join(''))) : ''}
        ${panel('Open positions', positionsTable(acct))}
        ${panel('Open orders', ordersTable(acct))}
        ${panel('Trade history', fillsTable(acct))}
      </div>`;
      paintLive();
      const reload = () => setTimeout(async () => { try { const next = await loadAccount(state.address); if (alive()) { acct = next; paint(); } } catch { /* keep last */ } }, 1500);
      $('#p-dep').onclick = () => openDeposit(wallet ? wallet.usdc : '0', reload);
      $('#p-wd').onclick = () => openWithdraw(acct.perp.withdrawable, reload);
    }
    ready = true;
    paint();
    // Refresh quietly; skip while the user is typing in a form on this page.
    state.timer = setInterval(async () => {
      try { const next = await loadAccount(state.address); if (alive()) { acct = next; paint(); } } catch { /* keep last */ }
    }, 15000);
  }

  // Leaderboard and Rewards are parked behind a "coming soon" page until they
  // are backed by real data and a funded reward program. Set to false to restore.
  const SOON = true;
  const viewSoon = (title) => async () => {
    app.innerHTML = `<div class="view"><div class="panel" style="padding:110px 20px;text-align:center" aria-label="${esc(title)}"><h1 style="margin:0;font-size:28px">COMING SOON..</h1></div></div>`;
  };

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

  // Docs: grouped pages, each with its own address (/docs/<slug>). Section
  // headings (h2) feed the "On this page" list.
  const DOCS = [
    ['LEVERINK', [
      ['about', 'About LEVERINK', 'LEVERINK is a perpetual futures trading site with one rule: nothing on it is fake.', `
        <section><h2>What is LEVERINK?</h2>
          <p>LEVERINK lets you trade perpetual futures on the 100 most active crypto markets from one screen: a live chart, a live order book and an order ticket, with your positions underneath.</p>
          <p>You bring your own wallet. You deposit USDC from the Ink network, trade with leverage, and withdraw back to your own wallet. LEVERINK never holds your funds.</p></section>
        <section><h2>The rule</h2>
          <p>Every number on the site is real. Prices, order books and trades come from a live exchange feed. Your balance, positions and history are read from your real trading account. If something is not real yet, it is not shown: that is why the leaderboard and rewards pages say coming soon.</p></section>
        <section><h2>How it works</h2>
          <ul><li><b>Markets and prices</b> are streamed live to your browser.</li>
          <li><b>Orders</b> you place are real orders, sent to and matched on an exchange order book against other traders.</li>
          <li><b>Funds</b> move between your wallet and your trading account. They never pass through a LEVERINK wallet.</li>
          <li><b>Your account</b> on LEVERINK (username, watchlist) is tied to your wallet address and stored by the LEVERINK server.</li></ul>
          <p>See <a href="/docs/custody" data-link>Security and custody</a> for who holds what, and <a href="/docs/architecture" data-link>Technical overview</a> for how the site is built.</p></section>
        <section><h2>What you can do today</h2>
          <ul><li>Watch live prices and charts for the top 100 perpetual markets.</li>
          <li>Go long or short with adjustable leverage, at market or with a limit price.</li>
          <li>Attach a take profit and a stop loss, and edit them on an open position.</li>
          <li>Close all or part of a position.</li>
          <li>Deposit and withdraw USDC without leaving the site.</li>
          <li>Keep a watchlist of markets.</li></ul></section>`],
      ['start', 'Getting started', 'From a fresh wallet to your first trade in five steps.', `
        <section><h2>What you need</h2>
          <ul><li>An EVM wallet in your browser, such as MetaMask, Rabby, OKX Wallet, Phantom or Rainbow.</li>
          <li>At least 5 USDC on the Ink network.</li>
          <li>A little ETH on Ink to pay the network fee for the deposit.</li></ul></section>
        <section><h2>Step by step</h2>
          <ol><li><b>Connect.</b> Press <b>Connect wallet</b>, accept the Terms of Use, choose your wallet and sign the free message.</li>
          <li><b>Deposit.</b> On the <a href="/trade" data-link>Trade</a> page press <b>Deposit</b>, enter an amount and confirm in your wallet. See <a href="/docs/deposits" data-link>Deposits</a>.</li>
          <li><b>Enable trading.</b> Press <b>Enable trading</b> once and sign. See <a href="/docs/enable-trading" data-link>Enabling trading</a>.</li>
          <li><b>Trade.</b> Pick a market, choose a side, set leverage and size, and confirm. See <a href="/docs/orders" data-link>Placing orders</a>.</li>
          <li><b>Withdraw.</b> Press <b>Withdraw</b> whenever you want your USDC back in your wallet. See <a href="/docs/withdrawals" data-link>Withdrawals</a>.</li></ol></section>
        <section><h2>Before you trade</h2>
          <p>Leverage multiplies losses as well as gains. Start with a small position and read <a href="/docs/risks" data-link>Risks</a> first.</p></section>`],
      ['wallet', 'Connecting a wallet', 'Signing in is a free signature. No password, no email.', `
        <section><h2>Supported wallets</h2>
          <p>Any EVM wallet installed in your browser works. LEVERINK lists the wallets it detects when you press Connect wallet. WalletConnect is not used.</p></section>
        <section><h2>What signing in does</h2>
          <ul><li>You sign a short text message. It is free, sends no transaction and cannot move funds.</li>
          <li>The signature proves you own the address. That address becomes your LEVERINK account.</li>
          <li>You stay signed in on that browser for 7 days, or until you press <b>Disconnect</b>. Refreshing the page does not sign you out.</li></ul></section>
        <section><h2>Networks</h2>
          <p>When you connect, your wallet is asked to switch to <b>Ink</b>, because that is where LEVERINK reads your USDC balance and where deposits start. You can decline; signing in still works.</p>
          <p>For two actions, enabling trading and withdrawing, your wallet is asked to switch to Arbitrum One to sign a free message. No funds or gas are needed there.</p></section>
        <section><h2>What LEVERINK never asks for</h2>
          <p>Your private key or seed phrase. Nobody from LEVERINK will ever ask for them.</p></section>`],
    ]],
    ['Trading', [
      ['deposits', 'Deposits', 'Move USDC from your wallet on Ink into your trading account.', `
        <section><h2>How to deposit</h2>
          <ol><li>Press <b>Deposit</b> on the Trade page or in Portfolio.</li>
          <li>Enter an amount, or press Max.</li>
          <li>Confirm in your wallet. The first time you are asked for two confirmations: an approval for the exact amount, then the deposit.</li></ol></section>
        <section><h2>Rules and fees</h2>
          <table><tbody>
          <tr><th>Asset</th><td>USDC (native) on the Ink network</td></tr>
          <tr><th>Minimum</th><td>5 USDC</td></tr>
          <tr><th>Network fee</th><td>A small amount of ETH on Ink</td></tr>
          <tr><th>Bridge fee</th><td>A small amount of USDC deducted from the deposit. The deposit window shows the live quote.</td></tr>
          <tr><th>Arrival</th><td>Usually a few minutes</td></tr></tbody></table></section>
        <section><h2>Where the money goes</h2>
          <p>The USDC is burned on Ink through Circle's cross-chain transfer protocol and credited to your trading account on the exchange. It does not pass through a LEVERINK wallet.</p></section>
        <section><h2>If a deposit does not show up</h2>
          <p>Wait a few minutes and reload. Your wallet's activity list shows whether the deposit transaction confirmed. If the approval confirmed but the deposit did not, nothing left your wallet: press Deposit again.</p></section>`],
      ['enable-trading', 'Enabling trading', 'A one-time step that lets this browser place orders for you.', `
        <section><h2>What it does</h2>
          <p>Pressing <b>Enable trading</b> creates a trading key in your browser and asks your wallet to approve it. After that, placing an order does not open your wallet every time.</p></section>
        <section><h2>What the key can and cannot do</h2>
          <ul><li>It <b>can</b> place and cancel orders and set leverage for your account.</li>
          <li>It <b>cannot</b> withdraw or transfer your funds. Withdrawals are always signed by your own wallet.</li>
          <li>It is stored only in this browser. On a new browser or device you enable trading again.</li></ul></section>
        <section><h2>The fee approval</h2>
          <p>When the LEVERINK fee is active, enabling trading also asks you to approve the maximum fee rate. See <a href="/docs/fees" data-link>Fees</a>.</p></section>
        <section><h2>Turning it off</h2>
          <p>Press <b>Disconnect</b> to remove the key from this browser. Do this on shared computers.</p></section>`],
      ['orders', 'Placing orders', 'Long or short, market or limit, with a confirmation before anything is sent.', `
        <section><h2>The order ticket</h2>
          <ol><li>Choose <b>Buy / Long</b> if you expect the price to rise, or <b>Sell / Short</b> if you expect it to fall.</li>
          <li>Choose <b>Market</b> or <b>Limit</b>.</li>
          <li>Set leverage with the slider.</li>
          <li>Enter the size in the market's coin. <b>Min</b> fills the smallest allowed size, <b>Max</b> the largest your balance allows.</li>
          <li>Optionally add a take profit and a stop loss.</li>
          <li>Press the button, read the summary and press <b>Confirm</b>.</li></ol></section>
        <section><h2>Market and limit orders</h2>
          <ul><li>A <b>market order</b> fills immediately at the best available prices. The confirmation shows the worst price it will accept.</li>
          <li>A <b>limit order</b> waits in the order book until the market reaches your price. It is listed under Open orders until it fills or you cancel it.</li>
          <li>Clicking a price in the order book copies it into the ticket.</li></ul></section>
        <section><h2>Minimum order</h2>
          <p>The smallest order is $10 of <i>position size</i>, not $10 of your money. At 5x leverage a $10 position uses about $2 of balance.</p></section>
        <section><h2>Reduce only</h2>
          <p>Tick <b>Reduce only</b> when an order should only shrink or close a position and never open a new one.</p></section>`],
      ['leverage', 'Leverage and margin', 'What the numbers on the ticket mean.', `
        <section><h2>Position size and margin</h2>
          <ul><li><b>Position size</b> is the full value of the trade.</li>
          <li><b>Margin</b> is the part you put up: position size divided by leverage.</li>
          <li>Profit and loss are calculated on the full position size. At 10x, a 1% price move is about 10% of your margin.</li></ul></section>
        <section><h2>Choosing leverage</h2>
          <p>Each market has its own maximum, shown next to the slider. Higher leverage needs less margin for the same position and brings the liquidation price closer.</p></section>
        <section><h2>Cross margin</h2>
          <p>LEVERINK uses cross margin: your whole trading balance backs all of your positions together. A loss on one position draws on the same balance as the others.</p></section>`],
      ['tpsl', 'Take profit and stop loss', 'Exit prices the exchange watches for you.', `
        <section><h2>What they are</h2>
          <ul><li>A <b>take profit</b> closes the position when the price reaches a level in your favour.</li>
          <li>A <b>stop loss</b> closes it when the price reaches a level against you.</li>
          <li>When a level is reached, the position is closed with a market order, so the fill can differ slightly from the level.</li></ul></section>
        <section><h2>Setting them</h2>
          <p>Enter them on the order ticket before you open the trade, or press <b>TP/SL</b> on an open position to add, change or remove them. Clearing a box removes that level.</p></section>
        <section><h2>Which side they must be on</h2>
          <p>For a long, the take profit is above the price and the stop loss below. For a short it is the other way round. The site rejects levels on the wrong side.</p></section>`],
      ['positions', 'Managing positions', 'Everything under the chart: positions, open orders and trade history.', `
        <section><h2>Positions</h2>
          <p>Each row shows the market, side and leverage, size, value, entry price, current price, unrealized profit or loss, liquidation price, margin and any take profit or stop loss.</p></section>
        <section><h2>Closing</h2>
          <p>Press <b>Close</b>, choose how much (25%, 50%, 75%, 100% or a typed size) and optionally a limit price. Leave the price blank to close at market.</p></section>
        <section><h2>Open orders</h2>
          <p>Limit orders that have not filled, and take profit or stop loss orders, are listed here. Press <b>Cancel</b> to remove one.</p></section>
        <section><h2>Trade history</h2>
          <p>Every fill on your account, with price, size, fee and realized profit or loss.</p></section>`],
      ['liquidation', 'Liquidation', 'What happens when a position runs out of margin.', `
        <section><h2>What liquidation is</h2>
          <p>If losses use up the margin your account needs to keep its positions open, the exchange closes them. This is done by the exchange, not by LEVERINK, and it cannot be reversed.</p></section>
        <section><h2>The liquidation price</h2>
          <p>The <b>Liq. price</b> column shows the price at which that would happen for a position, given your current balance.</p></section>
        <section><h2>Why it can say None</h2>
          <p>With cross margin your whole balance backs the position. If the balance is large enough to cover the entire position, there is no price at which it would be liquidated, and the column shows <b>None</b>. This is common with small positions and low leverage.</p></section>
        <section><h2>Lowering the risk</h2>
          <ul><li>Use lower leverage.</li><li>Keep spare balance in your trading account.</li><li>Set a stop loss.</li></ul></section>`],
      ['withdrawals', 'Withdrawals', 'Send USDC from your trading account back to your own wallet.', `
        <section><h2>How to withdraw</h2>
          <ol><li>Press <b>Withdraw</b> on the Trade page or in Portfolio.</li>
          <li>Enter an amount up to your available balance.</li>
          <li>Sign the free message in your wallet. No network fee is needed.</li></ol></section>
        <section><h2>Rules</h2>
          <table><tbody>
          <tr><th>Destination</th><td>Your own wallet address only. It cannot be changed.</td></tr>
          <tr><th>Network</th><td><b>Ink</b> by default. You can choose Arbitrum One instead.</td></tr>
          <tr><th>Fee to Ink</th><td>A bridge fee deducted from the amount, plus a one-time 1 USDC fee on a wallet's first withdrawal</td></tr>
          <tr><th>Fee to Arbitrum One</th><td>About 1 USDC, deducted by the exchange</td></tr>
          <tr><th>Minimum</th><td>More than 2 USDC to Ink, more than 1 USDC to Arbitrum One</td></tr>
          <tr><th>Arrival</th><td>Usually a few minutes</td></tr></tbody></table></section>
        <section><h2>What you can withdraw</h2>
          <p>Only balance that is not being used as margin. Close or reduce positions to free more.</p></section>`],
      ['fees', 'Fees', 'Every fee you can be charged, and who charges it.', `
        <section><h2>Trading fees</h2>
          <ul><li>The <b>exchange</b> charges its own fee on every fill.</li>
          <li><b>LEVERINK</b> adds a fee of ${builderRate()} of the order's value. You approve the maximum rate once with your wallet, and the amount is shown on the confirmation before each order.</li>
          <li>The LEVERINK fee applies only while it is active on the exchange. When it is not active, orders are sent without it.</li></ul></section>
        <section><h2>Funding</h2>
          <p>Perpetual markets exchange a funding payment between longs and shorts every hour. Depending on the rate and your side, you pay it or receive it. The current rate is shown at the top of each market.</p></section>
        <section><h2>Deposit and withdrawal fees</h2>
          <ul><li>Deposits: a network fee in ETH on Ink, and a small bridge fee in USDC.</li>
          <li>Withdrawals: a bridge fee to Ink (plus a one-time 1 USDC fee on a wallet's first withdrawal), or about 1 USDC to Arbitrum One.</li></ul></section>
        <section><h2>What is free</h2>
          <p>Connecting, signing in, enabling trading, cancelling orders and using the watchlist cost nothing.</p></section>`],
    ]],
    ['Platform', [
      ['markets', 'Markets and charts', 'Live prices for the 100 most active perpetual markets.', `
        <section><h2>The Markets page</h2>
          <p>Markets are ranked by 24-hour volume. Each row shows the price, 24-hour change, hourly funding rate, volume and maximum leverage. A green or red flash marks each price move. Use the search box to find a market.</p></section>
        <section><h2>Charts</h2>
          <p>Each market has a candlestick chart with 1m, 5m, 15m, 1h, 4h and 1d timeframes and volume bars. The last candle updates live. Times are shown in your local time.</p></section>
        <section><h2>Order book and trades</h2>
          <p>The order book shows resting buy and sell orders with their size and running total. The Trades tab lists the most recent fills in the market.</p></section>
        <section><h2>Data status</h2>
          <p>The line at the bottom of every page shows whether market data is live.</p></section>`],
      ['portfolio', 'Portfolio', 'Your wallet and your trading account in one place.', `
        <section><h2>Wallet</h2>
          <p>The USDC and ETH your wallet holds on Ink. Tokens on other networks are not shown.</p></section>
        <section><h2>Trading account</h2>
          <p>Account value, balance available to trade, open positions, open orders and trade history, read live from your trading account.</p></section>
        <section><h2>Wallet and trading balance are separate</h2>
          <p>USDC in your wallet cannot be traded until you deposit it. USDC in your trading account is not in your wallet until you withdraw it.</p></section>`],
      ['watchlist', 'Watchlist', 'Keep the markets you care about one click away.', `
        <section><h2>Adding markets</h2><p>Press the star next to any market.</p></section>
        <section><h2>Where it is saved</h2><p>Signed in, your list is saved to your account. Signed out, it is kept in this browser and merged when you connect.</p></section>
        <section><h2>Recently viewed</h2><p>Markets you open are listed under Recently viewed.</p></section>`],
      ['leaderboard', 'Leaderboard', 'Coming soon.', `
        <section><h2>Status</h2><p>The leaderboard is not live yet. When it is, it will rank traders only from real, verified LEVERINK trades.</p></section>`],
      ['rewards', 'Rewards', 'Coming soon.', `
        <section><h2>Status</h2><p>Rewards are not live yet. No reward is promised or payable until a program is announced.</p></section>`],
    ]],
    ['Safety', [
      ['custody', 'Security and custody', 'Who holds your money, and what LEVERINK can and cannot do.', `
        <section><h2>Who holds your funds</h2>
          <p>Orders are executed on, and trading funds are held by, the Hyperliquid exchange. LEVERINK never holds your funds.</p></section>
        <section><h2>What LEVERINK can do</h2>
          <ul><li>Show you market data and your account.</li>
          <li>Send the orders you confirm, using the trading key in your browser.</li></ul></section>
        <section><h2>What LEVERINK cannot do</h2>
          <ul><li>Withdraw or move your funds.</li>
          <li>Reverse, cancel or refund a filled trade.</li>
          <li>Stop a liquidation.</li>
          <li>See your private key or seed phrase.</li></ul></section>
        <section><h2>What LEVERINK stores</h2>
          <p>Your wallet address and what you save: username, avatar link, profile visibility and watchlist. The trading key stays in your browser and is never sent to the LEVERINK server.</p></section>
        <section><h2>Keeping your account safe</h2>
          <ul><li>Check the address bar before you connect.</li>
          <li>Press Disconnect on shared computers.</li>
          <li>Read every wallet prompt before you sign.</li></ul></section>`],
      ['risks', 'Risks', 'Read this before you put money in.', `
        <section><h2>Market risk</h2><p>Crypto prices move fast. With leverage, a small move against you can take your whole margin.</p></section>
        <section><h2>Liquidation</h2><p>The exchange closes positions that run out of margin. See <a href="/docs/liquidation" data-link>Liquidation</a>.</p></section>
        <section><h2>Dependency on third parties</h2><p>LEVERINK relies on an external exchange, the Ink and Arbitrum networks, a cross-chain bridge and your wallet. If any of them is slow, down or changes its rules, LEVERINK is affected and cannot fix it for you.</p></section>
        <section><h2>Software risk</h2><p>LEVERINK is new software. It can have bugs. Try small amounts first.</p></section>
        <section><h2>Not advice</h2><p>Nothing on LEVERINK is financial advice or a recommendation to trade. You are responsible for checking that trading leveraged products is lawful where you live.</p></section>`],
    ]],
    ['Reference', [
      ['architecture', 'Technical overview', 'How LEVERINK is built.', `
        <section><h2>Two parts</h2>
          <ul><li>A <b>server</b>, written in C++20, that handles sign-in, accounts, watchlists and the site's own data, and serves the web client.</li>
          <li>A <b>web client</b> that runs in your browser, streams market data, reads your wallet and trading account, and signs orders.</li></ul></section>
        <section><h2>The server</h2>
          <ul><li>Money values use fixed-point decimals. Floating-point numbers are rejected at the API boundary.</li>
          <li>Wallet sign-in is verified in C++ with its own Keccak-256 and secp256k1 signature recovery.</li>
          <li>Data is stored in SQLite.</li>
          <li>The build runs with strict compiler warnings and an automated test suite.</li></ul></section>
        <section><h2>The web client</h2>
          <ul><li>Plain JavaScript with no framework and no build step for the site code.</li>
          <li>Charts are drawn with TradingView Lightweight Charts.</li>
          <li>A strict content security policy limits which servers the page may contact.</li></ul></section>
        <section><h2>Source code</h2>
          <p>The code is on <a href="${LINKS.github}" target="_blank" rel="noopener noreferrer">GitHub</a>.</p></section>`],
      ['faq', 'FAQ', 'Short answers to common questions.', `
        <section><h2>Are the prices real?</h2><p>Yes. They are live prices from an exchange market-data feed. LEVERINK does not generate or adjust them.</p></section>
        <section><h2>Are the trades real?</h2><p>Yes. Each order is a real order on a real order book, with real funds.</p></section>
        <section><h2>Can I lose money?</h2><p>Yes. See <a href="/docs/risks" data-link>Risks</a>.</p></section>
        <section><h2>Why is my liquidation price None?</h2><p>Your balance covers the whole position. See <a href="/docs/liquidation" data-link>Liquidation</a>.</p></section>
        <section><h2>Which network do withdrawals arrive on?</h2><p>Ink by default. You can choose Arbitrum One in the Withdraw window. See <a href="/docs/withdrawals" data-link>Withdrawals</a>.</p></section>
        <section><h2>Does connecting my wallet cost anything?</h2><p>No. You sign a message; no transaction is sent.</p></section>
        <section><h2>Where are the leaderboard and rewards?</h2><p>Coming soon.</p></section>
        <section><h2>Where are the terms?</h2><p>See the <a href="/terms" data-link>Terms of Use</a> and <a href="/terms#privacy" data-link>Privacy</a>.</p></section>`],
    ]],
  ];
  const DOC_PAGES = DOCS.flatMap(([group, pages]) => pages.map(([slug, title, lead, body]) => ({ group, slug, title, lead, body })));

  function viewDocs(alive, slugIn) {
    const index = Math.max(0, DOC_PAGES.findIndex((d) => d.slug === (slugIn || 'about')));
    const page = DOC_PAGES[index];
    const prev = DOC_PAGES[index - 1], next = DOC_PAGES[index + 1];
    app.innerHTML = `<div class="view"><div class="docsgrid">
      <nav class="panel toc" aria-label="Docs pages">${DOCS.map(([group, pages]) => `<h3>${esc(group)}</h3>${pages.map(([slug, title]) => `<a href="/docs/${slug}" data-link class="${slug === page.slug ? 'on' : ''}">${esc(title)}</a>`).join('')}`).join('')}</nav>
      <article class="panel docs"><label class="docpick">Docs page<select id="docpick">${DOCS.map(([group, pages]) => `<optgroup label="${esc(group)}">${pages.map(([slug, title]) => `<option value="${slug}"${slug === page.slug ? ' selected' : ''}>${esc(title)}</option>`).join('')}</optgroup>`).join('')}</select></label><p class="crumb">${esc(page.group)}</p><h1>${esc(page.title)}</h1><p class="lead">${esc(page.lead)}</p>${page.body}
        <div class="docnav">${prev ? `<a href="/docs/${prev.slug}" data-link><small>Previous</small>${esc(prev.title)}</a>` : ''}${next ? `<a class="next" href="/docs/${next.slug}" data-link><small>Next</small>${esc(next.title)}</a>` : ''}</div></article>
      <aside class="onpage" aria-label="On this page"><h3>ON THIS PAGE</h3><div id="onpage"></div></aside></div></div>`;
    const heads = $$('.docs section > h2');
    heads.forEach((h, i) => { h.parentElement.id = 'sec-' + i; });
    $('#onpage').innerHTML = heads.map((h, i) => `<a href="#sec-${i}" data-sec="${i}">${esc(h.textContent)}</a>`).join('');
    $$('[data-sec]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); $('#sec-' + a.dataset.sec).scrollIntoView({ behavior: 'smooth', block: 'start' }); }; });
    $('#docpick').onchange = (e) => { history.pushState({}, '', '/docs/' + e.target.value); render(); };
    window.scrollTo(0, 0);
  }

  function viewTerms() {
    app.innerHTML = `<div class="view"><div class="head"><div><h1>Terms of Use</h1><p>Last updated 28 December 2026.</p></div></div>
      <div class="panel docs">
        <section><h2>1. What LEVERINK is</h2><p>LEVERINK is a website that shows market information and account tools for perpetual markets. It is an interface. LEVERINK does not hold, custody or control your funds, and it is not a broker, an exchange or an adviser.</p></section>
        <section><h2>2. Who may use it</h2><ul><li>You must be at least 18 and legally able to agree to these terms.</li>
          <li>You are responsible for making sure that using this site, and trading leveraged crypto products, is lawful where you live. Do not use the site where it is not.</li></ul></section>
        <section><h2>3. Risk</h2><ul><li>Crypto prices are volatile. Trading with leverage can lose your entire position quickly.</li>
          <li>Nothing on this site is financial, investment, legal or tax advice, or a recommendation to trade.</li></ul></section>
        <section><h2>4. Market data</h2><p>Prices, charts, order books and trade lists come from third-party market data. They are provided as-is, may be delayed, interrupted or wrong, and are not offers to buy or sell.</p></section>
        <section><h2>Fees</h2><p>Each order placed through LEVERINK may carry a LEVERINK fee of ${builderRate()} of the order's value, in addition to the exchange's own fees. You approve the maximum rate with your wallet before it can be charged, and you can revoke that approval at any time.</p></section>
        <section><h2>5. Your wallet and account</h2><ul><li>You sign in by signing a message with your wallet. You are solely responsible for your wallet, keys and devices.</li>
          <li>LEVERINK will never ask for your private key or seed phrase.</li>
          <li>Orders placed here are sent to and executed on the Hyperliquid exchange, which holds trading balances under its own terms. LEVERINK does not hold them and cannot reverse an order.</li>
          <li>Enabling trading stores a trading key in your browser. It can place and cancel orders but cannot withdraw funds. Anyone with access to your browser profile could use it, so use Disconnect on shared devices.</li>
          <li>Usernames and avatars must not impersonate others or be unlawful or abusive. We may remove them.</li></ul></section>
        <section><h2>6. Leaderboards and profiles</h2><p>Trading statistics linked to a wallet address may be shown publicly. You can hide your profile from <b>Edit profile</b>.</p></section>
        <section><h2>7. Referrals</h2><p>Referral links are tracked, but no reward is promised. Fee rebates are not active and nothing is payable unless and until a program is announced.</p></section>
        <section><h2>8. No warranty and liability</h2><p>The site is provided "as is" and "as available". To the fullest extent the law allows, LEVERINK is not liable for losses arising from use of the site, including trading losses, inaccurate data, downtime or third-party services.</p></section>
        <section><h2>9. Changes</h2><p>These terms may be updated. The date above shows the latest version, and continued use means you accept it.</p></section>
        <section id="doc-privacy"><h2>Privacy and cookies</h2><ul>
          <li><b>What we store:</b> your wallet address, and anything you save: username, avatar link, profile visibility, watchlist, referral link and trigger settings.</li>
          <li><b>In your browser:</b> a sign-in token, your accepted-terms flag and display preferences are kept in local storage. There are no advertising or tracking cookies.</li>
          <li><b>Third parties:</b> to show balances and market data, your browser sends your wallet address to the market-data provider and to a public Ink network node. For a deposit, a fee quote is requested from the bridge operator (Circle). Wallet addresses and on-chain activity are public.</li>
          <li><b>Removal:</b> press Disconnect to clear the sign-in token from this browser.</li></ul></section>
      </div></div>`;
    if (location.hash === '#privacy') { const el = $('#doc-privacy'); if (el) el.scrollIntoView(); }
  }

  // ---------------------------------------------------------------- router
  const ROUTES = [
    [/^\/(?:markets)?$/, viewMarkets, 'markets'],
    [/^\/trade(?:\/([A-Za-z0-9-]{3,24}))?$/, viewTrade, 'trade'],
    [/^\/portfolio$/, viewPortfolio, 'portfolio'],
    [/^\/leaderboard$/, SOON ? viewSoon('Leaderboard', 'Rankings built only from real, verified LEVERINK trades.') : viewLeaderboard, 'leaderboard'],
    [/^\/watchlist$/, viewWatchlist, 'watchlist'],
    [/^\/rewards$/, SOON ? viewSoon('Rewards', 'Referral links and rewards for traders.') : viewRewards, 'rewards'],
    [/^\/docs(?:\/([a-z-]{2,30}))?$/, viewDocs, 'docs'],
    [/^\/terms$/, viewTerms, ''],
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
    destroyBook();
    const id = ++state.renderId;
    const alive = () => id === state.renderId;
    const match = ROUTES.map(([re, view, nav]) => ({ m: location.pathname.match(re), view, nav })).find((r) => r.m);
    $$('#nav a[data-nav]').forEach((a) => a.classList.toggle('active', !!match && a.dataset.nav === match.nav));
    document.body.classList.toggle('wide', !!match && match.view === viewTrade);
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
  // Token contract address, shown in the menu. Clicking copies the full address.
  const CA = '0xf01277462C14512eb85672f871497716F97F3068';
  const caBtn = $('#cabtn');
  if (caBtn) {
    $('#catext').textContent = CA.slice(0, 6) + '…' + CA.slice(-4);
    caBtn.setAttribute('aria-label', 'Copy contract address ' + CA);
    caBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(CA);
      } catch { // older browsers and non-secure pages
        const t = document.createElement('textarea');
        t.value = CA; t.style.position = 'fixed'; t.style.opacity = '0';
        document.body.appendChild(t); t.select();
        try { document.execCommand('copy'); } catch { t.remove(); toast('Could not copy. Address: ' + CA, true); return; }
        t.remove();
      }
      toast('Contract address copied: ' + CA);
    };
  }
  setFeedStatus('connecting');
  startFeed();
  renderWallet();
  // ---------------------------------------------------------------- theme
  // Light / dark switch. The choice is kept in this browser; theme.js applies
  // it before the page paints.
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const btn = $('#themebtn');
    if (btn) btn.textContent = theme === 'light' ? 'Dark' : 'Light';
  }
  const themeBtn = $('#themebtn');
  if (themeBtn) {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
    themeBtn.onclick = () => {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      try { localStorage.setItem('lv_theme', next); } catch { /* storage blocked: applies for this visit only */ }
      applyTheme(next);
      if (document.body.classList.contains('wide')) render(); // redraw the chart in the new colours
    };
  }

  render();
})();
