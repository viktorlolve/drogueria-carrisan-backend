// src/controllers/staff.proveedores.controller.js
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { supabase } from '../config/supabase.js';
import importarProveedor from '../services/proveedores/importarProveedor.js';
import { claveFilaRevolab } from '../services/proveedores/revolabParser.js';
import { alPublicarPrecio } from './alertasDisponibilidad.controller.js';
import PROVEEDORES from '../config/proveedores.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const locks = new Set();
const DIAS_VIEJO = 60;

function diasDesde(fecha) {
  if (!fecha) return null;
  const diff = Date.now() - new Date(fecha).getTime();
  return Math.floor(diff / (1000 * 60 * 60 * 24));
}

export async function getResumen(req, res) {
  try {
    const proveedores = ['cobeca', 'drovencentro', 'med-importados', 'bioglass', 'bc-group', 'revolab'];
    const resumen = [];
    for (const prov of proveedores) {
      const { data: ultima } = await supabase
        .from('subidas_proveedor')
        .select('id, archivo, created_at, staff_id')
        .eq('proveedor', prov)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const { count: sinEnlazar } = await supabase
        .from('subidas_sin_enlazar')
        .select('*', { count: 'exact', head: true })
        .eq('subida_id', ultima?.id || '00000000-0000-0000-0000-000000000000');
      // precios viejos para este proveedor (según costo_usd > 0)
      const { data: viejosRows } = await supabase
        .from('producto_costos')
        .select('producto_id')
        .eq('proveedor', prov)
        .lt('fecha', new Date(Date.now() - DIAS_VIEJO * 86400000).toISOString());
      const viejosSet = new Set((viejosRows || []).map(r => r.producto_id));
      resumen.push({
        proveedor: prov,
        nombre: PROVEEDORES[prov]?.nombre || prov,
        ultimaSubida: ultima ? { fecha: ultima.created_at, archivo: ultima.archivo, dias: diasDesde(ultima.created_at) } : null,
        sinEnlazar: ultima ? sinEnlazar || 0 : 0,
        preciosViejos: viejosSet.size,
      });
    }
    // sin proveedor
    const { data: conCosto } = await supabase.from('producto_costos').select('producto_id');
    const conCostoSet = new Set((conCosto || []).map(r => r.producto_id));
    const { data: activos } = await supabase.from('productos').select('id').eq('activo', true);
    const sinProveedor = (activos || []).filter(p => !conCostoSet.has(p.id)).length;
    res.json({ proveedores: resumen, totales: { sinProveedor, preciosViejosTotal: resumen.reduce((a,b)=>a+(b.preciosViejos||0),0), sinEnlazarTotal: resumen.reduce((a,b)=>a+(b.sinEnlazar||0),0) } });
  } catch (e) {
    console.error('getResumen', e);
    res.status(500).json({ mensaje: 'Error al obtener resumen' });
  }
}

export async function importar(req, res) {
  const { proveedor } = req.params;
  if (locks.has(proveedor)) return res.status(409).json({ mensaje: 'Ya hay una subida en curso para este proveedor' });
  try {
    if (!req.file?.buffer) return res.status(400).json({ mensaje: 'No se recibió archivo' });
    locks.add(proveedor);
    const start = Date.now();
    const resultado = await importarProveedor({ buffer: req.file.buffer, nombre: req.file.originalname, proveedor });
    // Guardar subida
    const { data: subida, error: errSubida } = await supabase
      .from('subidas_proveedor')
      .insert({
        proveedor,
        staff_id: req.staff?.id || null,
        archivo: req.file.originalname,
        filas_leidas: resultado.resumen.total,
        actualizados: resultado.resumen.actualizados,
        subieron: resultado.resumen.subieron || 0,
        bajaron: resultado.resumen.bajaron || 0,
        iguales: resultado.resumen.iguales || 0,
        puestos_en_cero: resultado.resumen.puestosEnCero || 0,
        sin_enlazar: resultado.resumen.sin_enlazar || 0,
        sin_match: Math.max(0, (resultado.resumen.sinMatch || 0) - (resultado.resumen.sin_enlazar || 0)),
        duracion_ms: Date.now() - start,
      })
      .select()
      .single();
    if (!errSubida && subida?.id) {
      if (proveedor === 'revolab') {
        // REVOLAB: no borrado masivo de pendientes. Dedupe por (proveedor, clave):
        // conservar pendientes previos, actualizar los que ya existían (costo/desc)
        // e insertar solo los nuevos. Las filas que ahora están mapeadas (enlazadas
        // manualmente entre subidas) se retiran de pendientes.
        const { data: subidasRevolab } = await supabase
          .from('subidas_proveedor')
          .select('id')
          .eq('proveedor', 'revolab');
        const subidaIds = (subidasRevolab || []).map(s => s.id);

        const clavesExistentes = new Set();
        if (subidaIds.length) {
          const { data: filasExistentes } = await supabase
            .from('subidas_sin_enlazar')
            .select('clave')
            .in('subida_id', subidaIds)
            .not('clave', 'is', null);
          if (filasExistentes) filasExistentes.forEach((f) => clavesExistentes.add(f.clave));
        }

        // Retirar pendientes que ya tienen mapeo manual (enlazadas entre subidas)
        const clavesMapeadas = new Set();
        for (const fila of resultado.filas || []) {
          if (fila.estado === 'matched' && fila.clave) clavesMapeadas.add(fila.clave);
        }
        if (clavesMapeadas.size && subidaIds.length) {
          await supabase
            .from('subidas_sin_enlazar')
            .delete()
            .in('subida_id', subidaIds)
            .in('clave', [...clavesMapeadas]);
        }

        const rowsInsert = [];
        const rowsUpdate = [];
        for (const s of resultado.sinEnlazar || []) {
          if (!s.clave) continue;
          if (clavesExistentes.has(s.clave)) rowsUpdate.push(s);
          else rowsInsert.push(s);
        }
        if (rowsInsert.length) {
          const rows = rowsInsert.map((s) => ({
            subida_id: subida.id,
            descripcion: s.descripcion,
            laboratorio: s.laboratorio,
            costo_usd: s.costo_usd,
            pack: s.pack,
            clave: s.clave,
          }));
          await supabase.from('subidas_sin_enlazar').insert(rows);
        }
        for (const s of rowsUpdate) {
          const { data: fila } = await supabase
            .from('subidas_sin_enlazar')
            .select('id')
            .eq('clave', s.clave)
            .in('subida_id', subidaIds)
            .maybeSingle();
          if (fila) {
            await supabase
              .from('subidas_sin_enlazar')
              .update({ descripcion: s.descripcion, laboratorio: s.laboratorio, costo_usd: s.costo_usd, pack: s.pack })
              .eq('id', fila.id);
          }
        }
      } else {
        // Borrar sin-enlazar previos de este proveedor (otros proveedores: reemplazo total)
        const { data: prevs } = await supabase.from('subidas_proveedor').select('id').eq('proveedor', proveedor).neq('id', subida.id);
        if (prevs?.length) {
          await supabase.from('subidas_sin_enlazar').delete().in('subida_id', prevs.map((p) => p.id));
        }
        // Insertar nuevos
        if (resultado.sinEnlazar?.length) {
          const rows = resultado.sinEnlazar.map((s) => ({
            subida_id: subida.id,
            descripcion: s.descripcion,
            laboratorio: s.laboratorio,
            costo_usd: s.costo_usd,
            pack: s.pack,
          }));
          await supabase.from('subidas_sin_enlazar').insert(rows);
        }
      }
    }
    // Publicar productos que pasaron de sin precio a con precio
    if (resultado.productosPublicados?.length) {
      for (const p of resultado.productosPublicados) {
        alPublicarPrecio(p).catch(()=>{});
      }
    }
    res.json({ ...resultado.resumen, subida_id: subida?.id, duracion_ms: Date.now() - start });
  } catch (e) {
    console.error('importar proveedor', e);
    res.status(e.status || 500).json({ mensaje: e.message || 'Error al importar' });
  } finally {
    locks.delete(proveedor);
  }
}

export async function getSubidas(req, res) {
  try {
    const { proveedor, limite = 20 } = req.query;
    let q = supabase.from('subidas_proveedor').select('*').order('created_at', { ascending: false }).limit(Number(limite));
    if (proveedor) q = q.eq('proveedor', proveedor);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ subidas: data || [] });
  } catch (e) {
    res.status(500).json({ mensaje: 'Error al obtener subidas' });
  }
}

export async function getPendientes(req, res) {
  try {
    const { tipo = 'sin_enlazar', proveedor, buscar = '', pagina = 1 } = req.query;
    const porPagina = 50;
    const desde = (Number(pagina)-1)*porPagina;
    if (tipo === 'sin_enlazar') {
      // última subida por proveedor o todas
      let subidasQ = supabase.from('subidas_proveedor').select('id, proveedor, created_at').order('created_at', { ascending: false });
      if (proveedor) subidasQ = subidasQ.eq('proveedor', proveedor);
      const { data: subidas } = await subidasQ;
      // tomar última por proveedor si no se filtra proveedor
      const ultimas = [];
      const vistos = new Set();
      for (const s of subidas || []) {
        if (proveedor) { ultimas.push(s.id); break; }
        if (!vistos.has(s.proveedor)) { vistos.add(s.proveedor); ultimas.push(s.id); }
      }
      if (ultimas.length === 0) return res.json({ filas: [], total: 0, totales_por_tipo: {} });
      let q = supabase.from('subidas_sin_enlazar').select('*, subidas_proveedor(proveedor, created_at, archivo)', { count: 'exact' }).in('subida_id', ultimas).range(desde, desde+porPagina-1);
      if (buscar) q = q.ilike('descripcion', `%${buscar}%`);
      const { data, count, error } = await q;
      if (error) throw error;
      res.json({ filas: data || [], total: count || 0 });
      return;
    }
    if (tipo === 'sin_proveedor') {
      const { data: conCosto } = await supabase.from('producto_costos').select('producto_id');
      const conCostoSet = new Set((conCosto || []).map(r => r.producto_id));
      let q = supabase.from('productos').select('id, nombre_comercial, laboratorio, precio_usd, sku').eq('activo', true);
      if (buscar) q = q.ilike('nombre_comercial', `%${buscar}%`);
      const { data } = await q;
      const filasSinProveedor = (data || []).filter(p => !conCostoSet.has(p.id));
      const total = filasSinProveedor.length;
      const filas = filasSinProveedor.slice(desde, desde + porPagina);
      res.json({ filas, total });
      return;
    }
    if (tipo === 'precios_viejos') {
      const corte = new Date(Date.now() - DIAS_VIEJO * 86400000).toISOString();
      let q = supabase.from('producto_costos').select('producto_id, proveedor, costo_usd, fecha', { count: 'exact' }).lt('fecha', corte).range(desde, desde+porPagina-1);
      if (proveedor) q = q.eq('proveedor', proveedor);
      const { data, count } = await q;
      const ids = (data||[]).map(r=>r.producto_id);
      const { data: prods } = ids.length ? await supabase.from('productos').select('id, nombre_comercial, laboratorio, precio_usd').in('id', ids) : { data: [] };
      const map = Object.fromEntries((prods||[]).map(p=>[p.id,p]));
      const filas = (data||[]).map(r=>({ ...r, producto: map[r.producto_id], dias: diasDesde(r.fecha) }));
      if (buscar) {
        const b = buscar.toLowerCase();
        const filtradas = filas.filter(f=> (f.producto?.nombre_comercial||'').toLowerCase().includes(b));
        res.json({ filas: filtradas, total: filtradas.length });
        return;
      }
      res.json({ filas, total: count || 0 });
      return;
    }
    res.json({ filas: [], total: 0 });
  } catch (e) {
    console.error('getPendientes', e);
    res.status(500).json({ mensaje: 'Error al obtener pendientes' });
  }
}

export async function getPendientesCsv(req, res) {
  try {
    const { tipo = 'sin_enlazar', proveedor, buscar = '' } = req.query;
    let filas = [];
    let header = '';

    if (tipo === 'sin_enlazar') {
      let subidasQ = supabase.from('subidas_proveedor').select('id, proveedor, created_at').order('created_at', { ascending: false });
      if (proveedor) subidasQ = subidasQ.eq('proveedor', proveedor);
      const { data: subidas } = await subidasQ;
      const ultimas = [];
      const vistos = new Set();
      for (const s of subidas || []) {
        if (proveedor) { ultimas.push(s.id); break; }
        if (!vistos.has(s.proveedor)) { vistos.add(s.proveedor); ultimas.push(s.id); }
      }
      if (ultimas.length > 0) {
        let q = supabase.from('subidas_sin_enlazar').select('*, subidas_proveedor(proveedor, created_at, archivo)').in('subida_id', ultimas);
        if (buscar) q = q.ilike('descripcion', `%${buscar}%`);
        const { data } = await q;
        filas = (data || []).map(f => ({
          proveedor: f.subidas_proveedor?.proveedor || '-',
          archivo: f.subidas_proveedor?.archivo || '-',
          descripcion: f.descripcion || '',
          laboratorio: f.laboratorio || '',
          costo_usd: f.costo_usd != null ? f.costo_usd : '',
          pack: f.pack != null ? f.pack : '',
        }));
      }
      header = 'proveedor,archivo,descripcion,laboratorio,costo_usd,pack';
    } else if (tipo === 'sin_proveedor') {
      const { data: conCosto } = await supabase.from('producto_costos').select('producto_id');
      const conCostoSet = new Set((conCosto || []).map(r => r.producto_id));
      let q = supabase.from('productos').select('id, nombre_comercial, laboratorio, precio_usd, sku').eq('activo', true);
      if (buscar) q = q.ilike('nombre_comercial', `%${buscar}%`);
      const { data } = await q;
      filas = (data || [])
        .filter(p => !conCostoSet.has(p.id))
        .map(p => ({
          producto_id: p.id,
          nombre_comercial: p.nombre_comercial || '',
          laboratorio: p.laboratorio || '',
          precio_usd: p.precio_usd != null ? p.precio_usd : '',
          sku: p.sku || '',
        }));
      header = 'producto_id,nombre_comercial,laboratorio,precio_usd,sku';
    } else if (tipo === 'precios_viejos') {
      const corte = new Date(Date.now() - DIAS_VIEJO * 86400000).toISOString();
      let q = supabase.from('producto_costos').select('producto_id, proveedor, costo_usd, fecha').lt('fecha', corte);
      if (proveedor) q = q.eq('proveedor', proveedor);
      const { data } = await q;
      const ids = (data || []).map(r => r.producto_id);
      const { data: prods } = ids.length ? await supabase.from('productos').select('id, nombre_comercial, laboratorio, precio_usd').in('id', ids) : { data: [] };
      const map = Object.fromEntries((prods || []).map(p => [p.id, p]));
      filas = (data || []).map(r => ({
        producto_id: r.producto_id,
        nombre_comercial: map[r.producto_id]?.nombre_comercial || '',
        laboratorio: map[r.producto_id]?.laboratorio || '',
        proveedor: r.proveedor,
        costo_usd: r.costo_usd != null ? r.costo_usd : '',
        fecha: r.fecha || '',
        dias: diasDesde(r.fecha),
      }));
      header = 'producto_id,nombre_comercial,laboratorio,proveedor,costo_usd,fecha,dias';
    }

    function esc(v) {
      const s = String(v ?? '');
      if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    }
    const lineas = [header, ...filas.map(f => Object.values(f).map(esc).join(','))];
    const csv = lineas.join('\n') + '\n';

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="pendientes-${tipo}.csv"`);
    res.send(csv);
  } catch (e) {
    console.error('getPendientesCsv', e);
    res.status(500).json({ mensaje: 'Error al generar CSV' });
  }
}

export async function costoManual(req, res) {
  try {
    const { producto_id, costo_usd } = req.body;
    if (!producto_id || costo_usd == null || Number(costo_usd) < 0) return res.status(400).json({ mensaje: 'Datos inválidos' });
    const { error } = await supabase.from('producto_costos').upsert({
      proveedor: 'manual',
      producto_id: Number(producto_id),
      costo_usd: Number(costo_usd),
      fecha: new Date().toISOString(),
    }, { onConflict: 'proveedor,producto_id' });
    if (error) throw error;
    // recalcular
    const { data: mins } = await supabase.from('producto_costos').select('costo_usd').eq('producto_id', Number(producto_id)).gt('costo_usd', 0);
    const minc = mins && mins.length ? Math.min(...mins.map(m=>Number(m.costo_usd))) : null;
    if (minc != null && minc > 0) {
      const precio = Math.round((minc / 0.6) * 100) / 100;
      const { data: prod } = await supabase.from('productos').update({ costo_usd: minc, precio_usd: precio, disponible: precio > 0, updated_at: new Date().toISOString() }).eq('id', Number(producto_id)).select('id, nombre_comercial').single();
      if (prod) await alPublicarPrecio(prod).catch(() => {});
    } else {
      const { data: prod } = await supabase.from('productos').update({ costo_usd: null, updated_at: new Date().toISOString() }).eq('id', Number(producto_id)).select('id, nombre_comercial').single();
      // si se quita el costo, el producto puede quedar sin precio; alPublicarPrecio solo se llama al publicar, no al quitar
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('costoManual', e);
    res.status(500).json({ mensaje: 'Error al asignar costo' });
  }
}

/**
 * POST /staff/proveedores/enlazar
 * Body: { proveedor, producto_id, costo_usd, fila_id?, descripcion? }
 * Enlaza una fila sin-enlazar de una subida de proveedor con un producto del
 * catálogo: guarda el costo en producto_costos, recalcula costo/precio del
 * producto (MIN entre proveedores) y publica si es la primera vez que tiene precio.
 * `fila_id` es el id de subidas_sin_enlazar: se borra SOLO esa fila. Un `subida_id`
 * que envíe un cliente viejo se ignora a propósito (antes borraba TODAS las filas
 * pendientes de la subida).
 */
export async function enlazarProducto(req, res) {
  try {
    const { proveedor, producto_id, costo_usd, fila_id, descripcion } = req.body;
    if (!proveedor || !PROVEEDORES[proveedor]) return res.status(400).json({ mensaje: 'Proveedor inválido' });
    if (!producto_id) return res.status(400).json({ mensaje: 'producto_id es requerido' });
    if (costo_usd == null || Number(costo_usd) < 0) return res.status(400).json({ mensaje: 'costo_usd inválido' });

    const pid = Number(producto_id);
    const costo = Number(costo_usd);

    // 1. Guardar/actualizar costo por proveedor
    const { error } = await supabase.from('producto_costos').upsert({
      proveedor,
      producto_id: pid,
      costo_usd: costo,
      fecha: new Date().toISOString(),
    }, { onConflict: 'proveedor,producto_id' });
    if (error) throw error;

    // 2. Recalcular costo_usd (MIN > 0) + precio_usd = costo/0.6 + disponible
    await recalcularCostoProducto(pid);

    // 3. REVOLAB: persistir mapeo (proveedor, clave) -> producto_id antes de borrar
    //    la fila pendiente, para que re-uploads futuros recuperen el producto_id
    //    sin pasar por enlazado automático. La clave se deriva de descripcion+pack.
    let claveRevolab = null;
    if (proveedor === 'revolab' && fila_id) {
      const { data: fila } = await supabase
        .from('subidas_sin_enlazar')
        .select('descripcion, pack')
        .eq('id', fila_id)
        .maybeSingle();
      if (fila) {
        claveRevolab = claveFilaRevolab({ descripcion: fila.descripcion || '', pack: fila.pack || null });
        await supabase.from('subidas_enlaces_proveedor').upsert({
          proveedor: 'revolab',
          clave: claveRevolab,
          producto_id: pid,
          enlazado_por_staff_id: req.staff?.id || null,
        }, { onConflict: 'proveedor,clave' });
      }
    }

    // 4. Marcar como enlazado: borrar SOLO la fila elegida de subidas_sin_enlazar.
    // Ojo: borrar por subida_id sacaba todas las pendientes de esa subida de una vez.
    if (fila_id) {
      const { error: errorFila } = await supabase
        .from('subidas_sin_enlazar')
        .delete()
        .eq('id', fila_id);
      if (errorFila) throw errorFila;
    }

    res.json({ ok: true, proveedor, producto_id: pid, costo_usd: costo, clave: claveRevolab || undefined });
  } catch (e) {
    console.error('enlazarProducto', e);
    res.status(500).json({ mensaje: 'Error al enlazar producto' });
  }
}

/**
 * Recalcula costo_usd (MIN de costo_usd > 0 entre proveedores), precio_usd =
 * costo/0.6 y disponible para un producto. Si pasa de sin-precio a con-precio,
 * dispara alPublicarPrecio para notificar "Ya llegó" y resolver requerimientos.
 */
async function recalcularCostoProducto(productoId) {
  const { data: costos } = await supabase
    .from('producto_costos')
    .select('costo_usd')
    .eq('producto_id', productoId)
    .gt('costo_usd', 0);
  const minc = costos && costos.length ? Math.min(...costos.map(c => Number(c.costo_usd))) : null;

  if (minc != null && minc > 0) {
    const precio = Math.round((minc / 0.6) * 100) / 100;
    const { data: prod } = await supabase
      .from('productos')
      .update({ costo_usd: minc, precio_usd: precio, disponible: true, updated_at: new Date().toISOString() })
      .eq('id', productoId)
      .select('id, nombre_comercial')
      .single();
    if (prod) await alPublicarPrecio(prod).catch(() => {});
  } else {
    await supabase.from('productos').update({ costo_usd: null, updated_at: new Date().toISOString() }).eq('id', productoId);
  }
}
