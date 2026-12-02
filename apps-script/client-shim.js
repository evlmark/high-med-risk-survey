// Runs in the Apps Script web app page before survey-edd-common.js. build.js points
// that file's submit and success steps here, so the questionnaire code stays the
// same as on the website: instead of POST /api/submit, files go to Drive one by
// one and the answers (with file links in place of the file contents) go to the
// response spreadsheet.
(function () {
  var PARALLEL_UPLOADS = 3;

  function call(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) {
      var runner = google.script.run.withSuccessHandler(resolve).withFailureHandler(reject);
      runner[fn].apply(runner, args);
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

  window.EDD_SUBMIT = function (url, init) {
    var payload = JSON.parse(init.body);
    var answers = payload.answers;
    var files = findFiles(answers, []);
    var signature = answers.signature;
    if (typeof signature === 'string' && signature.indexOf('data:') === 0) {
      files.push({ fileName: 'signature.png', mimeType: 'image/png', fileBase64: signature.split(',')[1], isSignature: true });
    }

    return call('beginSubmission', payload.surveyType, answers.companyName || '').then(function (token) {
      return pool(files, PARALLEL_UPLOADS, function (f) {
        return call('uploadFile', token, f.fileName, f.mimeType, f.fileBase64).then(function (saved) {
          delete f.fileBase64;
          f.fileUrl = saved.url;
          if (f.isSignature) answers.signature = saved.url;
        });
      }).then(function () {
        return call('finishSubmission', token, payload);
      });
    }).then(function () {
      return { ok: true };
    });
  };

  // Same screen as success.html, shown in place: the page cannot navigate inside
  // the Apps Script frame.
  window.EDD_ON_SUCCESS = function () {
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
