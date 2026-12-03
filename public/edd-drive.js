// Sends an EDD questionnaire to Google Drive (the Apps Script in apps-script/Code.gs)
// instead of the website's POST /api/submit. survey-edd-common.js calls
// window.EDD_SUBMIT and window.EDD_ON_SUCCESS when they exist: files go to Drive one
// by one, then the answers (with file links in place of the file contents) go to the
// response spreadsheet.
//
// Two places load it:
// - the Apps Script web app pages (build.js inlines it): calls go through
//   google.script.run, and the success screen is shown in place;
// - the website's /edd/<form> pages (server.js adds it): calls are POSTs to the web
//   app URL in <meta name="edd-endpoint">. Those requests carry no Google cookies, so
//   they work whatever Google accounts the browser is signed in to (opening the web
//   app itself while signed in to an account without access fails with a Drive error).
(function () {
  // Each upload is one Apps Script call of a few seconds (mostly Drive), so several
  // run at once; Apps Script allows 30 simultaneous executions per script.
  var PARALLEL_UPLOADS = 6;

  // ?lang=es|en picks the language (i18n.js reads it from localStorage).
  try {
    var lang = new URLSearchParams(window.location.search).get('lang');
    if (lang === 'es' || lang === 'en') localStorage.setItem('surveyLang', lang);
  } catch (e) { /* storage blocked: the page keeps its default language */ }

  var meta = document.querySelector('meta[name="edd-endpoint"]');
  var endpoint = meta && meta.getAttribute('content');

  function call(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (window.google && google.script && google.script.run) {
      return new Promise(function (resolve, reject) {
        var runner = google.script.run.withSuccessHandler(resolve).withFailureHandler(reject);
        runner[fn].apply(runner, args);
      });
    }
    // A string body is sent as text/plain: no CORS preflight, which Apps Script
    // cannot answer. The reply comes from script.googleusercontent.com with CORS open.
    return fetch(endpoint, { method: 'POST', body: JSON.stringify({ fn: fn, args: args }) })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (out) {
        if (!out.ok) throw new Error(out.error || 'Request failed');
        return out.result;
      });
  }

  // Every { fileName, fileBase64, mimeType } object anywhere in the answers.
  function findFiles(value, out) {
    if (Array.isArray(value)) value.forEach(function (v) { findFiles(v, out); });
    else if (value && typeof value === 'object') {
      if (typeof value.fileBase64 === 'string') out.push(value);
      else Object.keys(value).forEach(function (k) { findFiles(value[k], out); });
    }
    return out;
  }

  // Runs task(item) for every item, at most `limit` at a time.
  function pool(items, limit, task) {
    var next = 0;
    function worker() {
      if (next >= items.length) return Promise.resolve();
      var item = items[next++];
      return task(item).then(worker);
    }
    var workers = [];
    for (var i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
    return Promise.all(workers);
  }

  // Progress on the submit button, so a long upload does not look stuck.
  function progress(key, vars) {
    var btn = document.querySelector('#survey-form button[type="submit"]');
    if (!btn || !window.I18N) return;
    btn.textContent = window.I18N.t(key).replace(/\{(\w+)\}/g, function (m, k) { return vars && k in vars ? vars[k] : m; });
  }

  window.EDD_SUBMIT = function (url, init) {
    var payload = JSON.parse(init.body);
    var answers = payload.answers;
    var files = findFiles(answers, []);
    var signature = answers.signature;
    if (typeof signature === 'string' && signature.indexOf('data:') === 0) {
      files.push({ fileName: 'signature.png', mimeType: 'image/png', fileBase64: signature.split(',')[1], isSignature: true });
    }

    var done = 0;
    if (files.length) progress('btn.uploading', { done: 0, total: files.length });
    return call('beginSubmission', payload.surveyType, answers.companyName || '').then(function (token) {
      return pool(files, PARALLEL_UPLOADS, function (f) {
        return call('uploadFile', token, f.fileName, f.mimeType, f.fileBase64).then(function (saved) {
          delete f.fileBase64;
          f.fileUrl = saved.url;
          if (f.isSignature) answers.signature = saved.url;
          progress('btn.uploading', { done: ++done, total: files.length });
        });
      }).then(function () {
        progress('btn.finishing');
        return call('finishSubmission', token, payload);
      });
    }).then(function () {
      return { ok: true };
    });
  };

  // On the website: the usual success page. In the Apps Script frame, which cannot
  // navigate, the same screen (EDD_SUCCESS_HTML, from build.js) replaces the form.
  window.EDD_ON_SUCCESS = function () {
    if (!window.EDD_SUCCESS_HTML) {
      window.location.replace('/success.html');
      return;
    }
    var title = document.querySelector('.header h1');
    if (title) title.setAttribute('data-i18n', 'success.title');
    var form = document.getElementById('survey-form');
    var screen = document.createElement('div');
    screen.innerHTML = window.EDD_SUCCESS_HTML;
    form.parentNode.replaceChild(screen.firstElementChild, form);
    if (window.I18N && window.I18N.applyTranslations) window.I18N.applyTranslations(document);
    window.scrollTo(0, 0);
  };
})();
