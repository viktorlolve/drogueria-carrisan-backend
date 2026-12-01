// src/services/proveedores/revolabParser.js
// Parser puro del Excel de REVOLAB. No escribe BD y no enlaza productos:
// todas las filas quedan pendientes de enlazado manual. La columna "Marca / Lab."
// es informativa (HUMANIX, REMUS, BAXTER...); el laboratorio del catálogo es
// siempre REVOLAB.

import * as XLSX from 'xlsx';
import PROVEEDORES from '../../config/proveedores.js';

const CONF = PROVEEDORES.revolab;

function valorCelda(ws, fila, columna) {
  const celda = ws[XLSX.utils.encode_cell({ r: fila, c: columna - 1 })];
  return celda?.v;
}

function normalizarTextoClave(valor) {
  return String(valor ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Clave estable del mapeo persistente descripción + lote -> producto_id.
 * El prefijo "LOTE " es solo presentación y se ignora en la clave.
 */
export function claveFilaRevolab({ descripcion = '', pack = '' } = {}) {
  const desc = normalizarTextoClave(descripcion);
  const lote = normalizarTextoClave(String(pack).replace(/^lote\s+/i, ''));
  return `${desc}|${lote}`;
}

/**
 * Lee el buffer del Excel (nunca XLSX.readFile: falla en este entorno).
 * Devuelve una fila por lote, sin agrupar descripciones repetidas.
 */
export function leerFilasRevolab(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[CONF.hoja] || wb.Sheets[wb.SheetNames[0]];
  if (!ws) return [];
  const refs = XLSX.utils.decode_range(ws['!ref'] || 'A1');
  const filas = [];
  // filaCabecera es 1-indexada (5). SheetJS es 0-indexado: los datos arrancan
  // en el índice 5 (fila real 6).
  for (let R = CONF.filaCabecera; R <= refs.e.r; R++) {
    const desc = String(valorCelda(ws, R, CONF.cols.descripcion) ?? '').trim();
    if (!desc) continue;
    if (/^\s*TOTALES\b/i.test(desc)) continue;
    // El lote se conserva tal cual viene (incluidos espacios finales) para no
    // perder fidelidad del dato en la fila pendiente.
    const lote = String(valorCelda(ws, R, CONF.cols.lote) ?? '');
    const pack = lote ? `LOTE ${lote}` : null;
    filas.push({
      desc,
      descripcion: desc,
      marcaInformativa: String(valorCelda(ws, R, CONF.cols.marcaInformativa) ?? '').trim(),
      lote,
      pack,
      laboratorio: CONF.laboratorioFijo,
      costoRaw: valorCelda(ws, R, CONF.cols.costo),
      clave: claveFilaRevolab({ descripcion: desc, pack }),
      filaExcel: R + 1,
    });
  }
  return filas;
}

export default leerFilasRevolab;
