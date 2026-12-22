"use strict";
/* Anuncios Fácil — anuncios clasificados sencillos, tipo la vieja
   Segunda Mano: publicar con foto, precio y teléfono, y listo.
   Node.js puro (sin dependencias): http + node:sqlite. Sin cuentas
   ni contraseñas: el teléfono del anuncio es la llave para borrarlo. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

/* ===== Nombre de la app (provisional: renombrar AQUÍ y en public/index.html) ===== */
const APP_NAME = "Anuncios Fácil";

const PORT = process.env.PORT || 8093;
const ROOT = __dirname;
const PUB = path.join(ROOT, "public");
const DATA = path.join(ROOT, "data");
const FOTOS = path.join(DATA, "fotos");
fs.mkdirSync(FOTOS, { recursive: true });
const db = new DatabaseSync(path.join(DATA, "anuncios.db"));

db.exec(`
CREATE TABLE IF NOT EXISTS anuncios(
  id TEXT PRIMARY KEY,
  titulo TEXT NOT NULL,
  precio INTEGER NOT NULL DEFAULT 0,
  categoria TEXT NOT NULL,
  zona TEXT NOT NULL DEFAULT '',
  telefono TEXT NOT NULL,
  descripcion TEXT NOT NULL DEFAULT '',
  foto TEXT,
  ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_anuncios_ts ON anuncios(ts DESC);
CREATE INDEX IF NOT EXISTS idx_anuncios_tel ON anuncios(telefono);
`);

const CATEGORIAS = ["Vehículos", "Muebles", "Electrónica",
  "Instrumentos musicales", "Herramientas", "Ropa", "Servicios", "Otros"];

const MAX_FOTO = 6 * 1024 * 1024;          // ~6 MB ya decodificada
const MAX_BODY = 9 * 1024 * 1024;          // JSON con la foto en base64
const EXT_POR_TIPO = { "image/jpeg": ".jpg", "image/png": ".png",
  "image/webp": ".webp", "image/gif": ".gif" };

const normPhone = p => (p || "").replace(/\D/g, "");
const clean = (s, n) => (s || "").toString().trim().slice(0, n);

function send(res, code, obj, type) {
  const body = type ? obj : JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": type || "application/json; charset=utf-8",
    "Cache-Control": "no-store" });
  res.end(body);
}
const fail = (res, code, msg) => send(res, code, { error: msg });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > (limit || 1e6)) { req.destroy(); reject(new Error("too big")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function adOut(a) {
  return { id: a.id, titulo: a.titulo, precio: a.precio,
    categoria: a.categoria, zona: a.zona, telefono: a.telefono,
    descripcion: a.descripcion, foto: a.foto ? "/fotos/" + a.foto : null,
    ts: a.ts };
}

/* Guarda la foto (base64) y devuelve el nombre de archivo, o null. */
function saveFoto(b) {
  if (!b || !b.foto) return null;
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(b.foto);
  if (!m) throw new Error("foto-invalida");
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length || buf.length > MAX_FOTO) throw new Error("foto-invalida");
  const name = Date.now() + "-" + crypto.randomBytes(4).toString("hex") +
    EXT_POR_TIPO[m[1]];
  fs.writeFileSync(path.join(FOTOS, name), buf);
  return name;
}

const MIME = { ".html": "text/html; charset=utf-8", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".webmanifest": "application/manifest+json",
  ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

function serveFile(res, file) {
  res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] ||
    "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}
function serveStatic(req, res, urlPath) {
  if (urlPath.startsWith("/fotos/")) {
    const file = path.normalize(path.join(FOTOS, urlPath.slice(7)));
    if (!file.startsWith(FOTOS) || !fs.existsSync(file) ||
        !fs.statSync(file).isFile()) return fail(res, 404, "No encontrado");
    return serveFile(res, file);
  }
  let rel = urlPath === "/" ? "/index.html" : urlPath;
  rel = rel.split("?")[0];
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB) || !fs.existsSync(file) || !fs.statSync(file).isFile())
    return fail(res, 404, "No encontrado");
  return serveFile(res, file);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (!p.startsWith("/api/")) return serveStatic(req, res, p);

    if (p === "/api/config" && req.method === "GET")
      return send(res, 200, { appName: APP_NAME, categorias: CATEGORIAS });

    /* ---------- lista pública: ?categoria=&q= ---------- */
    if (p === "/api/anuncios" && req.method === "GET") {
      const cat = (url.searchParams.get("categoria") || "").trim();
      const q = (url.searchParams.get("q") || "").trim();
      let sql = "SELECT * FROM anuncios";
      const where = [], args = [];
      if (cat && CATEGORIAS.includes(cat)) { where.push("categoria=?"); args.push(cat); }
      if (q) { where.push("(titulo LIKE ? OR descripcion LIKE ? OR zona LIKE ?)");
        const like = "%" + q + "%"; args.push(like, like, like); }
      if (where.length) sql += " WHERE " + where.join(" AND ");
      sql += " ORDER BY ts DESC LIMIT 200";
      const rows = db.prepare(sql).all(...args);
      return send(res, 200, { anuncios: rows.map(adOut) });
    }

    /* ---------- mis anuncios (por teléfono) ---------- */
    if (p === "/api/mis-anuncios" && req.method === "GET") {
      const tel = normPhone(url.searchParams.get("telefono"));
      if (tel.length !== 10) return fail(res, 400, "Escribe tu teléfono de 10 dígitos.");
      const rows = db.prepare(
        "SELECT * FROM anuncios WHERE telefono=? ORDER BY ts DESC").all(tel);
      return send(res, 200, { anuncios: rows.map(adOut) });
    }

    /* ---------- publicar ---------- */
    if (p === "/api/anuncios" && req.method === "POST") {
      const b = await readBody(req, MAX_BODY);
      const titulo = clean(b.titulo, 80);
      const telefono = normPhone(b.telefono);
      const categoria = CATEGORIAS.includes(b.categoria) ? b.categoria : "Otros";
      const precio = Math.max(0, Math.round(Number(b.precio) || 0));
      if (titulo.length < 3) return fail(res, 400, "Escribe un título (mínimo 3 letras).");
      if (telefono.length !== 10)
        return fail(res, 400, "Escribe tu teléfono de 10 dígitos.");
      let foto = null;
      try { foto = saveFoto(b); }
      catch (e) { return fail(res, 400, "La foto no es válida o pesa más de 6 MB."); }
      const a = { id: "a" + Date.now() + crypto.randomBytes(3).toString("hex"),
        titulo, precio, categoria, zona: clean(b.zona, 60), telefono,
        descripcion: clean(b.descripcion, 500), foto, ts: Date.now() };
      db.prepare(`INSERT INTO anuncios(id,titulo,precio,categoria,zona,telefono,descripcion,foto,ts)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(a.id, a.titulo, a.precio, a.categoria, a.zona, a.telefono,
          a.descripcion, a.foto, a.ts);
      return send(res, 201, { anuncio: adOut(a) });
    }

    /* ---------- detalle y borrar ---------- */
    const m = p.match(/^\/api\/anuncios\/([\w-]+)$/);
    if (m && req.method === "GET") {
      const a = db.prepare("SELECT * FROM anuncios WHERE id=?").get(m[1]);
      if (!a) return fail(res, 404, "Ese anuncio ya no existe.");
      return send(res, 200, { anuncio: adOut(a) });
    }
    if (m && req.method === "DELETE") {
      let tel = normPhone(url.searchParams.get("telefono"));
      if (!tel && req.headers["content-type"]?.includes("application/json")) {
        try { tel = normPhone((await readBody(req)).telefono); } catch (e) { /* sin body */ }
      }
      const a = db.prepare("SELECT * FROM anuncios WHERE id=?").get(m[1]);
      if (!a) return fail(res, 404, "Ese anuncio ya no existe.");
      if (a.telefono !== tel)
        return fail(res, 403, "Ese anuncio no es de este teléfono.");
      db.prepare("DELETE FROM anuncios WHERE id=?").run(a.id);
      if (a.foto) { try { fs.unlinkSync(path.join(FOTOS, a.foto)); } catch (e) {} }
      return send(res, 200, { ok: true });
    }

    return fail(res, 404, "Ruta no encontrada.");
  } catch (e) {
    return fail(res, 500, "Error del servidor.");
  }
});

server.listen(PORT, () => {
  console.log(APP_NAME + " escuchando en el puerto " + PORT);
});
