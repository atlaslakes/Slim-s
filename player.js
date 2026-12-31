/* Shared player for every screen. Reads config.json next to the page that loads it. */
(function () {
  'use strict';
  var CONFIG_CHECK_MS = 60000;      // look for new photos/settings
  var CODE_CHECK_MS = 10 * 60000;   // look for a new version of this file
  var RETRY_MS = 10000;
  var FADE_MS = 800;
  var SCRIPT_URL = document.currentScript.src;
  var CACHE_KEY = 'screen-config:' + location.pathname;

  var css = document.createElement('style');
  css.textContent =
    '*{margin:0;padding:0;box-sizing:border-box}' +
    'html,body{width:100%;height:100%;overflow:hidden;background:#000}' +
    '#stage{position:absolute;left:50%;top:50%;overflow:hidden;background:#000}' +
    '#stage img{position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;transition:opacity ' + FADE_MS + 'ms ease-in-out}' +
    '#stage img.on{opacity:1}' +
    '#note{position:absolute;top:0;left:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#666;font:32px sans-serif}';
  document.head.appendChild(css);
  var stage = document.createElement('div');
  stage.id = 'stage';
  document.body.appendChild(stage);

  var config = null, configText = null, run = 0, timer = null;

  function layout() {
    if (!config) return;
    var w = config.width || 1920, h = config.height || 1080, r = config.rotate || 0;
    var turned = r === 90 || r === 270;
    var scale = Math.min(innerWidth / (turned ? h : w), innerHeight / (turned ? w : h));
    stage.style.width = w + 'px';
    stage.style.height = h + 'px';
    stage.style.transform = 'translate(-50%,-50%) rotate(' + r + 'deg) scale(' + scale + ')';
  }
  addEventListener('resize', layout);

  function load(name) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = reject;
      img.style.objectFit = config.fit === 'contain' ? 'contain' : 'cover';
      img.src = 'assets/' + encodeURIComponent(name);
    });
  }

  function swapIn(img) {
    var old = Array.prototype.slice.call(stage.children);
    stage.appendChild(img);
    img.getBoundingClientRect();    // commit opacity:0 so the fade runs
    img.classList.add('on');
    setTimeout(function () { old.forEach(function (el) { if (el.parentNode) el.parentNode.removeChild(el); }); }, FADE_MS + 50);
  }

  function start() {
    var mine = ++run;               // anything from an older run stops itself
    clearTimeout(timer);
    layout();
    var photos = config.photos || [];
    if (!config.slideshow) photos = photos.slice(0, 1);
    if (!photos.length) {
      stage.innerHTML = '<div id="note">No photos on this screen yet</div>';
      return;
    }
    var hold = Math.max(1, Number(config.seconds) || 30) * 1000;
    var shown = null, failures = 0;

    function show(i) {
      load(photos[i]).then(function (img) {
        if (mine !== run) return;
        failures = 0;
        if (shown !== i) { swapIn(img); shown = i; }
        if (photos.length > 1) timer = setTimeout(show, hold, (i + 1) % photos.length);
      }, function () {
        if (mine !== run) return;
        // Skip a broken photo; once all have failed, pause before trying again.
        failures++;
        timer = setTimeout(show, failures % photos.length ? 0 : RETRY_MS, (i + 1) % photos.length);
      });
    }
    show(0);
  }

  function apply(text) {
    if (text === configText) return;
    config = JSON.parse(text);      // throws on a bad file, leaving the timer alone
    configText = text;
    start();
  }

  function getText(url) {
    // XMLHttpRequest rather than fetch: signage displays can have old browsers.
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('GET', url + '?t=' + Date.now());
      x.timeout = 20000;
      x.onload = function () { if (x.status === 200) resolve(x.responseText); else reject(new Error('HTTP ' + x.status)); };
      x.onerror = x.ontimeout = reject;
      x.send();
    });
  }

  function checkConfig() {
    getText('config.json').then(function (text) {
      apply(text);
      try { localStorage.setItem(CACHE_KEY, text); } catch (e) {}
      setTimeout(checkConfig, CONFIG_CHECK_MS);
    }).catch(function () {
      if (!config) {
        try { var saved = localStorage.getItem(CACHE_KEY); if (saved) apply(saved); } catch (e) {}
      }
      setTimeout(checkConfig, RETRY_MS);
    });
  }
  checkConfig();

  var code = null;
  function checkCode() {
    getText(SCRIPT_URL).then(function (text) {
      if (code !== null && text !== code) location.reload();
      code = text;
    }).catch(function () {});
  }
  checkCode();
  setInterval(checkCode, CODE_CHECK_MS);
})();
