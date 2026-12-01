import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { leerFilasRevolab, claveFilaRevolab } from '../src/services/proveedores/revolabParser.js';

function bufferDeFilas(filas) {
  const ws = XLSX.utils.aoa_to_sheet(filas);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Lista Precios Clientes');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

test('lee solo las filas de datos, excluye TOTALES y conserva cada lote', () => {
  const filas = [
    ['Fecha: 01/12/2026'],
    [],
    [],
    [],
    ['Línea', 'Descripción', 'CPE', 'Marca / Lab.', 'Lote', 'Venc.', 'Cant.', 'UNIDAD (PRECIO $)', 'UMM', 'UNIDAD MANEJO', 'x', 'y', 'z'],
    ['ME', 'ACIDO TRANEXAMICO 500MG', 'CPE1', 'HUMANIX', 'GA26G-28', '2027', 10, '$1.30 ', 'CAJA X 10', '$13.00', '', '', ''],
    ['ME', 'ACIDO TRANEXAMICO 500MG', 'CPE1', 'HUMANIX', 'GA26G-29', '2027', 10, '$1.40 ', 'CAJA X 10', '$14.00', '', '', ''],
    ['ME', 'RINGER LACTATO', 'CPE2', 'BAXTER', 'SB26LL1 ', '2027', 5, '$1,080.00 ', 'BOLSA', '$10.00', '', '', ''],
    ['', 'TOTALES:', '', '', '', '', '', '', '', '', '', '', ''],
  ];
  const resultado = leerFilasRevolab(bufferDeFilas(filas));
  assert.equal(resultado.length, 3);
  assert.deepEqual(resultado.map((f) => f.pack), ['LOTE GA26G-28', 'LOTE GA26G-29', 'LOTE SB26LL1 ']);
  assert.equal(resultado[0].laboratorio, 'REVOLAB');
  assert.equal(resultado[0].marcaInformativa, 'HUMANIX');
  assert.equal(resultado[0].costoRaw, '$1.30 ');
  assert.equal(resultado[2].costoRaw, '$1,080.00 ');
  assert.notEqual(resultado[0].clave, resultado[1].clave);
});

test('la clave normaliza acentos, puntuación y espacios del lote', () => {
  const a = claveFilaRevolab({ descripcion: 'ÁCIDO FOLICO 10MG/1ML', pack: 'LOTE GA26G-47' });
  const b = claveFilaRevolab({ descripcion: 'acido folico 10mg 1ml', pack: '  ga26g 47 ' });
  assert.equal(a, b);
});

test('fallback a la primera hoja si no existe la hoja esperada', () => {
  const ws = XLSX.utils.aoa_to_sheet([
    [], [], [], [],
    ['h', 'Descripción', '', 'Marca', 'Lote', '', '', 'UNIDAD (PRECIO $)'],
    ['', 'DIPIRONA 1G', '', 'REMUS', '6EB02349', '', '', '$2.00'],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Hoja1');
  const resultado = leerFilasRevolab(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].descripcion, 'DIPIRONA 1G');
});
