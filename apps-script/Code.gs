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
// The corporate policy only allows "Anyone" for files in the shared drive IT made
// for this (PARENT_ID), so the script project itself must live there too. Analysts
// see responses and documents as members of that shared drive.

var SOURCE = 'https://raw.githubusercontent.com/evlmark/high-med-risk-survey/PASTE_COMMIT_SHA_HERE/apps-script/dist/';
var ROOT_NAME = 'Plata EDD — respuestas web';
// Shared drive "ext_Platform App" (or any folder ID); '' = the owner's My Drive.
var PARENT_ID = '0AFN8rdX3vOQhUk9PVA';
var TIME_ZONE = 'America/Mexico_City';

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
  } finally {
    lock.releaseLock();
  }
  CacheService.getScriptCache().remove('sub:' + token);
  return true;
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
  Logger.log('Folder: ' + folder.getUrl() + '\nSpreadsheet: ' + book.getUrl());
}
