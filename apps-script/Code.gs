// Plata EDD questionnaires as a Google Apps Script web app: the same pages as the
// website (public/*-edd.html), answers in a Google Sheet, documents in Drive.
// Respondents need no Google account.
//
// The pages are built by apps-script/build.js into apps-script/dist/ and read from
// GitHub at SOURCE (pinned to one commit), then cached for 6 hours.
//
// Setup: paste this file into an Apps Script project (with SOURCE pointing at the
// commit to serve) → Deploy → New deployment → Web app, "Execute as: Me", "Who has
// access: Anyone". Links: <web app URL>?form=basic | advanced | full, optionally
// &lang=en. setup() (or the first response) creates the folder ROOT_NAME inside
// PARENT_ID with one spreadsheet (a tab per questionnaire) and a folder per response.
//
// Clients get the website's links (survey-empresa.up.railway.app/edd/basic | advanced
// | full, see server.js): those pages post to this web app's doPost without Google
// cookies. Opening the web app itself fails with a Drive error in a browser signed in
// to a Google account that cannot open this script (a personal Gmail, say).
//
// External access: the public deployment belongs to pyme.forms@dif.tech, an account
// IT put in an OU that may share outside the company (other accounts can only offer
// "Anyone within Tecnologias Diffiere"). The project and the responses live in the
// shared drive PARENT_ID; analysts see them as members of that drive.
//
// Admin panel: <URL>?page=admin of a second deployment, "Execute as: User accessing
// the web app", "Who has access: Anyone within Tecnologias Diffiere". It is the
// website's admin panel (built by build.js) reading the spreadsheet and folders with
// the viewer's own Drive access, so who sees what follows the shared drive's members.
// The admin functions refuse to run unless the caller runs them as themselves, which
// rules out the public deployment (it runs as its owner).

var SOURCE = 'https://raw.githubusercontent.com/evlmark/high-med-risk-survey/PASTE_COMMIT_SHA_HERE/apps-script/dist/';
var ROOT_NAME = 'Plata EDD — respuestas web';
// Shared drive "ext_Platform App" (or any folder ID); '' = the owner's My Drive.
var PARENT_ID = '0AFN8rdX3vOQhUk9PVA';
var TIME_ZONE = 'America/Mexico_City';
// Who gets an email for every new response ([] = nobody).
var NOTIFY_EMAILS = ['mark.evlampiev@dif.tech', 'itzel.robledo@dif.tech', 'anatoly.belostotskiy@dif.tech'];
// The admin deployment's /exec URL, linked from that email ('' = no link).
var ADMIN_URL = 'https://script.google.com/a/macros/dif.tech/s/AKfycbyMAVdYZYYogfZXiu_W5Lcw5yONS7Bh6gu8b-hKJy5OIBXmhS77d8ki5cIPnhqwRK3NMw/exec';
var ADMIN_DOMAINS = ['dif.tech', 'bancoplata.mx'];

var PAGES = {
  basic: 'basic-edd.html',
  advanced: 'advanced-edd.html',
  full: 'full-edd.html',
};
var SURVEYS = {
  basic_edd: 'Basic EDD',
  advanced_edd: 'Advanced EDD',
  full_edd: 'Basic + Advanced EDD',
};

var MAX_FILE_BYTES = 10 * 1024 * 1024; // same as the website
var MAX_FILES = 61;                    // 60 documents + the signature
var TOKEN_TTL = 6 * 60 * 60;           // seconds a started response stays open

// ---- Pages ----

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.page === 'admin') return adminPage_();
  var file = PAGES[p.form];
  if (!file) {
    return HtmlService.createHtmlOutput('<p style="font-family:sans-serif">Not found.</p>').setTitle('Plata Negocios');
  }
  var html = loadPage_(file);
  if (p.lang === 'es' || p.lang === 'en') {
    // i18n.js reads the language from localStorage; a ?lang= link sets it first.
    html = html.replace('<!--LANG-->', '<script>try{localStorage.setItem("surveyLang","' + p.lang + '")}catch(e){}</script>');
  }
  return HtmlService.createHtmlOutput(html)
    .setTitle(p.lang === 'en' ? 'Additional questions' : 'Preguntas adicionales')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// The same three calls as google.script.run, for the website's /edd/<form> pages
// (public/edd-drive.js): POST {fn, args} as text, answer {ok, result | error}.
var POST_CALLS = { beginSubmission: beginSubmission, uploadFile: uploadFile, finishSubmission: finishSubmission };

function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!POST_CALLS.hasOwnProperty(req.fn)) throw new Error('Unknown call');
    out = { ok: true, result: POST_CALLS[req.fn].apply(null, Array.isArray(req.args) ? req.args : []) };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// Script cache values are limited to 100 KB, so a page is stored in chunks.
function loadPage_(file) {
  var cache = CacheService.getScriptCache();
  var key = SOURCE + file;
  var count = Number(cache.get(key + '#n'));
  if (count) {
    var keys = [];
    for (var i = 0; i < count; i++) keys.push(key + '#' + i);
    var got = cache.getAll(keys);
    if (Object.keys(got).length === count) return keys.map(function (k) { return got[k]; }).join('');
  }
  var html = UrlFetchApp.fetch(SOURCE + file).getContentText('UTF-8');
  var CHUNK = 30000; // characters; at most 3 bytes each in UTF-8
  var parts = {};
  var n = 0;
  for (var start = 0; start < html.length; start += CHUNK) parts[key + '#' + n++] = html.slice(start, start + CHUNK);
  parts[key + '#n'] = String(n);
  cache.putAll(parts, 21600);
  return html;
}

// ---- Submitting (called from the page with google.script.run) ----

// Opens a response: makes its Drive folder and returns a token for the uploads.
function beginSubmission(surveyType, companyName) {
  if (!SURVEYS[surveyType]) throw new Error('Unknown questionnaire');
  var parent = childFolder_(rootFolder_(), SURVEYS[surveyType]);
  var stamp = Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd HH:mm');
  var company = String(companyName || '').replace(/[\r\n\/\\]+/g, ' ').trim().slice(0, 80) || '—';
  var folder = parent.createFolder(stamp + ' — ' + company);
  var token = Utilities.getUuid();
  CacheService.getScriptCache().put('sub:' + token, JSON.stringify({ folder: folder.getId(), type: surveyType, files: 0 }), TOKEN_TTL);
  return token;
}

function uploadFile(token, fileName, mimeType, base64) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var sub;
  try {
    sub = openSubmission_(token);
    if (sub.files >= MAX_FILES) throw new Error('Too many files');
    sub.files++;
    CacheService.getScriptCache().put('sub:' + token, JSON.stringify(sub), TOKEN_TTL);
  } finally {
    lock.releaseLock();
  }
  var bytes = Utilities.base64Decode(String(base64 || ''));
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error('File too big');
  var name = String(fileName || 'file').replace(/[\r\n\/\\]+/g, '_').slice(0, 150);
  var file = DriveApp.getFolderById(sub.folder).createFile(Utilities.newBlob(bytes, String(mimeType || 'application/octet-stream'), name));
  return { url: file.getUrl() };
}

// Writes the answers (file contents already replaced by Drive links) as one row.
function finishSubmission(token, payload) {
  var sub = openSubmission_(token);
  payload = payload || {};
  if (payload.surveyType !== sub.type) throw new Error('Wrong questionnaire');
  var answers = payload.answers || {};
  stripFileContents_(answers);

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sheet = surveySheet_(SURVEYS[sub.type]);
    var row = {
      'Fecha': Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd HH:mm:ss'),
      'Idioma': payload.language === 'en' ? 'EN' : 'ES',
      'Carpeta de documentos': DriveApp.getFolderById(sub.folder).getUrl(),
    };
    Object.keys(answers).forEach(function (k) { row[k] = formatValue_(answers[k]); });
    row['JSON'] = JSON.stringify(answers);
    appendRow_(sheet, row);
    var rowUrl = sheet.getParent().getUrl() + '#gid=' + sheet.getSheetId() + '&range=A' + sheet.getLastRow();
  } finally {
    lock.releaseLock();
  }
  CacheService.getScriptCache().remove('sub:' + token);
  notify_(sub.type, answers.companyName, row['Carpeta de documentos'], rowUrl);
  return true;
}

// A short email with links only: the answers and documents stay in Drive.
function notify_(type, company, folderUrl, rowUrl) {
  if (!NOTIFY_EMAILS.length) return;
  try {
    var name = String(company || '—').replace(/[\r\n]+/g, ' ').slice(0, 100);
    var links = [['Documentos', folderUrl], ['Respuestas (fila en la hoja)', rowUrl]];
    if (ADMIN_URL) links.push(['Panel de administración', ADMIN_URL + '?page=admin']);
    MailApp.sendEmail({
      to: NOTIFY_EMAILS.join(','),
      subject: 'Nueva respuesta EDD: ' + SURVEYS[type] + ' — ' + name,
      name: 'Plata EDD',
      body: 'Nueva respuesta: ' + SURVEYS[type] + '\nEmpresa: ' + name + '\n\n' +
        links.map(function (l) { return l[0] + ': ' + l[1]; }).join('\n'),
      htmlBody: '<p>Nueva respuesta: <b>' + esc_(SURVEYS[type]) + '</b><br>Empresa: <b>' + esc_(name) + '</b></p><p>' +
        links.map(function (l) { return '<a href="' + esc_(l[1]) + '">' + esc_(l[0]) + '</a>'; }).join('<br>') + '</p>',
    });
  } catch (e) {
    console.error('Notification failed: ' + e); // the response is saved either way
  }
}

function esc_(s) {
  return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
}

function openSubmission_(token) {
  var raw = CacheService.getScriptCache().get('sub:' + String(token));
  if (!raw) throw new Error('This response has expired. Please submit the form again.');
  return JSON.parse(raw);
}

// Never store base64 in the sheet, even if a page sends some.
function stripFileContents_(value) {
  if (Array.isArray(value)) value.forEach(stripFileContents_);
  else if (value && typeof value === 'object') {
    delete value.fileBase64;
    Object.keys(value).forEach(function (k) { stripFileContents_(value[k]); });
  }
}

// One cell per answer: lists joined by commas, records one per line, files as links.
// A record inside a list (a supplier, a UBO) stays on its own line, fields split by "; ".
function formatValue_(v, fieldSep) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) {
    if (v.every(function (x) { return x === null || typeof x !== 'object'; })) return v.join(', ');
    return v.map(function (x, i) { return (i + 1) + ') ' + formatValue_(x, '; '); }).join('\n');
  }
  if (typeof v === 'object') {
    if (v.fileUrl) return v.fileName + ': ' + v.fileUrl;
    return Object.keys(v).map(function (k) {
      var inner = formatValue_(v[k]);
      if (inner === '' || inner === false) return null;
      return k + ': ' + (String(inner).indexOf('\n') >= 0 ? '\n' + inner : inner);
    }).filter(function (x) { return x !== null; }).join(fieldSep || '\n');
  }
  return v;
}

// Adds columns for keys the sheet has not seen yet, then appends the row.
function appendRow_(sheet, row) {
  var width = sheet.getLastColumn();
  var header = width ? sheet.getRange(1, 1, 1, width).getValues()[0] : [];
  var added = Object.keys(row).filter(function (k) { return header.indexOf(k) < 0; });
  if (added.length) {
    // Keep JSON as the last column.
    var jsonAt = header.indexOf('JSON');
    if (jsonAt >= 0) {
      sheet.insertColumnsBefore(jsonAt + 1, added.length);
      sheet.getRange(1, jsonAt + 1, 1, added.length).setValues([added]);
    } else {
      sheet.getRange(1, header.length + 1, 1, added.length).setValues([added]);
    }
    sheet.getRange(1, 1, 1, sheet.getLastColumn()).setFontWeight('bold');
    sheet.setFrozenRows(1);
    width = sheet.getLastColumn();
    header = sheet.getRange(1, 1, 1, width).getValues()[0];
  }
  var values = header.map(function (k) {
    var v = row.hasOwnProperty(k) ? row[k] : '';
    // A leading = + - @ would be read as a formula.
    if (typeof v === 'string' && /^[=+\-@]/.test(v)) v = "'" + v;
    if (typeof v === 'string' && v.length > 49000) v = v.slice(0, 49000) + '…';
    return v;
  });
  sheet.appendRow(values);
}

// ---- Drive and Sheets ----

// Property names include PARENT_ID, so changing it starts a new folder and
// spreadsheet there instead of writing to the old ones.
function propKey_(name) { return PARENT_ID ? name + ':' + PARENT_ID : name; }

function rootFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(propKey_('rootFolderId'));
  if (id) {
    try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) { /* deleted: make a new one */ }
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    id = props.getProperty(propKey_('rootFolderId'));
    if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* fall through */ } }
    var folder = PARENT_ID ? DriveApp.getFolderById(PARENT_ID).createFolder(ROOT_NAME) : DriveApp.createFolder(ROOT_NAME);
    props.setProperty(propKey_('rootFolderId'), folder.getId());
    return folder;
  } finally {
    lock.releaseLock();
  }
}

function childFolder_(parent, name) {
  var found = parent.getFoldersByName(name);
  return found.hasNext() ? found.next() : parent.createFolder(name);
}

// Called inside the script lock.
function surveySheet_(tabName) {
  var props = PropertiesService.getScriptProperties();
  var book = null;
  var id = props.getProperty(propKey_('spreadsheetId'));
  if (id) { try { book = SpreadsheetApp.openById(id); } catch (e) { book = null; } }
  if (!book) {
    book = SpreadsheetApp.create(ROOT_NAME);
    DriveApp.getFileById(book.getId()).moveTo(rootFolder_());
    props.setProperty(propKey_('spreadsheetId'), book.getId());
    book.getSheets()[0].setName(tabName);
  }
  return book.getSheetByName(tabName) || book.insertSheet(tabName);
}

// Run from the editor: makes the folder and the spreadsheet (a tab per
// questionnaire) before the first response and logs where they are.
function setup() {
  var folder = rootFolder_();
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    Object.keys(SURVEYS).forEach(function (type) {
      childFolder_(folder, SURVEYS[type]);
      var sheet = surveySheet_(SURVEYS[type]);
      if (!sheet.getLastColumn()) {
        sheet.getRange(1, 1, 1, 4).setValues([['Fecha', 'Idioma', 'Carpeta de documentos', 'JSON']]).setFontWeight('bold');
        sheet.setFrozenRows(1);
      }
    });
  } finally {
    lock.releaseLock();
  }
  var book = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty(propKey_('spreadsheetId')));
  book.setSpreadsheetTimeZone(TIME_ZONE); // dates read back by the admin panel
  Logger.log('Folder: ' + folder.getUrl() + '\nSpreadsheet: ' + book.getUrl());
}

// Run from the editor: sends the notification email with sample links.
function testNotification() {
  notify_('basic_edd', 'Prueba de notificación', 'https://drive.google.com/', 'https://docs.google.com/');
}

// ---- Admin panel (google.script.run from dist/admin.html) ----

var DOCS_COL = 'Caso revisado';
var ID_PREFIX = { basic_edd: 'B', advanced_edd: 'A', full_edd: 'F' };

// The caller's email, if they may use the admin panel: a corporate account running
// the script as itself (in the public deployment the script runs as its owner).
function adminIdentity_() {
  var active = Session.getActiveUser().getEmail();
  var domain = (String(active).split('@')[1] || '').toLowerCase();
  if (!active || active !== Session.getEffectiveUser().getEmail() || ADMIN_DOMAINS.indexOf(domain) < 0) {
    throw new Error('Not allowed');
  }
  return active;
}

// ...who has also entered the admin password in the last ADMIN_SESSION_HOURS.
function adminUser_() {
  var email = adminIdentity_();
  var pw = adminPassword_();
  if (!pw.hash || CacheService.getUserCache().get('adminSession') !== pw.hash) throw new Error('Password required');
  return email;
}

// Admin password: set ADMIN_PASSWORD in Project Settings → Script properties. It is
// replaced by a salted hash (ADMIN_PASSWORD_HASH/_SALT) the next time anyone opens
// the panel; setting ADMIN_PASSWORD again changes it and ends every open session.
var ADMIN_SESSION_HOURS = 8;
var ADMIN_MAX_FAILS = 5; // then 15 minutes locked out, per user

function sha256_(s) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8));
}

function adminPassword_() {
  var props = PropertiesService.getScriptProperties();
  var plain = props.getProperty('ADMIN_PASSWORD');
  if (plain) {
    var salt = Utilities.getUuid();
    props.setProperties({ ADMIN_PASSWORD_SALT: salt, ADMIN_PASSWORD_HASH: sha256_(salt + plain) });
    props.deleteProperty('ADMIN_PASSWORD');
  }
  return { salt: props.getProperty('ADMIN_PASSWORD_SALT'), hash: props.getProperty('ADMIN_PASSWORD_HASH') };
}

function adminLogin(password) {
  adminIdentity_();
  var pw = adminPassword_();
  if (!pw.hash) throw new Error('No admin password is set');
  var cache = CacheService.getUserCache();
  var fails = Number(cache.get('adminFails')) || 0;
  if (fails >= ADMIN_MAX_FAILS) throw new Error('Too many attempts. Try again in 15 minutes.');
  Utilities.sleep(300);
  if (sha256_(pw.salt + String(password || '')) !== pw.hash) {
    cache.put('adminFails', String(fails + 1), 15 * 60);
    throw new Error('Invalid password');
  }
  cache.remove('adminFails');
  cache.put('adminSession', pw.hash, ADMIN_SESSION_HOURS * 3600);
  return true;
}

function adminLogout() {
  adminIdentity_();
  CacheService.getUserCache().remove('adminSession');
  return true;
}

function adminPage_() {
  try { adminIdentity_(); } catch (e) {
    return HtmlService.createHtmlOutput('<p style="font-family:sans-serif">Not found.</p>').setTitle('Plata Negocios');
  }
  return HtmlService.createHtmlOutput(loadPage_('admin.html'))
    .setTitle('EDD Admin')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function adminBook_() {
  var id = PropertiesService.getScriptProperties().getProperty(propKey_('spreadsheetId'));
  if (!id) throw new Error('No responses yet');
  return SpreadsheetApp.openById(id);
}

function idFromUrl_(url) {
  var m = String(url || '').match(/[-\w]{25,}/);
  return m ? m[0] : null;
}

// Sheets turns "yyyy-MM-dd HH:mm:ss" into a date; either way, an ISO string.
function isoDate_(v) {
  if (v instanceof Date) return v.toISOString();
  var m = String(v || '').match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(:\d{2})?)$/);
  if (!m) return String(v || '');
  return new Date(m[1] + 'T' + m[2] + (m[3] ? '' : ':00') + Utilities.formatDate(new Date(), TIME_ZONE, 'XXX')).toISOString();
}

// One response as the website's admin panel expects it. The answers come from the
// JSON column; if that was cut short, from the per-question columns.
function adminRecord_(type, header, values, rowNumber) {
  var cell = function (name) { var i = header.indexOf(name); return i < 0 ? '' : values[i]; };
  var answers;
  try { answers = JSON.parse(cell('JSON')); } catch (e) {
    answers = {};
    header.forEach(function (k, i) { if (['Fecha', 'Idioma', 'Carpeta de documentos', 'JSON', DOCS_COL].indexOf(k) < 0) answers[k] = values[i]; });
  }
  return {
    id: ID_PREFIX[type] + '-' + rowNumber,
    survey_type: type,
    company_name: answers.companyName || '',
    legal_rep_name: answers.legalRepName || '',
    email: '',
    language: cell('Idioma') === 'EN' ? 'en' : 'es',
    docs_attached: cell(DOCS_COL) === true,
    created_at: isoDate_(cell('Fecha')),
    folder_url: cell('Carpeta de documentos'),
    answers: answers,
  };
}

// "B-12" -> the Basic EDD tab, row 12.
function adminLocate_(id) {
  var m = String(id).match(/^([A-Z])-(\d+)$/);
  var type = m && Object.keys(ID_PREFIX).filter(function (t) { return ID_PREFIX[t] === m[1]; })[0];
  var row = m ? Number(m[2]) : 0;
  var sheet = type && adminBook_().getSheetByName(SURVEYS[type]);
  if (!sheet || row < 2 || row > sheet.getLastRow()) throw new Error('Not found');
  return { type: type, sheet: sheet, row: row };
}

function adminLoad_(id) {
  var loc = adminLocate_(id);
  var width = loc.sheet.getLastColumn();
  var header = loc.sheet.getRange(1, 1, 1, width).getValues()[0];
  var values = loc.sheet.getRange(loc.row, 1, 1, width).getValues()[0];
  return adminRecord_(loc.type, header, values, loc.row);
}

function adminMe() {
  var email = adminIdentity_();
  var pw = adminPassword_();
  var unlocked = !!pw.hash && CacheService.getUserCache().get('adminSession') === pw.hash;
  return { email: email, configured: !!pw.hash, unlocked: unlocked };
}

// Newest first; q searches the full answers (like the website's deep search).
function adminList(type, q) {
  adminUser_();
  var book = adminBook_();
  var needle = String(q || '').trim().toLowerCase();
  var out = [];
  Object.keys(SURVEYS).forEach(function (t) {
    if (type && type !== t) return;
    var sheet = book.getSheetByName(SURVEYS[t]);
    if (!sheet || sheet.getLastRow() < 2) return;
    var values = sheet.getDataRange().getValues();
    for (var r = 1; r < values.length; r++) {
      if (needle && values[r].join('\n').toLowerCase().indexOf(needle) < 0) continue;
      var rec = adminRecord_(t, values[0], values[r], r + 1);
      delete rec.answers;
      out.push(rec);
    }
  });
  out.sort(function (a, b) { return a.created_at < b.created_at ? 1 : -1; });
  return out;
}

// The answers with a Drive file id next to every file link, the signature as an
// image, and the files of the response folder (for sizes and photo thumbnails).
function adminDetail(id) {
  adminUser_();
  var rec = adminLoad_(id);
  (function walk(v) {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (v.fileUrl) v.fileId = idFromUrl_(v.fileUrl);
      Object.keys(v).forEach(function (k) { walk(v[k]); });
    }
  })(rec.answers);
  var sig = rec.answers.signature;
  if (typeof sig === 'string' && idFromUrl_(sig) && sig.indexOf('data:') !== 0) {
    try {
      var blob = DriveApp.getFileById(idFromUrl_(sig)).getBlob();
      rec.answers.signature = 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
    } catch (e) { /* leave the link */ }
  }
  var files = [];
  try {
    var it = DriveApp.getFolderById(idFromUrl_(rec.folder_url)).getFiles();
    while (it.hasNext()) {
      var f = it.next();
      files.push({ id: f.getId(), file_name: f.getName(), mime_type: f.getMimeType(), size: f.getSize(), hash: null });
    }
  } catch (e) { /* folder gone or no access */ }
  return { submission: rec, files: files };
}

// Stored in a "Caso revisado" column (added before JSON the first time).
function adminSetDocs(id, attached) {
  adminUser_();
  var loc = adminLocate_(id);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sheet = loc.sheet;
    var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    var col = header.indexOf(DOCS_COL) + 1;
    if (!col) {
      var jsonAt = header.indexOf('JSON');
      col = jsonAt >= 0 ? jsonAt + 1 : header.length + 1;
      if (jsonAt >= 0) sheet.insertColumnBefore(col);
      sheet.getRange(1, col).setValue(DOCS_COL).setFontWeight('bold');
    }
    sheet.getRange(loc.row, col).setValue(attached === true);
  } finally {
    lock.releaseLock();
  }
  return attached === true;
}

// The folder's files for "Download all", and its name for the archive.
function adminFolderFiles(id) {
  adminUser_();
  var folder = DriveApp.getFolderById(idFromUrl_(adminLoad_(id).folder_url));
  var files = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    files.push({ id: f.getId(), name: f.getName(), size: f.getSize() });
  }
  return { name: folder.getName(), files: files };
}

// Any file the caller can open themselves (the script runs with their access).
function adminFile(fileId) {
  adminUser_();
  var blob = DriveApp.getFileById(fileId).getBlob();
  return { name: blob.getName(), mimeType: blob.getContentType(), base64: Utilities.base64Encode(blob.getBytes()) };
}

function adminThumb(fileId) {
  adminUser_();
  var file = DriveApp.getFileById(fileId);
  var blob = null;
  try { blob = file.getThumbnail(); } catch (e) { /* none */ }
  if (!blob && file.getSize() <= 3 * 1024 * 1024) blob = file.getBlob();
  if (!blob) return null;
  return 'data:' + (blob.getContentType() || 'image/png') + ';base64,' + Utilities.base64Encode(blob.getBytes());
}

// The detail view as shown on screen, turned into a PDF.
function adminPdf(bodyHtml) {
  adminUser_();
  var html = '<html><head><meta charset="utf-8"><style>' +
    'body{font-family:Arial,sans-serif;font-size:10pt;color:#111}table{border-collapse:collapse;width:100%}' +
    'th,td{border:1px solid #ccc;padding:5px;vertical-align:top;text-align:left}th{width:38%;background:#f4f6f8}' +
    '.detail-subhead td{background:#e8eef7;font-weight:bold}.muted,.file-meta{color:#666}.answer-pre{white-space:pre-wrap;font-family:inherit;margin:0}' +
    'img{max-width:180px;max-height:180px;margin:2px}.signature-image{max-width:300px}a{color:#1a56db}' +
    '</style></head><body>' + bodyHtml + '</body></html>';
  var pdf = HtmlService.createHtmlOutput(html).getAs('application/pdf');
  return Utilities.base64Encode(pdf.getBytes());
}

function adminCsv(type) {
  adminUser_();
  var esc = function (v) { var s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  var lines = [['ID', 'Date', 'Type', 'Company', 'Legal representative', 'Case reviewed', 'Documents folder'].join(',')];
  adminList(type, '').forEach(function (r) {
    lines.push([r.id, r.created_at, SURVEYS[r.survey_type], r.company_name, r.legal_rep_name, r.docs_attached ? 'Yes' : 'No', r.folder_url].map(esc).join(','));
  });
  return '﻿' + lines.join('\r\n') + '\r\n';
}
