// CNS Farms backend — Express + Postgres.
// Endpoints: register, login, save/load farm, leaderboard, presence (multiplayer positions),
// chat, and player-to-player trade offers. Designed to deploy free on Render (see render.yaml).
import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import pg from "pg";

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes("render.com")
    ? { rejectUnauthorized: false } : false,
});

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// ---- schema ----
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      passhash TEXT NOT NULL,
      token TEXT,
      shirt INT DEFAULT 0,
      money INT DEFAULT 200,
      food INT DEFAULT 0,
      created TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS saves (
      userid INT PRIMARY KEY REFERENCES users(id),
      data JSONB NOT NULL,
      updated TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS presence (
      userid INT PRIMARY KEY REFERENCES users(id),
      username TEXT, x REAL, y REAL, z REAL, shirt INT,
      updated TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS chat (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      text TEXT NOT NULL,
      ts TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS trades (
      id SERIAL PRIMARY KEY,
      fromuser TEXT, touser TEXT,
      offer JSONB, request JSONB,
      status TEXT DEFAULT 'open',
      ts TIMESTAMPTZ DEFAULT now()
    );
  `);
}

async function userFromToken(token) {
  if (!token) return null;
  const r = await pool.query("SELECT * FROM users WHERE token=$1", [token]);
  return r.rows[0] || null;
}

const newToken = () => crypto.randomBytes(24).toString("hex");

// ---- health ----
app.get("/", (_, res) => res.json({ ok: true, game: "CNS Farms", time: Date.now() }));

// ---- auth ----
app.post("/api/register", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: "username+password required" });
    const hash = await bcrypt.hash(password, 10);
    const token = newToken();
    const shirt = Math.floor(Math.random() * 8);
    const r = await pool.query(
      "INSERT INTO users(username,passhash,token,shirt) VALUES($1,$2,$3,$4) RETURNING id,username,shirt,money,food",
      [username, hash, token, shirt]
    );
    res.json({ token, user: r.rows[0] });
  } catch (e) {
    if (String(e.message).includes("duplicate")) return res.status(409).json({ error: "username taken" });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const r = await pool.query("SELECT * FROM users WHERE username=$1", [username]);
    const u = r.rows[0];
    if (!u || !(await bcrypt.compare(password, u.passhash)))
      return res.status(401).json({ error: "bad credentials" });
    const token = newToken();
    await pool.query("UPDATE users SET token=$1 WHERE id=$2", [token, u.id]);
    res.json({ token, user: { id: u.id, username: u.username, shirt: u.shirt, money: u.money, food: u.food } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- cloud save ----
app.post("/api/save", async (req, res) => {
  const u = await userFromToken(req.body?.token);
  if (!u) return res.status(401).json({ error: "auth" });
  const { data, money, food } = req.body;
  await pool.query(
    "INSERT INTO saves(userid,data,updated) VALUES($1,$2,now()) ON CONFLICT (userid) DO UPDATE SET data=$2, updated=now()",
    [u.id, data || {}]
  );
  if (money != null || food != null)
    await pool.query("UPDATE users SET money=COALESCE($1,money), food=COALESCE($2,food) WHERE id=$3",
      [money ?? null, food ?? null, u.id]);
  res.json({ ok: true });
});

app.get("/api/load", async (req, res) => {
  const u = await userFromToken(req.query.token);
  if (!u) return res.status(401).json({ error: "auth" });
  const r = await pool.query("SELECT data FROM saves WHERE userid=$1", [u.id]);
  res.json({ data: r.rows[0]?.data || null, money: u.money, food: u.food, shirt: u.shirt });
});

// ---- leaderboard ----
app.get("/api/leaderboard", async (_, res) => {
  const r = await pool.query("SELECT username,money,food FROM users ORDER BY money DESC LIMIT 20");
  res.json({ top: r.rows });
});

// ---- presence (multiplayer positions) ----
app.post("/api/heartbeat", async (req, res) => {
  const u = await userFromToken(req.body?.token);
  if (!u) return res.status(401).json({ error: "auth" });
  const { x, y, z } = req.body;
  await pool.query(
    `INSERT INTO presence(userid,username,x,y,z,shirt,updated) VALUES($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (userid) DO UPDATE SET x=$3,y=$4,z=$5,updated=now()`,
    [u.id, u.username, x, y, z, u.shirt]
  );
  // return everyone seen in the last 10 seconds (except me)
  const r = await pool.query(
    "SELECT username,x,y,z,shirt FROM presence WHERE userid<>$1 AND updated > now() - interval '10 seconds'",
    [u.id]
  );
  res.json({ players: r.rows });
});

// ---- chat ----
app.post("/api/chat", async (req, res) => {
  const u = await userFromToken(req.body?.token);
  if (!u) return res.status(401).json({ error: "auth" });
  const text = String(req.body?.text || "").slice(0, 200);
  if (text) await pool.query("INSERT INTO chat(username,text) VALUES($1,$2)", [u.username, text]);
  res.json({ ok: true });
});

app.get("/api/chat", async (_, res) => {
  const r = await pool.query("SELECT username,text,ts FROM chat ORDER BY id DESC LIMIT 30");
  res.json({ messages: r.rows.reverse() });
});

// ---- trades ----
app.post("/api/trade/offer", async (req, res) => {
  const u = await userFromToken(req.body?.token);
  if (!u) return res.status(401).json({ error: "auth" });
  const { touser, offer, request } = req.body;
  const r = await pool.query(
    "INSERT INTO trades(fromuser,touser,offer,request) VALUES($1,$2,$3,$4) RETURNING id",
    [u.username, touser, offer || {}, request || {}]
  );
  res.json({ ok: true, id: r.rows[0].id });
});

app.get("/api/trade/inbox", async (req, res) => {
  const u = await userFromToken(req.query.token);
  if (!u) return res.status(401).json({ error: "auth" });
  const r = await pool.query("SELECT * FROM trades WHERE touser=$1 AND status='open' ORDER BY id DESC", [u.username]);
  res.json({ trades: r.rows });
});

const PORT = process.env.PORT || 3000;
initDb()
  .then(() => app.listen(PORT, () => console.log(`CNS Farms server on :${PORT}`)))
  .catch((e) => { console.error("DB init failed", e); process.exit(1); });
