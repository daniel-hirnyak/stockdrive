-- ============================================
-- STOCKDRIVE — POLÍTICAS RLS
-- Ejecutar después de schema.sql
-- ============================================

-- ── VEHICULOS ────────────────────────────────────────────────
ALTER TABLE vehiculos ENABLE ROW LEVEL SECURITY;
-- Catálogo público: cualquiera puede leer vehículos publicados y no archivados
DROP POLICY IF EXISTS "public_select_published" ON vehiculos;
CREATE POLICY "public_select_published" ON vehiculos
  FOR SELECT USING (publicado = true AND archivado = false);
-- Panel de gestión: usuarios autenticados NO anónimos ven y gestionan todo.
-- La condición is_anonymous excluye sesiones de Anonymous Sign-ins, que
-- también tienen rol 'authenticated'. (PostgreSQL solo admite USING en
-- SELECT/DELETE y solo WITH CHECK en INSERT; UPDATE lleva ambos.)
DROP POLICY IF EXISTS "auth_select_all" ON vehiculos;
CREATE POLICY "auth_select_all" ON vehiculos
  FOR SELECT USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);
DROP POLICY IF EXISTS "auth_insert" ON vehiculos;
CREATE POLICY "auth_insert" ON vehiculos
  FOR INSERT WITH CHECK (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);
DROP POLICY IF EXISTS "auth_update" ON vehiculos;
CREATE POLICY "auth_update" ON vehiculos
  FOR UPDATE USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false)
  WITH CHECK (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);
DROP POLICY IF EXISTS "auth_delete" ON vehiculos;
CREATE POLICY "auth_delete" ON vehiculos
  FOR DELETE USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);

-- ── GASTOS ───────────────────────────────────────────────────
ALTER TABLE gastos ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "auth_only" ON gastos;
CREATE POLICY "auth_only" ON gastos
  USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false)
  WITH CHECK (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);

-- ── HISTORIAL_ESTADOS ────────────────────────────────────────
ALTER TABLE historial_estados ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "auth_only" ON historial_estados;
CREATE POLICY "auth_only" ON historial_estados
  USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false)
  WITH CHECK (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);

-- ── VENTAS ───────────────────────────────────────────────────
-- Tal como está documentado en el código original
ALTER TABLE ventas ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "auth_only" ON ventas;
CREATE POLICY "auth_only" ON ventas
  USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false)
  WITH CHECK (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);

-- ── BUSQUEDAS_CATALOGO ───────────────────────────────────────
-- Escritura anónima desde el catálogo público, más lectura autenticada
-- para poder consultarla desde el panel de gestión en el futuro.
ALTER TABLE busquedas_catalogo ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "insert_anon" ON busquedas_catalogo;
CREATE POLICY "insert_anon" ON busquedas_catalogo FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS "select_auth" ON busquedas_catalogo;
CREATE POLICY "select_auth" ON busquedas_catalogo FOR SELECT USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);

-- ── EVENTOS_CATALOGO ─────────────────────────────────────────
-- Tal como está documentado + política de lectura autenticada añadida
-- (el panel de gestión hace SELECT sobre esta tabla para analíticas,
-- pero el SQL original documentado solo cubría el INSERT anónimo)
ALTER TABLE eventos_catalogo ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "insert_anon" ON eventos_catalogo;
CREATE POLICY "insert_anon" ON eventos_catalogo FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS "select_auth" ON eventos_catalogo;
CREATE POLICY "select_auth" ON eventos_catalogo FOR SELECT USING (auth.role() = 'authenticated' AND COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);
