/* Cloudflare Pages Function: POST /api/usuarios
   Cuentas para entrar al panel (nov 2026). Antes, "Usuarios" en el panel solo guardaba una ficha
   (nombre, rol, PIN) y la cuenta de inicio de sesión había que crearla a mano en la consola de
   Firebase y darle el permiso (claim) con un script: un administrador nuevo nunca podía entrar.
   Ahora el panel llama aquí y esto, con la llave de servicio de Firebase que vive SOLO en
   Cloudflare, crea la cuenta con su contraseña y le pone el permiso que corresponde.

   Seguridad:
   - Solo un ADMINISTRADOR con sesión fuerte (código de 6 dígitos y menos de 30 días) puede usarlo:
     se verifica la firma del ID token de Firebase con las llaves públicas de Google.
   - Nadie puede cambiar su propio acceso ni quitarle el acceso a la cuenta dueña.
   - Las contraseñas no se guardan en ningún lado: se mandan directo a Firebase Authentication.

   Acciones (cuerpo JSON):
     {accion:'estado', emails:[...]}                         → si existe, su acceso y si ya activó el código
     {accion:'guardar', email, nombre, rol, contrasena?}      → crea la cuenta (o la actualiza) y pone el permiso
                                                                rol: 'administrador' (claim admin) | 'colaborador' (claim staff)
     {accion:'quitar', email}                                 → quita el permiso y cierra sus sesiones (no borra la cuenta)

   Variables en Cloudflare (Pages → casaplaceres → Settings → Variables and Secrets):
     FIREBASE_SERVICE_ACCOUNT  (secreto, obligatorio): el JSON completo de la llave de servicio
     FIREBASE_PROJECT          (opcional, por defecto casa-de-los-placeres)
     OWNER_EMAIL               (opcional, por defecto contacto.casadelosplaceres@gmail.com) */

const DEFAULT_PROJECT = 'casa-de-los-placeres';
const DEFAULT_OWNER = 'contacto.casadelosplaceres@gmail.com';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const MAX_SESSION_DAYS = 30;
const MIN_PASSWORD = 8;

let jwksCache = { keys: null, until: 0 };
let saTokenCache = { token: null, until: 0 };

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64urlToJson(s) { return JSON.parse(new TextDecoder().decode(b64urlToBytes(s))); }
function bytesToB64url(bytes) {
  let bin = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const strToB64url = s => bytesToB64url(new TextEncoder().encode(s));
const cleanEmail = e => String(e || '').trim().toLowerCase();
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/* ---- Sesión de quien llama (igual que /api/publicar) ---- */
async function googleKeys() {
  const now = Date.now();
  if (jwksCache.keys && now < jwksCache.until) return jwksCache.keys;
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new Error('No se pudieron leer las llaves de Google (' + r.status + ')');
  const data = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get('Cache-Control') || '');
  jwksCache = { keys: data.keys || [], until: now + (m ? Number(m[1]) * 1000 : 3600 * 1000) };
  return jwksCache.keys;
}
async function verifyFirebaseIdToken(token, projectId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('token mal formado');
  const header = b64urlToJson(parts[0]);
  const payload = b64urlToJson(parts[1]);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('algoritmo no válido');
  const jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('llave desconocida');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new Error('firma no válida');
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error('proyecto no válido');
  if (payload.iss !== 'https://securetoken.google.com/' + projectId) throw new Error('emisor no válido');
  if (!payload.sub) throw new Error('sin usuario');
  if (typeof payload.exp !== 'number' || payload.exp <= now - 60) throw new Error('sesión caducada');
  if (typeof payload.iat !== 'number' || payload.iat > now + 300) throw new Error('fecha no válida');
  return payload;
}

/* ---- Llave de servicio → token de Google para administrar cuentas ---- */
async function serviceToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (saTokenCache.token && Date.now() < saTokenCache.until) return saTokenCache.token;
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: sa.client_email, sub: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform',
  };
  const unsigned = strToB64url(JSON.stringify(header)) + '.' + strToB64url(JSON.stringify(claim));
  const pem = String(sa.private_key || '').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const assertion = unsigned + '.' + bytesToB64url(sig);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(assertion),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Google no aceptó la llave de servicio (' + r.status + ')');
  saTokenCache = { token: j.access_token, until: Date.now() + Math.max(60, (j.expires_in || 3600) - 120) * 1000 };
  return j.access_token;
}
async function idt(env, path, body) {
  const sa = env.__sa;
  const tok = await serviceToken(sa);
  const projectId = env.FIREBASE_PROJECT || sa.project_id || DEFAULT_PROJECT;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
    const e = new Error(msg); e.code = msg; throw e;
  }
  return j;
}
async function findUser(env, email) {
  const j = await idt(env, 'accounts:lookup', { email: [email] });
  return (j.users && j.users[0]) || null;
}
function claimsOf(u) { try { return u && u.customAttributes ? JSON.parse(u.customAttributes) : {}; } catch (_) { return {}; } }
function accessOf(u) {
  const c = claimsOf(u);
  return c.admin === true ? 'administrador' : (c.staff === true ? 'colaborador' : 'ninguno');
}
function friendly(e) {
  const c = String((e && e.code) || (e && e.message) || '');
  if (/EMAIL_EXISTS/.test(c)) return 'Ya existe una cuenta con ese correo.';
  if (/WEAK_PASSWORD/.test(c)) return `La contraseña es muy débil: usa al menos ${MIN_PASSWORD} caracteres.`;
  if (/INVALID_EMAIL/.test(c)) return 'El correo no es válido.';
  if (/PERMISSION|INSUFFICIENT|403/.test(c)) return 'La llave de servicio no tiene permiso para administrar cuentas.';
  return 'No se pudo completar: ' + c.slice(0, 160);
}

export async function onRequestPost({ request, env }) {
  const projectId = env.FIREBASE_PROJECT || DEFAULT_PROJECT;
  const owner = cleanEmail(env.OWNER_EMAIL || DEFAULT_OWNER);

  const auth = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m) return json(401, { ok: false, error: 'sin-sesion' });
  let me;
  try { me = await verifyFirebaseIdToken(m[1], projectId); }
  catch (e) { return json(401, { ok: false, error: 'sesion-invalida', mensaje: 'Tu sesión no es válida. Vuelve a entrar.' }); }
  const fb = me.firebase || {};
  const fresh = typeof me.auth_time === 'number' && Date.now() < (me.auth_time * 1000) + MAX_SESSION_DAYS * 86400 * 1000;
  if (me.admin !== true) return json(403, { ok: false, error: 'sin-permiso', mensaje: 'Solo un administrador puede manejar las cuentas.' });
  if (fb.sign_in_second_factor == null || !fresh) return json(403, { ok: false, error: 'sesion-debil', mensaje: 'Vuelve a iniciar sesión con tu código de 6 dígitos.' });

  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    return json(503, { ok: false, error: 'falta-llave', mensaje: 'Falta conectar la llave de Firebase en Cloudflare (FIREBASE_SERVICE_ACCOUNT). Es un paso de una sola vez.' });
  }
  try { env.__sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); }
  catch (_) { return json(503, { ok: false, error: 'llave-invalida', mensaje: 'La llave de Firebase guardada en Cloudflare no es un JSON válido.' }); }

  let b = {};
  try { b = await request.json(); } catch (_) { return json(400, { ok: false, error: 'cuerpo' }); }
  const myEmail = cleanEmail(me.email);

  try {
    if (b.accion === 'estado') {
      const emails = [...new Set((Array.isArray(b.emails) ? b.emails : []).map(cleanEmail).filter(validEmail))].slice(0, 100);
      if (!emails.length) return json(200, { ok: true, cuentas: {} });
      const j = await idt(env, 'accounts:lookup', { email: emails });
      const cuentas = {};
      emails.forEach(e => { cuentas[e] = { existe: false }; });
      (j.users || []).forEach(u => {
        cuentas[cleanEmail(u.email)] = { existe: true, acceso: accessOf(u), codigo: !!(u.mfaInfo && u.mfaInfo.length), desactivada: !!u.disabled };
      });
      return json(200, { ok: true, cuentas });
    }

    const email = cleanEmail(b.email);
    if (!validEmail(email)) return json(400, { ok: false, error: 'correo', mensaje: 'Escribe un correo válido.' });
    if (email === myEmail) return json(400, { ok: false, error: 'propio', mensaje: 'No puedes cambiar tu propio acceso desde aquí.' });

    if (b.accion === 'guardar') {
      const rol = b.rol === 'administrador' ? 'administrador' : (b.rol === 'colaborador' ? 'colaborador' : null);
      if (!rol) return json(400, { ok: false, error: 'rol', mensaje: 'Rol no válido.' });
      const pass = typeof b.contrasena === 'string' ? b.contrasena : '';
      if (pass && pass.length < MIN_PASSWORD) return json(400, { ok: false, error: 'contrasena', mensaje: `La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.` });
      const nombre = String(b.nombre || '').trim().slice(0, 80);
      let u = await findUser(env, email);
      let creada = false;
      if (!u) {
        if (!pass) return json(400, { ok: false, error: 'falta-contrasena', mensaje: 'Esta persona todavía no tiene cuenta: escribe una contraseña para crearla.' });
        // El correo se marca como verificado: lo das de alta tú, y Firebase lo exige para activar el código de 6 dígitos.
        const c = await idt(env, 'accounts', { email, password: pass, displayName: nombre || undefined, emailVerified: true });
        u = { localId: c.localId, email };
        creada = true;
      }
      const claims = claimsOf(u);
      delete claims.admin; delete claims.staff;
      if (rol === 'administrador') claims.admin = true; else claims.staff = true;
      const upd = { localId: u.localId, customAttributes: JSON.stringify(claims), disableUser: false, emailVerified: true };
      if (!creada && pass) upd.password = pass;
      if (nombre) upd.displayName = nombre;
      // Si cambió el rol o la contraseña de una cuenta que ya existía, se cierran sus sesiones abiertas
      // para que el cambio aplique de inmediato.
      if (!creada && (pass || accessOf(u) !== rol)) upd.validSince = String(Math.floor(Date.now() / 1000));
      await idt(env, 'accounts:update', upd);
      return json(200, { ok: true, creada, acceso: rol });
    }

    if (b.accion === 'quitar') {
      if (email === owner) return json(400, { ok: false, error: 'duena', mensaje: 'No se le puede quitar el acceso a la cuenta dueña de la tienda.' });
      const u = await findUser(env, email);
      if (!u) return json(200, { ok: true, sinCuenta: true });
      const claims = claimsOf(u);
      delete claims.admin; delete claims.staff;
      await idt(env, 'accounts:update', { localId: u.localId, customAttributes: JSON.stringify(claims), validSince: String(Math.floor(Date.now() / 1000)) });
      return json(200, { ok: true });
    }

    return json(400, { ok: false, error: 'accion', mensaje: 'Acción no válida.' });
  } catch (e) {
    return json(502, { ok: false, error: 'firebase', mensaje: friendly(e) });
  }
}

export function onRequest() {
  return json(405, { ok: false, error: 'usa POST' });
}
