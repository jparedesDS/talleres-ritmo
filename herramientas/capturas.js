'use strict';
/**
 * Genera las capturas de pantalla del README.
 *
 *   node herramientas/capturas.js
 *
 * Arranca el programa con los datos de DEMOSTRACIÓN en una carpeta temporal
 * (nunca con datos reales), abre Chrome sin ventana, recorre las pantallas y
 * guarda las imágenes en docs/capturas/.
 *
 * Sirve para rehacerlas de golpe cuando cambia la interfaz.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const SALIDA = path.join(RAIZ, 'docs', 'capturas');
const ANCHO = 1360;
const ALTO = 860;

const NAVEGADORES = [
  path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
];

const temporal = fs.mkdtempSync(path.join(os.tmpdir(), 'taller-capturas-'));
const perfil = path.join(temporal, 'perfil');
let servidor = null;
let navegador = null;

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

async function puertoLibre() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// --- Programa -------------------------------------------------------------
async function arrancarPrograma() {
  // Datos de demostración, con las citas puestas en la semana actual
  const usarDemo = spawn(process.execPath, [path.join(RAIZ, 'herramientas', 'usar-demo.js')], {
    cwd: RAIZ,
    env: { ...process.env, TALLER_DATOS: temporal },
    stdio: 'ignore',
  });
  await new Promise((r) => usarDemo.on('exit', r));

  const puerto = await puertoLibre();
  servidor = spawn(process.execPath, ['--no-warnings', path.join(RAIZ, 'server', 'index.js')], {
    cwd: RAIZ,
    env: { ...process.env, TALLER_DATOS: temporal, PUERTO: String(puerto), HOST: '127.0.0.1', TALLER_ABRIR: '0' },
    stdio: 'ignore',
  });

  const base = `http://127.0.0.1:${puerto}`;
  const limite = Date.now() + 20000;
  while (Date.now() < limite) {
    try {
      if ((await fetch(`${base}/api/sesion`, { headers: { 'X-Taller': '1' } })).ok) return base;
    } catch {
      /* todavía no escucha */
    }
    await esperar(200);
  }
  throw new Error('El programa no arrancó');
}

/** La demo entra con admin/admin y obliga a cambiarla: se cambia por API. */
async function prepararUsuario(base) {
  const clave = 'CapturasRitmo26';
  let cookie = '';
  const pedir = async (metodo, ruta, cuerpo) => {
    const res = await fetch(base + ruta, {
      method: metodo,
      headers: { 'X-Taller': '1', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const t = c.split(';')[0];
      if (t.includes('=') && !t.endsWith('=')) cookie = t;
    }
    return res;
  };
  await pedir('POST', '/api/login', { usuario: 'admin', clave: 'admin' });
  await pedir('PUT', '/api/usuarios/1', { clave_actual: 'admin', clave });
  return clave;
}

// --- Navegador por CDP ----------------------------------------------------
function rutaNavegador() {
  for (const r of NAVEGADORES) {
    if (r && fs.existsSync(r)) return r;
  }
  throw new Error('No se ha encontrado Chrome ni Edge en este equipo.');
}

async function abrirNavegador() {
  const puerto = await puertoLibre();
  navegador = spawn(rutaNavegador(), [
    '--headless=new',
    `--remote-debugging-port=${puerto}`,
    `--user-data-dir=${perfil}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--hide-scrollbars',
    `--window-size=${ANCHO},${ALTO}`,
    'about:blank',
  ], { stdio: 'ignore' });

  const limite = Date.now() + 20000;
  while (Date.now() < limite) {
    try {
      const res = await fetch(`http://127.0.0.1:${puerto}/json/version`);
      if (res.ok) return puerto;
    } catch {
      /* todavía no */
    }
    await esperar(200);
  }
  throw new Error('El navegador no respondió');
}

/** Conexión CDP a una pestaña nueva. */
async function conectar(puertoCdp) {
  const res = await fetch(`http://127.0.0.1:${puertoCdp}/json/new?about:blank`, { method: 'PUT' });
  const pestana = await res.json();
  const ws = new WebSocket(pestana.webSocketDebuggerUrl);
  await new Promise((ok, mal) => {
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', mal, { once: true });
  });

  let id = 0;
  const pendientes = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pendientes.has(m.id)) {
      const { ok, mal } = pendientes.get(m.id);
      pendientes.delete(m.id);
      if (m.error) mal(new Error(m.error.message));
      else ok(m.result);
    }
  });

  const enviar = (method, params = {}) => new Promise((ok, mal) => {
    id += 1;
    pendientes.set(id, { ok, mal });
    ws.send(JSON.stringify({ id, method, params }));
  });

  return { enviar, cerrar: () => ws.close() };
}

async function principal() {
  fs.mkdirSync(SALIDA, { recursive: true });
  console.log('  Arrancando el programa con los datos de demostración...');
  const base = await arrancarPrograma();
  const clave = await prepararUsuario(base);

  console.log('  Abriendo el navegador...');
  const puertoCdp = await abrirNavegador();
  const cdp = await conectar(puertoCdp);

  await cdp.enviar('Page.enable');
  await cdp.enviar('Runtime.enable');
  await cdp.enviar('Emulation.setDeviceMetricsOverride', {
    width: ANCHO, height: ALTO, deviceScaleFactor: 1, mobile: false,
  });

  const ir = async (url) => {
    await cdp.enviar('Page.navigate', { url });
    await esperar(1200);
  };
  const ejecutar = async (expresion) => {
    const r = await cdp.enviar('Runtime.evaluate', {
      expression: `(async () => { ${expresion} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'error en la página');
    return r.result.value;
  };
  const capturar = async (nombre) => {
    const { data } = await cdp.enviar('Page.captureScreenshot', { format: 'png' });
    const destino = path.join(SALIDA, `${nombre}.png`);
    fs.writeFileSync(destino, Buffer.from(data, 'base64'));
    console.log(`    ${nombre}.png`);
  };

  await ir(base);
  await ejecutar(`
    const f = document.getElementById('form-login');
    f.usuario.value = 'admin';
    f.clave.value = ${JSON.stringify(clave)};
    f.requestSubmit();
    await new Promise(r => setTimeout(r, 2500));
  `);

  const pantallas = [
    ['panel', '#/panel', ''],
    ['agenda', '#/agenda', ''],
    ['citas', '#/citas', ''],
    ['informes', '#/informes', ''],
    // Para la ficha se elige el cliente con más coches: es lo que mejor enseña
    // que un mismo cliente puede traer el suyo, el de su mujer y el de sus hijos.
    ['clientes', '#/clientes', `
      // Sin barras invertidas: esto viaja dentro de un template literal y
      // ahí  o \d se perderían por el camino.
      const matriculas = (f) => (f.textContent.match(/[0-9]{4}[ ]?[A-Z]{3}/g) || []).length;
      const filas = [...document.querySelectorAll('#vista tbody tr')];
      const elegida = filas.slice().sort((a, b) => matriculas(b) - matriculas(a))[0];
      if (elegida) elegida.click();
      await new Promise(r => setTimeout(r, 1200));
    `],
  ];

  console.log('  Capturando pantallas...');
  for (const [nombre, hash, extra] of pantallas) {
    await ejecutar(`
      document.querySelectorAll('.modal').forEach(m => m.remove());
      document.getElementById('capa-modal').classList.add('oculto');
      location.hash = ${JSON.stringify(hash)};
      await new Promise(r => setTimeout(r, 1600));
      ${extra}
    `);
    await capturar(nombre);
  }

  // La misma pantalla en la apariencia sobria, para enseñar la opción
  await ejecutar(`
    document.querySelectorAll('.modal').forEach(m => m.remove());
    document.getElementById('capa-modal').classList.add('oculto');
    location.hash = '#/panel';
    await new Promise(r => setTimeout(r, 1200));
    document.getElementById('btn-apariencia').click();
    await new Promise(r => setTimeout(r, 1500));
  `);
  await capturar('panel-sobrio');

  cdp.cerrar();
  console.log(`\n  Capturas guardadas en ${SALIDA}\n`);
}

function limpiar() {
  if (navegador && !navegador.killed) navegador.kill();
  if (servidor && !servidor.killed) servidor.kill();
  try {
    fs.rmSync(temporal, { recursive: true, force: true });
  } catch {
    /* Windows retiene algún fichero un instante; es temporal */
  }
}

principal()
  .then(() => {
    limpiar();
    process.exit(0);
  })
  .catch((e) => {
    console.error('\n  No se pudieron hacer las capturas:', e.message);
    limpiar();
    process.exit(1);
  });
