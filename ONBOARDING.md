# StockDrive — Checklist de onboarding nuevo cliente

## 1. Supabase
- [ ] Crear nuevo proyecto Supabase (nombre: stockdrive-[slug])
- [ ] Ejecutar SQL de estructura de tablas (ver /template/schema.sql)
- [ ] Ejecutar SQL de RLS (ver /template/rls.sql)
- [ ] Crear usuario en Authentication > Users con el email del cliente
- [ ] Crear bucket de Storage llamado 'vehiculos-fotos' (público)
- [ ] Copiar Project URL y anon key

### 1b. Seguridad del proyecto nuevo — OBLIGATORIO antes de dar acceso al cliente
No entregar credenciales al cliente hasta tener todos estos puntos marcados.
- [ ] Ejecutar `template/schema.sql` COMPLETO (incluye los GRANT del final) y, después, `template/rls.sql`. En este orden.
- [ ] Authentication > Sign In / Providers: desactivar **"Allow new users to sign up"**
- [ ] Authentication > Sign In / Providers: desactivar **"Allow anonymous sign-ins"**
- [ ] Crear el usuario del cliente a mano en Authentication > Users (nunca por registro público)
- [ ] Probar con curl y la clave pública del proyecto que las columnas privadas NO son legibles (debe responder error `42501`):
  ```bash
  curl -s "$SUPABASE_URL/rest/v1/vehiculos?select=precio_compra&limit=1" \
    -H "apikey: $CLAVE_PUBLICA"
  ```
- [ ] Probar que las columnas públicas SÍ funcionan (debe responder `200` con un array, aunque esté vacío):
  ```bash
  curl -s "$SUPABASE_URL/rest/v1/vehiculos?select=id,marca&limit=1" \
    -H "apikey: $CLAVE_PUBLICA"
  ```

## 2. Panel
- [ ] Duplicar carpeta /template/ → /[slug]/
- [ ] Rellenar /[slug]/config.js con los datos del cliente
- [ ] Crear manifest.json para PWA (ver /template/manifest.json)
- [ ] Push al repo

## 3. Verificación
- [ ] Entrar en stockdrive.es/[slug]/ con las credenciales del cliente
- [ ] Verificar saludo con nombre correcto
- [ ] Verificar ajustes con datos del negocio correctos
- [ ] Añadir vehículo de prueba y eliminarlo

## 4. Entrega
- [ ] Enviar credenciales al cliente
- [ ] Instalar PWA en su dispositivo si lo solicita
- [ ] Primera sesión de formación (30 min)
