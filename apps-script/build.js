#!/usr/bin/env node
// Builds the Apps Script web app pages (apps-script/dist/*.html) from the website's
// EDD pages: styles, scripts and logo are inlined, and the submit and success
// steps of survey-edd-common.js are pointed at client-shim.js. The admin panel
// (dist/admin.html) is the website's admin page on top of admin-shim.js.
//   node apps-script/build.js
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '..', 'public');
const OUT = path.join(__dirname, 'dist');
const PAGES = ['basic-edd.html', 'advanced-edd.html', 'full-edd.html'];

function read(name) { return fs.readFileSync(path.join(PUB, name), 'utf8'); }

function replaceOnce(text, from, to, where) {
  if (text.split(from).length !== 2) throw new Error('Expected exactly one "' + from + '" in ' + where);
  return text.replace(from, () => to);
}

// The questionnaire code is unchanged apart from where it sends answers and where it
// goes afterwards.
function scriptSource(name) {
  let js = read(name);
  if (name === 'survey-edd-common.js') {
    js = replaceOnce(js, "return fetch('/api/submit', {", "return window.EDD_SUBMIT('/api/submit', {", name);
    js = replaceOnce(js, "window.location.replace('success.html');", 'window.EDD_ON_SUCCESS();', name);
  }
  if (name === 'admin.js') {
    // Photos load through admin-shim.js; other files open in Drive.
    js = replaceOnce(js, `'<img src="/api/admin/files/' + f.fileId + '"`, `'<img data-thumb="' + f.fileId + '"`, name);
    if (js.split('/api/admin/files/').length !== 3) throw new Error('admin.js: expected 2 more file links');
    js = js.split('/api/admin/files/').join('https://drive.google.com/open?id=');
  }
  if (/<\/script/i.test(js)) throw new Error(name + ' contains </script');
  return js;
}

const successHtml = read('success.html').match(/<div class="success-screen">[\s\S]*?<\/svg>\s*<\/div>\s*<p[\s\S]*?<\/p>\s*<\/div>/);
if (!successHtml) throw new Error('success.html: .success-screen not found');
const logo = 'data:image/png;base64,' + fs.readFileSync(path.join(PUB, 'logo.png')).toString('base64');
const css = read('styles.css');
const shim = fs.readFileSync(path.join(__dirname, 'client-shim.js'), 'utf8');

fs.mkdirSync(OUT, { recursive: true });
for (const page of PAGES) {
  let html = read(page);
  html = replaceOnce(html, '<link rel="stylesheet" href="styles.css">', '<style>\n' + css + '\n</style>', page);
  html = replaceOnce(html, 'src="logo.png"', 'src="' + logo + '"', page);
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>\n?/g)];
  if (!scripts.length) throw new Error(page + ': no scripts');
  let inline = '<!--LANG-->\n';
  for (const m of scripts) {
    if (m[1] === 'survey-edd-common.js') {
      inline += '<script>window.EDD_SUCCESS_HTML = ' + JSON.stringify(successHtml[0]).replace(/</g, '\\u003c') + ';</script>\n';
      inline += '<script>\n' + shim + '\n</script>\n';
    }
    inline += '<script>\n' + scriptSource(m[1]) + '\n</script>\n';
  }
  html = html.replace(scripts[0][0], () => inline);
  for (const m of scripts.slice(1)) html = replaceOnce(html, m[0], '', page);
  write(page, html);
}

// /api/admin/ links are handled by admin-shim.js; anything else relative would break.
function write(page, html) {
  const relative = /(src|href)="(?!data:|https?:|#|\/api\/admin\/)[^"]+"/;
  if (relative.test(html)) throw new Error(page + ': a relative link is left: ' + html.match(relative)[0]);
  fs.writeFileSync(path.join(OUT, page), html);
  console.log('Wrote apps-script/dist/' + page + ' (' + Math.round(html.length / 1024) + ' KB)');
}

// ---- Admin panel ----
{
  const page = 'admin.html';
  let html = read(page);
  const extraCss = [
    '#logout-btn, #login-view { display: none !important; }',
    '.admin-table th:nth-child(6), .admin-table td:nth-child(6) { display: none; }', // Email: the EDD surveys have none
    '.is-busy { opacity: .65; pointer-events: none; }',
  ].join('\n');
  html = replaceOnce(html, '<link rel="stylesheet" href="styles.css">', '<base target="_blank">\n<style>\n' + css + '\n' + extraCss + '\n</style>', page);
  html = replaceOnce(html, 'src="logo.png"', 'src="' + logo + '"', page);
  html = replaceOnce(html, '<title>Survey Admin</title>', '<title>EDD Admin</title>', page);
  html = replaceOnce(html, '<h1>Survey Admin</h1>', '<h1>EDD Admin</h1>', page);
  for (const f of ['medium', 'high', 'new_company', 'existing_company']) {
    html = replaceOnce(html, new RegExp('\\s*<button[^>]*data-filter="' + f + '">.*?</button>').exec(html)[0], '', page);
  }
  html = replaceOnce(html, 'Download PDF</a>', 'Download PDF</a>\n          <button type="button" class="btn btn-primary" id="zip-btn">Download all (ZIP)</button>', page);
  html = replaceOnce(html, '<script src="https://accounts.google.com/gsi/client" async defer></script>\n', '', page);
  const adminShim = fs.readFileSync(path.join(__dirname, 'admin-shim.js'), 'utf8');
  html = replaceOnce(html, '<script src="countries.js"></script>\n  <script src="admin.js"></script>',
    '<script src="https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js"></script>\n' +
    '<script>\n' + scriptSource('countries.js') + '\n</script>\n' +
    '<script>\n' + adminShim + '\n</script>\n' +
    '<script>\n' + scriptSource('admin.js') + '\n</script>', page);
  write(page, html);
}
