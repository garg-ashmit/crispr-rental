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

// One press is enough.
document.addEventListener('submit', (e) => {
  if (e.target.dataset.sent) {
    e.preventDefault();
    return;
  }
  e.target.dataset.sent = '1';
  setTimeout(() => { delete e.target.dataset.sent; }, 8000);
});
for (const t of $$('.term')) t.scrollTop = t.scrollHeight;
addEventListener('keydown', (e) => { if (e.key === 'Escape' && location.hash === '#menu') location.hash = '#'; });
