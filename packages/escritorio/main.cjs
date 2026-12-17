/**
 * App de escritorio de Telar Audio (Electron) — ADR-021.
 *
 * Una sola ventana nativa (sin navegador externo):
 *  - Sirve el export estático de Next (`frontend/`) por el protocolo `app://`.
 *  - Hace de proxy de `/backend/*` hacia el backend FastAPI empaquetado
 *    (`backend/telar-backend.exe`), que arranca como proceso hijo en un puerto
 *    local libre y se cierra con la app.
 *  - Le pasa al backend la carpeta de datos del usuario, los modelos Whisper
 *    incluidos y los binarios de FFmpeg incluidos (variables TELAR_*).
 *  - Limpia los trabajos temporales al arrancar y al salir (además del TTL y
 *    del barrido del backend, ver ADR-020).
 *  - Los «Descargar» de la web (blob + <a download>) abren el diálogo nativo
 *    de guardado.
 *
 * Modo de prueba de humo (`TELAR_PRUEBA_HUMO=1`): arranca todo, carga la app
 * oculta, prueba el protocolo, el proxy y un trabajo real de transcodificación
 * y sale con código 0/1. Lo usa `scripts/construir-instalador.mjs` para
 * verificar el ejecutable empaquetado sin intervención manual.
 */

'use strict';

const { app, BrowserWindow, Menu, dialog, protocol, session, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');

const ES_EMPAQUETADO = app.isPackaged;
const ES_PRUEBA_HUMO = process.env.TELAR_PRUEBA_HUMO === '1';
const ORIGEN_APP = 'app://telar';

/** Raíz de recursos: `resources/` empaquetado o `build/recursos` en desarrollo. */
const RUTA_RECURSOS = ES_EMPAQUETADO ? process.resourcesPath : path.join(__dirname, 'build', 'recursos');

const RUTA_FRONTEND = ES_EMPAQUETADO
  ? path.join(process.resourcesPath, 'frontend')
  : path.join(__dirname, '..', 'app', 'out');

const RUTA_BACKEND_EXE = ES_EMPAQUETADO
  ? path.join(process.resourcesPath, 'backend', 'telar-backend.exe')
  : path.join(__dirname, 'build', 'backend-dist', 'telar-backend', 'telar-backend.exe');

const RUTA_FFMPEG = ES_EMPAQUETADO
  ? path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe')
  : process.env.TELAR_FFMPEG_BINARIO || 'ffmpeg';
const RUTA_FFPROBE = ES_EMPAQUETADO
  ? path.join(process.resourcesPath, 'ffmpeg', 'ffprobe.exe')
  : process.env.TELAR_FFPROBE_BINARIO || 'ffprobe';

const RUTA_MODELOS = ES_EMPAQUETADO
  ? path.join(process.resourcesPath, 'modelos')
  : path.join(__dirname, '..', '..', 'backend', 'modelos');

const RUTA_ICONO = path.join(__dirname, 'recursos', 'icono.ico');

/** Estado vivo del proceso hijo del backend. */
let backend = null;
let puertoBackend = 0;
let ventana = null;
let carpetaDatos = '';
let carpetaLogs = '';
let cerrando = false;

// El protocolo debe declararse antes de `app.whenReady()`.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

// ------------------------------------------------------------------ backend

function puertoLibre() {
  return new Promise((resolver, rechazar) => {
    const servidor = net.createServer();
    servidor.unref();
    servidor.on('error', rechazar);
    servidor.listen(0, '127.0.0.1', () => {
      const { port } = servidor.address();
      servidor.close(() => resolver(port));
    });
  });
}

function esperar(ms) {
  return new Promise((resolver) => setTimeout(resolver, ms));
}

async function esperarBackend(puerto, proceso, limiteMs = 60000) {
  const inicio = Date.now();
  while (Date.now() - inicio < limiteMs) {
    if (proceso.exitCode !== null) {
      throw new Error(`El backend terminó antes de estar listo (código ${proceso.exitCode}).`);
    }
    try {
      const respuesta = await fetch(`http://127.0.0.1:${puerto}/api/v1/salud`, {
        signal: AbortSignal.timeout(2000),
      });
      if (respuesta.ok) return await respuesta.json();
    } catch {
      // Todavía arrancando (PyInstaller + importación de faster-whisper).
    }
    await esperar(250);
  }
  throw new Error('El backend no respondió a tiempo.');
}

function colaLog(nombre) {
  const flujo = fs.createWriteStream(path.join(carpetaLogs, nombre), { flags: 'a' });
  return flujo;
}

async function iniciarBackend() {
  if (!fs.existsSync(RUTA_BACKEND_EXE)) {
    throw new Error(`No se encontró el motor de audio en ${RUTA_BACKEND_EXE}.`);
  }
  carpetaDatos = path.join(app.getPath('userData'), 'datos');
  carpetaLogs = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(carpetaDatos, { recursive: true });
  fs.mkdirSync(carpetaLogs, { recursive: true });
  // Restos de una sesión anterior (cierre brusco): el backend también barre
  // huérfanos al arrancar, pero aquí se garantiza antes de arrancarlo.
  fs.rmSync(path.join(carpetaDatos, 'trabajos'), { recursive: true, force: true });

  puertoBackend = await puertoLibre();
  const entorno = {
    ...process.env,
    TELAR_PUERTO: String(puertoBackend),
    TELAR_HOST: '127.0.0.1',
    TELAR_DIR_DATOS: carpetaDatos,
    TELAR_LOG_ARCHIVO: path.join(carpetaLogs, 'backend.log'),
  };
  if (fs.existsSync(RUTA_MODELOS)) {
    entorno.TELAR_DIR_MODELOS_WHISPER = RUTA_MODELOS;
  }
  if (fs.existsSync(RUTA_FFMPEG)) {
    entorno.TELAR_FFMPEG_BINARIO = RUTA_FFMPEG;
  }
  if (fs.existsSync(RUTA_FFPROBE)) {
    entorno.TELAR_FFPROBE_BINARIO = RUTA_FFPROBE;
  }

  const proceso = spawn(RUTA_BACKEND_EXE, [], {
    env: entorno,
    cwd: carpetaDatos,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend = proceso;
  const salida = colaLog('backend-proceso.log');
  proceso.stdout.on('data', (trozo) => salida.write(trozo));
  proceso.stderr.on('data', (trozo) => salida.write(trozo));
  proceso.on('exit', (codigo) => {
    salida.write(`\n[escritorio] backend terminó con código ${codigo}\n`);
    if (backend === proceso) backend = null;
    if (!cerrando && !ES_PRUEBA_HUMO) {
      console.error(`[Telar] El backend local se detuvo inesperadamente (código ${codigo}).`);
    }
  });

  const salud = await esperarBackend(puertoBackend, proceso);
  return salud;
}

function detenerBackend() {
  const proceso = backend;
  backend = null;
  if (!proceso || proceso.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      // Mata también posibles hijos (FFmpeg) antes de cerrar.
      spawnSync('taskkill', ['/pid', String(proceso.pid), '/T', '/F'], { windowsHide: true });
    } else {
      proceso.kill('SIGTERM');
    }
  } catch {
    try {
      proceso.kill();
    } catch {
      // Ya no existe.
    }
  }
}

function limpiarTrabajosTemporales() {
  if (!carpetaDatos) return;
  try {
    fs.rmSync(path.join(carpetaDatos, 'trabajos'), { recursive: true, force: true });
  } catch {
    // El backend lo barrerá al arrancar de nuevo.
  }
}

// ----------------------------------------------------------- protocolo app

const TIPOS_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml',
  '.webmanifest': 'application/manifest+json',
  '.bin': 'application/octet-stream',
};

function archivoEstatico(rutaRelativa) {
  const raiz = path.resolve(RUTA_FRONTEND);
  const normalizada = path.normalize(rutaRelativa).replace(/^([/\\])+/, '');
  const base = path.resolve(raiz, normalizada);
  if (base !== raiz && !base.startsWith(raiz + path.sep)) return null;
  const candidatos = [];
  if (normalizada === '' || normalizada === '.' || rutaRelativa.endsWith('/')) {
    candidatos.push(path.join(base, 'index.html'));
  } else {
    candidatos.push(base);
    if (!path.extname(base)) {
      candidatos.push(`${base}.html`, path.join(base, 'index.html'));
    }
  }
  for (const candidato of candidatos) {
    try {
      if (fs.statSync(candidato).isFile()) return candidato;
    } catch {
      // Probar siguiente candidato.
    }
  }
  return null;
}

async function servirEstatico(request, url) {
  let rutaRelativa;
  try {
    rutaRelativa = decodeURIComponent(url.pathname);
  } catch {
    return new Response('Ruta inválida', { status: 400 });
  }
  const archivo = archivoEstatico(rutaRelativa);
  if (!archivo) {
    return new Response('No encontrado', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const estadistica = fs.statSync(archivo);
  const extension = path.extname(archivo).toLowerCase();
  const cabeceras = {
    'content-type': TIPOS_MIME[extension] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': rutaRelativa.startsWith('/_next/static') ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  const rango = request.headers.get('range');
  let inicio = 0;
  let fin = estadistica.size - 1;
  let estado = 200;
  if (rango && rango.startsWith('bytes=')) {
    const [desdeTexto, hastaTexto] = rango.slice(6).split(',')[0].split('-');
    const desde = Number.parseInt(desdeTexto, 10);
    const hasta = hastaTexto ? Number.parseInt(hastaTexto, 10) : fin;
    if (!Number.isFinite(desde) || desde < 0 || desde >= estadistica.size || !Number.isFinite(hasta) || hasta < desde) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${estadistica.size}` } });
    }
    inicio = desde;
    fin = Math.min(hasta, estadistica.size - 1);
    estado = 206;
    cabeceras['content-range'] = `bytes ${inicio}-${fin}/${estadistica.size}`;
  }
  cabeceras['content-length'] = String(Math.max(0, fin - inicio + 1));
  if (request.method === 'HEAD') {
    return new Response(null, { status: estado, headers: cabeceras });
  }
  const flujo = fs.createReadStream(archivo, { start: inicio, end: fin });
  return new Response(Readable.toWeb(flujo), { status: estado, headers: cabeceras });
}

function proxyBackend(request, url) {
  const rutaDestino = url.pathname.replace(/^\/backend/, '') || '/';
  const cabeceras = {};
  for (const [clave, valor] of request.headers) {
    const minuscula = clave.toLowerCase();
    if (['host', 'origin', 'referer', 'connection', 'accept-encoding'].includes(minuscula)) continue;
    cabeceras[clave] = valor;
  }
  cabeceras.host = `127.0.0.1:${puertoBackend}`;

  return new Promise((resolver) => {
    if (!puertoBackend) {
      resolver(
        new Response(
          JSON.stringify({
            title: 'Motor de audio no disponible',
            detail: 'El backend local no está en marcha.',
            codigo: 'BACKEND_NO_DISPONIBLE',
            categoria: 'temporal',
            reintentable: true,
          }),
          { status: 503, headers: { 'content-type': 'application/problem+json' } },
        ),
      );
      return;
    }
    const peticion = http.request(
      {
        host: '127.0.0.1',
        port: puertoBackend,
        path: `${rutaDestino}${url.search}`,
        method: request.method,
        headers: cabeceras,
      },
      (respuesta) => {
        const cabecerasRespuesta = {};
        for (const [clave, valor] of Object.entries(respuesta.headers)) {
          if (valor === undefined) continue;
          if (['connection', 'transfer-encoding', 'keep-alive'].includes(clave)) continue;
          cabecerasRespuesta[clave] = Array.isArray(valor) ? valor.join(', ') : valor;
        }
        const estado = respuesta.statusCode || 502;
        // 204/205/304 no pueden llevar cuerpo en la Response de Fetch.
        if (estado === 204 || estado === 205 || estado === 304) {
          respuesta.resume();
          resolver(new Response(null, { status: estado, headers: cabecerasRespuesta }));
          return;
        }
        resolver(
          new Response(Readable.toWeb(respuesta), {
            status: estado,
            headers: cabecerasRespuesta,
          }),
        );
      },
    );
    peticion.on('error', (error) => {
      resolver(
        new Response(
          JSON.stringify({
            title: 'Motor de audio no disponible',
            detail: `No se pudo contactar con el backend local: ${error.message}`,
            codigo: 'BACKEND_NO_DISPONIBLE',
            categoria: 'temporal',
            reintentable: true,
          }),
          { status: 502, headers: { 'content-type': 'application/problem+json' } },
        ),
      );
    });
    if (request.body) {
      const cuerpo = Readable.fromWeb(request.body);
      cuerpo.on('error', () => peticion.destroy());
      cuerpo.pipe(peticion);
    } else {
      peticion.end();
    }
    request.signal?.addEventListener('abort', () => peticion.destroy());
  });
}

async function manejarProtocolo(request) {
  const url = new URL(request.url);
  if (url.host !== 'telar') {
    return new Response('Origen no permitido', { status: 403 });
  }
  if (url.pathname === '/backend' || url.pathname.startsWith('/backend/')) {
    return proxyBackend(request, url);
  }
  return servirEstatico(request, url);
}

// --------------------------------------------------------------- ventana

function crearVentana() {
  ventana = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#131014',
    title: 'Telar Audio',
    icon: RUTA_ICONO,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  ventana.once('ready-to-show', () => {
    if (!ES_PRUEBA_HUMO) ventana.show();
  });
  ventana.on('closed', () => {
    ventana = null;
  });
  ventana.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  ventana.webContents.on('will-navigate', (evento, url) => {
    if (!url.startsWith(ORIGEN_APP)) {
      evento.preventDefault();
      if (url.startsWith('http://') || url.startsWith('https://')) void shell.openExternal(url);
    }
  });

  void ventana.loadURL(`${ORIGEN_APP}/`);
}

function configurarDescargas() {
  session.defaultSession.on('will-download', (_evento, elemento) => {
    const nombreSugerido = elemento.getFilename();
    elemento.pause();
    void dialog
      .showSaveDialog(ventana ?? undefined, {
        title: 'Guardar archivo',
        defaultPath: path.join(app.getPath('downloads'), nombreSugerido),
      })
      .then(({ canceled, filePath }) => {
        if (canceled || !filePath) {
          elemento.cancel();
          return;
        }
        elemento.setSavePath(filePath);
        elemento.resume();
      });
  });
}

// ------------------------------------------------------- prueba de humo

async function ejecutarPruebaHumo() {
  const erroresConsola = [];
  ventana.webContents.on('console-message', (...argumentos) => {
    const evento = argumentos[0];
    if (evento && typeof evento === 'object' && 'message' in evento) {
      if (evento.level === 'error' || evento.level === 3) erroresConsola.push(String(evento.message));
      return;
    }
    if (typeof argumentos[1] === 'number' && argumentos[1] >= 3) {
      erroresConsola.push(String(argumentos[2]));
    }
  });

  const codigo = `(async () => {
    const resultado = {};
    try {
      resultado.inicio = (await fetch('/')).status;
      resultado.expres = (await fetch('/expres')).status;
      const salud = await fetch('/backend/api/v1/salud');
      resultado.salud = await salud.json();
      resultado.subtle = Boolean(globalThis.crypto && crypto.subtle);
      await new Promise((r) => setTimeout(r, 1500));
      resultado.titulo = document.title;
      resultado.textoVisible = document.body.innerText.trim().length;
      const muestras = new Uint8Array(44100 * 2);
      const cabecera = new ArrayBuffer(44);
      const vista = new DataView(cabecera);
      const ascii = (o, t) => { for (let i = 0; i < t.length; i += 1) new Uint8Array(cabecera)[o + i] = t.charCodeAt(i); };
      ascii(0, 'RIFF'); vista.setUint32(4, 36 + muestras.length, true); ascii(8, 'WAVE');
      ascii(12, 'fmt '); vista.setUint32(16, 16, true); vista.setUint16(20, 1, true);
      vista.setUint16(22, 1, true); vista.setUint32(24, 44100, true); vista.setUint32(28, 88200, true);
      vista.setUint16(32, 2, true); vista.setUint16(34, 16, true); ascii(36, 'data');
      vista.setUint32(40, muestras.length, true);
      const formulario = new FormData();
      formulario.append('archivo', new Blob([cabecera, muestras], { type: 'audio/wav' }), 'humo.wav');
      formulario.append('parametros', '{}');
      const creado = await (await fetch('/backend/api/v1/transcodificar/trabajos', { method: 'POST', body: formulario })).json();
      resultado.trabajo = Boolean(creado.id);
      let estado = null;
      for (let i = 0; i < 300; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        estado = await (await fetch('/backend/api/v1/transcodificar/trabajos/' + creado.id)).json();
        if (estado.estado === 'completado' || estado.estado === 'error') break;
      }
      resultado.transcodificar = estado && estado.estado;
      const parcial = await fetch('/backend/api/v1/transcodificar/trabajos/' + creado.id + '/resultado', { headers: { range: 'bytes=0-43' } });
      resultado.rango = parcial.status;
      resultado.bytesRango = (await parcial.arrayBuffer()).byteLength;
      await fetch('/backend/api/v1/transcodificar/trabajos/' + creado.id, { method: 'DELETE' });
      resultado.borrado = true;
    } catch (error) {
      resultado.error = String(error && error.stack ? error.stack : error);
    }
    return resultado;
  })()`;

  try {
    await new Promise((resolver, rechazar) => {
      ventana.webContents.once('did-finish-load', resolver);
      ventana.webContents.once('did-fail-load', (_e, codigoError, descripcion) =>
        rechazar(new Error(`La app no cargó: ${descripcion} (${codigoError})`)),
      );
    });
    const resultado = await ventana.webContents.executeJavaScript(codigo, true);
    resultado.erroresConsola = erroresConsola;
    const correcto =
      resultado.inicio === 200 &&
      resultado.expres === 200 &&
      resultado.subtle === true &&
      typeof resultado.titulo === 'string' &&
      resultado.titulo.includes('Telar Audio') &&
      resultado.textoVisible > 20 &&
      resultado.salud &&
      resultado.salud.estado === 'ok' &&
      resultado.trabajo === true &&
      resultado.transcodificar === 'completado' &&
      resultado.rango === 206 &&
      resultado.bytesRango === 44 &&
      resultado.borrado === true &&
      erroresConsola.length === 0 &&
      !resultado.error;
    console.log(`[humo] ${JSON.stringify(resultado)}`);
    console.log(`[humo] ${correcto ? 'OK' : 'FALLÓ'}`);
    limpiarTrabajosTemporales();
    detenerBackend();
    app.exit(correcto ? 0 : 1);
  } catch (error) {
    console.error(`[humo] FALLÓ: ${error && error.stack ? error.stack : error}`);
    limpiarTrabajosTemporales();
    detenerBackend();
    app.exit(1);
  }
}

// ----------------------------------------------------------------- ciclo

const bloqueoInstancia = app.requestSingleInstanceLock();
if (!bloqueoInstancia) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (ventana) {
      if (ventana.isMinimized()) ventana.restore();
      ventana.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    protocol.handle('app', manejarProtocolo);
    configurarDescargas();

    let errorMotor = null;
    try {
      await iniciarBackend();
    } catch (error) {
      errorMotor = error;
      if (!ES_PRUEBA_HUMO) {
        const detalle = error && error.message ? error.message : String(error);
        void dialog.showMessageBox({
          type: 'warning',
          title: 'Telar Audio',
          message: 'El motor de audio no arrancó.',
          detail:
            `${detalle}\n\nLa app abrirá igualmente, pero las funciones que dependen del backend ` +
            `(limpieza, transcripción, audios largos) no estarán disponibles.\n\n` +
            `Registro: ${path.join(carpetaLogs, 'backend.log')}`,
          buttons: ['Abrir igualmente'],
        });
      }
    }

    crearVentana();

    if (ES_PRUEBA_HUMO) {
      if (errorMotor) {
        console.error(`[humo] FALLÓ: ${errorMotor.message}`);
        app.exit(1);
        return;
      }
      void ejecutarPruebaHumo();
    }
  });

  app.on('before-quit', () => {
    cerrando = true;
    detenerBackend();
  });

  app.on('will-quit', () => {
    // Al cerrar la app no debe quedar nada temporal en disco (ADR-020/021).
    limpiarTrabajosTemporales();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
