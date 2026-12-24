// Genera la web completa de un cliente en dist-clientes/[nombre]/ a partir de
// clientes/[nombre]/ (config.js + web/) y del panel de template/index.html.
// No se conecta a nada y nunca escribe fuera de dist-clientes/.
// Los errores dicen qué dato falla, pero nunca muestran su valor.
// Uso: npm run build:cliente -- eurocar
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_ROOT = path.join(ROOT, 'dist-clientes');

// Datos que usan el panel o el catálogo.
const REQUIRED = [
  'supabaseUrl', 'supabaseKey', 'bucket', 'businessName', 'clientName', 'phone',
  'phoneDisplay', 'whatsapp', 'address', 'city', 'catalogUrl',
];
// Valores de template/config.js que un cliente puede dejar tal cual.
const VALID_DEFAULTS = new Set(['bucket', 'schedule', 'catalogTitle', 'catalogHero', 'catalogColor']);
const CONFIG_PLACEHOLDER = /PONER_|\[SLUG\]|\(opcional\)|000 000 000/;
const TEXT_PLACEHOLDER = /PONER_[A-Z]|\[SLUG\]/;
const TEXT_FILE = /\.(html|js|json|xml|txt|css|webmanifest)$|(^|\/)CNAME$/i;
// Archivos que escribe este script: web/ no puede traerlos.
const GENERATED = ['config.js', 'gestion/index.html', 'assets/logo.png', 'assets/favicon.png'];

class BuildError extends Error {}
const fail = msg => { throw new BuildError(msg); };

// Rutas relativas (con /) de todos los archivos de una carpeta.
function listFiles(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === '.DS_Store') return [];
    const rel = prefix + entry.name;
    if (entry.isSymbolicLink()) fail(`"${rel}" es un acceso directo a otro sitio. Copia el archivo real.`);
    return entry.isDirectory() ? listFiles(path.join(dir, entry.name), `${rel}/`) : [rel];
  });
}

function readConfig(file, label) {
  let config;
  try {
    config = vm.runInNewContext(`${fs.readFileSync(file, 'utf8')}\n;CLIENT_CONFIG`, {}, { timeout: 1000 });
  } catch (e) {
    fail(`No se puede leer ${label}: ${e.name}.`);
  }
  if (!config || typeof config !== 'object') fail(`${label} no define CLIENT_CONFIG.`);
  return config;
}

function isSecretKey(key) {
  if (key.startsWith('sb_secret_')) return true;
  try {
    return JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).role === 'service_role';
  } catch {
    return false;
  }
}

function checkConfig(config, template) {
  const problems = [];
  for (const key of REQUIRED) {
    if (typeof config[key] !== 'string' || !config[key].trim()) problems.push(`falta "${key}"`);
  }
  for (const [key, value] of Object.entries(config)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const isExample = value === template[key] && !VALID_DEFAULTS.has(key);
    if (isExample || CONFIG_PLACEHOLDER.test(value)) problems.push(`"${key}" tiene el texto de la plantilla sin rellenar`);
  }
  if (typeof config.supabaseKey === 'string' && isSecretKey(config.supabaseKey)) {
    problems.push('"supabaseKey" es la clave secreta: usa la pública');
  }
  for (const key of ['supabaseUrl', 'catalogUrl']) {
    if (typeof config[key] === 'string' && config[key].trim() && !URL.canParse(config[key])) problems.push(`"${key}" no es una dirección web válida`);
  }
  if (problems.length) fail(`config.js no está listo:\n  - ${problems.join('\n  - ')}`);
}

function buildPanel(template) {
  const count = template.split('"./config.js"').length - 1;
  if (count !== 1) fail(`template/index.html debe tener "./config.js" exactamente una vez y aparece ${count}.`);
  return template.replace('"./config.js"', '"../config.js"');
}

// ─── Comprobación final ───────────────────────────────────────
function checkSyntax(html, label) {
  let count = 0;
  for (const [, attrs, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(attrs) || /type\s*=\s*["']application\/(ld\+)?json/i.test(attrs)) continue;
    try {
      new vm.Script(code);
    } catch (e) {
      fail(`El JavaScript de ${label} tiene un error: ${e.message}`);
    }
    count++;
  }
  if (!count) fail(`No se ha encontrado JavaScript en ${label}.`);
}

function referencesIn(rel, text) {
  const find = (regex, group = 1) => [...text.matchAll(regex)].map(m => m[group]);
  if (rel.endsWith('.html')) {
    return [
      ...find(/\b(?:src|href|poster)\s*=\s*(["'])([^"'<>]*)\1/gi, 2),
      ...find(/\bcontent\s*=\s*"(https?:\/\/[^"]*)"/gi),
      ...find(/\burl\(\s*["']?([^"')]+)["']?\s*\)/gi),
      ...find(/serviceWorker\.register\(\s*["']([^"']+)["']/g),
    ];
  }
  if (rel === 'manifest.json') {
    const manifest = JSON.parse(text);
    return [manifest.start_url, ...(manifest.icons || []).map(icon => icon.src)].filter(Boolean);
  }
  if (rel === 'service-worker.js') return find(/["'](\.{0,2}\/[^"']*)["']/g);
  return [];
}

// Compara con los nombres exactos: el servidor distingue mayúsculas (.JPG / .jpg)
// aunque el Mac no lo haga.
function checkReferences(dest, files, siteOrigin) {
  const existing = new Set(files);
  const missing = new Set();
  let checked = 0;
  for (const rel of files) {
    if (!rel.endsWith('.html') && rel !== 'manifest.json' && rel !== 'service-worker.js') continue;
    for (const ref of referencesIn(rel, fs.readFileSync(path.join(dest, rel), 'utf8'))) {
      if (!ref.trim() || ref.startsWith('#') || ref.includes('${')) continue;
      const base = new URL(rel, `${siteOrigin}/`);
      if (!URL.canParse(ref, base)) { missing.add(`${ref} (en ${rel})`); continue; }
      const url = new URL(ref, base);
      if (url.origin !== siteOrigin) continue;
      const target = decodeURIComponent(url.pathname).slice(1);
      checked++;
      const found = target === '' || target.endsWith('/')
        ? existing.has(`${target}index.html`)
        : existing.has(target) || existing.has(`${target}/index.html`);
      if (!found) missing.add(`${target} (en ${rel})`);
    }
  }
  if (missing.size) fail(`Faltan archivos que usa la web:\n  - ${[...missing].join('\n  - ')}`);
  return checked;
}

// ─── Generación ───────────────────────────────────────────────
function isSymlink(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

function build(args) {
  const [name] = args;
  if (args.length !== 1) fail('Indica un cliente. Ejemplo: npm run build:cliente -- eurocar');
  if (!/^[a-z0-9-]+$/.test(name)) fail('El nombre del cliente solo puede tener minúsculas, números y guiones.');

  const source = path.join(ROOT, 'clientes', name);
  const web = path.join(source, 'web');
  const dest = path.join(OUT_ROOT, name);
  if (!fs.existsSync(source)) fail(`No existe clientes/${name}/.`);
  if (!fs.existsSync(path.join(source, 'config.js'))) fail(`Falta clientes/${name}/config.js.`);
  if (!fs.existsSync(web)) fail(`Falta clientes/${name}/web/.`);
  if (path.dirname(dest) !== OUT_ROOT || isSymlink(OUT_ROOT) || isSymlink(dest)) {
    fail('El destino no está dentro de dist-clientes/.');
  }

  // Todo lo que depende de los datos se comprueba antes de borrar nada.
  const config = readConfig(path.join(source, 'config.js'), `clientes/${name}/config.js`);
  checkConfig(config, readConfig(path.join(ROOT, 'template', 'config.js'), 'template/config.js'));
  const panel = buildPanel(fs.readFileSync(path.join(ROOT, 'template', 'index.html'), 'utf8'));
  if (TEXT_PLACEHOLDER.test(panel)) fail('template/index.html tiene texto de la plantilla sin rellenar.');
  const webFiles = listFiles(web);
  for (const rel of webFiles) {
    if (GENERATED.includes(rel.toLowerCase())) fail(`web/${rel} sobra: ese archivo lo pone este comando.`);
    if (TEXT_FILE.test(rel) && TEXT_PLACEHOLDER.test(fs.readFileSync(path.join(web, rel), 'utf8'))) {
      fail(`web/${rel} tiene texto de la plantilla sin rellenar.`);
    }
  }

  const target = rel => {
    const file = path.join(dest, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return file;
  };
  try {
    fs.rmSync(dest, { recursive: true, force: true });
    for (const rel of webFiles) fs.copyFileSync(path.join(web, rel), target(rel));
    fs.copyFileSync(path.join(source, 'config.js'), target('config.js'));
    fs.writeFileSync(target('gestion/index.html'), panel);
    for (const img of ['logo.png', 'favicon.png']) {
      fs.copyFileSync(path.join(ROOT, 'assets', img), target(`assets/${img}`));
    }

    const files = listFiles(dest);
    if (!files.includes('catalogo/index.html')) fail('Falta el catálogo (catalogo/index.html).');
    checkSyntax(fs.readFileSync(path.join(dest, 'gestion', 'index.html'), 'utf8'), 'gestion/index.html');
    const checked = checkReferences(dest, files, new URL(config.catalogUrl).origin);
    console.log(`Listo: dist-clientes/${name}/ (${files.length} archivos, ${checked} enlaces locales comprobados).`);
  } catch (e) {
    // Mejor nada que una web a medias que alguien pueda publicar.
    fs.rmSync(dest, { recursive: true, force: true });
    throw e;
  }
}

try {
  build(process.argv.slice(2));
} catch (e) {
  console.error(`ERROR: ${e instanceof BuildError ? e.message : `${e.name} ${e.code || ''}`.trim()}`);
  process.exit(1);
}
