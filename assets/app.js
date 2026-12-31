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
