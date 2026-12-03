// Builds google-forms/CreateEddForms.gs: a Google Apps Script that recreates the
// Basic EDD, Advanced EDD and combined Basic + Advanced EDD questionnaires as
// Google Forms (one ES and one EN form each, both writing to one spreadsheet per
// questionnaire).
//
// Question texts come straight from public/i18n.js and countries from
// public/countries.js, so the forms say exactly what the web surveys say.
//
//   node google-forms/build.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

// --- Load the site's dictionary (a browser IIFE) in a minimal fake DOM.
const ctx = {
  document: { readyState: 'complete', querySelectorAll: () => [], documentElement: {}, addEventListener() {} },
  localStorage: { getItem: () => null, setItem() {} },
  CustomEvent: function () {},
};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/i18n.js'), 'utf8'), ctx);
const COUNTRIES = require(path.join(ROOT, 'public/countries.js'));

function stripHtml(s) {
  return String(s)
    .replace(/<li>/g, '\n• ')
    .replace(/<\/?[^>]+>/g, '')
    .trim();
}

// Texts that only exist in the Google Forms version: the web surveys use a
// checkbox, a reveal or a drawn signature where Forms needs a question.
const EXTRA = {
  es: {
    channelsDetail: '5.1. Especifique cada canal que seleccionó',
    suppliersHint: 'Si tiene menos de 3 proveedores, llene solo los que tenga.',
    supplierName: (n) => 'Proveedor ' + n + ': nombre o razón social',
    supplierCountry: (n) => 'Proveedor ' + n + ': país',
    uboSection: (n) => '11. UBO #' + n,
    uboExpNote: 'Si elige la última opción, no marque las demás.',
    uboFnOther: 'Si eligió la última opción, describa la función',
    anotherUbo: '¿La empresa tiene otro UBO?',
    signature: 'Firma: escriba su nombre completo',
    signatureHelp: 'Al escribir su nombre completo, usted firma este formulario.',
    licensesHint: 'Indíquelos y adjunte una copia de cada uno.',
    licensesYes: 'Sí, la empresa requiere licencias, registros o autorizaciones.',
    licensesFiles: 'Copia de las licencias, registros o autorizaciones',
    padronYes: 'La empresa está dada de alta en el Padrón de Actividades Vulnerables del SAT.',
    padronFile: 'Acuse de alta en el Padrón de Actividades Vulnerables',
    taxFiled: 'La empresa ya presentó su declaración anual.',
    taxSubFiles: 'Declaraciones mensuales de ISR e IVA o estados financieros',
    photosNote: 'Puede cargar hasta 10 archivos.',
  },
  en: {
    channelsDetail: '5.1. Specify each channel you selected',
    suppliersHint: 'If you have fewer than 3 suppliers, fill in only the ones you have.',
    supplierName: (n) => 'Supplier ' + n + ': name or legal name',
    supplierCountry: (n) => 'Supplier ' + n + ': country',
    uboSection: (n) => '11. UBO #' + n,
    uboExpNote: 'If you choose the last option, do not tick any other.',
    uboFnOther: 'If you chose the last option, describe the function',
    anotherUbo: 'Does the company have another UBO?',
    signature: 'Signature: type your full name',
    signatureHelp: 'By typing your full name you sign this form.',
    licensesHint: 'List them and attach a copy of each one.',
    licensesYes: 'Yes, the company requires licenses, registrations or authorizations.',
    licensesFiles: 'Copy of the licenses, registrations or authorizations',
    padronYes: "The company is registered in SAT's Padrón de Actividades Vulnerables.",
    padronFile: 'Padrón de Actividades Vulnerables registration acknowledgment',
    taxFiled: 'The company has already filed its annual tax return.',
    taxSubFiles: 'Monthly ISR and VAT returns or financial statements',
    photosNote: 'You can upload up to 10 files.',
  },
};

const UBO_MAX = 4; // a UBO owns 25% or more, so at most four can exist

function basicEdd(lang) {
  const t = (k) => ctx.I18N.t(k, lang);
  const X = EXTRA[lang];
  const countryChoices = COUNTRIES.sorted(lang).filter((c) => c !== 'MX').map((c) => COUNTRIES.name(c, lang));
  const monthFmt = new Intl.DateTimeFormat(lang === 'en' ? 'en' : 'es-MX', { month: 'long', timeZone: 'UTC' });
  const months = Array.from({ length: 12 }, (_, i) => {
    const n = monthFmt.format(new Date(Date.UTC(2024, i, 15)));
    return n.charAt(0).toUpperCase() + n.slice(1);
  });
  const yes = t('opt.yes');
  const no = t('opt.no');

  const items = [
    { type: 'text', title: t('legalRep.title'), required: true },
    { type: 'text', title: t('companyName.title'), required: true },
    { type: 'mc', title: t('bedd.cash.title'), help: t('hint.selectOne'), required: true,
      choices: ['0% – 20%', '21% – 40%', '41% – 60%', t('bedd.cash.opt4')] },
    { type: 'text', title: t('bedd.ticket.title'), help: t('bedd.ticket.hint'), required: true,
      numberGreaterThan: 0, validationHelp: t('err.bedd.ticket') },
    { type: 'checkbox', title: t('bedd.channels.title'), help: t('hint.selectMany'), required: true,
      choices: [t('bedd.channels.store'), t('bedd.channels.online'), t('bedd.channels.resellers'), t('opt.other')] },
    { type: 'paragraph', title: X.channelsDetail, required: true,
      help: [
        t('bedd.channels.store') + ': ' + t('bedd.channels.store.ph'),
        t('bedd.channels.online') + ': ' + t('bedd.channels.online.ph'),
        t('bedd.channels.resellers') + ': ' + t('bedd.channels.resellers.ph'),
        t('opt.other') + ': ' + t('bedd.channels.other.ph'),
      ].join('\n') },
    { type: 'checkbox', title: t('bedd.customers.title'), help: t('hint.selectMany'), required: true, other: true,
      choices: [t('bedd.customers.large'), t('bedd.customers.sme'), t('bedd.customers.individuals'), t('bedd.customers.gov')] },
    { type: 'header', title: t('bedd.suppliers.title'), help: X.suppliersHint },
  ];
  for (let n = 1; n <= 3; n++) {
    items.push({ type: 'text', title: X.supplierName(n), required: n === 1 });
    items.push({ type: 'list', title: X.supplierCountry(n), required: n === 1, choices: '@supplierCountries' });
  }
  items.push(
    { type: 'mc', title: t('bedd.wires.title'), help: t('hint.selectOne'), required: true,
      choices: [
        { label: t('bedd.wires.both'), goTo: 'wireCountries' },
        { label: t('bedd.wires.send'), goTo: 'wireCountries' },
        { label: t('bedd.wires.receive'), goTo: 'wireCountries' },
        { label: t('bedd.wires.no'), goTo: 'abroad' },
      ] },
    { type: 'section', key: 'wireCountries', title: t('bedd.wires.title') },
    { type: 'checkbox', title: t('bedd.wires.countries'), required: true, choices: '@countries' },

    { type: 'section', key: 'abroad', title: '' },
    { type: 'mc', title: t('bedd.abroad.title'), required: true,
      choices: [{ label: yes, goTo: 'abroadCountries' }, { label: no, goTo: 'season' }] },
    { type: 'section', key: 'abroadCountries', title: t('bedd.abroad.title') },
    { type: 'checkbox', title: t('bedd.abroad.countries'), required: true, choices: '@countries' },

    { type: 'section', key: 'season', title: '' },
    { type: 'mc', title: t('bedd.season.title'), help: t('bedd.season.hint'), required: true,
      choices: [{ label: yes, goTo: 'months' }, { label: no, goTo: 'ubo1' }] },
    { type: 'section', key: 'months', title: t('bedd.season.title') },
    { type: 'checkbox', title: t('bedd.season.months'), required: true, choices: months },
  );

  const exp = [1, 2, 3, 4, 5, 6, 7].map((i) => t('bedd.ubo.exp.' + i));
  const fns = [1, 2, 3, 4, 5, 6, 7].map((i) => t('bedd.ubo.fn.' + i));
  for (let n = 1; n <= UBO_MAX; n++) {
    items.push(
      { type: 'section', key: 'ubo' + n, title: X.uboSection(n), help: n === 1 ? t('bedd.ubo.hint') : '' },
      { type: 'text', title: t('field.uboName'), required: true },
      { type: 'checkbox', title: t('bedd.ubo.exp.title'), help: X.uboExpNote, required: true, choices: exp },
      { type: 'checkbox', title: t('bedd.ubo.fn.title'), required: true, choices: fns },
      { type: 'paragraph', title: X.uboFnOther, required: false },
    );
    if (n < UBO_MAX) {
      items.push({ type: 'mc', title: X.anotherUbo, required: true,
        choices: [{ label: yes, goTo: 'ubo' + (n + 1) }, { label: no, goTo: 'declarations' }] });
    }
  }
  items.push(
    { type: 'section', key: 'declarations', title: '' },
    { type: 'mc', title: t('bedd.oath.title'), required: true, choices: [yes, no] },
    { type: 'mc', title: t('bedd.pep.title'), required: true, choices: [yes, no] },
    { type: 'text', title: X.signature, help: X.signatureHelp, required: true },
  );

  return {
    fileName: 'Basic EDD ($250K–$1M) — ' + lang.toUpperCase(),
    sheetTab: lang.toUpperCase(),
    title: t('app.title.edd'),
    confirmation: t('success.title') + ' ' + t('success.message'),
    needsUpload: false,
    // Long choice lists are stored once and referenced as '@name' by the items.
    lists: { countries: countryChoices, supplierCountries: ['@mexicoFirst', COUNTRIES.name('MX', lang)] },
    items: items,
  };
}

function advancedEdd(lang) {
  const t = (k) => ctx.I18N.t(k, lang);
  const X = EXTRA[lang];
  const yes = t('opt.yes');
  const no = t('opt.no');
  const docs = t('field.docsMax');
  const items = [
    { type: 'text', title: t('legalRep.title'), required: true },
    { type: 'text', title: t('companyName.title'), required: true },
    { type: 'mc', title: t('edd.licenses.title'), help: X.licensesHint, required: true,
      choices: [{ label: X.licensesYes, goTo: 'licenses' }, { label: t('edd.licenses.none'), goTo: 'padron' }] },
    { type: 'section', key: 'licenses', title: t('edd.licenses.title') },
    { type: 'paragraph', title: t('edd.licenses.label'), help: t('edd.licenses.ph'), required: true },
    { type: 'upload', title: X.licensesFiles, help: docs },

    { type: 'section', key: 'padron', title: '' },
    { type: 'mc', title: t('edd.padron.title'), required: true,
      choices: [{ label: X.padronYes, goTo: 'padronFiles' }, { label: t('edd.padron.none'), goTo: 'padronWhy' }] },
    { type: 'section', key: 'padronFiles', title: t('edd.padron.title') },
    { type: 'upload', title: X.padronFile, help: t('edd.padron.hint') + '\n' + docs },
    { type: 'upload', title: t('edd.notices.title'), help: t('edd.notices.hint') + '\n' + docs },
    // After the Padrón uploads, skip the "why not registered" page.
    { type: 'section', key: 'padronWhy', title: t('edd.padron.title'), afterPrevious: 'tax' },
    { type: 'paragraph', title: t('edd.padron.why'), required: true },

    { type: 'section', key: 'tax', title: '' },
    { type: 'mc', title: t('edd.tax.title'), required: true,
      choices: [{ label: X.taxFiled, goTo: 'taxAnnual' }, { label: t('edd.tax.notFiled'), goTo: 'taxSub' }] },
    { type: 'section', key: 'taxAnnual', title: t('edd.tax.title') },
    { type: 'upload', title: t('edd.tax.title'), help: t('edd.tax.hint') + '\n' + docs },
    // After the annual return, skip the substitute-documents page.
    { type: 'section', key: 'taxSub', title: t('edd.tax.title'), afterPrevious: 'photos' },
    { type: 'upload', title: X.taxSubFiles, help: t('edd.tax.subHint') + '\n' + docs },

    { type: 'section', key: 'photos', title: '' },
    { type: 'upload', title: t('edd.photos.title'), help: stripHtml(t('edd.photos.hint')) + '\n' + X.photosNote },
    { type: 'mc', title: t('edd.oath.title'), required: true, choices: [yes, no] },
    { type: 'mc', title: t('edd.pep.title'), required: true, choices: [yes, no] },
    { type: 'text', title: X.signature, help: X.signatureHelp, required: true },
  ];
  return {
    fileName: 'Advanced EDD ($1M–$10M) — ' + lang.toUpperCase(),
    sheetTab: lang.toUpperCase(),
    title: t('app.title.edd'),
    confirmation: t('success.title') + ' ' + t('success.message'),
    needsUpload: true,
    items: items,
  };
}

// "4. Title" → "13. Title": the combined questionnaire renumbers the Advanced part.
function renumber(items, map) {
  return items.map((it) => {
    if (!it.title) return it;
    const m = it.title.match(/^(\d+(?:\.\d+)?)\./);
    return m && map[m[1]] ? Object.assign({}, it, { title: map[m[1]] + it.title.slice(m[1].length) }) : it;
  });
}

// Basic + Advanced EDD in one form, like public/full-edd.html: the Basic questions
// keep 1–11, the Advanced documents follow as 12–15, then the declarations (16–17)
// and the signature once at the end.
function fullEdd(lang) {
  const t = (k) => ctx.I18N.t(k, lang);
  const X = EXTRA[lang];
  const basic = basicEdd(lang);
  const advanced = advancedEdd(lang);
  const endOfBasic = basic.items.findIndex((it) => it.type === 'section' && it.key === 'declarations');
  // After the last UBO the form goes on to the documents instead of the declarations.
  const basicItems = basic.items.slice(0, endOfBasic).map((it) => (it.choices && Array.isArray(it.choices)
    ? Object.assign({}, it, { choices: it.choices.map((c) => (c && c.goTo === 'declarations' ? { label: c.label, goTo: 'documents' } : c)) })
    : it));
  // Advanced without its name questions (asked in Basic) and its own declarations.
  const docsStart = 2;
  const docsEnd = advanced.items.findIndex((it) => it.title === t('edd.oath.title'));
  const docItems = renumber(advanced.items.slice(docsStart, docsEnd), { 3: '12', 4: '13', '4.1': '13.1', 5: '14', 6: '15' });
  const yes = t('opt.yes');
  const no = t('opt.no');
  return {
    fileName: 'Basic + Advanced EDD — ' + lang.toUpperCase(),
    sheetTab: lang.toUpperCase(),
    title: t('app.title.edd'),
    confirmation: basic.confirmation,
    needsUpload: true,
    lists: basic.lists,
    items: basicItems.concat(
      [{ type: 'section', key: 'documents', title: '' }],
      docItems,
      renumber([
        { type: 'mc', title: t('bedd.oath.title'), required: true, choices: [yes, no] },
        { type: 'mc', title: t('bedd.pep.title'), required: true, choices: [yes, no] },
      ], { 12: '16', 13: '17' }),
      [{ type: 'text', title: X.signature, help: X.signatureHelp, required: true }],
    ),
  };
}

const SPEC = [
  { key: 'basic', sheetName: 'Basic EDD ($250K–$1M) — respuestas', forms: [basicEdd('es'), basicEdd('en')] },
  { key: 'advanced', sheetName: 'Advanced EDD ($1M–$10M) — respuestas', forms: [advancedEdd('es'), advancedEdd('en')] },
  { key: 'full', sheetName: 'Basic + Advanced EDD — respuestas', forms: [fullEdd('es'), fullEdd('en')] },
];

const builder = fs.readFileSync(path.join(__dirname, 'builder.gs'), 'utf8');
const out =
  '// GENERATED by google-forms/build.js from public/i18n.js and public/countries.js.\n' +
  '// Do not edit by hand: change the generator or the site texts and rebuild.\n\n' +
  builder + '\n\nvar SPEC = ' + JSON.stringify(SPEC) + ';\n';
// Optional: node google-forms/build.js <templateFormId> [outFile] fills in the template ID.
const templateId = process.argv[2];
const outFile = process.argv[3] || path.join(__dirname, 'CreateEddForms.gs');
fs.writeFileSync(outFile, templateId ? out.replace('PASTE_TEMPLATE_FORM_ID_HERE', templateId) : out);
const count = (s) => s.forms.map((f) => f.fileName + ': ' + f.items.length + ' items').join(', ');
console.log('Wrote ' + path.relative(ROOT, outFile) + ' —', SPEC.map(count).join('; '));
