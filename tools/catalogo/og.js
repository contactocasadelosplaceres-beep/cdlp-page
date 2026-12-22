/* Imagen para la vista previa al compartir (WhatsApp, Facebook, Instagram, Messenger…): un JPG de
   1200x630 por producto en img/og/, con la foto principal completa y centrada (sin recortarla).
   Es JPG porque varias apps no muestran bien los .webp en la vista previa. El nombre sale de la foto,
   así que solo se crea una nueva cuando cambia la foto principal, y se borran las que ya no se usan. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const W = 1200, H = 630;
const DIR = 'img/og';

function ogName(src) {
  if (!src || /^https?:/.test(src)) return '';
  if (String(src).startsWith('data:')) return crypto.createHash('sha1').update(src).digest('hex').slice(0, 20) + '.jpg';
  return path.basename(String(src)).replace(/\.\w+$/, '') + '.jpg';
}

async function makeOne(sharp, input, out) {
  // Foto con fondo claro: el lienzo es blanco. Si no, la misma foto difuminada llena los lados.
  const flat = await sharp(input).rotate().flatten({ background: '#ffffff' }).toBuffer();
  const edge = await sharp(flat).resize(24, 24, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  let light = 0, n = 0;
  for (let y = 0; y < 24; y++) for (const x of [0, 23]) { const i = (y * 24 + x) * 3; n++; if (Math.min(edge[i], edge[i + 1], edge[i + 2]) > 238) light++; }
  const white = light / n > 0.8;
  const photo = await sharp(flat).resize(W, white ? H - 40 : H, { fit: 'inside' }).toBuffer();
  const base = white ? sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
    : sharp(await sharp(flat).resize(W, H, { fit: 'cover' }).blur(28).modulate({ brightness: 0.85 }).toBuffer());
  await base.composite([{ input: photo, gravity: 'centre' }]).jpeg({ quality: 78, mozjpeg: true }).toFile(out);
}

// Devuelve un Map id de producto -> ruta de su imagen (solo los que sí la tienen).
async function writeOgImages(ROOT, products) {
  const dir = path.join(ROOT, DIR), map = new Map(), keep = new Set();
  let made = 0, failed = 0, sharp = null;
  try { sharp = require('sharp'); } catch (e) { console.log('Vista previa: no está instalado sharp; se usan las imágenes que ya existen.'); }
  fs.mkdirSync(dir, { recursive: true });
  for (const p of products || []) {
    if (!p || !p.id || p.hidden || p.deletedAt) continue;
    const src = (p.images || [])[0], name = ogName(src);
    if (!name) continue;
    const out = path.join(dir, name);
    if (!fs.existsSync(out)) {
      if (!sharp) continue;
      try {
        const input = src.startsWith('data:') ? Buffer.from(src.slice(src.indexOf(',') + 1), 'base64') : path.join(ROOT, src);
        await makeOne(sharp, input, out); made++;
      } catch (e) { failed++; try { fs.unlinkSync(out); } catch (_) {} console.log(`Vista previa: falló ${p.name}: ${e.message}`); continue; }
    }
    keep.add(name); map.set(p.id, `${DIR}/${name}`);
  }
  // Candado: si sobrara más de una cuarta parte (lista vacía o incompleta por un error), no se borra nada.
  let removed = 0;
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.jpg')), extra = files.filter(f => !keep.has(f));
  if (extra.length > Math.max(20, files.length / 4)) console.log(`AVISO: ${extra.length} de ${files.length} imágenes para compartir sobrarían; no se borra ninguna por seguridad.`);
  else extra.forEach(f => { fs.unlinkSync(path.join(dir, f)); removed++; });
  console.log(`Vista previa al compartir: ${map.size} imágenes · ${made} nuevas · ${removed} borradas · ${failed} con error`);
  return map;
}
module.exports = { writeOgImages };
