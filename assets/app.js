// Small helpers. Every page works without them; the server checks everything again.
document.documentElement.classList.add('js');
const $ = (q, e = document) => e.querySelector(q);
const $$ = (q, e = document) => [...e.querySelectorAll(q)];

let timer;
function toast(text) {
  $('.toast')?.remove();
  const d = document.createElement('div');
  d.className = 'toast';
  d.setAttribute('role', 'status');
  d.textContent = text;
  document.body.append(d);
  clearTimeout(timer);
  timer = setTimeout(() => d.remove(), 2600);
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest?.('[data-copy]');
  if (!b) return;
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
    toast(b.dataset.said || 'Copied');
  } catch {
    toast('Copying is blocked. Select the text and copy it.');
  }
});

// The address while the name is typed: how it looks, and whether it is free.
const field = $('[data-address]');
const box = $('#addr');
if (field && box) {
  const show = (text, address, after) => {
    box.textContent = text;
    if (address) {
      const b = document.createElement('b');
      b.textContent = `https://${address}.${field.dataset.address}`;
      box.append(b);
    }
    if (after) box.append(after);
  };
  let wait;
  let asked = 0;
  const look = () => {
    clearTimeout(wait);
    const n = field.value.trim().toLowerCase();
    const my = ++asked;
    if (!n) return show('Your address: ', 'my-project');
    show('Your address: ', n);
    wait = setTimeout(async () => {
      try {
        const r = await fetch(`/v1/names/${encodeURIComponent(n)}`, { headers: { accept: 'application/json' } });
        if (!r.ok || my !== asked) return;
        const a = await r.json();
        if (my !== asked) return;
        if (a.state === 'free') return show('Your address: ', n, ' is available.');
        if (a.state === 'invalid') return show(a.message);
        const use = document.createElement('button');
        use.type = 'button';
        use.className = 'link plain';
        use.textContent = `Use ${a.suggestion}`;
        use.onclick = () => { field.value = a.suggestion; look(); field.focus(); };
        show('This name is taken. ', '', a.suggestion ? use : undefined);
      } catch { /* the server answers when the form is sent */ }
    }, 350);
  };
  field.addEventListener('input', look);
  look();
}

// The two bars next to each service: asked every 15 seconds, and only while somebody looks.
const meters = $$('[data-usage]');
const tone = (n) => (n < 70 ? '#3F8FC4' : n < 90 ? '#D99A1C' : '#D9604C');
async function measure() {
  if (document.hidden) return;
  await Promise.all(meters.map(async (m) => {
    try {
      const r = await fetch(`/v1/rentals/${m.dataset.usage}/usage`, { headers: { accept: 'application/json' } });
      if (!r.ok) return;
      const u = await r.json();
      const values = [['CPU', u.cpu_percent], ['Memory', u.memory_percent]];
      m.toggleAttribute('data-off', values.every(([, n]) => n === null));
      values.forEach(([name, n], i) => {
        const bar = m.children[i];
        bar.setAttribute('aria-valuenow', n ?? 0);
        bar.title = n === null ? `${name}: not measured yet` : `${name} ${n}%`;
        $('i', bar).style.cssText = n === null ? '' : `--h:${n}%;--b:${tone(n)}`;
      });
    } catch { /* the next round asks again */ }
  }));
}
if (meters.length) {
  measure();
  setInterval(measure, 15000);
  document.addEventListener('visibilitychange', measure);
}

// While something is updated: ask for the step, and load the page again only when it has changed.
const store = { get: (k) => { try { const v = sessionStorage.getItem(k); sessionStorage.removeItem(k); return v; } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* only comfort */ } } };
const said = store.get('said');
if (said) toast(said);
for (const row of $$('[data-update]')) {
  const name = $('b', row).textContent;
  setInterval(async () => {
    if (document.hidden) return;
    try {
      const r = await fetch(`/v1/rentals/${row.dataset.update}/update`, { headers: { accept: 'application/json' } });
      if (!r.ok) return;
      const u = await r.json();
      if ((u.phase ?? '') === row.dataset.was) return;
      // Somebody is typing: the page waits until that is done.
      if (document.activeElement?.matches('input, textarea') || $(':popover-open')) return;
      if (!u.phase && !u.failed) toast(`${name} is up to date`);
      row.dataset.was = u.phase ?? '';
      await refreshCard(row.dataset.update);
    } catch { /* the next round asks again */ }
  }, 5000);
}
document.addEventListener('click', (e) => {
  const i = e.target.closest?.('.inf-b');
  if (i) {
    const on = i.getAttribute('aria-expanded') !== 'true';
    i.setAttribute('aria-expanded', on);
    document.getElementById(i.getAttribute('aria-controls')).classList.toggle('on', on);
  }
});

// Manage opens and closes like a drawer.
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
if (store.get('fold') && !still) $('.fold')?.classList.add('opening');
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[data-fold]');
  if (!a || still || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (a.dataset.fold === 'open') return store.set('fold', '1');
  const fold = $('.fold');
  if (!fold) return;
  e.preventDefault();
  fold.classList.replace('opening', 'closing') || fold.classList.add('closing');
  let gone = false;
  const go = () => { if (!gone) { gone = true; location.href = a.href; } };
  fold.addEventListener('animationend', go, { once: true });
  setTimeout(go, 400);
});

// How the listing will look, from what is in the form now. Nothing is sent.
const preview = $('[data-preview]');
if (preview) {
  const part = (n) => $(`#lpv [data-p="${n}"]`);
  let shown;
  preview.addEventListener('click', () => {
    const v = (n) => $(`[name="l_${n}"]`)?.value.trim() ?? '';
    part('title').textContent = v('title') || 'Title';
    part('maker').textContent = $('[data-maker]')?.textContent ?? '';
    part('desc').textContent = v('desc') || 'Description';
    const file = $('[name="l_poster"]').files[0];
    if (shown) URL.revokeObjectURL(shown);
    shown = file ? URL.createObjectURL(file) : '';
    part('poster').hidden = !file;
    if (file) part('poster').src = shown;
    part('how').textContent = v('how');
    part('howbox').hidden = !v('how');
    part('rows').replaceChildren(...[['Category', v('cat')], ['Players', v('players')], ['Systems', v('systems')], ['Source code', v('repo')], ['Files', [...($('[name="l_files"]')?.files ?? [])].map((x) => x.name).join(', ')]]
      .filter(([, t]) => t).map(([k, t]) => {
        const row = document.createElement('div');
        const dt = document.createElement('dt');
        const dd = document.createElement('dd');
        dt.textContent = k;
        dd.textContent = t;
        row.append(dt, dd);
        return row;
      }));
    $('#lpv').showPopover();
  });
}

// Restore scroll position after live polling refreshes or form submits on /rentals.
const savedScroll = store.get('crispr_scroll');
if (savedScroll !== null) {
  const y = Number(savedScroll);
  if (Number.isFinite(y) && y > 0) requestAnimationFrame(() => window.scrollTo(0, y));
}
const reloadKeepingScroll = () => {
  store.set('crispr_scroll', String(window.scrollY));
  location.reload();
};

// Swap changed rental cards in place via fetch('/rentals') + DOMParser so there is no full-page flash or scroll jump.
async function refreshCard(id) {
  try {
    const r = await fetch(location.pathname + location.search, { headers: { accept: 'text/html' } });
    if (!r.ok) return false;
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
    const nextCard = id ? doc.getElementById(`r-${id}`) : null;
    const curCard = id ? document.getElementById(`r-${id}`) : null;
    if (nextCard && curCard && nextCard.closest('section') === curCard.closest('section')) {
      // Only check same section index (Active vs Ended); if moved between sections, replace the whole list block.
    }
    const curLists = $$('.blk .list');
    const nextLists = $$('.blk .list', doc);
    const sameSection = nextCard && curCard && [...curLists].findIndex((l) => l.contains(curCard)) === [...nextLists].findIndex((l) => l.contains(nextCard));
    if (sameSection) {
      const y = window.scrollY;
      curCard.outerHTML = nextCard.outerHTML;
      window.scrollTo(0, y);
      return true;
    }
    if (curLists.length === nextLists.length && curLists.length) {
      const y = window.scrollY;
      curLists.forEach((l, i) => { l.innerHTML = nextLists[i].innerHTML; });
      window.scrollTo(0, y);
      return true;
    }
  } catch { /* fall back to next poll */ }
  return false;
}

// Poll any starting/stopping/pending rental every 4 s and update in place without full page reload.
const pollBusy = () => {
  const busyRows = $$('[data-busy="1"]');
  if (!busyRows.length) return;
  const known = new Map(busyRows.map((el) => [el.id.replace(/^r-/, ''), `${el.dataset.state}|${el.dataset.bstate}|${el.dataset.paused}`]));
  const tick = async () => {
    if (document.hidden || document.activeElement?.matches('input, textarea') || $(':popover-open')) return;
    try {
      const r = await fetch('/v1/rentals', { headers: { accept: 'application/json' } });
      if (!r.ok) return;
      const data = await r.json();
      const items = data.items || [];
      for (const item of items) {
        const prev = known.get(item.id);
        if (prev === undefined) continue;
        const cur = `${item.state}|${item.backend_state ?? ''}|${item.paused_at ? '1' : '0'}`;
        if (cur !== prev) {
          known.set(item.id, cur);
          await refreshCard(item.id);
        }
      }
    } catch { /* retry next tick */ }
  };
  setInterval(tick, 4000);
};
pollBusy();

// One press is enough; also keep scroll position across /rentals action posts.
document.addEventListener('submit', (e) => {
  const form = e.target;
  if (form.dataset.sent) {
    e.preventDefault();
    return;
  }
  const dropzones = $$('.dropzone[data-drop]', form);
  const hasNewFiles = dropzones.some((dz) => $('input[type="file"]', dz)?.files?.length);
  if (hasNewFiles && window.XMLHttpRequest) {
    e.preventDefault();
    form.dataset.sent = '1';
    const rings = dropzones.filter((dz) => $('input[type="file"]', dz)?.files?.length).map((dz) => $('[data-dz-ring]', dz)).filter(Boolean);
    for (const r of rings) setRing(r, 0, 'uploading');
    const xhr = new XMLHttpRequest();
    xhr.open(form.method || 'POST', form.action || location.href, true);
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
      for (const r of rings) setRing(r, pct, 'uploading');
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        for (const r of rings) setRing(r, 100, 'done');
        if (xhr.responseURL && xhr.responseURL !== location.href) {
          setTimeout(() => { location.href = xhr.responseURL; }, 220);
          return;
        }
        location.reload();
        return;
      }
      for (const r of rings) setRing(r, 0, 'err');
      delete form.dataset.sent;
      if (xhr.responseText && xhr.getResponseHeader('content-type')?.includes('text/html')) {
        const doc = new DOMParser().parseFromString(xhr.responseText, 'text/html');
        const nextMain = $('main', doc);
        const curMain = $('main');
        if (nextMain && curMain) {
          curMain.innerHTML = nextMain.innerHTML;
          initDropzones();
          $('[role="alert"]', curMain)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    };
    xhr.onerror = () => {
      for (const r of rings) setRing(r, 0, 'err');
      delete form.dataset.sent;
    };
    xhr.send(new FormData(form));
    return;
  }
  if (location.pathname === '/rentals' && form.method?.toLowerCase() === 'post') {
    store.set('crispr_scroll', String(window.scrollY));
  }
  form.dataset.sent = '1';
  setTimeout(() => { delete form.dataset.sent; }, 8000);
});

const RING_LEN = 113.1;
function setRing(ring, pct, state) {
  if (!ring) return;
  ring.dataset.state = state;
  const fg = $('.fg', ring);
  const label = $('[data-dz-pct]', ring);
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  if (fg) fg.style.strokeDashoffset = String(RING_LEN * (1 - p / 100));
  if (label) label.textContent = state === 'err' ? '!' : `${p}%`;
}

// Interactive poster cropper (16:9) + drag-and-drop file boxes with progress ring.
function initDropzones() {
  const cropDlg = $('#crop-dlg');
  const cropStage = cropDlg && $('[data-crop-stage]', cropDlg);
  const cropImg = cropDlg && $('[data-crop-img]', cropDlg);
  const cropZoom = cropDlg && $('[data-crop-zoom]', cropDlg);
  const cropZoomV = cropDlg && $('[data-crop-zoom-v]', cropDlg);
  let cropState = null;

  const closeCrop = () => {
    if (cropState?.url) URL.revokeObjectURL(cropState.url);
    cropState = null;
    if (cropDlg?.open) cropDlg.close();
  };
  const renderCrop = () => {
    if (!cropState || !cropImg) return;
    const { baseScale, zoom, dx, dy } = cropState;
    const s = baseScale * zoom;
    const sw = cropStage.clientWidth || 500;
    const sh = cropStage.clientHeight || 281;
    const maxX = Math.max(0, (cropState.nw * s - sw) / 2);
    const maxY = Math.max(0, (cropState.nh * s - sh) / 2);
    cropState.dx = Math.max(-maxX, Math.min(maxX, dx));
    cropState.dy = Math.max(-maxY, Math.min(maxY, dy));
    cropImg.style.transform = `translate(-50%, -50%) translate(${cropState.dx}px, ${cropState.dy}px) scale(${s})`;
    if (cropZoomV) cropZoomV.textContent = `${zoom.toFixed(1)}×`;
  };
  const openCrop = (file, dz, input) => {
    if (!cropDlg || !cropImg || !cropStage) return false;
    const url = URL.createObjectURL(file);
    cropImg.onload = () => {
      cropDlg.showModal();
      const sw = cropStage.clientWidth || 500;
      const sh = cropStage.clientHeight || 281;
      const baseScale = Math.max(sw / cropImg.naturalWidth, sh / cropImg.naturalHeight);
      cropState = { file, dz, input, url, nw: cropImg.naturalWidth, nh: cropImg.naturalHeight, baseScale, zoom: 1, dx: 0, dy: 0 };
      if (cropZoom) cropZoom.value = '1';
      renderCrop();
    };
    cropImg.onerror = () => { URL.revokeObjectURL(url); };
    cropImg.src = url;
    return true;
  };
  if (cropDlg && !cropDlg.dataset.bound) {
    cropDlg.dataset.bound = '1';
    let drag = null;
    cropStage.addEventListener('pointerdown', (e) => {
      if (!cropState) return;
      drag = { x: e.clientX, y: e.clientY, dx: cropState.dx, dy: cropState.dy };
      cropStage.setPointerCapture(e.pointerId);
    });
    cropStage.addEventListener('pointermove', (e) => {
      if (!drag || !cropState) return;
      cropState.dx = drag.dx + (e.clientX - drag.x);
      cropState.dy = drag.dy + (e.clientY - drag.y);
      renderCrop();
    });
    const endDrag = () => { drag = null; };
    cropStage.addEventListener('pointerup', endDrag);
    cropStage.addEventListener('pointercancel', endDrag);
    cropZoom.addEventListener('input', () => {
      if (!cropState) return;
      cropState.zoom = Number(cropZoom.value) || 1;
      renderCrop();
    });
    $('[data-crop-reset]', cropDlg)?.addEventListener('click', () => {
      if (!cropState) return;
      cropState.zoom = 1; cropState.dx = 0; cropState.dy = 0;
      if (cropZoom) cropZoom.value = '1';
      renderCrop();
    });
    for (const btn of $$('[data-crop-cancel]', cropDlg)) btn.addEventListener('click', closeCrop);
    $('[data-crop-apply]', cropDlg)?.addEventListener('click', () => {
      if (!cropState) return;
      const { dz, input, nw, nh, baseScale, zoom, dx, dy } = cropState;
      const sw = cropStage.clientWidth || 500;
      const sh = cropStage.clientHeight || 281;
      const s = baseScale * zoom;
      const cw = 960;
      const ch = 540;
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      const srcW = sw / s;
      const srcH = sh / s;
      const srcX = (nw - srcW) / 2 - dx / s;
      const srcY = (nh - srcH) / 2 - dy / s;
      ctx.drawImage(cropImg, Math.max(0, srcX), Math.max(0, srcY), Math.min(nw, srcW), Math.min(nh, srcH), 0, 0, cw, ch);
      const outType = 'image/webp';
      canvas.toBlob((blob) => {
        if (!blob) { closeCrop(); return; }
        const cropped = new File([blob], 'poster.webp', { type: outType });
        try {
          const dt = new DataTransfer();
          dt.items.add(cropped);
          input.files = dt.files;
        } catch { /* fallback keeps original */ }
        const thumb = $('[data-dz-thumb]', dz);
        const icon = $('[data-dz-icon]', dz);
        const nameEl = $('[data-dz-name]', dz);
        if (thumb) {
          const img = $('img', thumb);
          if (img) img.src = URL.createObjectURL(cropped);
          thumb.hidden = false;
        }
        if (icon) icon.hidden = true;
        if (nameEl) nameEl.textContent = `poster.webp (${Math.round(cropped.size / 1024)} KB, cropped 16:9)`;
        setRing($('[data-dz-ring]', dz), 100, 'done');
        closeCrop();
      }, outType, 0.86);
    });
  }

  for (const dz of $$('.dropzone[data-drop]')) {
    if (dz.dataset.bound) continue;
    dz.dataset.bound = '1';
    const kind = dz.dataset.drop;
    const input = $('input[type="file"]', dz);
    const pick = $('[data-dz-pick]', dz);
    const nameEl = $('[data-dz-name]', dz);
    const ring = $('[data-dz-ring]', dz);
    if (!input) continue;

    pick?.addEventListener('click', () => input.click());
    dz.addEventListener('click', (e) => {
      if (e.target === dz || e.target.closest('.dz-body, .dz-icon, .dz-thumb')) input.click();
    });
    const handleFiles = (fileList) => {
      if (!fileList?.length) return;
      if (kind === 'poster') {
        const f = fileList[0];
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) {
          if (nameEl) nameEl.textContent = 'Only PNG, JPG or WebP images are allowed.';
          setRing(ring, 0, 'err');
          return;
        }
        if (f.size > 2 * 1024 * 1024) {
          if (nameEl) nameEl.textContent = 'Poster must be 2 MB or smaller.';
          setRing(ring, 0, 'err');
          return;
        }
        if (!openCrop(f, dz, input)) {
          if (nameEl) nameEl.textContent = `${f.name} (${Math.round(f.size / 1024)} KB)`;
          setRing(ring, 100, 'done');
        }
      } else {
        const total = [...fileList].reduce((a, f) => a + f.size, 0);
        const names = [...fileList].map((f) => f.name).join(', ');
        if (nameEl) nameEl.textContent = `${names} (${(total / (1024 * 1024)).toFixed(1)} MB ready)`;
        setRing(ring, 100, 'done');
      }
    };
    input.addEventListener('change', () => handleFiles(input.files));
    for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); });
    for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); });
    dz.addEventListener('drop', (e) => {
      const files = e.dataTransfer?.files;
      if (!files?.length) return;
      if (kind === 'files') {
        try {
          const dt = new DataTransfer();
          for (const f of files) dt.items.add(f);
          input.files = dt.files;
        } catch { /* ignore */ }
      }
      handleFiles(files);
    });
  }
}
initDropzones();
for (const t of $$('.term')) t.scrollTop = t.scrollHeight;
addEventListener('keydown', (e) => { if (e.key === 'Escape' && location.hash === '#menu') location.hash = '#'; });
