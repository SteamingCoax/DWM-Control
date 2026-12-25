// Browser side of remote access: one small object, window.RemoteAccess, that an app's
// own bridge builds on. It carries calls to the host (POST /api/rpc/<channel>), receives
// the host's events on one server-sent event stream, and looks after the things every
// remote page needs: going back to sign-in when the session ends, saying so when the
// connection drops, and showing what the host has turned off.
//
//   RemoteAccess.rpc(channel, ...args)   -> Promise of the host's answer (rejects as the desktop call would)
//   RemoteAccess.on(channel, callback)   -> unsubscribe function; callback(payload)
//   RemoteAccess.upload(name, file)      -> Promise; sends a File to an upload the app declares
//   RemoteAccess.pickFile(accept)        -> Promise of a File, or null when dismissed
//   RemoteAccess.readText(file), .download(name, content, type), .notify(text, kind)
//   RemoteAccess.session()               -> Promise of { app, version, hostName, secure, permissions }
//   RemoteAccess.permissions()           -> the latest permissions, or null before they are known
//   RemoteAccess.onPermissions(callback) -> unsubscribe; called whenever the host changes them
//   RemoteAccess.installBadge(selector)  -> adds "Remote" and Sign out to the app's own title bar
//   RemoteAccess.signOut()
//
// It does nothing in the desktop app (where window.electronAPI already exists) unless
// the page asks for it.
(function () {
  'use strict';

  if (window.RemoteAccess) return;

  function randomId() {
    var bytes = new Uint8Array(18);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += alphabet[bytes[i] & 63];
    return out;
  }

  var clientId = randomId();
  var listeners = Object.create(null);   // channel -> array of callbacks
  var permissions = null;                // effective permissions, once known
  var serverEpoch = null;
  var signedOut = false;
  var leaving = false;
  var source = null;
  var started = false;
  var lostTimer = null;
  var lastNotice = { text: '', at: 0 };

  // ─── Notices ──────────────────────────────────────────────────────────────

  function noticeRegion() {
    var region = document.getElementById('remote-notices');
    if (!region && document.body) {
      region = document.createElement('div');
      region.id = 'remote-notices';
      region.className = 'remote-notices';
      region.setAttribute('role', 'status');
      region.setAttribute('aria-live', 'polite');
      document.body.appendChild(region);
    }
    return region;
  }

  function notify(text, kind) {
    var now = Date.now();
    if (text === lastNotice.text && now - lastNotice.at < 8000) return; // polling would repeat it every tick
    lastNotice = { text: text, at: now };
    var region = noticeRegion();
    if (!region) return;
    var item = document.createElement('div');
    item.className = 'remote-notice' + (kind ? ' remote-notice--' + kind : '');
    item.textContent = text;
    region.appendChild(item);
    while (region.children.length > 3) region.removeChild(region.firstChild);
    setTimeout(function () { if (item.parentNode) item.parentNode.removeChild(item); }, 7000);
  }

  // ─── Calls ────────────────────────────────────────────────────────────────

  function goToSignIn() {
    if (signedOut) return;
    signedOut = true;
    window.location.replace('/login');
  }

  function baseHeaders(extra) {
    var headers = { 'X-Remote-Request': '1', 'X-Remote-Client': clientId };
    for (var key in extra) headers[key] = extra[key];
    return headers;
  }

  function readReply(response) {
    if (response.status === 401) {
      goToSignIn();
      throw new Error('Signed out');
    }
    return response.json().catch(function () { return null; }).then(function (body) {
      if (!response.ok || !body) {
        throw new Error((body && body.error) || ('Request failed (' + response.status + ')'));
      }
      if (!body.ok) {
        if (body.notAllowed) notify(body.error, 'warn');
        throw new Error(body.error || 'Request failed');
      }
      var result = body.result;
      if (result && result.notAllowed && result.error) notify(result.error, 'warn');
      return result;
    });
  }

  // A page on its way out (signed out, reloaded, closed) cancels whatever it had in
  // flight, and some browsers report each cancelled request as a failure. Nobody is
  // left to act on those, so they are dropped instead of surfacing as errors.
  function unlessLeaving(error) {
    if (leaving || signedOut) return new Promise(function () {});
    throw error;
  }

  function rpc(channel) {
    var args = Array.prototype.slice.call(arguments, 1);
    return fetch('/api/rpc/' + encodeURIComponent(channel), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: baseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ args: args }),
    }).catch(unlessLeaving).then(readReply);
  }

  function upload(name, file) {
    return fetch('/api/upload/' + encodeURIComponent(name) + '?name=' + encodeURIComponent(file.name || ''), {
      method: 'POST',
      credentials: 'same-origin',
      headers: baseHeaders({ 'Content-Type': 'application/octet-stream' }),
      body: file,
    }).catch(unlessLeaving).then(readReply);
  }

  // ─── Events ───────────────────────────────────────────────────────────────

  function emit(channel, payload) {
    var list = listeners[channel];
    if (!list) return;
    list.slice().forEach(function (callback) {
      try { callback(payload); } catch (error) { console.error(error); }
    });
  }

  function listen(channel) {
    if (!source || source.__channels[channel] || channel.indexOf('remote-') === 0) return; // remote-* are handled below
    source.__channels[channel] = true;
    source.addEventListener(channel, function (event) {
      emit(channel, JSON.parse(event.data));
    });
  }

  function on(channel, callback) {
    if (typeof callback !== 'function') return function () {};
    (listeners[channel] = listeners[channel] || []).push(callback);
    listen(channel);
    return function () {
      var list = listeners[channel] || [];
      var index = list.indexOf(callback);
      if (index !== -1) list.splice(index, 1);
    };
  }

  // off(channel) removes every listener for the channel, as Electron's removeAllListeners
  // does. off(channel, callback) removes only that one, leaving the page's own in place.
  function off(channel, callback) {
    if (typeof callback !== 'function') {
      delete listeners[channel];
      return;
    }
    var list = listeners[channel] || [];
    var index = list.indexOf(callback);
    if (index !== -1) list.splice(index, 1);
  }

  function setConnectionLost(lost) {
    document.documentElement.classList.toggle('remote-connection-lost', lost);
    var banner = document.getElementById('remote-connection-banner');
    if (!banner && lost && document.body) {
      banner = document.createElement('div');
      banner.id = 'remote-connection-banner';
      banner.className = 'remote-connection-banner';
      banner.setAttribute('role', 'alert');
      banner.textContent = 'Connection to the host lost. Reconnecting…';
      document.body.appendChild(banner);
    }
    if (banner) banner.hidden = !lost;
  }

  function session() {
    return fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' }).then(function (response) {
      if (response.status === 401) { goToSignIn(); return null; }
      return response.ok ? response.json() : null;
    }).catch(function () { return null; }).then(function (info) {
      if (info && info.permissions) applyPermissions(info.permissions);
      return info;
    });
  }

  function connectEvents() {
    source = new EventSource('/api/events?client=' + clientId);
    source.__channels = Object.create(null);

    source.addEventListener('open', function () {
      if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
      setConnectionLost(false);
    });

    source.addEventListener('error', function () {
      if (!lostTimer) lostTimer = setTimeout(function () { setConnectionLost(true); }, 3000);
      // A refused stream (signed out, server restarted) is closed for good; a dropped
      // one is retried by the browser on its own.
      if (source.readyState === 2) {
        session().then(function (info) {
          if (info && !signedOut) setTimeout(connectEvents, 2000);
        });
      }
    });

    source.addEventListener('remote-permissions', function (event) {
      applyPermissions(JSON.parse(event.data));
    });

    source.addEventListener('remote-ready', function (event) {
      var payload = JSON.parse(event.data) || {};
      applyPermissions(payload.permissions);
      // The server forgot this tab (it was away too long, or the server restarted and
      // the sign-in survived): whatever it held open for this tab is gone. Start clean.
      if (serverEpoch !== null && payload.epoch !== serverEpoch) {
        window.location.reload();
        return;
      }
      serverEpoch = payload.epoch;
    });

    Object.keys(listeners).forEach(listen);
  }

  // ─── Permissions shown in the page ────────────────────────────────────────

  function applyPermissions(next) {
    if (!next || typeof next !== 'object') return;
    permissions = next;
    var root = document.documentElement;
    var keys = Object.keys(next);
    var off = keys.filter(function (key) { return next[key] !== true; });
    // html.remote-no-<permission> lets the app's own stylesheet dim what is turned off.
    keys.forEach(function (key) { root.classList.toggle('remote-no-' + key, next[key] !== true); });
    var badge = document.getElementById('remote-badge');
    if (badge) {
      var viewOnly = keys.length > 0 && off.length === keys.length;
      badge.textContent = viewOnly ? 'Remote · view only' : (off.length ? 'Remote · limited' : 'Remote');
      badge.title = viewOnly ? 'The host allows viewing only.'
        : (off.length ? 'The host has turned some controls off for remote connections.' : 'Connected over the network with full control.');
    }
    emit('remote-permissions', next);
  }

  function signOut() {
    return fetch('/api/logout', {
      method: 'POST', credentials: 'same-origin', headers: baseHeaders({}),
    }).catch(function () {}).then(goToSignIn);
  }

  // Adds a "Remote" badge and a Sign out button to the app's own title bar.
  function installBadge(containerSelector, buttonClass) {
    function place() {
      var container = document.querySelector(containerSelector);
      if (!container || document.getElementById('remote-badge')) return;
      var badge = document.createElement('span');
      badge.id = 'remote-badge';
      badge.className = 'remote-badge';
      badge.textContent = 'Remote';
      var out = document.createElement('button');
      out.id = 'remote-signout';
      out.type = 'button';
      out.className = (buttonClass ? buttonClass + ' ' : '') + 'remote-signout';
      out.textContent = 'Sign out';
      out.addEventListener('click', signOut);
      container.insertBefore(out, container.firstChild);
      container.insertBefore(badge, container.firstChild);
      if (permissions) applyPermissions(permissions);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', place);
    else place();
  }

  // ─── Files, the browser way ───────────────────────────────────────────────

  // Resolves with the chosen File, or null when the picker is dismissed.
  function pickFile(accept) {
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      input.type = 'file';
      if (accept) input.accept = accept;
      input.style.position = 'fixed';
      input.style.left = '-9999px';
      input.setAttribute('aria-hidden', 'true');
      input.tabIndex = -1;
      var settled = false;
      function finish(file) {
        if (settled) return;
        settled = true;
        window.removeEventListener('focus', onFocus);
        if (input.parentNode) input.parentNode.removeChild(input);
        resolve(file || null);
      }
      // Browsers without the `cancel` event give no signal when the picker is
      // dismissed; the window regaining focus with nothing chosen is the next best.
      function onFocus() {
        setTimeout(function () { if (!input.files || input.files.length === 0) finish(null); }, 1000);
      }
      input.addEventListener('change', function () { finish(input.files && input.files[0]); });
      input.addEventListener('cancel', function () { finish(null); });
      window.addEventListener('focus', onFocus);
      document.body.appendChild(input);
      input.click();
    });
  }

  function readText(file) {
    if (typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('Could not read the file')); };
      reader.readAsText(file);
    });
  }

  function download(name, content, type) {
    var blob = new Blob([content], { type: type || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = String(name || 'download').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(function () {
      if (link.parentNode) link.parentNode.removeChild(link);
      URL.revokeObjectURL(url);
    }, 1000);
  }

  // ─── Start ────────────────────────────────────────────────────────────────

  // Called by the app's bridge once it has decided this page is a remote one.
  function start() {
    if (started) return;
    started = true;
    document.documentElement.setAttribute('data-remote', 'true');
    connectEvents();
    // Closing the stream tells the server this tab is gone; it releases whatever the tab
    // held after a short grace period (a reload reconnects well within it).
    window.addEventListener('pagehide', function () {
      leaving = true;
      if (source) source.close();
    });
    // A page restored from the browser's back/forward cache is in use again.
    window.addEventListener('pageshow', function () { leaving = false; });
  }

  window.RemoteAccess = {
    start: start,
    rpc: rpc,
    on: on,
    off: off,
    upload: upload,
    pickFile: pickFile,
    readText: readText,
    download: download,
    notify: notify,
    session: session,
    permissions: function () { return permissions; },
    onPermissions: function (callback) { return on('remote-permissions', callback); },
    installBadge: installBadge,
    signOut: signOut,
  };
})();
