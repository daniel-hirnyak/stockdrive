# StockDrive: normas para trabajar en este repo

## Cómo responder
- Responde en español y sin tecnicismos.

## Qué se edita y qué no
Originales (aquí se hacen los cambios):
- `template/index.html`: el original del panel.
- `demo/config.js`
- `demo/catalogo/`
- `src/`

Copias generadas con `npm run sync:panels` (no se editan a mano):
- `demo/index.html`
- `public/demo/`
- `public/template/`

## Forma de trabajar
- Una rama por cambio.
- El commit y el push los hace Daniel, no Claude.
- Sin reescrituras: cambios pequeños, pantalla a pantalla.

## Seguridad
- No tocar Supabase.
- No imprimir claves ni datos personales.

## Pruebas antes de terminar
1. `npm run test:template`
2. `npm run build`
