(function () {
  'use strict';
  const OLD_KEY = 'slims-screens-key', OLD_REPO = 'atlaslakes/Slim-s';   // before there were several businesses
  const STORE = 'screens-businesses', LAST = 'screens-last';
  const DEFAULTS = { photos: [], slideshow: false, seconds: 30, orientation: 'landscape', size: '1080p', width: 1920, height: 1080, fit: 'cover', rotate: 0 };
  const SIZES = { '1080p': [1920, 1080], '4k': [3840, 2160] };
  const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Screen</title>
</head>
<body>
  <script src="../player.js"></script>
</body>
</html>
`;
  const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
  const $ = id => document.getElementById(id);

  let list = readList();            // businesses on this device: { repo, name, token, keep }
  let biz = null;                   // the one that is open
  let branch = 'main', hasPages = true, isPrivate = false;
  let screens = [];                 // [{ id, name }]
  let head, files;                  // commit id and { path: blob id } last read from GitHub
  let screen = null, saved, draft, selected, busy = false;
  let pending = new Map();          // new photo name -> { blob, url }
  let removed = new Set();          // library photos to delete on save

  /* ---------- Businesses on this device ---------- */
  function readList() {
    const read = (store, keep) => { try { return JSON.parse(store.getItem(STORE) || '[]').map(b => ({ ...b, keep })); } catch (e) { return []; } };
    const found = [...read(localStorage, true), ...read(sessionStorage, false)];
    for (const [store, keep] of [[localStorage, true], [sessionStorage, false]]) {
      const old = store.getItem(OLD_KEY);
      if (old && !found.some(b => b.repo === OLD_REPO)) found.push({ repo: OLD_REPO, name: "Slim's", token: old, keep });
    }
    return found;
  }
  function writeList() {
    for (const [store, keep] of [[localStorage, true], [sessionStorage, false]]) {
      store.setItem(STORE, JSON.stringify(list.filter(b => b.keep === keep).map(({ repo, name, token }) => ({ repo, name, token }))));
      store.removeItem(OLD_KEY);
    }
  }
  const site = () => {
    const [owner, repo] = biz.repo.split('/'), host = `${owner.toLowerCase()}.github.io`;
    return `https://${host}/` + (repo.toLowerCase() === host ? '' : repo + '/');
  };
  const repoFrom = text => (text.trim().replace(/^https:\/\/github\.com\//i, '').replace(/(\.git)?\/?$/, '').match(/^[\w.-]+\/[\w.-]+$/) || [])[0];
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();

  /* ---------- GitHub ---------- */
  async function gh(path, method, body) { return call(biz.token, `/repos/${biz.repo}${path}`, method, body); }

  async function call(token, path, method = 'GET', body) {
    let r;
    try {
      r = await fetch('https://api.github.com' + path, {
        method, cache: 'no-store',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
        body: body && JSON.stringify(body)
      });
    } catch (e) { throw new Error('Could not reach GitHub. Check your internet connection.'); }
    if (r.ok) return r.json();
    const message = r.status === 401 ? 'GitHub did not accept this token. It may be wrong or expired.'
      : r.status === 403 || r.status === 404 ? 'This token cannot do that. It needs Contents: Read and write on the business\'s repository.'
      : `GitHub returned an error (${r.status}). Try again.`;
    throw Object.assign(new Error(message), { status: r.status });
  }

  // Does this token have write access? Storing an empty blob changes nothing visible.
  async function canWrite(token, repo) {
    try { await call(token, `/repos/${repo}/git/blobs`, 'POST', { content: '', encoding: 'utf-8' }); return true; }
    catch (e) {
      if (e.status === 409) return true;                       // allowed, but the repository is still empty
      if (e.status === 403 || e.status === 404) return false;
      throw e;
    }
  }

  // A token belongs to one business: find the repository it can change.
  async function findBusinesses(token, hint) {
    if (hint) {
      if (await canWrite(token, hint)) return [hint];
      throw new Error(`This token cannot change ${hint}. Check its repository and Contents permission.`);
    }
    const repos = (await call(token, '/user/repos?per_page=100&sort=pushed')).filter(r => !r.permissions || r.permissions.push).map(r => r.full_name);
    const found = [];
    for (let i = 0; i < repos.length; i += 5) {
      const part = repos.slice(i, i + 5), ok = await Promise.all(part.map(r => canWrite(token, r)));
      found.push(...part.filter((r, n) => ok[n]));
    }
    if (found.length === 1) return found;
    if (!found.length) throw new Error('Could not find a business for this token. Check that it has Contents: Read and write, or enter the repository under "Token not opening the right business?".');
    const ready = [];
    for (const r of found) {
      try { await call(token, `/repos/${r}/contents/screens.json`); ready.push(r); } catch (e) { if (e.status !== 404 && e.status !== 403) throw e; }
    }
    if (ready.length) return ready;
    throw new Error('This token can change several repositories. Make one that selects only the business\'s repository.');
  }

  async function readRepo() {
    let ref;
    try { ref = await gh('/git/ref/heads/' + branch); }
    catch (e) { if (e.status === 409) return { head: null, files: {} }; throw e; }   // empty repository
    const tree = await gh(`/git/trees/${ref.object.sha}?recursive=1`);
    const map = {};
    tree.tree.forEach(f => { if (f.type === 'blob') map[f.path] = f.sha; });
    return { head: ref.object.sha, files: map };
  }

  async function readJson(sha) {
    const blob = await gh('/git/blobs/' + sha);
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(blob.content.replace(/\s/g, '')), c => c.charCodeAt(0))));
  }

  async function readScreens(map) {
    if (map['screens.json']) return readJson(map['screens.json']);
    return { name: biz.name, screens: Object.keys(map).filter(f => /^[^/]+\/config\.json$/.test(f)).map(f => ({ id: f.split('/')[0], name: f.split('/')[0] })) };
  }

  const file = (path, content) => ({ path, mode: '100644', type: 'blob', content });
  const gone = path => ({ path, mode: '100644', type: 'blob', sha: null });
  const json = value => JSON.stringify(value, null, 2) + '\n';

  // Every business has its own copy of the player; bring it up to date with any save.
  async function playerUpdate(map) {
    const r = await fetch('../player.js', { cache: 'no-store' });
    if (!r.ok) throw new Error('Could not load the screen player. Try again.');
    const text = await r.text(), bytes = new TextEncoder().encode(text);
    const all = new Uint8Array([...new TextEncoder().encode(`blob ${bytes.length}\0`), ...bytes]);
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-1', all))].map(b => b.toString(16).padStart(2, '0')).join('');
    return map['player.js'] === sha ? [] : [file('player.js', text)];
  }

  // One commit per change. If someone else saved meanwhile, build on their commit.
  async function commit(message, build) {
    for (let attempt = 1; ; attempt++) {
      let now = await readRepo();
      if (!now.head) {
        await gh('/contents/README.md', 'PUT', { message: 'Set up screens', content: btoa('# Screens\n') });
        now = await readRepo();
      }
      const tree = [...await build(now), ...await playerUpdate(now.files)];
      const made = await gh('/git/trees', 'POST', { base_tree: now.head, tree });
      const c = await gh('/git/commits', 'POST', { message, tree: made.sha, parents: [now.head] });
      try { await gh('/git/refs/heads/' + branch, 'PATCH', { sha: c.sha, force: false }); return; }
      catch (e) { if (e.status !== 422 || attempt === 3) throw e; }
    }
  }

  async function readConfig(id) {
    const sha = files[id + '/config.json'];
    if (!sha) return { ...DEFAULTS };
    return { ...DEFAULTS, ...await readJson(sha) };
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
      : `https://raw.githubusercontent.com/${biz.repo}/${head}/${screen}/assets/${encodeURIComponent(name)}`;
  }

  /* ---------- Page ---------- */
  // Resolves to true/false, or to the typed text when `typing` is set.
  function ask(question, yes, typing) {
    $('askText').textContent = question; $('askYes').textContent = yes;
    $('askName').hidden = !typing; $('askName').value = '';
    const box = $('ask');
    box.returnValue = '';
    box.showModal();
    if (typing) $('askName').focus();
    return new Promise(done => box.addEventListener('close', () => {
      const ok = box.returnValue === 'yes';
      done(typing ? (ok ? $('askName').value : '') : ok);
    }, { once: true }));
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

  function renderFrame() {
    $('business').replaceChildren(...list.map(b => new Option(b.name || b.repo, b.repo)), new Option('Add a business…', ''));
    $('business').value = biz.repo;
    $('tabs').replaceChildren(...screens.map(s => {
      const b = document.createElement('button');
      b.textContent = s.name; b.setAttribute('aria-current', s.id === screen); b.onclick = () => open(s.id);
      return b;
    }), button('+ Add screen', 'Add a screen', addScreen));
    $('pagesNote').hidden = hasPages && !isPrivate;
    $('privateNote').hidden = !isPrivate;
    $('pagesLink').href = `https://github.com/${biz.repo}/settings/pages`;
    $('editor').hidden = !draft; $('empty').hidden = !!draft;
    $('login').hidden = true; $('app').hidden = false; $('account').hidden = false;
  }

  function render() {
    renderFrame();
    if (!draft) return updateButtons();
    const p = draft.photos;
    $('publicLink').href = $('publicLink').textContent = `${site()}${screen}/`;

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
    $('app').inert = $('account').inert = busy;
  }
  function setBusy(on) { busy = on; updateButtons(); $('signIn').disabled = on; }

  function clearDraft() {
    pending.forEach(p => URL.revokeObjectURL(p.url));
    pending = new Map(); removed = new Set();
  }

  // Opens a screen of the current business; without an id, the last one used there.
  async function open(id, force) {
    if (busy) return;
    if (!force && dirty() && !await ask('Discard unsaved changes on this screen?', 'Discard')) return;
    const mine = biz;
    setBusy(true); status('Loading…');
    try {
      const info = await gh('');
      branch = info.default_branch || 'main'; hasPages = info.has_pages; isPrivate = info.private;
      const repo = await readRepo();
      head = repo.head; files = repo.files;
      const all = await readScreens(files);
      screens = all.screens;
      if (all.name) biz.name = all.name;
      const last = localStorage.getItem(LAST + ':' + biz.repo);
      const pick = [id, last].find(x => screens.some(s => s.id === x)) || (screens[0] && screens[0].id) || null;
      const config = pick && await readConfig(pick);
      clearDraft();
      screen = pick; saved = config; draft = config && structuredClone(config); selected = null;
      if (pick) localStorage.setItem(LAST + ':' + biz.repo, pick);
      localStorage.setItem(LAST, biz.repo);
      if (list.includes(biz)) writeList();
      render(); status('');
      return true;
    } catch (e) {
      status(e.message, true);
      if (e.status === 401) signOut(true);
      else if ($('app').hidden) showLogin(mine.repo);     // keep a remembered token; reloading tries again
    } finally { setBusy(false); }
  }

  async function openBusiness(b) {
    if (busy) return;
    if (dirty() && !await ask('Discard unsaved changes on this screen?', 'Discard')) { $('business').value = biz.repo; return; }
    clearDraft(); watching++;
    biz = b; draft = saved = null; screen = null; screens = [];
    $('app').hidden = true;
    return open(null, true);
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
      const configPath = screen + '/config.json', photos = [];
      const configText = json(draft);
      let n = 0;
      const uploads = [...pending].filter(([name]) => draft.photos.includes(name));
      for (const [name, photo] of uploads) {
        status(`Uploading photo ${++n} of ${uploads.length}…`);
        const blob = await gh('/git/blobs', 'POST', { content: await toBase64(photo.blob), encoding: 'base64' });
        photos.push({ path: `${screen}/assets/${name}`, mode: '100644', type: 'blob', sha: blob.sha });
      }
      status('Saving…');
      await commit(`Update ${screenName(screen)} screen`, now => {
        if (now.files[configPath] !== files[configPath])
          throw new Error('Someone else just changed this screen. Press Discard to load their version, then redo your changes.');
        const missing = draft.photos.find(name => !pending.has(name) && !now.files[`${screen}/assets/${name}`]);
        if (missing) throw new Error(`"${missing}" is no longer in the library. Take it off this screen and save again.`);
        const deletes = [...removed].map(name => `${screen}/assets/${name}`).filter(path => now.files[path]).map(gone);
        return [...photos, file(configPath, configText), ...deletes];
      });
      const id = screen;
      setBusy(false);
      if (await open(id, true)) waitUntilLive(id, configText, 'Saved.');
    } catch (e) { status(e.message, true); }
    finally { setBusy(false); }
  }

  const screenName = id => (screens.find(s => s.id === id) || { name: id }).name;

  async function addScreen() {
    if (busy) return;
    if (dirty() && !await ask('Discard unsaved changes on this screen?', 'Discard')) return;
    const name = (await ask('Name the new screen, for example Lobby or Drive 4.', 'Add screen', true) || '').trim();
    if (!name) return;
    if (screens.some(s => same(s.name, name))) return status(`There is already a screen called ${name}.`, true);
    setBusy(true); status('Adding…');
    let id; const configText = json(DEFAULTS);
    try {
      await commit(`Add ${name} screen`, async now => {
        const all = await readScreens(now.files);
        const taken = new Set([...Object.keys(now.files).map(f => f.split('/')[0].toLowerCase()), 'admin', ...all.screens.map(s => s.id)]);
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'screen';
        id = base;
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        return [file(`${id}/index.html`, PAGE), file(`${id}/config.json`, configText),
          file('screens.json', json({ name: all.name || biz.name, screens: [...all.screens, { id, name }] }))];
      });
      setBusy(false);
      if (await open(id, true)) waitUntilLive(id, configText, `${name} was added.`);
    } catch (e) { status(e.message, true); }
    finally { setBusy(false); }
  }

  async function deleteScreen() {
    if (busy || !draft) return;
    const id = screen, name = screenName(id);
    if (!await ask(`Delete ${name} and all its photos? Its TV link will stop working. This cannot be undone here.`, 'Delete screen')) return;
    setBusy(true); status('Deleting…');
    try {
      await commit(`Delete ${name} screen`, async now => {
        const all = await readScreens(now.files);
        return [...Object.keys(now.files).filter(f => f.startsWith(id + '/')).map(gone),
          file('screens.json', json({ name: all.name || biz.name, screens: all.screens.filter(s => s.id !== id) }))];
      });
      setBusy(false); watching++;
      if (await open(null, true)) status(`${name} was deleted.`);
    } catch (e) { status(e.message, true); }
    finally { setBusy(false); }
  }

  let watching = 0;
  async function waitUntilLive(id, text, done) {
    const mine = ++watching, name = screenName(id), base = site();
    if (!hasPages) return status(`${done} Turn on GitHub Pages to get a working TV link.`);
    status(`${done} Waiting for it to go live…`);
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 5000));
      if (mine !== watching) return;
      try {
        const r = await fetch(`${base}${id}/config.json?t=${Date.now()}`, { cache: 'no-store' });
        if (r.ok && await r.text() === text) return status(`${name} is live. The TV updates within about a minute.`);
      } catch (e) {}
    }
    status(`${done} It is not live yet. Check the TV link in a few minutes.`, true);
  }

  function showLogin(repo) {
    $('app').hidden = true; $('login').hidden = false;
    $('account').hidden = !list.length || !biz;
    $('repo').value = repo || ''; $('repoBox').open = !!repo;
    $('back').hidden = !list.length;
  }

  function signOut(keepMessage) {
    list = list.filter(b => b !== biz); writeList();
    biz = null; draft = saved = null; watching++; clearDraft();
    if (!keepMessage) status('');
    if (list.length && !keepMessage) openBusiness(list[0]); else showLogin();
  }

  /* ---------- Events ---------- */
  $('loginForm').onsubmit = async e => {
    e.preventDefault();
    if (busy) return;
    const token = $('token').value.trim(), typed = $('repo').value.trim(), hint = repoFrom(typed), keep = $('remember').checked;
    if (typed && !hint) return status('Enter the repository as owner/name.', true);
    setBusy(true); status('Finding your business…');
    let repos;
    try { repos = await findBusinesses(token, hint); }
    catch (err) { return status(err.message, true); }
    finally { setBusy(false); }
    const added = repos.map(repo => ({ repo, name: repo.split('/')[1], token, keep }));
    list = [...list.filter(b => !repos.some(r => same(r, b.repo))), ...added];
    writeList();
    $('token').value = '';
    await openBusiness(added[0]);
  };
  $('business').onchange = async e => {
    const b = list.find(b => b.repo === e.target.value);
    if (b) return openBusiness(b);
    if (dirty() && !await ask('Discard unsaved changes on this screen?', 'Discard')) { e.target.value = biz.repo; return; }
    clearDraft(); draft = saved = null; status(''); showLogin();
  };
  $('back').onclick = () => openBusiness(biz || list[0]);
  $('newRepo').oninput = () => {
    const repo = repoFrom($('newRepo').value), link = $('tokenLink');
    link.hidden = !repo;
    if (!repo) return;
    const [owner, name] = repo.split('/');
    link.href = 'https://github.com/settings/personal-access-tokens/new?' + new URLSearchParams({
      name: `${name} screens`.slice(0, 40), description: `Upload page for ${repo}. Select only this repository.`, target_name: owner, expires_in: 'none', contents: 'write' });
  };
  $('signout').onclick = async () => { if (!busy && biz && (!dirty() || await ask('Discard unsaved changes and sign out?', 'Sign out'))) signOut(); };
  $('deleteScreen').onclick = deleteScreen;
  $('askYes').onclick = () => $('ask').close('yes');
  $('askNo').onclick = () => $('ask').close();
  $('discard').onclick = () => open(screen);
  $('askName').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('ask').close('yes'); } };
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

  const start = list.find(b => b.repo === localStorage.getItem(LAST)) || list[0];
  if (start) openBusiness(start); else showLogin();
})();
