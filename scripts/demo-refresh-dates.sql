-- =====================================================================
-- !!! SOLO PARA EL PROYECTO DEMO, NUNCA EJECUTAR EN EL PROYECTO DE UN CLIENTE !!!
-- =====================================================================
-- Refresca las fechas del demo de StockDrive para que el dashboard
-- parezca "vivo" el día de la demostración.
--
-- Uso (en el SQL Editor de Supabase del proyecto DEMO):
--   1. Ejecuta el BLOQUE A (solo lectura) y revisa el ancla, el
--      desplazamiento y la permanencia prevista.
--   2. Si todo cuadra, ejecuta el BLOQUE B (una sola transacción).
-- Se puede repetir antes de cada demo: el desplazamiento se recalcula
-- cada vez a partir de la última venta / cambio de estado.
--
-- Qué hace el BLOQUE B:
--   - Calcula el ancla = la fecha más reciente entre ventas.fecha_venta
--     e historial_estados.created_at. NO usa eventos_catalogo, porque el
--     workflow keep-alive inserta eventos con la fecha de hoy.
--   - Desplazamiento = CURRENT_DATE - ancla (días). Si es 0, las fechas
--     no se tocan.
--   - Desplaza ese mismo número de días (se conservan las diferencias
--     relativas entre fechas):
--       vehiculos.fecha_entrada, vehiculos.fecha_venta,
--       vehiculos.created_at, vehiculos.updated_at,
--       ventas.fecha_venta, historial_estados.created_at
--   - eventos_catalogo: borra todas las filas y genera ~150 nuevas
--     repartidas en los últimos 30 días (esto se hace siempre, también
--     cuando el desplazamiento es 0).
--   - No toca auth, storage, gastos ni ventas.created_at.
--   - Si algún vehículo quedara con fecha_entrada en el futuro tras el
--     desplazamiento (p. ej. un coche dado de alta después de la última
--     venta), ABORTA sin cambiar nada. El BLOQUE A muestra cuántos hay.
-- =====================================================================


-- =====================================================================
-- BLOQUE A — SOLO LECTURA. Ejecutar primero.
-- =====================================================================
WITH ancla AS (
  SELECT GREATEST(
           (SELECT MAX(fecha_venta)        FROM ventas),
           (SELECT MAX(created_at)::date   FROM historial_estados)
         ) AS fecha
),
calc AS (
  SELECT fecha AS fecha_ancla,
         COALESCE(CURRENT_DATE - fecha, 0) AS desplazamiento_dias
  FROM ancla
),
activos AS (
  -- Mismo criterio que el dashboard: activos = no vendidos y no archivados
  SELECT fecha_entrada FROM vehiculos
  WHERE estado <> 'vendido' AND archivado = false AND fecha_entrada IS NOT NULL
)
SELECT
  c.fecha_ancla,
  c.desplazamiento_dias,
  (SELECT ROUND(AVG(CURRENT_DATE - fecha_entrada)) FROM activos)                                 AS permanencia_media_actual,
  (SELECT ROUND(AVG(CURRENT_DATE - (fecha_entrada + c.desplazamiento_dias))) FROM activos)       AS permanencia_media_prevista,
  (SELECT COUNT(*) FROM activos WHERE CURRENT_DATE - fecha_entrada > 90)                        AS activos_mas_90_dias_actual,
  (SELECT COUNT(*) FROM activos WHERE CURRENT_DATE - (fecha_entrada + c.desplazamiento_dias) > 90) AS activos_mas_90_dias_previsto,
  (SELECT COUNT(*) FROM vehiculos WHERE fecha_entrada + c.desplazamiento_dias > CURRENT_DATE)   AS vehiculos_que_quedarian_en_futuro,
  (SELECT COUNT(*) FROM ventas WHERE fecha_venta >= date_trunc('month', CURRENT_DATE)::date)    AS ventas_mes_actual,
  (SELECT COUNT(*) FROM ventas WHERE fecha_venta + c.desplazamiento_dias >= date_trunc('month', CURRENT_DATE)::date) AS ventas_mes_actual_previstas,
  (SELECT COUNT(*) FROM vehiculos WHERE publicado = true AND archivado = false)                AS vehiculos_publicados_para_eventos
FROM calc c;


-- =====================================================================
-- BLOQUE B — ACTUALIZACIÓN. Ejecutar después de revisar el BLOQUE A.
-- =====================================================================
BEGIN;

DO $$
DECLARE
  -- Parámetros de los eventos sintéticos (ajustables)
  v_total_eventos int := 150;
  v_dias_eventos  int := 30;

  v_ancla   date;
  v_desp    int;
  v_futuros int;
  v_pub     uuid[];
BEGIN
  -- 1. Ancla y desplazamiento
  SELECT GREATEST(
           (SELECT MAX(fecha_venta)      FROM ventas),
           (SELECT MAX(created_at)::date FROM historial_estados)
         )
    INTO v_ancla;
  v_desp := COALESCE(CURRENT_DATE - v_ancla, 0);
  RAISE NOTICE 'Ancla: %, desplazamiento: % días', v_ancla, v_desp;

  -- 2. Desplazamiento de fechas (solo si hace falta)
  IF v_desp > 0 THEN
    SELECT COUNT(*) INTO v_futuros
    FROM vehiculos WHERE fecha_entrada + v_desp > CURRENT_DATE;
    IF v_futuros > 0 THEN
      RAISE EXCEPTION 'Abortado: % vehículo(s) quedarían con fecha_entrada en el futuro. Revisa el BLOQUE A.', v_futuros;
    END IF;

    UPDATE vehiculos SET
      fecha_entrada = fecha_entrada + v_desp,
      fecha_venta   = fecha_venta   + v_desp,                 -- NULL se queda NULL
      created_at    = created_at    + make_interval(days => v_desp),
      updated_at    = updated_at    + make_interval(days => v_desp);

    UPDATE ventas
      SET fecha_venta = fecha_venta + v_desp
      WHERE fecha_venta IS NOT NULL;

    UPDATE historial_estados
      SET created_at = created_at + make_interval(days => v_desp);

    RAISE NOTICE 'Fechas desplazadas % días.', v_desp;
  ELSE
    RAISE NOTICE 'Desplazamiento 0: las fechas ya están al día, no se tocan.';
  END IF;

  -- 3. Regenerar eventos_catalogo
  SELECT array_agg(id) INTO v_pub
  FROM vehiculos WHERE publicado = true AND archivado = false;
  IF v_pub IS NULL THEN
    RAISE EXCEPTION 'Abortado: no hay vehículos publicados para asociar a vistas y clics.';
  END IF;

  DELETE FROM eventos_catalogo;

  -- Reparto aproximado por tipo (sobre 150): ~45 % visitas al catálogo,
  -- ~42 % vistas de ficha, ~8 % clics de WhatsApp, ~5 % clics de llamada.
  -- Hora aleatoria entre las 10:00 y las 21:59; si cae en el futuro (hoy
  -- más tarde que ahora), se mueve al día anterior.
  INSERT INTO eventos_catalogo (tipo, vehiculo_id, "timestamp")
  SELECT
    e.tipo,
    CASE WHEN e.tipo = 'visita_catalogo' THEN NULL
         ELSE v_pub[1 + floor(random() * array_length(v_pub, 1))::int]
    END,
    CASE WHEN e.ts > now() THEN e.ts - interval '1 day' ELSE e.ts END
  FROM (
    SELECT
      CASE
        WHEN r < 0.45 THEN 'visita_catalogo'
        WHEN r < 0.87 THEN 'vista'
        WHEN r < 0.95 THEN 'clic_whatsapp'
        ELSE               'clic_llamar'
      END AS tipo,
      (CURRENT_DATE - floor(random() * v_dias_eventos)::int)::timestamptz
        + make_interval(hours => 10 + floor(random() * 12)::int,
                        mins  => floor(random() * 60)::int,
                        secs  => floor(random() * 60)::int) AS ts
    FROM (SELECT random() AS r FROM generate_series(1, v_total_eventos)) g
  ) e;

  RAISE NOTICE 'eventos_catalogo regenerado: % filas en los últimos % días.', v_total_eventos, v_dias_eventos;
END $$;

COMMIT;

-- Comprobación rápida tras ejecutar (solo lectura)
SELECT tipo, COUNT(*) AS n, MIN("timestamp")::date AS desde, MAX("timestamp")::date AS hasta
FROM eventos_catalogo GROUP BY tipo ORDER BY n DESC;
