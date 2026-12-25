// Prueba que el panel no pierde ni duplica datos si falla la conexión a mitad de un guardado,
// y que cambiar de pestaña del navegador y volver no estropea lo que hay en pantalla.
// Ejecuta el código real de template/index.html con una pantalla mínima simulada y un
// Supabase en memoria. No se conecta a nada.
// Uso: npm run test:guardado — sale con código 1 si algo falla.
//      npm run test:guardado -- --version=988b409  → mismas pruebas con el panel de esa versión de git.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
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
        list: async () => ({ data: [], error: null }),
      }) },
    };
  }
}

// ─── Pantalla mínima ──────────────────────────────────────────
class Elemento {
  constructor() {
    this.style = {}; this.dataset = {}; this.innerHTML = ''; this.textContent = ''; this.value = ''; this.hijos = []; this.sub = {};
    const c = new Set(['hidden']);
    this.classList = { add: (...x) => x.forEach(y => c.add(y)), remove: (...x) => x.forEach(y => c.delete(y)), contains: x => c.has(x),
      toggle: (x, si = !c.has(x)) => (si ? c.add(x) : c.delete(x)) };
  }
  appendChild(h) { this.hijos.push(h); return h; }
  querySelector(s) { return (this.sub[s] ??= new Elemento()); }
  querySelectorAll() { return []; }
  addEventListener() {} removeEventListener() {} remove() {} focus() {} scrollIntoView() {}
  closest() { return (this.padre ??= new Elemento()); }
  setSelectionRange(...x) { this.cursor = x; }
  getContext() { return new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true }); }
}
const memoria = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };

class Panel {
  static async abrir(srv, sesion = memoria()) {
    const p = new Panel();
    p.srv = srv; p.sesion = sesion; p.campos = {}; p.pdfs = []; p.errores = [];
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
    p.oyentes = {};
    const document = {
      body: p.body, title: '', visibilityState: 'visible', activeElement: null, documentElement: new Elemento(),
      // La lista nueva, su ficha y sus ventanas solo existen cuando se dibujan, y esta pantalla no las dibuja.
      getElementById: id => (['vehResultados', 'vehFilas', 'ficha', 'delNueva'].includes(id) ? null : els[id] ??= new Elemento()), createElement: () => new Elemento(),
      querySelector: () => null, querySelectorAll: q => (q === '.web-period-btn' ? p.periodos : []),
      addEventListener: (tipo, f) => (p.oyentes[tipo] ??= []).push(f), removeEventListener() {},
    };
    class jsPDF {
      constructor() {
        return new Proxy(this, { get: (_, k) => k === 'splitTextToSize' ? s => [s] : k === 'save' ? n => p.pdfs.push(n) : () => {} });
      }
    }
    const ctx = p.ctx = vm.createContext({
      document, CLIENT_CONFIG: { businessName: 'Prueba', bucket: BUCKET, address: '', city: '' },
      supabase: { createClient: () => srv.cliente() }, jspdf: { jsPDF },
      Chart: class { static getChart() {} destroy() {} update() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
      localStorage: memoria(), sessionStorage: sesion, navigator: {}, confirm: () => true, scrollY: 0, scrollTo: (x, y) => { ctx.scrollY = y; }, innerWidth: 1200,
      addEventListener() {}, requestAnimationFrame: f => setImmediate(f), clearTimeout() {},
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
  p.els.app.innerHTML = ''; s.vigilar(null);
  await p.js(`updatePublicado('${V1}',true)`); await p.reposo();
  exigir(coche().publicado === false && !s.pasos.includes('vehiculos.update'), 'lo ha publicado');
  exigir(p.avisa('está vendido'), 'no avisa');
  exigir(/<input type="checkbox"\s+onchange="updatePublicado/.test(p.els.app.innerHTML), 'el interruptor no queda apagado');
  const b = await panelConVendido(true);
  await b.p.js(`updatePublicado('${V1}',false)`);
  exigir(b.coche().publicado === false, 'no deja retirarlo');
});
await prueba('Catálogo: no se puede publicar un vendido desde el formulario de edición', async () => {
  const { p } = await panelConVendido(true);
  p.js(`showEdit('${V1}')`); await p.reposo();
  exigir(/id="pubHidden" value="false"/.test(p.els.app.innerHTML), 'el interruptor sale encendido');
  let estado = 'vendido';
  p.ctx.document.querySelector = q => (q === '[name="status"]' ? { value: estado } : null);
  p.els.pubCheck = Object.assign(new Elemento(), { checked: true }); p.els.pubHidden = new Elemento();
  p.js('refreshPubDisplay()');
  exigir(p.els.pubCheck.checked === false && p.els.pubHidden.value === 'false', 'el interruptor no queda apagado');
  exigir(p.avisa('está vendido'), 'no avisa');
  estado = 'disponible'; p.els.pubCheck.checked = true;
  p.js('refreshPubDisplay()');
  exigir(p.els.pubHidden.value === 'true', 'no deja publicar uno que ya no está vendido');
  estado = 'vendido';
  p.js("updateSoldFields('vendido')");
  exigir(p.els.pubCheck.checked === false && p.els.pubHidden.value === 'false', 'al volver a vendido sigue encendido');
});
await prueba('Catálogo: un vendido que vuelve a otro estado no se publica solo y avisa', async () => {
  for (const publicado of [false, true]) {
    const a = await panelConVendido(publicado);
    a.p.js(`changeStatus('${V1}','disponible')`); await a.p.reposo();
    exigir(a.coche().estado === 'disponible' && a.coche().publicado === false, 'se publica solo desde el detalle');
    exigir(a.p.avisa('Publícalo otra vez'), 'no avisa desde el detalle');
  }
  const b = await panelConVendido(false);
  b.p.js(`showEdit('${V1}')`); await b.p.reposo();
  b.p.campos = fichaCoche({ status: 'disponible' });
  await b.p.js('saveVehicle()'); await b.p.reposo();
  exigir(b.coche().estado === 'disponible' && b.coche().publicado === false, 'se publica solo desde la ficha');
  exigir(b.p.avisa('Publícalo otra vez'), 'no avisa desde la ficha');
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
async function panelEn(preparar = () => {}, s = servidorConCoche()) {
  const p = await Panel.abrir(s);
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
  // Con un vendido: es el que en ordenador sigue abriendo la ficha a pantalla completa.
  const servidor = conVisitas(); servidor.t.vehiculos[0].estado = 'vendido';
  const { p } = await panelEn(q => q.js("setHomeTab('web')"), servidor);
  p.js("applyWebPeriod('3m')");
  p.js(`showDetail('${V1}')`); await p.reposo();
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

const mal = resultados.filter(r => !r.ok).length;
console.log(`\n${resultados.length - mal}/${resultados.length} pruebas pasan${version ? ` con el panel de la versión ${version}` : ''}.`);
process.exit(mal ? 1 : 0);
