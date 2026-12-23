// ====================================================================
// SWING REVIEW COACH -- field-test build
// One folder on the coach's computer holds a folder per student, and a
// dated folder per session inside it. Everything stays on this computer;
// nothing is uploaded. Needs Chrome or Edge (the folder access API).
//
//   Swing Review Students/            <- the folder the coach chooses once
//     _Inbox/                         <- optional drop-box for new clips
//     _field-test-log.txt             <- "Clunky?" notes with timestamps
//     Jane Smith/
//       student.json                  <- contact, current top 3 faults
//       2026-12-10/
//         session.json                <- club, faults that day, notes
//         face-on.mp4
//         down-the-line.mp4
// ====================================================================
(function () {
  'use strict';

  var DB_NAME = 'swing-coach', STORE = 'kv';
  var VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
  var DATE_DIR = /^\d{4}-\d{2}-\d{2}(_\d+)?$/;
  var FRAME_STEP = 1 / 30;

  var app = document.getElementById('app');
  var folderLabel = document.getElementById('folderLabel');
  var changeFolderBtn = document.getElementById('changeFolderBtn');

  var state = {
    root: null, inbox: null, saved: null, view: 'connect',
    students: [], suggestions: [],
    student: null,            // { dir, dirName, meta }
    sessions: [],             // newest first
    sessionIdx: -1, angle: 'fo', compareIdx: null,
    urls: [],
    ns: null                  // new-session form state
  };

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function dateStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayStr() { return dateStr(new Date()); }
  function prettyDate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
    if (!m) return s || '';
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }
  function safeName(n) {
    return String(n || '').replace(/[\\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  function fmtSize(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
  function fmtT(s) { return (s || 0).toFixed(1) + 's'; }
  function $(id) { return document.getElementById(id); }

  // Phones put the capture time in the file name: 20261202_105112.mp4 (Samsung) or
  // PXL_20261203_141530123.mp4 (Pixel). That is steadier than the file's own
  // "modified" date, which can change when files are copied around. Falls back to
  // the modified date when the name has no date in it.
  function clipTime(name, fallbackMs) {
    var m = /(?:^|[^0-9])(20\d{2})(\d{2})(\d{2})[_-]?(\d{2})(\d{2})(\d{2})/.exec(name || '');
    if (m) {
      var d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      if (d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] &&
          +m[4] < 24 && +m[5] < 60 && +m[6] < 60) return d.getTime();
    }
    return fallbackMs;
  }

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
  }

  function cleanup() {
    Array.prototype.forEach.call(document.querySelectorAll('video'), function (v) { try { v.pause(); } catch (e) {} });
    state.urls.forEach(function (u) { URL.revokeObjectURL(u); });
    state.urls = [];
  }

  // ------------------------------------------------------------------
  // Remember the chosen folder between visits (IndexedDB)
  // ------------------------------------------------------------------
  function idb() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(STORE); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function idbGet(k) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var q = db.transaction(STORE).objectStore(STORE).get(k);
        q.onsuccess = function () { res(q.result); };
        q.onerror = function () { rej(q.error); };
      });
    });
  }
  function idbSet(k, v) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(v, k);
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }

  // ------------------------------------------------------------------
  // Folder helpers
  // ------------------------------------------------------------------
  async function entries(dir) {
    var out = [];
    for await (var e of dir.entries()) out.push({ name: e[0], handle: e[1], kind: e[1].kind });
    return out;
  }
  async function readJson(dir, name) {
    try {
      var fh = await dir.getFileHandle(name);
      var f = await fh.getFile();
      return JSON.parse(await f.text());
    } catch (e) { return null; }
  }
  async function writeJson(dir, name, obj) {
    var fh = await dir.getFileHandle(name, { create: true });
    var w = await fh.createWritable();
    await w.write(JSON.stringify(obj, null, 2));
    await w.close();
  }
  async function dirExists(dir, name) {
    try { await dir.getDirectoryHandle(name); return true; } catch (e) { return false; }
  }
  async function perm(h, ask) {
    if (!h.queryPermission) return true;
    var o = { mode: 'readwrite' };
    if ((await h.queryPermission(o)) === 'granted') return true;
    if (!ask) return false;
    return (await h.requestPermission(o)) === 'granted';
  }
  async function copyFile(file, destDir, destName) {
    var fh = await destDir.getFileHandle(destName, { create: true });
    var w = await fh.createWritable();
    await file.stream().pipeTo(w);               // closes the writer when done
    var written = await fh.getFile();
    if (written.size !== file.size) throw new Error('The copy of ' + file.name + ' came out the wrong size');
  }

  // ------------------------------------------------------------------
  // "Clunky?" log -- timestamped notes so the field test can be measured
  // ------------------------------------------------------------------
  async function logFriction(note) {
    var where = state.view + (state.student ? ' / ' + state.student.meta.name : '');
    var line = new Date().toISOString() + ' | ' + where + ' | ' + (note || '(no note)') + '\n';
    try {
      var fh = await state.root.getFileHandle('_field-test-log.txt', { create: true });
      var prev = '';
      try { prev = await (await fh.getFile()).text(); } catch (e) {}
      var w = await fh.createWritable();
      await w.write(prev + line);
      await w.close();
    } catch (e) {
      try {
        var arr = JSON.parse(localStorage.getItem('swing-friction') || '[]');
        arr.push(line);
        localStorage.setItem('swing-friction', JSON.stringify(arr));
      } catch (e2) {}
    }
  }
  $('frictionBtn').onclick = function () { $('frictionBox').hidden = false; $('frictionNote').focus(); };
  $('frictionCancel').onclick = function () { $('frictionBox').hidden = true; };
  $('frictionSave').onclick = async function () {
    var inp = $('frictionNote');
    await logFriction(inp.value.trim());
    inp.value = ''; $('frictionBox').hidden = true;
    toast('Logged. Thanks.');
  };
  $('frictionNote').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('frictionSave').click(); });

  // ------------------------------------------------------------------
  // Start-up and connecting to the folder
  // ------------------------------------------------------------------
  function renderUnsupported() {
    app.innerHTML =
      '<div class="card"><h2>Please open this in Chrome or Edge</h2>' +
      '<p>This page saves student videos into a folder on your computer, and only Chrome and Edge allow that. ' +
      'Chrome is free to install. Open this same page address in it and try again.</p></div>';
  }

  function renderConnect(saved, errMsg) {
    cleanup();
    state.view = 'connect';
    changeFolderBtn.hidden = true; folderLabel.textContent = '';
    var h = '<div class="card"><h2>Connect your student folder</h2>' +
      '<p>Make a folder on this computer called <b>Swing Review Students</b>, then choose it here. ' +
      'Student folders and videos are saved inside it. Nothing is uploaded anywhere.</p>';
    if (saved) {
      h += '<p>Last time you used <b>' + esc(saved.name) + '</b>. The browser asks for your OK once per visit.</p>' +
        '<div class="btn-row"><button class="btn btn-lg" id="reconnectBtn" type="button">Reconnect &ldquo;' + esc(saved.name) + '&rdquo;</button>' +
        '<button class="btn btn-secondary btn-lg" id="chooseFolderBtn" type="button">Choose a different folder</button></div>';
    } else {
      h += '<div class="btn-row"><button class="btn btn-lg" id="chooseFolderBtn" type="button">Choose folder</button></div>';
    }
    h += '<div class="error" id="connErr">' + esc(errMsg || '') + '</div></div>';
    app.innerHTML = h;

    function showErr(e) { $('connErr').textContent = (e && e.message) ? e.message : String(e); }
    var rc = $('reconnectBtn');
    if (rc) rc.onclick = async function () {
      try {
        if (await perm(saved, true)) await openRoot(saved);
        else showErr('Permission was not given. Tap Reconnect and choose Allow.');
      } catch (e) { showErr(e); }
    };
    $('chooseFolderBtn').onclick = async function () {
      try {
        var h2 = await window.showDirectoryPicker({ id: 'swing-students', mode: 'readwrite' });
        await idbSet('root', h2);
        await openRoot(h2);
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        showErr(e);
      }
    };
  }

  async function openRoot(h) {
    state.root = h; state.saved = h;
    state.inbox = await h.getDirectoryHandle('_Inbox', { create: true });
    folderLabel.textContent = h.name;
    changeFolderBtn.hidden = false;
    await showStudents();
  }
  changeFolderBtn.onclick = function () { renderConnect(state.saved); };

  async function start() {
    if (!window.showDirectoryPicker) { renderUnsupported(); return; }
    var saved = null;
    try { saved = await idbGet('root'); } catch (e) {}
    if (saved) {
      state.saved = saved;
      try {
        if (await perm(saved, false)) { await openRoot(saved); return; }
      } catch (e) {}
      renderConnect(saved);
      return;
    }
    renderConnect(null);
  }

  // ------------------------------------------------------------------
  // Students list
  // ------------------------------------------------------------------
  async function listSessionNames(dir) {
    var ents = await entries(dir);
    return ents.filter(function (e) { return e.kind === 'directory' && DATE_DIR.test(e.name); })
      .map(function (e) { return e.name; }).sort().reverse();
  }

  async function inboxVideos() {
    var out = [];
    var ents = await entries(state.inbox);
    for (var i = 0; i < ents.length; i++) {
      var e = ents[i];
      if (e.kind !== 'file' || !VIDEO_EXT.test(e.name)) continue;
      var f = await e.handle.getFile();
      out.push({ name: e.name, size: f.size, mod: clipTime(e.name, f.lastModified), handle: e.handle, fromInbox: true, role: 'skip' });
    }
    out.sort(function (a, b) { return a.mod - b.mod; });
    return out;
  }

  async function showStudents() {
    cleanup(); state.view = 'students'; state.student = null;
    window.scrollTo(0, 0);
    app.innerHTML = '<p class="muted">Loading students&hellip;</p>';
    try {
      var ents = await entries(state.root);
      var studs = [], sug = {};
      for (var i = 0; i < ents.length; i++) {
        var e = ents[i];
        if (e.kind !== 'directory' || /^[_.]/.test(e.name)) continue;
        var meta = (await readJson(e.handle, 'student.json')) || { name: e.name, faults: ['', '', ''], fixed: [] };
        var names = await listSessionNames(e.handle);
        (meta.faults || []).forEach(function (f) { if (f && f.trim()) sug[f.trim()] = 1; });
        (meta.fixed || []).forEach(function (f) { if (f && f.text) sug[f.text.trim()] = 1; });
        studs.push({ dirName: e.name, dir: e.handle, meta: meta, sessionCount: names.length, last: names[0] || '' });
      }
      studs.sort(function (a, b) {
        if (a.last !== b.last) return a.last < b.last ? 1 : -1;
        return a.meta.name.localeCompare(b.meta.name);
      });
      state.students = studs; state.suggestions = Object.keys(sug).sort();
      var waiting = (await inboxVideos()).length;
      renderStudents(waiting);
    } catch (e) {
      app.innerHTML = '<div class="card"><h2>Couldn&rsquo;t read the folder</h2><p>' + esc(e.message || e) + '</p>' +
        '<button class="btn" id="retryBtn" type="button">Try again</button></div>';
      $('retryBtn').onclick = function () { start(); };
    }
  }

  // Folder (in the Windows Videos library) where the phone's videos are copied.
  var VIDEO_FOLDER = 'Test Videos';

  // The steps are kept short, one action per line, with the words to look for in bold.
  // Part A: copy the two newest videos from the phone. Part B: open them in Coach.
  function stepsCopyHtml() {
    return '<div class="part">A. Copy the videos from the phone</div><ol>' +
      '<li><b>Film 2 videos</b> on the phone.</li>' +
      '<li><b>Plug the phone in.</b> <b>Swipe down</b> on the phone and tap <b>File transfer</b>.' +
      '<span class="sub">If it asks, tap Allow.</span></li>' +
      '<li>Open <b>File Explorer</b> (yellow folder). Click <b>your phone</b> on the left of the screen.' +
      '<span class="sub">Then open <b>Internal storage</b>, <b>DCIM</b>, <b>Camera</b>.</span></li>' +
      '<li>Click <b>View</b>, then <b>Large icons</b>. Click <b>Sort</b>, then <b>Descending</b>.' +
      '<span class="sub">The newest videos are now first.</span></li>' +
      '<li class="big">Click the <b>first video</b>. Hold <b>Ctrl</b>. Click the <b>second video</b>. <b>Drag</b> both onto <b>' + esc(VIDEO_FOLDER) + '</b> on the left.' +
      '<span class="sub">The videos also stay on the phone.</span></li>' +
      '</ol>';
  }
  function stepsOpenHtml(inNewSession) {
    return '<div class="part">' + (inNewSession ? 'Open them here' : 'B. Open them here') + '</div><ol>' +
      (inNewSession ? '' : '<li>Click the <b>student</b>, then <b>+ New session</b>.</li>') +
      '<li>Click <b>Choose videos&hellip;</b>' + (inNewSession ? ' above' : '') + '. Hold <b>Ctrl</b>. Click the <b>two videos</b>. Click <b>Open</b>.</li>' +
      '<li>Type the <b>club</b>. Click <b>Save session</b>.</li>' +
      '</ol>';
  }
  function phoneStepsHtml() { return stepsCopyHtml() + stepsOpenHtml(false); }

  function renderStudents(waiting) {
    var h = '<h2>Students</h2>';
    h += '<details class="howto" id="phoneTips"><summary>Phone tips &mdash; how to get the videos from the phone</summary>' + phoneStepsHtml() + '</details>';
    h += '<div class="btn-row"><button class="btn btn-lg" id="newStudentBtn" type="button">+ New student</button></div>';
    h += '<div class="card" id="newStudentForm" hidden><h3>New student</h3>' +
      '<div class="field"><label class="lbl" for="nsName">Name</label><input type="text" id="nsName"></div>' +
      '<div class="grid2"><div class="field"><label class="lbl" for="nsEmail">Email (optional)</label><input type="email" id="nsEmail"></div>' +
      '<div class="field"><label class="lbl" for="nsPhone">Phone (optional)</label><input type="tel" id="nsPhone"></div></div>' +
      '<button class="btn" id="nsCreate" type="button">Create student</button> ' +
      '<button class="btn btn-secondary" id="nsCancel" type="button">Cancel</button>' +
      '<div class="error" id="nsErr"></div></div>';
    if (state.students.length > 6) h += '<div class="field"><input type="text" id="studentSearch" placeholder="Search students"></div>';
    h += '<div id="studentList">';
    if (!state.students.length) h += '<p class="muted">No students yet. Tap &ldquo;New student&rdquo; to add the first one.</p>';
    state.students.forEach(function (s, i) {
      var active = (s.meta.faults || []).filter(function (f) { return f && f.trim(); }).length;
      h += '<button class="student-row" type="button" data-i="' + i + '" data-name="' + esc(s.meta.name.toLowerCase()) + '">' +
        '<div><div class="nm">' + esc(s.meta.name) + '</div>' +
        '<div class="meta">' + s.sessionCount + ' session' + (s.sessionCount === 1 ? '' : 's') +
        (s.last ? ' &middot; last ' + esc(prettyDate(s.last)) : '') + '</div></div>' +
        '<div>' + (active ? '<span class="pill">' + active + ' active fault' + (active === 1 ? '' : 's') + '</span>' : '') + '</div></button>';
    });
    h += '</div>';
    app.innerHTML = h;

    $('newStudentBtn').onclick = function () { $('newStudentForm').hidden = false; $('nsName').focus(); };
    $('nsCancel').onclick = function () { $('newStudentForm').hidden = true; };
    $('nsCreate').onclick = createStudent;
    var search = $('studentSearch');
    if (search) search.oninput = function () {
      var q = search.value.trim().toLowerCase();
      Array.prototype.forEach.call(document.querySelectorAll('.student-row'), function (b) {
        b.hidden = q && b.getAttribute('data-name').indexOf(q) === -1;
      });
    };
    Array.prototype.forEach.call(document.querySelectorAll('.student-row'), function (b) {
      b.onclick = function () { showStudent(parseInt(b.getAttribute('data-i'), 10)); };
    });
  }

  async function createStudent() {
    var err = $('nsErr'); err.textContent = '';
    var display = $('nsName').value.trim();
    var folder = safeName(display);
    if (!folder) { err.textContent = 'Please type a name.'; return; }
    try {
      if (await dirExists(state.root, folder)) { err.textContent = 'There is already a student called ' + folder + '.'; return; }
      var dir = await state.root.getDirectoryHandle(folder, { create: true });
      var meta = {
        name: display, email: $('nsEmail').value.trim(), phone: $('nsPhone').value.trim(),
        created: new Date().toISOString(), faults: ['', '', ''], fixed: []
      };
      await writeJson(dir, 'student.json', meta);
      await showStudents();
      var idx = state.students.findIndex(function (s) { return s.dirName === folder; });
      if (idx >= 0) showStudent(idx);
    } catch (e) { err.textContent = e.message || String(e); }
  }

  // ------------------------------------------------------------------
  // One student: faults + dated library
  // ------------------------------------------------------------------
  async function loadSessions(dir) {
    var list = [];
    var ents = await entries(dir);
    for (var i = 0; i < ents.length; i++) {
      var e = ents[i];
      if (e.kind !== 'directory' || !DATE_DIR.test(e.name)) continue;
      var meta = (await readJson(e.handle, 'session.json')) || { date: e.name.slice(0, 10) };
      var vids = { fo: null, dtl: null };
      var fs = await entries(e.handle);
      for (var j = 0; j < fs.length; j++) {
        var f = fs[j];
        if (f.kind !== 'file') continue;
        if (/^face-on\./i.test(f.name)) vids.fo = f.handle;
        else if (/^down-the-line\./i.test(f.name)) vids.dtl = f.handle;
      }
      list.push({ name: e.name, dir: e.handle, meta: meta, vids: vids });
    }
    list.sort(function (a, b) { return a.name < b.name ? 1 : (a.name > b.name ? -1 : 0); });
    return list;
  }

  function normalizeMeta(meta, fallbackName) {
    meta.name = meta.name || fallbackName;
    var f = (meta.faults || []).slice(0, 3);
    while (f.length < 3) f.push('');
    meta.faults = f;
    meta.fixed = meta.fixed || [];
    return meta;
  }

  async function showStudent(i) {
    var s = state.students[i];
    if (!s) return;
    cleanup(); state.view = 'student';
    window.scrollTo(0, 0);
    state.student = { dir: s.dir, dirName: s.dirName, meta: normalizeMeta(s.meta, s.dirName) };
    app.innerHTML = '<p class="muted">Loading&hellip;</p>';
    try {
      state.sessions = await loadSessions(s.dir);
      renderStudent();
    } catch (e) {
      app.innerHTML = '<div class="card"><h2>Couldn&rsquo;t open this student</h2><p>' + esc(e.message || e) + '</p></div>';
    }
  }

  function saveStudentMeta() { return writeJson(state.student.dir, 'student.json', state.student.meta); }

  // ---- Deleting and re-dating sessions ----
  // A red box with "Yes, delete forever" / "No, keep it". o = { title, html, onYes, onNo }.
  function confirmDelete(box, o) {
    box.innerHTML = '<div class="danger-box"><h3>' + esc(o.title) + '</h3><p>' + o.html + '</p>' +
      '<div class="btn-row" style="margin-bottom:0;"><button class="btn btn-danger cd-yes" type="button">Yes, delete forever</button>' +
      '<button class="btn btn-secondary cd-no" type="button">No, keep it</button></div><div class="error cd-err"></div></div>';
    var yes = box.querySelector('.cd-yes'), err = box.querySelector('.cd-err');
    box.querySelector('.cd-no').onclick = o.onNo;
    yes.onclick = async function () {
      yes.disabled = true; err.textContent = '';
      try { await o.onYes(); }
      catch (e) {
        err.textContent = 'Couldn\u2019t delete: ' + (e && e.message ? e.message : e) + '. Close any open videos or folders and try again.';
        yes.disabled = false;
      }
    };
  }

  async function removeSession(s) {
    cleanup();
    await state.student.dir.removeEntry(s.name, { recursive: true });
    state.sessions = await loadSessions(state.student.dir);
  }

  async function copyDirRecursive(src, dst) {
    var ents = await entries(src);
    for (var i = 0; i < ents.length; i++) {
      var e = ents[i];
      if (e.kind === 'directory') await copyDirRecursive(e.handle, await dst.getDirectoryHandle(e.name, { create: true }));
      else await copyFile(await e.handle.getFile(), dst, e.name);
    }
  }

  // Session folders are named by date, so a new date means a new folder: copy everything across,
  // check it, and only then remove the old folder.
  async function changeSessionDate(s, newDate) {
    var dir = state.student.dir, folder = newDate, n = 2, made = null;
    while (await dirExists(dir, folder)) { folder = newDate + '_' + n; n++; }
    try {
      made = await dir.getDirectoryHandle(folder, { create: true });
      await copyDirRecursive(s.dir, made);
      var meta = (await readJson(made, 'session.json')) || {};
      meta.date = newDate;
      await writeJson(made, 'session.json', meta);
    } catch (e) {
      if (made) { try { await dir.removeEntry(folder, { recursive: true }); } catch (e2) {} }
      throw e;
    }
    cleanup();
    await dir.removeEntry(s.name, { recursive: true });
    state.sessions = await loadSessions(dir);
  }

  function openChangeDate(idx) {
    var s = state.sessions[idx], box = $('sp' + idx);
    box.innerHTML = '<div class="date-box"><label class="lbl" for="cdDate' + idx + '">New date for this session</label>' +
      '<div class="btn-row" style="margin-bottom:0;"><input type="date" id="cdDate' + idx + '" value="' + esc(s.name.slice(0, 10)) + '">' +
      '<button class="btn" type="button" id="cdSave' + idx + '">Save date</button>' +
      '<button class="btn btn-secondary" type="button" id="cdCancel' + idx + '">Cancel</button></div>' +
      '<div class="small muted" id="cdMsg' + idx + '" style="min-height:20px;margin-top:6px;"></div></div>';
    $('cdCancel' + idx).onclick = function () { box.innerHTML = ''; };
    $('cdSave' + idx).onclick = async function () {
      var v = $('cdDate' + idx).value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) { $('cdMsg' + idx).textContent = 'Please pick a date.'; return; }
      if (v === s.name.slice(0, 10)) { box.innerHTML = ''; return; }
      $('cdSave' + idx).disabled = true; $('cdCancel' + idx).disabled = true;
      $('cdMsg' + idx).textContent = 'Moving the session… (big videos take a moment)';
      try { await changeSessionDate(s, v); toast('Date changed.'); renderStudent(); }
      catch (e) {
        $('cdMsg' + idx).textContent = 'Couldn\u2019t change the date: ' + (e && e.message ? e.message : e);
        $('cdSave' + idx).disabled = false; $('cdCancel' + idx).disabled = false;
      }
    };
  }

  function faultInputsHtml(faults, idPrefix, withFixed) {
    var h = '<datalist id="faultSuggest">' + state.suggestions.map(function (t) { return '<option value="' + esc(t) + '">'; }).join('') + '</datalist>';
    for (var i = 0; i < 3; i++) {
      h += '<div class="fault-row"><div class="fault-num">' + (i + 1) + '</div>' +
        '<input type="text" list="faultSuggest" id="' + idPrefix + i + '" value="' + esc(faults[i] || '') + '" placeholder="Fault ' + (i + 1) + '">' +
        (withFixed ? '<button class="cbtn fix-btn" type="button" data-i="' + i + '">Fixed &#10003;</button>' : '') + '</div>';
    }
    return h;
  }

  function renderStudent() {
    window.scrollTo(0, 0);
    var st = state.student, m = st.meta, ss = state.sessions;
    var h = '<button class="back" id="backBtn" type="button">&larr; All students</button>';
    h += '<h2>' + esc(m.name) + '</h2>';
    var contact = [m.email, m.phone].filter(Boolean).join('  ·  ');
    if (contact) h += '<p class="small">' + esc(contact) + '</p>';

    // Buttons on the left, the small faults box next to them, so the swing library starts higher up.
    h += '<div class="topgrid"><div class="topbtns">';
    if (ss.length >= 2) h += '<button class="btn btn-lg" id="compareLatestBtn" type="button">Compare last two sessions</button>';
    h += '<button class="btn ' + (ss.length >= 2 ? 'btn-secondary ' : '') + 'btn-lg" id="newSessionBtn" type="button">+ New session</button></div>';

    h += '<div class="card faults-compact"><h3>Top 3 faults <span class="small muted">&mdash; carried over until Fixed</span></h3>' +
      faultInputsHtml(m.faults, 'fault', true);
    if (m.fixed.length) {
      h += '<details style="margin-top:6px;"><summary class="small muted" style="cursor:pointer;">Fixed so far (' + m.fixed.length + ')</summary><ul class="fixed-list">' +
        m.fixed.slice().reverse().map(function (f) { return '<li>' + esc(f.text) + ' &mdash; fixed ' + esc(prettyDate(f.fixedOn)) + '</li>'; }).join('') + '</ul></details>';
    }
    h += '</div></div>';

    h += '<div class="card"><h3>Swing library</h3>';
    if (!ss.length) h += '<p class="muted">No sessions yet. Tap &ldquo;New session&rdquo; after filming the first swings.</p>';
    ss.forEach(function (s, i) {
      var faults = (s.meta.faults || []).filter(Boolean).join(' · ');
      h += '<div class="sess-item"><button class="sess-row" type="button" data-i="' + i + '"><img alt="" data-thumb="' + i + '">' +
        '<div><div class="d">' + esc(prettyDate(s.name)) + (s.meta.club ? ' &middot; ' + esc(s.meta.club) : '') + '</div>' +
        '<div class="f">' + (s.vids.fo ? '<span class="pill">Face-on</span>' : '') + (s.vids.dtl ? '<span class="pill">Down-the-line</span>' : '') +
        (faults ? esc(faults) : '') + '</div></div></button>' +
        '<div class="sess-acts"><button class="linkbtn chg-date" type="button" data-i="' + i + '">Change date</button>' +
        '<button class="linkbtn del-sess" type="button" data-i="' + i + '">Delete</button></div>' +
        '<div class="sess-panel" id="sp' + i + '"></div></div>';
    });
    h += '</div>';

    // Deleting a student is rare and can't be undone, so it sits at the very bottom and asks twice.
    h += '<div class="danger" id="dangerZone"><button class="linkbtn" id="delStudentBtn" type="button">Delete this student&hellip;</button></div>';
    app.innerHTML = h;

    $('backBtn').onclick = showStudents;
    $('newSessionBtn').onclick = showNewSession;
    $('delStudentBtn').onclick = function () {
      var n = ss.length;
      $('dangerZone').innerHTML =
        '<div class="danger-box"><h3>Delete ' + esc(m.name) + '?</h3>' +
        '<p>This permanently deletes <b>' + esc(m.name) + '</b>' + (n ? ' and <b>' + n + ' session' + (n === 1 ? '' : 's') + '</b>, with all their videos and saved pictures,' : '') +
        ' from this computer. <b>It cannot be undone.</b></p>' +
        '<label class="lbl" for="delConfirm">To confirm, type the student&rsquo;s name exactly:</label>' +
        '<input type="text" id="delConfirm" autocomplete="off" placeholder="' + esc(m.name) + '">' +
        '<div class="btn-row" style="margin-bottom:0;">' +
        '<button class="btn btn-danger" id="delGo" type="button" disabled>Yes, delete forever</button>' +
        '<button class="btn btn-secondary" id="delCancel" type="button">No, keep ' + esc(m.name) + '</button></div>' +
        '<div class="error" id="delErr"></div></div>';
      var inp = $('delConfirm'), go = $('delGo');
      inp.focus();
      inp.oninput = function () { go.disabled = inp.value.trim().toLowerCase() !== String(m.name).trim().toLowerCase(); };
      $('delCancel').onclick = function () { renderStudent(); };
      go.onclick = async function () {
        go.disabled = true; $('delErr').textContent = '';
        try {
          cleanup();
          await state.root.removeEntry(st.dirName, { recursive: true });
        } catch (e) {
          $('delErr').textContent = 'Couldn\u2019t delete: ' + (e && e.message ? e.message : e) + '. Close any open videos or folders for this student and try again.';
          go.disabled = false;
          return;
        }
        toast(m.name + ' deleted.');
        await showStudents();
      };
    };
    var cl = $('compareLatestBtn'); if (cl) cl.onclick = function () { showSession(0, true); };

    for (var i = 0; i < 3; i++) (function (idx) {
      $('fault' + idx).addEventListener('change', async function () {
        m.faults[idx] = this.value.trim();
        try { await saveStudentMeta(); } catch (e) { toast('Could not save: ' + (e.message || e)); }
      });
    })(i);
    Array.prototype.forEach.call(document.querySelectorAll('.fix-btn'), function (b) {
      b.onclick = async function () {
        var idx = parseInt(b.getAttribute('data-i'), 10);
        var text = (m.faults[idx] || '').trim();
        if (!text) return;
        m.fixed.push({ text: text, fixedOn: todayStr() });
        m.faults[idx] = '';
        try { await saveStudentMeta(); } catch (e) { toast('Could not save: ' + (e.message || e)); }
        renderStudent();
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll('.sess-row'), function (b) {
      b.onclick = function () { showSession(parseInt(b.getAttribute('data-i'), 10)); };
    });
    Array.prototype.forEach.call(document.querySelectorAll('.chg-date'), function (b) {
      b.onclick = function () { openChangeDate(parseInt(b.getAttribute('data-i'), 10)); };
    });
    Array.prototype.forEach.call(document.querySelectorAll('.del-sess'), function (b) {
      b.onclick = function () {
        var idx = parseInt(b.getAttribute('data-i'), 10), s = ss[idx];
        confirmDelete($('sp' + idx), {
          title: 'Delete this session?',
          html: 'This permanently deletes the session from <b>' + esc(prettyDate(s.name)) + '</b>, with its videos and saved pictures, from this computer. <b>It cannot be undone.</b>',
          onYes: async function () { await removeSession(s); toast('Session deleted.'); renderStudent(); },
          onNo: function () { $('sp' + idx).innerHTML = ''; }
        });
      };
    });
    ss.forEach(function (s, i) {
      var h2 = s.vids.fo || s.vids.dtl;
      var img = document.querySelector('img[data-thumb="' + i + '"]');
      if (h2 && img) queueThumb(h2, img);
    });
  }

  // Thumbnails are made one at a time so a big library doesn't freeze the page.
  var thumbQueue = Promise.resolve();
  function queueThumb(fileHandle, img) {
    thumbQueue = thumbQueue.then(function () {
      return makeThumb(fileHandle).then(function (u) { if (u && img.isConnected) img.src = u; }).catch(function () {});
    });
  }
  function makeThumb(fh) {
    return fh.getFile().then(function (file) {
      return new Promise(function (res) {
        var url = URL.createObjectURL(file);
        var v = document.createElement('video');
        v.muted = true; v.preload = 'metadata'; v.playsInline = true;
        var done = false;
        function fin(u) { if (done) return; done = true; clearTimeout(t); URL.revokeObjectURL(url); res(u); }
        var t = setTimeout(function () { fin(null); }, 6000);
        v.onloadedmetadata = function () { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); };
        v.onseeked = function () {
          try {
            var c = document.createElement('canvas');
            c.width = 192; c.height = Math.round(192 * (v.videoHeight / v.videoWidth)) || 108;
            c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
            fin(c.toDataURL('image/jpeg', 0.6));
          } catch (e) { fin(null); }
        };
        v.onerror = function () { fin(null); };
        v.src = url;
      });
    });
  }

  // ------------------------------------------------------------------
  // New session: pick two clips, club, faults -> saved into a dated folder
  // ------------------------------------------------------------------
  function autoAssign(items) {
    // Glen films face-on first and down-the-line second, so by time:
    // the older of the two newest clips is face-on, the newer is down-the-line.
    items.forEach(function (it) { it.role = 'skip'; });
    var sorted = items.slice().sort(function (a, b) { return a.mod - b.mod; });
    if (sorted.length === 1) sorted[0].role = 'fo';
    else if (sorted.length >= 2) {
      sorted[sorted.length - 2].role = 'fo';
      sorted[sorted.length - 1].role = 'dtl';
    }
  }

  async function showNewSession() {
    cleanup(); state.view = 'newSession';
    window.scrollTo(0, 0);
    app.innerHTML = '<p class="muted">Looking for new videos&hellip;</p>';
    var inbox = [];
    try { inbox = await inboxVideos(); } catch (e) {}
    state.ns = { picked: [], inbox: inbox, dateTouched: false, date: todayStr(), club: '', busy: false };
    autoAssign(inbox);
    renderNewSession('');
  }

  function nsItems() { return state.ns.picked.length ? state.ns.picked : state.ns.inbox; }

  function renderNewSession(msg) {
    var ns = state.ns, m = state.student.meta;
    var items = nsItems();
    var h = '<button class="back" id="backBtn" type="button">&larr; ' + esc(m.name) + '</button>';
    h += '<h2>New session &mdash; ' + esc(m.name) + '</h2>';
    if (msg) h += '<div class="notice">' + esc(msg) + '</div>';

    h += '<div class="card"><h3>1. The two videos</h3>' +
      '<div class="btn-row"><button class="btn btn-lg" id="pickBtn" type="button">Choose videos&hellip;</button></div>' +
      '<input type="file" id="pickInput" accept="video/*" multiple hidden>';
    if (!items.length) {
      h += '<div class="howto">' + stepsOpenHtml(true) +
        '<details class="copyfirst"><summary>The videos are still on the phone? Tap here for how to copy them.</summary>' + stepsCopyHtml() + '</details></div>';
    } else {
      h += '<p class="small">The older clip is set as Face-On, the newer as Down-the-Line. Press play on each one to check, and change the angle here if it&rsquo;s wrong.</p>';
      items.forEach(function (it, i) {
        h += '<div class="file-row"><video class="pv" data-i="' + i + '" controls muted playsinline preload="metadata"></video>' +
          '<div><div class="fn">' + esc(it.name) + '</div>' +
          '<div class="fm">' + esc(fmtSize(it.size)) + ' &middot; ' + esc(new Date(it.mod).toLocaleString()) + '</div></div>' +
          '<select class="role-sel" data-i="' + i + '">' +
          '<option value="skip"' + (it.role === 'skip' ? ' selected' : '') + '>Don&rsquo;t use</option>' +
          '<option value="fo"' + (it.role === 'fo' ? ' selected' : '') + '>Face-On</option>' +
          '<option value="dtl"' + (it.role === 'dtl' ? ' selected' : '') + '>Down-the-Line</option></select></div>';
      });
    }
    h += '</div>';

    h += '<div class="card"><h3>2. Club and date</h3><div class="grid2">' +
      '<div class="field"><label class="lbl" for="nsClub">Club</label><input type="text" id="nsClub" placeholder="e.g. 7-iron" value="' + esc(ns.club) + '"></div>' +
      '<div class="field"><label class="lbl" for="nsDate">Date</label><input type="date" id="nsDate" value="' + esc(ns.date) + '"></div></div></div>';

    h += '<div class="card"><h3>3. Top 3 faults today</h3><p class="small">Pre-filled from last time. Change anything that has moved on.</p>' +
      faultInputsHtml(m.faults, 'nsFault', false) + '</div>';

    var anyInbox = items.some(function (it) { return it.fromInbox && it.role !== 'skip'; });
    if (anyInbox) h += '<label class="small" style="display:block;margin-bottom:14px;"><input type="checkbox" id="rmInbox" checked> Remove the clips from the Inbox after saving</label>';

    // The Save button stays pinned to the bottom of the window, so it never needs scrolling to.
    h += '<div class="savebar"><button class="btn btn-lg" id="saveSession" type="button"' + (ns.busy ? ' disabled' : '') + '>Save session</button>' +
      '<div class="hint" id="nsStatus"></div></div>';
    app.innerHTML = h;

    // Small playable preview beside each chosen clip, so you can see which angle it is.
    Array.prototype.forEach.call(document.querySelectorAll('.pv'), function (pv) {
      var it = items[parseInt(pv.getAttribute('data-i'), 10)];
      if (!it) return;
      Promise.resolve(it.file || it.handle.getFile()).then(function (f) {
        var u = URL.createObjectURL(f); state.urls.push(u);
        pv.addEventListener('loadedmetadata', function () { if (pv.currentTime === 0 && pv.paused) pv.currentTime = 0.001; });
        pv.src = u;
      }).catch(function () {});
    });

    $('backBtn').onclick = function () { renderStudent(); };
    function usePicked(files) {
      if (!files.length) return;
      captureForm();
      ns.picked = files.map(function (f) { return { file: f, name: f.name, size: f.size, mod: clipTime(f.name, f.lastModified), fromInbox: false, role: 'skip' }; });
      autoAssign(ns.picked);
      if (!ns.dateTouched) {
        var newest = ns.picked.reduce(function (a, b) { return b.mod > a.mod ? b : a; });
        ns.date = dateStr(new Date(newest.mod));
      }
      renderNewSession('');
    }
    // Chrome/Edge remember the last folder used with this id, so after the first time the
    // window opens right where the videos are. The first time it starts in the Videos library.
    // (Don't pass a folder handle as startIn: a handle overrides the remembered folder.)
    $('pickBtn').onclick = async function () {
      if (!window.showOpenFilePicker) { $('pickInput').click(); return; }
      var hs;
      try {
        var opts = {
          id: 'swing-videos', multiple: true,
          types: [{ description: 'Videos', accept: { 'video/*': ['.mp4', '.mov', '.m4v', '.3gp', '.webm'] } }]
        };
        opts.startIn = 'videos';
        hs = await window.showOpenFilePicker(opts);
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        $('pickInput').click();
        return;
      }
      // The window worked. If anything fails from here on, say what it was instead of hiding it.
      try {
        var files = [];
        for (var i = 0; i < hs.length; i++) files.push(await hs[i].getFile());
        usePicked(files);
      } catch (e) {
        ns.picked = [];
        renderNewSession('Couldn\u2019t open the videos: ' + ((e && e.name) ? e.name + ' - ' : '') + ((e && e.message) || e));
      }
    };
    $('pickInput').onchange = function () { usePicked(Array.prototype.slice.call(this.files || [])); };
    Array.prototype.forEach.call(document.querySelectorAll('.role-sel'), function (sel) {
      sel.onchange = function () { nsItems()[parseInt(sel.getAttribute('data-i'), 10)].role = sel.value; };
    });
    $('nsDate').onchange = function () { ns.dateTouched = true; };
    $('saveSession').onclick = saveNewSession;
  }

  function captureForm() {
    var ns = state.ns;
    if ($('nsClub')) ns.club = $('nsClub').value;
    if ($('nsDate') && $('nsDate').value) ns.date = $('nsDate').value;
  }

  function setStatus(t) { var el = $('nsStatus'); if (el) el.textContent = t; }

  async function saveNewSession() {
    var ns = state.ns, st = state.student;
    captureForm();
    var items = nsItems();
    var fo = items.filter(function (it) { return it.role === 'fo'; });
    var dtl = items.filter(function (it) { return it.role === 'dtl'; });
    if (fo.length > 1 || dtl.length > 1) { renderNewSession('Only one clip can be Face-On and one Down-the-Line.'); return; }
    if (!fo.length && !dtl.length) { renderNewSession('Choose at least one video first.'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ns.date)) { renderNewSession('Please pick a date.'); return; }

    var faults = [0, 1, 2].map(function (i) { return $('nsFault' + i).value.trim(); });
    var removeFromInbox = $('rmInbox') ? $('rmInbox').checked : false;
    $('saveSession').disabled = true; ns.busy = true;

    try {
      var folder = ns.date, n = 2;
      while (await dirExists(st.dir, folder)) { folder = ns.date + '_' + n; n++; }
      var dir = await st.dir.getDirectoryHandle(folder, { create: true });
      var videos = {};
      var jobs = [];
      if (fo.length) jobs.push({ it: fo[0], base: 'face-on', key: 'faceOn' });
      if (dtl.length) jobs.push({ it: dtl[0], base: 'down-the-line', key: 'downTheLine' });

      for (var i = 0; i < jobs.length; i++) {
        var j = jobs[i];
        setStatus('Copying video ' + (i + 1) + ' of ' + jobs.length + '… (big files take a moment)');
        var file = j.it.file || await j.it.handle.getFile();
        var extM = /\.[A-Za-z0-9]+$/.exec(j.it.name);
        var destName = j.base + (extM ? extM[0].toLowerCase() : '.mp4');
        await copyFile(file, dir, destName);
        videos[j.key] = destName;
        j.copied = true;
      }

      await writeJson(dir, 'session.json', {
        date: ns.date, club: ns.club.trim(), faults: faults, notes: '',
        videos: videos, createdAt: new Date().toISOString()
      });
      st.meta.faults = faults;
      await saveStudentMeta();

      if (removeFromInbox) {
        for (var k = 0; k < jobs.length; k++) {
          if (jobs[k].it.fromInbox && jobs[k].copied) {
            try { await state.inbox.removeEntry(jobs[k].it.name); } catch (e) {}
          }
        }
      }

      state.sessions = await loadSessions(st.dir);
      var idx = state.sessions.findIndex(function (s) { return s.name === folder; });
      ns.busy = false;
      toast('Session saved.');
      await showSession(idx >= 0 ? idx : 0);
    } catch (e) {
      ns.busy = false;
      renderNewSession('Could not save: ' + (e.message || e) +
        '. If the videos came from the phone, copy them into ' + VIDEO_FOLDER + ' first and try again.');
    }
  }

  // ------------------------------------------------------------------
  // Session view: this session next to the previous one
  // ------------------------------------------------------------------
  function defaultCompare(idx, angle) {
    for (var i = idx + 1; i < state.sessions.length; i++) if (state.sessions[i].vids[angle]) return i;
    return null;
  }

  async function showSession(idx, wantCompare) {
    var s = state.sessions[idx];
    if (!s) return;
    state.sessionIdx = idx;
    // A session with both clips opens with the two angles side by side,
    // unless the person asked to compare with the previous session.
    state.angle = (s.vids.fo && s.vids.dtl && !wantCompare) ? 'both' : (s.vids.fo ? 'fo' : 'dtl');
    state.compareIdx = defaultCompare(idx, state.angle);
    await renderSession();
  }

  async function renderSession() {
    cleanup(); state.view = 'session';
    window.scrollTo(0, 0);
    var idx = state.sessionIdx, s = state.sessions[idx], angle = state.angle, st = state.student;
    var both = angle === 'both' && !!(s.vids.fo && s.vids.dtl);
    if (angle === 'both' && !both) angle = state.angle = s.vids.fo ? 'fo' : 'dtl';
    var cmpIdx = both ? null : state.compareIdx;
    var cmp = cmpIdx != null ? state.sessions[cmpIdx] : null;
    if (cmp && !cmp.vids[angle]) { cmp = null; state.compareIdx = null; }

    var urls = [];
    try {
      var sLabel = prettyDate(s.name) + (s.meta.club ? ' · ' + s.meta.club : '');
      if (both) {
        urls.push({ url: URL.createObjectURL(await s.vids.fo.getFile()), label: sLabel, dir: s.dir, angle: 'fo' });
        urls.push({ url: URL.createObjectURL(await s.vids.dtl.getFile()), label: sLabel, dir: s.dir, angle: 'dtl' });
      } else {
        if (cmp) urls.push({ url: URL.createObjectURL(await cmp.vids[angle].getFile()), label: prettyDate(cmp.name) + (cmp.meta.club ? ' · ' + cmp.meta.club : ''), dir: cmp.dir, angle: angle });
        urls.push({ url: URL.createObjectURL(await s.vids[angle].getFile()), label: sLabel, dir: s.dir, angle: angle });
      }
    } catch (e) {
      app.innerHTML = '<div class="card"><h2>Couldn&rsquo;t open the video</h2><p>' + esc(e.message || e) + '</p>' +
        '<button class="btn" id="backBtn" type="button">Back</button></div>';
      $('backBtn').onclick = renderStudent;
      return;
    }
    urls.forEach(function (u) { state.urls.push(u.url); });

    var h = '<button class="back" id="backBtn" type="button">&larr; ' + esc(st.meta.name) + '</button>';
    h += '<h2>' + esc(st.meta.name) + ' &mdash; ' + esc(prettyDate(s.name)) + (s.meta.club ? ' &middot; ' + esc(s.meta.club) : '') + '</h2>';

    h += '<div class="card">';
    h += '<div class="tabs"><button class="tab' + (both ? ' active' : '') + '" id="tabBoth" type="button"' + ((s.vids.fo && s.vids.dtl) ? '' : ' disabled') + '>Both angles</button>' +
      '<button class="tab' + (angle === 'fo' ? ' active' : '') + '" id="tabFO" type="button"' + (hasAngleAnywhere('fo') ? '' : ' disabled') + '>Face-On</button>' +
      '<button class="tab' + (angle === 'dtl' ? ' active' : '') + '" id="tabDTL" type="button"' + (hasAngleAnywhere('dtl') ? '' : ' disabled') + '>Down-the-Line</button></div>';
    if (!both) {
      h += '<div class="cmp-bar"><label class="small muted" for="cmpSel">Compare with:</label><select id="cmpSel"><option value="">Nothing (just this session)</option>';
      state.sessions.forEach(function (o, i) {
        if (i === idx || !o.vids[angle]) return;
        h += '<option value="' + i + '"' + (i === cmpIdx ? ' selected' : '') + '>' + esc(prettyDate(o.name)) + (o.meta.club ? ' · ' + esc(o.meta.club) : '') + '</option>';
      });
      h += '</select></div>';
    }

    h += '<div class="players ' + ((cmp || both) ? 'two' : '') + '">';
    urls.forEach(function (u, i) {
      h += '<div class="pl"><div class="pl-label">' + esc(u.label) + ' &middot; ' + (u.angle === 'fo' ? 'Face-On' : 'Down-the-Line') + '</div>' +
        '<div class="tools"><button class="tbtn t-draw" type="button">&#9998; Draw</button>' +
        '<button class="tbtn t-guides" type="button">&#10010; Guides</button>' +
        '<button class="tbtn t-flip" type="button">&#8644; Flip</button>' +
        '<button class="tbtn t-frame" type="button">&#128247; Save frame</button></div>' +
        '<div class="drawbar" hidden>' +
        '<button class="tbtn dt active" data-tool="line" type="button">Line</button>' +
        '<button class="tbtn dt" data-tool="circle" type="button">Circle</button>' +
        '<button class="tbtn dt" data-tool="rect" type="button">Box</button>' +
        '<button class="tbtn dt" data-tool="freehand" type="button">Freehand</button>' +
        '<button class="tbtn dt" data-tool="angle" type="button">Angle</button>' +
        '<button class="tbtn dt" data-tool="move" type="button">Move</button>' +
        '<span class="sw active" data-color="#E0A526" style="background:#E0A526"></span>' +
        '<span class="sw" data-color="#39E58C" style="background:#39E58C"></span>' +
        '<span class="sw" data-color="#FF4D4D" style="background:#FF4D4D"></span>' +
        '<span class="sw" data-color="#FFFFFF" style="background:#FFFFFF"></span>' +
        '<button class="tbtn t-undo" type="button">Undo</button>' +
        '<button class="tbtn t-clear" type="button">Clear</button>' +
        '<button class="tbtn t-del" type="button" disabled>Remove picked</button>' +
        '<span class="small muted dhint">Drag to draw a line.</span></div>' +
        '<div class="vwrap"><video playsinline muted preload="metadata" data-i="' + i + '"></video>' +
        '<canvas class="dcv"></canvas><div class="guide gv" hidden></div><div class="guide gh" hidden></div></div>' +
        '<div class="scrub"><input type="range" min="0" max="1" step="0.01" value="0"><span class="ptime">0.0s / 0.0s</span></div></div>';
    });
    h += '</div>';

    h += '<div class="ctrls"><button class="cbtn" id="toStart" type="button">&#9198; Start</button>' +
      '<button class="cbtn" id="playAll" type="button">&#9654; ' + ((cmp || both) ? 'Play both' : 'Play') + '</button>' +
      '<button class="cbtn" id="stepBack" type="button">&#10094; Frame</button>' +
      '<button class="cbtn" id="stepFwd" type="button">Frame &#10095;</button>' +
      '<div class="speed"><button data-speed="0.25" type="button">0.25x</button><button data-speed="0.5" type="button">0.5x</button><button class="active" data-speed="1" type="button">1x</button></div></div>';
    if (both) h += '<p class="hint">Face-On on the left, Down-the-Line on the right. Each video has its own bar. Tap Play both to start them together. To compare with an earlier lesson, tap Face-On or Down-the-Line above.</p>';
    else if (cmp) h += '<p class="hint">Each video has its own bar. Line both up at address, then tap Play both.</p>';
    else if (!s.vids.fo && !s.vids.dtl) h += '';
    else if (state.sessions.length > 1 && !defaultCompare(idx, angle)) h += '<p class="hint">No earlier session with this angle to compare with yet.</p>';
    h += '</div>';

    var faults = (s.meta.faults || []).filter(Boolean);
    h += '<div class="card"><h3>Faults that day</h3>' +
      (faults.length ? '<ol style="margin:0 0 14px;padding-left:20px;color:var(--text);">' + faults.map(function (f) { return '<li>' + esc(f) + '</li>'; }).join('') + '</ol>' : '<p class="muted">None recorded.</p>') +
      '<label class="lbl" for="notes">Notes</label><textarea id="notes" placeholder="Anything to remember for next time">' + esc(s.meta.notes || '') + '</textarea>' +
      '<div class="small ok" id="notesSaved" style="min-height:20px;margin-top:6px;"></div></div>';

    // Deleting is rare and permanent, so these are small links at the very bottom.
    var both2 = !!(s.vids.fo && s.vids.dtl);
    h += '<div class="danger" id="sessDanger"><div class="danger-links">';
    if (s.vids.fo) h += '<button class="linkbtn" id="delFoBtn" type="button">' + (both2 ? 'Delete the Face-On video&hellip;' : 'Delete this video&hellip;') + '</button>';
    if (s.vids.dtl) h += '<button class="linkbtn" id="delDtlBtn" type="button">' + (both2 ? 'Delete the Down-the-Line video&hellip;' : 'Delete this video&hellip;') + '</button>';
    h += '<button class="linkbtn" id="delSessBtn" type="button">Delete this session&hellip;</button></div><div id="sessDangerBox"></div></div>';
    app.innerHTML = h;

    $('backBtn').onclick = async function () { cleanup(); renderStudent(); };
    $('tabBoth').onclick = function () { switchAngle('both'); };
    $('tabFO').onclick = function () { switchAngle('fo'); };
    $('tabDTL').onclick = function () { switchAngle('dtl'); };
    if ($('cmpSel')) $('cmpSel').onchange = function () {
      state.compareIdx = this.value === '' ? null : parseInt(this.value, 10);
      renderSession();
    };
    $('notes').addEventListener('blur', async function () {
      var v = this.value;
      if (v === (s.meta.notes || '')) return;
      s.meta.notes = v;
      try {
        var meta = (await readJson(s.dir, 'session.json')) || {};
        meta.notes = v; meta.date = meta.date || s.name.slice(0, 10);
        await writeJson(s.dir, 'session.json', meta);
        $('notesSaved').textContent = 'Saved ✓';
      } catch (e) { $('notesSaved').textContent = 'Could not save notes'; }
    });
    var dbox = $('sessDangerBox');
    function askDeleteVideo(a) {
      var label = a === 'fo' ? 'Face-On' : 'Down-the-Line';
      var onlyOne = !(s.vids.fo && s.vids.dtl);
      confirmDelete(dbox, {
        title: onlyOne ? 'Delete this video?' : 'Delete the ' + label + ' video?',
        html: onlyOne
          ? 'This is the only video in this session, so the <b>whole session</b> (' + esc(prettyDate(s.name)) + ') will be deleted from this computer. <b>It cannot be undone.</b>'
          : 'This permanently deletes the <b>' + label + '</b> video from ' + esc(prettyDate(s.name)) + ' from this computer. The other angle is kept. <b>It cannot be undone.</b>',
        onYes: async function () {
          if (onlyOne) { await removeSession(s); toast('Session deleted.'); renderStudent(); return; }
          cleanup();
          await s.dir.removeEntry(s.vids[a].name);
          s.vids[a] = null;
          try {
            var meta = (await readJson(s.dir, 'session.json')) || {};
            if (meta.videos) { delete meta.videos[a === 'fo' ? 'faceOn' : 'downTheLine']; await writeJson(s.dir, 'session.json', meta); }
          } catch (e) {}
          state.angle = s.vids.fo ? 'fo' : 'dtl';
          state.compareIdx = defaultCompare(idx, state.angle);
          toast(label + ' video deleted.');
          await renderSession();
        },
        onNo: function () { dbox.innerHTML = ''; }
      });
    }
    if ($('delFoBtn')) $('delFoBtn').onclick = function () { askDeleteVideo('fo'); };
    if ($('delDtlBtn')) $('delDtlBtn').onclick = function () { askDeleteVideo('dtl'); };
    $('delSessBtn').onclick = function () {
      confirmDelete(dbox, {
        title: 'Delete this session?',
        html: 'This permanently deletes the session from <b>' + esc(prettyDate(s.name)) + '</b>, with its videos and saved pictures, from this computer. <b>It cannot be undone.</b>',
        onYes: async function () { await removeSession(s); toast('Session deleted.'); renderStudent(); },
        onNo: function () { dbox.innerHTML = ''; }
      });
    };
    bindPlayers(urls);
  }

  function hasAngleAnywhere(a) { return state.sessions[state.sessionIdx].vids[a] !== null; }

  function switchAngle(a) {
    var vids = state.sessions[state.sessionIdx].vids;
    if (a === 'both' ? !(vids.fo && vids.dtl) : !vids[a]) return;
    state.angle = a;
    state.compareIdx = a === 'both' ? null : defaultCompare(state.sessionIdx, a);
    renderSession();
  }

  // Per-video review tools: draw (line / freehand / angle), guide lines, flip, save frame.
  // Strokes are stored as fractions of the box (0..1) so they survive resizing.
  function attachTools(el, v, info) {
    var wrap = el.querySelector('.vwrap'), cv = el.querySelector('.dcv'), ctx = cv.getContext('2d');
    var bar = el.querySelector('.drawbar'), hint = el.querySelector('.dhint');
    var btnDraw = el.querySelector('.t-draw'), btnGuides = el.querySelector('.t-guides');
    var btnFlip = el.querySelector('.t-flip'), btnFrame = el.querySelector('.t-frame');
    var gv = el.querySelector('.gv'), gh = el.querySelector('.gh');
    var strokes = [], active = null, anglePts = [], tool = 'line', color = '#E0A526', drawOn = false, flipped = false;
    var selected = null, moving = null;  // Move tool: the picked drawing, and the drag in progress
    var btnDel = el.querySelector('.t-del');
    var HINTS = {
      line: 'Drag to draw a line.', circle: 'Drag from one corner to the opposite corner.', rect: 'Drag from one corner to the opposite corner.',
      freehand: 'Drag to draw freely.', angle: 'Tap 3 points: end, corner, end.',
      move: 'Click a drawing, then drag it where you want it.'
    };
    function isShape(t) { return t === 'line' || t === 'circle' || t === 'rect'; }  // two-point tools: press, drag, release

    function size() {
      var w = wrap.clientWidth, h = wrap.clientHeight;
      if (!w || !h) return;
      cv.width = w; cv.height = h; redraw();
    }
    function P(s, p) { return { x: p.x * cv.width, y: p.y * cv.height }; }
    function paint(s) {
      ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      var pts = s.points.map(function (p) { return P(s, p); });
      if (s.tool === 'line') {
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); ctx.lineTo(pts[1].x, pts[1].y); ctx.stroke();
      } else if ((s.tool === 'rect' || s.tool === 'circle') && pts.length >= 2) {
        // Both are drawn inside the box dragged from one corner to the opposite corner.
        var bx = Math.min(pts[0].x, pts[1].x), by = Math.min(pts[0].y, pts[1].y);
        var bw = Math.abs(pts[1].x - pts[0].x), bh = Math.abs(pts[1].y - pts[0].y);
        if (s.tool === 'rect') ctx.strokeRect(bx, by, bw, bh);
        else { ctx.beginPath(); ctx.ellipse(bx + bw / 2, by + bh / 2, bw / 2, bh / 2, 0, 0, Math.PI * 2); ctx.stroke(); }
      } else if (s.tool === 'angle' && pts.length === 3) {
        var a = pts[0], c = pts[1], b = pts[2];
        ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(a.x, a.y); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        ctx.beginPath(); ctx.arc(c.x, c.y, 4, 0, Math.PI * 2); ctx.fill();
        var v1 = { x: a.x - c.x, y: a.y - c.y }, v2 = { x: b.x - c.x, y: b.y - c.y };
        var m1 = Math.hypot(v1.x, v1.y), m2 = Math.hypot(v2.x, v2.y), deg = 0;
        if (m1 > 0 && m2 > 0) deg = Math.round(Math.acos(Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / (m1 * m2)))) * 180 / Math.PI);
        ctx.font = 'bold 16px Inter, sans-serif';
        ctx.fillStyle = '#1A1D21'; ctx.fillText(deg + '°', c.x + 11, c.y - 9);
        ctx.fillStyle = s.color; ctx.fillText(deg + '°', c.x + 10, c.y - 10);
      } else if (s.tool === 'freehand' && pts.length > 1) {
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
        for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      } else if (s.tool === 'angle') {
        pts.forEach(function (p) { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.fill(); });
      }
    }
    function redraw() {
      ctx.clearRect(0, 0, cv.width, cv.height);
      strokes.forEach(paint);
      if (active) paint(active);
      if (tool === 'angle' && anglePts.length) paint({ tool: 'angle', color: color, points: anglePts });
      if (selected && drawOn) {
        // Dashed frame around the picked drawing (taken off again before a frame is saved).
        var xs = selected.points.map(function (p) { return p.x * cv.width; }), ys = selected.points.map(function (p) { return p.y * cv.height; });
        var x0 = Math.min.apply(null, xs) - 8, y0 = Math.min.apply(null, ys) - 8, x1 = Math.max.apply(null, xs) + 8, y1 = Math.max.apply(null, ys) + 8;
        ctx.save(); ctx.lineWidth = 2; ctx.setLineDash([7, 5]);
        ctx.strokeStyle = '#1A1D21'; ctx.strokeRect(x0 + 1, y0 + 1, x1 - x0, y1 - y0);
        ctx.strokeStyle = '#FFFFFF'; ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
        ctx.restore();
      }
    }
    function setSelected(s) { selected = s; btnDel.disabled = !s; redraw(); }

    // Which drawing is under the pointer? Lines and outlines are grabbed near the stroke;
    // boxes and circles can also be grabbed from inside (outlines win, so small things inside a box stay reachable).
    function segDist(px, py, a, b) {
      var dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      var t = l2 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
      return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
    }
    function nearOutline(s, px, py, tol) {
      var q = s.points.map(function (p) { return { x: p.x * cv.width, y: p.y * cv.height }; });
      if (s.tool === 'line') return segDist(px, py, q[0], q[1]) <= tol;
      if (s.tool === 'freehand') { for (var i = 1; i < q.length; i++) if (segDist(px, py, q[i - 1], q[i]) <= tol) return true; return q.length === 1 && Math.hypot(px - q[0].x, py - q[0].y) <= tol; }
      if (s.tool === 'angle') {
        if (q.length < 3) return q.some(function (p) { return Math.hypot(px - p.x, py - p.y) <= tol; });
        return segDist(px, py, q[1], q[0]) <= tol || segDist(px, py, q[1], q[2]) <= tol;
      }
      var x0 = Math.min(q[0].x, q[1].x), y0 = Math.min(q[0].y, q[1].y), x1 = Math.max(q[0].x, q[1].x), y1 = Math.max(q[0].y, q[1].y);
      if (s.tool === 'rect') {
        return segDist(px, py, { x: x0, y: y0 }, { x: x1, y: y0 }) <= tol || segDist(px, py, { x: x1, y: y0 }, { x: x1, y: y1 }) <= tol ||
          segDist(px, py, { x: x1, y: y1 }, { x: x0, y: y1 }) <= tol || segDist(px, py, { x: x0, y: y1 }, { x: x0, y: y0 }) <= tol;
      }
      var rx = Math.max((x1 - x0) / 2, 1), ry = Math.max((y1 - y0) / 2, 1);
      var k = Math.hypot((px - (x0 + rx)) / rx, (py - (y0 + ry)) / ry);
      return Math.abs(k - 1) * Math.min(rx, ry) <= tol;
    }
    function insideShape(s, px, py, tol) {
      if (s.tool !== 'rect' && s.tool !== 'circle') return false;
      var a = { x: s.points[0].x * cv.width, y: s.points[0].y * cv.height }, b = { x: s.points[1].x * cv.width, y: s.points[1].y * cv.height };
      var x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
      if (s.tool === 'rect') return px >= x0 - tol && px <= x1 + tol && py >= y0 - tol && py <= y1 + tol;
      var rx = Math.max((x1 - x0) / 2, 1), ry = Math.max((y1 - y0) / 2, 1);
      return Math.hypot((px - (x0 + rx)) / rx, (py - (y0 + ry)) / ry) <= 1;
    }
    function pick(p) {
      var px = p.x * cv.width, py = p.y * cv.height, tol = 12, i;
      for (i = strokes.length - 1; i >= 0; i--) if (nearOutline(strokes[i], px, py, tol)) return strokes[i];
      for (i = strokes.length - 1; i >= 0; i--) if (insideShape(strokes[i], px, py, tol)) return strokes[i];
      return null;
    }
    function pt(e) {
      var r = cv.getBoundingClientRect();
      return { x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) };
    }
    cv.addEventListener('pointerdown', function (e) {
      if (!drawOn) return;
      e.preventDefault();
      var p = pt(e);
      if (tool === 'move') {
        var hit = pick(p);
        setSelected(hit);
        if (hit) {
          moving = { start: p, orig: hit.points.map(function (q) { return { x: q.x, y: q.y }; }) };
          try { cv.setPointerCapture(e.pointerId); } catch (x) {}
        }
        return;
      }
      if (tool === 'angle') {
        anglePts.push(p);
        if (anglePts.length === 3) { strokes.push({ tool: 'angle', color: color, points: anglePts.slice() }); anglePts = []; }
        redraw(); return;
      }
      active = { tool: tool, color: color, points: isShape(tool) ? [p, p] : [p] };
      try { cv.setPointerCapture(e.pointerId); } catch (x) {}
    });
    cv.addEventListener('pointermove', function (e) {
      if (drawOn && moving && selected) {
        // Slide the whole drawing; keep it inside the picture.
        var m = pt(e), xs = moving.orig.map(function (q) { return q.x; }), ys = moving.orig.map(function (q) { return q.y; });
        var dx = Math.max(-Math.min.apply(null, xs), Math.min(1 - Math.max.apply(null, xs), m.x - moving.start.x));
        var dy = Math.max(-Math.min.apply(null, ys), Math.min(1 - Math.max.apply(null, ys), m.y - moving.start.y));
        selected.points = moving.orig.map(function (q) { return { x: q.x + dx, y: q.y + dy }; });
        redraw();
        return;
      }
      if (!drawOn || !active) return;
      var p = pt(e);
      if (isShape(tool)) active.points[1] = p; else active.points.push(p);
      redraw();
    });
    function end() {
      if (moving) { moving = null; redraw(); return; }
      if (!active) return;
      // A tap with no drag would leave an invisible dot; keep only real shapes.
      var a = active.points[0], z = active.points[active.points.length - 1];
      var tiny = isShape(active.tool) && Math.abs(z.x - a.x) < 0.005 && Math.abs(z.y - a.y) < 0.005;
      if (!tiny) strokes.push(active);
      active = null; redraw();
    }
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);

    btnDraw.onclick = function () {
      drawOn = !drawOn; anglePts = [];
      btnDraw.classList.toggle('active', drawOn);
      bar.hidden = !drawOn; cv.classList.toggle('on', drawOn);
      if (drawOn) v.pause();
      setSelected(null);
    };
    Array.prototype.forEach.call(bar.querySelectorAll('.dt'), function (b) {
      b.onclick = function () {
        tool = b.getAttribute('data-tool'); anglePts = []; moving = null;
        Array.prototype.forEach.call(bar.querySelectorAll('.dt'), function (o) { o.classList.toggle('active', o === b); });
        cv.style.cursor = tool === 'move' ? 'move' : '';
        hint.textContent = HINTS[tool]; setSelected(null);
      };
    });
    Array.prototype.forEach.call(bar.querySelectorAll('.sw'), function (b) {
      b.onclick = function () {
        color = b.getAttribute('data-color');
        Array.prototype.forEach.call(bar.querySelectorAll('.sw'), function (o) { o.classList.toggle('active', o === b); });
      };
    });
    el.querySelector('.t-undo').onclick = function () { if (anglePts.length) anglePts.pop(); else strokes.pop(); setSelected(null); };
    el.querySelector('.t-clear').onclick = function () { strokes = []; active = null; anglePts = []; moving = null; setSelected(null); };
    btnDel.onclick = function () {
      if (!selected) return;
      strokes = strokes.filter(function (s) { return s !== selected; });
      moving = null; setSelected(null);
    };

    // Guide lines: one vertical, one horizontal, both draggable.
    function dragGuide(g, axis) {
      var on = false;
      g.addEventListener('pointerdown', function (e) { on = true; try { g.setPointerCapture(e.pointerId); } catch (x) {} });
      g.addEventListener('pointermove', function (e) {
        if (!on) return;
        var r = wrap.getBoundingClientRect();
        if (axis === 'x') g.style.left = Math.max(0, Math.min(100, (e.clientX - r.left) / r.width * 100)) + '%';
        else g.style.top = Math.max(0, Math.min(100, (e.clientY - r.top) / r.height * 100)) + '%';
      });
      g.addEventListener('pointerup', function () { on = false; });
      g.addEventListener('pointercancel', function () { on = false; });
    }
    dragGuide(gv, 'x'); dragGuide(gh, 'y');
    btnGuides.onclick = function () {
      var show = gv.hidden;
      gv.hidden = !show; gh.hidden = !show;
      btnGuides.classList.toggle('active', show);
    };

    btnFlip.onclick = function () {
      flipped = !flipped;
      v.classList.toggle('flipped', flipped);
      btnFlip.classList.toggle('active', flipped);
      // Drawings would end up on the wrong side of the golfer, so start them over.
      strokes = []; active = null; anglePts = []; moving = null; setSelected(null);
    };

    // Save frame: the picture exactly as shown (video + drawing) into the session's "frames" folder.
    btnFrame.onclick = async function () {
      var vw = v.videoWidth, vh = v.videoHeight;
      if (!vw || !vh) { toast('Video is still loading.'); return; }
      if (selected) setSelected(null);  // the dashed "picked" frame is not part of the picture
      try {
        var out = document.createElement('canvas'); out.width = vw; out.height = vh;
        var o = out.getContext('2d');
        if (flipped) { o.translate(vw, 0); o.scale(-1, 1); }
        o.drawImage(v, 0, 0, vw, vh);
        o.setTransform(1, 0, 0, 1, 0, 0);
        if (cv.width) o.drawImage(cv, 0, 0, cv.width, cv.height, 0, 0, vw, vh);
        var blob = await new Promise(function (res) { out.toBlob(res, 'image/png'); });
        var fdir = await info.dir.getDirectoryHandle('frames', { create: true });
        var base = (info.angle === 'fo' ? 'face-on' : 'down-the-line') + '_' + v.currentTime.toFixed(2) + 's', name = base + '.png', n = 2;
        while (await fileExists(fdir, name)) { name = base + '_' + n + '.png'; n++; }
        var fh = await fdir.getFileHandle(name, { create: true });
        var w = await fh.createWritable(); await w.write(blob); await w.close();
        toast('Frame saved in this session’s folder (frames/' + name + ').');
      } catch (e) { toast('Could not save the frame: ' + (e.message || e)); }
    };

    if (window.ResizeObserver) new ResizeObserver(size).observe(wrap);
    v.addEventListener('loadedmetadata', size);
    size();
  }

  async function fileExists(dir, name) {
    try { await dir.getFileHandle(name); return true; } catch (e) { return false; }
  }

  function bindPlayers(urls) {
    var players = [];
    Array.prototype.forEach.call(document.querySelectorAll('.pl'), function (el, i) {
      var v = el.querySelector('video'), r = el.querySelector('input[type=range]'), t = el.querySelector('.ptime');
      var p = { v: v, r: r, t: t };
      players.push(p);
      function upd() {
        if (!isFinite(v.duration)) return;
        r.max = v.duration; r.value = v.currentTime;
        t.textContent = fmtT(v.currentTime) + ' / ' + fmtT(v.duration);
      }
      v.addEventListener('loadedmetadata', upd);
      v.addEventListener('loadedmetadata', function () {
        // Shape the box to the clip (tall phone clips, wide clips, anything between).
        if (v.videoWidth && v.videoHeight) {
          el.querySelector('.vwrap').style.setProperty('--r', (v.videoWidth / v.videoHeight).toFixed(4));
        }
        // Some browsers leave the box black until playback starts; a tiny seek paints frame one.
        if (v.currentTime === 0 && v.paused) v.currentTime = 0.001;
      });
      v.preload = 'auto';
      v.addEventListener('timeupdate', upd);
      v.addEventListener('seeked', upd);
      v.addEventListener('play', refreshPlay);
      v.addEventListener('pause', refreshPlay);
      v.addEventListener('ended', refreshPlay);
      r.addEventListener('input', function () { v.pause(); v.currentTime = parseFloat(r.value); });
      attachTools(el, v, urls[i]);
      v.src = urls[i].url;
    });
    var playBtn = $('playAll');
    var two = players.length > 1;
    function anyPlaying() { return players.some(function (p) { return !p.v.paused && !p.v.ended; }); }
    function refreshPlay() { playBtn.innerHTML = (anyPlaying() ? '&#10073;&#10073; Pause' : '&#9654; ' + (two ? 'Play both' : 'Play')) + (anyPlaying() && two ? ' both' : ''); }
    playBtn.onclick = function () {
      if (anyPlaying()) { players.forEach(function (p) { p.v.pause(); }); return; }
      players.forEach(function (p) {
        if (p.v.ended || (isFinite(p.v.duration) && p.v.currentTime >= p.v.duration - 0.05)) p.v.currentTime = 0;
        p.v.play();
      });
    };
    $('toStart').onclick = function () { players.forEach(function (p) { p.v.pause(); p.v.currentTime = 0; }); };
    function step(d) {
      players.forEach(function (p) {
        p.v.pause();
        var dur = p.v.duration || 0;
        p.v.currentTime = Math.max(0, Math.min(dur, p.v.currentTime + d));
      });
    }
    $('stepBack').onclick = function () { step(-FRAME_STEP); };
    $('stepFwd').onclick = function () { step(FRAME_STEP); };
    var speedBtns = document.querySelectorAll('.speed button');
    Array.prototype.forEach.call(speedBtns, function (b) {
      b.onclick = function () {
        var sp = parseFloat(b.getAttribute('data-speed'));
        players.forEach(function (p) { p.v.playbackRate = sp; });
        Array.prototype.forEach.call(speedBtns, function (x) { x.classList.remove('active'); });
        b.classList.add('active');
      };
    });
  }

  start();
})();
