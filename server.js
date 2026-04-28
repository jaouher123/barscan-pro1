const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

// ── DATABASE ──
const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'barscan.db');
const dataDir = path.dirname(dbPath);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new sqlite3.Database(dbPath);

const run = (sql, params=[]) => new Promise((res,rej) => db.run(sql, params, function(err){ if(err) rej(err); else res(this); }));
const get = (sql, params=[]) => new Promise((res,rej) => db.get(sql, params, (err,row) => err ? rej(err) : res(row)));
const all = (sql, params=[]) => new Promise((res,rej) => db.all(sql, params, (err,rows) => err ? rej(err) : res(rows)));

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS scans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    barcode1 TEXT NOT NULL,
    barcode2 TEXT NOT NULL,
    result TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    scanned_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_username ON scans(username)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_result ON scans(result)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_scanned_at ON scans(scanned_at)`);
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function requireAdmin(req, res, next) {
  const pass = req.headers['x-admin-pass'] || req.query.adminPass;
  if (pass !== ADMIN_PASS) return res.status(401).json({ error: 'Non autorisé' });
  next();
}

app.post('/api/login', (req, res) => {
  const { username, role, password } = req.body;
  if (!username) return res.status(400).json({ error: "Nom d'utilisateur requis" });
  if (role === 'admin' && password !== ADMIN_PASS)
    return res.status(401).json({ error: 'Mot de passe incorrect' });
  res.json({ username, role: role || 'operator' });
});

app.post('/api/scans/compare', async (req, res) => {
  try {
    const { barcode1, barcode2, username } = req.body;
    if (!barcode1 || !barcode2) return res.status(400).json({ error: 'Codes manquants' });
    const result = barcode1 === barcode2 ? 'OK' : 'NOK';
    const scannedAt = new Date().toISOString();
    const user = username || 'inconnu';
    const info = await run('INSERT INTO scans (barcode1,barcode2,result,username,scanned_at) VALUES (?,?,?,?,?)', [barcode1,barcode2,result,user,scannedAt]);
    const scan = { id: info.lastID, barcode1, barcode2, result, username: user, scannedAt };
    const today = new Date().toISOString().slice(0,10);
    const stats = await get(`SELECT COUNT(*) as total, SUM(CASE WHEN result='OK' THEN 1 ELSE 0 END) as totalOK, SUM(CASE WHEN result='NOK' THEN 1 ELSE 0 END) as totalNOK FROM scans WHERE username=? AND date(scanned_at)=?`, [user, today]);
    stats.errorRate = stats.total ? (stats.totalNOK / stats.total) * 100 : 0;
    res.json({ scan, stats });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/scans/history', async (req, res) => {
  try {
    const page = parseInt(req.query.page)||1;
    const pageSize = parseInt(req.query.pageSize)||25;
    const search = req.query.searchCode||'';
    const result = req.query.result||'';
    const username = req.query.username||'';
    const offset = (page-1)*pageSize;
    let where=[], params=[];
    if(search){ where.push('(barcode1 LIKE ? OR barcode2 LIKE ? OR username LIKE ?)'); params.push('%'+search+'%','%'+search+'%','%'+search+'%'); }
    if(result){ where.push('result=?'); params.push(result); }
    if(username){ where.push('username=?'); params.push(username); }
    const whereStr = where.length ? 'WHERE '+where.join(' AND ') : '';
    const rows = await all(`SELECT * FROM scans ${whereStr} ORDER BY scanned_at DESC LIMIT ? OFFSET ?`, [...params, pageSize, offset]);
    res.json(rows.map(r=>({id:r.id,barcode1:r.barcode1,barcode2:r.barcode2,result:r.result,username:r.username,scannedAt:r.scanned_at})));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/scans/stats', async (req, res) => {
  try {
    const username = req.query.username||'';
    const today = new Date().toISOString().slice(0,10);
    const where = username ? 'WHERE username=? AND date(scanned_at)=?' : 'WHERE date(scanned_at)=?';
    const params = username ? [username, today] : [today];
    const stats = await get(`SELECT COUNT(*) as total, SUM(CASE WHEN result='OK' THEN 1 ELSE 0 END) as totalOK, SUM(CASE WHEN result='NOK' THEN 1 ELSE 0 END) as totalNOK FROM scans ${where}`, params);
    stats.errorRate = stats.total ? (stats.totalNOK/stats.total)*100 : 0;
    res.json(stats);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/scans/hourly', async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0,10);
    const rows = await all(`SELECT CAST(strftime('%H',scanned_at) AS INTEGER) as hour, SUM(CASE WHEN result='OK' THEN 1 ELSE 0 END) as ok, SUM(CASE WHEN result='NOK' THEN 1 ELSE 0 END) as nok FROM scans WHERE date(scanned_at)=? GROUP BY hour ORDER BY hour`, [today]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/clients', requireAdmin, async (req, res) => {
  try {
    const rows = await all(`SELECT username, COUNT(*) as scanCount, MAX(scanned_at) as lastActivity FROM scans GROUP BY username ORDER BY lastActivity DESC`);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/scans/export', async (req, res) => {
  try {
    const username = req.query.username||'';
    const where = username ? 'WHERE username=?' : '';
    const rows = await all(`SELECT * FROM scans ${where} ORDER BY scanned_at DESC`, username ? [username] : []);
    let csv = '\ufeffDate/Heure,Code 1,Code 2,Résultat,Opérateur\n';
    rows.forEach(r => { csv += [r.scanned_at,r.barcode1,r.barcode2,r.result,r.username].map(v=>'"'+String(v||'').replace(/"/g,'""')+'"').join(',')+'\n'; });
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="scans.csv"');
    res.send(csv);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/scans/all', requireAdmin, async (req, res) => {
  try { await run('DELETE FROM scans'); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`✅ BarScan Pro démarré sur le port ${PORT}`);
  console.log(`🔑 Mot de passe admin : ${ADMIN_PASS}`);
});
