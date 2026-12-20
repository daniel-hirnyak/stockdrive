// Prueba la plantilla SQL de clientes (template/schema.sql + template/rls.sql)
// en una base PostgreSQL desechable en memoria (PGlite). No toca Supabase.
// Uso: npm run test:template — sale con código 1 si algo falla.
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'template');
const schemaSql = fs.readFileSync(path.join(TEMPLATE, 'schema.sql'), 'utf8');
const rlsSql = fs.readFileSync(path.join(TEMPLATE, 'rls.sql'), 'utf8');

const db = new PGlite({ extensions: { pgcrypto } });
const results = [];

function record(id, desc, pass, detail) {
  results.push({ id, desc, pass });
  console.log(`${pass ? 'PASA ' : 'FALLA'} ${id} ${desc} → ${detail}`);
}

// Simulación mínima de Supabase: roles y auth.jwt()/auth.role() leyendo
// la variable de sesión request.jwt.claims.
await db.exec(`
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
  $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
    SELECT auth.jwt() ->> 'role'
  $$;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO anon, authenticated;
  GRANT USAGE ON SCHEMA public TO anon, authenticated;
`);

// schema.sql y rls.sql, cada uno dos veces (deben ser repetibles).
for (const [id, name, sql] of [
  ['A1', 'schema.sql (1ª vez)', schemaSql],
  ['A2', 'rls.sql (1ª vez)', rlsSql],
  ['A3', 'schema.sql (2ª vez)', schemaSql],
  ['A4', 'rls.sql (2ª vez)', rlsSql],
]) {
  try {
    await db.exec(sql);
    record(id, name, true, 'ok');
  } catch (e) {
    record(id, name, false, `error ${e.code}: ${e.message}`);
  }
}
if (results.some(r => !r.pass)) {
  console.log('\nLa plantilla no se aplicó; se omiten las pruebas de permisos.');
  process.exit(1);
}

// Datos de prueba como postgres.
await db.exec(`
  INSERT INTO vehiculos (id, marca, modelo, precio_compra, precio_venta, proveedor, publicado, archivado)
  VALUES ('00000000-0000-0000-0000-000000000001', 'TestPub', 'Publicado', 9000, 12000, 'ProveedorX', true, false),
         ('00000000-0000-0000-0000-000000000002', 'TestPriv', 'NoPublicado', 8000, 11000, 'ProveedorY', false, false);
  INSERT INTO ventas (vehiculo_id, marca, modelo, precio_venta) VALUES ('00000000-0000-0000-0000-000000000001', 'TestPub', 'Publicado', 12000);
  INSERT INTO gastos (vehiculo_id, concepto, importe) VALUES ('00000000-0000-0000-0000-000000000001', 'Taller', 300);
  INSERT INTO historial_estados (vehiculo_id, estado_nuevo) VALUES ('00000000-0000-0000-0000-000000000001', 'disponible');
`);

async function as(role, claims, fn) {
  await db.exec('RESET ROLE');
  await db.query(`SELECT set_config('request.jwt.claims', $1, false)`, [JSON.stringify(claims)]);
  await db.exec(`SET ROLE ${role}`);
  try { return await fn(); } finally { await db.exec('RESET ROLE'); }
}
async function q(sql) {
  try {
    const r = await db.query(sql);
    return { ok: true, rows: r.rows, n: r.rows.length, affected: r.affectedRows };
  } catch (e) {
    return { ok: false, code: e.code, msg: e.message };
  }
}
const denied = r => !r.ok && r.code === '42501';
const fmt = r => r.ok ? `ok (${r.n} filas${r.affected ? `, afectadas ${r.affected}` : ''})` : `error ${r.code}: ${r.msg}`;
function checker() {
  const out = [];
  let pass = true;
  const chk = (label, r, cond) => { out.push(`${label}: ${fmt(r)}`); if (!cond(r)) pass = false; };
  return { chk, out, get pass() { return pass; } };
}

const COLS21 = 'id, marca, modelo, anio, kilometraje, color, precio_venta, fotos, destacado, combustible, cambio, potencia_cv, puertas, plazas, descripcion, etiqueta_dgt, motor, precio_mas_iva, publicado, archivado, created_at';
const ANON = { role: 'anon' };
const AUTH = { role: 'authenticated', sub: 'u-real', is_anonymous: false };
const AUTH_ANON = { role: 'authenticated', sub: 'u-anon', is_anonymous: true };

await as('anon', ANON, async () => {
  const c = checker();
  c.chk('con filtros del catálogo', await q(`SELECT ${COLS21} FROM vehiculos WHERE publicado = true AND archivado = false ORDER BY created_at DESC`),
    r => r.ok && r.n === 1 && r.rows[0].marca === 'TestPub');
  c.chk('sin filtros', await q(`SELECT ${COLS21} FROM vehiculos`), r => r.ok && r.n === 1 && r.rows[0].marca === 'TestPub');
  record('5a', 'anon: 21 columnas → solo el publicado', c.pass, c.out.join(' | '));
});

await as('anon', ANON, async () => {
  const c = checker();
  c.chk('precio_compra', await q('SELECT precio_compra FROM vehiculos'), denied);
  c.chk('proveedor', await q('SELECT proveedor FROM vehiculos'), denied);
  c.chk('*', await q('SELECT * FROM vehiculos'), denied);
  record('5b', 'anon: precio_compra / proveedor / * → permiso denegado', c.pass, c.out.join(' | '));
});

await as('anon', ANON, async () => {
  const c = checker();
  for (const t of ['ventas', 'gastos', 'historial_estados']) c.chk(t, await q(`SELECT * FROM ${t}`), denied);
  record('5c', 'anon: ventas / gastos / historial_estados → permiso denegado', c.pass, c.out.join(' | '));
});

await as('anon', ANON, async () => {
  const c = checker();
  c.chk('insert eventos', await q(`INSERT INTO eventos_catalogo (tipo, vehiculo_id) VALUES ('visita_catalogo', NULL)`), r => r.ok && r.affected === 1);
  c.chk('insert busquedas', await q(`INSERT INTO busquedas_catalogo (termino, resultados) VALUES ('sprinter', 3)`), r => r.ok && r.affected === 1);
  c.chk('update eventos', await q(`UPDATE eventos_catalogo SET tipo = 'x'`), denied);
  c.chk('delete eventos', await q('DELETE FROM eventos_catalogo'), denied);
  c.chk('update busquedas', await q(`UPDATE busquedas_catalogo SET termino = 'x'`), denied);
  c.chk('delete busquedas', await q('DELETE FROM busquedas_catalogo'), denied);
  record('5d', 'anon: insert en seguimiento ok; update/delete → error', c.pass, c.out.join(' | '));
});

await as('anon', ANON, async () => {
  const r = await q('SELECT * FROM eventos_catalogo');
  record('5e', 'anon: select eventos_catalogo → 0 filas', r.ok && r.n === 0, fmt(r));
});
const totalEventos = (await db.query('SELECT count(*)::int AS n FROM eventos_catalogo')).rows[0].n;

await as('authenticated', AUTH, async () => {
  const c = checker();
  c.chk('select vehiculos *', await q('SELECT * FROM vehiculos'), r => r.ok && r.n === 2);
  c.chk('insert vehiculos', await q(`INSERT INTO vehiculos (id, marca, modelo) VALUES ('00000000-0000-0000-0000-000000000003', 'Nuevo', 'Auth')`), r => r.ok);
  c.chk('update vehiculos', await q(`UPDATE vehiculos SET notas = 'ok' WHERE id = '00000000-0000-0000-0000-000000000003'`), r => r.ok && r.affected === 1);
  c.chk('delete vehiculos', await q(`DELETE FROM vehiculos WHERE id = '00000000-0000-0000-0000-000000000003'`), r => r.ok && r.affected === 1);
  c.chk('select ventas', await q('SELECT * FROM ventas'), r => r.ok && r.n === 1);
  c.chk('insert ventas (identity)', await q(`INSERT INTO ventas (vehiculo_id, marca, precio_venta) VALUES ('00000000-0000-0000-0000-000000000001', 'TestPub', 12500) RETURNING id`),
    r => r.ok && r.n === 1 && r.rows[0].id != null);
  c.chk('update ventas', await q(`UPDATE ventas SET forma_pago = 'transferencia'`), r => r.ok && r.affected === 2);
  c.chk('select gastos', await q('SELECT * FROM gastos'), r => r.ok && r.n === 1);
  c.chk('insert gastos', await q(`INSERT INTO gastos (vehiculo_id, concepto, importe) VALUES ('00000000-0000-0000-0000-000000000001', 'ITV', 50)`), r => r.ok);
  c.chk('delete gastos', await q(`DELETE FROM gastos WHERE concepto = 'ITV'`), r => r.ok && r.affected === 1);
  c.chk('select historial', await q('SELECT * FROM historial_estados'), r => r.ok && r.n === 1);
  c.chk('insert historial', await q(`INSERT INTO historial_estados (vehiculo_id, estado_nuevo) VALUES ('00000000-0000-0000-0000-000000000001', 'reservado')`), r => r.ok);
  c.chk('select eventos', await q('SELECT * FROM eventos_catalogo'), r => r.ok && r.n === totalEventos);
  c.chk('select busquedas', await q('SELECT * FROM busquedas_catalogo'), r => r.ok && r.n >= 1);
  record('5f', 'authenticated (is_anonymous=false): lectura/escritura completa', c.pass, '\n       ' + c.out.join('\n       '));
});

await as('authenticated', AUTH_ANON, async () => {
  const c = checker();
  for (const t of ['ventas', 'gastos', 'historial_estados', 'eventos_catalogo'])
    c.chk(`select ${t}`, await q(`SELECT * FROM ${t}`), r => r.ok && r.n === 0);
  c.chk('insert ventas', await q(`INSERT INTO ventas (marca) VALUES ('x')`), denied);
  c.chk('insert gastos', await q(`INSERT INTO gastos (vehiculo_id, concepto) VALUES ('00000000-0000-0000-0000-000000000001', 'x')`), denied);
  c.chk('insert historial', await q(`INSERT INTO historial_estados (vehiculo_id, estado_nuevo) VALUES ('00000000-0000-0000-0000-000000000001', 'x')`), denied);
  // Informativo, no se evalúa: la política insert_anon de eventos_catalogo es
  // WITH CHECK (true) para cualquier rol, así que hoy este insert funciona.
  c.out.push(`insert eventos_catalogo (informativo, no evaluado): ${fmt(await q(`INSERT INTO eventos_catalogo (tipo) VALUES ('visita_catalogo')`))}`);
  c.chk('select * vehiculos (solo publicado, todas las columnas: esperado)', await q('SELECT * FROM vehiculos'),
    r => r.ok && r.n === 1 && r.rows[0].marca === 'TestPub');
  record('5g', 'authenticated (is_anonymous=true): sin acceso de gestión', c.pass, '\n       ' + c.out.join('\n       '));
});

await db.close();
const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} pruebas pasan.`);
if (failed.length) {
  console.log('Fallan: ' + failed.map(r => r.id).join(', '));
  process.exit(1);
}
