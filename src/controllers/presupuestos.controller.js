import { supabase } from '../config/supabase.js';
import { aplicarDescuentoAProducto } from './descuentos.controller.js';

const HORAS_VIGENCIA = 24;

// ---------------------------------------------------------------
// Helper: dado un arreglo de items solicitados, resuelve precio
// final (con descuento vigente aplicado) y disponibilidad actual.
// - Catálogo: { producto_id, cantidad } -> recalcula precio actual.
// - Manual:   { producto_id:null, nombre_manual, precio_usd, cantidad }
//             -> preserva precio congelado (no se recalcula).
// Ignora silenciosamente productos de catálogo que ya no existen.
// ---------------------------------------------------------------
async function resolverItems(itemsSolicitados) {
  const catalogo = [];
  const manuales = [];

  for (const raw of itemsSolicitados || []) {
    const cantidad = Number(raw?.cantidad);
    if (!Number.isFinite(cantidad) || cantidad <= 0) {
      throw new Error('Cantidad inválida en una de las líneas del presupuesto.');
    }

    const productoId = raw?.producto_id == null || raw?.producto_id === '' ? null : Number(raw.producto_id);
    const nombreManual = String(raw?.nombre_manual ?? '').trim();

    if (productoId != null && Number.isFinite(productoId) && productoId > 0) {
      catalogo.push({ producto_id: productoId, cantidad });
      continue;
    }

    if (nombreManual) {
      const precioManual = Number(raw?.precio_usd ?? raw?.precio_unitario ?? raw?.precio_unitario_snapshot);
      if (!Number.isFinite(precioManual) || precioManual <= 0) {
        throw new Error(`El precio manual de "${nombreManual}" debe ser mayor a 0.`);
      }
      manuales.push({
        producto_id: null,
        nombre_manual: nombreManual,
        cantidad,
        precio_usd: precioManual,
      });
      continue;
    }

    throw new Error('Cada línea debe tener un producto de catálogo o un nombre manual.');
  }

  const ids = [...new Set(catalogo.map((i) => i.producto_id))];
  let productos = [];

  if (ids.length > 0) {
    const { data, error } = await supabase
      .from('productos')
      .select('id, nombre_comercial, foto_url, precio_usd, disponible')
      .in('id', ids);

    if (error) throw error;
    productos = data || [];
  }

  const mapaProductos = new Map(productos.map((p) => [p.id, p]));
  const itemsResueltos = [];

  for (const solicitado of catalogo) {
    const prod = mapaProductos.get(solicitado.producto_id);
    if (!prod) continue;

    const productoConDescuento = await aplicarDescuentoAProducto(prod);
    itemsResueltos.push({
      producto_id: prod.id,
      nombre_manual: null,
      nombre_comercial: prod.nombre_comercial,
      foto_url: prod.foto_url,
      cantidad: solicitado.cantidad,
      precio_usd: productoConDescuento.precio_usd,
      disponible: prod.disponible,
      es_manual: false,
    });
  }

  for (const manual of manuales) {
    itemsResueltos.push({
      producto_id: null,
      nombre_manual: manual.nombre_manual,
      nombre_comercial: manual.nombre_manual,
      foto_url: null,
      cantidad: manual.cantidad,
      precio_usd: manual.precio_usd,
      disponible: true,
      es_manual: true,
    });
  }

  return itemsResueltos;
}

// ---------------------------------------------------------------
// Construye y persiste un presupuesto para un usuario.
// items: [{ producto_id, cantidad }]
// ---------------------------------------------------------------
export async function construirPresupuesto(itemsSolicitados, usuarioId, creadoPorStaffId = null) {
  const items = await resolverItems(itemsSolicitados);

  if (items.length === 0) {
    const err = new Error('No hay productos válidos para crear el presupuesto.');
    err.status = 400;
    throw err;
  }

  const total = items.reduce((sum, i) => sum + Number(i.precio_usd) * i.cantidad, 0);

  const fechaCreacion = new Date();
  const fechaExpiracion = new Date(fechaCreacion.getTime() + HORAS_VIGENCIA * 60 * 60 * 1000);

  const payload = {
    usuario_id: usuarioId,
    estado: 'vigente',
    fecha_creacion: fechaCreacion.toISOString(),
    fecha_expiracion: fechaExpiracion.toISOString(),
    total_usd: total,
  };

  if (creadoPorStaffId) {
    payload.creado_por_staff_id = creadoPorStaffId;
  }

  const { data: presupuesto, error: errPresupuesto } = await supabase
    .from('presupuestos')
    .insert([payload])
    .select()
    .single();

  if (errPresupuesto) throw errPresupuesto;

  const filasItems = items.map((i) => ({
    presupuesto_id: presupuesto.id,
    producto_id: i.producto_id,
    nombre_manual: i.nombre_manual ?? null,
    cantidad: i.cantidad,
    precio_unitario_snapshot: i.precio_usd,
  }));

  const { data: itemsInsertados, error: errItems } = await supabase
    .from('presupuesto_items')
    .insert(filasItems)
    .select();

  if (errItems) throw errItems;

  return {
    presupuesto,
    items: itemsInsertados.map((row) => {
      const origen = items.find((i) =>
        i.es_manual
          ? (i.nombre_manual === row.nombre_manual && Number(i.precio_usd) === Number(row.precio_unitario_snapshot) && i.cantidad === row.cantidad)
          : i.producto_id === row.producto_id
      );
      return {
        ...row,
        nombre_comercial: origen?.nombre_comercial || row.nombre_manual || null,
        foto_url: origen?.foto_url || null,
        disponible: origen?.disponible ?? (row.producto_id == null),
        es_manual: row.producto_id == null,
      };
    }),
  };
}

// ---------------------------------------------------------------
// Marca como vencidos los que superaron las 24h (lazy, sin cron)
// ---------------------------------------------------------------
async function marcarVencidosSiCorresponde(usuarioId) {
  const ahora = new Date().toISOString();
  await supabase
    .from('presupuestos')
    .update({ estado: 'vencido' })
    .eq('usuario_id', usuarioId)
    .eq('estado', 'vigente')
    .lt('fecha_expiracion', ahora);
}

export async function listarPresupuestosUsuario(usuarioId) {
  await marcarVencidosSiCorresponde(usuarioId);

  const { data, error } = await supabase
    .from('presupuestos')
    .select('id, numero, estado, fecha_creacion, fecha_expiracion, total_usd, presupuesto_anterior_id, orden_generada_id')
    .eq('usuario_id', usuarioId)
    .order('fecha_creacion', { ascending: false });

  if (error) throw error;
  return data;
}

export async function resolverDetallePresupuesto(presupuestoId) {
  const { data: presupuesto, error: errPresupuesto } = await supabase
    .from('presupuestos')
    .select('id, numero, usuario_id, estado, fecha_creacion, fecha_expiracion, total_usd, presupuesto_anterior_id, orden_generada_id')
    .eq('id', presupuestoId)
    .single();

  if (errPresupuesto) throw errPresupuesto;

  // Marcar vencido si ya pasó la ventana de 24h.
  if (presupuesto.estado === 'vigente' && new Date(presupuesto.fecha_expiracion) < new Date()) {
    await supabase.from('presupuestos').update({ estado: 'vencido' }).eq('id', presupuestoId);
    presupuesto.estado = 'vencido';
  }

  const { data: items, error: errItems } = await supabase
    .from('presupuesto_items')
    .select('id, producto_id, nombre_manual, cantidad, precio_unitario_snapshot, productos(id, nombre_comercial, foto_url, precio_usd, disponible)')
    .eq('presupuesto_id', presupuestoId);

  if (errItems) throw errItems;

  // Mapa de precios del presupuesto anterior (para comparar cambios)
  const preciosAnteriores = new Map();
  if (presupuesto.presupuesto_anterior_id) {
    const { data: itemsAnteriores } = await supabase
      .from('presupuesto_items')
      .select('producto_id, nombre_manual, precio_unitario_snapshot')
      .eq('presupuesto_id', presupuesto.presupuesto_anterior_id);

    for (const anterior of itemsAnteriores || []) {
      const clave = anterior.producto_id != null
        ? `p:${anterior.producto_id}`
        : `m:${String(anterior.nombre_manual || '').trim().toLowerCase()}`;
      if (!preciosAnteriores.has(clave)) {
        preciosAnteriores.set(clave, Number(anterior.precio_unitario_snapshot));
      }
    }
  }

  const itemsEnriquecidos = [];
  for (const item of items) {
    const esManual = item.producto_id == null;
    const productoBase = item.productos || {
      nombre_comercial: item.nombre_manual || 'Ítem manual',
      foto_url: null,
      precio_usd: item.precio_unitario_snapshot,
      disponible: true,
    };

    const productoActual = esManual
      ? {
          ...productoBase,
          precio_usd: Number(item.precio_unitario_snapshot),
          precio_original: Number(item.precio_unitario_snapshot),
          descuento: null,
        }
      : await aplicarDescuentoAProducto(productoBase);

    const claveAnterior = esManual
      ? `m:${String(item.nombre_manual || '').trim().toLowerCase()}`
      : `p:${item.producto_id}`;
    const precioAnterior = preciosAnteriores.has(claveAnterior) ? preciosAnteriores.get(claveAnterior) : null;
    const precioActual = esManual ? Number(item.precio_unitario_snapshot) : productoActual.precio_usd;
    const diferencia = precioAnterior !== null ? precioActual - precioAnterior : null;

    itemsEnriquecidos.push({
      id: item.id,
      producto_id: item.producto_id,
      nombre_manual: item.nombre_manual || null,
      nombre: esManual ? (item.nombre_manual || 'Ítem manual') : (item.productos?.nombre_comercial || 'Producto no disponible'),
      foto_url: esManual ? null : (item.productos?.foto_url || null),
      cantidad: item.cantidad,
      precio_unitario: Number(item.precio_unitario_snapshot),
      precio_actual: precioActual,
      precio_actual_original: productoActual.precio_original ?? precioActual,
      descuento: productoActual.descuento || null,
      disponible: esManual ? true : (item.productos ? item.productos.disponible : false),
      es_manual: esManual,
      subtotal: Number(item.precio_unitario_snapshot) * item.cantidad,
      subtotal_actual: precioActual * item.cantidad,
      precio_anterior: precioAnterior,
      diferencia,
    });
  }

  // Forma plana: { ...presupuesto, items }. Los consumidores (cliente y
  // staff) leen estado/numero/fecha_expiracion al mismo nivel que items.
  return { ...presupuesto, items: itemsEnriquecidos };
}

// ---------------------------------------------------------------
// GET /presupuestos  (usuario autenticado)
// ---------------------------------------------------------------
export async function getPresupuestos(req, res) {
  try {
    const data = await listarPresupuestosUsuario(req.user.id);
    res.json(data);
  } catch (error) {
    console.error('Error en getPresupuestos:', error);
    res.status(500).json({ message: 'Error obteniendo presupuestos' });
  }
}

// ---------------------------------------------------------------
// GET /presupuestos/:id  (usuario autenticado, solo los suyos)
// ---------------------------------------------------------------
export async function getPresupuestoDetalle(req, res) {
  const { id } = req.params;

  try {
    const detalle = await resolverDetallePresupuesto(id);

    if (detalle.usuario_id !== req.user.id) {
      return res.status(403).json({ message: 'No tienes permiso para ver este presupuesto.' });
    }

    return res.json(detalle);
  } catch (error) {
    if (error?.code === 'PGRST116') {
      return res.status(404).json({ message: 'Presupuesto no encontrado' });
    }
    console.error('Error en getPresupuestoDetalle:', error);
    return res.status(500).json({ message: 'Error obteniendo el presupuesto' });
  }
}

// ---------------------------------------------------------------
// POST /presupuestos  (usuario autenticado)
// Body: { items: [{ producto_id, cantidad }] }
// ---------------------------------------------------------------
export async function createPresupuesto(req, res) {
  const { items } = req.body;

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'Debes enviar al menos un producto.' });
  }

  try {
    const { presupuesto, items: itemsCreados } = await construirPresupuesto(items, req.user.id);
    // Forma plana (misma que GET /presupuestos/:id): el frontend lee
    // data.numero / data.id al mismo nivel.
    return res.status(201).json({ ...presupuesto, items: itemsCreados });
  } catch (error) {
    console.error('Error en createPresupuesto:', error);
    return res.status(error.status || 500).json({ message: error.message || 'Error creando el presupuesto' });
  }
}

// ---------------------------------------------------------------
// POST /presupuestos/:id/recotizar  (usuario autenticado, solo los suyos)
// Toma los items del presupuesto original y genera uno nuevo con precios actuales.
// ---------------------------------------------------------------
export async function recotizarPresupuestoPorId(presupuestoId, usuarioIdOrStaffId = null, opciones = {}) {
  const creadoPorStaffId =
    opciones?.creado_por_staff_id ??
    (usuarioIdOrStaffId && typeof usuarioIdOrStaffId === 'object'
      ? (usuarioIdOrStaffId.creado_por_staff_id ?? null)
      : null);

  const { data: original, error: errOriginal } = await supabase
    .from('presupuestos')
    .select('id, usuario_id, estado')
    .eq('id', presupuestoId)
    .single();

  if (errOriginal) throw errOriginal;

  const { data: itemsOriginales, error: errItems } = await supabase
    .from('presupuesto_items')
    .select('producto_id, nombre_manual, cantidad, precio_unitario_snapshot')
    .eq('presupuesto_id', presupuestoId);

  if (errItems) throw errItems;

  if (!itemsOriginales || itemsOriginales.length === 0) {
    const err = new Error('El presupuesto original no tiene productos.');
    err.status = 400;
    throw err;
  }

  const itemsResueltos = await resolverItems(
    itemsOriginales.map((i) => (
      i.producto_id == null
        ? {
            producto_id: null,
            nombre_manual: i.nombre_manual,
            cantidad: i.cantidad,
            precio_usd: Number(i.precio_unitario_snapshot),
          }
        : { producto_id: i.producto_id, cantidad: i.cantidad }
    ))
  );

  if (itemsResueltos.length === 0) {
    const err = new Error('Ninguno de los productos del presupuesto original sigue disponible.');
    err.status = 400;
    throw err;
  }

  const total = itemsResueltos.reduce((sum, i) => sum + Number(i.precio_usd) * i.cantidad, 0);
  const fechaCreacion = new Date();
  const fechaExpiracion = new Date(fechaCreacion.getTime() + HORAS_VIGENCIA * 60 * 60 * 1000);

  const payload = {
    usuario_id: original.usuario_id,
    estado: 'vigente',
    fecha_creacion: fechaCreacion.toISOString(),
    fecha_expiracion: fechaExpiracion.toISOString(),
    total_usd: total,
    presupuesto_anterior_id: original.id,
  };

  if (creadoPorStaffId) {
    payload.creado_por_staff_id = creadoPorStaffId;
  }

  const { data: nuevo, error: errNuevo } = await supabase
    .from('presupuestos')
    .insert([payload])
    .select()
    .single();

  if (errNuevo) throw errNuevo;

  const filas = itemsResueltos.map((i) => ({
    presupuesto_id: nuevo.id,
    producto_id: i.producto_id,
    nombre_manual: i.nombre_manual ?? null,
    cantidad: i.cantidad,
    precio_unitario_snapshot: i.precio_usd,
  }));

  const { error: errInsert } = await supabase.from('presupuesto_items').insert(filas);
  if (errInsert) throw errInsert;

  return nuevo;
}

export async function recotizarPresupuesto(req, res) {
  const { id } = req.params;

  try {
    const { data: original, error: errOriginal } = await supabase
      .from('presupuestos')
      .select('id, usuario_id')
      .eq('id', id)
      .single();

    if (errOriginal || !original) {
      return res.status(404).json({ message: 'Presupuesto no encontrado.' });
    }

    if (original.usuario_id !== req.user.id) {
      return res.status(403).json({ message: 'No tienes permiso para recotizar este presupuesto.' });
    }

    const nuevo = await recotizarPresupuestoPorId(id);
    return res.status(201).json(nuevo);
  } catch (error) {
    console.error('Error en recotizarPresupuesto:', error);
    return res.status(error.status || 500).json({ message: error.message || 'Error recotizando el presupuesto' });
  }
}

export async function actualizarItemsPresupuestoPorId(presupuestoId, itemsSolicitados) {
  const { data: presupuesto, error: errPresupuesto } = await supabase
    .from('presupuestos')
    .select('id, usuario_id, estado, fecha_expiracion, orden_generada_id')
    .eq('id', presupuestoId)
    .single();

  if (errPresupuesto || !presupuesto) {
    const err = new Error('Presupuesto no encontrado.');
    err.status = 404;
    throw err;
  }

  if (presupuesto.orden_generada_id || presupuesto.estado === 'convertido') {
    const err = new Error('No se puede editar un presupuesto ya convertido en pedido.');
    err.status = 409;
    throw err;
  }

  if (presupuesto.estado === 'vencido' || new Date(presupuesto.fecha_expiracion) < new Date()) {
    const err = new Error('El presupuesto está vencido. Duplica o recotiza para generar una nueva versión.');
    err.status = 409;
    throw err;
  }

  const items = await resolverItems(itemsSolicitados);
  if (items.length === 0) {
    const err = new Error('No hay líneas válidas para actualizar el presupuesto.');
    err.status = 400;
    throw err;
  }

  const total = items.reduce((sum, i) => sum + Number(i.precio_usd) * i.cantidad, 0);

  const { error: errDelete } = await supabase
    .from('presupuesto_items')
    .delete()
    .eq('presupuesto_id', presupuestoId);

  if (errDelete) throw errDelete;

  const filas = items.map((i) => ({
    presupuesto_id: presupuestoId,
    producto_id: i.producto_id,
    nombre_manual: i.nombre_manual ?? null,
    cantidad: i.cantidad,
    precio_unitario_snapshot: i.precio_usd,
  }));

  const { error: errInsert } = await supabase.from('presupuesto_items').insert(filas);
  if (errInsert) throw errInsert;

  const { data: actualizado, error: errUpdate } = await supabase
    .from('presupuestos')
    .update({ total_usd: total })
    .eq('id', presupuestoId)
    .select('id, numero, usuario_id, estado, fecha_creacion, fecha_expiracion, total_usd, presupuesto_anterior_id, orden_generada_id')
    .single();

  if (errUpdate) throw errUpdate;

  return actualizado;
}

export async function eliminarPresupuestoPorId(presupuestoId) {
  const { data: presupuesto, error: errPresupuesto } = await supabase
    .from('presupuestos')
    .select('id, estado, orden_generada_id')
    .eq('id', presupuestoId)
    .single();

  if (errPresupuesto || !presupuesto) {
    const err = new Error('Presupuesto no encontrado.');
    err.status = 404;
    throw err;
  }

  if (presupuesto.orden_generada_id || presupuesto.estado === 'convertido') {
    const err = new Error('No se puede eliminar un presupuesto que ya generó un pedido.');
    err.status = 409;
    throw err;
  }

  const { error } = await supabase.from('presupuestos').delete().eq('id', presupuestoId);
  if (error) throw error;

  return { ok: true };
}
