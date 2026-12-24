// Site View storage: workspaces, the streaming data logger and the recent-files list.
// Pure Node (no Electron, no dialogs). The desktop app and the network server share it.
//
// Ids and file names that arrive from a client are never joined into a path as-is:
// a workspace id is a plain token and a log name is reduced to a safe base name, so
// nothing a client sends can reach outside the workspace and log folders.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WORKSPACE_EXT = '.svws';
const MAX_WORKSPACE_BYTES = 8 * 1024 * 1024;
const MAX_LOG_ROW_LENGTH = 64 * 1024;
const MAX_LOG_HEADER_LENGTH = 2 * 1024 * 1024;

// A workspace id is the file's base name. Files a user copied into the folder by hand
// keep working, but nothing that could name another folder or a hidden file is accepted.
function isValidWorkspaceId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return false;
  if (/[\\/:*?"<>|\x00-\x1f]/.test(id)) return false;
  if (id.startsWith('.') || id.endsWith(' ') || id.endsWith('.')) return false;
  return true;
}

// Reduce a requested log name to a base name made of safe characters.
function sanitizeLogName(name) {
  if (typeof name !== 'string') return '';
  const base = name.replace(/\\/g, '/').split('/').pop() || '';
  return base
    .replace(/\.csv$/i, '')
    .replace(/[^A-Za-z0-9 ._()-]/g, '_')
    .replace(/^[. ]+/, '')
    .slice(0, 120)
    .trim();
}

function newWorkspaceId() {
  return `ws-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

class SiteViewStore {
  // options: { userDataDir, documentsDir, onRecentChanged }
  constructor(options = {}) {
    if (!options.userDataDir) throw new Error('SiteViewStore needs userDataDir');
    if (!options.documentsDir) throw new Error('SiteViewStore needs documentsDir');
    this.userDataDir = options.userDataDir;
    this.documentsDir = options.documentsDir;
    this.onRecentChanged = typeof options.onRecentChanged === 'function' ? options.onRecentChanged : () => {};
    this.prefs = null;
    this.recent = null;
    /** @type {Map<string, {stream: fs.WriteStream, filePath: string}>} */
    this.logs = new Map();
  }

  // ─── Preferences (folders) ─────────────────────────────────────────────────

  _prefsPath() {
    return path.join(this.userDataDir, 'ws-prefs.json');
  }

  _loadPrefs() {
    if (this.prefs) return this.prefs;
    try {
      const parsed = JSON.parse(fs.readFileSync(this._prefsPath(), 'utf8'));
      this.prefs = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      this.prefs = {};
    }
    return this.prefs;
  }

  _savePrefs() {
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(this._prefsPath(), JSON.stringify(this.prefs, null, 2), 'utf8');
    } catch (_) { /* best effort, as before */ }
  }

  _defaultWorkspacesDir() {
    return path.join(this.documentsDir, 'DWM-Control', 'Workspaces');
  }

  getWorkspacesDir() {
    const prefs = this._loadPrefs();
    const dir = prefs.workspacesDir || this._defaultWorkspacesDir();
    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* reported by the caller's fs error */ }
    }
    return dir;
  }

  setWorkspacesDir(dir) {
    this._loadPrefs().workspacesDir = dir;
    this._savePrefs();
    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* as above */ }
    }
    return dir;
  }

  getLogsDir() {
    const prefs = this._loadPrefs();
    const dir = prefs.logsDir || path.join(prefs.workspacesDir || this._defaultWorkspacesDir(), 'Logs');
    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* as above */ }
    }
    return dir;
  }

  setLogsDir(dir) {
    this._loadPrefs().logsDir = dir;
    this._savePrefs();
    if (!fs.existsSync(dir)) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* as above */ }
    }
    return dir;
  }

  // ─── Workspaces ────────────────────────────────────────────────────────────

  _workspacePath(id) {
    if (!isValidWorkspaceId(id)) throw new Error('Invalid workspace id');
    return path.join(this.getWorkspacesDir(), id + WORKSPACE_EXT);
  }

  listWorkspaces() {
    const dir = this.getWorkspacesDir();
    const workspaces = [];
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(WORKSPACE_EXT)); } catch (_) { files = []; }
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        workspaces.push({
          id: f.slice(0, -WORKSPACE_EXT.length),
          name: data.name || 'Untitled',
          createdAt: data.createdAt || null,
          modifiedAt: data.modifiedAt || null,
          componentCount: data.componentCount || 0,
          thumbnail: data.thumbnail || null,
        });
      } catch (_) { /* skip unreadable files */ }
    }
    workspaces.sort((a, b) => (b.modifiedAt || '').localeCompare(a.modifiedAt || ''));
    return { workspaces, workspacesDir: dir };
  }

  saveWorkspace({ id, name, schematic, thumbnail, componentCount } = {}) {
    const wsId = id || newWorkspaceId();
    const filePath = this._workspacePath(wsId);
    let createdAt = new Date().toISOString();
    if (fs.existsSync(filePath)) {
      try { createdAt = JSON.parse(fs.readFileSync(filePath, 'utf8')).createdAt || createdAt; } catch (_) { /* keep new */ }
    }
    const data = {
      version: 1, name, createdAt,
      modifiedAt: new Date().toISOString(),
      componentCount, thumbnail, schematic,
    };
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > MAX_WORKSPACE_BYTES) throw new Error('Workspace is too large');
    fs.writeFileSync(filePath, text, 'utf8');
    return { success: true, id: wsId };
  }

  loadWorkspace({ id } = {}) {
    try {
      const data = JSON.parse(fs.readFileSync(this._workspacePath(id), 'utf8'));
      return { success: true, id, name: data.name, schematic: data.schematic };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  deleteWorkspace({ id } = {}) {
    try { fs.unlinkSync(this._workspacePath(id)); return { success: true }; }
    catch (e) { return { success: false, error: e.message }; }
  }

  renameWorkspace({ id, name } = {}) {
    try {
      const filePath = this._workspacePath(id);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      data.name = name;
      data.modifiedAt = new Date().toISOString();
      fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
      return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
  }

  duplicateWorkspace({ id } = {}) {
    try {
      const data = JSON.parse(fs.readFileSync(this._workspacePath(id), 'utf8'));
      const newId = newWorkspaceId();
      data.name = (data.name || 'Untitled') + ' (Copy)';
      data.createdAt = new Date().toISOString();
      data.modifiedAt = new Date().toISOString();
      fs.writeFileSync(this._workspacePath(newId), JSON.stringify(data), 'utf8');
      return { success: true, id: newId };
    } catch (e) { return { success: false, error: e.message }; }
  }

  // Full stored document for one workspace (used to export it).
  readWorkspaceDocument({ id } = {}) {
    return JSON.parse(fs.readFileSync(this._workspacePath(id), 'utf8'));
  }

  // Add a workspace from the text of an exported file.
  importWorkspaceText(raw) {
    try {
      if (typeof raw !== 'string') return { success: false, error: 'Invalid workspace file' };
      if (Buffer.byteLength(raw) > MAX_WORKSPACE_BYTES) return { success: false, error: 'Workspace file is too large' };
      const data = JSON.parse(raw);
      if (!data || data.version !== 1) return { success: false, error: 'Invalid workspace file' };
      const newId = newWorkspaceId();
      data.createdAt = data.createdAt || new Date().toISOString();
      data.modifiedAt = new Date().toISOString();
      fs.writeFileSync(this._workspacePath(newId), JSON.stringify(data), 'utf8');
      return { success: true, id: newId, name: data.name || 'Imported' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  // ─── Recent site-view files (desktop only) ─────────────────────────────────

  _recentPath() {
    return path.join(this.userDataDir, 'recent-site-views.json');
  }

  getRecent() {
    if (this.recent) return this.recent;
    try {
      const parsed = JSON.parse(fs.readFileSync(this._recentPath(), 'utf8'));
      this.recent = Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      this.recent = [];
    }
    return this.recent;
  }

  addRecent(filePath) {
    let list = this.getRecent().filter((p) => p !== filePath);
    list.unshift(filePath);
    if (list.length > 10) list = list.slice(0, 10);
    this.recent = list;
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(this._recentPath(), JSON.stringify(list), 'utf8');
    } catch (_) { /* best effort */ }
    this.onRecentChanged(list);
  }

  // ─── Streaming data logger ─────────────────────────────────────────────────
  // Each row is written to disk as it arrives: crash-safe, nothing accumulates in
  // memory. Every client has its own log, so two browsers can log independently.

  openLog(clientId, { header, filename } = {}) {
    this._endLog(clientId);
    if (typeof header !== 'string') header = '';
    if (header.length > MAX_LOG_HEADER_LENGTH) return { success: false, error: 'Log header is too large' };

    const dir = this.getLogsDir();
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const base = sanitizeLogName(filename) || `log-${ts}`;
    const filePath = path.join(dir, `${base}.csv`);
    try {
      const stream = fs.createWriteStream(filePath, { flags: 'a', encoding: 'utf8' });
      stream.on('error', (err) => {
        console.error('Log stream error:', err);
        const current = this.logs.get(clientId);
        if (current && current.stream === stream) this.logs.delete(clientId);
      });
      // UTF-8 BOM for Excel compatibility, then the header block (already CRLF-terminated by the renderer)
      stream.write('\uFEFF' + header + '\r\n');
      this.logs.set(clientId, { stream, filePath });
      return { success: true, filePath };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  writeLogRow(clientId, { row } = {}) {
    const log = this.logs.get(clientId);
    if (!log || log.stream.destroyed) return { success: false, error: 'No open log stream' };
    if (typeof row !== 'string' || row.length > MAX_LOG_ROW_LENGTH) return { success: false, error: 'Invalid log row' };
    try {
      log.stream.write(row + '\r\n');
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  closeLog(clientId) {
    const log = this.logs.get(clientId);
    if (!log) return Promise.resolve({ success: false, error: 'No open log stream' });
    this.logs.delete(clientId);
    return new Promise((resolve) => {
      log.stream.end(() => resolve({ success: true, filePath: log.filePath }));
    });
  }

  _endLog(clientId) {
    const log = this.logs.get(clientId);
    if (!log) return;
    this.logs.delete(clientId);
    try { log.stream.end(); } catch (_) { /* already closed */ }
  }

  // A client went away: finish its log so nothing is lost.
  releaseClient(clientId) {
    this._endLog(clientId);
  }

  closeAllLogs() {
    for (const clientId of [...this.logs.keys()]) this._endLog(clientId);
  }
}

module.exports = {
  SiteViewStore,
  isValidWorkspaceId,
  sanitizeLogName,
  WORKSPACE_EXT,
  MAX_WORKSPACE_BYTES,
};
