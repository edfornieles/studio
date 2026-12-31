// Jabber → Google Drive backup
//
// Lives next to diary-sync in the Diary's script project and uses the same JABBER_KEY.
// Every night, into a Drive folder called "Jabber backup", it:
//   1. saves one dated zip of everything that changes: diary, notes, recall, texts, progress
//      (the last 30 days are kept, and the first of each month for good);
//   2. copies any new recordings, audiobooks, covers and PDFs, once each.
// The first copy is large, so it works in five-minute stretches until it has caught up.
// It only reads from Jabber, and only ever touches its own folder in Drive.
//
// Setup, once: choose "setupBackup" in the toolbar and press Run; allow access when Google asks.

const BACKUP_FROM = 'https://jabber.edfornieles.com/library/_backup';
const BACKUP_KEEP_DAYS = 30;
const BACKUP_RUN_MS = 4 * 60 * 1000; // Google stops a script after six minutes

function setupBackup() {
  clearBackupTriggers_(['backupNightly', 'backupMore']);
  ScriptApp.newTrigger('backupNightly').timeBased().everyDays(1).atHour(3).create();
  backupNightly();
}

function backupNightly() { runBackup_(); }
function backupMore() { runBackup_(); }

function runBackup_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // still busy with the last stretch
  try {
    clearBackupTriggers_(['backupMore']);
    const until = Date.now() + BACKUP_RUN_MS;
    const names = JSON.parse(getFromJabber_(['']) [0].getContentText()).files;
    const media = /\.(mp3|m4a|mp4|webm|ogg|wav|jpe?g|png|pdf|epub)$/i;
    const root = backupFolder_();
    snapshot_(root, names.filter(n => !media.test(n)));
    const left = copyNew_(root, names.filter(n => media.test(n)), until);
    const now = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'd MMM yyyy, HH:mm');
    root.setDescription(left ? `${now}: notes saved; ${left} audio files still to copy` : `${now}: everything backed up`);
    console.log(root.getDescription() + ' · ' + root.getUrl());
    if (left) ScriptApp.newTrigger('backupMore').timeBased().after(60 * 1000).create();
  } finally { lock.releaseLock(); }
}

function clearBackupTriggers_(names) {
  ScriptApp.getProjectTriggers().filter(t => names.includes(t.getHandlerFunction())).forEach(t => ScriptApp.deleteTrigger(t));
}

// Files by name ('' is the list of them all). Fails rather than saving a backup with holes in it.
function getFromJabber_(names) {
  const key = PropertiesService.getScriptProperties().getProperty('JABBER_KEY');
  if (!key) throw new Error('Add JABBER_KEY under Project Settings → Script properties first.');
  const res = UrlFetchApp.fetchAll(names.map(n => ({
    url: BACKUP_FROM + (n && '/' + n.split('/').map(encodeURIComponent).join('/')) + '?key=' + encodeURIComponent(key), muteHttpExceptions: true,
  })));
  res.forEach((r, i) => { if (r.getResponseCode() !== 200) throw new Error(`Jabber answered ${r.getResponseCode()} for ${names[i] || 'the list of files'}`); });
  return res;
}

function backupFolder_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty('BACKUP_FOLDER');
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) { /* gone: start a new one */ } }
  const f = DriveApp.createFolder('Jabber backup');
  props.setProperty('BACKUP_FOLDER', f.getId());
  return f;
}
function subfolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function snapshot_(root, names) {
  const folder = subfolder_(root, 'Notes and diary');
  const name = `jabber-${Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd')}.zip`;
  if (folder.getFilesByName(name).hasNext()) return; // done today
  const blobs = [];
  for (let i = 0; i < names.length; i += 25) {
    const part = names.slice(i, i + 25);
    getFromJabber_(part).forEach((r, k) => blobs.push(r.getBlob().setName(part[k])));
  }
  folder.createFile(Utilities.zip(blobs, name));
  // Tidy up its own old snapshots.
  const limit = Utilities.formatDate(new Date(Date.now() - BACKUP_KEEP_DAYS * 864e5), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next(), m = f.getName().match(/^jabber-(\d{4}-\d\d-(\d\d))\.zip$/);
    if (m && m[1] < limit && m[2] !== '01') f.setTrashed(true);
  }
}

// Recordings and audiobooks never change, so each is copied once, into the same folders as in Jabber.
function copyNew_(root, names, until) {
  const top = subfolder_(root, 'Audio and files');
  const groups = {};
  for (const n of names) { const at = n.lastIndexOf('/'); (groups[n.slice(0, at)] = groups[n.slice(0, at)] || []).push(n.slice(at + 1)); }
  let left = 0;
  for (const path of Object.keys(groups)) {
    if (Date.now() > until) { left += groups[path].length; continue; }
    const dir = path.split('/').reduce(subfolder_, top);
    const have = new Set(), it = dir.getFiles();
    while (it.hasNext()) have.add(it.next().getName());
    for (const f of groups[path].filter(f => !have.has(f))) {
      if (Date.now() > until) { left++; continue; }
      dir.createFile(getFromJabber_([path + '/' + f])[0].getBlob().setName(f));
    }
  }
  return left;
}
