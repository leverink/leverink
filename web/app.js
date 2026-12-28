// LEVERINK web client. Vanilla JS, no build step.
// Everything shown comes from the LEVERINK API on the same origin; nothing is
// mocked. Where the API has no data, the UI shows an empty state.
(() => {
  'use strict';

  // ------------------------------------------------------------- utilities
  const $ = (sel, root = document) => root.querySelector(sel);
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

  // Decimal strings are formatted as text (truncated, never rounded through floats).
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
  const fundingPct = (v) => (v === null || v === undefined ? '—' : `<span class="${signCls(v)}">${(Number(v) * 100).toFixed(4)}%</span>`);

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

  // ------------------------------------------------------------------- API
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

  function modal(html) {
    const root = $('#modal');
    root.innerHTML = `<div class="dialog" role="dialog" aria-modal="true">${html}</div>`;
    root.onclick = (e) => { if (e.target === root || e.target.closest('[data-close]')) closeModal(); };
    return root.firstElementChild;
  }
  function closeModal() { $('#modal').innerHTML = ''; }

  // ---------------------------------------------------------------- wallet
  window.addEventListener('eip6963:announceProvider', (e) => {
    const d = e.detail;
    if (d && d.info && d.provider && !state.providers.some((p) => p.info.uuid === d.info.uuid)) state.providers.push(d);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));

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
    const list = wallets();
    const body = list.length
      ? `<div class="list">${list.map((w, i) => `<button class="ghost" data-wallet="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : ''}${esc(w.info.name)}</button>`).join('')}</div>
         <p class="note">You will be asked to sign a message. It is free and does not send a transaction.</p>`
      : `<p>No wallet was detected in this browser.</p>
         <p class="dim">Install an EVM wallet extension such as MetaMask or Rabby, or open this page inside your wallet's browser, then reload.</p>`;
    const dlg = modal(`<h2>Connect wallet</h2>${body}<div class="row" style="margin-top:14px;justify-content:flex-end"><button class="ghost" data-close>Close</button></div>`);
    dlg.querySelectorAll('[data-wallet]').forEach((btn) => {
      btn.onclick = () => signIn(list[Number(btn.dataset.wallet)].provider, btn);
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
      const session = await api('POST', '/v1/auth/verify', { address, signature });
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
      return { set: new Set(w.favorites.map((m) => m.symbol)), remote: w };
    }
    return { set: new Set(store.get('lv_watch', [])), remote: null };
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
    const local = store.get('lv_watch', []);
    for (const symbol of local) {
      try { await api('PUT', '/v1/watchlist/' + symbol); } catch { /* market no longer supported */ }
    }
    store.del('lv_watch');
    store.del('lv_recent');
  }

  function tickerCells(m) {
    const t = m.ticker;
    if (!t) return `<td>— <span class="tag mute">No feed</span></td><td>—</td><td>—</td><td>—</td>`;
    return `<td>${num(t.mark_price, priceDp(t.mark_price))}${t.stale ? '<span class="tag warn">Stale</span>' : ''}</td>
      <td>${signed(t.change_24h_pct, 2, '%')}</td><td>${fundingPct(t.funding_rate)}</td><td>${num(t.volume_24h, 0)}</td>`;
  }

  function marketRows(markets, favs) {
    return markets.map((m) => `<tr>
      <td class="l"><button class="star${favs.has(m.symbol) ? ' on' : ''}" data-star="${esc(m.symbol)}" aria-pressed="${favs.has(m.symbol)}" aria-label="Toggle ${esc(m.symbol)} in watchlist">★</button>
        <a href="/trade/${esc(m.symbol)}" data-link>${esc(m.symbol)}</a></td>
      ${tickerCells(m)}
      <td>${esc(m.max_leverage)}x</td>
      <td><a class="btn small ghost" href="/trade/${esc(m.symbol)}" data-link>Trade</a></td></tr>`).join('');
  }
  const MARKET_HEADS = ['<Market', 'Mark price', '24h', 'Funding', '24h volume', 'Max lev.', ''];

  function bindStars(root, favs, after) {
    root.querySelectorAll('[data-star]').forEach((btn) => {
      btn.onclick = async () => {
        const symbol = btn.dataset.star;
        const on = !favs.has(symbol);
        try {
          await setFavourite(symbol, on);
          if (on) favs.add(symbol); else favs.delete(symbol);
          btn.classList.toggle('on', on);
          btn.setAttribute('aria-pressed', String(on));
          toast(on ? `${symbol} added to watchlist` : `${symbol} removed from watchlist`);
          if (after) after();
        } catch (err) { toast(err.message, true); }
      };
    });
  }

  // ----------------------------------------------------------------- views
  async function viewMarkets(alive) {
    const [{ markets }, favs] = await Promise.all([api('GET', '/v1/markets'), favourites()]);
    if (!alive()) return;
    const noFeed = markets.every((m) => !m.ticker);
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Markets</h1><p>Perpetual markets supported on LEVERINK.</p></div></div>
      ${panel('All markets', markets.length ? table(MARKET_HEADS, '', 'mrows') : empty('No markets', 'No markets are configured.'))}
      ${noFeed && markets.length ? '<p class="note">No price feed is connected yet, so prices, funding and volume are blank rather than estimated.</p>' : ''}
    </div>`;
    const body = $('#mrows');
    if (!body) return;
    const paint = (list) => { body.innerHTML = marketRows(list, favs.set); bindStars(body, favs.set); };
    paint(markets);
    state.timer = setInterval(async () => {
      try { const fresh = await api('GET', '/v1/markets'); if (alive()) paint(fresh.markets); } catch { /* keep last */ }
    }, 5000);
  }

  async function viewWatchlist(alive) {
    const [{ markets }, favs] = await Promise.all([api('GET', '/v1/markets'), favourites()]);
    if (!alive()) return;
    const bySymbol = new Map(markets.map((m) => [m.symbol, m]));
    const favList = markets.filter((m) => favs.set.has(m.symbol));
    const recentSymbols = favs.remote ? favs.remote.recently_viewed.map((m) => m.symbol) : store.get('lv_recent', []);
    const recent = recentSymbols.map((s) => bySymbol.get(s)).filter(Boolean);
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Watchlist</h1><p>${state.token ? 'Saved to your account.' : 'Saved in this browser. Connect a wallet to sync it to your account.'}</p></div>
        <a class="btn ghost" href="/markets" data-link>Browse markets</a></div>
      ${panel('Favourites', favList.length ? table(MARKET_HEADS, marketRows(favList, favs.set)) : empty('Nothing here yet', 'Press the star next to a market to add it.'))}
      ${panel('Recently viewed', recent.length ? table(MARKET_HEADS, marketRows(recent, favs.set)) : empty('No recent markets', 'Markets you open in the trading terminal appear here.'))}
    </div>`;
    bindStars(app, favs.set, () => render());
  }

  // ---- risk calculators (shared by Trade and Portfolio)
  const CALCS = {
    liquidation: {
      label: 'Liquidation', path: 'liquidation',
      fields: [['direction', 'Direction', 'dir'], ['entry_price', 'Entry price'], ['size', 'Position size'], ['leverage', 'Leverage'], ['margin', 'or margin', 'opt']],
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
    const options = markets.map((m) => `<option${m.symbol === symbol ? ' selected' : ''}>${esc(m.symbol)}</option>`).join('');
    return `<section class="panel" id="calc"><h2>Risk calculators <span class="tag warn">Estimates</span></h2>
      <div class="tabs">${Object.entries(CALCS).map(([k, c], i) => `<button class="ghost small${i === 0 ? ' on' : ''}" data-calc="${k}">${c.label}</button>`).join('')}</div>
      <form id="calcform" autocomplete="off"><div class="form"><label>Market<select name="market">${options}</select></label><span id="calcfields" style="display:contents"></span>
      <button type="submit">Calculate</button></div><p class="dim" id="calchint" style="margin-top:10px"></p></form>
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
      root.querySelectorAll('[data-calc]').forEach((b) => b.classList.toggle('on', b.dataset.calc === active));
    };
    root.querySelectorAll('[data-calc]').forEach((b) => { b.onclick = () => { active = b.dataset.calc; paintFields(); }; });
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
          ${placeholder ? '<p class="note bad">These numbers use PLACEHOLDER contract specs, not a real venue\'s. Do not rely on them for trading decisions.</p>' : ''}
          <div class="note warn">Estimate only (model: ${esc(r.model)}).<ul>${r.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></div>
          <p class="note">Specs used — max leverage ${esc(r.spec_used.max_leverage)}x · maintenance margin ${esc(r.spec_used.maintenance_margin_rate)} · taker fee ${esc(r.spec_used.taker_fee_rate)} · maker fee ${esc(r.spec_used.maker_fee_rate)}<br>Source: ${esc(r.spec_used.source)}</p>`;
      } catch (err) {
        out.innerHTML = `<p class="note bad">${esc(err.message)}</p>`;
      }
    };
  }

  // ---- stop-loss / take-profit
  async function triggersPanel(markets, symbol) {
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
        toast(r.execution.supported ? 'Trigger armed' : 'Trigger saved — not armed (no execution backend)', !r.execution.supported);
        render();
      } catch (err) { toast(err.message, true); }
    };
    root.querySelectorAll('[data-cancel]').forEach((b) => {
      b.onclick = async () => {
        try { await api('DELETE', '/v1/risk/triggers/' + b.dataset.cancel); toast('Trigger cancelled'); render(); } catch (err) { toast(err.message, true); }
      };
    });
    root.querySelectorAll('[data-edit]').forEach((b) => {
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
    const { markets } = await api('GET', '/v1/markets');
    if (!markets.length) { app.innerHTML = `<div class="view">${panel('Trade', empty('No markets', 'No markets are configured.'))}</div>`; return; }
    const market = markets.find((m) => m.symbol === symbolArg) || (symbolArg ? null : markets[0]);
    if (!market) { app.innerHTML = `<div class="view">${panel('Trade', empty('Unknown market', symbolArg + ' is not supported.'))}</div>`; return; }
    recordView(market.symbol);
    const trig = await triggersPanel(markets, market.symbol);
    if (!alive()) return;
    const t = market.ticker;
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>${esc(market.symbol)}</h1><p>${esc(market.base)} / ${esc(market.quote)} perpetual · up to ${esc(market.max_leverage)}x</p></div>
        <div class="row">${markets.map((m) => `<a class="btn small ghost${m.symbol === market.symbol ? ' on' : ''}" href="/trade/${esc(m.symbol)}" data-link>${esc(m.base)}</a>`).join('')}</div></div>
      <div class="panel"><div class="stats" id="tstats"></div></div>
      <p class="note warn" style="margin:0 0 22px">Order entry is not connected to a trading venue yet, so orders cannot be placed from this terminal. The risk tools below work now.</p>
      ${calculators(markets, market.symbol)}
      ${trig}
    </div>`;
    const paint = (tk) => {
      $('#tstats').innerHTML = [
        stat('Mark price', tk ? num(tk.mark_price, priceDp(tk.mark_price)) + (tk.stale ? '<span class="tag warn">Stale</span>' : '') : '— <span class="tag mute">No feed</span>'),
        stat('Index price', tk ? num(tk.index_price, priceDp(tk.index_price)) : '—'),
        stat('24h change', tk ? signed(tk.change_24h_pct, 2, '%') : '—'),
        stat('Funding rate', tk ? fundingPct(tk.funding_rate) : '—'),
        stat('24h volume', tk ? num(tk.volume_24h, 0) : '—'),
      ].join('');
    };
    paint(t);
    bindCalculators();
    bindTriggers();
    state.timer = setInterval(async () => {
      try { const m = await api('GET', '/v1/markets/' + market.symbol); if (alive()) paint(m.ticker); } catch { /* keep last */ }
    }, 5000);
  }

  async function viewPortfolio(alive) {
    const { markets } = await api('GET', '/v1/markets');
    if (!state.token) {
      if (!alive()) return;
      app.innerHTML = `<div class="view"><div class="head"><div><h1>Portfolio</h1><p>Positions, risk alerts and protection settings.</p></div></div>
        ${panel('Your account', needWallet('see your positions and risk alerts'))}${calculators(markets, markets[0] && markets[0].symbol)}</div>`;
      bindCalculators();
      return;
    }
    const [risk, trig] = await Promise.all([api('GET', '/v1/risk/alerts'), triggersPanel(markets, markets[0] && markets[0].symbol)]);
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
      ${panel('Account', a ? `<div class="stats">${stat('Equity', num(a.equity, 2))}${stat('Margin used', num(a.margin_used, 2))}${stat('Margin utilization', pct(a.margin_utilization_pct, 2))}${stat('Effective leverage', a.effective_leverage ? num(a.effective_leverage, 2) + 'x' : '—')}</div><p class="dim" style="margin-top:10px">Snapshot from ${esc(when(a.updated_at))}</p>` : empty('No account data', 'No account snapshot has been indexed for this wallet.'))}
      ${panel('Risk alerts', (alerts || empty('No alerts', 'Nothing is currently over a threshold.')) +
        (risk.unevaluated.length ? `<p class="note">Not evaluated (no live price): ${risk.unevaluated.map((u) => esc(u.market)).join(', ')}</p>` : '') +
        `<p class="note">${esc(risk.disclaimer)}</p>`)}
      ${panel('Open positions', positions ? table(['<Market', 'Side', 'Size', 'Entry', 'Mark', 'Margin', 'Unrealized PnL (est.)', 'Liq. price'], positions) : empty('No open positions', 'No positions have been indexed for this wallet.'))}
      ${trig}
      ${calculators(markets, markets[0] && markets[0].symbol)}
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
    app.innerHTML = `<div class="view">
      <div class="head"><div><h1>Leaderboard ${dataStatusTag(lb.data_status)}</h1><p>Ranked from verified trading data only.</p></div>
        <div class="row">${tab('weekly', 'Weekly')}${tab('monthly', 'Monthly')}${tab('all', 'All-time')}</div></div>
      <div class="panel"><div class="form">
        <label>Rank by<select id="f-sort">${[['pnl', 'Realized PnL'], ['volume', 'Trading volume'], ['roi', 'ROI'], ['win_rate', 'Win rate'], ['trades', 'Number of trades']].map(([v, l]) => `<option value="${v}"${sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Market<select id="f-market"><option value="">All markets</option>${markets.map((m) => `<option${market === m.symbol ? ' selected' : ''}>${esc(m.symbol)}</option>`).join('')}</select></label>
        <label>Min. trades<select id="f-min">${['1', '10', '50', '100'].map((v) => `<option${minTrades === v ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      </div></div>
      ${panel('', lb.rows.length
        ? table(['<Rank', '<Trader', 'Realized PnL', 'Volume', 'ROI', 'Win rate', 'Trades'], rows) + pager(lb.page, lb.total_pages, lb.total)
        : empty('No ranked traders yet', lb.data_status.sources.length ? 'No trades match these filters in this period.' : 'No verified trades have been indexed. Rankings appear here once real trading data is connected.'))}
      ${lb.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
      ${lb.data_status.complete ? '' : `<p class="note warn">${esc(lb.data_status.note || 'Statistics are incomplete.')}</p>`}
      <p class="dim" style="margin-top:12px">Usernames and avatars are self-reported. Period starts ${lb.window_start ? esc(when(lb.window_start)) : 'at the first indexed trade'}.</p>
    </div>`;
    $('#f-sort').onchange = (e) => go(link({ sort: e.target.value }));
    $('#f-market').onchange = (e) => go(link({ market: e.target.value }));
    $('#f-min').onchange = (e) => go(link({ min_trades: e.target.value }));
    app.querySelectorAll('tr[data-href]').forEach((tr) => { tr.onclick = () => go(tr.dataset.href); });
    app.querySelectorAll('[data-page]').forEach((b) => { b.onclick = () => go(link({ page: b.dataset.page })); });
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
        ${p.verified.data_status.complete ? '' : `<p class="note warn">${esc(p.verified.data_status.note || 'Statistics are incomplete.')}</p>`}`, dataStatusTag(p.verified.data_status))}
      <div class="grid two">
        ${panel('Favourite markets', p.verified.favorite_markets.length
          ? table(['<Market', 'Volume', 'Trades'], p.verified.favorite_markets.map((m) => `<tr><td class="l"><a href="/trade/${esc(m.market)}" data-link>${esc(m.market)}</a></td><td>${num(m.volume, 0)}</td><td>${num(m.trades, 0)}</td></tr>`).join(''))
          : empty('No markets yet', 'Based on verified traded volume.'))}
        ${panel('Achievements', p.verified.achievements.length
          ? `<div class="badges">${p.verified.achievements.map((b) => `<div class="badge"><b>${esc(b.name)}</b><span>${esc(b.description)}</span></div>`).join('')}</div>`
          : empty('No badges yet', 'Badges are earned from verified trading activity.'))}
      </div>
      ${panel('Trading history', trades.rows.length
        ? table(['<Time', 'Market', 'Side', 'Price', 'Size', 'Notional', 'Fee', 'Realized PnL'], tradeRows) + pager(trades.page, trades.total_pages, trades.total)
        : empty('No trades', 'No verified trades have been indexed for this wallet.'))}
    </div>`;
    $('#share').onclick = () => copy(url);
    app.querySelectorAll('[data-page]').forEach((b) => { b.onclick = () => go(`/trader/${p.address}?page=${b.dataset.page}`); });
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
    app.querySelectorAll('[data-page]').forEach((b) => { b.onclick = () => go('/rewards?page=' + b.dataset.page); });
    const bind = $('#bindform');
    if (bind) bind.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/v1/referrals/bind', { code: String(new FormData(bind).get('code')).trim() });
        store.del('lv_ref'); toast('Referral code applied'); render();
      } catch (err) { toast(err.message, true); }
    };
  }

  function viewDocs() {
    app.innerHTML = `<div class="view"><div class="head"><div><h1>Docs</h1><p>How LEVERINK's ecosystem features work.</p></div></div>
      <div class="panel docs">
        <h2>Data you can trust</h2>
        <ul><li>Leaderboards, profiles and referral totals are built only from verified trades indexed from the trading venue. Nothing is simulated.</li>
          <li>When history is still loading, pages are labelled <span class="tag warn">Incomplete data</span>.</li>
          <li>Usernames and avatars are chosen by account owners and are labelled as self-reported.</li></ul>
        <h2>Leaderboard</h2>
        <ul><li>Weekly boards start Monday 00:00 UTC; monthly boards start on the 1st; all-time covers every indexed trade.</li>
          <li>Rank by realized PnL, volume, ROI, win rate or number of trades, and filter by market or minimum trades.</li>
          <li>ROI is shown only when the venue reported margin for every closed trade. Otherwise it reads <code>n/a</code> — it is never estimated.</li></ul>
        <h2>Trader profiles</h2>
        <ul><li>Every wallet has a shareable page at <code>/trader/0x…</code> showing verified stats, most-traded markets, badges and history.</li>
          <li>You can hide your profile from <b>Edit profile</b>. Hidden traders keep their rank but show no address or name.</li></ul>
        <h2>Watchlist</h2>
        <ul><li>Star any market to track price, 24h change, funding and volume.</li>
          <li>Signed in, your list is saved to your account. Signed out, it is kept in this browser and merged when you connect.</li></ul>
        <h2>Referrals</h2>
        <ul><li>Each account has one referral code and link. A referrer can be set once.</li>
          <li>Only trades made after the referral is applied are counted.</li>
          <li>Fee rebates are <b>not active</b>: no reward rate is set and nothing is payable until a fee-sharing mechanism is live.</li></ul>
        <h2>Risk tools</h2>
        <ul><li>Liquidation, position size, margin and PnL calculators return <b>estimates</b> and list their assumptions and the contract specs used.</li>
          <li>Risk alerts flag positions near liquidation, high margin use, large unrealized losses and high exposure. They are informational only.</li>
          <li>Stop-loss and take-profit settings are saved, but they only execute when the status reads <span class="tag ok">Armed</span>. A <span class="tag warn">Not armed</span> trigger does not protect your position.</li></ul>
        <h2>Signing in</h2>
        <ul><li>Connect any EVM wallet and sign a free message. No transaction is sent and LEVERINK never sees your private key.</li></ul>
      </div></div>`;
  }

  // ---------------------------------------------------------------- router
  const ROUTES = [
    [/^\/(?:markets)?$/, viewMarkets, 'markets'],
    [/^\/trade(?:\/([A-Z0-9-]{3,24}))?$/, viewTrade, 'trade'],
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
    const id = ++state.renderId;
    const alive = () => id === state.renderId;
    const match = ROUTES.map(([re, view, nav]) => ({ m: location.pathname.match(re), view, nav })).find((r) => r.m);
    document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', !!match && a.dataset.nav === match.nav));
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
    app.querySelectorAll('[data-connect]').forEach((b) => { b.onclick = openConnect; });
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

  api('GET', '/healthz').then((h) => {
    if (h && h.data_status && !h.data_status.complete) {
      $('#banner').textContent = h.data_status.sources.length
        ? 'Data is still syncing — statistics are incomplete.'
        : 'PREVIEW — no trading venue is connected yet, so prices, rankings and history are empty or incomplete.';
    }
  }).catch(() => {});

  renderWallet();
  render();
})();
