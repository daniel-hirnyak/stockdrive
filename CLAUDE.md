# StockDrive: normas para trabajar en este repo

## Cómo responder
- Responde en español y sin tecnicismos.

## Qué se edita y qué no
Originales (aquí se hacen los cambios):
- `template/index.html`: el original del panel.
- `demo/config.js`
- `demo/catalogo/`
- `src/`
- `clientes/`: lo propio de cada cliente. Dentro de `clientes/[nombre]/` están `config.js` (sus datos) y `web/` (su web pública). El panel no se guarda aquí: sale siempre de `template/index.html`.

Copias generadas con `npm run sync:panels` (no se editan a mano):
- `demo/index.html`
- `public/demo/`
- `public/template/`

Web completa de un cliente, generada con `npm run build:cliente -- [nombre]` (no se edita a mano ni se sube al repo):
- `dist-clientes/[nombre]/`

## Forma de trabajar
- Una rama por cambio.
- El commit y el push los hace Daniel, no Claude.
- Sin reescrituras: cambios pequeños, pantalla a pantalla.

## Seguridad
- No tocar Supabase.
- No imprimir claves ni datos personales.
- `clientes/eurocar` usa la base de datos real de un cliente. Sin permiso de Daniel no se abre su web en un navegador ni se inicia sesión, tampoco desde la web local (`npm run dev`) ni desde `dist-clientes/eurocar`.

## Pruebas antes de terminar
1. `npm run test:template`
2. `npm run build`
