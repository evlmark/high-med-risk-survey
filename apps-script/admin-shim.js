// Runs in the Apps Script admin page before the website's admin.js (unchanged apart
// from file links, see build.js). It answers admin.js's /api/admin/* requests with
// google.script.run calls to Code.gs, turns the PDF and CSV links into downloads,
// loads photo thumbnails from Drive and adds "Download all (ZIP)". Instead of the
// website's login it asks for the admin password (checked by Code.gs).
(function () {
  function call(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) {
      var runner = google.script.run.withSuccessHandler(resolve).withFailureHandler(reject);
      runner[fn].apply(runner, args);
    });
  }

  function jsonResponse(body, status) {
    return new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
  }

  var lastDetail = null;

  var realFetch = window.fetch;
  window.fetch = function (url, opts) {
    url = String(url);
    if (url.indexOf('/api/admin/') !== 0) return realFetch.apply(this, arguments);
    var u = new URL(url, 'https://admin.invalid');
    var path = u.pathname;
    var body = opts && opts.body ? JSON.parse(opts.body) : {};
    var m;
    var p;
    if (path === '/api/admin/me') {
      // admin.js waits here until the password is accepted.
      p = call('adminMe').then(function (me) {
        return (me.unlocked ? Promise.resolve() : passwordGate(me)).then(function () {
          return { authenticated: true, email: me.email, allowedDomains: [] };
        });
      });
    } else if (path === '/api/admin/logout') {
      p = call('adminLogout').then(function () {
        call('adminMe').then(function (me) { passwordGate(me).then(reopen); });
        return { ok: true };
      });
    } else if (path === '/api/admin/submissions') {
      p = call('adminList', u.searchParams.get('type') || '', u.searchParams.get('q') || '')
        .then(function (subs) { return { submissions: subs }; });
    } else if ((m = path.match(/^\/api\/admin\/submissions\/([^/]+)\/docs-attached$/))) {
      p = call('adminSetDocs', decodeURIComponent(m[1]), body.attached === true)
        .then(function (v) { return { ok: true, docsAttached: v }; });
    } else if ((m = path.match(/^\/api\/admin\/submissions\/([^/]+)$/))) {
      p = call('adminDetail', decodeURIComponent(m[1])).then(function (d) {
        lastDetail = d.submission;
        return d;
      });
    } else {
      return Promise.resolve(jsonResponse({ error: 'not found' }, 404));
    }
    return p.then(function (b) { return jsonResponse(b); }, function (err) {
      showError(err);
      return jsonResponse({ error: String((err && err.message) || err) }, 500);
    });
  };

  // The admin password screen; resolves once Code.gs accepts the password.
  var gate = null;
  function passwordGate(me) {
    if (gate) return gate.promise;
    var main = document.getElementById('main-view');
    var mainWasHidden = main.hidden;
    main.hidden = true;
    var box = document.createElement('form');
    box.className = 'login-form';
    box.innerHTML =
      '<p class="login-google-user"></p>' +
      '<label class="login-label">Admin password <input type="password" autocomplete="current-password" required></label>' +
      '<button type="submit" class="btn btn-primary">Log in</button>' +
      '<p class="error-message" hidden></p>';
    box.querySelector('.login-google-user').textContent = 'Signed in as ' + me.email;
    var input = box.querySelector('input');
    var error = box.querySelector('.error-message');
    var button = box.querySelector('button');
    function fail(text) { error.textContent = text; error.hidden = false; }
    if (!me.configured) {
      fail('No admin password is set yet. Add the script property ADMIN_PASSWORD in the Apps Script project (Project Settings → Script properties), then reload this page.');
      input.disabled = button.disabled = true;
    }
    document.querySelector('.page').appendChild(box);
    input.focus();
    gate = {};
    gate.promise = new Promise(function (resolve) {
      box.addEventListener('submit', function (e) {
        e.preventDefault();
        button.disabled = true;
        error.hidden = true;
        call('adminLogin', input.value).then(function () {
          box.remove();
          gate = null;
          main.hidden = mainWasHidden;
          resolve();
        }, function (err) {
          button.disabled = false;
          input.value = '';
          input.focus();
          fail(String((err && err.message) || err));
        });
      });
    });
    return gate.promise;
  }

  // Back to the list after logging in again (logout or an expired session).
  function reopen() {
    document.getElementById('login-view').hidden = true;
    document.getElementById('main-view').hidden = false;
    document.getElementById('logout-btn').hidden = false;
    document.getElementById('list-view').hidden = false;
    document.getElementById('detail-view').hidden = true;
    document.getElementById('refresh-btn').click();
  }

  function showError(err) {
    var msg = String((err && err.message) || err);
    if (msg === 'Password required') {
      call('adminMe').then(function (me) { passwordGate(me).then(reopen); });
      return;
    }
    var bar = document.getElementById('shim-error');
    if (!bar) {
      bar = document.createElement('p');
      bar.id = 'shim-error';
      bar.className = 'error-message';
      document.querySelector('.page').prepend(bar);
    }
    bar.textContent = msg === 'Not allowed'
      ? 'This account cannot open the admin panel. Use your corporate Google account.'
      : 'Error: ' + msg;
  }

  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.target = '_self';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
  }

  function base64Blob(b64, type) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: type });
  }

  function safeName(s) { return String(s || '').replace(/:/g, '-').replace(/[\\/*?"<>|\r\n]+/g, ' ').trim() || 'response'; }

  // The detail view as on screen (thumbnails and signature are data URLs by now).
  function detailPdf() {
    var html = document.getElementById('detail-meta').outerHTML +
      '<table>' + document.getElementById('detail-tbody').innerHTML + '</table>';
    return call('adminPdf', html);
  }

  function setBusy(el, text) {
    el.dataset.label = el.dataset.label || el.textContent;
    el.textContent = text || el.dataset.label;
    el.classList.toggle('is-busy', !!text);
  }

  // PDF and CSV links point at the website's API; make them downloads here.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="/api/admin/"]');
    if (!a) return;
    e.preventDefault();
    var href = a.getAttribute('href');
    if (a.classList.contains('is-busy')) return;
    if (/\/pdf$/.test(href)) {
      setBusy(a, 'Preparing PDF…');
      detailPdf().then(function (b64) {
        download(base64Blob(b64, 'application/pdf'), safeName(lastDetail && (lastDetail.id + ' ' + lastDetail.company_name)) + '.pdf');
      }, showError).then(function () { setBusy(a); });
    } else if (/export\.csv/.test(href)) {
      var type = new URL(href, 'https://admin.invalid').searchParams.get('type') || '';
      setBusy(a, 'Exporting…');
      call('adminCsv', type).then(function (csv) {
        download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'edd-submissions' + (type ? '-' + type : '') + '-' + new Date().toISOString().slice(0, 10) + '.csv');
      }, showError).then(function () { setBusy(a); });
    }
  }, true);

  // Photo thumbnails (build.js turns <img src="/api/admin/files/ID"> into data-thumb)
  // and the folder link, once admin.js has drawn the detail.
  new MutationObserver(function () {
    addFolderLink();
    var imgs = document.querySelectorAll('img[data-thumb]:not([data-loading])');
    Array.prototype.forEach.call(imgs, function (img) {
      img.setAttribute('data-loading', '1');
      call('adminThumb', img.getAttribute('data-thumb')).then(function (src) { if (src) img.src = src; });
    });
  }).observe(document.documentElement, { childList: true, subtree: true });

  function addFolderLink() {
    var meta = document.getElementById('detail-meta');
    if (!lastDetail || !meta || !lastDetail.folder_url || meta.querySelector('.folder-link')) return;
    if (meta.textContent.indexOf('#' + lastDetail.id + ' ') < 0) return; // not drawn yet
    var div = document.createElement('div');
    div.className = 'folder-link';
    div.innerHTML = '<a href="" target="_blank" rel="noopener">Open the documents folder in Drive</a>';
    div.firstChild.href = lastDetail.folder_url;
    meta.appendChild(div);
  }

  // One archive: the answers as PDF plus every file of the response folder.
  function downloadAll(btn) {
    if (!lastDetail || btn.classList.contains('is-busy')) return;
    var id = lastDetail.id;
    var zip = new JSZip();
    var used = {};
    function unique(name) {
      var n = name;
      for (var i = 2; used[n.toLowerCase()]; i++) n = name.replace(/(\.[^.]*)?$/, ' (' + i + ')$1');
      used[n.toLowerCase()] = true;
      return n;
    }
    setBusy(btn, 'Preparing…');
    var archiveName;
    detailPdf().then(function (pdf) {
      zip.file(unique('Answers ' + id + '.pdf'), pdf, { base64: true });
      return call('adminFolderFiles', id);
    }).then(function (folder) {
      archiveName = safeName(folder.name);
      var files = folder.files;
      var done = 0;
      var next = 0;
      function worker() {
        if (next >= files.length) return Promise.resolve();
        var f = files[next++];
        return call('adminFile', f.id).then(function (got) {
          zip.file(unique(safeName(got.name)), got.base64, { base64: true });
          done++;
          setBusy(btn, 'Downloading ' + done + '/' + files.length + '…');
        }).then(worker);
      }
      return Promise.all([worker(), worker(), worker()]);
    }).then(function () {
      setBusy(btn, 'Zipping…');
      return zip.generateAsync({ type: 'blob' });
    }).then(function (blob) {
      download(blob, archiveName + '.zip');
    }, showError).then(function () { setBusy(btn); });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('zip-btn');
    if (btn) btn.addEventListener('click', function () { downloadAll(btn); });
  });
})();
