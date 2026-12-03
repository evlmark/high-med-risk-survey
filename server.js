const express = require('express');
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { pool, initDb } = require('./db');
const auth = require('./auth');
const { buildSubmissionPdf } = require('./pdf');

const app = express();
const port = process.env.PORT || 3333;

// Per-file cap must match the client-side limit in survey.js / survey-high.js.
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_PER_SUBMISSION = 60;

app.set('trust proxy', 1); // behind Railway's proxy (correct req.secure / x-forwarded-proto)
app.disable('x-powered-by');

app.use(helmet({
  // Subresources are same-origin and relative; upgrading them breaks plain-HTTP local dev.
  contentSecurityPolicy: { useDefaults: true, directives: { upgradeInsecureRequests: null } },
  // Cross-origin isolation headers are not needed and block the logo in some embeds.
  crossOriginEmbedderPolicy: false,
}));

// Only /api/submit carries documents. It gets 50 MB so the Advanced EDD survey can
// hold several files per question; the per-survey cap below keeps every other
// survey at the previous 15 MB. All other endpoints take tiny JSON bodies.
const submitJson = express.json({ limit: '50mb' });
const smallJson = express.json({ limit: '100kb' });
app.use(function (req, res, next) {
  return (req.path === '/api/submit' ? submitJson : smallJson)(req, res, next);
});
const SUBMIT_LIMIT_BYTES = { advanced_edd: 50 * 1024 * 1024, full_edd: 50 * 1024 * 1024 };
const SUBMIT_LIMIT_DEFAULT = 15 * 1024 * 1024;

const submitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too many submissions, please try again later' },
});

// Only failed logins count, so a working session is never locked out by its own use.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too many login attempts, please try again later' },
});

// ---- Static files ----
// Only ./public is public. Server sources, internal task documents, design mockups
// and node_modules live outside it and are no longer reachable over HTTP.
// Identifies the running build. Railway sets the commit SHA; locally the boot time
// is enough. Every API response carries it so an admin tab left open across a
// deploy can tell its JavaScript is stale and ask to be reloaded.
const APP_VERSION = process.env.RAILWAY_GIT_COMMIT_SHA || ('boot-' + Date.now());
app.use('/api', function (req, res, next) {
  res.setHeader('X-App-Version', APP_VERSION);
  next();
});

// The admin page loads Google Identity Services (sign-in button in an iframe from
// accounts.google.com). Only this page relaxes the CSP for it; Google's sign-in
// popup also needs an opener policy that allows popups and a referrer that names
// the origin.
const adminPageCsp = helmet.contentSecurityPolicy({
  useDefaults: true,
  directives: {
    upgradeInsecureRequests: null,
    scriptSrc: ["'self'", 'https://accounts.google.com/gsi/client'],
    frameSrc: ['https://accounts.google.com/gsi/'],
    connectSrc: ["'self'", 'https://accounts.google.com/gsi/'],
    styleSrc: ["'self'", 'https:', "'unsafe-inline'", 'https://accounts.google.com/gsi/style'],
  },
});
app.get('/admin.html', adminPageCsp, function (req, res, next) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// /edd/basic | advanced | full: the EDD questionnaires with answers and documents
// going to Google Drive (apps-script/Code.gs) instead of this server. The page is the
// website's own, plus edd-drive.js and the Apps Script web app URL; the browser
// posts to Google directly, so nothing of the response passes through here.
const EDD_DRIVE_ENDPOINT = process.env.EDD_DRIVE_ENDPOINT ||
  'https://script.google.com/macros/s/AKfycbwArJNoK84doNFzQa7P-gKGCfuJ_GGZbZ8fJRZGIx9THSsLnxiFalhymc_b-Z2UsWUqIg/exec';
const EDD_DRIVE_PAGES = { basic: 'basic-edd.html', advanced: 'advanced-edd.html', full: 'full-edd.html' };
const eddDriveCsp = helmet.contentSecurityPolicy({
  useDefaults: true,
  directives: {
    upgradeInsecureRequests: null,
    // The web app answers with a redirect to script.googleusercontent.com.
    connectSrc: ["'self'", 'https://script.google.com', 'https://script.googleusercontent.com'],
  },
});
function escapeAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
app.get('/edd/:form', eddDriveCsp, function (req, res, next) {
  const file = EDD_DRIVE_PAGES[req.params.form];
  if (!file) return next();
  require('fs').readFile(path.join(__dirname, 'public', file), 'utf8', function (err, html) {
    if (err) return next(err);
    const page = html
      .replace('<head>', '<head>\n  <base href="/">\n  <meta name="edd-endpoint" content="' + escapeAttr(EDD_DRIVE_ENDPOINT) + '">')
      // Before i18n.js, so a ?lang= link picks the language.
      .replace('<script src="i18n.js"></script>', '<script src="edd-drive.js"></script>\n  <script src="i18n.js"></script>');
    if (page.indexOf('edd-drive.js') < 0 || page.indexOf('edd-endpoint') < 0) return next(new Error(file + ': could not add edd-drive.js'));
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(page);
  });
});

// The bare domain (plata-negocios.info forwards here): a short note, no links to the
// questionnaires, which clients get from their representative.
app.get('/', function (req, res) {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'home.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
  dotfiles: 'deny',
  index: false, // no directory listing / implicit index.html at "/"
  // Always revalidate pages and scripts so a plain reload picks up a deploy.
  setHeaders: function (res, filePath) {
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// ---- Helpers ----
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SURVEY_TYPES = ['medium', 'high', 'new_company', 'existing_company', 'basic_edd', 'advanced_edd', 'full_edd'];
// Advanced EDD document groups; each holds { files: [{fileName, fileBase64, mimeType}] }.
const EDD_FILE_GROUPS = ['licenses', 'padron', 'vaNotices', 'taxReturn', 'photos'];
const SURVEY_TYPES_WITH_EMAIL = ['medium', 'high'];

// Both the file name and the MIME type come from whatever the client uploaded, and
// both end up in response headers. Header values must be ASCII — a raw "Ñ" survives
// HTTP/1.1 but breaks the HPACK-encoded response behind Railway's HTTP/2 edge, which
// is why "CSF MARTIN QUIÑONES.pdf" would not download.

// RFC 6266: plain ASCII filename for old clients + RFC 5987 UTF-8 form for the rest.
function contentDisposition(fileName) {
  const name = String(fileName || 'file');
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
}

// Accept only a well-formed type/subtype; anything else (empty, non-ASCII, header
// injection attempts) falls back to a generic binary type.
function safeMimeType(mimeType) {
  const mt = String(mimeType || '');
  return /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mt) ? mt : 'application/octet-stream';
}

// Walk the answers payload, pull out base64 file blobs into a descriptor list,
// and strip the base64 from the (deep-copied) answers so the JSONB stays lean.
// Each descriptor carries a setId() that writes the new DB file id back into the
// matching answer object once the row is inserted.
function extractFiles(surveyType, answers) {
  const clean = JSON.parse(JSON.stringify(answers || {}));
  const fds = [];

  function takeMain(obj, field) {
    if (obj && obj.fileBase64) {
      const buffer = Buffer.from(obj.fileBase64, 'base64');
      const fileName = obj.fileName || null;
      const mimeType = obj.mimeType || null;
      delete obj.fileBase64;
      obj.fileId = null;
      fds.push({ field: field, fileName: fileName, mimeType: mimeType, buffer: buffer, setId: function (id) { obj.fileId = id; } });
    }
  }
  function takeSource(obj, field) {
    if (obj && obj.sourceFileBase64) {
      const buffer = Buffer.from(obj.sourceFileBase64, 'base64');
      const fileName = obj.sourceFileName || null;
      const mimeType = obj.sourceMimeType || null;
      delete obj.sourceFileBase64;
      obj.sourceFileId = null;
      fds.push({ field: field, fileName: fileName, mimeType: mimeType, buffer: buffer, setId: function (id) { obj.sourceFileId = id; } });
    }
  }
  // Medium Risk only: Constancia de Situación Fiscal (CSF), one per UBO.
  function takeCsf(obj, field) {
    if (obj && obj.csfFileBase64) {
      const buffer = Buffer.from(obj.csfFileBase64, 'base64');
      const fileName = obj.csfFileName || null;
      const mimeType = obj.csfMimeType || null;
      delete obj.csfFileBase64;
      obj.csfFileId = null;
      fds.push({ field: field, fileName: fileName, mimeType: mimeType, buffer: buffer, setId: function (id) { obj.csfFileId = id; } });
    }
  }

  // The registered-company surveys carry three standalone documents instead of
  // per-UBO uploads; their UBO list holds no files at all.
  // Basic EDD has no documents at all.
  if (surveyType === 'basic_edd') return { clean: clean, fds: fds };

  // Advanced EDD documents; the combined Basic + Advanced survey carries the same ones.
  if (surveyType === 'advanced_edd' || surveyType === 'full_edd') {
    EDD_FILE_GROUPS.forEach(function (key) {
      const group = clean[key];
      if (group && Array.isArray(group.files)) {
        group.files.forEach(function (f, i) { takeMain(f, key + '[' + i + ']'); });
      }
    });
    return { clean: clean, fds: fds };
  }

  if (surveyType === 'new_company' || surveyType === 'existing_company') {
    takeMain(clean.registrationProof, 'registrationProof');
    takeMain(clean.taxOpinion, 'taxOpinion');
    takeMain(clean.complianceProgram, 'complianceProgram');
    return { clean: clean, fds: fds };
  }

  if (Array.isArray(clean.q6)) {
    clean.q6.forEach(function (u, i) {
      takeMain(u, 'q6[' + i + '].proofOfAddress');
      takeSource(u, 'q6[' + i + '].proofOfSourceOfWealth');
      if (surveyType === 'medium') takeCsf(u, 'q6[' + i + '].csf');
    });
  }
  if (surveyType === 'high' && clean.q5_1) {
    (clean.q5_1.generalDirectors || []).forEach(function (d, i) { takeMain(d, 'q5_1.generalDirector[' + i + '].officialId'); });
    (clean.q5_1.boardMembers || []).forEach(function (d, i) { takeMain(d, 'q5_1.boardMember[' + i + '].officialId'); });
  }

  return { clean: clean, fds: fds };
}

// ---- Public: submit a survey ----
app.post('/api/submit', submitLimiter, async function (req, res) {
  try {
    const body = req.body || {};
    const surveyType = SURVEY_TYPES.indexOf(body.surveyType) >= 0 ? body.surveyType : null;
    if (!surveyType) return res.status(400).json({ error: 'invalid surveyType' });

    // The body parser allows 50 MB for the Advanced EDD surveys; hold every other
    // survey to its previous 15 MB so the larger limit is not a general bloat vector.
    const bodyBytes = parseInt(req.headers['content-length'] || '0', 10);
    if (bodyBytes > (SUBMIT_LIMIT_BYTES[surveyType] || SUBMIT_LIMIT_DEFAULT)) {
      return res.status(413).json({ error: 'request too large' });
    }

    const answers = body.answers;
    if (!answers || typeof answers !== 'object') return res.status(400).json({ error: 'missing answers' });

    const language = body.language === 'en' ? 'en' : 'es';
    const legalRepName = (answers.legalRepName || '').toString().trim();
    const email = (answers.email || '').toString().trim();
    if (!legalRepName) return res.status(400).json({ error: 'legalRepName required' });
    // Only the Medium/High surveys ask for an email; the registered-company ones do
    // not have that question, so it is required there only if one was sent anyway.
    if (SURVEY_TYPES_WITH_EMAIL.indexOf(surveyType) >= 0) {
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'valid email required' });
    } else if (email && !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'valid email required' });
    }

    const extracted = extractFiles(surveyType, answers);

    // The browser enforces the same limits, but the endpoint is public: re-check here
    // so a hand-crafted request cannot push oversized blobs into the database.
    if (extracted.fds.length > MAX_FILES_PER_SUBMISSION) {
      return res.status(413).json({ error: 'too many files' });
    }
    const tooBig = extracted.fds.find(function (fd) { return fd.buffer.length > MAX_FILE_BYTES; });
    if (tooBig) {
      return res.status(413).json({ error: 'file too large: ' + (tooBig.fileName || tooBig.field) });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        'INSERT INTO submissions(survey_type, legal_rep_name, email, language, answers) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [surveyType, legalRepName, email, language, JSON.stringify(extracted.clean)]
      );
      const submissionId = ins.rows[0].id;
      for (const fd of extracted.fds) {
        const fr = await client.query(
          'INSERT INTO files(submission_id, field, file_name, mime_type, data) VALUES($1,$2,$3,$4,$5) RETURNING id',
          [submissionId, fd.field, fd.fileName, fd.mimeType, fd.buffer]
        );
        fd.setId(fr.rows[0].id);
      }
      if (extracted.fds.length) {
        await client.query('UPDATE submissions SET answers=$1 WHERE id=$2', [JSON.stringify(extracted.clean), submissionId]);
      }
      await client.query('COMMIT');
      res.json({ ok: true, id: submissionId });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[submit] error:', err.message);
    res.status(500).json({ error: 'could not save submission' });
  }
});

// ---- Admin auth ----
// Two factors: a corporate Google account (ID token from Google Identity Services)
// and ADMIN_PASSWORD. The Google check comes first, so the password can only be
// tried by someone already signed in to an allowed account.
app.post('/api/admin/login', loginLimiter, async function (req, res) {
  const body = req.body || {};
  if (!process.env.ADMIN_PASSWORD) {
    return res.status(500).json({ error: 'ADMIN_PASSWORD is not configured on the server' });
  }
  let email;
  try {
    email = await auth.verifyGoogleCredential(body.credential);
  } catch (err) {
    console.warn('[auth] Google sign-in refused:', err.message);
    if (err.code === 'google_unreachable') return res.status(502).json({ error: 'google_unreachable' });
    return res.status(err.code === 'google_not_allowed' ? 403 : 401).json({ error: err.code || 'google_invalid' });
  }
  if (!auth.checkPassword(body.password)) {
    console.warn('[auth] wrong admin password for', email);
    return res.status(401).json({ error: 'invalid password' });
  }
  console.log('[auth] admin login:', email);
  auth.setSessionCookie(req, res, email);
  res.json({ ok: true, email: email });
});

app.post('/api/admin/logout', function (req, res) {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/admin/me', function (req, res) {
  const email = auth.sessionEmail(req);
  res.json({
    authenticated: !!email,
    email: email || null,
    googleClientId: auth.GOOGLE_CLIENT_ID,
    allowedDomains: auth.ALLOWED_DOMAINS,
  });
});

// ---- Admin data ----
app.get('/api/admin/submissions', auth.requireAdmin, async function (req, res) {
  try {
    const type = req.query.type;
    const q = (req.query.q || '').toString().trim();
    const conds = [];
    const params = [];
    if (SURVEY_TYPES.indexOf(type) >= 0) { params.push(type); conds.push('survey_type=$' + params.length); }
    if (q) {
      // Deep search: the whole answers JSONB cast to text, so a company named only
      // inside the answers (as a provider, client, UBO, shareholder, in the business
      // model text, etc.) is found even when it is not the top-level company/email.
      params.push('%' + q + '%');
      const p = '$' + params.length;
      conds.push('(legal_rep_name ILIKE ' + p + ' OR email ILIKE ' + p +
        ' OR answers->>\'companyName\' ILIKE ' + p + ' OR answers::text ILIKE ' + p + ')');
    }
    const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
    const rows = (await pool.query(
      'SELECT id, survey_type, legal_rep_name, email, answers->>\'companyName\' AS company_name, language, docs_attached, created_at FROM submissions' + where + ' ORDER BY created_at DESC',
      params
    )).rows;
    res.json({ submissions: rows });
  } catch (err) {
    console.error('[submissions] error:', err.message);
    res.status(500).json({ error: 'query failed' });
  }
});

// CSV export of the submissions list (optionally filtered by ?type=).
app.get('/api/admin/submissions/export.csv', auth.requireAdmin, async function (req, res) {
  try {
    const type = req.query.type;
    const where = SURVEY_TYPES.indexOf(type) >= 0 ? ' WHERE survey_type=$1' : '';
    const params = where ? [type] : [];
    const rows = (await pool.query(
      'SELECT id, survey_type, legal_rep_name, email, answers->>\'companyName\' AS company_name, docs_attached, created_at FROM submissions' + where + ' ORDER BY created_at DESC',
      params
    )).rows;

    const TYPE_LABELS = {
      medium: 'Medium Risk', high: 'High Risk',
      new_company: 'New company (<3 months)', existing_company: 'Company (>3 months)',
      basic_edd: 'Basic EDD ($250K-$1M)',
      advanced_edd: 'Advanced EDD ($1M-$10M)',
      full_edd: 'Basic + Advanced EDD',
    };
    const esc = function (v) {
      const s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const header = ['ID', 'Date', 'Type', 'Company', 'Legal representative', 'Email', 'Case reviewed'];
    const lines = [header.join(',')];
    rows.forEach(function (r) {
      lines.push([
        r.id,
        r.created_at ? new Date(r.created_at).toISOString() : '',
        TYPE_LABELS[r.survey_type] || r.survey_type,
        r.company_name,
        r.legal_rep_name,
        r.email,
        r.docs_attached ? 'Yes' : 'No',
      ].map(esc).join(','));
    });
    // Prepend a UTF-8 BOM so Excel opens accented names correctly.
    const csv = '﻿' + lines.join('\r\n') + '\r\n';
    const fname = 'submissions' + (where ? '-' + type : '') + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(fname));
    res.send(csv);
  } catch (err) {
    console.error('[export] error:', err.message);
    res.status(500).json({ error: 'export failed' });
  }
});

app.get('/api/admin/submissions/:id', auth.requireAdmin, async function (req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad id' });
    const sub = (await pool.query('SELECT * FROM submissions WHERE id=$1', [id])).rows[0];
    if (!sub) return res.status(404).json({ error: 'not found' });
    // size + md5 let the admin flag when the very same document was uploaded to
    // more than one question (a common client mistake), without shipping the bytes.
    const files = (await pool.query(
      'SELECT id, field, file_name, mime_type, octet_length(data) AS size, md5(data) AS hash FROM files WHERE submission_id=$1 ORDER BY id',
      [id]
    )).rows;
    res.json({ submission: sub, files: files });
  } catch (err) {
    console.error('[submission] error:', err.message);
    res.status(500).json({ error: 'query failed' });
  }
});

// Toggle the "documents attached to the company's case" flag for a submission.
app.post('/api/admin/submissions/:id/docs-attached', auth.requireAdmin, async function (req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad id' });
    const attached = (req.body || {}).attached === true;
    const upd = await pool.query('UPDATE submissions SET docs_attached=$1 WHERE id=$2 RETURNING docs_attached', [attached, id]);
    if (!upd.rows.length) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, docsAttached: upd.rows[0].docs_attached });
  } catch (err) {
    console.error('[docs-attached] error:', err.message);
    res.status(500).json({ error: 'update failed' });
  }
});

app.get('/api/admin/files/:id', auth.requireAdmin, async function (req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad id' });
    const f = (await pool.query('SELECT file_name, mime_type, data FROM files WHERE id=$1', [id])).rows[0];
    if (!f) return res.status(404).json({ error: 'not found' });
    res.setHeader('Content-Type', safeMimeType(f.mime_type));
    res.setHeader('Content-Disposition', contentDisposition(f.file_name || ('file-' + id)));
    res.send(f.data);
  } catch (err) {
    console.error('[file] error:', err.message);
    res.status(500).json({ error: 'download failed' });
  }
});

app.get('/api/admin/submissions/:id/pdf', auth.requireAdmin, async function (req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'bad id' });
    const sub = (await pool.query('SELECT * FROM submissions WHERE id=$1', [id])).rows[0];
    if (!sub) return res.status(404).json({ error: 'not found' });
    const buf = await buildSubmissionPdf(sub);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', contentDisposition('submission-' + id + '.pdf'));
    res.send(buf);
  } catch (err) {
    console.error('[pdf] error:', err.message);
    res.status(500).json({ error: 'pdf failed' });
  }
});

// ---- Not found ----
// The root used to serve a landing page listing both surveys and the admin panel.
// Clients get direct links to /medium.html and /high.html instead, so "/" and every
// other unknown path answer a bare 404 that reveals nothing about what exists.
app.use(function (req, res) {
  res.status(404).type('text/plain').send('Not Found');
});

// ---- Last-resort net ----
// Some dependencies (pdfkit's PNG decoder, for one) throw from native callbacks where
// no request-level try/catch can reach them. Default behaviour is to kill the process,
// which turns one malformed stored row into an outage for every client filling the form.
// Log loudly and keep serving; Railway still restarts us if the process really dies.
process.on('uncaughtException', function (err) {
  console.error('[fatal] uncaught exception (server kept alive):', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', function (reason) {
  console.error('[fatal] unhandled rejection (server kept alive):', reason);
});

// ---- Start ----
initDb().catch(function (err) {
  console.error('[db] init failed (server will still start; DB ops will fail until fixed):', err.message);
});

if (!process.env.ADMIN_PASSWORD) {
  console.warn('[auth] WARNING: ADMIN_PASSWORD is not set — admin login will be disabled.');
}

app.listen(port, '0.0.0.0', function () {
  console.log('Survey app listening on port', port);
});
