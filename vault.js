// /api/vault — stores the dashboard's encrypted vault in Postgres (Neon).
// The server only ever sees ciphertext. Writing needs the ADMIN_KEY secret.
//
//   GET  ?part=meta            -> { version, parts, updated }   (latest saved version)
//   GET  ?part=N&v=VERSION     -> chunk N of that version (text)
//   POST ?action=begin         -> body {base, parts}  header x-admin-key  -> { version }
//   POST ?action=part&v=&i=    -> body = chunk text                         -> { ok }
//   POST ?action=commit&v=     -> finalises the version                     -> { version }

const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');

const KEEP_VERSIONS = 15;          // old saves kept as backups
const MAX_CHUNK = 3500000;         // bytes per part (Vercel request limit is 4.5 MB)

let sql = null;
let ready = null;

function db() {
  if (!sql) {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw httpError(500, 'Database is not connected (DATABASE_URL is missing).');
    sql = neon(url);
  }
  return sql;
}

function init() {
  if (!ready) {
    ready = (async () => {
      const q = db();
      await q`CREATE TABLE IF NOT EXISTS vault_versions (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        parts INT NOT NULL,
        complete BOOLEAN NOT NULL DEFAULT false
      )`;
      await q`CREATE TABLE IF NOT EXISTS vault_parts (
        version_id INT NOT NULL REFERENCES vault_versions(id) ON DELETE CASCADE,
        idx INT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (version_id, idx)
      )`;
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function httpError(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.extra = extra || {};
  return e;
}

function isAdmin(req) {
  const key = process.env.ADMIN_KEY || '';
  if (!key) throw httpError(500, 'ADMIN_KEY is not set on the server.');
  const got = String(req.headers['x-admin-key'] || '');
  const a = crypto.createHash('sha256').update(got).digest();
  const b = crypto.createHash('sha256').update(key).digest();
  return crypto.timingSafeEqual(a, b);
}

function bodyText(req) {
  const b = req.body;
  if (typeof b === 'string') return b;
  if (Buffer.isBuffer(b)) return b.toString('utf8');
  return '';
}

function bodyJson(req) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  try { return JSON.parse(bodyText(req) || '{}'); } catch (e) { return {}; }
}

async function latest() {
  const q = db();
  const r = await q`SELECT id, parts, created_at FROM vault_versions WHERE complete ORDER BY id DESC LIMIT 1`;
  return r[0] || null;
}

async function handleGet(req, res) {
  const part = String(req.query.part || 'meta');
  if (part === 'meta') {
    const l = await latest();
    return res.status(200).json(l ? { version: l.id, parts: l.parts, updated: l.created_at } : { version: 0, parts: 0 });
  }
  const i = Number(part), v = Number(req.query.v);
  if (!Number.isInteger(i) || !Number.isInteger(v)) throw httpError(400, 'Bad request.');
  const q = db();
  const r = await q`SELECT p.data FROM vault_parts p JOIN vault_versions v ON v.id = p.version_id
                    WHERE p.version_id = ${v} AND p.idx = ${i} AND v.complete`;
  if (!r.length) throw httpError(404, 'Part not found.');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.status(200).send(r[0].data);
}

async function handlePost(req, res) {
  if (!isAdmin(req)) throw httpError(401, 'Wrong server save key.');
  const q = db();
  const action = String(req.query.action || '');

  if (action === 'begin') {
    const { base, parts } = bodyJson(req);
    if (!Number.isInteger(parts) || parts < 1 || parts > 50) throw httpError(400, 'Bad parts count.');
    const l = await latest();
    const cur = l ? l.id : 0;
    if (Number(base || 0) !== cur) throw httpError(409, 'Someone saved a newer version. Refresh the page, sign in again and repeat your import.', { latest: cur });
    const r = await q`INSERT INTO vault_versions (parts) VALUES (${parts}) RETURNING id`;
    return res.status(200).json({ version: r[0].id });
  }

  const v = Number(req.query.v);
  if (!Number.isInteger(v)) throw httpError(400, 'Bad version.');
  const ver = (await q`SELECT id, parts, complete FROM vault_versions WHERE id = ${v}`)[0];
  if (!ver || ver.complete) throw httpError(400, 'This save is not open.');

  if (action === 'part') {
    const i = Number(req.query.i);
    if (!Number.isInteger(i) || i < 0 || i >= ver.parts) throw httpError(400, 'Bad part index.');
    const data = bodyText(req);
    if (!data || data.length > MAX_CHUNK) throw httpError(400, 'Bad part size.');
    await q`INSERT INTO vault_parts (version_id, idx, data) VALUES (${v}, ${i}, ${data})
            ON CONFLICT (version_id, idx) DO UPDATE SET data = EXCLUDED.data`;
    return res.status(200).json({ ok: true });
  }

  if (action === 'commit') {
    const c = (await q`SELECT count(*)::int AS n FROM vault_parts WHERE version_id = ${v}`)[0].n;
    if (c !== ver.parts) throw httpError(400, 'Missing parts (' + c + ' of ' + ver.parts + ').');
    await q`UPDATE vault_versions SET complete = true WHERE id = ${v}`;
    // housekeeping: keep the newest saves, drop abandoned uploads
    await q`DELETE FROM vault_versions WHERE complete AND id NOT IN
              (SELECT id FROM vault_versions WHERE complete ORDER BY id DESC LIMIT ${KEEP_VERSIONS})`;
    await q`DELETE FROM vault_versions WHERE NOT complete AND created_at < now() - interval '1 hour'`;
    return res.status(200).json({ version: v });
  }

  throw httpError(400, 'Unknown action.');
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    await init();
    if (req.method === 'GET') return await handleGet(req, res);
    if (req.method === 'POST') return await handlePost(req, res);
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (e) {
    const status = e.status || 500;
    if (!e.status) console.error(e);
    return res.status(status).json(Object.assign({ error: e.status ? e.message : 'Server error.' }, e.extra || {}));
  }
};
module.exports.MAX_CHUNK = MAX_CHUNK;
