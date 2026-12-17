/* Correcciones puntuales leídas de cambios.json:
   - borrarProductos: [{id, nombre}] borra el producto (solo si el nombre coincide), su costo privado y sus movimientos.
   - borrarProveedores: [nombre] borra el proveedor y lo quita de los costos que lo usan.
   - costos: [{id, nombre, costo}] cambia el costo (productCosts) y lo anota en su historial.
   - productos: [{id, nombre, set:{...}}] cambia campos del producto (desc, images, name...).
   Variables: FIREBASE_SERVICE_ACCOUNT, DRY_RUN (1 = solo reporte, por defecto). */
const fs = require('fs'), path = require('path');
const env = process.env, DRY_RUN = env.DRY_RUN !== '0';
const C = JSON.parse(fs.readFileSync(path.join(__dirname, 'cambios.json'), 'utf8'));
const BY = 'Corrección (Acción de GitHub)';
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
async function run({ db, FieldValue }){
  const now = new Date().toISOString(); const ops = []; const log = [];
  if(C.revisar){
    // Revisión de solo lectura: imprime solo los problemas encontrados (sin costos ni datos privados).
    const [ps, cs] = await Promise.all(['products','productCosts'].map(c=>db.collection(c).get()));
    const costs = new Map(cs.docs.map(d=>[d.id, d.data()]));
    const root = path.join(__dirname, '..', '..');
    const exists = p => { try{ return fs.statSync(path.join(root, p)).isFile(); }catch(e){ return false; } };
    const names = new Map(); let nProb = 0, nTot = 0;
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    for(const d of ps.docs){
      const p = d.data(); if(p.deletedAt || p.archived) continue; nTot++;
      const k = norm(p.name); names.set(k, [...(names.get(k)||[]), p.name]);
      const pr = []; const imgs = Array.isArray(p.images) ? p.images : [];
      const urlImgs = imgs.filter(u => typeof u==='string' && /^https?:/.test(u));
      const loc = imgs.filter(u => typeof u==='string' && !/^https?:/.test(u));
      const falt = loc.filter(u => !exists(u)); const faltT = loc.filter(u => exists(u) && !exists(u.replace('img/p/','img/p/t/')));
      if(!imgs.length) pr.push('sin fotos');
      if(falt.length) pr.push(`${falt.length} foto(s) que no existen`);
      if(faltT.length) pr.push(`${faltT.length} miniatura(s) faltante(s)`);
      if(imgs.some(u => typeof u!=='string' || !u.trim())) pr.push('foto vacía en la lista');
      if(new Set(imgs).size !== imgs.length) pr.push('foto repetida');
      if(urlImgs.length) pr.push(`${urlImgs.length} foto(s) externas`);
      if(/\s[-–—]\s|–|—/.test(p.name||'')) pr.push('guion en el nombre');
      if(emoji.test(p.name||'') || emoji.test(p.desc||'')) pr.push('emoji');
      const price = Number(p.price); if(!(price > 0)) pr.push('sin precio');
      const c = costs.get(d.id); const cost = c ? Number(c.cost) : 0;
      if(!(cost > 0)) pr.push('sin costo');
      else if(price > 0){ const m = (price-cost)/price; if(m < 0) pr.push('precio menor al costo'); else if(m < 0.25) pr.push(`margen bajo ${Math.round(m*100)}%`);
        const t = m>=0.6?3:m>=0.45?2:m>=0.3?1:0; if(p.mgTier !== t) pr.push('nivel de margen desactualizado'); }
      if(Number(p.promoPrice) > 0 && Number(p.promoPrice) >= price) pr.push('precio de oferta mayor o igual al normal');
      if(!(Array.isArray(p.categories) && p.categories.length) && !p.cat) pr.push('sin categoría');
      if(!(Array.isArray(p.needs) && p.needs.length)) pr.push('sin "para quién"');
      if(!(p.desc||'').trim()) pr.push('sin descripción'); else if((p.desc||'').trim().length < 60) pr.push('descripción muy corta');
      if(Number(p.stock) < 0) pr.push('existencias negativas');
      if(!p.sku) pr.push('sin SKU');
      if(pr.length){ nProb++; console.log(`REV ${p.hidden ? '[oculto] ' : ''}${p.name} (${p.sku||d.id}): ${pr.join('; ')}`); }
    }
    for(const [k, arr] of names) if(arr.length > 1) console.log(`REV nombre repetido: ${arr[0]} (${arr.length} veces)`);
    const skus = new Map(); ps.docs.forEach(d=>{ const s = d.data().sku; if(s && !d.data().deletedAt) skus.set(s, (skus.get(s)||0)+1); });
    for(const [s, n] of skus) if(n > 1) console.log(`REV SKU repetido: ${s} (${n} productos)`);
    console.log(`REV RESUMEN: ${nTot} productos, ${nProb} con algo que revisar`);
  }
  if(C.recalcMg){
    const [ps, cs] = await Promise.all(['products','productCosts'].map(c=>db.collection(c).get()));
    const costs = new Map(cs.docs.map(d=>[d.id, Number(d.data().cost)]));
    for(const d of ps.docs){ const p = d.data(); if(p.deletedAt) continue; const pr = Number(p.price), k = costs.get(d.id);
      if(!(pr > 0) || !(k > 0)) continue; const m = (pr-k)/pr; const t = m>=0.6?3:m>=0.45?2:m>=0.3?1:0;
      if(p.mgTier !== t){ log.push(`~ nivel de margen ${p.name}: ${p.mgTier} -> ${t}`); ops.push(w => w.update(d.ref, { mgTier: t, _sync: FieldValue.serverTimestamp() })); } }
  }
  for(const id of C.auditar || []){
    const p = await db.collection('products').doc(id).get(); const k = await db.collection('productCosts').doc(id).get();
    const mv = await db.collection('stockMovements').where('productId','==',id).get();
    const d = p.exists ? p.data() : null; const c = k.exists ? k.data() : null;
    const {desc, images, _sync, ...rest} = d || {};
    console.log('AUDIT '+JSON.stringify({id, existe: p.exists, ...rest, images: (images||[]).length, descIni: (desc||'').slice(0,80), costo: c, movs: mv.docs.map(x=>{const v=x.data(); return {type:v.type, qty:v.qty??v.quantity, date:v.date, note:v.note||v.reason||''};})}));
  }
  const prod = async (id, nombre) => { const s = await db.collection('products').doc(id).get(); if(!s.exists){ log.push(`! ${nombre}: no existe`); return null; } if(norm(s.data().name) !== norm(nombre)){ log.push(`! ${nombre}: el nombre actual es "${s.data().name}", no se toca`); return null; } return s; };
  for(const b of C.borrarProductos || []){
    const s = await prod(b.id, b.nombre); if(!s) continue;
    const mv = await db.collection('stockMovements').where('productId', '==', b.id).get();
    log.push(`- borrar producto ${b.nombre} (+ costo y ${mv.size} movimiento(s))`);
    ops.push(w => { w.delete(s.ref); w.delete(db.collection('productCosts').doc(b.id)); mv.docs.forEach(d => w.delete(d.ref));
      w.set(db.collection('adminAuditLog').doc(), { action: 'borrar_producto', targetType: 'producto', targetName: b.nombre, targetId: b.id, details: b.motivo || 'Duplicado', userEmail: BY, date: now }); });
  }
  if((C.borrarProveedores || []).length){
    const sups = await db.collection('suppliers').get(); const costs = await db.collection('productCosts').get();
    for(const n of C.borrarProveedores){
      const sup = sups.docs.find(d => norm(d.data().name) === norm(n)); if(!sup){ log.push(`! proveedor ${n}: no existe`); continue; }
      const borrados = (C.borrarProductos || []).map(b => b.id);
      const usan = costs.docs.filter(d => d.data().supplierId === sup.id && !borrados.includes(d.id));
      log.push(`- borrar proveedor ${n} (se quita de ${usan.length} costo(s))`);
      ops.push(w => { w.delete(sup.ref); usan.forEach(d => { const h = (d.data().costHistory || []).map(x => x.supplierId === sup.id ? { ...x, supplierId: '', supplierName: '' } : x); w.update(d.ref, { supplierId: '', costHistory: h, _sync: FieldValue.serverTimestamp() }); });
        w.set(db.collection('adminAuditLog').doc(), { action: 'borrar_proveedor', targetType: 'proveedor', targetName: n, targetId: sup.id, details: 'Borrado a petición', userEmail: BY, date: now }); });
    }
  }
  for(const c of C.costos || []){
    const s = await prod(c.id, c.nombre); if(!s) continue;
    const ref = db.collection('productCosts').doc(c.id); const cur = await ref.get(); const old = cur.exists ? cur.data() : {};
    log.push(`~ costo ${c.nombre}: ${old.cost ?? '(sin costo)'} -> ${c.costo}`);
    const tier = (p, k) => { if(!(p > 0) || !(k > 0)) return null; const m = (p - k) / p; return m >= 0.6 ? 3 : m >= 0.45 ? 2 : m >= 0.3 ? 1 : 0; };
    const t = tier(Number(s.data().price), Number(c.costo));
    const sid = c.supplierId || old.supplierId || ''; const sname = c.supplierName || '';
    ops.push(w => { w.set(ref, { cost: c.costo, supplierId: sid, costHistory: [...(old.costHistory || []), { cost: c.costo, date: now, supplierId: sid, supplierName: sname, source: 'correccion', by: BY }], _sync: FieldValue.serverTimestamp() }, { merge: true });
      if(t !== null) w.update(s.ref, { mgTier: t, _sync: FieldValue.serverTimestamp() }); });
  }
  for(const p of C.productos || []){
    const s = await prod(p.id, p.nombre); if(!s) continue;
    log.push(`~ ${p.nombre}: ${Object.keys(p.set).join(', ')}`);
    ops.push(w => w.update(s.ref, { ...p.set, _sync: FieldValue.serverTimestamp() }));
  }
  log.forEach(x => console.log('  ' + x));
  console.log(`::notice::${DRY_RUN ? 'Prueba' : 'Aplicando'}: ${ops.length} cambio(s)`);
  if(DRY_RUN || !ops.length) return;
  const w = db.batch(); ops.forEach(f => f(w)); await w.commit(); console.log('::notice::Listo');
}
module.exports = { run };
if(require.main === module){ (async () => { const admin = require('firebase-admin'); admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) }); await run({ db: admin.firestore(), FieldValue: admin.firestore.FieldValue }); })().catch(e => { console.error(e); process.exit(1); }); }
