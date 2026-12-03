// Creates the Basic EDD, Advanced EDD and combined Basic + Advanced EDD Google Forms
// (ES + EN) from SPEC below.
//
// How to run:
//   1. Advanced EDD (and the combined form) needs file upload questions, which Apps Script can neither
//      create nor duplicate (it can only rename and move them). Make a blank Google
//      Form with 6 questions of type "File upload" (required, any file type, up to
//      10 files, 10 MB per file; the editor's Duplicate button is quickest) and put
//      its ID (from the URL: /forms/d/<ID>/edit) into TEMPLATE_FORM_ID. The script
//      copies that form and moves one upload question to each place a document is
//      needed.
//   2. Run createEddForms() for all questionnaires, or createEddForms('basic') /
//      createEddForms('advanced') / createEddForms('full') for one. It fills the Drive folder FOLDER_NAME
//      (made if missing) with the forms and one response spreadsheet per
//      questionnaire (its ES and EN forms answer on separate tabs), replacing
//      earlier files of the same name, and logs every link.
//   3. Open each new form with uploads (Advanced, Basic + Advanced) in the editor once (by hand: Apps Script has
//      no API for either step). A copied form loses its upload folder, so click
//      "Restore" in the "Missing File Upload folders" dialog; until then the form
//      shows as closed. Then, in Settings → Responses → File upload, raise "Total
//      size limit for all uploaded files" from 1 GB to 10 GB: a single response
//      can reach 600 MB. Changing the limit often brings the "Missing File Upload
//      folders" dialog back: click "Restore" again, then reload the editor and
//      check that the dialog stays away (else the form silently stays closed).

var TEMPLATE_FORM_ID = 'PASTE_TEMPLATE_FORM_ID_HERE';
var FOLDER_NAME = 'Plata EDD — Google Forms';

function createEddForms(only) {
  var surveys = SPEC.filter(function (s) { return !only || s.key === only; });
  if (!surveys.length) throw new Error('Unknown questionnaire: ' + only);
  var uploadsNeeded = 0;
  surveys.forEach(function (s) {
    s.forms.forEach(function (f) {
      var n = f.items.filter(function (it) { return it.type === 'upload'; }).length;
      if (n > uploadsNeeded) uploadsNeeded = n;
    });
  });
  if (uploadsNeeded) checkTemplate(uploadsNeeded);

  var found = DriveApp.getFoldersByName(FOLDER_NAME);
  var folder = found.hasNext() ? found.next() : DriveApp.createFolder(FOLDER_NAME);
  var log = ['Folder: ' + folder.getUrl()];
  surveys.forEach(function (survey) {
    // A rerun replaces what an earlier (possibly failed) run left behind.
    trashByName(folder, survey.sheetName);
    survey.forms.forEach(function (f) { trashByName(folder, f.fileName); });
    var ss = SpreadsheetApp.create(survey.sheetName);
    DriveApp.getFileById(ss.getId()).moveTo(folder);
    survey.forms.forEach(function (spec) {
      var form = buildForm(spec, folder);
      linkResponses(form, ss, spec.sheetTab);
      log.push(spec.fileName + '\n  respond: ' + form.getPublishedUrl() + '\n  edit:    ' + form.getEditUrl());
    });
    dropEmptySheets(ss);
    log.push(survey.sheetName + ': ' + ss.getUrl());
  });
  Logger.log(log.join('\n'));
}

// The editor's Run button cannot pass arguments; these run one questionnaire.
function createBasicEddForms() { createEddForms('basic'); }
function createAdvancedEddForms() { createEddForms('advanced'); }
function createFullEddForms() { createEddForms('full'); }

// Fails early, with a readable message, if the upload template is missing or short.
function checkTemplate(needed) {
  if (!TEMPLATE_FORM_ID || TEMPLATE_FORM_ID.indexOf('PASTE') === 0) {
    throw new Error('Set TEMPLATE_FORM_ID to a form with ' + needed + ' "File upload" questions.');
  }
  var uploads = FormApp.openById(TEMPLATE_FORM_ID).getItems(FormApp.ItemType.FILE_UPLOAD);
  if (uploads.length < needed) {
    throw new Error('The template form has ' + uploads.length + ' "File upload" questions; it needs ' + needed + '.');
  }
}

// Moves files with this exact name in the folder to the Drive trash (recoverable).
function trashByName(folder, name) {
  var files = folder.getFilesByName(name);
  while (files.hasNext()) files.next().setTrashed(true);
}

function buildForm(spec, folder) {
  var form;
  var uploadPool = [];
  if (spec.needsUpload) {
    var copy = DriveApp.getFileById(TEMPLATE_FORM_ID).makeCopy(spec.fileName, folder);
    form = FormApp.openById(copy.getId());
    uploadPool = form.getItems(FormApp.ItemType.FILE_UPLOAD);
  } else {
    form = FormApp.create(spec.fileName);
    DriveApp.getFileById(form.getId()).moveTo(folder);
  }

  form.setTitle(spec.title)
    .setConfirmationMessage(spec.confirmation)
    .setProgressBar(true)
    .setShowLinkToRespondAgain(false)
    .setAllowResponseEdits(false);
  // Workspace forms default to "only people in your organization"; clients are external.
  try { form.setRequireLogin(false); } catch (e) { /* consumer account: setting does not exist */ }
  // New forms start unpublished; publish so the respond link works right away.
  try { form.setPublished(true); } catch (e) { /* older FormApp without publishing */ }

  var pages = {};
  var navigation = []; // [item, choices] — page breaks must exist before choices can point at them
  var afterPrevious = []; // [pageBreak, targetKey]

  spec.items.forEach(function (it) {
    var item;
    // '@name' refers to a long list (countries) stored once in spec.lists.
    if (typeof it.choices === 'string') it.choices = resolveList(spec.lists, it.choices.slice(1));
    switch (it.type) {
      case 'section':
        item = form.addPageBreakItem().setTitle(it.title || '');
        if (it.help) item.setHelpText(it.help);
        pages[it.key] = item;
        if (it.afterPrevious) afterPrevious.push([item, it.afterPrevious]);
        return;
      case 'header':
        item = form.addSectionHeaderItem().setTitle(it.title);
        if (it.help) item.setHelpText(it.help);
        return;
      case 'text':
        item = form.addTextItem();
        if (it.numberGreaterThan != null) {
          item.setValidation(FormApp.createTextValidation()
            .setHelpText(it.validationHelp || '')
            .requireNumberGreaterThan(it.numberGreaterThan)
            .build());
        }
        break;
      case 'paragraph':
        item = form.addParagraphTextItem();
        break;
      case 'mc':
        item = form.addMultipleChoiceItem();
        if (it.choices.some(function (c) { return c && c.goTo; })) navigation.push([item, it.choices]);
        else item.setChoiceValues(it.choices);
        break;
      case 'checkbox':
        item = form.addCheckboxItem().setChoiceValues(it.choices);
        if (it.other) item.showOtherOption(true);
        break;
      case 'list':
        item = form.addListItem().setChoiceValues(it.choices);
        break;
      case 'upload':
        // Apps Script cannot create or duplicate upload questions, but it can rename
        // and move one: take the next template question (it keeps its file limits
        // and "required") and move it to the end, where the form is being built.
        if (!uploadPool.length) throw new Error('Not enough upload questions in the template for ' + spec.fileName);
        item = uploadPool.shift();
        form.moveItem(item, form.getItems().length - 1);
        item.setTitle(it.title);
        item.setHelpText(it.help || '');
        return;
      default:
        throw new Error('Unknown item type: ' + it.type);
    }
    item.setTitle(it.title);
    if (it.help) item.setHelpText(it.help);
    if (it.required) item.setRequired(true);
  });

  navigation.forEach(function (pair) {
    var item = pair[0];
    item.setChoices(pair[1].map(function (c) {
      var target = c.goTo ? pages[c.goTo] : null;
      if (c.goTo && !target) throw new Error('No section "' + c.goTo + '" in ' + spec.fileName);
      return target ? item.createChoice(c.label, target) : item.createChoice(c.label || c, FormApp.PageNavigationType.CONTINUE);
    }));
  });
  afterPrevious.forEach(function (pair) {
    var target = pages[pair[1]];
    if (!target) throw new Error('No section "' + pair[1] + '" in ' + spec.fileName);
    pair[0].setGoToPage(target);
  });

  uploadPool.forEach(function (u) { form.deleteItem(u); }); // template had spares
  return form;
}

// A list is either the choices themselves or ['@mexicoFirst', 'México']: that
// country followed by the "countries" list (which leaves Mexico out).
function resolveList(lists, name) {
  var list = lists[name];
  if (list && list[0] === '@mexicoFirst') return [list[1]].concat(lists.countries);
  return list;
}

// Sends the form's answers to the shared spreadsheet and names its tab (ES / EN).
function linkResponses(form, ss, tabName) {
  form.setDestination(FormApp.DestinationType.SPREADSHEET, ss.getId());
  SpreadsheetApp.flush();
  var sheets = SpreadsheetApp.openById(ss.getId()).getSheets();
  sheets.forEach(function (sh) {
    var url = sh.getFormUrl();
    if (url && url.indexOf(form.getId()) >= 0) sh.setName(tabName);
  });
}

// Removes the blank first sheet a new spreadsheet comes with.
function dropEmptySheets(ss) {
  var book = SpreadsheetApp.openById(ss.getId());
  var sheets = book.getSheets();
  var linked = sheets.filter(function (sh) { return !!sh.getFormUrl(); });
  if (!linked.length) return;
  sheets.forEach(function (sh) {
    if (!sh.getFormUrl() && sh.getLastRow() === 0) book.deleteSheet(sh);
  });
}
