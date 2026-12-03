const crypto = require('crypto');

// Admin login takes two factors: a corporate Google account (verified server-side
// from the Google ID token) and the shared ADMIN_PASSWORD.

const COOKIE_NAME = 'admin_session';
const MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours

// The OAuth client (Google Cloud → Credentials → Web client) must list this site's
// origin under "Authorized JavaScript origins". The ID is public, not a secret.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID
  || '151265251444-ch0muuoh80tsq9eerfqej6osgdjfe45h.apps.googleusercontent.com';
// Google Workspace domains whose accounts may log in.
const ALLOWED_DOMAINS = (process.env.ALLOWED_EMAIL_DOMAINS || 'dif.tech,bancoplata.mx')
  .split(',').map(function (d) { return d.trim().toLowerCase().replace(/^@/, ''); }).filter(Boolean);
// Optional: only these addresses (comma-separated), on top of the domain check.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',').map(function (e) { return e.trim().toLowerCase(); }).filter(Boolean);
const TOKENINFO_URL = process.env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo';

function getSecret() {
  // Stateless signed cookie survives redeploys. Prefer an explicit secret,
  // fall back to the admin password so a value always exists.
  return process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || 'change-me-insecure-default';
}

function sign(value) {
  return crypto.createHmac('sha256', getSecret()).update(value).digest('base64url');
}

// Token format: "<expiryMs>.<base64url email>.<hmac>". Returns the email or null.
function createToken(email) {
  const body = String(Date.now() + MAX_AGE_MS) + '.' + Buffer.from(email).toString('base64url');
  return body + '.' + sign(body);
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null; // also rejects pre-Google password-only sessions
  const body = parts[0] + '.' + parts[1];
  // Constant-time compare.
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(sign(body));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const expiryMs = parseInt(parts[0], 10);
  if (!expiryMs || Date.now() > expiryMs) return null;
  return Buffer.from(parts[1], 'base64url').toString('utf8') || null;
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach(function (part) {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  });
  return out;
}

function isSecureRequest(req) {
  // Behind Railway's proxy, the original scheme is in x-forwarded-proto.
  const xf = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return xf === 'https' || req.secure;
}

function setSessionCookie(req, res, email) {
  const token = createToken(email);
  const parts = [
    COOKIE_NAME + '=' + encodeURIComponent(token),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + Math.floor(MAX_AGE_MS / 1000),
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

// The signed-in admin's email, or null.
function sessionEmail(req) {
  return verifyToken(parseCookies(req)[COOKIE_NAME]);
}

function isAuthenticated(req) {
  return !!sessionEmail(req);
}

function requireAdmin(req, res, next) {
  const email = sessionEmail(req);
  if (email) { req.adminEmail = email; return next(); }
  res.status(401).json({ error: 'unauthorized' });
}

// Checks a Google ID token (from Google Identity Services on admin.html) with
// Google's tokeninfo endpoint, which validates the signature and expiry. Resolves to
// the account's email if it is a verified account of an allowed Workspace domain;
// otherwise rejects with err.code 'google_invalid' or 'google_not_allowed'.
async function verifyGoogleCredential(credential) {
  function fail(code, msg) { const e = new Error(msg); e.code = code; throw e; }
  if (typeof credential !== 'string' || credential.length < 20 || credential.length > 8192) {
    fail('google_invalid', 'missing Google credential');
  }
  let r;
  try {
    r = await fetch(TOKENINFO_URL + '?id_token=' + encodeURIComponent(credential), { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    fail('google_unreachable', 'could not reach Google: ' + err.message);
  }
  if (r.status !== 200) fail('google_invalid', 'Google rejected the token (' + r.status + ')');
  const info = await r.json();
  if (info.aud !== GOOGLE_CLIENT_ID) fail('google_invalid', 'token audience mismatch');
  if (info.iss !== 'accounts.google.com' && info.iss !== 'https://accounts.google.com') fail('google_invalid', 'bad issuer');
  if (!(Number(info.exp) * 1000 > Date.now())) fail('google_invalid', 'token expired');
  if (info.email_verified !== true && info.email_verified !== 'true') fail('google_not_allowed', 'email not verified');
  const email = String(info.email || '').toLowerCase();
  const domain = email.split('@')[1] || '';
  // hd is only present for Google Workspace accounts, so a consumer Google account
  // that merely uses a corporate address as its login does not pass.
  const hd = String(info.hd || '').toLowerCase();
  if (!hd || hd !== domain || ALLOWED_DOMAINS.indexOf(domain) < 0) fail('google_not_allowed', 'account not allowed: ' + email);
  if (ADMIN_EMAILS.length && ADMIN_EMAILS.indexOf(email) < 0) fail('google_not_allowed', 'account not allowed: ' + email);
  return email;
}

function checkPassword(password) {
  const expected = process.env.ADMIN_PASSWORD || '';
  if (!expected) return false;
  const a = Buffer.from(String(password || ''));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  GOOGLE_CLIENT_ID,
  ALLOWED_DOMAINS,
  requireAdmin,
  isAuthenticated,
  sessionEmail,
  verifyGoogleCredential,
  setSessionCookie,
  clearSessionCookie,
  checkPassword,
};
