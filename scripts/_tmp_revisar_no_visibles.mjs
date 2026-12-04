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

console.log('=== conteo total y por visible_catalogo ===')
const r1 = await c.query(`
  SELECT
    COUNT(*) FILTER (WHERE visible_catalogo = true)  AS visibles,
    COUNT(*) FILTER (WHERE visible_catalogo = false) AS no_visibles,
    COUNT(*) FILTER (WHERE visible_catalogo IS NULL) AS sin_definir,
    COUNT(*) AS total
  FROM productos
`)
console.log(r1.rows[0])

console.log('\n=== los 86 no visibles (id, sku, nombre, laboratorio, activo, disponible, costo, precio) ===')
const r2 = await c.query(`
  SELECT id, sku, nombre_comercial, laboratorio, activo, disponible, costo_usd, precio_usd, visible_catalogo, updated_at
  FROM productos
  WHERE visible_catalogo = false
  ORDER BY id
  LIMIT 200
`)
console.table(r2.rows)

console.log('\n=== dependencias de los no visibles ===')
const r3 = await c.query(`
  SELECT 'ordenes_items' AS tabla, COUNT(DISTINCT producto_id) AS productos_afectados, COUNT(*) AS filas
  FROM ordenes_items oi JOIN productos p ON p.id = oi.producto_id
  WHERE p.visible_catalogo = false
  UNION ALL
  SELECT 'producto_moleculas', COUNT(DISTINCT producto_id), COUNT(*)
  FROM producto_moleculas pm JOIN productos p ON p.id = pm.producto_id
  WHERE p.visible_catalogo = false
  UNION ALL
  SELECT 'producto_costos', COUNT(DISTINCT producto_id), COUNT(*)
  FROM producto_costos pc JOIN productos p ON p.id = pc.producto_id
  WHERE p.visible_catalogo = false
  UNION ALL
  SELECT 'factura_ordenes', COUNT(DISTINCT oi.producto_id), COUNT(*)
  FROM factura_ordenes fo
  JOIN ordenes_items oi ON oi.id = fo.orden_item_id
  JOIN productos p ON p.id = oi.producto_id
  WHERE p.visible_catalogo = false
`)
console.table(r3.rows)

await c.end()
