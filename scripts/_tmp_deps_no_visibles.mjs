import 'dotenv/config'
import pg from 'pg'

const { Client } = pg
const c = new Client({
  host: process.env.SUPABASE_DB_HOST,
  port: Number(process.env.SUPABASE_DB_PORT || 5432),
  database: process.env.SUPABASE_DB_NAME,
  user: process.env.SUPABASE_DB_USER,
  password: process.env.SUPABASE_DB_PASSWORD,
  ssl: { rejectUnauthorized: false },
})
await c.connect()

console.log('=== conteo exacto ===')
const r1 = await c.query(`
  SELECT
    COUNT(*) FILTER (WHERE visible_catalogo = true) AS visibles,
    COUNT(*) FILTER (WHERE visible_catalogo = false) AS no_visibles,
    COUNT(*) AS total
  FROM productos
`)
console.table(r1.rows)

const idsNoVisibles = `(SELECT id FROM productos WHERE visible_catalogo = false)`

console.log('\n=== dependencias reales de los no visibles ===')
const checks = [
  ['ordenes_items', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM ordenes_items WHERE producto_id IN ${idsNoVisibles}`],
  ['producto_moleculas', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM producto_moleculas WHERE producto_id IN ${idsNoVisibles}`],
  ['producto_costos', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM producto_costos WHERE producto_id IN ${idsNoVisibles}`],
  ['cotizaciones', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM cotizaciones WHERE producto_id IN ${idsNoVisibles}`],
  ['requerimiento_items', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM requerimiento_items WHERE producto_id IN ${idsNoVisibles}`],
  ['presupuestos', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM presupuestos WHERE producto_id IN ${idsNoVisibles}`],
  ['alertas_disponibilidad', `SELECT COUNT(DISTINCT producto_id) prods, COUNT(*) filas FROM alertas_disponibilidad WHERE producto_id IN ${idsNoVisibles}`],
]
for (const [tabla, sql] of checks) {
  try {
    const r = await c.query(sql)
    console.log(`${tabla}:`, JSON.stringify(r.rows[0]))
  } catch (e) {
    console.log(`${tabla}: ERROR ${e.message}`)
  }
}

console.log('\n=== cuántos de los no visibles tienen ordenes_items (historial real) ===')
const r2 = await c.query(`
  SELECT COUNT(DISTINCT p.id) AS productos_con_ordenes
  FROM productos p
  JOIN ordenes_items oi ON oi.producto_id = p.id
  WHERE p.visible_catalogo = false
`)
console.table(r2.rows)

console.log('\n=== FKs que apuntan a productos(id) para saber cascada ===')
const r3 = await c.query(`
  SELECT con.conname AS fk_name,
         conrelid::regclass AS tabla_origen,
         pg_get_constraintdef(con.oid) AS definicion
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  WHERE confrelid = 'productos'::regclass AND con.contype = 'f'
  ORDER BY tabla_origen::text
`)
console.table(r3.rows)

await c.end()
