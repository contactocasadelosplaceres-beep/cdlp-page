/* Repara la etiqueta "Nuevo": el panel le ponía la fecha de HOY (createdAt) a cualquier producto
   viejo que no tenía fecha en cuanto se editaba, y la tienda lo mostraba como "Nuevo" 14 días.

   Cómo distingue un alta real de una fecha falsa: revisa el historial de git de catalogo.json
   (se publica desde el 11 de octubre de 2026). Si el producto ya aparecía en el catálogo ANTES
   del día que dice su createdAt, ese createdAt es falso (se puso al editar) y se borra, dejando
   el producto como estaba antes: sin fecha = no es "Nuevo". Las altas reales no se tocan.

   Variables: FIREBASE_SERVICE_ACCOUNT, DRY_RUN (1 = solo reporte, por defecto), BACKUP_DIR. */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const env = process.env;
const DRY_RUN = env.DRY_RUN !== '0';
const BACKUP_DIR = env.BACKUP_DIR || path.join(__dirname, 'respaldo-fechas');
const REPO = path.join(__dirname, '..', '..');

function firstSeen(){
  const git = (...a) => execFileSync('git', a, { cwd: REPO, maxBuffer: 1 << 28 }).toString();
  const commits = git('log', '--reverse', '--format=%H %cI', '--', 'catalogo.json').trim().split('\n').filter(Boolean);
  const seen = {};
  for(const line of commits){
    const [h, t] = line.split(' ');
    let d; try{ d = JSON.parse(git('show', `${h}:catalogo.json`)); }catch(e){ continue; }
    const arr = Array.isArray(d) ? d : (d.products || []);
    arr.forEach(p => { if(p && p.id && !seen[p.id]) seen[p.id] = t; });
  }
  return { seen, commits: commits.length };
}

(async () => {
  if(!env.FIREBASE_SERVICE_ACCOUNT){ console.error('Falta el secreto FIREBASE_SERVICE_ACCOUNT.'); process.exit(1); }
  const admin = require('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore();
  const { seen, commits } = firstSeen();
  console.log(`Historial del catálogo: ${commits} versiones, ${Object.keys(seen).length} productos vistos.`);
  if(commits < 2){ console.error('No hay historial de catalogo.json (¿checkout sin fetch-depth: 0?). No se cambia nada.'); process.exit(1); }

  const snap = await db.collection('products').get();
  const fake = [];
  snap.forEach(d => {
    const ca = d.data().createdAt; const fs0 = seen[d.id];
    if(ca && fs0 && String(fs0).slice(0, 10) < String(ca).slice(0, 10)) fake.push({ id: d.id, name: d.data().name || '', createdAt: ca, enCatalogoDesde: fs0 });
  });
  console.log(`\nFechas falsas encontradas: ${fake.length} de ${snap.size} productos.`);
  fake.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .forEach(f => console.log(`  ${String(f.createdAt).slice(0,10)} (ya estaba desde ${String(f.enCatalogoDesde).slice(0,10)})  ${f.name}`));

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUP_DIR, 'fechas-falsas.json'), JSON.stringify(fake, null, 1));
  if(DRY_RUN){ console.log('\nDRY_RUN=1: no se cambió nada. Corre de nuevo con dry_run = 0 para aplicar.'); return; }

  let done = 0;
  for(const f of fake){
    const ref = db.collection('products').doc(f.id);
    await db.runTransaction(async tx => {
      const cur = await tx.get(ref);
      if(!cur.exists || cur.data().createdAt !== f.createdAt) return; // alguien lo cambió mientras tanto
      tx.update(ref, { createdAt: admin.firestore.FieldValue.delete(), updatedAt: new Date().toISOString() });
      done++;
    });
  }
  console.log(`\nListo: ${done} productos ya no se marcan como "Nuevo". El catálogo se actualiza en la siguiente publicación.`);
})().catch(e => { console.error(e); process.exit(1); });
