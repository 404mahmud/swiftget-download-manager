// SwiftGet content script: Alt+click capture bypass, "Download all links"
// collection and the floating "Download video" button over players.
(() => {
  if (window.__swiftgetLoaded) return;
  window.__swiftgetLoaded = true;

  const send = msg => {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined); // extension reloaded
    }
  };

  // Holding Alt while clicking a link lets the browser download it normally.
  const onAlt = e => {
    if (e.altKey) send({ cmd: 'bypass' });
  };
  document.addEventListener('mousedown', onAlt, true);
  document.addEventListener('click', onAlt, true);

  // ------------------------------------------------------------ link collection
  function collectLinks(mode) {
    let anchors = [...document.querySelectorAll('a[href]')];
    if (mode === 'selection') {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        anchors = anchors.filter(a => range.intersectsNode(a));
      }
    }
    const extra = [...document.querySelectorAll('img[src], video[src], audio[src], source[src]')]
      .map(el => ({ url: el.src, text: el.alt || el.title || '' }));
    const seen = new Set();
    const out = [];
    for (const l of anchors.map(a => ({ url: a.href, text: (a.textContent || a.title || '').trim().replace(/\s+/g, ' ').slice(0, 200) })).concat(mode === 'selection' ? [] : extra)) {
      if (!/^https?:/i.test(l.url) || seen.has(l.url)) continue;
      seen.add(l.url);
      out.push(l);
    }
    return out;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.cmd === 'collectLinks') {
      sendResponse({ links: collectLinks(msg.mode) });
      return;
    }
    if (msg.type === 'media') {
      Object.assign(labels, msg.labels);
      setItems(msg.items || []);
    }
  });

  // ------------------------------------------------------------ video button
  let items = [];
  const labels = { download: 'Download video', title: 'Download this video with SwiftGet', hide: 'Hide' };
  const overlays = new Map(); // video element -> overlay
  let scanTimer = null;

  function fmtSize(n) {
    if (!n) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
  }

  function setItems(list) {
    items = list;
    if (items.length) {
      for (const o of overlays.values()) o.dismissed = false;
      startScanning();
    }
    scan();
    for (const o of overlays.values()) renderMenu(o);
  }

  function startScanning() {
    if (scanTimer) return;
    scanTimer = setInterval(scan, 800);
    window.addEventListener('scroll', position, { passive: true, capture: true });
    window.addEventListener('resize', position, { passive: true });
    document.addEventListener('fullscreenchange', () => { scan(); position(); });
  }

  function candidateVideos() {
    return [...document.querySelectorAll('video')].filter(v => {
      const r = v.getBoundingClientRect();
      return r.width >= 160 && r.height >= 90 && getComputedStyle(v).visibility !== 'hidden';
    });
  }

  function scan() {
    const vids = items.length ? candidateVideos() : [];
    for (const [v, o] of overlays) {
      if (!vids.includes(v) || !v.isConnected) {
        o.host.remove();
        overlays.delete(v);
      }
    }
    for (const v of vids) {
      if (!overlays.has(v)) overlays.set(v, createOverlay(v));
    }
    position();
  }

  function position() {
    const fs = document.fullscreenElement;
    for (const [v, o] of overlays) {
      const container = fs && fs !== v && fs.contains(v) ? fs : document.documentElement;
      if (o.host.parentNode !== container) container.appendChild(o.host);
      const r = v.getBoundingClientRect();
      const hidden = o.dismissed || (fs && (fs === v || !fs.contains(v))) || r.bottom < 0 || r.top > innerHeight;
      o.host.style.display = hidden ? 'none' : 'block';
      if (hidden) continue;
      o.host.style.top = `${Math.max(0, r.top) + 8}px`;
      o.host.style.left = `${r.right - 8}px`;
    }
  }

  function createOverlay(video) {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;transform:translateX(-100%);display:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { font: 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff; }
        .bar { display: flex; align-items: stretch; border-radius: 6px; overflow: hidden;
               box-shadow: 0 2px 10px rgba(0,0,0,.35); opacity: .88; transition: opacity .15s; }
        .bar:hover { opacity: 1; }
        button { all: unset; cursor: pointer; background: #1a73e8; color: #fff; padding: 6px 10px;
                 display: flex; align-items: center; gap: 6px; font-weight: 600; white-space: nowrap; }
        button:hover { background: #1765cc; }
        .x { background: #3c4043; padding: 6px 8px; font-weight: 400; }
        .x:hover { background: #5f6368; }
        svg { width: 16px; height: 16px; fill: currentColor; }
        .menu { display: none; margin-top: 4px; background: #202124; border-radius: 6px; min-width: 260px;
                max-width: 420px; max-height: 300px; overflow: auto; box-shadow: 0 4px 16px rgba(0,0,0,.45); }
        .menu.open { display: block; }
        .item { padding: 8px 12px; cursor: pointer; border-bottom: 1px solid #3c4043; display: flex; gap: 10px; justify-content: space-between; }
        .item:last-child { border-bottom: 0; }
        .item:hover { background: #303134; }
        .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .meta { color: #9aa0a6; white-space: nowrap; font-size: 12px; }
      </style>
      <div class="wrap">
        <div class="bar">
          <button class="dl" title="Download this video with SwiftGet">
            <svg viewBox="0 0 24 24"><path d="M5 20h14v-2H5v2zm7-18v10.17l3.59-3.58L17 10l-5 5-5-5 1.41-1.41L11 12.17V2h1z"/></svg>
            <span class="label">Download video</span>
          </button>
          <button class="x" title="Hide">✕</button>
        </div>
        <div class="menu"></div>
      </div>`;
    const o = { host, root, video, dismissed: false };
    root.querySelector('.dl').title = labels.title;
    root.querySelector('.x').title = labels.hide;
    root.querySelector('.dl').addEventListener('click', e => {
      e.stopPropagation();
      e.preventDefault();
      if (items.length === 1) {
        send({ cmd: 'downloadMedia', key: items[0].key });
      } else {
        root.querySelector('.menu').classList.toggle('open');
      }
    });
    root.querySelector('.x').addEventListener('click', e => {
      e.stopPropagation();
      e.preventDefault();
      o.dismissed = true;
      root.querySelector('.menu').classList.remove('open');
      position();
    });
    host.addEventListener('mousedown', e => e.stopPropagation());
    document.documentElement.appendChild(host);
    renderMenu(o);
    return o;
  }

  function renderMenu(o) {
    const menu = o.root.querySelector('.menu');
    const label = o.root.querySelector('.label');
    label.textContent = items.length > 1 ? `${labels.download} (${items.length})` : labels.download;
    menu.textContent = '';
    for (const it of items.slice().reverse()) {
      const row = document.createElement('div');
      row.className = 'item';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = it.label || it.name || it.url;
      name.title = it.url;
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = fmtSize(it.size);
      row.append(name, meta);
      row.addEventListener('click', e => {
        e.stopPropagation();
        menu.classList.remove('open');
        send({ cmd: 'downloadMedia', key: it.key });
      });
      menu.appendChild(row);
    }
  }

  // Frames that load after media was detected ask for the current list.
  const init = () => send({ cmd: 'getMedia' }).then(res => {
    if (res) Object.assign(labels, res.labels);
    if (res && res.items && res.items.length && (!res.settings || res.settings.grabberButton)) setItems(res.items);
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
