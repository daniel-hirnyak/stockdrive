// Prueba que el panel no pierde ni duplica datos si falla la conexión a mitad de un guardado,
// y que cambiar de pestaña del navegador y volver no estropea lo que hay en pantalla.
// Ejecuta el código real de template/index.html con una pantalla mínima simulada y un
// Supabase en memoria. No se conecta a nada.
// Uso: npm run test:guardado — sale con código 1 si algo falla.
//      npm run test:guardado -- --version=988b409  → mismas pruebas con el panel de esa versión de git.
// Todas pasan dos veces: con la pantalla del ordenador (1200 px) y con la del móvil (390 px).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv.find(a => a.startsWith('--version='))?.slice('--version='.length);
if (version && !/^[\w./-]+$/.test(version)) { console.error('Versión no válida.'); process.exit(1); }
const html = version
  ? execFileSync('git', ['show', `${version}:template/index.html`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
  : fs.readFileSync(path.join(ROOT, 'template', 'index.html'), 'utf8');
const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('createClient('));
if (!code) { console.error('No se encuentra el código del panel.'); process.exit(1); }
const script = new vm.Script(code, { filename: 'panel.js' });
const ANCHO = Number(process.env.ANCHO) || 1200;

const clone = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const BUCKET = 'fotos';
const URL_BASE = `https://prueba.supabase.co/storage/v1/object/public/${BUCKET}/`;
const PIXEL = 'data:image/jpeg;base64,AAAA';

// ─── Supabase en memoria ──────────────────────────────────────
// fallo = { en: nº de paso, modo }. Los pasos se cuentan desde que se llama a vigilar().
class Servidor {
  constructor() {
    this.t = { vehiculos: [], gastos: [], historial_estados: [], ventas: [], eventos_catalogo: [] };
    this.archivos = new Set();
    this.seq = 0;
    this.sesion = {};
    this.vigilar(null);
  }
  // Las respuestas de los pasos indicados no llegan hasta llamar a la función que devuelve.
  retener(...nombres) {
    let soltar;
    this.freno = { nombres, espera: new Promise(ok => { soltar = ok; }) };
    return () => { this.freno = null; soltar(); };
  }
  vigilar(fallo) { this.pasos = []; this.fallo = fallo; }
  async paso(nombre, accion) {
    const n = this.pasos.push(nombre) - 1;
    await null;
    const f = this.fallo;
    const cortado = { data: null, error: { message: f?.mensaje || 'Failed to fetch' } };
    const falla = f && (f.nombres ? f.nombres.includes(nombre) : n === f.en || (n > f.en && f.modo.startsWith('corte')));
    if (!falla) {
      const freno = this.freno, r = await accion();
      if (freno?.nombres.includes(nombre)) await freno.espera;
      return r;
    }
    if (n === f.en && f.modo.endsWith('sin respuesta')) await accion();
    return cortado;
  }
  id(tabla) { this.seq++; return tabla === 'ventas' ? this.seq : `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`; }
  insertar(tabla, filas, upsert) {
    const nuevas = [];
    for (const f of [].concat(clone(filas))) {
      if (tabla === 'ventas' && 'id' in f) return { data: null, error: { code: '428C9', message: 'el id de la venta lo pone la base' } };
      if (tabla !== 'vehiculos' && !this.t.vehiculos.some(v => v.id === f.vehiculo_id)) return { data: null, error: { code: '23503', message: 'foreign key' } };
      const ya = f.id && this.t[tabla].find(x => x.id === f.id);
      if (ya && !upsert) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      if (ya) nuevas.push(Object.assign(ya, f));
      else { const x = { id: this.id(tabla), created_at: new Date().toISOString(), ...f }; this.t[tabla].push(x); nuevas.push(x); }
    }
    return { data: clone(nuevas), error: null };
  }
  cliente() {
    const srv = this;
    const from = tabla => {
      const q = { verbo: null, filtros: [], uno: false };
      const casa = x => q.filtros.every(([c, vals]) => vals.some(v => String(x[c]) === String(v)));
      const correr = () => {
        let r;
        if (q.verbo === 'select') r = { data: clone(srv.t[tabla].filter(casa)), error: null };
        if (q.verbo === 'insert' || q.verbo === 'upsert') r = srv.insertar(tabla, q.datos, q.verbo === 'upsert');
        if (q.verbo === 'update') { const xs = srv.t[tabla].filter(casa); xs.forEach(x => Object.assign(x, clone(q.datos))); r = { data: clone(xs), error: null }; }
        if (q.verbo === 'delete') { srv.t[tabla] = srv.t[tabla].filter(x => !casa(x)); r = { data: null, error: null }; }
        if (q.uno && !r.error) r = r.data.length === 1 ? { data: r.data[0], error: null } : { data: null, error: { message: 'se esperaba una fila' } };
        return r;
      };
      const b = {
        select(cols) { if (!q.verbo) { q.verbo = 'select'; q.todo = cols === '*'; } return b; },
        insert(d) { q.verbo = 'insert'; q.datos = d; return b; },
        upsert(d) { q.verbo = 'upsert'; q.datos = d; return b; },
        update(d) { q.verbo = 'update'; q.datos = d; return b; },
        delete() { q.verbo = 'delete'; return b; },
        eq(c, v) { q.filtros.push([c, [v]]); return b; },
        in(c, vs) { q.filtros.push([c, [...vs]]); return b; },
        order() { return b; },
        single() { q.uno = true; return b; },
        then(ok, ko) { return srv.paso(`${tabla}.${q.todo ? 'cargar' : q.verbo}`, correr).then(ok, ko); },
      };
      return b;
    };
    return {
      from,
      auth: { onAuthStateChange(f) { srv.avisarSesion = f; }, getSession: async () => ({ data: { session: srv.sesion }, error: null }), signOut: async () => { srv.sesion = null; return {}; } },
      storage: { from: () => ({
        upload: ruta => srv.paso('foto.subir', () => { srv.archivos.add(ruta); return { data: {}, error: null }; }),
        remove: rutas => { const rs = [...rutas]; return srv.paso('foto.borrar', () => { rs.forEach(r => srv.archivos.delete(r)); return { data: [], error: null }; }); },
        getPublicUrl: ruta => ({ data: { publicUrl: URL_BASE + ruta } }),
        list: ruta => srv.paso('foto.listar', () => ({ data: [...srv.archivos].filter(a => a.startsWith(ruta + '/')).map(a => ({ name: a.slice(ruta.length + 1) })), error: null })),
      }) },
    };
  }
}

// ─── Pantalla mínima ──────────────────────────────────────────
class Elemento {
  constructor() {
    this.style = { setProperty() {}, removeProperty() {} }; this.dataset = {}; this.innerHTML = ''; this.textContent = ''; this.value = ''; this.hijos = []; this.sub = {};
    const c = new Set(['hidden']);
    this.classList = { add: (...x) => x.forEach(y => c.add(y)), remove: (...x) => x.forEach(y => c.delete(y)), contains: x => c.has(x),
      toggle: (x, si = !c.has(x)) => (si ? c.add(x) : c.delete(x)) };
  }
  appendChild(h) { this.hijos.push(h); return h; }
  querySelector(s) { return (this.sub[s] ??= new Elemento()); }
  querySelectorAll() { return []; }
  addEventListener() {} removeEventListener() {} remove() {} focus() {} scrollIntoView() {}
  after() {} removeAttribute() {} cloneNode() { return new Elemento(); }
  closest() { return (this.padre ??= new Elemento()); }
  setSelectionRange(...x) { this.cursor = x; }
  getContext() { return new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true }); }
}
// Historial del navegador: los saltos llegan después, con su aviso, y retroceder desde el principio sale del panel.
class Historial {
  constructor(avisar) { this.pila = [null]; this.i = 0; this.fuera = false; this.avisar = avisar; }
  get state() { return this.pila[this.i]; }
  pushState(x) { this.pila = [...this.pila.slice(0, this.i + 1), clone(x)]; this.i++; }
  luego(f) { setImmediate(f); }
  go(n) { this.luego(() => { const j = this.i + n; if (j < 0) { this.fuera = true; return; } if (j < this.pila.length) { this.i = j; this.avisar(); } }); }
}
const memoria = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };

// Qué dice ser el navegador. El iPad se presenta como un Mac, pero con pantalla táctil.
const ANDROID = { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0 Mobile Safari/537.36', platform: 'Linux armv8l', maxTouchPoints: 5 };
const IPHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 };
const MAC = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 };
const IPAD = { ...MAC, maxTouchPoints: 5 };

class Panel {
  static async abrir(srv, sesion = memoria(), { ancho = ANCHO, recuerdo = memoria(), config = {}, pasos, aparato = ANDROID } = {}) {
    const p = new Panel();
    p.srv = srv; p.sesion = sesion; p.recuerdo = recuerdo; p.campos = {}; p.pdfs = []; p.errores = [];
    const els = p.els = {};
    els.vForm = Object.assign(new Elemento(), { querySelectorAll: () => Object.entries(p.campos).map(([name, value]) => ({ name, value })) });
    els._dashData = Object.assign(new Elemento(), { textContent: '{}' }); // datos de las gráficas del inicio
    p.body = new Elemento();
    // Al redibujar un contenedor, lo que tenía dentro se pierde: se crea de nuevo, vacío. Se cuenta cada vez.
    p.dibujos = { app: 0, homeContent: 0, webAnalyticsSection: 0 };
    const contenedor = id => {
      let actual = '';
      return Object.defineProperty(new Elemento(), 'innerHTML', { get: () => actual, set: v => {
        actual = v; p.dibujos[id]++;
        if (id !== 'webAnalyticsSection' && v.includes('id="webAnalyticsSection"')) { els.webAnalyticsSection = contenedor('webAnalyticsSection'); els.webAnalyticsSection.innerHTML = 'Cargando datos...'; }
        if (id === 'webAnalyticsSection') for (const x of ['webVehicleSearch', 'webVehicleSort', 'webVerTodosBtn', 'webVehicleTbody']) delete els[x];
        for (const [, x] of v.matchAll(/id="(ventaAdjuntos-[^"]+)"/g)) els[x] = Object.assign(new Elemento(), { innerHTML: 'Cargando adjuntos…' });
      } });
    };
    els.app = contenedor('app'); els.homeContent = contenedor('homeContent');
    els.loadingOverlay = new Elemento(); p.esperas = 0;
    const { remove } = els.loadingOverlay.classList;
    els.loadingOverlay.classList.remove = (...x) => { p.esperas++; remove(...x); };
    p.periodos = ['week', 'mes', '3m', '12m'].map(period => Object.assign(new Elemento(), { dataset: { period } }));
    p.oyentes = {}; p.presentes = {}; p.deVentana = {};
    p.historial = new Historial(() => (p.deVentana.popstate || []).forEach(f => f({})));
    if (pasos) { p.historial.pila = pasos; p.historial.i = pasos.length - 1; }
    const document = {
      body: p.body, title: '', visibilityState: 'visible', activeElement: null, documentElement: new Elemento(),
      // La lista nueva, su ficha y sus ventanas solo existen cuando se dibujan, y esta pantalla no las dibuja.
      getElementById: id => (['vehResultados', 'vehFilas', 'ficha', 'delNueva', 'hoja'].includes(id) ? p.presentes[id] || null : els[id] ??= new Elemento()), createElement: () => new Elemento(),
      querySelector: () => null, querySelectorAll: q => (q === '.web-period-btn' ? p.periodos : []),
      addEventListener: (tipo, f) => (p.oyentes[tipo] ??= []).push(f), removeEventListener() {},
    };
    class jsPDF {
      constructor() {
        return new Proxy(this, { get: (_, k) => k === 'splitTextToSize' ? s => [s] : k === 'save' ? n => p.pdfs.push(n) : () => {} });
      }
    }
    const ctx = p.ctx = vm.createContext({
      document, CLIENT_CONFIG: { businessName: 'Prueba', bucket: BUCKET, address: '', city: '', ...config },
      supabase: { createClient: () => srv.cliente() }, jspdf: { jsPDF },
      Chart: class { static getChart() {} destroy() {} update() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
      localStorage: recuerdo, sessionStorage: sesion, navigator: { ...aparato }, confirm: () => true, scrollY: 0, scrollTo: (x, y) => { ctx.scrollY = y; }, innerWidth: ancho,
      performance: { now: () => Date.now() },
      matchMedia: () => ({ matches: true }), // con "reducir movimiento": lo que se mueve llega al momento
      history: p.historial, addEventListener: (tipo, f) => (p.deVentana[tipo] ??= []).push(f), removeEventListener() {}, requestAnimationFrame: f => setImmediate(f), clearTimeout() {},
      setTimeout: (f, ms = 0) => { if (ms <= 100) setImmediate(f); }, // los avisos y esperas largas no hacen falta
      // Como en el móvil por la red local: sin crypto.randomUUID.
      crypto: { getRandomValues: a => globalThis.crypto.getRandomValues(a) },
      atob, Blob, console: { log() {}, info() {}, warn() {}, error: (...a) => p.errores.push(a.map(String).join(' ')) },
    });
    ctx.window = ctx;
    script.runInContext(ctx);
    await p.reposo();
    p.js("S.homeTab='stock'");
    return p;
  }
  js(codigo) { return vm.runInContext(codigo, this.ctx); }
  async reposo() { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); }
  // Lo que ocurre de verdad al volver a la pestaña: avisa el navegador y también Supabase, que repite SIGNED_IN.
  async volver() {
    this.oyentes.visibilitychange.forEach(f => f());
    if (this.srv.sesion) this.srv.avisarSesion('SIGNED_IN', this.srv.sesion);
    else this.srv.avisarSesion('SIGNED_OUT', null);
    await this.reposo();
  }
  async atras() { this.historial.go(-1); await this.reposo(); }
  visible(id) { return !this.els[id].classList.contains('hidden'); }
  get avisos() { return this.els.toasts ? this.els.toasts.hijos.map(t => t.textContent) : []; }
  get ventanaVenta() { return !this.els.soldModal.classList.contains('hidden'); }
  get ofertaContrato() { return this.body.hijos.filter(h => h.innerHTML.includes('contrato de compraventa')); }
}

// ─── Datos y utilidades ───────────────────────────────────────
const V1 = '11111111-1111-4111-8111-111111111111';
const FOTO_A = `vehiculos/${V1}/a.jpg`, FOTO_B = `vehiculos/${V1}/b.jpg`;
function servidorConCoche({ ventaAnterior = false } = {}) {
  const s = new Servidor();
  s.t.vehiculos.push({ id: V1, marca: 'Seat', modelo: 'Ibiza', matricula: '0000AAA', anio: 2020, estado: 'disponible', precio_compra: 5000, precio_venta: 8000, publicado: true,
    fecha_entrada: '2026-01-10', fotos: [URL_BASE + FOTO_A, URL_BASE + FOTO_B], created_at: '2026-01-10T10:00:00Z' });
  s.archivos.add(FOTO_A); s.archivos.add(FOTO_B);
  s.insertar('gastos', [{ vehiculo_id: V1, concepto: 'ITV', importe: 50, categoria: null }, { vehiculo_id: V1, concepto: 'Pintura', importe: 300, categoria: 'Mantenimiento' }]);
  if (ventaAnterior) s.insertar('ventas', { vehiculo_id: V1, marca: 'Seat', nombre_comprador: 'Comprador antiguo', precio_venta: 7000, fecha_venta: '2026-02-01' });
  return s;
}
const listaGastos = (s, vid) => s.t.gastos.filter(g => g.vehiculo_id === vid).map(g => `${g.concepto}:${g.importe}`).sort();
const incluye = (lista, parte) => { const l = [...lista]; return parte.every(x => { const i = l.indexOf(x); if (i < 0) return false; l.splice(i, 1); return true; }); };
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ventanaDe = p => p.body.hijos.filter(h => h.id === 'delNueva').at(-1)?.querySelector('.dlg').innerHTML || '';
const pulsarVentana = (p, boton) => p.body.hijos.filter(h => h.id === 'delNueva').at(-1).querySelector('.dlg').querySelector(boton).onclick();
// Los campos del formulario tal y como salen dibujados, con lo que de verdad pone en cada uno.
const sinEsc = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
function leerCampos(p) {
  const h = p.els.app.innerHTML, c = {};
  for (const [t] of h.matchAll(/<input [^>]*name="[^"]+"[^>]*>/g)) c[/name="([^"]+)"/.exec(t)[1]] = sinEsc(/ value="([^"]*)"/.exec(t)[1]);
  for (const [, n, d] of h.matchAll(/<textarea [^>]*name="([^"]+)"[^>]*>\n?([\s\S]*?)<\/textarea>/g)) c[n] = sinEsc(d);
  for (const [, n, d] of h.matchAll(/<select [^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) c[n] = sinEsc((/value="([^"]*)" selected/.exec(d) || /value="([^"]*)"/.exec(d))[1]);
  return c;
}
const exigir = (cond, texto) => { if (!cond) throw new Error(texto); };
const fotosEnteras = s => s.t.vehiculos.every(v => (v.fotos || []).every(f => typeof f === 'string' && s.archivos.has(f.replace(URL_BASE, ''))));

// ─── Escenarios ───────────────────────────────────────────────
// Cada uno: preparar(), hacer() (pulsar el botón), abierto() (¿se puede reintentar?),
// aMedias() (qué debe cumplirse tras el fallo) y final() (qué debe quedar tras reintentar).
const VIEJOS = ['ITV:50', 'Pintura:300'];
const anadir = {
  nombre: 'Añadir',
  servidor: () => servidorConCoche(),
  preparar(p) {
    p.js('showAddForm()');
    p.campos = { brand: 'Ford', model: 'Focus', year: '2021', status: 'en_preparacion', purchasePrice: '9000', salePrice: '12000', publicado: 'false', entryDate: '2026-03-01' };
    p.js(`fExp=[{id:'x1',concept:'Transporte',amount:'120',categoria:''},{id:'x2',concept:'Limpieza',amount:'40',categoria:''}]; fPhotos=[{preview:'${PIXEL}'},{preview:'${PIXEL}'}]`);
  },
  hacer: p => p.js('saveVehicle()'),
  abierto: p => p.js('S.view') === 'form',
  aMedias(s) {
    exigir(s.t.vehiculos.filter(v => v.marca === 'Ford').length <= 1, 'vehículo duplicado');
    exigir(igual(listaGastos(s, V1), VIEJOS), 'han cambiado los gastos de otro vehículo');
    exigir(fotosEnteras(s), 'el vehículo apunta a fotos que no existen');
  },
  final(s) {
    const f = s.t.vehiculos.filter(v => v.marca === 'Ford');
    exigir(f.length === 1, `hay ${f.length} vehículos en vez de 1`);
    exigir(f[0].fotos.length === 2, `hay ${f[0].fotos.length} fotos en vez de 2`);
    exigir(igual(listaGastos(s, f[0].id), ['Limpieza:40', 'Transporte:120']), `gastos: ${listaGastos(s, f[0].id)}`);
    exigir(s.t.historial_estados.some(h => h.vehiculo_id === f[0].id), 'falta el historial');
  },
};
const NUEVOS = ['ITV:60', 'Ruedas:200'];
const editar = {
  nombre: 'Editar',
  servidor: () => servidorConCoche(),
  preparar(p) {
    p.js(`showEdit('${V1}')`);
    p.campos = { brand: 'Seat', model: 'Ibiza', year: '2020', status: 'reservado', purchasePrice: '5000', salePrice: '7900', publicado: 'false', entryDate: '2026-01-10' };
    p.js(`removePhoto(0); fPhotos.push({preview:'${PIXEL}'}); fExp=[{id:'x1',concept:'ITV',amount:'60',categoria:''},{id:'x2',concept:'Ruedas',amount:'200',categoria:''}]`);
  },
  hacer: p => p.js('saveVehicle()'),
  abierto: p => p.js('S.view') === 'form',
  aMedias(s, p) {
    const g = listaGastos(s, V1);
    exigir(incluye(g, VIEJOS) || incluye(g, NUEVOS), `gastos perdidos (quedan: ${g.join(', ') || 'ninguno'})`);
    if (g.length > 2) exigir(p.avisos.length && !p.avisos.includes('Vehículo actualizado'), 'gastos repetidos sin avisar');
    exigir(fotosEnteras(s), 'foto borrada antes de guardar el vehículo');
    exigir(s.t.vehiculos.length === 1, 'vehículo duplicado');
  },
  final(s) {
    const v = s.t.vehiculos;
    exigir(v.length === 1 && v[0].precio_venta === 7900 && v[0].estado === 'reservado', 'los cambios del vehículo no se han guardado');
    exigir(igual(listaGastos(s, V1), NUEVOS), `gastos: ${listaGastos(s, V1).join(', ') || 'ninguno'}`);
    exigir(v[0].fotos.length === 2 && v[0].fotos[0] === URL_BASE + FOTO_B && fotosEnteras(s), 'fotos incorrectas');
    exigir(s.t.historial_estados.length >= 1, 'falta el historial');
  },
};
const vender = (ventaAnterior) => ({
  nombre: ventaAnterior ? 'Vender (con una venta antigua)' : 'Vender',
  servidor: () => servidorConCoche({ ventaAnterior }),
  preparar(p) {
    p.js(`openSoldModal('${V1}')`);
    p.els._smName = Object.assign(new Elemento(), { value: 'Compradora Prueba' }); p.els._smDni = Object.assign(new Elemento(), { value: '00000000T' });
    p.els._smPrice = Object.assign(new Elemento(), { value: '7800' }); p.els._smDate = Object.assign(new Elemento(), { value: '2026-03-15' });
    p.js('_saleStep2Next()');
  },
  hacer: p => p.js('_confirmSale()'),
  abierto: p => p.ventanaVenta,
  aMedias(s, p) {
    const n = s.t.ventas.filter(v => v.nombre_comprador === 'Compradora Prueba').length;
    const vendido = s.t.vehiculos[0].estado === 'vendido';
    exigir(n <= 1, 'venta duplicada');
    exigir(!vendido || n === 1, 'vehículo vendido sin su venta');
    exigir(s.t.vehiculos[0].publicado === !vendido, vendido ? 'vendido pero sigue en el catálogo' : 'retirado del catálogo sin haberse vendido');
    if (ventaAnterior) exigir(s.t.ventas.some(v => v.nombre_comprador === 'Comprador antiguo' && v.precio_venta === 7000), 'se ha perdido la venta antigua');
    const exito = p.ofertaContrato.length > 0 || p.avisos.some(a => a.includes('Venta registrada'));
    exigir(!exito || (n === 1 && vendido), 'ofrece el contrato sin venta guardada');
    exigir(p.pdfs.length === 0, 'contrato generado sin pedirlo');
    if (p.ventanaVenta) exigir(p.js('_saleData.name') === 'Compradora Prueba' && p.js('_saleVehicleId') === V1, 'se han perdido los datos escritos');
    exigir(igual(listaGastos(s, V1), VIEJOS), 'han cambiado los gastos');
  },
  final(s, p) {
    this.aMedias(s, p);
    exigir(s.t.vehiculos[0].estado === 'vendido' && s.t.vehiculos[0].precio_venta_final === 7800, 'el vehículo no figura como vendido');
    exigir(s.t.ventas.length === (ventaAnterior ? 2 : 1), `hay ${s.t.ventas.length} ventas`);
    exigir(p.ofertaContrato.length === 1, 'no ofrece el contrato');
    p.ofertaContrato[0].querySelector('#_pdfDlgYes').onclick();
    exigir(p.pdfs.length === 1, 'no genera el contrato');
  },
});

// ─── Ejecución ────────────────────────────────────────────────
const NOMBRES = {
  'vehiculos.insert': 'crear el vehículo', 'vehiculos.upsert': 'crear el vehículo', 'vehiculos.update': 'guardar el vehículo', 'vehiculos.select': 'comprobar el vehículo',
  'gastos.select': 'leer los gastos', 'gastos.insert': 'insertar los gastos', 'gastos.delete': 'borrar los gastos antiguos', 'historial_estados.insert': 'anotar el historial',
  'ventas.select': 'leer las ventas', 'ventas.insert': 'guardar la venta', 'ventas.update': 'actualizar la venta', 'ventas.delete': 'eliminar la venta',
  'foto.subir': 'subir una foto', 'foto.borrar': 'borrar fotos quitadas',
};
const nombrePaso = n => NOMBRES[n] || `recargar datos (${n.split('.')[0]})`;
const MODOS = ['no llega', 'llega sin respuesta', 'corte', 'corte sin respuesta'];
const resultados = [];
async function prueba(nombre, fn) {
  let detalle = '';
  try { await fn(); } catch (e) { detalle = e.message || String(e); }
  resultados.push({ nombre, ok: !detalle });
  console.log(`${detalle ? 'FALLA' : 'PASA '} ${nombre}${detalle ? ` → ${detalle}` : ''}`);
}
async function intentar(esc, p) { await esc.hacer(p); await p.reposo(); }
async function conFallo(esc, fallo) {
  const s = esc.servidor(), p = await Panel.abrir(s);
  esc.preparar(p); await p.reposo();
  s.vigilar(fallo);
  await intentar(esc, p);
  s.pasosHechos = [...s.pasos];
  s.vigilar(null);
  return { s, p };
}

for (const esc of [anadir, editar, vender(false), vender(true)]) {
  console.log(`\n── ${esc.nombre} ──`);
  let pasos = [];
  await prueba(`${esc.nombre}: caso normal`, async () => {
    const { s, p } = await conFallo(esc, null);
    pasos = s.pasosHechos;
    exigir(!esc.abierto(p), 'la ventana sigue abierta');
    esc.final(s, p);
  });
  for (const [en, paso] of pasos.entries()) for (const modo of MODOS) {
    await prueba(`${esc.nombre}: fallo al ${nombrePaso(paso)} [paso ${en + 1}, ${modo}]`, async () => {
      const { s, p } = await conFallo(esc, { en, modo });
      esc.aMedias(s, p);
      if (esc.abierto(p)) await intentar(esc, p);
      esc.final(s, p);
    });
  }
}

console.log('\n── Casos especiales ──');
await prueba('Vender: fallan marcar el vehículo y eliminar la venta → avisa y el reintento no duplica', async () => {
  const esc = vender(true);
  const { s, p } = await conFallo(esc, { nombres: ['vehiculos.update', 'ventas.delete'] });
  esc.aMedias(s, p);
  exigir(p.avisos.some(a => a.includes('La venta está guardada')), 'no avisa claramente');
  exigir(p.ventanaVenta, 'cierra la ventana');
  await intentar(esc, p);
  esc.final(s, p);
});
await prueba('Vender: falla solo marcar el vehículo → la venta se elimina y no se toca nada más', async () => {
  const { s, p } = await conFallo(vender(false), { nombres: ['vehiculos.update'] });
  exigir(s.t.ventas.length === 0 && s.t.vehiculos[0].estado === 'disponible', 'ha quedado algo a medias');
  exigir(p.ofertaContrato.length === 0, 'ofrece el contrato');
});
await prueba('Vender: venta guardada sin respuesta, se recarga la página y se repite → una sola venta', async () => {
  const esc = vender(true);
  const { s, p } = await conFallo(esc, { en: 1, modo: 'corte sin respuesta' });
  exigir(s.t.ventas.length === 2, 'el caso no se ha reproducido');
  const p2 = await Panel.abrir(s, p.sesion);
  esc.preparar(p2);
  await intentar(esc, p2);
  esc.final(s, p2);
});
await prueba('Vender: se cambia el precio antes de reintentar → la venta queda con el precio nuevo', async () => {
  const { s, p } = await conFallo(vender(false), { nombres: ['vehiculos.update', 'ventas.delete'] });
  p.js("_saleData.price='7500'");
  await intentar(vender(false), p);
  exigir(s.t.ventas.length === 1 && s.t.ventas[0].precio_venta === 7500 && s.t.vehiculos[0].precio_venta_final === 7500, 'precio o número de ventas incorrecto');
});
await prueba('Añadir: guardado a medias y se cancela → el vehículo creado aparece en el stock', async () => {
  const { s, p } = await conFallo(anadir, { nombres: ['foto.subir'] });
  p.js('showDash()'); await p.reposo();
  exigir(s.t.vehiculos.length === 2 && p.js('vehiclesCache.length') === 2, 'el vehículo creado no se ve');
});
await prueba('Editar: falla borrar los gastos antiguos → avisa de que pueden verse repetidos', async () => {
  const { s, p } = await conFallo(editar, { nombres: ['gastos.delete'] });
  exigir(p.avisos.some(a => a.includes('gastos repetidos')), 'no avisa');
  exigir(incluye(listaGastos(s, V1), [...VIEJOS, ...NUEVOS]), 'faltan gastos');
});
for (const esc of [anadir, editar, vender(false)]) {
  await prueba(`${esc.nombre}: dos pulsaciones seguidas → un solo guardado`, async () => {
    const s = esc.servidor(), p = await Panel.abrir(s);
    esc.preparar(p); await p.reposo();
    s.vigilar(null);
    await Promise.all([esc.hacer(p), esc.hacer(p)]); await p.reposo();
    esc.final(s, p);
    const guardados = s.pasos.filter(x => x === 'historial_estados.insert').length;
    exigir(guardados === 1, `se han lanzado ${guardados} guardados`);
  });
}
// ─── Publicado en el catálogo ─────────────────────────────────
const fichaCoche = cambios => ({ brand: 'Seat', model: 'Ibiza', year: '2020', status: 'vendido', purchasePrice: '5000', salePrice: '8000', saleRealPrice: '7800', saleDate: '2026-03-15', publicado: 'false', entryDate: '2026-01-10', ...cambios });
async function panelConVendido(publicado) {
  const s = servidorConCoche();
  Object.assign(s.t.vehiculos[0], { estado: 'vendido', publicado });
  const p = await Panel.abrir(s);
  p.avisa = texto => p.avisos.some(a => a.includes(texto));
  return { s, p, coche: () => s.t.vehiculos[0] };
}
await prueba('Catálogo: al vender se retira en la misma operación que lo marca como vendido', async () => {
  const esc = vender(false), s = esc.servidor(), p = await Panel.abrir(s);
  const cambios = [];
  esc.preparar(p); await p.reposo();
  const pasoReal = s.paso.bind(s);
  s.paso = async (nombre, accion) => { const r = await pasoReal(nombre, accion); if (nombre === 'vehiculos.update') cambios.push(clone(s.t.vehiculos[0])); return r; };
  await intentar(esc, p);
  exigir(cambios.length === 1 && cambios[0].estado === 'vendido' && cambios[0].publicado === false, 'no se retira en la misma operación');
});
await prueba('Catálogo: guardar la ficha de un vendido lo deja siempre sin publicar', async () => {
  const { p, coche } = await panelConVendido(true);
  p.js(`showEdit('${V1}')`); await p.reposo();
  p.campos = fichaCoche({ publicado: 'true' });
  await p.js('saveVehicle()'); await p.reposo();
  exigir(coche().estado === 'vendido' && coche().publicado === false, 'sigue publicado');
});
await prueba('Catálogo: no se puede publicar un vendido desde el detalle, pero sí retirarlo', async () => {
  const { s, p, coche } = await panelConVendido(false);
  p.js(`showDetail('${V1}')`); await p.reposo();
  exigir(p.js('cocheAbierto()?.id') === V1, 'no abre la ficha');
  const ficha = q => q.js('hojaPrincipal(cocheAbierto())');
  exigir(!ficha(p).includes('Visible en tu web'), 'la ficha de un vendido sin publicar ofrece publicarlo');
  s.vigilar(null);
  await p.js(`updatePublicado('${V1}',true)`); await p.reposo();
  exigir(coche().publicado === false && !s.pasos.includes('vehiculos.update'), 'lo ha publicado');
  exigir(p.avisa('está vendido'), 'no avisa');
  exigir(p.js('coche(S.detailId).publicado') === false && !ficha(p).includes('Visible en tu web'), 'el panel lo enseña como publicado');
  const b = await panelConVendido(true);
  b.p.js(`showDetail('${V1}')`); await b.p.reposo();
  exigir(new RegExp(`aria-checked="true" data-id="${V1}" onclick="tocar\\(this,\\(\\)=>updatePublicado\\(this.dataset.id,false`).test(ficha(b.p)), 'un vendido que sigue publicado no se puede retirar desde la ficha');
  await b.p.js(`updatePublicado('${V1}',false)`);
  exigir(b.coche().publicado === false, 'no deja retirarlo');
});
await prueba('Catálogo: no se puede publicar un vendido desde el formulario de edición', async () => {
  const { p } = await panelConVendido(true);
  p.js(`showEdit('${V1}')`); await p.reposo();
  const f = p.els.app.innerHTML;
  exigir(leerCampos(p).publicado === 'false' && leerCampos(p).status === 'vendido', 'se abre como publicado o sin estar vendido');
  exigir(f.includes('Vendido') && f.includes('Devolver al stock'), 'no se enseña como vendido');
  exigir(!f.includes('Publicar en tu web') && !f.includes("ponerCampo('status'"), 'ofrece publicarlo o cambiar de estado');
  p.js(`acabarFormulario(); coche('${V1}').status='disponible'; showEdit('${V1}')`); await p.reposo();
  exigir(p.els.app.innerHTML.includes('Publicar en tu web') && p.els.app.innerHTML.includes("ponerCampo('status','reservado')"), 'no deja publicar uno que ya no está vendido');
});
await prueba('Catálogo: un vendido que vuelve a otro estado no se publica solo y avisa', async () => {
  for (const publicado of [false, true]) {
    const a = await panelConVendido(publicado);
    a.s.vigilar(null);
    a.p.js(`changeStatus('${V1}','disponible')`); await a.p.reposo();
    exigir(a.coche().estado === 'vendido' && !a.s.pasos.includes('vehiculos.update'), 'cambia de estado a mano y deja la venta contando');
    a.p.js(`devolverAlStock('${V1}')`); await a.p.reposo();
    exigir(/sin publicar en tu web/.test(ventanaDe(a.p)), 'no avisa de que queda sin publicar');
    a.p.js('confirmarDevolucion()'); await a.p.reposo();
    exigir(a.coche().estado === 'en_preparacion' && a.coche().publicado === false, 'se publica solo al devolverlo');
  }
  const b = await panelConVendido(false);
  b.p.js(`showEdit('${V1}')`); await b.p.reposo();
  b.p.campos = fichaCoche({ status: 'disponible' });
  await b.p.js('saveVehicle()'); await b.p.reposo();
  exigir(b.coche().estado === 'vendido' && b.coche().publicado === false, 'el formulario lo saca de vendido o lo publica');
  exigir(b.p.avisa('Devolver al stock'), 'el formulario no dice cómo devolverlo');
});
await prueba('Catálogo: cambiar entre estados sin venta no toca la publicación', async () => {
  const s = servidorConCoche(), p = await Panel.abrir(s);
  p.js(`changeStatus('${V1}','reservado')`); await p.reposo();
  exigir(s.t.vehiculos[0].estado === 'reservado' && s.t.vehiculos[0].publicado === true, 'ha cambiado la publicación');
  exigir(!p.avisos.some(a => a.includes('Publícalo')), 'avisa sin motivo');
});
await prueba('Ventas: "Descargar contrato" y el detalle funcionan con id numérico y con id de texto', async () => {
  for (const id of [7, '22222222-2222-4222-8222-222222222222']) {
    const s = servidorConCoche();
    s.t.ventas.push({ id, vehiculo_id: V1, marca: 'Seat', modelo: 'Ibiza', precio_venta: 7800, nombre_comprador: 'Compradora Prueba', dni_comprador: '00000000T', fecha_venta: '2026-03-15', numero_contrato: 'CONTRATO-1' });
    const p = await Panel.abrir(s);
    // El mismo texto que lleva el botón de la lista de ventas.
    const boton = p.js('mkVentaRow(ventasCache[0])').match(/redownloadContrato\('[^']*'\)/)?.[0];
    exigir(boton, 'no se encuentra el botón');
    p.js(boton);
    exigir(p.pdfs.length === 1, `no descarga el contrato (id ${typeof id === 'number' ? 'numérico' : 'de texto'})`);
    p.js(`openVentasDetail('${id}')`);
    exigir(p.els.homeContent.innerHTML.includes('Compradora Prueba') && p.js('S.ventasDetail') !== null, 'no abre el detalle');
  }
});
await prueba('Identificador del vehículo: válido y distinto en cada formulario, sin crypto.randomUUID', async () => {
  const p = await Panel.abrir(servidorConCoche());
  const ids = new Set(Array.from({ length: 200 }, () => p.js('initForm(null); fNewId')));
  exigir(ids.size === 200, 'identificadores repetidos');
  exigir([...ids].every(i => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(i)), 'formato no válido');
});

// ─── Volver a la pestaña ──────────────────────────────────────
const V2 = '33333333-3333-4333-8333-333333333333', DIA = 86400000;
console.log('\n── Volver a la pestaña ──');
// Mientras no se miraba, otra persona ha cambiado el precio y ha añadido un coche.
const cambiosDeOtro = s => {
  s.t.vehiculos[0].precio_venta = 9999;
  s.t.vehiculos.push({ ...clone(s.t.vehiculos[0]), id: V2, modelo: 'León', matricula: '1111BBB', fotos: [] });
};
const alDia = p => p.js('vehiclesCache.length') === 2 && p.js(`vehiclesCache.find(v=>v.id==='${V1}').salePrice`) === 9999;
async function panelEn(preparar = () => {}, s = servidorConCoche(), opciones) {
  const p = await Panel.abrir(s, undefined, opciones);
  preparar(p); await p.reposo();
  p.esperas = 0;
  return { s, p };
}
const conVisitas = () => {
  const s = servidorConCoche(), hace = d => new Date(Date.now() - d * DIA).toISOString();
  for (const d of [0, 0, 60, 200]) s.t.eventos_catalogo.push({ tipo: 'vista', vehiculo_id: V1, timestamp: hace(d) }, { tipo: 'visita_catalogo', vehiculo_id: null, timestamp: hace(d) });
  return s;
};
const textoWeb = p => p.els.webAnalyticsSection.innerHTML;
const periodosActivos = p => p.periodos.filter(b => b.classList.contains('active')).map(b => b.dataset.period).join();

for (const periodo of ['week', 'mes', '3m', '12m']) {
  await prueba(`Volver en Rendimiento web (${periodo}): se carga y conserva el periodo`, async () => {
    const { s, p } = await panelEn(q => q.js("setHomeTab('web')"), conVisitas());
    p.js(`applyWebPeriod('${periodo}')`);
    const antes = textoWeb(p);
    exigir(antes.includes('Rendimiento por vehículo'), 'la prueba no ha llegado a cargar la pantalla');
    await p.volver();
    exigir(!textoWeb(p).includes('Cargando datos'), 'se queda en "Cargando datos..."');
    exigir(textoWeb(p) === antes && periodosActivos(p) === periodo, `ha cambiado de periodo (${periodosActivos(p)})`);
    exigir(p.esperas === 0, 'tapa la pantalla');
    s.t.eventos_catalogo.push({ tipo: 'vista', vehiculo_id: V1, timestamp: new Date().toISOString() });
    await p.volver();
    exigir(textoWeb(p) !== antes && periodosActivos(p) === periodo, 'no actualiza las visitas');
  });
}
await prueba('Rendimiento web: se carga también si se llega redibujando toda la pantalla, con el periodo elegido', async () => {
  const { p } = await panelEn(q => q.js("setHomeTab('web')"), conVisitas());
  p.js("applyWebPeriod('3m')");
  p.js(`showEdit('${V1}')`); await p.reposo();
  exigir(!textoWeb(p) || p.els.app.innerHTML.includes('vForm'), 'la prueba no ha llegado a cambiar de pantalla');
  p.js("S.view='home'; render()"); await p.reposo();
  exigir(textoWeb(p).includes('Rendimiento por vehículo') && periodosActivos(p) === '3m', 'no se carga o pierde el periodo');
});
await prueba('Volver en Rendimiento web: conserva la búsqueda, el orden y "Ver todos"', async () => {
  const { p } = await panelEn(q => q.js("setHomeTab('web')"), conVisitas());
  p.els.webVehicleSearch = Object.assign(new Elemento(), { value: 'zzz' });
  p.els.webVehicleSort = Object.assign(new Elemento(), { value: 'dias' });
  p.els.webVerTodosBtn = new Elemento(); p.els.webVerTodosBtn.closest('div').style.display = 'none';
  await p.volver();
  exigir(p.els.webVehicleSearch.value === 'zzz' && p.els.webVehicleTbody.innerHTML.includes('Sin resultados para "zzz"'), 'pierde la búsqueda');
  exigir(p.els.webVehicleSort.value === 'dias', 'pierde el orden');
  exigir(p.els.webVerTodosBtn.closest('div').style.display === 'none', 'pierde "Ver todos"');
});
await prueba('Volver en Rendimiento web sin conexión: se queda lo que ya se veía', async () => {
  const { s, p } = await panelEn(q => q.js("setHomeTab('web')"), conVisitas());
  const antes = textoWeb(p);
  s.vigilar({ nombres: ['eventos_catalogo.select'] });
  await p.volver();
  exigir(textoWeb(p) === antes, 'borra los datos de la pantalla');
  exigir(p.avisos.some(a => a.includes('Error al cargar datos')), 'no avisa');
});

for (const esc of [anadir, editar]) {
  await prueba(`Volver con el formulario a medio escribir (${esc.nombre}): no se redibuja y al salir se actualiza`, async () => {
    const { s, p } = await panelEn(q => esc.preparar(q));
    const dibujos = p.dibujos.app;
    exigir(p.els.app.innerHTML.includes('id="vForm"'), 'la prueba no ha llegado al formulario');
    cambiosDeOtro(s);
    await p.volver(); await p.volver();
    exigir(p.dibujos.app === dibujos, 'redibuja el formulario y se pierde lo escrito');
    exigir(p.esperas === 0, 'tapa la pantalla');
    p.js('showDash()'); await p.reposo();
    exigir(alDia(p) && p.els.homeContent.innerHTML.includes('León'), 'al salir no actualiza los datos');
    exigir(p.esperas === 0, 'al salir tapa la pantalla');
  });
  await prueba(`Volver con el formulario a medio escribir (${esc.nombre}) y guardar: queda bien guardado`, async () => {
    const { s, p } = await panelEn(q => esc.preparar(q));
    await p.volver();
    await intentar(esc, p);
    exigir(!esc.abierto(p), 'el formulario sigue abierto');
    esc.final(s, p);
  });
}
await prueba('Volver y abrir el formulario antes de que lleguen los datos: no se redibuja', async () => {
  const { s, p } = await panelEn();
  const soltar = s.retener('vehiculos.cargar');
  cambiosDeOtro(s);
  await p.volver();
  editar.preparar(p); await p.reposo();
  const dibujos = p.dibujos.app;
  soltar(); await p.reposo();
  exigir(p.dibujos.app === dibujos && p.js('S.view') === 'form', 'redibuja el formulario');
  p.js('showDash()'); await p.reposo();
  exigir(alDia(p), 'al salir no actualiza los datos');
});
await prueba('Volver con la ventana de venta abierta: no se toca nada y al cerrarla se actualiza', async () => {
  const esc = vender(false), { s, p } = await panelEn(q => { q.js('render()'); esc.preparar(q); });
  const dibujos = p.dibujos.homeContent, ventana = p.els.soldModalBody.innerHTML;
  cambiosDeOtro(s);
  await p.volver();
  exigir(p.dibujos.homeContent === dibujos, 'redibuja la pantalla con la venta a medias');
  exigir(p.esperas === 0, 'tapa la pantalla');
  exigir(p.ventanaVenta && p.els.soldModalBody.innerHTML === ventana && p.js('_saleData.name') === 'Compradora Prueba', 'pierde los datos de la venta');
  p.js('closeSoldModal()'); await p.reposo();
  exigir(alDia(p) && p.dibujos.homeContent > dibujos, 'al cerrarla no actualiza los datos');
  exigir(p.esperas === 0, 'al cerrarla tapa la pantalla');
});
await prueba('Volver con la ventana de venta abierta y confirmar: una sola venta, bien guardada', async () => {
  const esc = vender(true), { s, p } = await panelEn(q => esc.preparar(q), servidorConCoche({ ventaAnterior: true }));
  await p.volver();
  await intentar(esc, p);
  esc.final(s, p);
});
for (const [esc, paso] of [[anadir, 'vehiculos.upsert'], [editar, 'vehiculos.update'], [vender(false), 'ventas.insert'], [vender(false), 'vehiculos.update']]) {
  await prueba(`Volver durante un guardado (${esc.nombre}, al ${nombrePaso(paso)}): sigue en marcha y se guarda una vez`, async () => {
    const { s, p } = await panelEn(q => esc.preparar(q));
    s.vigilar(null);
    const soltar = s.retener(paso);
    esc.hacer(p); await p.reposo();
    exigir(s.pasos.includes(paso) && p.visible('loadingOverlay'), 'la prueba no ha llegado al guardado');
    const dibujos = { ...p.dibujos };
    await p.volver();
    exigir(p.visible('loadingOverlay'), 'quita la espera con el guardado a medias');
    exigir(igual({ ...p.dibujos }, dibujos) && esc.abierto(p), 'redibuja la pantalla con el guardado a medias');
    esc.hacer(p); await p.reposo();
    soltar(); await p.reposo();
    exigir(!esc.abierto(p) && !p.visible('loadingOverlay'), 'no termina');
    esc.final(s, p);
    exigir(s.pasos.filter(x => x === 'historial_estados.insert').length === 1, 'se ha guardado más de una vez');
  });
}
await prueba('Volver durante un guardado que falla: el formulario sigue ahí y se puede reintentar', async () => {
  const { s, p } = await panelEn(q => editar.preparar(q));
  const soltar = s.retener('gastos.select');
  s.vigilar({ nombres: ['gastos.insert'] });
  editar.hacer(p); await p.reposo();
  const dibujos = p.dibujos.app;
  await p.volver();
  soltar(); await p.reposo();
  exigir(p.dibujos.app === dibujos && editar.abierto(p), 'redibuja el formulario');
  s.vigilar(null);
  await intentar(editar, p);
  editar.final(s, p);
});
await prueba('Volver durante un guardado sin pantalla de espera (publicar): no lo pisa una respuesta antigua', async () => {
  const { s, p } = await panelEn(q => q.js(`showDetail('${V1}')`));
  const soltar = s.retener('vehiculos.cargar'); // la respuesta lleva todavía "publicado"
  await p.volver();
  p.js(`updatePublicado('${V1}',false)`); await p.reposo();
  exigir(s.t.vehiculos[0].publicado === false, 'la prueba no ha llegado a guardar');
  s.t.vehiculos[0].precio_venta = 9999;
  soltar(); await p.reposo();
  exigir(p.js('vehiclesCache[0].publicado') === false, 'vuelve a salir como publicado');
});

for (const [nombre, abrir] of [['Inicio', "setHomeTab('metricas')"], ['Vehículos', "S.filter='all'; S.sortCol='pvp'; S.q='seat'; render()"], ['Ventas', "S.ventasPeriod='año'; setHomeTab('ventas')"], ['detalle del vehículo', `showDetail('${V1}')`]]) {
  await prueba(`Volver en ${nombre}: actualiza sin tapar la pantalla y conserva el sitio y los filtros`, async () => {
    const { s, p } = await panelEn(q => q.js(abrir));
    const estado = () => p.js('JSON.stringify(S)'), antes = estado();
    p.ctx.scrollY = 640;
    cambiosDeOtro(s);
    await p.volver();
    exigir(alDia(p), 'no actualiza los datos');
    exigir(p.esperas === 0, 'tapa la pantalla');
    exigir(estado() === antes, 'cambia los filtros o la pantalla');
    exigir(p.ctx.scrollY === 640 && !p.els.app.style.minHeight, 'mueve la pantalla');
  });
}
await prueba('Volver mientras se escribe en el buscador: el cursor sigue en su sitio', async () => {
  const { p } = await panelEn(q => q.js("S.q='se'; render()"));
  p.ctx.document.activeElement = Object.assign(new Elemento(), { id: 'searchInp', selectionStart: 1, selectionEnd: 2 });
  await p.volver();
  exigir(igual(p.els.searchInp?.cursor, [1, 2]) && p.js('S.q') === 'se', 'pierde el cursor o lo escrito');
});
await prueba('Volver en el detalle de una venta: los adjuntos se cargan', async () => {
  const s = servidorConCoche({ ventaAnterior: true }), id = s.t.ventas[0].id;
  const { p } = await panelEn(q => q.js(`openVentasDetail('${id}')`), s);
  const adjuntos = () => p.els[`ventaAdjuntos-${id}`].innerHTML;
  exigir(adjuntos().includes('Sin documentos'), 'la prueba no ha llegado a cargarlos');
  await p.volver();
  exigir(adjuntos().includes('Sin documentos'), 'se quedan en "Cargando adjuntos…"');
});
await prueba('Volver sin conexión: avisa y la pantalla se queda como estaba', async () => {
  const { s, p } = await panelEn(q => q.js('render()'));
  const antes = p.els.homeContent.innerHTML;
  s.vigilar({ nombres: ['vehiculos.cargar'] });
  await p.volver();
  exigir(p.els.homeContent.innerHTML === antes && p.js('vehiclesCache.length') === 1, 'pierde lo que se veía');
  exigir(p.avisos.filter(a => a.includes('Error al cargar datos')).length >= 1, 'no avisa');
});
for (const [nombre, abrir] of [['en Vehículos', 'render()'], ['con el formulario abierto', `showEdit('${V1}')`]]) {
  await prueba(`Sesión caducada al volver ${nombre}: pide entrar y al entrar carga todo`, async () => {
    const { s, p } = await panelEn(q => q.js(abrir));
    s.sesion = null;
    await p.volver();
    exigir(p.visible('loginScreen') && !p.visible('appContainer'), 'no muestra la pantalla de acceso');
    cambiosDeOtro(s);
    s.sesion = {}; s.avisarSesion('SIGNED_IN', s.sesion); await p.reposo();
    exigir(!p.visible('loginScreen') && p.visible('appContainer') && alDia(p), 'al entrar no carga el panel');
    exigir(p.esperas > 0 && !p.visible('loadingOverlay'), 'al entrar no se ve la carga o se queda puesta');
  });
  await prueba(`Sesión rechazada por el servidor al volver ${nombre}: pide entrar y lo explica`, async () => {
    const { s, p } = await panelEn(q => q.js(abrir));
    s.vigilar({ nombres: ['vehiculos.cargar'], mensaje: 'JWT expired' });
    await p.volver();
    exigir(p.visible('loginScreen') && !p.visible('appContainer'), 'no muestra la pantalla de acceso');
    exigir(p.els.loginError.textContent.includes('ha caducado'), 'no lo explica');
  });
}

// ─── Guardados sueltos de la ficha: precio, notas y un gasto ──
// Cada uno escribe solo su campo o su fila, y nada se da por guardado hasta que la base lo confirma.
console.log('\n── Ficha al lado de la lista ──');
const V9 = '22222222-2222-4222-8222-222222222222';
const conDosCoches = () => {
  const s = servidorConCoche();
  s.t.vehiculos.push({ id: V9, marca: 'Ford', modelo: 'Focus', anio: 2019, estado: 'disponible', precio_compra: 4000, precio_venta: 6000, publicado: true, notas: 'Nota de V9', fotos: [], created_at: '2026-01-11T10:00:00Z' });
  s.insertar('gastos', { vehiculo_id: V9, concepto: 'Lavado', importe: 20, categoria: null });
  return s;
};
const enFicha = (servidor = conDosCoches()) => panelEn(q => q.js(`showDetail('${V1}')`), servidor);
const borradorDe = (p, id) => JSON.parse(p.js(`JSON.stringify(_borradores['${id}']||{})`));
const enPanel = (p, id = V1) => JSON.parse(p.js(`JSON.stringify(coche('${id}'))`));
const escribir = (p, campo, texto, id = V1) => p.js(`${{ precio: 'escribirPrecio', notas: 'escribirNotas' }[campo] || 'escribirGasto'}({dataset:{id:'${id}',escribe:'${campo}'},value:${JSON.stringify(texto)}})`);
// Todo lo que hay en la base menos lo que ese guardado puede cambiar.
const resto = (s, ...quita) => JSON.stringify({ ...s.t, vehiculos: s.t.vehiculos.map(v => (v.id === V1 ? Object.fromEntries(Object.entries(v).filter(([k]) => !['updated_at', ...quita].includes(k))) : v)) });
const sueltos = {
  Precio: {
    paso: 'vehiculos.update', campo: 'precio', columna: 'precio_venta', exito: 'Precio guardado',
    escribir(p) { p.js(`cambiarPrecio('${V1}')`); escribir(p, 'precio', '7.500 €'); },
    hacer: p => p.js(`guardarPrecio('${V1}')`),
    guardado: s => s.t.vehiculos[0].precio_venta === 7500, enPanel: p => enPanel(p).salePrice === 7500,
    escrito: b => b.precio?.texto === '7.500 €' && !!b.precio.error,
  },
  Notas: {
    paso: 'vehiculos.update', campo: 'notas', columna: 'notas', exito: 'Notas guardadas',
    escribir: p => escribir(p, 'notas', 'Falta la segunda llave'),
    hacer: p => p.js(`guardarNotas('${V1}')`),
    guardado: s => s.t.vehiculos[0].notas === 'Falta la segunda llave', enPanel: p => enPanel(p).notes === 'Falta la segunda llave',
    escrito: b => b.notas?.texto === 'Falta la segunda llave' && !!b.notas.error,
  },
  Gasto: {
    paso: 'gastos.upsert', campo: 'gasto', exito: 'Gasto añadido',
    escribir(p) { p.js(`anadirGasto('${V1}')`); escribir(p, 'concepto', 'Ruedas'); escribir(p, 'importe', '1.200,50'); },
    hacer: p => p.js(`guardarGasto('${V1}')`),
    guardado: s => igual(listaGastos(s, V1), [...VIEJOS, 'Ruedas:1200.5']), enPanel: p => enPanel(p).expenses.filter(e => e.concept === 'Ruedas' && e.amount === 1200.5).length === 1,
    escrito: b => b.gasto?.concepto === 'Ruedas' && b.gasto.importe === '1.200,50' && !!b.gasto.error,
  },
};
for (const [nombre, x] of Object.entries(sueltos)) {
  // Lo que no debe cambiar nunca: el resto del coche, los otros coches, las ventas y los gastos que ya había.
  const intacto = s => { const g = s.t.gastos; s.t.gastos = g.filter(e => e.concepto !== 'Ruedas'); const r = resto(s, x.columna); s.t.gastos = g; return r; };
  const quedaBien = (s, p, antes) => {
    exigir(x.guardado(s), 'no queda guardado una sola vez');
    exigir(x.enPanel(p), 'el panel no lo enseña');
    exigir(intacto(s) === antes, 'ha cambiado algo más');
    exigir(!borradorDe(p, V1)[x.campo], 'sigue como si estuviera sin guardar');
    exigir(p.avisos.includes(x.exito), 'no avisa de que se ha guardado');
    exigir(p.js('_enCurso.size') === 0 && p.js('_rapidos') === 0, 'se queda bloqueado');
    exigir(p.esperas === 0, 'tapa la pantalla');
  };
  await prueba(`${nombre}: se guarda y no cambia nada más`, async () => {
    const { s, p } = await enFicha(), antes = intacto(s);
    s.vigilar(null); x.escribir(p); await intentar(x, p);
    exigir(igual(s.pasos, [x.paso]), `pasos: ${s.pasos}`);
    quedaBien(s, p, antes);
  });
  for (const [caso, fallo, llega] of [['con error', { nombres: [x.paso], modo: 'no llega' }, false], ['respuesta perdida', { en: 0, modo: 'llega sin respuesta' }, true]]) {
    await prueba(`${nombre}: ${caso} → avisa, conserva lo escrito y el reintento lo deja bien`, async () => {
      const { s, p } = await enFicha(), antes = intacto(s);
      s.vigilar(fallo); x.escribir(p); await intentar(x, p);
      exigir(x.guardado(s) === llega, 'la prueba no ha simulado bien el fallo');
      exigir(x.escrito(borradorDe(p, V1)), 'pierde lo escrito o no dice que ha fallado');
      exigir(!x.enPanel(p) && !p.avisos.includes(x.exito), 'lo enseña como guardado');
      exigir(intacto(s) === antes, 'ha cambiado algo más');
      s.vigilar(null); await intentar(x, p);
      quedaBien(s, p, antes);
    });
  }
  await prueba(`${nombre}: doble clic → un solo guardado`, async () => {
    const { s, p } = await enFicha(), antes = intacto(s);
    const soltar = s.retener(x.paso); s.vigilar(null); x.escribir(p);
    x.hacer(p); x.hacer(p); await p.reposo(); x.hacer(p); await p.reposo();
    soltar(); await p.reposo();
    exigir(s.pasos.filter(n => n === x.paso).length === 1, `se ha enviado ${s.pasos.length} veces`);
    quedaBien(s, p, antes);
  });
  await prueba(`${nombre}: falla cuando ya se está en otro coche → el aviso dice de cuál es y lo escrito sigue`, async () => {
    const { s, p } = await enFicha(), soltar = s.retener(x.paso);
    const paso = s.paso; s.paso = async (n, f) => { if (n !== x.paso) return paso.call(s, n, f); await s.freno?.espera; return { data: null, error: { message: 'Failed to fetch' } }; };
    x.escribir(p); x.hacer(p); await p.reposo();
    p.js(`showDetail('${V9}')`); await p.reposo(); soltar(); await p.reposo();
    exigir(p.avisos.some(a => a.startsWith('No se ha') && a.includes('Seat Ibiza')), 'no dice de qué coche es');
    exigir(x.escrito(borradorDe(p, V1)) && igual(borradorDe(p, V9), {}), 'pierde lo escrito o lo pasa a otro coche');
  });
  await prueba(`${nombre}: se cambia de coche a medio guardar → queda en el suyo`, async () => {
    const { s, p } = await enFicha(), antes = intacto(s);
    const soltar = s.retener(x.paso); x.escribir(p); x.hacer(p); await p.reposo();
    p.js(`showDetail('${V9}')`); await p.reposo();
    soltar(); await p.reposo();
    exigir(p.js('S.detailId') === V9, 'cambia de ficha');
    quedaBien(s, p, antes);
  });
  await prueba(`${nombre}: volver a la pestaña con algo escrito no lo borra ni lo guarda solo`, async () => {
    const { s, p } = await enFicha();
    x.escribir(p); const escrito = JSON.stringify(borradorDe(p, V1)), antes = JSON.stringify(s.t.gastos);
    s.t.vehiculos[0].color = 'Rojo';
    await p.volver();
    exigir(enPanel(p).color === 'Rojo', 'no actualiza los datos');
    exigir(JSON.stringify(borradorDe(p, V1)) === escrito, 'pierde lo escrito');
    exigir(!x.guardado(s) && JSON.stringify(s.t.gastos) === antes, 'lo guarda sin pedirlo');
  });
  for (const [desde, recargar] of [['volver a la pestaña', p => p.volver()], ['una recarga completa', async p => { p.js('loadData()'); await p.reposo(); p.esperas = 0; }]]) {
    await prueba(`${nombre}: una respuesta pedida antes de guardar no lo deshace (${desde})`, async () => {
      const { s, p } = await enFicha(), antes = intacto(s);
      const soltar = s.retener('vehiculos.cargar', 'gastos.cargar');
      await recargar(p);
      x.escribir(p); await intentar(x, p);
      soltar(); await p.reposo(); p.esperas = 0; // la recarga completa sí tapa la pantalla
      quedaBien(s, p, antes);
    });
  }
  await prueba(`${nombre}: la base no confirma ninguna fila → cuenta como fallo`, async () => {
    const { s, p } = await enFicha();
    x.escribir(p);
    const paso = s.paso; s.paso = async (n, f) => (n === x.paso ? { data: [], error: null } : paso.call(s, n, f));
    await intentar(x, p);
    exigir(x.escrito(borradorDe(p, V1)) && !x.enPanel(p) && !p.avisos.includes(x.exito), 'lo da por guardado');
  });
  for (const [accion, abrir, abierto] of [['Editar', `showEdit('${V1}')`, p => p.js('S.view') === 'form'], ['Vender', `venderCoche('${V1}')`, p => p.js('_saleVehicleId') === V1 && p.ventanaVenta]]) {
    await prueba(`${nombre}: ${accion} espera a que termine el guardado`, async () => {
      const { s, p } = await enFicha();
      p.els.soldModal ??= new Elemento(); p.els.soldModal.classList.add('hidden');
      const soltar = s.retener(x.paso); x.escribir(p); x.hacer(p); await p.reposo();
      p.js(abrir); await p.reposo();
      exigir(!abierto(p), 'se abre con los datos de antes');
      soltar(); await p.reposo();
      exigir(abierto(p) && x.enPanel(p), 'no se abre al terminar');
    });
    await prueba(`${nombre}: si falla el guardado, ${accion} no se abre`, async () => {
      const { s, p } = await enFicha();
      p.els.soldModal ??= new Elemento(); p.els.soldModal.classList.add('hidden');
      s.vigilar({ nombres: [x.paso], modo: 'no llega' }); x.escribir(p); x.hacer(p);
      p.js(abrir); await p.reposo();
      exigir(!abierto(p) && x.escrito(borradorDe(p, V1)), 'sigue adelante sin lo escrito');
    });
  }
}
await prueba('Importes: acepta los formatos normales y rechaza el resto', async () => {
  const { p } = await enFicha(), lee = t => p.js(`leerImporte(${JSON.stringify(t)})`);
  for (const [t, n] of [['22.500', 22500], ['22500', 22500], ['22.500 €', 22500], [' 22.500€ ', 22500], ['22.499,50', 22499.5], ['1.234.567', 1234567], ['0,50', 0.5], ['12,5', 12.5]]) exigir(lee(t) === n, `"${t}" da ${lee(t)}`);
  for (const t of ['', '   ', '0', '0,00', '-5', '−5', 'abc', '22.50', '22.5000', '12a', '1,234', '1e5', 'Infinity', '22,500.00', '€', '.500', '0.500']) exigir(lee(t) === null, `"${t}" da ${lee(t)}`);
});
await prueba('Céntimos: se ven en la ficha y en Gastos si los hay, el campo enseña el valor exacto y la lista no cambia', async () => {
  const servidor = conDosCoches(); servidor.t.vehiculos[0].precio_venta = 22499.5; servidor.t.gastos[0].importe = 65.4;
  const { p } = await enFicha(servidor), hoja = f => p.js(`${f}(coche('${V1}'))`);
  for (const [n, t] of [[65, '65'], [65.4, '65,40'], [1234.56, '1.234,56'], [-1200.5, '−1.200,50'], [0.999, '1'], [-0.001, '0'], [null, '0'], [0.1 + 0.2, '0,30']]) exigir(p.js(`conCentimos(${n})`) === t, `${n} da ${p.js(`conCentimos(${n})`)}`);
  exigir(hoja('hojaPrincipal').includes('22.499,50 €'), 'el precio de la ficha');
  for (const t of ['>65,40 €', '>300 €', '>365,40 €', '>5.365,40 €', '>17.134,10 €', '>22.499,50 €']) exigir(hoja('hojaGastos').includes(t), `en Gastos falta ${t}`);
  exigir(!p.js(`filaVehiculo(coche('${V1}'))`).includes(',50') && p.js(`filaVehiculo(coche('${V1}'))`).includes('22.500 €'), 'la lista');
  p.js(`cambiarPrecio('${V1}')`);
  exigir(borradorDe(p, V1).precio.texto === '22.499,50', `el campo enseña ${borradorDe(p, V1).precio.texto}`);
});
await prueba('Céntimos: en las facturas, base más IVA da siempre el total que se enseña', async () => {
  const { p } = await enFicha(); let vistos = 0;
  for (const n of [122499.5, 22499.5, 8000, 7999.99, 0.5, 1234.56, 65.4, 19999.95]) {
    p.js(`Object.assign(coche('${V1}'),{salePrice:${n},purchasePrice:${n},ivaChecked:true,compra_con_iva:true})`);
    const h = p.js(`hojaGastos(coche('${V1}'))`), valor = (t, l) => Math.round(100 * p.js(`leerImporte(${JSON.stringify(h.slice(h.indexOf(t)).split(l)[1].match(/<dd[^>]*>([^<]+)</)[1])})`));
    exigir(valor('Factura con IVA', 'Base imponible') + valor('Factura con IVA', 'IVA 21 %') === valor('Factura con IVA', 'Precio al cliente'), `venta de ${n}`);
    exigir(valor('Compra con IVA', 'Base imponible') + valor('Compra con IVA', 'IVA 21 %') === Math.round(n * 100), `compra de ${n}`); vistos++;
  }
  exigir(vistos === 8, 'no se han mirado todos');
});
await prueba('Precio y gasto: con un valor no válido no se envía nada y lo escrito sigue', async () => {
  const { s, p } = await enFicha(); s.vigilar(null);
  for (const t of ['', '0', '-100', 'mucho']) { p.js(`cambiarPrecio('${V1}')`); escribir(p, 'precio', t); await intentar(sueltos.Precio, p); exigir(borradorDe(p, V1).precio?.texto === t && borradorDe(p, V1).precio.error, `precio "${t}"`); }
  for (const [c, i] of [['', '10'], ['Ruedas', ''], ['Ruedas', '0'], ['Ruedas', '-3']]) { p.js(`anadirGasto('${V1}')`); escribir(p, 'concepto', c); escribir(p, 'importe', i); await intentar(sueltos.Gasto, p); exigir(borradorDe(p, V1).gasto?.importe === i && borradorDe(p, V1).gasto.error, `gasto "${c}" "${i}"`); }
  exigir(s.pasos.length === 0 && enPanel(p).salePrice === 8000, 'ha enviado algo');
});
await prueba('Notas: escribir en un coche y pasar a otro las guarda en el suyo', async () => {
  const { s, p } = await enFicha();
  escribir(p, 'notas', 'Solo de V1'); p.js(`showDetail('${V9}')`); await p.reposo();
  exigir(s.t.vehiculos[0].notas === 'Solo de V1' && s.t.vehiculos[1].notas === 'Nota de V9', 'acaban en otro coche');
});
await prueba('Notas: lo que se escribe durante el guardado también se guarda', async () => {
  const { s, p } = await enFicha(), soltar = s.retener('vehiculos.update');
  escribir(p, 'notas', 'Uno'); p.js(`guardarNotas('${V1}')`); await p.reposo();
  escribir(p, 'notas', 'Uno y dos'); p.js(`guardarNotas('${V1}')`);
  soltar(); await p.reposo();
  exigir(s.t.vehiculos[0].notas === 'Uno y dos' && enPanel(p).notes === 'Uno y dos' && !borradorDe(p, V1).notas, `queda "${s.t.vehiculos[0].notas}"`);
});
await prueba('Notas: vaciarlas las borra, y sin cambios no se envía nada', async () => {
  const { s, p } = await enFicha(); s.vigilar(null);
  escribir(p, 'notas', 'Nota de V9', V9); p.js(`guardarNotas('${V9}')`); await p.reposo();
  exigir(s.pasos.length === 0, 'guarda sin haber cambios');
  escribir(p, 'notas', '  ', V9); p.js(`guardarNotas('${V9}')`); await p.reposo();
  exigir(s.t.vehiculos[1].notas === null, 'no se vacían');
});
await prueba('Gasto: respuesta perdida y al volver a la pestaña aparece → se da por guardado, sin repetirlo', async () => {
  const { s, p } = await enFicha();
  s.vigilar({ en: 0, modo: 'llega sin respuesta' }); sueltos.Gasto.escribir(p); await intentar(sueltos.Gasto, p);
  s.vigilar(null); await p.volver();
  exigir(!borradorDe(p, V1).gasto && sueltos.Gasto.guardado(s) && sueltos.Gasto.enPanel(p), 'queda pendiente o repetido');
});
await prueba('Gasto: respuesta perdida, se cambia lo escrito y se recarga → son dos gastos y no se pisa el primero', async () => {
  const { s, p } = await enFicha();
  s.vigilar({ en: 0, modo: 'llega sin respuesta' }); sueltos.Gasto.escribir(p); await intentar(sueltos.Gasto, p);
  s.vigilar(null); escribir(p, 'concepto', 'Batería'); await p.volver();
  await intentar(sueltos.Gasto, p);
  exigir(igual(listaGastos(s, V1), ['Batería:1200.5', ...VIEJOS, 'Ruedas:1200.5'].sort()), listaGastos(s, V1).join(', '));
});

// ─── Vendidos en ordenador ────────────────────────────────────
console.log('\n── Devolver al stock ──');
const VENTA = { vehiculo_id: V1, marca: 'Seat', modelo: 'Ibiza', nombre_comprador: 'Compradora Prueba', precio_venta: 7800, fecha_venta: '2026-03-15', numero_contrato: 'CONTRATO-1', created_at: '2026-03-15T10:00:00Z' };
function conVendido({ ventas = [{ id: 7, ...VENTA }], archivado = false, adjuntos = [] } = {}) {
  const s = conDosCoches();
  Object.assign(s.t.vehiculos[0], { estado: 'vendido', publicado: false, archivado, precio_venta_final: 7800, fecha_venta: '2026-03-15' });
  s.t.ventas.push(...clone(ventas), { id: 900, ...VENTA, vehiculo_id: V9, nombre_comprador: 'De otro coche' });
  adjuntos.forEach(a => s.archivos.add(a));
  return s;
}
// La ventana se crea entera cada vez que cambia: la última es la que se ve.
const ventasDe = (s, id) => s.t.ventas.filter(x => x.vehiculo_id === id).map(x => x.id);
const pendienteDe = p => p.recuerdo.getItem('stockdrive_devolucion_' + V1);
async function pedirDevolver(p) { p.js(`devolverAlStock('${V1}')`); await p.reposo(); }
async function confirmarDevolver(p) { p.js('confirmarDevolucion()'); await p.reposo(); }
const devuelto = (s, p, quedan = [], enWeb = false) => {
  const v = s.t.vehiculos[0], h = s.t.historial_estados.filter(x => x.vehiculo_id === V1);
  exigir(v.estado === 'en_preparacion' && v.publicado === enWeb && v.precio_venta_final === null && v.fecha_venta === null && !v.archivado, 'el coche no ha quedado bien');
  exigir(igual(ventasDe(s, V1), quedan), `ventas del coche: ${ventasDe(s, V1)}`);
  exigir(igual(ventasDe(s, V9), [900]), 'ha tocado la venta de otro coche');
  exigir(h.length === 1 && h[0].estado_anterior === 'vendido' && h[0].estado_nuevo === 'en_preparacion', `anotaciones en el historial: ${h.length}`);
  exigir(v.precio_compra === 5000 && v.precio_venta === 8000 && igual(listaGastos(s, V1), VIEJOS), 'ha cambiado algo más del coche');
  exigir(!pendienteDe(p) && p.js(`devolucionAMedias('${V1}')`) === null, 'sigue como pendiente');
  exigir(p.js(`coche('${V1}').status`) === 'en_preparacion' && p.js(`ventasCache.filter(x=>x.vehiculo_id==='${V1}').length`) === quedan.length, 'el panel no lo refleja');
  exigir(p.pdfs.length === 0 && p.ofertaContrato.length === 0, 'ha tocado el contrato');
};
let pasosDevolver = [];
await prueba('Devolver: caso normal, con el texto y los datos de la venta', async () => {
  const s = conVendido(), { p } = await enFicha(s);
  await pedirDevolver(p);
  const w = ventanaDe(p);
  for (const t of ['¿Devolver Seat Ibiza al stock?', 'Vendido a Compradora Prueba, por 7.800 €.', 'Se quita la venta de tus cifras y el coche vuelve a En preparación, sin publicar en tu web.', 'Si necesitas el contrato, descárgalo antes desde Ver la venta.']) exigir(w.includes(t), `falta "${t}"`);
  exigir(!w.includes('adjunto') && !w.includes('archivado'), 'avisa de algo que no hay');
  exigir(s.t.vehiculos[0].estado === 'vendido' && s.t.ventas.length === 2, 'ha cambiado algo antes de confirmar');
  const antes = p.js('ventasCache.length');
  s.vigilar(null); p.js('confirmarDevolucion()'); await p.reposo(); pasosDevolver = s.pasos.slice(0, s.pasos.indexOf('ventas.delete') + 2);
  exigir(igual(pasosDevolver, ['vehiculos.select', 'ventas.cargar', 'historial_estados.select', 'vehiculos.update', 'historial_estados.select', 'historial_estados.insert', 'ventas.delete', 'ventas.cargar']), `pasos: ${pasosDevolver}`);
  devuelto(s, p);
  exigir(p.js('ventasCache.length') === antes - 1, 'la venta sigue en las cifras');
  exigir(!s.t.historial_estados[0].nota.includes('Compradora') && s.t.historial_estados[0].nota.includes('venta 7'), 'la anotación no es la prevista');
  exigir(s.pasos.indexOf('vehiculos.update') < s.pasos.indexOf('historial_estados.insert') && s.pasos.indexOf('historial_estados.insert') < s.pasos.indexOf('ventas.delete'), 'el orden no es coche, historial y venta');
});
for (const en of pasosDevolver.keys()) for (const modo of MODOS) for (const recargar of [false, true]) {
  await prueba(`Devolver: fallo en el paso ${en + 1}, ${modo}${recargar ? ', y se recarga la página' : ''} → se reintenta y queda bien`, async () => {
    const s = conVendido(); let { p } = await enFicha(s);
    await pedirDevolver(p);
    s.vigilar({ en, modo }); await confirmarDevolver(p); s.vigilar(null);
    const v = s.t.vehiculos[0], cambiado = v.estado === 'en_preparacion', quedan = ventasDe(s, V1).length;
    exigir(quedan === 1 || cambiado, 'la venta se ha quitado antes que el coche');
    exigir(igual(ventasDe(s, V9), [900]), 'ha tocado la venta de otro coche');
    if (pendienteDe(p) || !cambiado) {
      exigir(!p.avisos.some(a => a.includes('vuelve a estar')) && ventanaDe(p).includes('Reintentar'), 'no dice que ha fallado');
      if (recargar) p = await Panel.abrir(s, p.sesion, { recuerdo: p.recuerdo });
      if (recargar) { p.js(`showDetail('${V1}')`); await p.reposo(); }
      if (recargar && cambiado) exigir(p.js(`hojaPrincipal(coche('${V1}'))`).includes('Reintentar'), 'tras recargar no avisa de que falta algo');
      s.vigilar(null);
      if (recargar) await pedirDevolver(p);
      if (pendienteDe(p) || s.t.vehiculos[0].estado === 'vendido') await confirmarDevolver(p);
      if (cambiado) exigir(!s.pasos.includes('vehiculos.update'), 'repite el cambio del coche');
    }
    devuelto(s, p);
  });
}
await prueba('Devolver: error en el coche → no cambia nada y se puede reintentar', async () => {
  const s = conVendido(), { p } = await enFicha(s);
  await pedirDevolver(p); s.vigilar({ nombres: ['vehiculos.update'] }); await confirmarDevolver(p);
  exigir(s.t.vehiculos[0].estado === 'vendido' && s.t.vehiculos[0].precio_venta_final === 7800 && ventasDe(s, V1).length === 1 && !s.t.historial_estados.length, 'ha cambiado algo');
  exigir(ventanaDe(p).includes('No ha cambiado nada'), 'no lo explica');
  s.vigilar(null); await confirmarDevolver(p); devuelto(s, p);
});
await prueba('Devolver: error en la venta → lo dice claro, no deja vender y el reintento repite solo la venta', async () => {
  const s = conVendido(), { p } = await enFicha(s);
  await pedirDevolver(p); s.vigilar({ nombres: ['ventas.delete'] }); await confirmarDevolver(p);
  const dice = 'El coche ya está en preparación, pero la venta a Compradora Prueba sigue contando en tus cifras.';
  exigir(ventanaDe(p).includes(dice) && p.js(`hojaPrincipal(coche('${V1}'))`).includes(dice), 'no lo dice en la ventana y en la ficha');
  p.js('closeDelModal()'); p.els.soldModal.classList.add('hidden');
  p.js(`venderCoche('${V1}')`); exigir(!p.ventanaVenta && p.avisos.some(a => a.includes('termina de quitar la venta')), 'deja vender');
  s.vigilar(null); await pedirDevolver(p);
  exigir(igual(s.pasos.filter(x => !x.endsWith('.cargar')), ['ventas.delete']), `repite ${s.pasos}`);
  devuelto(s, p);
});
await prueba('Devolver: doble clic → una sola vez', async () => {
  const s = conVendido(), { p } = await enFicha(s);
  await pedirDevolver(p); s.vigilar(null);
  p.js(`confirmarDevolucion(); confirmarDevolucion(); devolverAlStock('${V1}'); closeDelModal(); confirmarDevolucion()`); await p.reposo();
  for (const x of ['vehiculos.update', 'historial_estados.insert', 'ventas.delete']) exigir(s.pasos.filter(y => y === x).length === 1, `${x} más de una vez`);
  devuelto(s, p);
});
const UUID_A = 'aaaaaaaa-0000-4000-8000-000000000001', UUID_B = 'bbbbbbbb-0000-4000-8000-000000000002';
for (const [nombre, vieja, nueva] of [
  ['decide cuándo se registró, no la fecha de venta', { id: 9, created_at: '2026-02-01T10:00:00Z', fecha_venta: '2026-12-01' }, { id: 7, created_at: '2026-03-15T10:00:00Z', fecha_venta: '2026-01-01' }],
  ['si empatan, decide el número', { id: 9, created_at: '2026-03-15T10:00:00Z' }, { id: 10, created_at: '2026-03-15T10:00:00Z' }],
  ['si falta la fecha de registro, decide el número', { id: 9, created_at: undefined }, { id: 10, created_at: undefined }],
  ['identificadores de texto', { id: UUID_B, created_at: '2026-02-01T10:00:00Z' }, { id: UUID_A, created_at: '2026-03-15T10:00:00Z' }],
  ['identificadores de texto que empatan', { id: UUID_A, created_at: '2026-03-15T10:00:00Z' }, { id: UUID_B, created_at: '2026-03-15T10:00:00Z' }],
]) await prueba(`Devolver con dos ventas: ${nombre} → solo se quita la más reciente`, async () => {
  for (const alReves of [false, true]) {
    const dos = [{ ...VENTA, nombre_comprador: 'Comprador antiguo', ...vieja }, { ...VENTA, ...nueva }], s = conVendido({ ventas: alReves ? dos.reverse() : dos }), { p } = await enFicha(s);
    await pedirDevolver(p);
    exigir(ventanaDe(p).includes('Compradora Prueba') && ventanaDe(p).includes('otra venta registrada'), 'no enseña la actual o no avisa de la otra');
    await confirmarDevolver(p); devuelto(s, p, [vieja.id]);
  }
});
await prueba('Devolver: la venta o el coche cambian desde otro sitio → no toca nada', async () => {
  for (const cambio of [s => s.t.ventas.push({ id: 50, ...VENTA, created_at: '2026-04-01T10:00:00Z' }), s => { s.t.vehiculos[0].estado = 'reservado'; }]) {
    const s = conVendido(), { p } = await enFicha(s);
    await pedirDevolver(p); cambio(s); const antes = JSON.stringify(s.t); await confirmarDevolver(p);
    exigir(JSON.stringify(s.t) === antes && ventanaDe(p).includes('No se ha tocado nada') && !pendienteDe(p), 'ha seguido');
  }
});
await prueba('Devolver: si no se puede comprobar la venta o sus archivos, no deja confirmar', async () => {
  for (const paso of ['ventas.cargar', 'foto.listar', 'vehiculos.select']) {
    const s = conVendido(), { p } = await enFicha(s);
    s.vigilar({ nombres: [paso] }); await pedirDevolver(p); await confirmarDevolver(p);
    exigir(!s.pasos.includes('vehiculos.update') && ventanaDe(p).includes('No se ha tocado nada'), `sigue sin saberlo (${paso})`);
    s.vigilar(null); await confirmarDevolver(p); exigir(s.t.vehiculos[0].estado === 'vendido', 'reintentar confirma sin enseñar la venta');
    await confirmarDevolver(p); devuelto(s, p);
  }
});
await prueba('Devolver: con archivos adjuntos avisa, los enlaza y no borra ninguno', async () => {
  const s = conVendido({ adjuntos: ['ventas/7/contrato firmado.pdf', 'ventas/7/dni.jpg', 'ventas/7/.vacio', 'ventas/70/otro.pdf'] }), { p } = await enFicha(s), antes = [...s.archivos];
  await pedirDevolver(p); const w = ventanaDe(p);
  exigir(w.includes('Tiene 2 archivos adjuntos. No se borran') && w.includes('contrato firmado.pdf</a>') && w.includes('dni.jpg</a>') && !w.includes('otro.pdf'), 'el aviso no es el previsto');
  s.vigilar(null); await confirmarDevolver(p);
  exigir(igual([...s.archivos], antes) && !s.pasos.includes('foto.borrar'), 'ha borrado archivos');
  exigir(s.t.historial_estados[0].nota.includes('2 archivos adjuntos'), 'no queda anotado'); devuelto(s, p);
});
await prueba('Devolver: sin venta registrada, y archivado', async () => {
  const s = conVendido({ ventas: [], archivado: true }), { p } = await enFicha(s);
  exigir(!p.js(`recuadroVendido(coche('${V1}'))`).includes('Ver la venta'), 'enseña "Ver la venta"');
  await pedirDevolver(p);
  exigir(ventanaDe(p).includes('No tiene ninguna venta registrada') && ventanaDe(p).includes('deja de estar archivado'), 'no lo explica');
  s.vigilar(null); await confirmarDevolver(p); exigir(!s.pasos.includes('ventas.delete'), 'intenta quitar una venta'); devuelto(s, p);
});
await prueba('Devolver dos veces el mismo coche sin venta registrada → quedan las dos anotaciones', async () => {
  const s = conVendido({ ventas: [] }), { p } = await enFicha(s);
  for (const n of [1, 2]) {
    s.t.vehiculos[0].estado = 'vendido'; await p.js('actualizarAlVolver()'); await p.reposo();
    await pedirDevolver(p); await confirmarDevolver(p);
    exigir(s.t.vehiculos[0].estado === 'en_preparacion' && s.t.historial_estados.length === n, `anotaciones: ${s.t.historial_estados.length}`);
  }
});
await prueba('Vendido: no cambia de estado por ningún otro camino', async () => {
  const s = conVendido(), { p } = await enFicha(s); s.vigilar(null);
  p.js(`changeStatus('${V1}','disponible')`); await p.reposo();
  p.js(`showEdit('${V1}')`); await p.reposo();
  exigir(!p.els.app.innerHTML.includes('<option value="disponible"') && p.els.app.innerHTML.includes('Devolver al stock'), 'el formulario deja elegir otro estado');
  p.campos = fichaCoche({ status: 'disponible' }); await p.js('saveVehicle()'); await p.reposo();
  exigir(s.t.vehiculos[0].estado === 'vendido' && !s.pasos.includes('vehiculos.update'), 'ha cambiado');
  p.campos = fichaCoche({ saleRealPrice: '7700' }); await p.js('saveVehicle()'); await p.reposo();
  exigir(s.t.vehiculos[0].estado === 'vendido' && s.t.vehiculos[0].precio_venta_final === 7700, 'no deja editar lo demás');
});
await prueba('Vendido: la ficha conserva precio final, objetivo, días, comprador y venta', async () => {
  const s = conVendido(), { p } = await enFicha(s), h = p.js(`hojaPrincipal(coche('${V1}'))`);
  for (const t of ['7.800 €', 'Precio objetivo: 8.000 €', 'Vendido en 64 días', 'a Compradora Prueba.', 'Ganaste', 'Ver la venta', 'Devolver al stock', 'Archivar', 'En tu web']) exigir(h.includes(t), `falta "${t}"`);
  for (const t of ['Anuncio para portales', 'Cambiar precio', 'aria-label="Estado"', '>Vender<']) exigir(!h.includes(t), `sobra "${t}"`);
  p.js(`verVenta('${V1}')`); await p.reposo();
  exigir(p.js('S.homeTab') === 'ventas' && p.els.homeContent.innerHTML.includes('Compradora Prueba') && !p.els.homeContent.innerHTML.includes('De otro coche'), 'no abre su venta');
});

console.log('\n── Anuncio y web ──');
// Esta pantalla no dibuja el panel, que es quien pide las visitas al abrir un coche: se piden a mano.
const abrirConVisitas = (p, id) => p.js(`showDetail('${id}'); pedirWeb('${id}')`);
const PRIVADO = { matricula: 'PRIV-MATRICULA', bastidor: 'PRIV-BASTIDOR', notas: 'PRIV-NOTAS', proveedor: 'PRIV-PROVEEDOR', precio_compra: 4321, origen: 'PRIV-ORIGEN', color: 'PRIV-COLOR' };
const NEGOCIO = { businessName: 'Autos Prueba', address: 'Calle Uno 1', phone: '600 00 00 00', whatsapp: '+34600000000', catalogUrl: 'https://web.test/' };
const PUBLICO = { marca: 'Mercedes-Benz', modelo: 'Vito 119', anio: 2021, kilometraje: 98000, combustible: 'Diésel', precio_venta: 22500, factura_con_iva: true, descripcion: 'Furgoneta revisada.\n\n\nDos llaves.' };
async function conAnuncio(cambios = {}, config = {}) {
  const s = conDosCoches(); Object.assign(s.t.vehiculos[0], PRIVADO, PUBLICO, cambios);
  s.t.gastos[0].concepto = 'PRIV-GASTO'; s.t.gastos[0].importe = 1357;
  const p = await Panel.abrir(s, undefined, { config: { ...NEGOCIO, ...config } });
  p.js(`Object.assign(coche('${V1}'),{ivaChecked:${cambios.iva !== false}}); showDetail('${V1}')`); await p.reposo();
  return { s, p, texto: () => p.js(`textoAnuncio(coche('${V1}'))`) };
}
const COMPLETO = 'Mercedes-Benz Vito 119\n\nAño 2021, 98.000 km, diésel.\nPrecio: 22.500 € + IVA.\n\nFurgoneta revisada.\n\nDos llaves.\n\nAutos Prueba, Calle Uno 1\nTeléfono y WhatsApp: 600 00 00 00';
await prueba('Anuncio: completo', async () => { const { texto } = await conAnuncio(); exigir(texto() === COMPLETO, JSON.stringify(texto())); });
await prueba('Anuncio: con cualquier combinación de datos que faltan, sin líneas vacías de más, "undefined" ni datos privados', async () => {
  const { p } = await conAnuncio(), campos = ['year', 'km', 'combustible', 'salePrice', 'descripcion', 'brand', 'model'], neg = ['businessName', 'address', 'phone', 'whatsapp'];
  let vistos = 0;
  for (const vacio of ['null', 'undefined', "''", "'  '"]) for (let n = 0; n < 1 << 11; n++) {
    const quitar = (xs, d) => xs.filter((_, i) => n & (1 << (i + d))).map(x => `${x}:${vacio}`).join();
    const t = p.js(`{const v=coche('${V1}'),c={...CLIENT_CONFIG}; Object.assign(CLIENT_CONFIG,{${quitar(neg, 7)}}); const t=textoAnuncio({...v,${quitar(campos, 0)}}); Object.assign(CLIENT_CONFIG,c); t}`);
    exigir(!/undefined|null|NaN|PRIV|4\.?321|1\.?357|\n{3}|^\s|\s$|, *[,.\n]|, *$|: *\n|: *$/.test(t), JSON.stringify(t)); vistos++;
  }
  exigir(vistos === 8192, 'no se han mirado todas');
});
await prueba('Anuncio: sin IVA, con céntimos y con teléfono y WhatsApp distintos', async () => {
  const { texto } = await conAnuncio({ iva: false, precio_venta: 8999.5 }, { whatsapp: '611 11 11 11' });
  exigir(texto().includes('Precio: 8.999,50 €.') && !texto().includes('IVA'), 'el precio');
  exigir(texto().endsWith('Teléfono: 600 00 00 00\nWhatsApp: 611 11 11 11'), 'los teléfonos');
});
await prueba('Anuncio: lo retocado es de cada coche, se puede volver al original y avisa si cambia la ficha', async () => {
  const { s, p, texto } = await conAnuncio(), hoja = () => p.js(`hojaAnuncio(coche('${V1}'))`), escribe = t => p.js(`escribirAnuncio({dataset:{id:'${V1}'},value:${JSON.stringify(t)}})`);
  s.vigilar(null); exigir(!hoja().includes('Volver al texto original'), 'sale sin haber retocado');
  escribe('Mi texto'); p.js(`showDetail('${V9}')`); await p.reposo();
  exigir(!p.js(`anuncioDe(coche('${V9}'))`).includes('Mi texto') && p.js(`anuncioDe(coche('${V1}'))`) === 'Mi texto', 'se pierde o pasa a otro coche');
  await p.volver(); exigir(p.js(`anuncioDe(coche('${V1}'))`) === 'Mi texto', 'se pierde al actualizar');
  p.js(`Object.assign(coche('${V1}'),{ivaChecked:true})`);
  exigir(hoja().includes('Volver al texto original'), 'no deja volver');
  p.js(`coche('${V1}').salePrice=21000`); exigir(hoja().includes('han cambiado'), 'no avisa del cambio');
  p.js(`volverAlAnuncio('${V1}')`); exigir(p.js(`anuncioDe(coche('${V1}'))`) === texto() && texto().includes('21.000'), 'no vuelve al original');
  exigir(!s.pasos.some(x => /insert|upsert|update|delete/.test(x)), 'lo guarda en la base');
});
await prueba('Anuncio: copiar, y si el navegador no deja, selecciona el texto y lo dice', async () => {
  const { p } = await conAnuncio(); let copiado = '';
  p.ctx.navigator.clipboard = { writeText: async t => { copiado = t; } };
  await p.js(`copiarAnuncio('${V1}')`); exigir(copiado === COMPLETO && p.avisos.includes('Texto copiado'), 'no copia');
  let elegido = false; p.ctx.document.querySelector = q => (q.includes('fi-anuncio') ? { focus() {}, select() { elegido = true; } } : null);
  p.ctx.navigator.clipboard = undefined; await p.js(`copiarAnuncio('${V1}')`);
  exigir(elegido && p.avisos.some(a => a.includes('no deja copiar')), 'no lo selecciona o no lo dice');
});
await prueba('Anuncio: fotos en orden y con su nombre; si fallan dos, dice cuáles y sigue; doble clic no repite', async () => {
  const { p } = await conAnuncio({ fotos: ['u1', 'u2', 'u3', 'u4'].map(x => URL_BASE + x) }), bajadas = [];
  p.ctx.AbortController = AbortController; p.ctx.URL = { createObjectURL: () => 'blob:', revokeObjectURL() {} };
  p.ctx.fetch = async u => { if (/u[24]$/.test(u)) throw new Error('sin red'); return { ok: true, blob: async () => ({ type: 'image/jpeg' }) }; };
  p.ctx.document.createElement = () => Object.assign(new Elemento(), { click() { bajadas.push(this.download); } });
  p.js("_seccion='anuncio'");
  p.js(`descargarFotos('${V1}'); descargarFotos('${V1}')`); for (let i = 0; i < 5; i++) await p.reposo();
  exigir(igual(bajadas, ['01-mercedes-benz-vito-119.jpg', '03-mercedes-benz-vito-119.jpg']), bajadas.join(', '));
  exigir(p.js(`hojaAnuncio(coche('${V1}'))`).includes('No se han podido descargar las fotos 2 y 4. El resto sí.'), 'no dice cuáles');
});
const eventosDe = (id, xs) => xs.flatMap(([tipo, dias, n]) => Array.from({ length: n }, () => ({ tipo, vehiculo_id: id, timestamp: new Date(Date.now() - dias * DIA).toISOString() })));
// Lo esperado está escrito a mano: es lo que enseñaba la ficha antigua con estas mismas visitas.
await prueba('En tu web: los números que tocan', async () => {
  for (const [xs, vistas, contactos, llamadas, whatsapp, conversion] of [
    [[['vista', 1, 9], ['clic_llamar', 2, 1], ['clic_whatsapp', 9, 1], ['vista', 100, 3]], '12', '2', '1', '1', '16,7'],
    [[['clic_llamar', 1, 2]], '0', '2', '2', '0', '0,0'],
    [[['vista', 1, 1234], ['clic_whatsapp', 1, 7]], '1.234', '7', '0', '7', '0,6'],
    [[]],
  ]) {
    const s = conDosCoches(); s.t.eventos_catalogo.push(...eventosDe(V1, xs), ...eventosDe(V9, [['vista', 1, 77]]));
    const { p } = await enFicha(s); abrirConVisitas(p, V1); await p.reposo();
    const d = p.js(`_web['${V1}'].datos`), nueva = p.js(`hojaWeb(coche('${V1}'))`);
    const cifras = [...nueva.matchAll(/class="fi-num">([^<]*)</g)].map(m => m[1]);
    if (!xs.length) { exigir(nueva.includes('Todavía no hay visitas'), 'sin datos no lo dice'); continue; }
    exigir(nueva.includes(`${llamadas} por llamada y ${whatsapp} por WhatsApp`), 'llamadas y WhatsApp');
    exigir(igual(cifras, [vistas, contactos, conversion + ' %']), `enseña ${cifras.join(' / ')}`);
    exigir(d.vistas === xs.filter(x => x[0] === 'vista').reduce((a, x) => a + x[2], 0) && d.weekData.length === 8, 'las cuentas');
  }
});
await prueba('En tu web: respuesta que llega tarde tras cambiar de coche → cada uno enseña lo suyo', async () => {
  const s = conDosCoches(); s.t.eventos_catalogo.push(...eventosDe(V1, [['vista', 1, 9]]), ...eventosDe(V9, [['vista', 1, 1]]));
  const p = await Panel.abrir(s), soltar = s.retener('eventos_catalogo.select');
  abrirConVisitas(p, V1); await p.reposo(); s.freno = null; abrirConVisitas(p, V9); await p.reposo();
  const antes = p.js(`hojaPrincipal(coche('${V9}'))`); soltar(); await p.reposo();
  exigir(antes.includes('1 vista<') && p.js(`hojaPrincipal(cocheAbierto())`) === antes, 'enseña visitas de otro coche');
  exigir(p.js(`hojaPrincipal(coche('${V1}'))`).includes('9 vistas'), 'pierde las del primero');
});
await prueba('En tu web: cargando, error y reintentar', async () => {
  const s = conDosCoches(); s.t.eventos_catalogo.push(...eventosDe(V1, [['vista', 1, 9]]));
  const p = await Panel.abrir(s), hoja = () => p.js(`hojaWeb(coche('${V1}'))`);
  s.vigilar({ nombres: ['eventos_catalogo.select'] }); abrirConVisitas(p, V1);
  exigir(hoja().includes('Cargando visitas'), 'no dice que carga'); await p.reposo();
  exigir(hoja().includes('Reintentar') && !p.js(`hojaPrincipal(coche('${V1}'))`).includes('0 vistas'), 'el error no se dice o parece un cero');
  s.vigilar(null); p.js(`reintentarWeb('${V1}')`); await p.reposo(); exigir(hoja().includes('>9<'), 'no reintenta');
});
await prueba('En tu web: enlaces, y desactivados con su motivo', async () => {
  const { p } = await conAnuncio(), hoja = c => p.js(`hojaWeb({...coche('${V1}'),${c}})`), h = hoja('');
  exigir(h.includes('https://wa.me/?text=' + encodeURIComponent(`Mercedes-Benz Vito 119, 22.500 € + IVA\nhttps://web.test/?vehiculo=${V1}`)), 'el mensaje');
  exigir(h.includes(`href="https://web.test/?vehiculo=${V1}"`) && !h.includes('disabled'), 'el enlace');
  for (const [c, t] of [['publicado:false', 'No está publicado'], ['archivado:true', 'Está archivado'], ["status:'vendido'", 'Está vendido']]) exigir(hoja(c).split('disabled').length === 3 && !hoja(c).includes('wa.me') && hoja(c).includes(t), c);
});

// ─── Móvil: hoja de precio y Atrás ────────────────────────────
// Solo existen hasta 1100 px. Estas pruebas van siempre a 390, también en la vuelta del ordenador.
console.log('\n── Móvil: hoja de precio ──');
const enHoja = async (s = conDosCoches()) => { const r = await panelEn(q => q.js(`setHomeTab('stock')`), s, { ancho: 390 }); r.p.js(`abrirHoja('${V1}')`); await r.p.reposo(); return r; };
const textoHoja = p => (p.js('!!cocheHoja()') ? p.js('dentroHoja(cocheHoja())') : '');
const intactoSalvoPrecio = s => resto(s, 'precio_venta');
const hojaBien = (s, p, antes, precio) => {
  exigir(s.t.vehiculos[0].precio_venta === precio && enPanel(p).salePrice === precio, 'el precio no queda guardado');
  exigir(intactoSalvoPrecio(s) === antes, 'ha cambiado algo más');
  exigir(!textoHoja(p) && !borradorDe(p, V1).precio, 'la hoja sigue abierta o queda algo sin guardar');
  exigir(p.avisos.includes('Precio guardado') && p.js('_enCurso.size') === 0 && p.js('_rapidos') === 0 && p.esperas === 0, 'no avisa, se bloquea o tapa la pantalla');
};
await prueba('Hoja: nada se guarda hasta pulsar el botón, y entonces solo el precio', async () => {
  const { s, p } = await enHoja(), antes = intactoSalvoPrecio(s);
  exigir(textoHoja(p).includes('>Listo<') && textoHoja(p).includes('8.000 €'), 'no se abre con el precio guardado');
  s.vigilar(null); p.js('moverPrecio(100);moverPrecio(100);moverPrecio(-100)'); await p.reposo();
  exigir(!s.pasos.length && s.t.vehiculos[0].precio_venta === 8000, 'guarda antes de tiempo');
  exigir(textoHoja(p).includes('Guardar 8.100 €'), 'el botón no dice lo que va a guardar');
  await p.js('guardarHoja()'); await p.reposo();
  exigir(igual(s.pasos, ['vehiculos.update']), `pasos: ${s.pasos}`);
  hojaBien(s, p, antes, 8100);
});
for (const [caso, fallo, llega] of [['con error', { nombres: ['vehiculos.update'], modo: 'no llega' }, false], ['respuesta perdida', { en: 0, modo: 'llega sin respuesta' }, true]]) {
  await prueba(`Hoja: ${caso} → sigue abierta con el precio elegido, lo dice y el reintento lo deja bien`, async () => {
    const { s, p } = await enHoja(), antes = intactoSalvoPrecio(s);
    s.vigilar(fallo); p.js('moverPrecio(500)'); await p.js('guardarHoja()'); await p.reposo();
    exigir((s.t.vehiculos[0].precio_venta === 8500) === llega, 'la prueba no ha simulado bien el fallo');
    exigir(textoHoja(p).includes('No se ha podido guardar') && textoHoja(p).includes('Guardar 8.500 €'), 'no lo dice o pierde el precio');
    exigir(enPanel(p).salePrice === 8000 && !p.avisos.includes('Precio guardado'), 'lo enseña como guardado');
    s.vigilar(null); await p.js('guardarHoja()'); await p.reposo();
    hojaBien(s, p, antes, 8500);
  });
}
await prueba('Hoja: falla y se cierra → no queda nada a medias', async () => {
  const { s, p } = await enHoja();
  s.vigilar({ nombres: ['vehiculos.update'] }); p.js('moverPrecio(500)'); await p.js('guardarHoja()'); await p.reposo();
  s.vigilar(null); p.js('cerrarHoja()'); await p.reposo();
  exigir(!borradorDe(p, V1).precio && enPanel(p).salePrice === 8000 && s.t.vehiculos[0].precio_venta === 8000, 'queda un precio sin guardar');
  exigir(s.pasos.includes('vehiculos.cargar'), 'no mira cómo quedó de verdad');
  p.js(`abrirHoja('${V1}')`); exigir(textoHoja(p).includes('>Listo<') && !textoHoja(p).includes('8.500'), 'al volver a abrirla sigue el precio viejo');
});
await prueba('Hoja: doble clic → un solo guardado', async () => {
  const { s, p } = await enHoja(), antes = intactoSalvoPrecio(s), soltar = s.retener('vehiculos.update');
  s.vigilar(null); p.js('moverPrecio(100); guardarHoja(); guardarHoja(); moverPrecio(100)'); await p.reposo(); p.js('guardarHoja()'); await p.reposo();
  soltar(); await p.reposo();
  exigir(s.pasos.filter(x => x === 'vehiculos.update').length === 1, `se ha enviado ${s.pasos}`);
  hojaBien(s, p, antes, 8100);
});
await prueba('Hoja: cerrar sin guardar no deja nada, ni en la base ni en la ficha', async () => {
  for (const cerrar of [q => q.js('cerrarHoja()'), q => q.atras()]) {
    const { s, p } = await enHoja(), antes = JSON.stringify(s.t);
    s.vigilar(null); p.js('moverPrecio(300)'); await cerrar(p); await p.reposo();
    exigir(!textoHoja(p) && JSON.stringify(s.t) === antes && !s.pasos.length, 'ha guardado algo o no se cierra');
    exigir(igual(borradorDe(p, V1), {}) && p.js(`hojaPrincipal(coche('${V1}'))`).includes('8.000 €'), 'el precio sin guardar aparece en la ficha');
  }
});
await prueba('Hoja: menos no baja de 100, ni sube uno más bajo', async () => {
  const { p } = await enHoja();
  for (const [precio, quedan] of [[250, 100], [100, 100], [60, 60]]) {
    p.js(`cerrarHoja(); coche('${V1}').salePrice=${precio}; abrirHoja('${V1}'); for(let i=0;i<5;i++) moverPrecio(-100)`);
    exigir(p.js('precioHoja(cocheHoja())') === quedan, `desde ${precio} queda en ${p.js('precioHoja(cocheHoja())')}`);
  }
});
await prueba('Hoja: con un precio sin guardar no se vende ni se copia; a la ficha pasa escrito y sin guardar', async () => {
  const { s, p } = await enHoja(); let copiado = null; p.ctx.navigator.clipboard = { writeText: async t => { copiado = t; } };
  s.vigilar(null); p.js('moverPrecio(100); conPrecioGuardado(venderCoche); conPrecioGuardado(copiarAnuncio)'); await p.reposo();
  exigir(!p.js("visible('soldModal')&&!!_saleVehicleId") && copiado === null && p.avisos.filter(a => a.includes('Guarda antes')).length === 2, 'sigue con el precio viejo');
  p.js('fichaDesdeHoja()'); await p.reposo();
  exigir(p.js('cocheAbierto()?.id') === V1 && borradorDe(p, V1).precio?.texto === '8.100' && !s.pasos.includes('vehiculos.update'), 'no llega a la ficha o lo guarda');
});
await prueba('Hoja: Reservar va y vuelve, y conserva el precio elegido', async () => {
  const { s, p } = await enHoja(); p.js('moverPrecio(100)');
  p.js('reservarHoja()'); await p.reposo(); exigir(s.t.vehiculos[0].estado === 'reservado' && textoHoja(p).includes('aria-pressed="true"') && textoHoja(p).includes('Guardar 8.100 €'), 'no reserva o pierde el precio');
  p.js('reservarHoja()'); await p.reposo(); exigir(s.t.vehiculos[0].estado === 'disponible' && s.t.vehiculos[0].precio_venta === 8000, 'no vuelve a disponible');
});
await prueba('Hoja: sin precio y sin compra no inventa cifras; un vendido o archivado no la abre', async () => {
  const { p } = await enHoja();
  p.js(`cerrarHoja(); Object.assign(coche('${V1}'),{salePrice:0,purchasePrice:0}); abrirHoja('${V1}')`);
  exigir(textoHoja(p).includes('Sin precio') && textoHoja(p).includes('Poner precio') && !/Ganas|Pierdes/.test(textoHoja(p)), 'inventa');
  p.js(`cerrarHoja(); coche('${V1}').salePrice=5000; abrirHoja('${V1}')`); exigir(textoHoja(p).includes('Falta la compra'), 'no dice que falta la compra');
  for (const c of ["status='vendido'", 'archivado=true']) {
    const { p: q } = await panelEn(x => x.js("setHomeTab('stock')"), conDosCoches(), { ancho: 390 });
    q.presentes.vehResultados = new Elemento();
    q.js(`let abierta=''; abrirHoja=()=>{abierta='hoja'}; abrirFicha=()=>{abierta='ficha'}; showDetail('${V1}')`);
    exigir(q.js('abierta') === 'hoja', 'uno en stock no abre la hoja');
    q.js(`coche('${V1}').${c}; showDetail('${V1}')`); exigir(q.js('abierta') === 'ficha', `con ${c} no abre la ficha`);
  }
});

console.log('\n── Móvil: Atrás ──');
const abiertas = p => p.js("capas().join('>')"), pasos = p => p.js('pasoActual()');
const cuadra = (p, que) => { exigir(abiertas(p) === que, `queda abierto "${abiertas(p)}" y debía quedar "${que}"`); exigir(pasos(p) === (que ? que.split('>').length : 0), `hay ${pasos(p)} pasos con "${que}"`); exigir(!p.historial.fuera, 'saca del panel'); };
// La ventana de eliminar y devolver, como si estuviera en la página.
const conVentana = p => { p.presentes.delNueva = p.body.hijos.filter(h => h.id === 'delNueva').at(-1); p.js('revisarCapas()'); };
await prueba('Atrás: cierra por orden ventana, visor, sección y ficha, y nunca sale del panel', async () => {
  const s = conDosCoches(); s.t.vehiculos[0].fotos = [URL_BASE + 'a.jpg', URL_BASE + 'b.jpg'];
  const { p } = await panelEn(q => q.js(`setHomeTab('stock'); showDetail('${V1}')`), s, { ancho: 390 });
  cuadra(p, 'ficha');
  p.js("irSeccion('datos')"); await p.reposo(); cuadra(p, 'ficha>seccion');
  p.js(`abrirVisor('${V1}',0)`); await p.reposo(); cuadra(p, 'ficha>seccion>visor');
  p.js(`openDel('${V1}')`); conVentana(p); await p.reposo(); cuadra(p, 'ficha>seccion>visor>ventana');
  for (const queda of ['ficha>seccion>visor', 'ficha>seccion', 'ficha', '']) { await p.atras(); cuadra(p, queda); }
  exigir(s.t.vehiculos.length === 2, 'ha borrado el coche');
});
await prueba('Atrás: la hoja se cierra, y de la hoja a la ficha no se suma un paso', async () => {
  const { p } = await enHoja(); cuadra(p, 'hoja');
  p.js(`openSoldModal('${V1}')`); await p.reposo(); cuadra(p, 'hoja>venta');
  await p.atras(); cuadra(p, 'hoja'); exigir(!p.ventanaVenta, 'la venta sigue abierta');
  p.js('fichaDesdeHoja()'); await p.reposo(); cuadra(p, 'ficha');
  await p.atras(); cuadra(p, '');
});
await prueba('Atrás: cerrar con la X, uno a uno o todo a la vez, no deja pasos sobrantes', async () => {
  const { p } = await enHoja(); p.js('cerrarHoja()'); await p.reposo(); cuadra(p, '');
  p.js(`showDetail('${V1}')`); await p.reposo(); p.js("irSeccion('gastos')"); await p.reposo(); cuadra(p, 'ficha>seccion');
  p.js("irSeccion('')"); await p.reposo(); cuadra(p, 'ficha'); p.js("irSeccion('gastos')"); await p.reposo();
  p.js("setHomeTab('ventas')"); await p.reposo(); cuadra(p, '');
  p.js(`showDetail('${V1}'); cerrarFicha(); showDetail('${V9}')`); await p.reposo(); cuadra(p, 'ficha');
});
await prueba('Atrás: al confirmar una venta se cierra todo y queda solo la pregunta del contrato', async () => {
  const { s, p } = await enHoja(); p.js(`venderCoche('${V1}')`); await p.reposo(); cuadra(p, 'hoja>venta');
  p.js("Object.assign(_saleData,{name:'Compradora Prueba',dni:'X',price:'8000',date:'2026-03-15'})");
  await p.js('_confirmSale()'); await p.reposo(); exigir(s.t.vehiculos[0].estado === 'vendido', 'no ha vendido');
  cuadra(p, 'contrato'); await p.atras(); cuadra(p, '');
});
await prueba('Atrás: mientras se guarda no se cierra nada ni se pierde el paso', async () => {
  const s = conVendido(), { p } = await panelEn(q => q.js(`setHomeTab('stock'); showDetail('${V1}')`), s, { ancho: 390 });
  await pedirDevolver(p); conVentana(p); await p.reposo(); cuadra(p, 'ficha>ventana');
  const soltar = s.retener('vehiculos.update'); p.js('confirmarDevolucion()'); await p.reposo();
  await p.atras(); cuadra(p, 'ficha>ventana'); await p.atras(); cuadra(p, 'ficha>ventana');
  soltar(); await p.reposo(); cuadra(p, 'ficha'); devuelto(s, p);
  const { s: s2, p: q } = await enHoja(); const suelta = s2.retener('ventas.insert'); q.js(`venderCoche('${V1}')`); await q.reposo();
  q.js("Object.assign(_saleData,{name:'Compradora Prueba',dni:'X',price:'8000',date:'2026-03-15'}); _confirmSale()"); await q.reposo();
  await q.atras(); cuadra(q, 'hoja>venta'); suelta(); await q.reposo(); cuadra(q, 'contrato');
});
await prueba('Atrás en el formulario: como Cancelar, y pregunta solo si hay algo escrito', async () => {
  const { p } = await panelEn(q => q.js(`setHomeTab('stock'); showDetail('${V1}')`), conDosCoches(), { ancho: 390 });
  const preguntas = () => p.body.hijos.filter(h => h.id === 'delNueva').length;
  p.campos = { brand: 'Seat' }; p.js(`showEdit('${V1}')`); await p.reposo(); cuadra(p, 'ficha>formulario');
  p.campos = { brand: 'Seat León' }; await p.atras(); conVentana(p); await p.reposo(); cuadra(p, 'ficha>formulario>ventana');
  exigir(preguntas() === 1 && ventanaDe(p).includes('¿Salir sin guardar?') && p.js('S.view') === 'form', 'sale sin preguntar');
  await p.atras(); p.presentes.delNueva = null; await p.reposo(); cuadra(p, 'ficha>formulario'); // Atrás en la pregunta es "Seguir aquí"
  await p.atras(); conVentana(p); await p.reposo(); pulsarVentana(p, '.fi-si'); p.presentes.delNueva = null; await p.reposo();
  cuadra(p, 'ficha'); exigir(preguntas() === 2 && p.js('S.detailId') === V1, 'no vuelve a su ficha');
  p.js(`showEdit('${V1}')`); await p.reposo(); await p.atras(); cuadra(p, 'ficha'); exigir(preguntas() === 2, 'pregunta sin haber escrito nada');
  await p.atras(); cuadra(p, '');
});
await prueba('Atrás: al recargar se limpian los pasos viejos, y con Adelante no se abre nada', async () => {
  const p = await Panel.abrir(conDosCoches(), undefined, { ancho: 390, pasos: [null, { sd: 1 }, { sd: 2 }] }); await p.reposo(); cuadra(p, '');
  p.historial.go(2); await p.reposo(); cuadra(p, '');
});
await prueba('Atrás: si el móvil tarda en retroceder, no se pide dos veces ni saca del panel', async () => {
  const { p } = await enHoja(), enCamino = [], relojes = [];
  p.historial.luego = f => enCamino.push(f); p.ctx.setTimeout = (f, ms = 0) => { ms <= 100 ? setImmediate(f) : relojes.push([ms, f]); };
  p.js('cerrarHoja()'); await p.reposo(); exigir(enCamino.length === 1, 'la prueba no ha llegado a retroceder');
  for (const [ms, f] of relojes.splice(0)) if (ms <= 3000) f(); // pasan tres segundos y el salto no ha llegado
  p.js(`abrirHoja('${V9}'); cerrarHoja()`); await p.reposo();
  while (enCamino.length) { enCamino.shift()(); await p.reposo(); }
  cuadra(p, '');
});
await prueba('Atrás: en ordenador no se toca el historial', async () => {
  const { p } = await panelEn(q => q.js(`setHomeTab('stock'); showDetail('${V1}')`), conDosCoches(), { ancho: 1200 });
  p.js("irSeccion('gastos')"); p.js(`openSoldModal('${V1}')`); await p.reposo();
  exigir(p.historial.pila.length === 1 && p.historial.i === 0, 'crea pasos');
});
await prueba('La lista de detrás queda fija y al cerrar vuelve a la misma altura', async () => {
  const { p } = await panelEn(q => q.js("setHomeTab('stock')"), conDosCoches(), { ancho: 390 });
  p.presentes.vehResultados = new Elemento(); p.js('dibujarFicha=()=>{}'); // la lista está en pantalla; el dibujo de la ficha no se mira aquí
  p.ctx.scrollY = 640; p.js(`abrirHoja('${V1}')`); await p.reposo(); exigir(p.js('_fijada') === 640, 'no se fija');
  p.js('fichaDesdeHoja()'); await p.reposo(); exigir(p.js('_fijada') === 640, 'la ficha suelta la lista'); p.ctx.scrollY = 0; // al fijarla, el navegador se queda arriba
  await p.atras(); await p.reposo();
  exigir(p.js('_fijada') === null && p.ctx.scrollY === 640, `vuelve a ${p.ctx.scrollY}`);
});

console.log('\n── iPhone y Android ──');
// Todo lo que en Android deja un paso, abierto y cerrado de varias maneras.
const recorrido = async p => {
  p.js(`abrirHoja('${V1}')`); await p.reposo(); p.js(`openSoldModal('${V1}')`); await p.reposo(); p.js('closeSoldModal()'); await p.reposo();
  p.js('fichaDesdeHoja()'); await p.reposo(); for (const sec of ['gastos', 'datos', 'web']) { p.js(`irSeccion('${sec}')`); await p.reposo(); p.js("irSeccion('')"); await p.reposo(); }
  p.js(`abrirVisor('${V1}',0)`); await p.reposo(); p.js('cerrarVisor()'); await p.reposo();
  p.js(`openDel('${V1}')`); conVentana(p); await p.reposo(); p.js('closeDelModal()'); p.presentes.delNueva = null; await p.reposo();
  p.js(`showEdit('${V1}')`); await p.reposo(); p.js('showDash()'); await p.reposo();
  p.js("document.getElementById('settingsModal').classList.remove('hidden'); revisarCapas()"); await p.reposo(); p.js('closeSettingsModal()'); await p.reposo();
  p.js('cerrarFicha()'); await p.reposo(); for (const t of ['ventas', 'web', 'metricas', 'stock']) { p.js(`irPestana('${t}')`); await p.reposo(); }
};
const contado = async aparato => {
  const s = conDosCoches(); s.t.vehiculos[0].fotos = [URL_BASE + 'a.jpg', URL_BASE + 'b.jpg'];
  const p = await Panel.abrir(s, undefined, { ancho: 390, aparato }); p.pasos = 0; p.saltos = 0;
  const { pushState, go } = p.historial; p.historial.pushState = function (...x) { p.pasos++; pushState.apply(this, x); }; p.historial.go = function (...x) { p.saltos++; go.apply(this, x); };
  await recorrido(p); return p;
};
for (const [nombre, aparato] of [['iPhone', IPHONE], ['iPad', IPAD]]) await prueba(`${nombre}: abrir y cerrar todo no crea ni un paso en el historial, ni retrocede`, async () => {
  const p = await contado(aparato);
  exigir(p.js('esIOS') === true, 'no lo reconoce'); exigir(!p.pasos && !p.saltos && p.historial.pila.length === 1, `${p.pasos} pasos y ${p.saltos} saltos`); exigir(!abiertas(p) && p.js("S.homeTab==='stock' && !_pase"), 'queda abierto ' + abiertas(p));
});
for (const [nombre, aparato] of [['Android', ANDROID], ['Un Mac con la ventana estrecha', MAC]]) await prueba(`${nombre}: el mismo recorrido sí crea pasos, y al acabar no sobra ninguno`, async () => {
  const p = await contado(aparato); exigir(p.js('esIOS') === false, 'lo toma por un iPhone'); exigir(p.pasos >= 9, `solo ${p.pasos} pasos`); cuadra(p, '');
});
await prueba('iPhone: un paso que dejó una versión anterior no cierra nada ni saca del panel', async () => {
  const p = await Panel.abrir(conDosCoches(), undefined, { ancho: 390, aparato: IPHONE, pasos: [null, { sd: 1 }, { sd: 2 }] });
  p.js(`setHomeTab('stock'); showDetail('${V1}')`); await p.reposo(); exigir(p.historial.i === 2, 'se ha movido solo');
  await p.atras(); exigir(abiertas(p) === 'ficha' && p.historial.i === 1 && !p.historial.fuera, 'cierra la ficha o vuelve a saltar');
});
await prueba('Volver con el dedo: solo en iPhone, desde el borde izquierdo y con la ficha o su sección encima', async () => {
  const gesto = (p, x) => p.js(`(g => g===VOLVER ? 'volver' : g===PASAR ? 'pasar' : '')(elegirGesto({clientX:${x},target:{closest:q=>q==='[data-quieto],input,select,textarea'?null:{},id:'app'}}))`);
  const abre = async aparato => { const p = await Panel.abrir(conDosCoches(), undefined, { ancho: 390, aparato }); p.js("setHomeTab('stock')"); await p.reposo(); return p; };
  const p = await abre(IPHONE), a = await abre(ANDROID);
  exigir(gesto(p, 200) === 'pasar' && gesto(a, 200) === 'pasar', 'sin nada abierto no pasa de sección');
  for (const q of [p, a]) { q.js(`showDetail('${V1}')`); await q.reposo(); }
  exigir(gesto(p, 10) === 'volver' && gesto(p, 60) === '' && gesto(a, 10) === '' && gesto(a, 200) === '', 'con la ficha');
  p.js("irSeccion('datos')"); await p.reposo(); exigir(gesto(p, 10) === 'volver', 'con la sección'); p.js(`abrirVisor('${V1}',0); openSoldModal('${V1}')`); await p.reposo(); exigir(gesto(p, 10) === '', 'con una ventana encima');
});
await prueba('Cambio de sección: lo que llega a mitad del gesto espera a que termine', async () => {
  const { p } = await panelEn(q => q.js("setHomeTab('metricas')"), conDosCoches(), { ancho: 390 }); await p.reposo();
  const antes = p.dibujos.homeContent; p.js("_pase={vista:'metricas'}"); await p.js('actualizarAlVolver()'); p.js('render()'); await p.reposo();
  exigir(p.dibujos.homeContent === antes && p.js('_pendiente') === true && p.js('_pase.repintar') === true, 'repinta a mitad del gesto');
  p.js('_pase=null; revisarPendiente()'); await p.reposo(); exigir(p.dibujos.homeContent > antes && !p.js('_pendiente'), 'no lo recoge al terminar');
});
await prueba('Dos cambios seguidos: vale tocar sobre la pantalla que se está yendo, y con el dedo recién puesto no se repinta', async () => {
  exigir(/:is\(#appBody,#app,[^)]*\)\{touch-action:pan-y pinch-zoom\}/.test(html), 'el fondo no reserva el gesto de lado');
  const { p } = await panelEn(q => q.js("setHomeTab('stock')"), conDosCoches(), { ancho: 390 }); await p.reposo();
  exigir(p.js("elegirGesto({clientX:200,target:{closest:q=>q.includes('#appBody')?{}:null,id:'appBody'}})===PASAR"), 'desde el fondo no se puede deslizar');
  p.js('_dedo=performance.now()'); exigir(p.js('!!dedoPuesto()'), 'no espera'); p.js('_dedo=performance.now()-800'); exigir(!p.js('dedoPuesto()'), 'espera para siempre'); p.js('_dedo=0'); exigir(!p.js('dedoPuesto()'), 'espera sin dedo');
});
await prueba('WhatsApp y Abrir en tu web: enlaces que se abren con el propio toque, sin código por medio', async () => {
  const { p } = await conAnuncio(), enlaces = p.js(`hojaWeb(coche('${V1}'))`).match(/<a [^>]+>/g);
  exigir(enlaces?.length === 2 && enlaces[0].includes('href="https://wa.me/') && enlaces[1].includes('?vehiculo='), 'no son dos enlaces');
  for (const e of enlaces) exigir(e.includes('target="_blank"') && !/\son\w+=/.test(e), 'espera a algo: ' + e.slice(0, 60));
});
await prueba('Reloj del iPhone: letras oscuras sobre blanco hasta 1100 px, y el azul de siempre en ordenador', async () => {
  exigir(/apple-mobile-web-app-status-bar-style" content="default"/.test(html), 'el modo del reloj');
  const temas = html.match(/<meta name="theme-color"[^>]+>/g); exigir(temas.length === 2 && /#FFFFFF" media="\(max-width: 1100px\)"/.test(temas[0]) && /#1E3A8A">/.test(temas[1]), 'el color de la franja');
});

console.log('\n── Añadir y editar ──');
const RELLENO = { id: V1, marca: 'Citroën', modelo: 'Berlingo "XL" <2>', matricula: '1234BCD', anio: 2020, kilometraje: 123456, color: 'Blanco', bastidor: 'VF7ABC', proveedor: "Talleres D'Or & Cía", origen: 'Importación',
  fecha_entrada: '2026-01-10', precio_compra: 8500.35, precio_venta: 11499.99, precio_venta_final: null, fecha_venta: null, estado: 'reservado', publicado: true, notas: 'Una\r\n\r\ncon  espacios', combustible: 'Gasoil', cambio: 'Secuencial',
  potencia_cv: 130, motor: '1.5 BlueHDi', puertas: 6, plazas: 7, descripcion: 'Línea 1\nLínea 2 <b>&amp;</b>', etiqueta_dgt: 'C', precio_mas_iva: true, forma_pago_compra: 'mixto', importe_transferencia_compra: 5000.105,
  importe_efectivo_compra: 3500.25, compra_con_iva: true, destacado: true, archivado: false, created_at: '2026-01-10T10:00:00Z', updated_at: '2026-01-11T10:00:00Z' };
const conCompleto = cambios => { const s = servidorConCoche(); s.t.vehiculos[0] = { ...clone(RELLENO), fotos: [URL_BASE + FOTO_A, URL_BASE + FOTO_B], ...cambios };
  s.insertar('gastos', [{ vehiculo_id: V1, concepto: 'Ruedas "R16"', importe: 65.405, categoria: 'Otra cosa' }, { vehiculo_id: V1, concepto: 'Regalo', importe: 1200.5, categoria: 'Garantía' }]); return s; };
const abrirForm = async (s, que = `showEdit('${V1}')`, op) => { const r = await panelEn(q => q.js("setHomeTab('stock')"), s, op); r.p.js(que); await r.p.reposo(); r.p.campos = leerCampos(r.p); r.p.js('_formulario=null; recordarFormulario()');
  r.p.avisa = t => r.p.avisos.some(a => a.includes(t)); return r; };
const guardarForm = async p => { await p.js('saveVehicle()'); await p.reposo(); };
const NUEVO = { brand: 'Ford', model: 'Focus', year: '2021', purchasePrice: '9.000' };
const fila = s => { const { updated_at, ...v } = s.t.vehiculos.find(v => v.id === V1); return v; };
const losGastos = s => s.t.gastos.filter(g => g.vehiculo_id === V1).map(g => [g.concepto, g.importe, g.categoria]);

await prueba('Coche con todo relleno: abrir y guardar sin tocar nada no cambia ni un dato', async () => {
  for (const cambios of [{}, { estado: 'vendido', publicado: false, precio_venta_final: 11250.555, fecha_venta: '2026-03-15' }, { estado: 'en_preparacion', precio_compra: 0, precio_venta: 0, publicado: false, destacado: false }]) {
    const s = conCompleto(cambios), antes = clone(fila(s)), gastos = losGastos(s), { p } = await abrirForm(s);
    exigir(Object.keys(p.campos).length >= 27, `solo hay ${Object.keys(p.campos).length} campos`);
    s.vigilar(null); await guardarForm(p); exigir(s.pasos.includes('vehiculos.update') && p.js('S.view') === 'home', 'no ha guardado: ' + p.js('_fError') + p.avisos);
    const luego = fila(s); for (const k in antes) exigir(igual(antes[k], luego[k]), `${k}: ${JSON.stringify(antes[k])} → ${JSON.stringify(luego[k])}`);
    exigir(igual(losGastos(s), gastos), `gastos: ${JSON.stringify(losGastos(s))}`);
  }
});
await prueba('Cambiar un dato no toca los céntimos de los demás', async () => {
  const s = conCompleto(), antes = clone(fila(s)), { p } = await abrirForm(s);
  p.campos.color = 'Rojo'; p.campos.salePrice = '10.900,5'; await guardarForm(p);
  exigir(igual(fila(s), { ...antes, color: 'Rojo', precio_venta: 10900.5 }), JSON.stringify(fila(s)));
});
await prueba('Importes: puntos mientras se escribe, sin que salte el cursor', async () => {
  const { p } = await abrirForm(conDosCoches());
  const pon = (t, c = t.length, o = {}) => { const r = p.js(`ponerPuntos(${JSON.stringify(t)},${c},${JSON.stringify(o)})`); return r.texto.slice(0, r.cursor) + '|' + r.texto.slice(r.cursor); };
  const casos = [[['1250'], '1.250|'], [['1.2505'], '12.505|'], [['1.2950', 4], '12.9|50'], [['12.500,'], '12.500,|'], [['12.500,505'], '12.500,50|'], [['007'], '7|'], [[',5'], '0,5|'], [['12,3,4'], '12,34|'], [['abc'], '|'],
    [['12.500.', 7, { tecla: '.' }], '12.500,|'], [['12500', 2, { antes: '12.500', accion: 'deleteContentBackward' }], '1|.500'], [['12500', 2, { antes: '12.500', accion: 'deleteContentForward' }], '1.2|00'],
    [['12.500 €', 8, { accion: 'insertFromPaste' }], '12.500|'], [['12500.50', 8, { accion: 'insertFromPaste' }], '12.500,50|'], [['1,234.50', 8, { accion: 'insertFromPaste' }], '1.234,50|'],
    [['98000', 5, { tipo: 'km' }], '98.000|'], [['98,5', 4, { tipo: 'km' }], '985|'], [['20219', 5, { tipo: 'cifras', caben: 4 }], '2021|']];
  for (const [a, sale] of casos) exigir(pon(...a) === sale, `${JSON.stringify(a)} da ${pon(...a)} y debía dar ${sale}`);
});
await prueba('Importes: se leen puntos y céntimos, y un gasto que se deja igual conserva su importe', async () => {
  const s = conCompleto(), { p } = await abrirForm(s), g = p.js('fExp.map(e=>e.id)');
  const linea = (i, t) => p.js(`escribirLinea('${g[i]}','amount',${JSON.stringify(t)})`), i = p.js("fExp.findIndex(e=>e.concept.startsWith('Ruedas'))"), k = p.js("fExp.findIndex(e=>e.concept==='Regalo')");
  const como = p.js(`textoGasto(fExp[${i}])`); linea(i, '9'); linea(i, como); linea(k, '1.250,75'); p.campos.purchasePrice = '9.100,50'; await guardarForm(p);
  exigir(s.t.vehiculos[0].precio_compra === 9100.5, `compra ${s.t.vehiculos[0].precio_compra}`);
  const de = n => s.t.gastos.find(x => x.concepto.startsWith(n)).importe; exigir(de('Ruedas') === 65.405 && de('Regalo') === 1250.75, `gastos ${de('Ruedas')} y ${de('Regalo')}`);
});
await prueba('Un importe que no se entiende no se guarda: se marca y se avisa', async () => {
  const s = conCompleto(), { p } = await abrirForm(s); p.campos.salePrice = '12..5'; s.vigilar(null); await guardarForm(p);
  exigir(!s.pasos.length && p.js('_fError').includes('precio de venta') && p.js("_fFalta.has('salePrice')"), 'lo guarda o no avisa');
});
await prueba('Falta de datos: dice cuáles, no guarda y en el móvil salta a su paso', async () => {
  const casos = [[{ brand: '' }, 'Falta marca.', 1], [{ model: ' ' }, 'Falta modelo.', 1], [{ year: '' }, 'Falta año.', 1], [{ purchasePrice: '' }, 'Falta precio de compra.', 2], [{ purchasePrice: '0' }, 'Falta precio de compra.', 2],
    [{ brand: '', model: '' }, 'Falta marca y modelo.', 1], [{ brand: '', model: '', year: '', purchasePrice: '' }, 'Falta marca, modelo, año y precio de compra.', 1]];
  for (const [cambio, texto, paso] of casos) {
    const s = conDosCoches(), { p } = await abrirForm(s, 'showAddForm()'); Object.assign(p.campos, NUEVO, cambio); p.js('_fPaso=3'); s.vigilar(null); await guardarForm(p);
    exigir(p.js('_fError') === texto && !s.pasos.length && p.js('S.view') === 'form', `${texto} → ${p.js('_fError')}`);
    if (ANCHO < 1101) exigir(p.js('_fPaso') === paso, `salta al paso ${p.js('_fPaso')}`);
  }
  const s = conDosCoches(), { p } = await abrirForm(s, 'showAddForm()'); Object.assign(p.campos, NUEVO); await guardarForm(p); exigir(s.t.vehiculos.length === 3, 'con todo puesto no guarda');
});
await prueba('Precio de compra: un coche antiguo sin él se deja guardar, pero no se puede borrar', async () => {
  const s = conCompleto({ precio_compra: 0 }), { p } = await abrirForm(s); p.campos.color = 'Gris'; await guardarForm(p); exigir(s.t.vehiculos[0].color === 'Gris', 'no deja guardar');
  const s2 = conCompleto(), { p: q } = await abrirForm(s2); q.campos.purchasePrice = ''; await guardarForm(q); exigir(s2.t.vehiculos[0].precio_compra === 8500.35 && q.js('_fError') === 'Falta precio de compra.', 'deja borrarlo');
});
await prueba('Editar un vendido: se cambian precio y fecha de venta, y sigue vendido y sin publicar', async () => {
  const s = conCompleto({ estado: 'vendido', publicado: false, precio_venta_final: 11000, fecha_venta: '2026-03-15' }), { p } = await abrirForm(s);
  exigir(p.campos.saleRealPrice === '11.000' && p.campos.saleDate === '2026-03-15', 'no enseña la venta'); p.campos.saleRealPrice = '10.750,5'; p.campos.saleDate = '2026-03-16'; await guardarForm(p);
  const v = s.t.vehiculos[0]; exigir(v.precio_venta_final === 10750.5 && v.fecha_venta === '2026-03-16' && v.estado === 'vendido' && !v.publicado, JSON.stringify(v));
  const sin = conCompleto({ estado: 'vendido', publicado: false, precio_venta_final: 11000, fecha_venta: null }), { p: q } = await abrirForm(sin); await guardarForm(q); exigir(sin.t.vehiculos[0].fecha_venta === null, 'se inventa la fecha de venta');
  const { p: r } = await abrirForm(conDosCoches()); exigir(!('saleRealPrice' in r.campos), 'uno sin vender pide el precio real');
});
await prueba('Destacados: el sexto no entra, ni al encenderlo ni al guardar, y uno ya destacado se guarda', async () => {
  const cinco = () => { const s = conCompleto({ destacado: false }); for (let i = 0; i < 5; i++) s.t.vehiculos.push({ ...clone(RELLENO), id: `33333333-3333-4333-8333-33333333333${i}`, fotos: [], destacado: true }); return s; };
  const s = cinco(), { p } = await abrirForm(s); p.js("cambiarInter('destacado')"); exigir(p.js('_fv.destacado') === 'false' && p.avisa('Ya tienes 5'), 'deja encenderlo');
  p.campos.destacado = 'true'; await guardarForm(p); exigir(!s.t.vehiculos[0].destacado && p.js('S.view') === 'form', 'guarda el sexto');
  const s2 = cinco(); s2.t.vehiculos[0].destacado = true; s2.t.vehiculos.pop(); const { p: q } = await abrirForm(s2); q.campos.color = 'Gris'; await guardarForm(q); exigir(s2.t.vehiculos[0].destacado && s2.t.vehiculos[0].color === 'Gris', 'no guarda uno ya destacado');
  const s3 = cinco(); s3.t.vehiculos.pop(); const { p: r } = await abrirForm(s3); r.js("cambiarInter('destacado')"); exigir(r.js('_fv.destacado') === 'true', 'no deja el quinto'); r.campos.destacado = 'true'; await guardarForm(r); exigir(s3.t.vehiculos[0].destacado === true, 'no guarda el quinto');
});
await prueba('Gasto con concepto y sin importe: pregunta, y solo guarda si se acepta', async () => {
  const s = conCompleto(), { p } = await abrirForm(s); p.js("fExp=[{id:'x',concept:'ITV',amount:'',categoria:''}]"); s.vigilar(null); await guardarForm(p); conVentana(p);
  exigir(ventanaDe(p).includes('sin importe') && !s.pasos.length, 'no pregunta'); pulsarVentana(p, '.fi-si'); p.presentes.delNueva = null; await p.reposo(); exigir(igual(losGastos(s), [['ITV', 0, null]]), JSON.stringify(losGastos(s)));
});
await prueba('Salir sin guardar: pregunta en todas las salidas si hay cambios, y si no sale sin más', async () => {
  const salidas = { Cancelar: 'salirDelFormulario()', 'el menú': "alSalir(()=>setHomeTab('ventas'))", 'Añadir vehículo': 'alSalir(showAddForm)', 'Registrar venta': 'alSalir(()=>desdeLaLista(()=>openSoldModal(null)))', 'Cerrar sesión': 'alSalir(()=>desdeLaLista(handleLogout))' };
  for (const [n, c] of Object.entries(salidas)) {
    const s = conDosCoches(), { p } = await abrirForm(s), id = p.js('fNewId'), sigue = () => p.js('S.view') === 'form' && p.js('fNewId') === id;
    p.campos.color = 'Verde'; p.js(c); await p.reposo(); conVentana(p); exigir(ventanaDe(p).includes('¿Salir sin guardar?') && sigue(), `${n}: sale sin preguntar`);
    pulsarVentana(p, '.sd-btn-sua'); p.presentes.delNueva = null; await p.reposo(); exigir(sigue() && p.campos.color === 'Verde', `${n}: "Seguir aquí" no sigue`);
    p.js(c); await p.reposo(); conVentana(p); pulsarVentana(p, '.fi-si'); p.presentes.delNueva = null; await p.reposo(); exigir(!sigue(), `${n}: no sale`);
    const { p: q } = await abrirForm(conDosCoches()), id2 = q.js('fNewId'); q.js(c); await q.reposo(); exigir(!ventanaDe(q).includes('Salir sin guardar') && !(q.js('S.view') === 'form' && q.js('fNewId') === id2), `${n}: pregunta sin cambios`);
    exigir(igual(s.t.vehiculos, conDosCoches().t.vehiculos), `${n}: cambia la base`);
  }
  const menu = html.slice(html.indexOf('id="appSidebar"'), html.indexOf('id="mobileHeader"')); for (const t of ["setHomeTab('metricas')", "setHomeTab('stock')", "setHomeTab('ventas')", "setHomeTab('web')", 'showAddForm', 'openSoldModal(null)', 'handleLogout']) exigir(new RegExp('onclick="alSalir\\([^"]*' + t.replace(/[()]/g, '\\$&')).test(menu), `el botón de ${t} no pregunta`);
  const { p } = await abrirForm(conDosCoches()); let avisa = 0; const cerrar = () => p.deVentana.beforeunload.forEach(f => f({ preventDefault: () => avisa++ })); cerrar(); exigir(!avisa, 'cerrar la pestaña pregunta sin cambios'); p.campos.color = 'Verde'; cerrar(); exigir(avisa === 1, 'cerrar la pestaña no pregunta');
});
await prueba('Mientras se guarda no se puede salir del formulario', async () => {
  const s = conDosCoches(), { p } = await abrirForm(s); p.campos.color = 'Verde'; const soltar = s.retener('vehiculos.update'), g = p.js('saveVehicle()'); await p.reposo(); p.js('salirDelFormulario()'); await p.reposo();
  exigir(p.js('S.view') === 'form' && !ventanaDe(p).includes('Salir'), 'deja salir'); soltar(); await g; await p.reposo(); exigir(s.t.vehiculos[0].color === 'Verde', 'no guarda');
});
// Fotos: se suben al elegirlas.
const conFotos = async (s, que) => { const r = await abrirForm(s, que); r.p.js(`compressImage = async a => { if (a.malo) throw new Error('no'); return '${PIXEL}'; }`); r.elegir = (...xs) => r.p.js(`elegirFotos({files:${JSON.stringify(xs.map(n => ({ name: n, malo: n.includes('mala') })))}})`); return r; };
const sueltas = s => [...s.archivos].filter(a => a !== FOTO_A && a !== FOTO_B);
await prueba('Fotos: se suben al elegirlas, en su orden, y al guardar no se suben otra vez', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s); s.vigilar(null); elegir('1.jpg', '2.jpg', '3.jpg'); await p.reposo();
  exigir(p.js("fPhotos.every(f=>typeof f==='string')") && p.js('fPhotos.length') === 5, 'no se han subido'); exigir(igual(p.js('[..._sub.rutas.keys()].sort()'), [...p.js('fPhotos.slice(2)')].sort()), 'no son las suyas');
  await guardarForm(p); exigir(s.pasos.filter(x => x === 'foto.subir').length === 3 && s.t.vehiculos[0].fotos.length === 5 && fotosEnteras(s), 'fotos mal guardadas'); exigir(sueltas(s).length === 3, 'borra las guardadas');
});
await prueba('Fotos: si una falla se reintenta al guardar, y si una no se lee se avisa y las demás siguen', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s); s.vigilar({ en: 0, modo: 'fallo suelto' }); elegir('1.jpg', 'IMG_mala.HEIC', '3.jpg'); await p.reposo();
  exigir(p.avisa('No se puede leer IMG_mala.HEIC. Pásala a JPG'), 'no avisa de la HEIC'); exigir(p.js('fPhotos.length') === 4 && p.js("fPhotos.filter(f=>f.falla).length") === 1, 'no queda la que falló'); s.vigilar(null); await guardarForm(p);
  exigir(s.t.vehiculos[0].fotos.length === 4 && fotosEnteras(s), 'no la ha reintentado');
});
await prueba('Fotos: guardar mientras suben espera a que lleguen', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s), soltar = s.retener('foto.subir'); s.vigilar(null); elegir('1.jpg', '2.jpg'); await p.reposo(); const g = p.js('saveVehicle()'); await p.reposo();
  exigir(!s.pasos.includes('vehiculos.update'), 'guarda antes de tiempo'); soltar(); await g; await p.reposo(); exigir(s.t.vehiculos[0].fotos.length === 4 && fotosEnteras(s) && s.pasos.filter(x => x === 'foto.subir').length === 2, 'faltan o se repiten');
});
await prueba('Fotos: quitar una que está subiendo no deja archivo suelto al guardar', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s), soltar = s.retener('foto.subir'); elegir('1.jpg'); await p.reposo(); p.js('removePhoto(2)'); soltar(); await p.reposo(); await guardarForm(p);
  exigir(s.t.vehiculos[0].fotos.length === 2 && !sueltas(s).length && fotosEnteras(s), `quedan ${sueltas(s).length}`);
});
await prueba('Fotos: al salir sin guardar se borran solo las subidas ahí; si se intentó guardar, ninguna', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s); elegir('1.jpg', '2.jpg'); await p.reposo(); p.js('removePhoto(0)'); exigir(sueltas(s).length === 2, 'no han subido'); p.js('acabarFormulario(); showDash()'); await p.reposo();
  exigir(!sueltas(s).length && s.archivos.has(FOTO_A) && s.archivos.has(FOTO_B), 'borra de más o de menos');
  const s2 = conDosCoches(), { p: q, elegir: e2 } = await conFotos(s2); e2('1.jpg'); await q.reposo(); s2.vigilar({ en: 0, modo: 'corte' }); await guardarForm(q); s2.vigilar(null); exigir(q.js('S.view') === 'form' && q.js('fPhotos.length') === 3, 'pierde lo escrito'); q.js('acabarFormulario(); showDash()'); await q.reposo();
  exigir(sueltas(s2).length === 1, 'borra una foto que el coche puede estar usando');
  const s3 = conDosCoches(), { p: r, elegir: e3 } = await conFotos(s3), soltar = s3.retener('foto.subir'); e3('1.jpg'); await r.reposo(); r.js('acabarFormulario(); showDash()'); soltar(); await r.reposo(); exigir(!sueltas(s3).length, 'la que estaba subiendo se queda suelta');
});
await prueba('Fotos: al ordenarlas, la primera es la principal y así se guardan', async () => {
  const s = conDosCoches(), { p } = await conFotos(s); p.js('moverFoto(1,0)'); await guardarForm(p); exigir(igual(s.t.vehiculos[0].fotos, [URL_BASE + FOTO_B, URL_BASE + FOTO_A]), 'orden incorrecto');
});
await prueba('Al cruzar los 1100 px se redibuja con lo escrito', async () => {
  const { p } = await abrirForm(conDosCoches()); p.campos.color = 'Verde'; p.ctx.innerWidth = ANCHO > 1100 ? 390 : 1200; p.js('render()'); await p.reposo();
  exigir(leerCampos(p).color === 'Verde' && p.js('hayCambios()') === true, 'pierde lo escrito'); exigir(p.els.app.innerHTML.includes('fo-panel') === (ANCHO > 1100), 'no cambia de forma');
});

console.log('\n── Borrador si la página se recarga ──');
const AVISO = 'Hemos recuperado lo que estabas escribiendo', CLAVE = 'sd_borrador';
const teclear = (p, n, t) => { p.campos[n] = t; p.js(`escribirFormulario({target:{name:'${n}',value:${JSON.stringify(t)},dataset:{},closest:()=>null}})`); };
// La página se carga de cero con la misma pestaña: lo único que queda es lo guardado en ella y la base.
const recargar = async (s, p) => { const q = await Panel.abrir(s, p.sesion); await q.reposo(); q.avisa = t => q.avisos.some(a => a.includes(t)); if (q.js('S.view') === 'form') q.campos = leerCampos(q);
  q.js(`compressImage = async () => '${PIXEL}'`); q.elegir = (...xs) => q.js(`elegirFotos({files:${JSON.stringify(xs.map(n => ({ name: n })))}})`); return q; };
await prueba('Borrador: al recargar a mitad de un alta vuelve todo, y se guarda un solo coche', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s, 'showAddForm()'); for (const [k, v] of Object.entries({ ...NUEVO, notes: 'Dos\nlíneas' })) teclear(p, k, v);
  p.js("fExp=[{id:'x',concept:'ITV',amount:65.4,texto:'65,4',categoria:'Mantenimiento'}]; _fPaso=2"); elegir('1.jpg', '2.jpg'); await p.reposo(); const id = p.js('fNewId');
  const q = await recargar(s, p); exigir(q.js('S.view') === 'form' && q.avisa(AVISO) && !q.avisa('subir'), 'no lo recupera o avisa mal');
  exigir(q.campos.brand === 'Ford' && q.campos.purchasePrice === '9.000' && q.campos.notes === 'Dos\nlíneas' && q.js('_fPaso') === 2 && q.js('fPhotos.length') === 2 && q.js('fNewId') === id, 'falta algo');
  await guardarForm(q); const f = s.t.vehiculos.filter(v => v.marca === 'Ford' && v.modelo === 'Focus' && v.anio === 2021); exigir(f.length === 1 && f[0].id === id && f[0].fotos.length === 2 && fotosEnteras(s) && igual(listaGastos(s, id), ['ITV:65.4']), 'mal guardado');
  exigir(p.sesion.getItem(CLAVE) === null, 'el borrador sigue tras guardar'); const r = await recargar(s, q); exigir(r.js('S.view') === 'home', 'se abre otra vez');
});
await prueba('Borrador: el de una edición vuelve a su coche, sin tocar céntimos ni otros coches', async () => {
  const s = conCompleto(), antes = clone(fila(s)), { p } = await abrirForm(s); teclear(p, 'color', 'Verde'); const q = await recargar(s, p);
  exigir(q.js('S.editId') === V1 && q.campos.color === 'Verde' && !ventanaDe(q), 'no vuelve a su coche'); await guardarForm(q); exigir(igual(fila(s), { ...antes, color: 'Verde' }), JSON.stringify(fila(s)));
  const s2 = conDosCoches(), { p: a } = await abrirForm(s2); teclear(a, 'color', 'Verde'); s2.t.vehiculos = s2.t.vehiculos.filter(v => v.id !== V1); const b = await recargar(s2, a); exigir(b.js('S.view') === 'home' && b.avisa('ya no existe') && !b.js("vehiclesCache.some(v=>v.color==='Verde')"), 'se aplica a otro coche');
});
await prueba('Borrador: se borra al salir sin guardar, al cerrar sesión y si no hay cambios; y no lo abre otro usuario', async () => {
  const s = conDosCoches(), { p } = await abrirForm(s); exigir(p.sesion.getItem(CLAVE) === null, 'hay borrador sin escribir'); teclear(p, 'color', 'Verde'); exigir(p.sesion.getItem(CLAVE), 'no se guarda');
  teclear(p, 'color', ''); exigir(p.sesion.getItem(CLAVE) === null, 'queda al deshacer los cambios'); teclear(p, 'color', 'Verde'); p.js('salirDelFormulario()'); conVentana(p); pulsarVentana(p, '.fi-si'); await p.reposo(); exigir(p.sesion.getItem(CLAVE) === null, 'queda al salir');
  const { p: q } = await abrirForm(conDosCoches()); teclear(q, 'color', 'Verde'); q.srv.avisarSesion('SIGNED_OUT', null); exigir(q.sesion.getItem(CLAVE) === null, 'queda al cerrar sesión');
  const s3 = conDosCoches(), { p: r } = await abrirForm(s3); teclear(r, 'color', 'Verde'); s3.sesion = { user: { id: 'otro' } }; const t = await recargar(s3, r); exigir(t.js('S.view') === 'home' && t.sesion.getItem(CLAVE) === null, 'lo abre otro usuario');
});
await prueba('Borrador: si el coche ha cambiado en la base, avisa y deja elegir', async () => {
  const prepara = async () => { const s = conCompleto(), { p } = await abrirForm(s); teclear(p, 'color', 'Verde'); Object.assign(s.t.vehiculos[0], { precio_venta: 9999, updated_at: '2026-02-02T10:00:00Z' }); return [s, await recargar(s, p)]; };
  const [s, q] = await prepara(); exigir(ventanaDe(q).includes('Este vehículo ha cambiado') && ventanaDe(q).includes('Seguir con lo mío'), 'no avisa'); conVentana(q); pulsarVentana(q, '.sd-btn-sua'); q.presentes.delNueva = null; await guardarForm(q);
  exigir(s.t.vehiculos[0].color === 'Verde' && s.t.vehiculos[0].precio_venta === 9999, 'pisa el cambio de la base');
  const [s2, r] = await prepara(); conVentana(r); pulsarVentana(r, '.fi-si'); r.presentes.delNueva = null; await r.reposo(); exigir(leerCampos(r).color === 'Blanco' && leerCampos(r).salePrice === '9.999' && r.sesion.getItem(CLAVE) === null && s2.t.vehiculos[0].color === 'Blanco', 'no enseña lo guardado');
  const [s3, t] = await prepara(), u = await recargar(s3, t); exigir(ventanaDe(u).includes('ha cambiado'), 'si se recarga sin contestar, ya no pregunta');
});
await prueba('Borrador: si entretanto se vendió, sigue vendido', async () => {
  const s = conCompleto(), { p } = await abrirForm(s); teclear(p, 'color', 'Verde'); p.js("ponerCampo('status','disponible')"); Object.assign(s.t.vehiculos[0], { estado: 'vendido', publicado: false, precio_venta_final: 11000, fecha_venta: '2026-03-15', updated_at: '2026-03-15T10:00:00Z' });
  const q = await recargar(s, p); conVentana(q); pulsarVentana(q, '.sd-btn-sua'); q.presentes.delNueva = null; await guardarForm(q); const v = s.t.vehiculos[0]; exigir(v.estado === 'vendido' && v.precio_venta_final === 11000 && v.fecha_venta === '2026-03-15' && !v.publicado && v.color === 'Verde', JSON.stringify(v));
});
for (const esc of ['alta', 'edición']) await prueba(`Borrador: ${esc} cortada en cualquier paso, recargar y guardar → ni duplicados ni pérdidas`, async () => {
  let probados = 0;
  for (const modo of ['corte', 'corte sin respuesta']) for (let en = 0; en < 9; en++) {
    const s = conDosCoches(), { p, elegir } = await conFotos(s, esc === 'alta' ? 'showAddForm()' : undefined);
    if (esc === 'alta') for (const [k, v] of Object.entries(NUEVO)) teclear(p, k, v); else { teclear(p, 'color', 'Verde'); p.js("ponerCampo('status','reservado')"); p.campos.status = 'reservado'; }
    p.js("fExp=[{id:'x',concept:'Ruedas',amount:200,categoria:''},{id:'y',concept:'ITV',amount:60,categoria:''}]"); elegir('1.jpg'); await p.reposo(); const id = esc === 'alta' ? p.js('fNewId') : V1;
    s.vigilar({ en, modo }); await guardarForm(p); const acabado = p.js('S.view') !== 'form'; s.vigilar(null); if (acabado) continue; probados++;
    const q = await recargar(s, p), donde = `paso ${en}, ${modo}`; exigir(q.js('S.view') === 'form' && q.avisa(AVISO) && !ventanaDe(q), `${donde}: no lo recupera`); await guardarForm(q);
    const v = s.t.vehiculos.find(x => x.id === id); exigir(s.t.vehiculos.length === (esc === 'alta' ? 3 : 2), `${donde}: ${s.t.vehiculos.length} coches`); exigir(igual(listaGastos(s, id), ['ITV:60', 'Ruedas:200']), `${donde}: gastos ${listaGastos(s, id)}`);
    exigir(fotosEnteras(s) && v.fotos.length === (esc === 'alta' ? 1 : 3), `${donde}: fotos`); exigir(esc === 'alta' ? v.marca === 'Ford' : v.color === 'Verde' && v.estado === 'reservado', `${donde}: datos`);
    const h = s.t.historial_estados.filter(x => x.vehiculo_id === id).length; exigir(h === 1, `${donde}: ${h} apuntes en el historial`); exigir(q.sesion.getItem(CLAVE) === null, `${donde}: queda el borrador`);
  }
  exigir(probados >= 6, `solo ha cortado ${probados} veces`);
});
await prueba('Borrador: las fotos que no llegaron a subir se dicen en el aviso, y las subidas no se pierden', async () => {
  const s = conDosCoches(), { p, elegir } = await conFotos(s); elegir('1.jpg'); await p.reposo(); s.retener('foto.subir'); elegir('2.jpg', '3.jpg'); await p.reposo(); s.freno = null;
  const q = await recargar(s, p); exigir(q.avisa(AVISO) && q.avisa('2 fotos no llegaron a subir'), q.avisos.join('|')); exigir(q.js('fPhotos.length') === 3, `hay ${q.js('fPhotos.length')} fotos`); q.js('acabarFormulario(); showDash()'); await q.reposo(); exigir(s.archivos.has(FOTO_A) && s.archivos.has(FOTO_B), 'borra las del coche');
});
await prueba('Borrador: si falla la primera carga no se pierde, y uno estropeado no impide entrar', async () => {
  const s = conDosCoches(), { p } = await abrirForm(s); teclear(p, 'color', 'Verde'); s.vigilar({ en: 0, modo: 'corte' }); const q = await recargar(s, p); exigir(q.js('S.view') === 'home' && q.sesion.getItem(CLAVE), 'lo pierde'); s.vigilar(null); await q.js('loadData()'); await q.reposo(); exigir(q.js('S.view') === 'form' && leerCampos(q).color === 'Verde', 'no lo recupera al cargar bien');
  const m = memoria(); m.setItem(CLAVE, '{roto'); const r = await Panel.abrir(conDosCoches(), m); exigir(r.js('S.view') === 'home' && r.js('vehiclesCache.length') === 2, 'no deja entrar');
});

const mal = resultados.filter(r => !r.ok).length;
console.log(`\n${resultados.length - mal}/${resultados.length} pruebas pasan a ${ANCHO} px${version ? ` con el panel de la versión ${version}` : ''}.`);
// La segunda vuelta, con el ancho del móvil.
const movil = process.env.ANCHO ? 0 : (console.log('\n══ Otra vez, a 390 px ══'), spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, ANCHO: '390' } }).status);
process.exit(mal || movil ? 1 : 0);
