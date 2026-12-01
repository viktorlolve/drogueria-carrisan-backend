// src/services/proveedores/importarProveedor.js
// Servicio central del flujo multi-proveedor (staff): recibe el buffer de un
// Excel/CSV de un proveedor, lo lee con SheetJS (xlsx), enlaza contra la tabla
// `productos`, actualiza `producto_costos` (costo por proveedor) y recalcula
// `productos.costo_usd = MIN(costo por proveedor)` + `precio_usd = costo/0.6`
// ("el más barato gana"). Genera reporte CSV de control (matched / sin_match).
//
// Uso desde un controller Express:
//   import importarProveedor from '../services/proveedores/importarProveedor.js';
//   const resultado = await importarProveedor({ buffer, nombre, proveedor });
//
// Devuelve { resumen, csv } y hace los cambios en BD. "Un solo camino": la lógica
// de enlazado vive aquí (no se duplica en el script CLI).

import pg from 'pg';
import * as XLSX from 'xlsx';
import PROVEEDORES, { esExtValida } from '../../config/proveedores.js';
import { normalizarNumero } from './normalizarNumero.js';
import {
  parsearDescripcion,
  matchScore,
  tieneAncla,
  construirIndice,
  candidatosPara,
} from '../../../scripts/lib/cobecaParser.mjs';
import {
  construirIndiceLaboratorio,
  matchDrovencentro,
} from './drovencentroParser.js';
import { leerBioglass } from '../../../scripts/lib/nuevosProveedores/bioglass.mjs';
import { leerBcGroup } from '../../../scripts/lib/nuevosProveedores/bcGroup.mjs';
import { leerMedImportados } from '../../../scripts/lib/nuevosProveedores/medImportados.mjs';
import { leerFilasRevolab, claveFilaRevolab } from './revolabParser.js';
import { enlazarLaboratorioNombre } from './enlazarNombreGates.mjs';

export const MARGEN = 0.6;       // precio_usd = costo_usd / MARGEN (40% sobre venta)
const CHUNK = 500;               // updates en lotes
const UMBRAL_COBECA = 0.6;       // score mínimo para match COBECA

const DB_CONFIG = {
  host: process.env.SUPABASE_DB_HOST,
  port: process.env.SUPABASE_DB_PORT || 5432,
  database: process.env.SUPABASE_DB_NAME || 'postgres',
  user: process.env.SUPABASE_DB_USER,
  password: process.env.SUPABASE_DB_PASSWORD,
  ssl: { rejectUnauthorized: false },
};

function csvEscapar(valor) {
  const s = String(valor ?? '');
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function escribirCsvTexto(filas) {
  const header = 'proveedor,descripcion,codigo,codigo_aux,costo_usd,producto_id_bd,nombre_producto_bd,precio_final_usd,estado,motivo';
  const lineas = filas.map((f) => [
    f.proveedor, f.desc, f.codigo ?? '', f.aux ?? '', f.costo != null ? f.costo : '',
    f.productoId ?? '', f.nombreProducto ?? '', f.precioFinal ?? '',
    f.estado, f.motivo ?? '',
  ].map(csvEscapar).join(','));
  return header + '\n' + lineas.join('\n');
}

// ---- Lectura del archivo según proveedor ----

export function leerFilasCOBECA(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const json = XLSX.utils.sheet_to_json(ws, { defval: '' });
  return json.map((r) => ({
    desc: String(r.Descripcion || r['Descripcion'] || ''),
    costoRaw: r['Precio_Referencial'],
    codigo: r['Codigo'] != null ? String(r['Codigo']) : '',
    aux: r['Codigo_Barra'] != null ? String(r['Codigo_Barra']) : '',
  }));
}

export function leerFilasDrovencentro(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const refs = XLSX.utils.decode_range(ws['!ref'] || 'A1');
  const filas = [];
  const c = PROVEEDORES.drovencentro.cols;
  // SheetJS es 0-indexado: la cabecera del proveedor está en la fila real 9
  // (= R8 0-indexed) y los datos empiezan en la fila real 10 (= R9 0-indexed).
  for (let R = 9; R <= refs.e.r; R++) {
    const get = (col) => ws[XLSX.utils.encode_cell({ r: R, c: col - 1 })]?.v;
    const desc = String(get(c.descripcion) || '').trim();
    const lab = String(get(c.laboratorio) || '').trim();
    const costoRaw = get(c.costo);
    if (!desc && !lab && costoRaw == null) continue;
    filas.push({
      descripcion: desc,
      laboratorio: lab,
      principioActivo: String(get(c.principioActivo) || '').trim(),
      costoRaw,
      ean: String(get(c.ean) || ''),
    });
  }
  return filas;
}

// ---- Lectura de los 3 proveedores nuevos (workbook, no buffer) ----

// Convierte la fila normalizada del adaptador al shape interno del motor:
// { desc, costoRaw, codigo, aux, laboratorio }.
function filaInterna(f) {
  return {
    desc: f.nombre_crudo || '',
    costoRaw: f.costo_usd,
    codigo: f.codigo_proveedor != null ? String(f.codigo_proveedor) : '',
    aux: f.ean != null ? String(f.ean) : '',
    laboratorio: f.laboratorio_fijo || '',
  };
}

export function leerFilasBioglass(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return leerBioglass(wb, 'bioglass.xlsx').map(filaInterna);
}

export function leerFilasBcGroup(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return leerBcGroup(wb, 'bc-group.xlsx').map(filaInterna);
}

export function leerFilasMedImportados(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return leerMedImportados(wb, 'med-importados.xlsx').map(filaInterna);
}

function leerFilas(proveedor, buffer) {
  if (proveedor === 'cobeca') return leerFilasCOBECA(buffer);
  if (proveedor === 'drovencentro') return leerFilasDrovencentro(buffer);
  if (proveedor === 'bioglass') return leerFilasBioglass(buffer);
  if (proveedor === 'bc-group') return leerFilasBcGroup(buffer);
  if (proveedor === 'med-importados') return leerFilasMedImportados(buffer);
  if (proveedor === 'revolab') return leerFilasRevolab(buffer);
  throw new Error(`Proveedor desconocido: ${proveedor}`);
}

// ---- Índices de búsqueda ----

// ---- Enlazado por proveedor ----

export function enlazarCOBECA(fila, productos, idx) {
  const parsed = parsearDescripcion(fila.desc);
  parsed._raw = fila.desc; // para que matchScore extraiga pack
  if (!parsed.forma) return { estado: 'no_farmaco' };

  const candidatos = candidatosPara(parsed, idx);
  let best = null;
  let bestScore = UMBRAL_COBECA;
  for (const p of candidatos) {
    const s = matchScore(parsed, p);
    if (s > bestScore) { bestScore = s; best = p; }
  }
  if (best) {
    // Preferir candidatos con ancla, pero SOLO si mejoran el score actual
    for (const p of candidatos) {
      if (!tieneAncla(parsed, p)) continue;
      const sp = matchScore(parsed, p);
      if (sp > bestScore) { bestScore = sp; best = p; }
    }
  }
  if (best && bestScore >= UMBRAL_COBECA) {
    return { estado: 'matched', producto: best, score: bestScore };
  }
  return { estado: 'sin_match', motivo: candidatos.length ? 'score_bajo' : 'sin_candidato' };
}

export function enlazarDrovencentro(fila, idxLab) {
  const m = matchDrovencentro(fila, idxLab);
  if (m) return { estado: 'matched', producto: m.producto, score: m.score };
  return { estado: 'sin_match', motivo: 'sin_candidato' };
}

// ---- Enlazado para los 3 proveedores nuevos ----

// El matcher por nombre contra `laboratorio_fijo` vive en ./enlazarNombreGates.mjs
// (variante V9b: gates PER-CANDIDATO — dosis comparables, cobertura de molécula,
// ancla — + desempate por presentación; medido contra el GT de octubre: bioglass
// 16→0 FP, med 22→3 FP, 0 regresiones). Mantiene el contrato V0
// ({ estado:'matched', producto, score } | { estado:'sin_match', motivo:'sin_candidato' })
// y NO muta fila.desc — el reporte CSV / subidas_sin_enlazar sigue usando la
// descripción original. Re-exportado para conservar la superficie pública.
export { enlazarLaboratorioNombre };

// ---- Orquestador ----

export async function importarProveedor({ buffer, nombre = 'archivo', proveedor }) {
  if (!PROVEEDORES[proveedor]) {
    throw Object.assign(new Error(`Proveedor no soportado: ${proveedor}`), { status: 400 });
  }
  if (!esExtValida(proveedor, nombre)) {
    throw Object.assign(
      new Error(`Extensión no válida para ${PROVEEDORES[proveedor].nombre}. Permitidas: ${PROVEEDORES[proveedor].ext.join(', ')}`),
      { status: 400 }
    );
  }

  const client = new pg.Client(DB_CONFIG);
  try {
    await client.connect();

    // 1. Leer filas del archivo
    const filasArchivo = leerFilas(proveedor, buffer);
    // 2. Cargar productos de la BD (todos los activos de la tienda, sin filtro
    //    de fuente_inhrr_ef: los 3 proveedores nuevos crean productos sin ef).
    const { rows: productos } = await client.query(`
      SELECT id, nombre_comercial, molecula, forma, laboratorio, precio_usd, costo_usd
      FROM public.productos
      ORDER BY id
    `);

    // Preparación de productos para el matcher por laboratorio fijo (cache lazy
    // por id: 1 preparación por producto en TODA la corrida, no por fila).
    const prepProductos = new Map();

    // Índice según proveedor
    let idx;
    let idxLab;
    if (proveedor === 'cobeca') idx = construirIndice(productos);
    else if (proveedor === 'drovencentro') idxLab = construirIndiceLaboratorio(productos);

    // 3. Enlazar cada fila
    const numeroFmt = PROVEEDORES[proveedor].formatoNumero;
    const filas = [];
    const costoPorProducto = new Map(); // producto_id -> costo de ESTA corrida
    const sinEnlazar = [];
    let cuentas = { matched: 0, sinMatch: 0, noFarmaco: 0, sinPrecio: 0, puestosEnCero: 0 };

    for (const f of filasArchivo) {
      const costo = normalizarNumero(f.costoRaw, numeroFmt);
      const desc = (f.descripcion || f.desc || '').trim();
      const base = {
        proveedor,
        desc,
        codigo: proveedor === 'drovencentro' ? f.ean : f.codigo,
        aux: proveedor === 'drovencentro' ? (f.laboratorio || '') : f.aux,
        costo: costo != null ? +costo.toFixed(2) : null,
        laboratorio: proveedor === 'drovencentro' ? (f.laboratorio || '') : (f.laboratorio || ''),
      };

      if (!desc) { filas.push({ ...base, estado: 'sin_match', motivo: 'descripcion vacia' }); cuentas.sinMatch++; continue; }
      if (costo == null) { filas.push({ ...base, estado: 'sin_match', motivo: 'sin costo valido' }); cuentas.sinPrecio++; continue; }
      if (Number(costo) === 0) {
        cuentas.puestosEnCero++;
        // No se aplica como costo válido al MIN, pero se registra
      }

      // REVOLAB: enlazado solo manual vía mapeo persistente (proveedor, clave) -> producto_id.
      // Nunca pasa por enlazado automático de laboratorio/nombre. 0 productos nuevos,
      // 0 producto_costos automáticos (solo si ya existe un mapeo manual previo).
      if (proveedor === 'revolab') {
        const clave = claveFilaRevolab({ descripcion: desc, pack: f.pack });
        const { rows: enlaces } = await client.query(
          'SELECT producto_id FROM public.subidas_enlaces_proveedor WHERE proveedor = $1 AND clave = $2',
          [proveedor, clave]
        );
        if (enlaces.length) {
          // Ya existe mapeo manual para esta descripción+lote: aplicar costo como matched
          const productoId = enlaces[0].producto_id;
          const producto = productos.find((p) => p.id === productoId);
          const precioFinal = Number((base.costo / MARGEN).toFixed(2));
          filas.push({
            ...base,
            productoId,
            nombreProducto: producto ? producto.nombre_comercial : '',
            precioFinal,
            estado: 'matched',
            motivo: 'mapeo_manual_previo',
            clave,
          });
          // Solo aplicar costo > 0 al MIN; costo 0 se excluye
          if (Number(costo) > 0) {
            const prev = costoPorProducto.get(productoId);
            if (prev == null || base.costo < prev) costoPorProducto.set(productoId, base.costo);
          }
          cuentas.matched++;
          continue;
        }
        // Sin mapeo previo -> fila pendiente de enlazado manual (pack = LOTE <lote>)
        filas.push({ ...base, estado: 'sin_match', motivo: 'pendiente_enlazado_manual', clave });
        cuentas.sinMatch++;
        sinEnlazar.push({
          descripcion: desc,
          laboratorio: base.laboratorio || null,
          costo_usd: base.costo,
          pack: f.pack || null,
          clave,
        });
        continue;
      }

      let enlazado;
      if (proveedor === 'cobeca') enlazado = enlazarCOBECA(f, productos, idx);
      else if (proveedor === 'drovencentro') enlazado = enlazarDrovencentro(f, idxLab);
      else enlazado = enlazarLaboratorioNombre(f, productos, f.laboratorio, prepProductos);

      if (enlazado.estado === 'no_farmaco') {
        filas.push({ ...base, estado: 'sin_match', motivo: 'no farmaco' });
        cuentas.noFarmaco++; cuentas.sinMatch++;
        continue;
      }

      if (enlazado.estado === 'matched') {
        const precioFinal = Number((base.costo / MARGEN).toFixed(2));
        filas.push({
          ...base,
          productoId: enlazado.producto.id,
          nombreProducto: enlazado.producto.nombre_comercial,
          precioFinal,
          estado: 'matched',
          motivo: `score=${(+enlazado.score).toFixed(3)}`,
        });
        // Solo aplicar costo > 0 al MIN; costo 0 se excluye
        if (Number(costo) > 0) {
          const prev = costoPorProducto.get(enlazado.producto.id);
          if (prev == null || base.costo < prev) costoPorProducto.set(enlazado.producto.id, base.costo);
        }
        cuentas.matched++;
      } else {
        filas.push({ ...base, estado: 'sin_match', motivo: enlazado.motivo || 'sin_candidato' });
        cuentas.sinMatch++;
        sinEnlazar.push({
          descripcion: desc,
          laboratorio: base.laboratorio || null,
          costo_usd: base.costo,
          pack: null,
          clave: proveedor === 'revolab' ? claveFilaRevolab({ descripcion: desc, pack: null }) : null,
        });
      }
    }

    // 4. Upsert en producto_costos (costo por proveedor por producto)
    const costosArray = [...costoPorProducto.entries()];
    for (let i = 0; i < costosArray.length; i += CHUNK) {
      const lote = costosArray.slice(i, i + CHUNK);
      for (const [productoId, costo] of lote) {
        await client.query(`
          INSERT INTO public.producto_costos (proveedor, producto_id, costo_usd, fecha)
          VALUES ($1, $2, $3, now())
          ON CONFLICT (proveedor, producto_id)
          DO UPDATE SET costo_usd = EXCLUDED.costo_usd, fecha = now()
        `, [proveedor, productoId, costo]);
      }
    }

    // 5. Recalcular productos.costo_usd = MIN(costo_usd > 0), precio_usd = costo/0.6 si hay costo
    //    Si no queda ningún costo > 0, conservar precio_usd anterior. disponible solo se degrada sin costo válido.
    const ids = costosArray.map(([id]) => id);
    let actualizados = 0;
    let publicados = 0;
    let subieron = 0;
    let bajaron = 0;
    let iguales = 0;
    const productosPublicados = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const loteIds = ids.slice(i, i + CHUNK);
      // Valor previo para comparar y contar "publicados por primera vez"
      const { rows: prev } = await client.query(
        `SELECT id, precio_usd, costo_usd FROM public.productos WHERE id = ANY($1)`,
        [loteIds]
      );
      const prevPrecio = new Map(prev.map((p) => [p.id, p.precio_usd]));
      const prevCosto = new Map(prev.map((p) => [p.id, p.costo_usd]));

      const { rows: res } = await client.query(`
        UPDATE public.productos p
        SET costo_usd = sub.minc,
            precio_usd = CASE WHEN sub.minc IS NOT NULL AND sub.minc > 0 THEN round(sub.minc / $1::numeric, 2)
                              ELSE p.precio_usd END,
            disponible = CASE WHEN sub.minc IS NOT NULL AND sub.minc > 0 AND (CASE WHEN sub.minc IS NOT NULL AND sub.minc > 0 THEN round(sub.minc / $1::numeric, 2) ELSE p.precio_usd END) IS NOT NULL AND (CASE WHEN sub.minc IS NOT NULL AND sub.minc > 0 THEN round(sub.minc / $1::numeric, 2) ELSE p.precio_usd END) > 0 THEN true
                              WHEN sub.minc IS NOT NULL AND sub.minc > 0 AND (CASE WHEN sub.minc IS NOT NULL AND sub.minc > 0 THEN round(sub.minc / $1::numeric, 2) ELSE p.precio_usd END) IS NOT NULL AND (CASE WHEN sub.minc IS NOT NULL AND sub.minc > 0 THEN round(sub.minc / $1::numeric, 2) ELSE p.precio_usd END) > 0 IS FALSE THEN false
                              ELSE p.disponible END,
            updated_at = now()
        FROM (
          SELECT producto_id, MIN(costo_usd) AS minc
          FROM public.producto_costos
          WHERE producto_id = ANY($2::int[])
            AND costo_usd > 0
          GROUP BY producto_id
        ) sub
        WHERE sub.producto_id = p.id
        RETURNING p.id, p.precio_usd, p.nombre_comercial, p.costo_usd
      `, [MARGEN, loteIds]);

      for (const r of res) {
        actualizados++;
        const pPrev = prevPrecio.get(r.id);
        const cPrev = prevCosto.get(r.id);
        const cNew = r.costo_usd;
        if (cPrev != null && cNew != null) {
          if (Number(cNew) > Number(cPrev)) subieron++;
          else if (Number(cNew) < Number(cPrev)) bajaron++;
          else iguales++;
        } else if (cPrev == null && cNew != null) subieron++;
        else if (cPrev != null && cNew == null) bajaron++;
        else iguales++;
        if (r.precio_usd != null && Number(r.precio_usd) > 0 && (pPrev == null || Number(pPrev) <= 0)) {
          publicados++;
          productosPublicados.push({ id: r.id, nombre_comercial: r.nombre_comercial });
        }
      }
    }

    // Productos con costo escrito pero quedaron sin minc > 0? (todos con 0) -> asegurar que no se degraden por este UPDATE
    // Los que quedaron con costo_usd NULL mantienen precio/disponible como estaban.

    // 6. CSV
    const csv = escribirCsvTexto(filas);

    return {
      resumen: {
        proveedor: PROVEEDORES[proveedor].nombre,
        total: filasArchivo.length,
        conCosto: filasArchivo.filter((f) => (normalizarNumero(f.costoRaw, numeroFmt) != null)).length,
        matched: cuentas.matched,
        sinMatch: filas.length - cuentas.matched,
        actualizados,
        publicados,
        subieron,
        bajaron,
        iguales,
        puestosEnCero: cuentas.puestosEnCero,
        sin_enlazar: sinEnlazar.length,
      },
      csv,
      productosPublicados,
      sinEnlazar,
      filas,
    };
  } catch (err) {
    console.error('Error en importarProveedor:', err);
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

export default importarProveedor;
