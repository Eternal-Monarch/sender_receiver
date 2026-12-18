"use strict";

// ==================== EASY CONFIG (EDIT IF NEEDED) ====================
const PUBLIC_PORT = 3000;                  // Cloudflare Tunnel forwards here (/u/ receive + /d/ send)
const ADMIN_PORT  = 4000;                  // Fixed local Admin Panel: http://127.0.0.1:4000
const DEFAULT_SAVE_DIR = "E:\\Received Files"; // External HDD folder for received files
const CHUNK_MB = 8;                        // 8 MB per upload chunk (no total file size cap!)
const AUTO_START_TUNNEL = true;            // true = auto-runs cloudflared & fills live link in Admin Panel
const FIXED_PUBLIC_URL = "";               // Set only if using a domain + Named Tunnel (e.g. "https://files.mydomain.com")
const STALE_SEC = 300;                     // 5 min silence before a stuck upload/download lock clears
const MAX_FOLDER_FILES = 500;              // Safety limit when expanding a picked folder into a share link
// ======================================================================

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_FILE = path.join(__dirname, "data.json");
const MAX_CHUNK_BYTES = 20 * 1024 * 1024;
const CHUNK_SIZE = Math.max(1, CHUNK_MB) * 1024 * 1024;
const ID_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const REGION_NAMES = (() => {
  try { return new Intl.DisplayNames(["en"], { type: "region" }); } catch { return null; }
})();

// Runtime state (single clean JSON file, NO password/hash/lockout on fixed local port 4000)
let db = loadDb();
let saveTimer = null;
let cloudflaredProc = null;
let tunnelStatus = FIXED_PUBLIC_URL ? "fixed" : (AUTO_START_TUNNEL ? "starting" : "manual");
let tunnelLogTail = "";

// Upload chunk concurrency locks (Receive mode)
const activeWrites = new Set();

// Download stream trackers (Send mode) — token -> { streams: Map, expireTimer }
const shareRuntime = new Map();

function loadDb() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const d = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      return {
        saveDir: d.saveDir || DEFAULT_SAVE_DIR,
        publicUrl: FIXED_PUBLIC_URL || d.publicUrl || "",
        nextTransferNo: Number(d.nextTransferNo || 1),
        nextFileNo: Number(d.nextFileNo || 1),
        nextShareNo: Number(d.nextShareNo || 1),
        links: d.links && typeof d.links === "object" ? d.links : {},
        transfers: d.transfers && typeof d.transfers === "object" ? d.transfers : {},
        shares: d.shares && typeof d.shares === "object" ? d.shares : {},
      };
    }
  } catch (err) {
    console.warn("[WARN] Could not read data.json, starting fresh:", err.message);
  }
  return {
    saveDir: DEFAULT_SAVE_DIR,
    publicUrl: FIXED_PUBLIC_URL || "",
    nextTransferNo: 1,
    nextFileNo: 1,
    nextShareNo: 1,
    links: {},
    transfers: {},
    shares: {},
  };
}

function saveDbNow() {
  try {
    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
    for (let i = 0; i < 5; i++) {
      try { fs.renameSync(tmp, DATA_FILE); return; } catch (e) {
        if (e && ["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
          const end = Date.now() + 20 * (i + 1);
          while (Date.now() < end) {}
          continue;
        }
        throw e;
      }
    }
  } catch (err) {
    console.error("[ERROR] Failed saving data.json:", err.message);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveDbNow(); }, 180);
}

// ==================== SHARED HELPERS ====================
function getStorage(dir) {
  const target = String(dir || "").trim();
  if (!target) return { ready: false, saveDir: "", freeBytes: 0, totalBytes: 0, reason: "Folder path is empty." };
  const root = path.parse(target).root;
  try {
    if (root && !fs.existsSync(root)) {
      return { ready: false, saveDir: target, freeBytes: 0, totalBytes: 0, reason: `Drive ${root} is not connected.` };
    }
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.join(target, "_temp"), { recursive: true });
    let totalBytes = 0, freeBytes = 0;
    if (typeof fs.statfsSync === "function") {
      try {
        const s = fs.statfsSync(target);
        totalBytes = Number(s.blocks) * Number(s.bsize);
        freeBytes = Number(s.bavail) * Number(s.bsize);
      } catch {}
    }
    return { ready: true, saveDir: target, freeBytes, totalBytes, reason: "OK" };
  } catch (err) {
    return { ready: false, saveDir: target, freeBytes: 0, totalBytes: 0, reason: err.message };
  }
}

function isInside(baseDir, targetPath) {
  const b = path.resolve(baseDir);
  const t = path.resolve(targetPath);
  if (process.platform === "win32") {
    return t.toLowerCase().startsWith((b.endsWith(path.sep) ? b : b + path.sep).toLowerCase());
  }
  return t.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

function cleanName(raw, fallback = "file", maxLen = 140) {
  let s = String(raw || fallback).replace(/\x00/g, "").replace(/\\/g, "/");
  s = s.replace(/^[A-Za-z]:/, "");
  if (s.includes("/")) s = s.split("/").pop();
  s = s.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_").replace(/\s+/g, " ").trim().replace(/[ .]+$/, "");
  if (!s || /^\.+$/.test(s)) return fallback;
  const p = path.parse(s);
  let stem = (p.name || "").replace(/[ .]+$/, "");
  let ext = (p.ext || "").replace(/[ .]+$/, "");
  if (!stem && ext) { stem = ext; ext = ""; }
  if (!stem) stem = fallback;
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem.split(".")[0])) stem = "_" + stem;
  return (stem.slice(0, Math.max(1, maxLen - ext.length)).replace(/[ .]+$/, "") + ext) || fallback;
}

function uniqueFile(dir, name) {
  const p = path.parse(name);
  let candidate = name;
  let full = path.join(dir, candidate);
  let n = 1;
  while (fs.existsSync(full)) {
    candidate = `${p.name.slice(0, Math.max(1, 140 - p.ext.length - 6))} (${n})${p.ext}`;
    full = path.join(dir, candidate);
    n++;
  }
  return { fileName: candidate, fullPath: full };
}

function makeCode(prefix) {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const b = crypto.randomBytes(6);
  let code = "";
  for (let i = 0; i < 6; i++) code += ID_CHARS[b[i] % ID_CHARS.length];
  return `${prefix}-${ymd}-${code}`;
}

function fmtDateDir() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fmtTimeSlug() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}-${String(d.getSeconds()).padStart(2, "0")}`;
}

function fmtBytes(b) {
  if (!b || b <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = Number(b);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

function countryFlag(code) {
  if (!/^[A-Z]{2}$/.test(code || "")) return "🌐";
  return String.fromCodePoint(code.charCodeAt(0) + 127397, code.charCodeAt(1) + 127397);
}

function getClientInfo(req) {
  const remote = (req.socket.remoteAddress || "").replace(/^::ffff:/i, "");
  const isLocalProxy = remote === "127.0.0.1" || remote === "::1";
  let ip = remote || "unknown";
  let country = "Local / Unknown";
  let flag = "🌐";
  let city = "";

  if (isLocalProxy) {
    const cfIp = String(req.headers["cf-connecting-ip"] || "").trim();
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const cc = String(req.headers["cf-ipcountry"] || "").trim().toUpperCase();
    city = String(req.headers["cf-ipcity"] || "").trim().slice(0, 60);

    if (cfIp) ip = cfIp.slice(0, 64);
    else if (xff) ip = xff.slice(0, 64);

    if (/^[A-Z]{2}$/.test(cc) && cc !== "XX" && cc !== "T1") {
      country = (REGION_NAMES && REGION_NAMES.of(cc)) || cc;
      flag = countryFlag(cc);
    } else if (!cfIp && !xff) {
      country = "This Laptop";
      flag = "💻";
    }
  }

  const ua = String(req.headers["user-agent"] || "");
  let dev = "Device";
  if (/iPhone/i.test(ua)) dev = "iPhone";
  else if (/iPad/i.test(ua)) dev = "iPad";
  else if (/Android/i.test(ua)) dev = "Android";
  else if (/Windows/i.test(ua)) dev = "Windows";
  else if (/Mac OS/i.test(ua)) dev = "macOS";
  else if (/Linux/i.test(ua)) dev = "Linux";

  return {
    ip,
    country,
    flag,
    location: [city, country].filter(Boolean).join(", "),
    device: dev,
  };
}

const PREVIEW_TYPES = {
  ".jpg": ["image", "image/jpeg"], ".jpeg": ["image", "image/jpeg"], ".png": ["image", "image/png"],
  ".webp": ["image", "image/webp"], ".gif": ["image", "image/gif"], ".bmp": ["image", "image/bmp"],
  ".mp4": ["video", "video/mp4"], ".webm": ["video", "video/webm"], ".mov": ["video", "video/quicktime"],
  ".m4v": ["video", "video/mp4"], ".mp3": ["audio", "audio/mpeg"], ".wav": ["audio", "audio/wav"],
  ".ogg": ["audio", "audio/ogg"], ".m4a": ["audio", "audio/mp4"], ".flac": ["audio", "audio/flac"],
  ".pdf": ["pdf", "application/pdf"],
};
const TEXT_EXTS = new Set([
  ".txt", ".md", ".csv", ".json", ".log", ".xml", ".yaml", ".yml", ".ini", ".js", ".ts", ".css",
  ".html", ".htm", ".svg", ".py", ".c", ".cpp", ".h", ".java", ".cs", ".go", ".rs", ".php", ".sh", ".bat", ".sql",
]);

function fileMeta(filename) {
  const ext = path.extname(filename || "").toLowerCase();
  const extLabel = ext ? ext.slice(1).toUpperCase() : "FILE";
  if (PREVIEW_TYPES[ext]) return { extLabel, previewKind: PREVIEW_TYPES[ext][0], mime: PREVIEW_TYPES[ext][1] };
  if (TEXT_EXTS.has(ext)) return { extLabel, previewKind: "text", mime: "text/plain; charset=utf-8" };
  return { extLabel, previewKind: "none", mime: "application/octet-stream" };
}

function isUploadingActive(link) {
  return link && link.status === "uploading" && (Date.now() - Number(link.lastActiveAt || 0) <= STALE_SEC * 1000);
}

// Interval helpers so full GET AND parallel IDM Range downloads both count as 1 complete download accurately
function mergeRange(ranges, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) return ranges || [];
  const list = [...(ranges || []), [start, end]].sort((a, b) => a[0] - b[0]);
  const merged = [list[0]];
  for (let i = 1; i < list.length; i++) {
    const cur = list[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 1) last[1] = Math.max(last[1], cur[1]);
    else merged.push(cur);
  }
  return merged;
}

function coversFullFile(ranges, size) {
  if (size <= 0) return true;
  return Array.isArray(ranges) && ranges.length > 0 && ranges[0][0] === 0 && ranges[0][1] >= size - 1;
}

function getShareRt(token) {
  let rt = shareRuntime.get(token);
  if (!rt) {
    rt = { streams: new Map(), expireTimer: null };
    shareRuntime.set(token, rt);
  }
  return rt;
}

function countActiveShareStreams(token, fileIdx = null) {
  const rt = shareRuntime.get(token);
  if (!rt) return 0;
  const now = Date.now();
  let count = 0;
  for (const [sid, info] of rt.streams.entries()) {
    if (now - info.lastAt > STALE_SEC * 1000) {
      rt.streams.delete(sid);
      continue;
    }
    if (fileIdx === null || info.fileIdx === fileIdx) count++;
  }
  return count;
}

function isShareExpiredByTime(share) {
  if (!share || !share.expiresAt) return false;
  return Date.now() >= Date.parse(share.expiresAt);
}

function refreshShareExpiryState(share) {
  if (!share) return;
  if (share.status === "active" && isShareExpiredByTime(share) && countActiveShareStreams(share.token) === 0) {
    share.status = "expired";
    scheduleSave();
  }
}

function checkAndFinalizeShare(token) {
  const share = db.shares[token];
  if (!share || share.status !== "active") return;
  if (share.maxDownloads <= 0) return; // unlimited mode

  const allDone = share.items.length > 0 && share.items.every((it) => Number(it.downloadsDone || 0) >= share.maxDownloads);
  if (!allDone) return;

  const rt = getShareRt(token);
  if (rt.expireTimer) clearTimeout(rt.expireTimer);
  // Brief 2-second grace window so IDM/browser trailing checks don't hit 410 mid-wrapup
  rt.expireTimer = setTimeout(() => {
    rt.expireTimer = null;
    const s = db.shares[token];
    if (!s || s.status !== "active") return;
    if (countActiveShareStreams(token) > 0) return;
    if (s.items.every((it) => Number(it.downloadsDone || 0) >= s.maxDownloads)) {
      s.status = "used";
      s.usedAt = new Date().toISOString();
      saveDbNow();
      console.log(`[SENT & EXPIRED] ${s.shareId} | ${s.items.length} file(s) completely downloaded -> link expired.`);
    }
  }, 2000);
}

function safeDownloadHeader(name) {
  const safeAscii = String(name || "file").replace(/[\r\n"\\;]/g, "_").replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(name || "file")}`;
}

function sendJson(res, status, data) {
  if (res.writableEnded || res.headersSent) return;
  const buf = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(buf);
}

function sendHtml(res, file) {
  try {
    const html = fs.readFileSync(file);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": html.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(html);
  } catch {
    sendJson(res, 404, { error: "HTML file missing." });
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, done = false;
    const parts = [];
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > 512 * 1024) { done = true; req.destroy(); return reject(new Error("Body too large")); }
      parts.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", (e) => { if (!done) { done = true; reject(e); } });
  });
}

function streamWithRange(req, res, fullPath, mime, disposition, hooks = null) {
  let stat;
  try { stat = fs.statSync(fullPath); } catch { return sendJson(res, 404, { error: "File not found on disk." }); }
  const total = stat.size;
  const base = {
    "Content-Type": mime,
    "Content-Disposition": disposition,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };

  if (req.method === "HEAD") {
    res.writeHead(200, { ...base, "Content-Length": total });
    return res.end();
  }

  let start = 0;
  let end = total > 0 ? total - 1 : -1;
  let statusCode = 200;

  const range = req.headers.range;
  if (range && total > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m) { res.writeHead(416, { "Content-Range": `bytes */${total}` }); return res.end(); }
    if (m[1] === "" && m[2] !== "") {
      const tail = Number(m[2]);
      start = Math.max(0, total - tail);
      end = total - 1;
    } else {
      start = m[1] === "" ? 0 : Number(m[1]);
      end = Math.min(total - 1, m[2] === "" ? total - 1 : Number(m[2]));
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    statusCode = 206;
    base["Content-Range"] = `bytes ${start}-${end}/${total}`;
  }

  const contentLen = total === 0 ? 0 : (end - start + 1);
  res.writeHead(statusCode, { ...base, "Content-Length": contentLen });

  if (total === 0) {
    res.end();
    if (hooks && hooks.onComplete) hooks.onComplete(0, -1, 0, total);
    return;
  }

  let bytesSent = 0;
  let closed = false;
  let finished = false;
  const rs = fs.createReadStream(fullPath, { start, end, highWaterMark: 256 * 1024 });

  if (hooks && hooks.onStart) hooks.onStart(start, end, total);

  rs.on("data", (chunk) => {
    bytesSent += chunk.length;
    if (hooks && hooks.onProgress) hooks.onProgress(chunk.length, bytesSent);
  });

  rs.on("error", () => {
    if (!closed) {
      closed = true;
      if (hooks && hooks.onAbort) hooks.onAbort(bytesSent);
      res.destroy();
    }
  });

  res.on("finish", () => {
    finished = true;
    if (!closed) {
      closed = true;
      if (hooks && hooks.onComplete) hooks.onComplete(start, end, bytesSent, total);
    }
  });

  res.on("close", () => {
    if (!finished && !closed) {
      closed = true;
      rs.destroy();
      if (hooks && hooks.onAbort) hooks.onAbort(bytesSent);
    }
  });

  rs.pipe(res);
}

function openExplorer(targetPath, selectFile) {
  if (process.platform === "win32") {
    const norm = path.normalize(targetPath);
    const args = selectFile ? [`/select,"${norm}"`] : [norm];
    const child = spawn("explorer.exe", args, {
      detached: true, stdio: "ignore", shell: false, windowsVerbatimArguments: selectFile,
    });
    child.unref();
  } else if (process.platform === "darwin") {
    spawn("open", selectFile ? ["-R", targetPath] : [targetPath], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [selectFile ? path.dirname(targetPath) : targetPath], { detached: true, stdio: "ignore" }).unref();
  }
}

// Native Windows File / Folder Picker (pops above Chrome on Windows 10)
function runWindowsDialog(mode) {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") {
      return reject(new Error("Native picker is only available on Windows. Use the path box instead."));
    }
    const psScript = mode === "folder"
      ? `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.StartPosition = 'Manual'
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Location = New-Object System.Drawing.Point(0, 0)
$owner.Show()
$owner.Activate()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Select a folder to share'
$dlg.ShowNewFolderButton = $false
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  ConvertTo-Json -Compress @($dlg.SelectedPath)
} else {
  '[]'
}
$owner.Close()
$owner.Dispose()
`
      : `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.StartPosition = 'Manual'
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Location = New-Object System.Drawing.Point(0, 0)
$owner.Show()
$owner.Activate()
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = 'Select file(s) from your laptop to send'
$dlg.Multiselect = $true
$dlg.Filter = 'All files (*.*)|*.*'
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  ConvertTo-Json -Compress @($dlg.FileNames)
} else {
  '[]'
}
$owner.Close()
$owner.Dispose()
`;
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-NonInteractive", "-EncodedCommand", encoded],
      { timeout: 180000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(new Error("Could not open Windows picker: " + err.message));
        const raw = String(stdout || "").trim();
        if (!raw) return resolve([]);
        try {
          const parsed = JSON.parse(raw);
          resolve(Array.isArray(parsed) ? parsed.filter(Boolean) : (parsed ? [parsed] : []));
        } catch {
          resolve([]);
        }
      }
    );
  });
}

function collectFilesFromPath(rawPath) {
  const input = String(rawPath || "").trim().replace(/^"(.*)"$/, "$1");
  if (!input) throw new Error("Enter a valid file or folder path.");
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`Path not found: ${abs}`);
  const st = fs.statSync(abs);

  const out = [];
  const skipDirs = new Set(["_temp", "System Volume Information", "$RECYCLE.BIN"]);

  if (st.isFile()) {
    const fm = fileMeta(abs);
    out.push({ fullPath: abs, name: path.basename(abs), size: st.size, extLabel: fm.extLabel, previewKind: fm.previewKind, mime: fm.mime });
    return out;
  }

  if (st.isDirectory()) {
    const baseRoot = abs;
    const walk = (dir) => {
      if (out.length >= MAX_FOLDER_FILES) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (out.length >= MAX_FOLDER_FILES) break;
        if (skipDirs.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile()) {
          try {
            const fstat = fs.statSync(full);
            const rel = path.relative(baseRoot, full).replace(/\\/g, "/");
            const fm = fileMeta(full);
            out.push({ fullPath: full, name: rel, size: fstat.size, extLabel: fm.extLabel, previewKind: fm.previewKind, mime: fm.mime });
          } catch {}
        }
      }
    };
    walk(baseRoot);
    if (!out.length) throw new Error("Folder is empty (or contains no readable files).");
    return out;
  }

  throw new Error("Path must be a regular file or folder.");
}

// ==================== OPTIONAL AUTO CLOUDFLARE TUNNEL ====================
function startCloudflared() {
  if (FIXED_PUBLIC_URL) {
    db.publicUrl = FIXED_PUBLIC_URL.replace(/\/+$/, "");
    tunnelStatus = "fixed";
    return;
  }
  if (!AUTO_START_TUNNEL) {
    tunnelStatus = "manual";
    return;
  }

  const localBin = path.join(__dirname, "cloudflared.exe");
  const cfCmd = fs.existsSync(localBin) ? localBin : "cloudflared";
  tunnelStatus = "starting";

  try {
    cloudflaredProc = spawn(cfCmd, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${PUBLIC_PORT}`], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
  } catch (err) {
    tunnelStatus = "not_found";
    console.warn("[TUNNEL] Could not auto-start cloudflared:", err.message);
    return;
  }

  const onOut = (chunk) => {
    const text = chunk.toString("utf8");
    tunnelLogTail = (tunnelLogTail + text).slice(-1500);
    const match = tunnelLogTail.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match && match[0] !== db.publicUrl) {
      db.publicUrl = match[0];
      tunnelStatus = "running";
      saveDbNow();
      console.log(`\n[CLOUDFLARE LIVE URL] ${db.publicUrl}\n`);
    }
  };
  cloudflaredProc.stdout.on("data", onOut);
  cloudflaredProc.stderr.on("data", onOut);
  cloudflaredProc.on("error", () => {
    tunnelStatus = "not_found";
    console.warn("[TUNNEL] cloudflared not found in PATH — start it manually & paste URL in Admin Panel.");
  });
  cloudflaredProc.on("exit", () => {
    if (tunnelStatus === "running" || tunnelStatus === "starting") tunnelStatus = "stopped";
    cloudflaredProc = null;
  });
}

// ==================== 1. PUBLIC SERVER (PORT 3000) ====================
// Handles BOTH:
//   /u/<token> -> Receive files (anyone -> laptop)
//   /d/<token> -> Send files (laptop -> anyone)
// Zero admin routes exist here!
const publicServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const p = url.pathname;
  const method = req.method || "GET";

  try {
    if (method === "GET" && (p === "/" || /^\/u\/[a-f0-9]{12,64}$/.test(p))) {
      return sendHtml(res, path.join(PUBLIC_DIR, "index.html"));
    }
    if (method === "GET" && /^\/d\/[a-f0-9]{12,64}$/.test(p)) {
      return sendHtml(res, path.join(PUBLIC_DIR, "download.html"));
    }
    if (method === "GET" && p === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }

    // ---------- SEND MODE (Laptop -> Anyone) ----------
    const shareInfoMatch = p.match(/^\/api\/share\/([a-f0-9]{12,64})$/);
    if (method === "GET" && shareInfoMatch) {
      const token = shareInfoMatch[1];
      const share = db.shares[token];
      if (!share) return sendJson(res, 404, { status: "expired", error: "Link not found or expired." });
      refreshShareExpiryState(share);
      const activeCount = countActiveShareStreams(token);
      const totalBytes = share.items.reduce((s, x) => s + x.size, 0);
      const missingCount = share.items.filter((x) => !fs.existsSync(x.fullPath)).length;

      return sendJson(res, 200, {
        shareId: share.shareId,
        label: share.label,
        note: share.note || "",
        status: share.status,
        maxDownloads: share.maxDownloads,
        expiresAt: share.expiresAt || null,
        activeStreams: activeCount,
        totalBytes,
        filesReady: missingCount === 0,
        missingCount,
        items: share.items.map((it) => ({
          index: it.index,
          name: it.name,
          size: it.size,
          extLabel: it.extLabel,
          downloadsDone: Number(it.downloadsDone || 0),
          remaining: share.maxDownloads > 0 ? Math.max(0, share.maxDownloads - Number(it.downloadsDone || 0)) : null,
          active: countActiveShareStreams(token, it.index) > 0,
          available: fs.existsSync(it.fullPath),
        })),
      });
    }

    const shareDlMatch = p.match(/^\/api\/share-dl\/([a-f0-9]{12,64})\/(\d+)$/);
    if ((method === "GET" || method === "HEAD") && shareDlMatch) {
      const token = shareDlMatch[1];
      const idx = Number(shareDlMatch[2]);
      const share = db.shares[token];
      if (!share) return sendJson(res, 404, { error: "Download link not found." });
      refreshShareExpiryState(share);
      if (share.status === "used") return sendJson(res, 410, { error: "This download link has already been completed and expired." });
      if (share.status === "expired") return sendJson(res, 410, { error: "This download link has expired or been closed." });

      const item = share.items[idx];
      if (!item || !item.fullPath) return sendJson(res, 404, { error: "File not found in this share." });
      if (share.maxDownloads > 0 && Number(item.downloadsDone || 0) >= share.maxDownloads && countActiveShareStreams(token, idx) === 0) {
        return sendJson(res, 410, { error: "Download limit already reached for this file." });
      }
      if (!fs.existsSync(item.fullPath)) {
        return sendJson(res, 503, { error: "File is temporarily unavailable on the host computer (drive unplugged or file moved)." });
      }

      const client = getClientInfo(req);
      const rt = getShareRt(token);
      const streamId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const disp = safeDownloadHeader(path.basename(item.name));

      return streamWithRange(req, res, item.fullPath, "application/octet-stream", disp, {
        onStart: (start, end, total) => {
          rt.streams.set(streamId, { fileIdx: idx, startedAt: Date.now(), lastAt: Date.now(), bytesSent: 0, totalBytes: total, start, end, ip: client.ip });
          share.lastActiveAt = Date.now();
          share.lastRecipient = { ...client, at: new Date().toISOString() };
          scheduleSave();
        },
        onProgress: (delta, totalSent) => {
          const entry = rt.streams.get(streamId);
          if (entry) { entry.bytesSent = totalSent; entry.lastAt = Date.now(); }
          share.lastActiveAt = Date.now();
          share.bytesServedTotal = Number(share.bytesServedTotal || 0) + delta;
        },
        onAbort: () => {
          rt.streams.delete(streamId);
          scheduleSave();
        },
        onComplete: (start, end, bytesSent, total) => {
          rt.streams.delete(streamId);
          share.lastActiveAt = Date.now();
          if (total === 0) {
            item.downloadsDone = Number(item.downloadsDone || 0) + 1;
            item.coveredRanges = [];
            share.downloadsLog.push({ fileIdx: idx, fileName: item.name, at: new Date().toISOString(), ...client });
            saveDbNow();
            checkAndFinalizeShare(token);
            return;
          }
          item.coveredRanges = mergeRange(item.coveredRanges || [], start, end);
          if (coversFullFile(item.coveredRanges, total)) {
            item.downloadsDone = Number(item.downloadsDone || 0) + 1;
            item.coveredRanges = [];
            share.downloadsLog.push({ fileIdx: idx, fileName: item.name, at: new Date().toISOString(), ...client });
            saveDbNow();
            console.log(`[FILE SENT] ${share.shareId} | "${item.name}" (${fmtBytes(total)}) -> ${client.ip} (${client.country})`);
            checkAndFinalizeShare(token);
          } else {
            scheduleSave();
          }
        },
      });
    }

    // ---------- RECEIVE MODE (Anyone -> Laptop) ----------
    const stMatch = p.match(/^\/api\/link\/([a-f0-9]{12,64})$/);
    if (method === "GET" && stMatch) {
      const link = db.links[stMatch[1]];
      const st = getStorage(db.saveDir);
      const sess = String(url.searchParams.get("session") || "").slice(0, 80);
      if (!link) return sendJson(res, 404, { status: "expired", storageReady: st.ready });
      const activeOther = isUploadingActive(link) && (!sess || link.sessionId !== sess);
      return sendJson(res, 200, {
        status: link.status,
        activeOther,
        storageReady: st.ready,
        storageReason: st.ready ? "" : st.reason,
        chunkSize: CHUNK_SIZE,
      });
    }

    const startMatch = p.match(/^\/api\/transfer\/([a-f0-9]{12,64})\/start$/);
    if (method === "POST" && startMatch) {
      const token = startMatch[1];
      const link = db.links[token];
      if (!link) return sendJson(res, 404, { error: "Invalid link." });
      if (link.status === "used" || link.status === "expired") {
        return sendJson(res, 410, { error: "This link has already expired." });
      }
      const st = getStorage(db.saveDir);
      if (!st.ready) return sendJson(res, 503, { error: "Receiver drive is disconnected." });

      const body = await readJson(req);
      const sessionId = String(body.sessionId || "").slice(0, 80);
      if (!sessionId) return sendJson(res, 400, { error: "Missing session ID." });

      if (link.status === "uploading" && link.sessionId === sessionId && link.txId && db.transfers[link.txId]) {
        const tr = db.transfers[link.txId];
        link.lastActiveAt = Date.now();
        scheduleSave();
        return sendJson(res, 200, {
          txId: tr.txId,
          files: tr.files.map((f) => ({ index: f.index, status: f.status, receivedBytes: f.receivedBytes || 0 })),
        });
      }

      if (isUploadingActive(link) && link.sessionId !== sessionId) {
        return sendJson(res, 409, { error: "Another upload is already active on this link." });
      }

      const rawFiles = Array.isArray(body.files) ? body.files : [];
      if (!rawFiles.length) return sendJson(res, 400, { error: "Select at least one file." });

      let totalBytes = 0;
      const files = rawFiles.map((rf, index) => {
        const size = Number(rf && rf.size);
        if (!Number.isInteger(size) || size < 0) throw new Error("Invalid file size.");
        totalBytes += size;
        const safeName = cleanName(rf.name || `file_${index + 1}`, `file_${index + 1}`);
        const fm = fileMeta(safeName);
        return {
          index,
          fileNo: null,
          originalName: String(rf.name || safeName).slice(0, 220),
          safeName,
          storedName: "",
          relPath: "",
          size,
          receivedBytes: 0,
          extLabel: fm.extLabel,
          previewKind: fm.previewKind,
          status: "pending",
        };
      });

      if (st.totalBytes > 0 && st.freeBytes < totalBytes + 256 * 1024 * 1024) {
        return sendJson(res, 507, { error: `Not enough space on receiver drive (${fmtBytes(st.freeBytes)} free).` });
      }

      const senderName = String(body.senderName || "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 60) || "Anonymous";
      const senderNote = String(body.senderNote || "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200);
      const txId = makeCode("TXN");
      const dateFolder = fmtDateDir();
      const folderName = `${txId}_${cleanName(senderName, "Anonymous", 28).replace(/[()]/g, "")}_${fmtTimeSlug()}`;
      const folderRelPath = `${dateFolder}/${folderName}`;

      fs.mkdirSync(path.join(db.saveDir, dateFolder, folderName), { recursive: true });
      fs.mkdirSync(path.join(db.saveDir, "_temp", token), { recursive: true });

      const client = getClientInfo(req);
      const tr = {
        txId,
        transferNo: db.nextTransferNo++,
        token,
        linkLabel: link.label || "",
        senderName,
        senderNote,
        ip: client.ip,
        country: client.country,
        flag: client.flag,
        location: client.location,
        device: client.device,
        dateFolder,
        folderRelPath,
        startedAt: new Date().toISOString(),
        completedAt: null,
        status: "uploading",
        totalBytes,
        receivedBytes: 0,
        fileTypes: [...new Set(files.map((f) => f.extLabel))],
        files,
      };
      db.transfers[txId] = tr;
      link.status = "uploading";
      link.sessionId = sessionId;
      link.txId = txId;
      link.senderName = senderName;
      link.lastActiveAt = Date.now();
      saveDbNow();

      return sendJson(res, 200, {
        txId,
        files: tr.files.map((f) => ({ index: f.index, status: f.status, receivedBytes: 0 })),
      });
    }

    const chunkMatch = p.match(/^\/api\/transfer\/([a-f0-9]{12,64})\/file\/(\d+)$/);
    if (method === "PUT" && chunkMatch) {
      const token = chunkMatch[1];
      const idx = Number(chunkMatch[2]);
      const offset = Number(url.searchParams.get("offset"));
      const sessionId = String(req.headers["x-upload-session"] || "").slice(0, 80);

      const link = db.links[token];
      if (!link) return sendJson(res, 404, { error: "Invalid link." });
      if (link.status === "used" || link.status === "expired") return sendJson(res, 410, { error: "Link expired." });
      if (link.status !== "uploading" || !link.txId) return sendJson(res, 409, { error: "Start upload first." });
      if (link.sessionId && link.sessionId !== sessionId) return sendJson(res, 409, { error: "Link busy." });

      const tr = db.transfers[link.txId];
      const f = tr && tr.files[idx];
      if (!f) return sendJson(res, 400, { error: "File index invalid." });
      if (f.status === "saved") return sendJson(res, 200, { ok: true, done: true, nextOffset: f.size });

      const writeKey = `${token}:${idx}`;
      if (activeWrites.has(writeKey)) return sendJson(res, 429, { error: "Previous chunk still finishing..." });
      activeWrites.add(writeKey);
      const release = () => activeWrites.delete(writeKey);

      const tempDir = path.join(db.saveDir, "_temp", token);
      const destDir = path.resolve(db.saveDir, tr.folderRelPath);
      const partPath = path.join(tempDir, `f_${idx}.part`);
      if (!isInside(db.saveDir, tempDir) || !isInside(db.saveDir, destDir)) {
        release();
        return sendJson(res, 500, { error: "Invalid path." });
      }

      try {
        fs.mkdirSync(tempDir, { recursive: true });
        fs.mkdirSync(destDir, { recursive: true });

        if (f.size === 0) {
          const { fileName, fullPath } = uniqueFile(destDir, f.safeName);
          fs.writeFileSync(fullPath, Buffer.alloc(0));
          f.status = "saved";
          f.fileNo = db.nextFileNo++;
          f.storedName = fileName;
          f.relPath = path.posix.join(...tr.folderRelPath.split(/[\\/]/), fileName);
          f.receivedBytes = 0;
          saveDbNow();
          release();
          return sendJson(res, 200, { ok: true, done: true, storedName: fileName, fileNo: f.fileNo, nextOffset: 0 });
        }

        if (offset > 0) {
          if (!fs.existsSync(partPath)) { release(); return sendJson(res, 409, { error: "Restarting file.", expectedOffset: 0 }); }
          const cur = fs.statSync(partPath).size;
          if (cur !== offset) { release(); return sendJson(res, 409, { error: "Offset mismatch.", expectedOffset: cur <= f.size ? cur : 0 }); }
        }

        const maxAllowed = Math.min(MAX_CHUNK_BYTES, f.size - offset);
        let chunkBytes = 0, aborted = false, ended = false;
        const ws = fs.createWriteStream(partPath, { flags: offset === 0 ? "w" : "a", highWaterMark: 256 * 1024 });

        ws.on("error", () => {
          if (aborted) return;
          aborted = true;
          release();
          sendJson(res, 500, { error: "Drive write failed." });
          res.once("finish", () => req.destroy());
        });
        req.on("error", () => { if (!aborted) { aborted = true; ws.destroy(); release(); } });
        req.on("aborted", () => { if (!aborted) { aborted = true; ws.destroy(); release(); } });
        req.on("data", (buf) => {
          if (aborted) return;
          chunkBytes += buf.length;
          if (chunkBytes > maxAllowed) {
            aborted = true;
            req.pause();
            ws.destroy();
            release();
            sendJson(res, 413, { error: "Chunk too large." });
            res.once("finish", () => req.destroy());
            return;
          }
          link.lastActiveAt = Date.now();
          if (!ws.write(buf)) {
            req.pause();
            ws.once("drain", () => { if (!aborted) req.resume(); });
          }
        });
        req.on("end", () => { if (!aborted) { ended = true; ws.end(); } });
        ws.on("close", () => {
          if (aborted || !ended || res.writableEnded) { release(); return; }
          try {
            const newSize = offset + chunkBytes;
            link.lastActiveAt = Date.now();
            f.receivedBytes = newSize;
            f.status = "uploading";
            if (newSize >= f.size) {
              const { fileName, fullPath } = uniqueFile(destDir, f.safeName);
              fs.renameSync(partPath, fullPath);
              f.status = "saved";
              f.fileNo = db.nextFileNo++;
              f.storedName = fileName;
              f.relPath = path.posix.join(...tr.folderRelPath.split(/[\\/]/), fileName);
              f.receivedBytes = f.size;
              tr.receivedBytes = tr.files.reduce((s, x) => s + (x.receivedBytes || 0), 0);
              saveDbNow();
              release();
              return sendJson(res, 200, { ok: true, done: true, storedName: fileName, fileNo: f.fileNo, nextOffset: newSize });
            }
            tr.receivedBytes = tr.files.reduce((s, x) => s + (x.receivedBytes || 0), 0);
            scheduleSave();
            release();
            return sendJson(res, 200, { ok: true, done: false, nextOffset: newSize });
          } catch (err) {
            release();
            return sendJson(res, 500, { error: "Could not save file: " + err.message });
          }
        });
      } catch (err) {
        release();
        throw err;
      }
      return;
    }

    const compMatch = p.match(/^\/api\/transfer\/([a-f0-9]{12,64})\/complete$/);
    if (method === "POST" && compMatch) {
      const token = compMatch[1];
      const link = db.links[token];
      if (!link || !link.txId || !db.transfers[link.txId]) return sendJson(res, 404, { error: "Transfer not found." });
      const tr = db.transfers[link.txId];
      if (link.status === "used" && tr.status === "completed") {
        return sendJson(res, 200, { ok: true, receipt: tr });
      }
      const pendingCount = tr.files.filter((x) => x.status !== "saved").length;
      if (pendingCount > 0) {
        return sendJson(res, 409, { error: `${pendingCount} file(s) still saving. Wait until finished.` });
      }
      tr.status = "completed";
      tr.completedAt = new Date().toISOString();
      tr.receivedBytes = tr.totalBytes;
      link.status = "used";
      link.usedAt = tr.completedAt;
      delete link.sessionId;
      saveDbNow();

      try {
        const folderAbs = path.resolve(db.saveDir, tr.folderRelPath);
        if (isInside(db.saveDir, folderAbs)) {
          const txt = [
            `Transaction ID : ${tr.txId}`,
            `Transfer No.   : #${String(tr.transferNo).padStart(4, "0")}`,
            `Sender         : ${tr.senderName}`,
            `Note           : ${tr.senderNote || "(none)"}`,
            `Date           : ${tr.completedAt}`,
            `IP Address     : ${tr.ip}`,
            `Location       : ${tr.location}`,
            `Device         : ${tr.device}`,
            `File Types     : ${tr.fileTypes.join(", ")}`,
            `Total Size     : ${fmtBytes(tr.totalBytes)}`,
            "",
            "Files:",
            ...tr.files.map((f) => `  [File #${String(f.fileNo).padStart(4, "0")}] ${f.storedName} (${fmtBytes(f.size)})`),
            "",
          ].join("\r\n");
          fs.writeFileSync(path.join(folderAbs, "transfer_info.txt"), txt, "utf8");
        }
        const tempDir = path.join(db.saveDir, "_temp", token);
        if (isInside(db.saveDir, tempDir) && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}

      console.log(`[RECEIVED] ${tr.txId} | ${tr.files.length} file(s) from ${tr.senderName} (${tr.ip} / ${tr.country}) -> link expired.`);
      return sendJson(res, 200, { ok: true, receipt: tr });
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("[PUBLIC ERROR]", err.message);
    sendJson(res, 500, { error: err.message });
  }
});

// ==================== 2. FIXED LOCAL ADMIN SERVER (PORT 4000) ====================
// Strictly 127.0.0.1:4000 — ZERO login/password hassle, never tunneled!
const adminServer = http.createServer(async (req, res) => {
  const host = String(req.headers.host || "").toLowerCase().split(":")[0];
  const remote = req.socket.remoteAddress || "";
  const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const proxied = req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["cf-ray"];
  const crossSite = String(req.headers["sec-fetch-site"] || "") === "cross-site";
  if (!loopback || proxied || crossSite || (host && host !== "127.0.0.1" && host !== "localhost")) {
    return sendJson(res, 403, { error: "Local laptop access only." });
  }

  const url = new URL(req.url || "/", `http://127.0.0.1:${ADMIN_PORT}`);
  const p = url.pathname;
  const method = req.method || "GET";

  try {
    if (method === "GET" && (p === "/" || p === "/admin")) {
      return sendHtml(res, path.join(PUBLIC_DIR, "admin.html"));
    }
    if (method === "GET" && p === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }

    if (method === "GET" && p === "/api/admin/data") {
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase();

      const links = Object.values(db.links)
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
        .map((l) => {
          const tr = l.txId ? db.transfers[l.txId] : null;
          return {
            ...l,
            locked: isUploadingActive(l),
            receivedBytes: tr ? tr.receivedBytes : 0,
            totalBytes: tr ? tr.totalBytes : 0,
          };
        });

      let transfers = Object.values(db.transfers)
        .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")));
      if (q) {
        transfers = transfers.filter((t) => {
          const text = [
            t.txId, t.transferNo, `#${String(t.transferNo).padStart(4, "0")}`,
            t.senderName, t.senderNote, t.linkLabel, t.ip, t.country, t.location,
            t.dateFolder, t.device, ...(t.fileTypes || []),
            ...t.files.map((f) => `${f.storedName} ${f.originalName} #${f.fileNo || ""} ${f.extLabel}`),
          ].join(" ").toLowerCase();
          return text.includes(q);
        });
      }

      let shares = Object.values(db.shares)
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
        .map((s) => {
          refreshShareExpiryState(s);
          const activeStreams = countActiveShareStreams(s.token);
          const totalBytes = s.items.reduce((sum, x) => sum + x.size, 0);
          return {
            token: s.token,
            shareId: s.shareId,
            shareNo: s.shareNo,
            label: s.label,
            note: s.note,
            status: s.status,
            maxDownloads: s.maxDownloads,
            expiresAt: s.expiresAt,
            createdAt: s.createdAt,
            usedAt: s.usedAt,
            locked: activeStreams > 0,
            activeStreams,
            totalBytes,
            bytesServedTotal: Number(s.bytesServedTotal || 0),
            lastRecipient: s.lastRecipient || null,
            downloadsLog: (s.downloadsLog || []).slice(-10).reverse(),
            items: s.items.map((it) => ({
              index: it.index,
              name: it.name,
              size: it.size,
              extLabel: it.extLabel,
              previewKind: it.previewKind,
              downloadsDone: Number(it.downloadsDone || 0),
              available: fs.existsSync(it.fullPath),
            })),
          };
        });
      if (q) {
        shares = shares.filter((s) => {
          const text = [
            s.shareId, s.shareNo, `#${String(s.shareNo).padStart(4, "0")}`,
            s.label, s.note,
            s.lastRecipient ? `${s.lastRecipient.ip} ${s.lastRecipient.country} ${s.lastRecipient.location}` : "",
            ...s.items.map((it) => `${it.name} ${it.extLabel}`),
          ].join(" ").toLowerCase();
          return text.includes(q);
        });
      }

      return sendJson(res, 200, {
        adminUrl: `http://127.0.0.1:${ADMIN_PORT}`,
        publicUrl: db.publicUrl || "",
        tunnelStatus,
        storage: getStorage(db.saveDir),
        links,
        transfers,
        shares,
      });
    }

    // ---- RECEIVE ADMIN ROUTES ----
    if (method === "POST" && p === "/api/admin/links") {
      const body = await readJson(req);
      const token = crypto.randomBytes(12).toString("hex");
      const link = {
        token,
        label: String(body.label || "").trim().slice(0, 80),
        status: "active",
        createdAt: new Date().toISOString(),
        lastActiveAt: 0,
        senderName: "",
        txId: "",
      };
      db.links[token] = link;
      saveDbNow();
      return sendJson(res, 201, { link });
    }

    const closeMatch = p.match(/^\/api\/admin\/links\/([a-f0-9]{12,64})\/close$/);
    if (method === "POST" && closeMatch) {
      const link = db.links[closeMatch[1]];
      if (!link) return sendJson(res, 404, { error: "Link not found." });
      if (isUploadingActive(link)) return sendJson(res, 409, { error: "Cannot close while file is still saving to your laptop!" });
      link.status = "expired";
      delete link.sessionId;
      saveDbNow();
      return sendJson(res, 200, { ok: true });
    }

    const delLinkMatch = p.match(/^\/api\/admin\/links\/([a-f0-9]{12,64})$/);
    if (method === "DELETE" && delLinkMatch) {
      const link = db.links[delLinkMatch[1]];
      if (!link) return sendJson(res, 404, { error: "Not found." });
      if (isUploadingActive(link)) return sendJson(res, 409, { error: "Cannot remove while uploading." });
      delete db.links[delLinkMatch[1]];
      saveDbNow();
      return sendJson(res, 200, { ok: true });
    }

    // ---- SEND ADMIN ROUTES (Laptop -> Anywhere) ----
    if (method === "POST" && p === "/api/admin/pick-files") {
      const paths = await runWindowsDialog("files");
      const items = [];
      for (const fp of paths) {
        try { items.push(...collectFilesFromPath(fp)); } catch {}
      }
      return sendJson(res, 200, { items });
    }

    if (method === "POST" && p === "/api/admin/pick-folder") {
      const paths = await runWindowsDialog("folder");
      const items = [];
      for (const fp of paths) {
        items.push(...collectFilesFromPath(fp));
      }
      return sendJson(res, 200, { items, truncated: items.length >= MAX_FOLDER_FILES });
    }

    if (method === "POST" && p === "/api/admin/inspect-path") {
      const body = await readJson(req);
      const items = collectFilesFromPath(body.path || "");
      return sendJson(res, 200, { items, truncated: items.length >= MAX_FOLDER_FILES });
    }

    if (method === "POST" && p === "/api/admin/shares") {
      const body = await readJson(req);
      const rawPaths = Array.isArray(body.paths) ? body.paths : [];
      if (!rawPaths.length) return sendJson(res, 400, { error: "Pick at least one file from your laptop first." });

      const seen = new Set();
      const items = [];
      for (const entry of rawPaths) {
        const fp = typeof entry === "string" ? entry : (entry && entry.fullPath);
        if (!fp) continue;
        const abs = path.resolve(String(fp));
        if (seen.has(abs.toLowerCase())) continue;
        seen.add(abs.toLowerCase());
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return sendJson(res, 400, { error: `File not found on disk: ${abs}` });
        }
        const st = fs.statSync(abs);
        const displayName = (entry && entry.name) ? String(entry.name).slice(0, 240) : path.basename(abs);
        const fm = fileMeta(abs);
        items.push({
          index: items.length,
          fullPath: abs,
          name: displayName,
          size: st.size,
          extLabel: fm.extLabel,
          previewKind: fm.previewKind,
          mime: fm.mime,
          downloadsDone: 0,
          coveredRanges: [],
        });
      }
      if (!items.length) return sendJson(res, 400, { error: "No valid files selected." });

      const maxDownloads = Math.max(0, Math.min(1000, Math.floor(Number(body.maxDownloads ?? 1))));
      const expiryHours = Number(body.expiryHours || 0);
      const expiresAt = expiryHours > 0 ? new Date(Date.now() + expiryHours * 3600 * 1000).toISOString() : null;
      const token = crypto.randomBytes(12).toString("hex");
      const share = {
        token,
        shareId: makeCode("SHD"),
        shareNo: db.nextShareNo++,
        label: String(body.label || "").trim().slice(0, 80),
        note: String(body.note || "").trim().slice(0, 240),
        status: "active",
        maxDownloads,
        expiresAt,
        createdAt: new Date().toISOString(),
        usedAt: null,
        lastActiveAt: 0,
        bytesServedTotal: 0,
        lastRecipient: null,
        downloadsLog: [],
        items,
      };
      db.shares[token] = share;
      saveDbNow();
      return sendJson(res, 201, { share });
    }

    if (method === "POST" && p === "/api/admin/shares/from-transfer") {
      const body = await readJson(req);
      const tr = db.transfers[body.txId];
      if (!tr) return sendJson(res, 404, { error: "Transfer not found." });
      const chosen = (body.fileIdx !== undefined && body.fileIdx !== null)
        ? [tr.files[Number(body.fileIdx)]].filter(Boolean)
        : tr.files.filter((f) => f.status === "saved");
      const items = [];
      for (const f of chosen) {
        if (!f || !f.relPath) continue;
        const full = path.resolve(db.saveDir, f.relPath);
        if (!isInside(db.saveDir, full) || !fs.existsSync(full)) continue;
        const fm = fileMeta(f.storedName || f.safeName);
        items.push({ fullPath: full, name: f.storedName || f.safeName, size: f.size, extLabel: fm.extLabel, previewKind: fm.previewKind, mime: fm.mime });
      }
      if (!items.length) return sendJson(res, 404, { error: "No saved files found on disk for this transfer." });
      return sendJson(res, 200, { items, suggestedLabel: `Reshare: ${tr.senderName || tr.txId}` });
    }

    const shareCloseMatch = p.match(/^\/api\/admin\/shares\/([a-f0-9]{12,64})\/close$/);
    if (method === "POST" && shareCloseMatch) {
      const s = db.shares[shareCloseMatch[1]];
      if (!s) return sendJson(res, 404, { error: "Share link not found." });
      if (countActiveShareStreams(s.token) > 0) {
        return sendJson(res, 409, { error: "Someone is actively downloading right now! Link cannot be closed mid-download." });
      }
      s.status = "expired";
      saveDbNow();
      return sendJson(res, 200, { ok: true });
    }

    const shareDelMatch = p.match(/^\/api\/admin\/shares\/([a-f0-9]{12,64})$/);
    if (method === "DELETE" && shareDelMatch) {
      const s = db.shares[shareDelMatch[1]];
      if (!s) return sendJson(res, 404, { error: "Share link not found." });
      if (countActiveShareStreams(s.token) > 0) {
        return sendJson(res, 409, { error: "Someone is actively downloading right now! Cannot remove." });
      }
      // Never deletes your original laptop files — only deletes the share record!
      delete db.shares[shareDelMatch[1]];
      shareRuntime.delete(shareDelMatch[1]);
      saveDbNow();
      return sendJson(res, 200, { ok: true });
    }

    const shareOpenMatch = p.match(/^\/api\/admin\/shares\/([a-f0-9]{12,64})\/open\/(\d+)$/);
    if (method === "POST" && shareOpenMatch) {
      const s = db.shares[shareOpenMatch[1]];
      const it = s && s.items[Number(shareOpenMatch[2])];
      if (!it || !fs.existsSync(it.fullPath)) return sendJson(res, 404, { error: "File not found on disk." });
      openExplorer(it.fullPath, true);
      return sendJson(res, 200, { ok: true });
    }

    const sharePrevMatch = p.match(/^\/api\/admin\/share-(preview|download)\/([a-f0-9]{12,64})\/(\d+)$/);
    if ((method === "GET" || method === "HEAD") && sharePrevMatch) {
      const mode = sharePrevMatch[1];
      const s = db.shares[sharePrevMatch[2]];
      const it = s && s.items[Number(sharePrevMatch[3])];
      if (!it || !fs.existsSync(it.fullPath)) return sendJson(res, 404, { error: "File missing on disk." });
      const fm = fileMeta(it.fullPath);
      if (mode === "download") {
        return streamWithRange(req, res, it.fullPath, "application/octet-stream", safeDownloadHeader(path.basename(it.name)));
      }
      if (fm.previewKind === "text") {
        const fd = fs.openSync(it.fullPath, "r");
        try {
          const len = Math.min(it.size, 512 * 1024);
          const buf = Buffer.alloc(len);
          if (len > 0) fs.readSync(fd, buf, 0, len, 0);
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": buf.length, "X-Content-Type-Options": "nosniff" });
          return res.end(method === "HEAD" ? undefined : buf);
        } finally { fs.closeSync(fd); }
      }
      if (fm.previewKind === "none") return sendJson(res, 415, { error: "No preview for this file type." });
      const safeAscii = path.basename(it.name).replace(/[\r\n"\\;]/g, "_").replace(/[^\x20-\x7e]/g, "_");
      return streamWithRange(req, res, it.fullPath, fm.mime, `inline; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(path.basename(it.name))}`);
    }

    // ---- SHARED ADMIN ROUTES ----
    if (method === "POST" && p === "/api/admin/settings") {
      const body = await readJson(req);
      if (typeof body.publicUrl === "string") {
        db.publicUrl = body.publicUrl.trim().replace(/\/+$/, "");
        if (db.publicUrl && tunnelStatus !== "running") tunnelStatus = "manual";
      }
      if (typeof body.saveDir === "string" && body.saveDir.trim()) {
        const st = getStorage(body.saveDir.trim());
        if (!st.ready) return sendJson(res, 400, { error: st.reason });
        db.saveDir = body.saveDir.trim();
      }
      saveDbNow();
      return sendJson(res, 200, { ok: true, publicUrl: db.publicUrl, saveDir: db.saveDir });
    }

    if (method === "POST" && p === "/api/admin/open-folder") {
      const body = await readJson(req);
      if (body.root) {
        const st = getStorage(db.saveDir);
        if (!st.ready) return sendJson(res, 503, { error: st.reason });
        openExplorer(path.resolve(db.saveDir), false);
        return sendJson(res, 200, { ok: true });
      }
      const tr = db.transfers[body.txId];
      if (!tr) return sendJson(res, 404, { error: "Transfer not found." });
      if (body.fileIdx !== undefined && body.fileIdx !== null && tr.files[body.fileIdx] && tr.files[body.fileIdx].relPath) {
        const fp = path.resolve(db.saveDir, tr.files[body.fileIdx].relPath);
        if (isInside(db.saveDir, fp) && fs.existsSync(fp)) {
          openExplorer(fp, true);
          return sendJson(res, 200, { ok: true });
        }
      }
      const dir = path.resolve(db.saveDir, tr.folderRelPath);
      if (!isInside(db.saveDir, dir) || !fs.existsSync(dir)) return sendJson(res, 404, { error: "Folder not found on drive." });
      openExplorer(dir, false);
      return sendJson(res, 200, { ok: true });
    }

    const prevMatch = p.match(/^\/api\/admin\/(preview|download)\/(TXN-[A-Z0-9-]+)\/(\d+)$/);
    if ((method === "GET" || method === "HEAD") && prevMatch) {
      const mode = prevMatch[1];
      const tr = db.transfers[prevMatch[2]];
      const f = tr && tr.files[Number(prevMatch[3])];
      if (!f || !f.relPath) return sendJson(res, 404, { error: "File not found." });
      const full = path.resolve(db.saveDir, f.relPath);
      if (!isInside(db.saveDir, full) || !fs.existsSync(full)) return sendJson(res, 404, { error: "Missing on disk." });

      const fm = fileMeta(f.storedName || f.safeName);
      if (mode === "download") {
        return streamWithRange(req, res, full, "application/octet-stream", safeDownloadHeader(f.storedName || f.safeName));
      }
      if (fm.previewKind === "text") {
        const fd = fs.openSync(full, "r");
        try {
          const len = Math.min(f.size, 512 * 1024);
          const buf = Buffer.alloc(len);
          if (len > 0) fs.readSync(fd, buf, 0, len, 0);
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": buf.length, "X-Content-Type-Options": "nosniff" });
          return res.end(method === "HEAD" ? undefined : buf);
        } finally { fs.closeSync(fd); }
      }
      if (fm.previewKind === "none") return sendJson(res, 415, { error: "No preview for this file type." });
      const safeAscii = (f.storedName || f.safeName).replace(/[\r\n"\\;]/g, "_").replace(/[^\x20-\x7e]/g, "_");
      return streamWithRange(req, res, full, fm.mime, `inline; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(f.storedName || f.safeName)}`);
    }

    const delTxMatch = p.match(/^\/api\/admin\/transfers\/(TXN-[A-Z0-9-]+)$/);
    if (method === "DELETE" && delTxMatch) {
      const tr = db.transfers[delTxMatch[1]];
      if (!tr) return sendJson(res, 404, { error: "Not found." });
      const link = db.links[tr.token];
      if (link && isUploadingActive(link)) return sendJson(res, 409, { error: "Uploading now — cannot delete." });
      if (url.searchParams.get("deleteFiles") === "1") {
        const dir = path.resolve(db.saveDir, tr.folderRelPath);
        if (isInside(db.saveDir, dir) && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      }
      if (link) delete db.links[tr.token];
      delete db.transfers[delTxMatch[1]];
      saveDbNow();
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("[ADMIN ERROR]", err.message);
    sendJson(res, 500, { error: err.message });
  }
});

function cleanShutdown() {
  saveDbNow();
  if (cloudflaredProc) {
    try { cloudflaredProc.kill(); } catch {}
  }
  process.exit(0);
}
process.on("SIGINT", cleanShutdown);
process.on("SIGTERM", cleanShutdown);

publicServer.keepAliveTimeout = 65000;
publicServer.requestTimeout = 600000;

publicServer.on("error", (err) => {
  console.error(`[ERROR] Public port ${PUBLIC_PORT}:`, err.code === "EADDRINUSE" ? "Already in use! Close old CMD window first." : err.message);
  process.exit(1);
});
adminServer.on("error", (err) => {
  console.error(`[ERROR] Admin port ${ADMIN_PORT}:`, err.code === "EADDRINUSE" ? "Already in use! Close old CMD window first." : err.message);
  process.exit(1);
});

publicServer.listen(PUBLIC_PORT, "127.0.0.1", () => {
  adminServer.listen(ADMIN_PORT, "127.0.0.1", () => {
    const st = getStorage(db.saveDir);
    console.log("=============================================================");
    console.log("  EASY FILE PORTAL — TWO-WAY (RECEIVE + SEND ANYWHERE)");
    console.log(`  ADMIN PANEL (Fixed Link) : http://127.0.0.1:${ADMIN_PORT}`);
    console.log(`  Public Tunnel Target     : http://127.0.0.1:${PUBLIC_PORT}`);
    console.log(`  Receive Folder           : ${db.saveDir} [${st.ready ? "ONLINE" : "OFFLINE: " + st.reason}]`);
    console.log("  Receive links: /u/<token> | Send links: /d/<token>");
    console.log("=============================================================");
    startCloudflared();
  });
});
