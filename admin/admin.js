(function () {
  'use strict';
  const OWNER = 'atlaslakes', REPO = 'Slim-s', BRANCH = 'main';
  const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const SITE = new URL('../', location.href).href;
  const KEY = 'slims-screens-key';
  const SCREENS = { indoor1: 'Indoor 1', indoor2: 'Indoor 2', indoor3: 'Indoor 3', drive1: 'Drive 1', drive2: 'Drive 2', drive3: 'Drive 3', extras: 'Extras' };
  const DEFAULTS = { photos: [], slideshow: false, seconds: 30, orientation: 'landscape', size: '1080p', width: 1920, height: 1080, fit: 'cover', rotate: 0 };
  const SIZES = { '1080p': [1920, 1080], '4k': [3840, 2160] };
  const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
  const $ = id => document.getElementById(id);

  let token = localStorage.getItem(KEY) || sessionStorage.getItem(KEY);
  let head, files;                  // commit id and { path: blob id } last read from GitHub
  let screen = 'indoor1', saved, draft, selected, busy = false;
  let pending = new Map();          // new photo name -> { blob, url }
  let removed = new Set();          // library photos to delete on save

  /* ---------- GitHub ---------- */
  async function gh(path, method = 'GET', body) {
    let r;
    try {
      r = await fetch(API + path, {
        method, cache: 'no-store',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
        body: body && JSON.stringify(body)
      });
    } catch (e) { throw new Error('Could not reach GitHub. Check your internet connection.'); }
    if (r.ok) return r.json();
    const message = r.status === 401 ? 'GitHub did not accept the access key. It may be wrong or expired.'
      : r.status === 403 || r.status === 404 ? 'The access key cannot do this. It needs Contents: Read and write on Slim-s.'
      : `GitHub returned an error (${r.status}). Try again.`;
    throw Object.assign(new Error(message), { status: r.status });
  }

  async function readRepo() {
    const ref = await gh('/git/ref/heads/' + BRANCH);
    const tree = await gh(`/git/trees/${ref.object.sha}?recursive=1`);
    const map = {};
    tree.tree.forEach(f => { if (f.type === 'blob') map[f.path] = f.sha; });
    return { head: ref.object.sha, files: map };
  }

  async function readConfig(id) {
    const sha = files[id + '/config.json'];
    if (!sha) return { ...DEFAULTS };
    const blob = await gh('/git/blobs/' + sha);
    const bytes = Uint8Array.from(atob(blob.content.replace(/\s/g, '')), c => c.charCodeAt(0));
    return { ...DEFAULTS, ...JSON.parse(new TextDecoder().decode(bytes)) };
  }

  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  /* ---------- Photos ---------- */
  async function shrink(file) {
    let bitmap;
    try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { throw new Error(`"${file.name}" could not be opened. Use a JPG or PNG photo.`); }
    // Keep enough pixels to cover the screen even when edges are cropped.
    const { width, height } = draft;
    const scale = Math.min(1, Math.max(width / bitmap.width, height / bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.92));
    if (!blob) throw new Error(`"${file.name}" is too large for this device to process.`);
    return blob;
  }

  function newName(original) {
    const base = original.replace(/\.[^.]*$/, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 40) || 'photo';
    let name, n = Date.now();
    do { name = `${base}-${(n++).toString(36)}.jpg`; } while (pending.has(name) || files[`${screen}/assets/${name}`]);
    return name;
  }

  function photoUrl(name) {
    return pending.has(name) ? pending.get(name).url
      : `https://raw.githubusercontent.com/${OWNER}/${REPO}/${head}/${screen}/assets/${encodeURIComponent(name)}`;
  }

  /* ---------- Page ---------- */
  function ask(question, yes) {
    $('askText').textContent = question; $('askYes').textContent = yes;
    const box = $('ask');
    box.returnValue = '';
    box.showModal();
    return new Promise(done => box.addEventListener('close', () => done(box.returnValue === 'yes'), { once: true }));
  }
  function status(text, error) { $('status').textContent = text; $('status').className = error ? 'error' : ''; }
  const dirty = () => !!draft && (pending.size > 0 || removed.size > 0 || JSON.stringify(draft) !== JSON.stringify(saved));

  function button(text, label, onclick, disabled) {
    const b = document.createElement('button');
    b.textContent = text; b.setAttribute('aria-label', label); b.onclick = onclick; b.disabled = !!disabled;
    return b;
  }
  function photoItem(name, buttons) {
    const li = document.createElement('li'), img = document.createElement('img'), span = document.createElement('span');
    li.className = 'photo';
    img.loading = 'lazy'; img.src = photoUrl(name); img.alt = ''; img.onclick = () => { selected = name; render(); };
    span.textContent = name;
    li.append(img, span, ...buttons);
    return li;
  }
  function move(i, by) {
    const p = draft.photos;
    [p[i], p[i + by]] = [p[i + by], p[i]];
    render();
  }

  function render() {
    const p = draft.photos;
    $('tabs').replaceChildren(...Object.keys(SCREENS).map(id => {
      const b = document.createElement('button');
      b.textContent = SCREENS[id]; b.setAttribute('aria-current', id === screen); b.onclick = () => open(id);
      return b;
    }));
    $('publicLink').href = $('publicLink').textContent = `${SITE}${screen}/`;

    $('photos').replaceChildren(...p.map((name, i) => photoItem(name, [
      button('↑', `Move ${name} up`, () => move(i, -1), i === 0),
      button('↓', `Move ${name} down`, () => move(i, 1), i === p.length - 1),
      button('✕', `Take ${name} off this screen`, () => { p.splice(i, 1); render(); })
    ])));

    const prefix = screen + '/assets/';
    const unused = Object.keys(files).filter(f => f.startsWith(prefix) && IMAGE.test(f)).map(f => f.slice(prefix.length))
      .concat([...pending.keys()]).filter(n => !p.includes(n) && !removed.has(n));
    $('unusedCount').textContent = unused.length;
    $('unused').replaceChildren(...unused.map(name => photoItem(name, [
      button('Show', `Show ${name} on this screen`, () => { p.push(name); render(); }),
      button('Delete', `Delete ${name}`, async () => {
        if (!await ask(`Delete "${name}" when you save?`, 'Delete')) return;
        if (pending.has(name)) { URL.revokeObjectURL(pending.get(name).url); pending.delete(name); } else removed.add(name);
        render();
      })
    ])));

    if (!p.includes(selected)) selected = p[0];
    const img = $('previewImg');
    img.hidden = !selected; $('previewNote').hidden = !!selected;
    if (selected && img.getAttribute('src') !== photoUrl(selected)) img.src = photoUrl(selected);
    img.style.objectFit = draft.fit;
    $('preview').style.aspectRatio = `${draft.width} / ${draft.height}`;
    $('preview').style.width = `min(100%, calc(60vh * ${draft.width / draft.height}))`;

    $('slideshow').checked = draft.slideshow;
    $('secondsRow').hidden = !draft.slideshow; $('offHint').hidden = draft.slideshow;
    $('custom').hidden = draft.size !== 'custom';
    for (const id of ['seconds', 'orientation', 'size', 'width', 'height', 'fit', 'rotate'])
      if (document.activeElement !== $(id)) $(id).value = draft[id];
    updateButtons();
  }
  function updateButtons() {
    $('save').disabled = $('discard').disabled = busy || !dirty();
    $('app').inert = busy;
  }
  function setBusy(on) { busy = on; if (draft) updateButtons(); }

  function clearDraft() {
    pending.forEach(p => URL.revokeObjectURL(p.url));
    pending = new Map(); removed = new Set();
  }

  async function open(id, force) {
    if (busy) return;
    if (!force && dirty() && !await ask('Discard unsaved changes on this screen?', 'Discard')) return;
    setBusy(true); status('Loading…');
    try {
      const repo = await readRepo();
      head = repo.head; files = repo.files;
      const config = await readConfig(id);
      clearDraft();
      screen = id; saved = config; draft = structuredClone(config); selected = null;
      $('login').hidden = true; $('app').hidden = false; $('signout').hidden = false;
      render(); status('');
      return true;
    } catch (e) {
      status(e.message, true);
      if (e.status === 401) signOut(true);
      else if (!draft) $('login').hidden = false;   // keep a remembered key; reloading tries again
    } finally { setBusy(false); }
  }

  function checkSettings() {
    const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
    if (draft.slideshow && !whole(draft.seconds, 3, 3600)) return 'Seconds per photo must be a whole number from 3 to 3600.';
    if (!whole(draft.width, 100, 7680) || !whole(draft.height, 100, 7680)) return 'Width and height must be whole numbers from 100 to 7680.';
  }

  async function save() {
    const problem = checkSettings();
    if (problem) return status(problem, true);
    setBusy(true);
    try {
      const configPath = screen + '/config.json', tree = [];
      const configText = JSON.stringify(draft, null, 2) + '\n';
      let n = 0;
      const uploads = [...pending].filter(([name]) => draft.photos.includes(name));
      for (const [name, photo] of uploads) {
        status(`Uploading photo ${++n} of ${uploads.length}…`);
        const blob = await gh('/git/blobs', 'POST', { content: await toBase64(photo.blob), encoding: 'base64' });
        tree.push({ path: `${screen}/assets/${name}`, mode: '100644', type: 'blob', sha: blob.sha });
      }
      tree.push({ path: configPath, mode: '100644', type: 'blob', content: configText });
      status('Saving…');
      // One commit per save. If someone else saved meanwhile, build on their commit.
      for (let attempt = 1; ; attempt++) {
        const now = await readRepo();
        if (now.files[configPath] !== files[configPath])
          throw new Error('Someone else just changed this screen. Press Discard to load their version, then redo your changes.');
        const gone = draft.photos.find(name => !pending.has(name) && !now.files[`${screen}/assets/${name}`]);
        if (gone) throw new Error(`"${gone}" is no longer in the library. Take it off this screen and save again.`);
        const deletes = [...removed].filter(name => now.files[`${screen}/assets/${name}`])
          .map(name => ({ path: `${screen}/assets/${name}`, mode: '100644', type: 'blob', sha: null }));
        const newTree = await gh('/git/trees', 'POST', { base_tree: now.head, tree: tree.concat(deletes) });
        const commit = await gh('/git/commits', 'POST', { message: `Update ${SCREENS[screen]} screen`, tree: newTree.sha, parents: [now.head] });
        try { await gh('/git/refs/heads/' + BRANCH, 'PATCH', { sha: commit.sha, force: false }); break; }
        catch (e) { if (e.status !== 422 || attempt === 3) throw e; }
      }
      const id = screen;
      setBusy(false);
      if (await open(id, true)) { status('Saved. Waiting for it to go live…'); waitUntilLive(id, configText); }
    } catch (e) { status(e.message, true); }
    finally { setBusy(false); }
  }

  let watching = 0;
  async function waitUntilLive(id, text) {
    const mine = ++watching;
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 5000));
      if (mine !== watching) return;
      try {
        const r = await fetch(`${SITE}${id}/config.json?t=${Date.now()}`, { cache: 'no-store' });
        if (r.ok && await r.text() === text) return status(`${SCREENS[id]} is live. The TV updates within about a minute.`);
      } catch (e) {}
    }
    status(`Saved, but ${SCREENS[id]} is not live yet. Check the TV link in a few minutes.`, true);
  }

  function signOut(keepMessage) {
    localStorage.removeItem(KEY); sessionStorage.removeItem(KEY);
    token = null; draft = saved = undefined; watching++; clearDraft();
    $('app').hidden = true; $('signout').hidden = true; $('login').hidden = false;
    if (!keepMessage) status('');
  }

  /* ---------- Events ---------- */
  $('loginForm').onsubmit = async e => {
    e.preventDefault();
    token = $('token').value.trim();
    const remember = $('remember').checked, value = token;
    if (await open(screen, true)) { (remember ? localStorage : sessionStorage).setItem(KEY, value); $('token').value = ''; }
  };
  $('signout').onclick = async () => { if (!busy && (!dirty() || await ask('Discard unsaved changes and sign out?', 'Sign out'))) signOut(); };
  $('askYes').onclick = () => $('ask').close('yes');
  $('askNo').onclick = () => $('ask').close();
  $('discard').onclick = () => open(screen);
  $('save').onclick = save;
  $('copy').onclick = () => navigator.clipboard.writeText($('publicLink').href).then(() => status('Link copied.'), () => status('Could not copy. Press and hold the link instead.', true));
  $('files').onchange = async e => {
    const chosen = [...e.target.files];
    e.target.value = '';
    setBusy(true);
    const errors = [];
    for (const [i, file] of chosen.entries()) {
      status(`Preparing photo ${i + 1} of ${chosen.length}…`);
      try {
        const blob = await shrink(file), name = newName(file.name);
        pending.set(name, { blob, url: URL.createObjectURL(blob) });
        draft.photos.push(name);
      } catch (err) { errors.push(err.message); }
    }
    if (draft.photos.length > 1 && saved.photos.length < 2) draft.slideshow = true;
    setBusy(false); render();
    status(errors.join(' ') || 'Press Save to TV when you are ready.', errors.length > 0);
  };
  function resize() {
    if (draft.size !== 'custom') [draft.width, draft.height] = SIZES[draft.size];
    const long = Math.max(draft.width, draft.height), short = Math.min(draft.width, draft.height);
    [draft.width, draft.height] = draft.orientation === 'portrait' ? [short, long] : [long, short];
  }
  $('slideshow').onchange = e => { draft.slideshow = e.target.checked; render(); };
  $('seconds').oninput = e => { draft.seconds = Number(e.target.value); updateButtons(); };
  $('orientation').onchange = e => { draft.orientation = e.target.value; resize(); render(); };
  $('size').onchange = e => { draft.size = e.target.value; resize(); render(); };
  for (const id of ['width', 'height']) $(id).onchange = e => {
    draft[id] = Number(e.target.value);
    draft.orientation = draft.height > draft.width ? 'portrait' : 'landscape';
    render();
  };
  $('fit').onchange = e => { draft.fit = e.target.value; render(); };
  $('rotate').onchange = e => { draft.rotate = Number(e.target.value); render(); };
  addEventListener('beforeunload', e => { if (busy || dirty()) e.preventDefault(); });

  if (token) open(screen, true); else $('login').hidden = false;
})();
