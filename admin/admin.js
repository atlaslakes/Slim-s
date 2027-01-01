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
  let screens = [], folders = [];   // [{ id, name, folder }] and [{ id, name }]; a screen's id is its link and never changes
  let logo = null;                  // the business's logo file, from screens.json
  let configs = {};                 // screen id -> settings, for the wall of TVs
  const firstSeen = {};             // blob id -> commit, so unchanged photos keep one cached address
  let playing = true, playTimer = null;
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
    if (map['screens.json']) return { folders: [], ...await readJson(map['screens.json']) };
    return { name: biz.name, folders: [], screens: Object.keys(map).filter(f => /^[^/]+\/config\.json$/.test(f)).map(f => ({ id: f.split('/')[0], name: f.split('/')[0] })) };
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

  function storedUrl(id, name) {
    const path = `${id}/assets/${name}`, at = firstSeen[files[path]] = firstSeen[files[path]] || head;
    return `https://raw.githubusercontent.com/${biz.repo}/${at}/${id}/assets/${encodeURIComponent(name)}`;
  }
  const photoUrl = name => pending.has(name) ? pending.get(name).url : storedUrl(screen, name);

  /* ---------- Page ---------- */
  // Resolves to true/false, or to the typed text when `typing` holds the starting text.
  function ask(question, yes, typing) {
    const box = $('ask'), typed = typing !== undefined;
    $('askText').textContent = question; $('askYes').textContent = yes;
    $('askName').hidden = !typed; $('askName').value = typing || '';
    box.returnValue = '';
    box.showModal();
    if (typed) $('askName').select();
    return new Promise(done => box.addEventListener('close', () => {
      const ok = box.returnValue === 'yes';
      done(typed ? (ok ? $('askName').value.trim() : '') : ok);
    }, { once: true }));
  }
  const canLeave = async () => !dirty() || ask('Discard unsaved changes on this screen?', 'Discard');
  let hideStatus;
  function status(text, error) {
    $('status').textContent = text; $('status').className = error ? 'error' : '';
    clearTimeout(hideStatus);
    if (!error && !text.endsWith('…')) hideStatus = setTimeout(() => { $('status').textContent = ''; }, 7000);
  }
  const dirty = () => !!draft && (pending.size > 0 || removed.size > 0 || JSON.stringify(draft) !== JSON.stringify(saved));

  function button(text, label, onclick, disabled) {
    const b = document.createElement('button');
    b.textContent = text; b.setAttribute('aria-label', label); b.onclick = onclick; b.disabled = !!disabled;
    return b;
  }
  function el(tag, cls, ...kids) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.append(...kids);
    return e;
  }
  function photoItem(name, buttons) {
    const img = el('img'), pick = el('button', 'thumb', img);
    img.loading = 'lazy'; img.src = photoUrl(name); img.alt = '';
    pick.setAttribute('aria-label', `Preview ${name}`);
    pick.onclick = () => { selected = name; playing = false; render(); };
    const li = el('li', 'photo', pick, el('span', '', name), ...buttons);
    li.dataset.name = name;
    return li;
  }
  function move(i, by) {
    const p = draft.photos;
    [p[i], p[i + by]] = [p[i + by], p[i]];
    render();
  }

  /* ---------- Virtual TVs ---------- */
  function tv(config) {
    const glass = el('div', 'glass'), box = el('div', 'tv ' + (config.height > config.width ? 'tall' : 'wide'), glass);
    glass.style.aspectRatio = `${config.width} / ${config.height}`;
    return box;
  }
  function showOn(glass, url, fit) {
    for (const img of glass.querySelectorAll('img')) img.style.objectFit = fit;
    if (glass.dataset.url === (url || '')) return;
    glass.dataset.url = url || '';
    if (!url) return glass.replaceChildren(el('span', '', 'No photos yet'));
    const img = el('img');
    img.alt = ''; img.style.objectFit = fit;
    img.onload = () => {
      if (glass.dataset.url !== url) return;
      const old = [...glass.children];
      glass.append(img); img.getBoundingClientRect(); img.classList.add('on');
      setTimeout(() => old.forEach(o => o.remove()), 700);
    };
    img.onerror = () => { if (glass.dataset.url === url) glass.replaceChildren(el('span', '', 'Photo could not load')); };
    img.src = url;
  }
  const summary = c => !c.photos.length ? 'No photos'
    : c.slideshow && c.photos.length > 1 ? `${c.photos.length} photos, ${c.seconds} seconds each` : '1 photo';

  function card(s) {
    const c = configs[s.id] || DEFAULTS, box = tv(c), b = el('button', 'card ' + (c.height > c.width ? 'tall' : 'wide'), box, el('strong', '', s.name), el('small', '', summary(c)));
    showOn(box.firstChild, c.photos[0] && storedUrl(s.id, c.photos[0]), c.fit);
    b.onclick = () => open(s.id);
    return b;
  }

  // Folders with "drive" in their name are drawn outdoors, on a drive-thru menu stand.
  const isDrive = folder => !!folder && /drive/i.test(folder.name);

  function wall(folder, items) {
    const name = folder ? folder.name : 'Not in a folder', tools = el('div', 'tools');
    tools.append(button('+ Screen', `Add a screen to ${name}`, () => addScreen(folder)));
    if (folder) tools.append(button('Rename', `Rename folder ${name}`, () => renameFolder(folder)), button('Delete', `Delete folder ${name}`, () => deleteFolder(folder)));
    const drive = isDrive(folder);
    return el('section', drive ? 'wall drive' : 'wall', el('div', 'bar', el('h2', '', name), tools),
      items.length ? el('div', drive ? 'tvs stand' : 'tvs', ...items.map(card)) : el('p', '', 'No screens in this folder yet.'));
  }

  function renderHome() {
    const known = new Set(folders.map(f => f.id)), loose = screens.filter(s => !known.has(s.folder));
    $('bizName').textContent = biz.name;
    $('empty').hidden = screens.length + folders.length > 0;
    $('walls').replaceChildren(...folders.map(f => wall(f, screens.filter(s => s.folder === f.id))), ...(loose.length ? [wall(null, loose)] : []));
  }

  function renderFrame() {
    $('business').replaceChildren(...list.map(b => new Option(b.name || b.repo, b.repo)), new Option('Add a business…', ''));
    $('business').value = biz.repo;
    // Each business shows its own logo, or its name if it has none.
    const at = logo && (firstSeen[files[logo]] = firstSeen[files[logo]] || head), url = logo && `https://raw.githubusercontent.com/${biz.repo}/${at}/${logo}`;
    $('brandName').textContent = biz.name; $('brandName').hidden = !!logo; $('brandLogo').hidden = !logo;
    if (logo && $('brandLogo').getAttribute('src') !== url) $('brandLogo').src = url;
    $('brandLogo').alt = biz.name; $('brand').hidden = false;
    $('pagesNote').hidden = hasPages && !isPrivate;
    $('privateNote').hidden = !isPrivate;
    $('pagesLink').href = `https://github.com/${biz.repo}/settings/pages`;
    $('editor').hidden = !draft; $('home').hidden = !!draft;
    $('login').hidden = true; $('app').hidden = false; $('account').hidden = false;
  }

  function playNext() {
    clearTimeout(playTimer);
    const p = draft ? draft.photos : [], can = !!draft && draft.slideshow && p.length > 1;
    $('play').hidden = !can; $('play').textContent = playing ? 'Pause preview' : 'Play preview';
    for (const li of $('photos').children) li.classList.toggle('current', li.dataset.name === selected);
    if (can && playing) playTimer = setTimeout(() => {
      selected = p[(p.indexOf(selected) + 1) % p.length];
      showOn($('preview').querySelector('.glass'), photoUrl(selected), draft.fit);
      playNext();
    }, Math.max(3, draft.seconds || 30) * 1000);
  }

  function renderPreview() {
    const holder = $('preview'), shape = `${draft.width}x${draft.height}`;
    if (holder.dataset.shape !== shape || !holder.firstChild) { holder.replaceChildren(tv(draft)); holder.dataset.shape = shape; }
    const drive = isDrive(folders.find(f => f.id === screens.find(s => s.id === screen).folder));
    $('stageWall').classList.toggle('drive', drive); holder.classList.toggle('stand', drive);
    holder.style.setProperty('--ratio', draft.width / draft.height);
    showOn(holder.querySelector('.glass'), selected && photoUrl(selected), draft.fit);
    playNext();
  }

  function render() {
    renderFrame();
    if (!draft) { clearTimeout(playTimer); renderHome(); return updateButtons(); }
    const p = draft.photos, me = screens.find(s => s.id === screen);
    $('screenName').textContent = me.name;
    $('folder').replaceChildren(new Option('Not in a folder', ''), ...folders.map(f => new Option(f.name, f.id)), new Option('New folder…', '+'));
    $('folder').value = folders.some(f => f.id === me.folder) ? me.folder : '';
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
    renderPreview();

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

  // Opens a screen of the current business, or the wall of all its TVs without an id.
  async function open(id, force) {
    if (busy) return;
    if (!force && !await canLeave()) return;
    const mine = biz, from = screen;
    setBusy(true); status('Loading…');
    try {
      const info = await gh('');
      branch = info.default_branch || 'main'; hasPages = info.has_pages; isPrivate = info.private;
      const repo = await readRepo(), before = files || {};
      const all = await readScreens(repo.files);
      const pick = all.screens.some(s => s.id === id) ? id : null;
      const changed = all.screens.filter(s => (pick ? s.id === pick : true) && !(configs[s.id] && before[s.id + '/config.json'] === repo.files[s.id + '/config.json']));
      head = repo.head; files = repo.files; screens = all.screens; folders = all.folders;
      logo = /^[\w.-]+\.(png|jpe?g|webp)$/i.test(all.logo || '') && files[all.logo] ? all.logo : null;
      if (all.name) biz.name = all.name;
      await Promise.all(changed.map(async s => { configs[s.id] = await readConfig(s.id); }));
      if (pick) configs = { [pick]: configs[pick] };      // the wall reads the rest again
      clearDraft();
      screen = pick; saved = pick && configs[pick]; draft = saved && structuredClone(saved); selected = null;
      if (from !== pick) { playing = true; scrollTo(0, 0); }
      localStorage.setItem(LAST, biz.repo);
      if (list.includes(biz)) writeList();
      const hash = pick ? '#' + pick : '';
      if (location.hash !== hash) history.pushState(null, '', location.pathname + location.search + hash);
      render(); status('');
      return true;
    } catch (e) {
      status(e.message, true);
      if (e.status === 401) signOut(true);
      else if ($('app').hidden) showLogin(mine.repo);     // keep a remembered token; reloading tries again
    } finally { setBusy(false); }
  }

  async function openBusiness(b, id) {
    if (busy) return;
    if (!await canLeave()) { $('business').value = biz.repo; return; }
    clearDraft(); watching++;
    biz = b; draft = saved = null; screen = null; screens = []; folders = []; configs = {}; files = null;
    $('app').hidden = true;
    return open(id, true);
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

  // Changes names and folders only: no screen's link, photos or settings.
  async function updateList(message, change, done) {
    setBusy(true); status('Saving…');
    try {
      let all;
      await commit(message, async now => {
        all = await readScreens(now.files);
        change(all);
        return [file('screens.json', json({ ...all, name: all.name || biz.name }))];
      });
      screens = all.screens; folders = all.folders;
      setBusy(false); render(); status(done);
    } catch (e) { setBusy(false); render(); status(e.message, true); }
  }

  async function askName(question, yes, current, others) {
    const name = await ask(question, yes, current);
    if (!name || name === current) return;
    if (others.some(o => o.name !== current && same(o.name, name))) { status(`"${name}" is already used. Choose another name.`, true); return; }
    return name;
  }
  const find = (items, id) => {
    const item = items.find(i => i.id === id);
    if (!item) throw new Error('Someone else just deleted this. Reload the page.');
    return item;
  };
  const newFolder = name => ({ id: 'f' + Date.now().toString(36), name });

  async function addFolder() {
    const name = await askName('Name the folder, for example Drive thru or Patio.', 'Create folder', '', folders);
    if (name) await updateList(`Add ${name} folder`, all => { all.folders.push(newFolder(name)); }, `${name} was created.`);
  }
  async function renameFolder(f) {
    const name = await askName('New name for this folder:', 'Rename', f.name, folders);
    if (name) await updateList(`Rename ${f.name} folder to ${name}`, all => { find(all.folders, f.id).name = name; }, `Renamed to ${name}.`);
  }
  async function deleteFolder(f) {
    if (!await ask(`Delete the folder ${f.name}? Its screens are kept and keep playing.`, 'Delete folder')) return;
    await updateList(`Delete ${f.name} folder`, all => {
      all.folders = all.folders.filter(x => x.id !== f.id);
      all.screens.forEach(s => { if (s.folder === f.id) delete s.folder; });
    }, `${f.name} was deleted. Its screens were kept.`);
  }
  async function renameScreen() {
    const id = screen, name = await askName('New name for this screen. Its TV link stays the same.', 'Rename', screenName(id), screens);
    if (name) await updateList(`Rename ${screenName(id)} to ${name}`, all => { find(all.screens, id).name = name; }, `Renamed to ${name}. The TV link did not change.`);
  }
  async function moveScreen(to) {
    const id = screen;
    let made;
    if (to === '+') {
      const name = await askName('Name the folder, for example Drive thru or Patio.', 'Create folder', '', folders);
      if (!name) return render();
      made = newFolder(name);
    }
    await updateList(`Move ${screenName(id)} to another folder`, all => {
      const s = find(all.screens, id);
      if (made && !all.folders.some(f => f.id === made.id)) all.folders.push(made);
      if (to) s.folder = made ? made.id : find(all.folders, to).id; else delete s.folder;
    }, 'Moved. The TV link did not change.');
  }

  async function addScreen(folder) {
    if (busy || !await canLeave()) return;
    const name = await askName('Name the new screen, for example Lobby or Window.', 'Add screen', '', screens);
    if (!name) return;
    setBusy(true); status('Adding…');
    let id; const configText = json(DEFAULTS);
    try {
      await commit(`Add ${name} screen`, async now => {
        const all = await readScreens(now.files);
        const taken = new Set([...Object.keys(now.files).map(f => f.split('/')[0].toLowerCase()), 'admin', ...all.screens.map(s => s.id)]);
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'screen';
        id = base;
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        const added = { id, name, ...(folder && all.folders.some(f => f.id === folder.id) ? { folder: folder.id } : {}) };
        return [file(`${id}/index.html`, PAGE), file(`${id}/config.json`, configText),
          file('screens.json', json({ ...all, name: all.name || biz.name, screens: [...all.screens, added] }))];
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
          file('screens.json', json({ ...all, name: all.name || biz.name, screens: all.screens.filter(s => s.id !== id) }))];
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
    $('app').hidden = true; $('login').hidden = false; $('brand').hidden = true;
    $('account').hidden = !list.length || !biz;
    $('repo').value = repo || ''; $('repoBox').open = !!repo;
    $('back').hidden = !list.length;
  }

  function signOut(keepMessage) {
    list = list.filter(b => b !== biz); writeList();
    clearTimeout(playTimer);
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
    if (!await canLeave()) { e.target.value = biz.repo; return; }
    clearDraft(); clearTimeout(playTimer); draft = saved = null; status(''); showLogin();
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
  $('renameScreen').onclick = renameScreen;
  $('folder').onchange = e => moveScreen(e.target.value);
  $('addFolder').onclick = addFolder;
  $('addScreen').onclick = () => addScreen();
  $('all').onclick = () => open();
  $('play').onclick = () => { playing = !playing; playNext(); };
  addEventListener('popstate', async () => {
    const id = location.hash.slice(1) || null;
    if (!biz || $('app').hidden || id === screen) return;
    if (!await open(id)) history.pushState(null, '', location.pathname + location.search + (screen ? '#' + screen : ''));
  });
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
  $('seconds').oninput = e => { draft.seconds = Number(e.target.value); updateButtons(); playNext(); };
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
  if (start) openBusiness(start, location.hash.slice(1)); else showLogin();
})();
