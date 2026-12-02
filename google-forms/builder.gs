// Creates the Basic EDD and Advanced EDD Google Forms (ES + EN) from SPEC below.
//
// How to run:
//   1. Advanced EDD needs file upload questions, which Apps Script cannot create.
//      Make a blank Google Form with ONE question of type "File upload"
//      (required, any file type, up to 10 files, 10 MB per file) and put its ID
//      (from the URL: /forms/d/<ID>/edit) into TEMPLATE_FORM_ID. The script copies
//      that form and clones the upload question wherever a document is needed.
//   2. Run createEddForms(). It makes a Drive folder with 4 forms and 2 response
//      spreadsheets (ES and EN of each questionnaire answer into the same sheet,
//      on separate tabs) and logs every link.

var TEMPLATE_FORM_ID = 'PASTE_TEMPLATE_FORM_ID_HERE';
var FOLDER_NAME = 'Plata EDD — Google Forms';

function createEddForms() {
  var needsTemplate = SPEC.some(function (s) { return s.forms.some(function (f) { return f.needsUpload; }); });
  if (needsTemplate) checkTemplate();

  var folder = DriveApp.createFolder(FOLDER_NAME);
  var log = ['Folder: ' + folder.getUrl()];
  SPEC.forEach(function (survey) {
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

// Fails early, with a readable message, if the upload template is missing or wrong.
function checkTemplate() {
  if (!TEMPLATE_FORM_ID || TEMPLATE_FORM_ID.indexOf('PASTE') === 0) {
    throw new Error('Set TEMPLATE_FORM_ID to a form that has one "File upload" question.');
  }
  var uploads = FormApp.openById(TEMPLATE_FORM_ID).getItems(FormApp.ItemType.FILE_UPLOAD);
  if (uploads.length !== 1) throw new Error('The template form must have exactly one "File upload" question.');
}

function buildForm(spec, folder) {
  var form;
  var uploadTemplate = null;
  if (spec.needsUpload) {
    var copy = DriveApp.getFileById(TEMPLATE_FORM_ID).makeCopy(spec.fileName, folder);
    form = FormApp.openById(copy.getId());
    uploadTemplate = form.getItems(FormApp.ItemType.FILE_UPLOAD)[0];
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
        // Apps Script cannot create upload questions; clone the template's one
        // (duplicate() appends to the end, keeping its file limits and "required").
        item = uploadTemplate.duplicate();
        item.setTitle(it.title);
        if (it.help) item.setHelpText(it.help);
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

  if (uploadTemplate) form.deleteItem(uploadTemplate);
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
