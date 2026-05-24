const express = require('express');
const puppeteer = require('puppeteer');
const cors = require('cors');
const session = require('express-session');
const { Pool } = require('pg');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const axios = require('axios');

const app = express();
app.use(express.json());
app.use(cors({ origin: true, credentials: true }));
app.use(session({
  secret: 'chave_super_secreta_detran_2026',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 3600000, sameSite: 'lax' }
}));

// ========== BANCO DE DADOS (PostgreSQL ou SQLite) ==========
let db;
const isProduction = !!process.env.DATABASE_URL;

if (isProduction) {
  // Usa PostgreSQL em produção (Render)
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
  db = {
    run: (sql, params, callback) => {
      return pool.query(sql, params).then(res => callback?.(null, res)).catch(err => callback?.(err));
    },
    get: (sql, params, callback) => {
      pool.query(sql, params).then(res => callback?.(null, res.rows[0])).catch(err => callback?.(err));
    },
    all: (sql, params, callback) => {
      pool.query(sql, params).then(res => callback?.(null, res.rows)).catch(err => callback?.(err));
    }
  };
  // Criar tabelas se não existirem (PostgreSQL)
  (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS consultas (
        id SERIAL PRIMARY KEY,
        ip TEXT,
        cidade TEXT,
        placa TEXT,
        renavam TEXT,
        "userAgent" TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS pix_gerados (
        id SERIAL PRIMARY KEY,
        ip TEXT,
        doc_id TEXT,
        valor REAL,
        copiado INTEGER DEFAULT 0,
        "userAgent" TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS pix_copiados (
        id SERIAL PRIMARY KEY,
        pix_id INTEGER,
        ip TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS cliques_link (
        ip TEXT PRIMARY KEY,
        "userAgent" TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        chave_pix TEXT,
        nome_recebedor TEXT,
        cidade_recebedor TEXT,
        identificador TEXT
      );
    `);
    await pool.query(`INSERT INTO config (id, chave_pix, nome_recebedor, cidade_recebedor, identificador)
      VALUES (1, '', 'Detran Digital ES', 'Vitoria', '')
      ON CONFLICT (id) DO NOTHING;`);
  })();
} else {
  // SQLite local (desenvolvimento)
  const sqlite = new sqlite3.Database('./stats.db');
  db = sqlite;
  sqlite.serialize(() => {
    sqlite.run(`CREATE TABLE IF NOT EXISTS consultas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT,
      cidade TEXT,
      placa TEXT,
      renavam TEXT,
      userAgent TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    sqlite.run(`CREATE TABLE IF NOT EXISTS pix_gerados (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT,
      doc_id TEXT,
      valor REAL,
      copiado INTEGER DEFAULT 0,
      userAgent TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    sqlite.run(`CREATE TABLE IF NOT EXISTS pix_copiados (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pix_id INTEGER,
      ip TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    sqlite.run(`CREATE TABLE IF NOT EXISTS cliques_link (
      ip TEXT PRIMARY KEY,
      userAgent TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    sqlite.run(`CREATE TABLE IF NOT EXISTS config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      chave_pix TEXT,
      nome_recebedor TEXT,
      cidade_recebedor TEXT,
      identificador TEXT
    )`);
    sqlite.get(`SELECT * FROM config WHERE id = 1`, (err, row) => {
      if (!row) {
        sqlite.run(`INSERT INTO config (id, chave_pix, nome_recebedor, cidade_recebedor, identificador) 
          VALUES (1, '', 'Detran Digital ES', 'Vitoria', '')`);
      }
    });
  });
}

function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
}

const geoCache = {};
async function getCityFromIp(ip) {
  if (geoCache[ip]) return geoCache[ip];
  try {
    const response = await axios.get(`http://ip-api.com/json/${ip}`, { timeout: 2000 });
    const city = response.data.city || 'Desconhecida';
    geoCache[ip] = city;
    return city;
  } catch { return 'Desconhecida'; }
}

// ========== ROTAS PÚBLICAS ==========
app.post('/api/clique-link', async (req, res) => {
  const ip = getClientIp(req);
  const userAgent = req.headers['user-agent'] || '';
  db.run(`INSERT OR IGNORE INTO cliques_link (ip, userAgent) VALUES (?, ?)`, [ip, userAgent]);
  res.json({ success: true });
});

app.post('/api/heartbeat', (req, res) => res.json({ success: true }));

app.post('/api/consultados', async (req, res) => {
  const ip = getClientIp(req);
  const cidade = await getCityFromIp(ip);
  const { placa, renavam } = req.body;
  const userAgent = req.headers['user-agent'] || '';
  db.run(`INSERT INTO consultas (ip, cidade, placa, renavam, userAgent) VALUES (?, ?, ?, ?, ?)`,
    [ip, cidade, placa, renavam, userAgent]);
  res.json({ success: true });
});

app.post('/api/pix', async (req, res) => {
  const ip = getClientIp(req);
  const { doc_id, valor } = req.body;
  const userAgent = req.headers['user-agent'] || '';
  db.run(`INSERT INTO pix_gerados (ip, doc_id, valor, userAgent) VALUES (?, ?, ?, ?)`,
    [ip, doc_id, valor, userAgent], function(err) {
      if (err) return res.status(500).json({ error: err.message });
      const id = isProduction ? this?.id : this?.lastID;
      res.json({ id: id || Date.now() });
    });
});

app.post('/api/pix/:id/copiou', (req, res) => {
  const pixId = req.params.id;
  const ip = getClientIp(req);
  db.run(`UPDATE pix_gerados SET copiado = 1 WHERE id = ?`, [pixId]);
  db.run(`INSERT INTO pix_copiados (pix_id, ip) VALUES (?, ?)`, [pixId, ip]);
  res.json({ success: true });
});

app.post('/api/config-pix', (req, res) => {
  const { nome, cidade, identificador, chave } = req.body;
  if (!nome || !cidade || !identificador || !chave) {
    return res.status(400).json({ error: 'Todos os campos são obrigatórios' });
  }
  db.run(
    `UPDATE config SET nome_recebedor = ?, cidade_recebedor = ?, identificador = ?, chave_pix = ? WHERE id = 1`,
    [nome, cidade, identificador, chave],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

app.get('/api/config-pix', (req, res) => {
  db.get(`SELECT chave_pix, nome_recebedor, cidade_recebedor, identificador FROM config WHERE id = 1`, (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(row || { chave_pix: '', nome_recebedor: 'Detran Digital ES', cidade_recebedor: 'Vitoria', identificador: '' });
  });
});

// ========== ROTAS ADMIN (protegidas) ==========
function requireAuth(req, res, next) {
  if (req.session.loggedIn) return next();
  res.status(401).json({ error: 'Não autorizado' });
}

app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  const adminPass = process.env.ADMIN_PASS || 'J2026';
  if (username === 'admin' && password === adminPass) {
    req.session.loggedIn = true;
    return res.json({ success: true });
  }
  res.status(401).json({ success: false });
});

app.post('/api/admin/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/admin/dashboard', requireAuth, async (req, res) => {
  const totalClicks = await new Promise(resolve => db.get(`SELECT COUNT(*) as total FROM cliques_link`, (err, row) => resolve(row?.total || 0)));
  const totalConsultas = await new Promise(resolve => db.get(`SELECT COUNT(*) as total FROM consultas`, (err, row) => resolve(row?.total || 0)));
  const valorTotalGerado = await new Promise(resolve => db.get(`SELECT COALESCE(SUM(valor), 0) as total FROM pix_gerados`, (err, row) => resolve(row?.total || 0)));
  const valorTotalCopiado = await new Promise(resolve => db.get(`SELECT COALESCE(SUM(pg.valor), 0) as total FROM pix_gerados pg INNER JOIN pix_copiados pc ON pg.id = pc.pix_id`, (err, row) => resolve(row?.total || 0)));
  const totalPixCopiados = await new Promise(resolve => db.get(`SELECT COUNT(DISTINCT pix_id) as total FROM pix_copiados`, (err, row) => resolve(row?.total || 0)));
  res.json({ totalClicks, totalConsultas, valorTotalGerado, valorTotalCopiado, totalPixCopiados });
});

app.get('/api/admin/logs/clicks', requireAuth, (req, res) => {
  db.all(`SELECT ip, userAgent, created_at FROM cliques_link ORDER BY created_at DESC LIMIT 200`, (err, rows) => {
    res.json(rows || []);
  });
});

app.get('/api/admin/logs/consultas', requireAuth, (req, res) => {
  db.all(`SELECT ip, cidade, placa, renavam, userAgent, created_at FROM consultas ORDER BY created_at DESC LIMIT 200`, (err, rows) => {
    res.json(rows || []);
  });
});

app.get('/api/admin/logs/pix', requireAuth, (req, res) => {
  db.all(`SELECT id, ip, doc_id, valor, copiado, created_at FROM pix_gerados ORDER BY created_at DESC LIMIT 200`, (err, rows) => {
    res.json(rows || []);
  });
});

app.post('/api/admin/clear-logs', requireAuth, (req, res) => {
  db.run(`DELETE FROM consultas`);
  db.run(`DELETE FROM pix_gerados`);
  db.run(`DELETE FROM pix_copiados`);
  db.run(`DELETE FROM cliques_link`);
  res.json({ success: true });
});

// ========== CONSULTA PRINCIPAL (Puppeteer ajustado para Render) ==========
app.post('/consultar', async (req, res) => {
  const { placa, renavam } = req.body;
  if (!placa || !renavam) return res.status(400).json({ error: 'Placa e Renavam são obrigatórios' });
  const placaLimpa = placa.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(placaLimpa)) return res.status(400).json({ error: 'Placa inválida' });
  const renavamLimpo = renavam.replace(/\D/g, '');
  if (renavamLimpo.length < 8) return res.status(400).json({ error: 'Renavam inválido' });

  let browser;
  try {
    // Caminho do Chrome no Render (definido pelo script de build)
    const chromePath = process.env.RENDER
      ? '/opt/render/.cache/puppeteer/chrome/linux-133.0.6943.126/chrome-linux64/chrome'
      : undefined;

    browser = await puppeteer.launch({
      headless: true,
      executablePath: chromePath,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    await page.goto('https://c.debitos-ipva.org/es/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.type('#inputPlaca', placaLimpa);
    await page.type('#inputRenavam', renavamLimpo);
    const responsePromise = page.waitForResponse(resp => resp.url().includes('/api/consultar-detran-es') && resp.status() === 200, { timeout: 30000 });
    await page.click('#btnSubmit');
    const response = await responsePromise;
    const data = await response.json();
    await browser.close();
    res.json(data);
  } catch (error) {
    if (browser) await browser.close();
    console.error(error);
    res.status(500).json({ error: 'Falha na consulta', details: error.message });
  }
});

// Servir arquivos estáticos
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));