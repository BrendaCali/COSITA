// Panel del dueño: comprueba la contraseña y guarda los cambios en GitHub.
// Los secretos se ponen en Vercel (Settings → Environment Variables), nunca en este archivo:
//   ADMIN_USUARIO   nombre de usuario del dueño
//   ADMIN_CLAVE     contraseña (mínimo 10 caracteres)
//   GITHUB_TOKEN    llave de GitHub con permiso "Contents: Read and write" solo para este repositorio
const crypto = require("crypto");

const REPO = process.env.GITHUB_REPO || "BrendaCali/COSITA";
const RAMA = process.env.GITHUB_BRANCH || "main";
const API = process.env.GITHUB_API || "https://api.github.com";
const HORAS = 8;
const fallos = new Map();   // intentos fallidos recientes (se reinicia si Vercel reinicia la función)

const listo = () => !!(process.env.ADMIN_USUARIO && (process.env.ADMIN_CLAVE || "").length >= 10 && process.env.GITHUB_TOKEN);
const igual = (a, b) => crypto.timingSafeEqual(crypto.createHash("sha256").update(String(a)).digest(), crypto.createHash("sha256").update(String(b)).digest());
const firma = vence => crypto.createHmac("sha256", process.env.ADMIN_USUARIO + "\n" + process.env.ADMIN_CLAVE).update(String(vence)).digest("hex");
const crearFicha = () => { const v = Date.now() + HORAS * 3600e3; return v + "." + firma(v); };
const fichaValida = f => { const [v, s] = String(f || "").split("."); return !!s && +v > Date.now() && igual(s, firma(v)); };
const fallar = (estado, mensaje) => Object.assign(new Error(mensaje), { estado });

async function github(ruta, opciones = {}) {
  const r = await fetch(`${API}/repos/${REPO}${ruta}`, {
    method: opciones.method || "GET",
    headers: { authorization: "Bearer " + process.env.GITHUB_TOKEN, accept: "application/vnd.github+json", "user-agent": "panel-menu", "content-type": "application/json" },
    body: opciones.body ? JSON.stringify(opciones.body) : undefined
  });
  if (r.status === 404 && opciones.puedeFaltar) return null;
  if (!r.ok) {
    console.error("GitHub", r.status, ruta);
    throw fallar(502, r.status === 401 || r.status === 403 ? "La llave de GitHub no funciona. Revísala en Vercel." : "GitHub no respondió bien. Intenta otra vez.");
  }
  return r.json();
}

async function leerCambios() {
  const a = await github(`/contents/cambios.js?ref=${encodeURIComponent(RAMA)}`, { puedeFaltar: true });
  if (!a) return {};
  const texto = Buffer.from(a.content, "base64").toString("utf8");
  try { return JSON.parse(texto.slice(texto.indexOf("{"), texto.lastIndexOf("}") + 1)); } catch (e) { return {}; }
}

function leerFoto(f) {
  const m = /^data:image\/(png|webp|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(f && f.datos);
  if (!m || !/^[a-z0-9]{6,24}$/.test(f.id)) throw fallar(400, "Una de las fotos no es válida.");
  const b = Buffer.from(m[2], "base64");
  const bien = m[1] === "png" ? b.subarray(1, 4).toString() === "PNG" : m[1] === "webp" ? b.subarray(8, 12).toString() === "WEBP" : b[0] === 0xff && b[1] === 0xd8;
  if (!bien || b.length > 2e6) throw fallar(400, "Una de las fotos no es válida o pesa demasiado.");
  return { id: f.id, ruta: `subidas/${f.id}.${m[1] === "jpeg" ? "jpg" : m[1]}`, base64: m[2] };
}

async function publicar(cambios, fotos) {
  if (!cambios || typeof cambios !== "object" || Array.isArray(cambios)) throw fallar(400, "No llegaron los cambios.");
  if (!Array.isArray(fotos) || fotos.length > 30) throw fallar(400, "Demasiadas fotos juntas.");
  const listas = fotos.map(leerFoto);
  const rutas = new Map(listas.map(f => ["nueva:" + f.id, f.ruta]));
  const json = JSON.stringify(cambios, (k, v) => k === "foto" && rutas.has(v) ? rutas.get(v) : v);
  if (json.length > 400000) throw fallar(400, "Los cambios son demasiado grandes.");
  const archivo = "/* Lo escribe el panel del dueño. */\nwindow.CAMBIOS = " + json.replace(/</g, "\\u003c") + ";\n";

  const ref = await github(`/git/ref/heads/${RAMA}`);
  const base = await github(`/git/commits/${ref.object.sha}`);
  const entradas = [];
  for (const f of listas) {
    const blob = await github("/git/blobs", { method: "POST", body: { content: f.base64, encoding: "base64" } });
    entradas.push({ path: f.ruta, mode: "100644", type: "blob", sha: blob.sha });
  }
  entradas.push({ path: "cambios.js", mode: "100644", type: "blob", content: archivo });
  const arbol = await github("/git/trees", { method: "POST", body: { base_tree: base.tree.sha, tree: entradas } });
  const commit = await github("/git/commits", { method: "POST", body: { message: "Cambios desde el panel del dueño", tree: arbol.sha, parents: [ref.object.sha] } });
  await github(`/git/refs/heads/${RAMA}`, { method: "PATCH", body: { sha: commit.sha } });
  return JSON.parse(json);
}

module.exports = async (req, res) => {
  const responder = (estado, datos) => { res.statusCode = estado; res.setHeader("content-type", "application/json; charset=utf-8"); res.setHeader("cache-control", "no-store"); res.end(JSON.stringify(datos)); };
  try {
    if (req.method === "GET") return responder(200, { listo: listo() });
    if (req.method !== "POST") return responder(405, { error: "No permitido." });
    if (!listo()) return responder(503, { error: "El panel todavía no está activado en Vercel." });
    let d = req.body;
    if (typeof d === "string") d = JSON.parse(d);
    d = d || {};

    if (d.accion === "entrar") {
      const quien = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
      const antes = fallos.get(quien);
      if (antes && antes.n >= 5 && Date.now() - antes.t < 10 * 60e3) return responder(429, { error: "Demasiados intentos. Espera 10 minutos." });
      const usuarioBien = igual(d.usuario, process.env.ADMIN_USUARIO), claveBien = igual(d.clave, process.env.ADMIN_CLAVE);
      if (!usuarioBien || !claveBien) {
        fallos.set(quien, { n: antes && Date.now() - antes.t < 10 * 60e3 ? antes.n + 1 : 1, t: Date.now() });
        await new Promise(r => setTimeout(r, 1200));
        return responder(401, { error: "El usuario o la contraseña no son correctos." });
      }
      fallos.delete(quien);
      return responder(200, { ficha: crearFicha(), cambios: await leerCambios() });
    }
    if (!fichaValida(d.ficha)) return responder(401, { error: "Tu sesión terminó. Vuelve a entrar." });
    if (d.accion === "leer") return responder(200, { cambios: await leerCambios() });
    if (d.accion === "publicar") return responder(200, { cambios: await publicar(d.cambios, d.fotos) });
    return responder(400, { error: "Acción desconocida." });
  } catch (e) {
    if (!e.estado) console.error(e);
    return responder(e.estado || 500, { error: e.estado ? e.message : "Algo salió mal. Intenta otra vez." });
  }
};
