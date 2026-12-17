#!/usr/bin/env node
/**
 * Construye el instalador Windows de Telar Audio (ADR-021):
 *
 *   1. Export estático de Next (`TELAR_ESCRITORIO=1` → packages/app/out).
 *   2. Backend empaquetado con PyInstaller (backend/servidor_escritorio.py →
 *      packages/escritorio/build/backend-dist/telar-backend/telar-backend.exe).
 *   3. Copia de ffmpeg.exe y ffprobe.exe del sistema a build/ffmpeg.
 *   4. electron-builder → instalador NSIS en packages/escritorio/dist.
 *   5. Prueba de humo del ejecutable desempaquetado (`TELAR_PRUEBA_HUMO=1`):
 *      ventana oculta, protocolo app://, proxy /backend y un trabajo real.
 *
 * Variables útiles:
 *   TELAR_OMITIR_BACKEND=1  reutiliza el backend-dist ya compilado (iteración rápida)
 *   TELAR_FFMPEG_DIR=...    carpeta con ffmpeg.exe y ffprobe.exe (por defecto: PATH)
 *   TELAR_SIN_HUMO=1        no ejecuta la prueba de humo final
 *   TELAR_SOLO_PREPARAR=1   se detiene antes de electron-builder
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ESCRITORIO = path.join(RAIZ, 'packages', 'escritorio');
const BUILD = path.join(ESCRITORIO, 'build');
const ES_WINDOWS = process.platform === 'win32';
const PYTHON = path.join(RAIZ, 'backend', '.venv', ES_WINDOWS ? 'Scripts' : 'bin', ES_WINDOWS ? 'python.exe' : 'python');
const BINARIOS = path.join(RAIZ, 'node_modules', '.bin');

function paso(titulo) {
  console.log(`\n=== ${titulo} ===`);
}

function ejecutar(comando, args, opciones = {}) {
  const resultado = spawnSync(comando, args, {
    cwd: opciones.cwd ?? RAIZ,
    stdio: opciones.capturar ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: opciones.env ?? process.env,
    shell: opciones.shell ?? false,
    timeout: opciones.timeout,
  });
  if (resultado.error) throw resultado.error;
  if (resultado.status !== 0) {
    if (opciones.capturar) {
      console.error(resultado.stdout ?? '');
      console.error(resultado.stderr ?? '');
    }
    throw new Error(`${path.basename(comando)} ${args.join(' ')} terminó con código ${resultado.status}`);
  }
  return resultado;
}

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function existeArchivo(ruta) {
  try {
    return fs.statSync(ruta).isFile();
  } catch {
    return false;
  }
}

function verificarEntorno() {
  if (!ES_WINDOWS) {
    throw new Error('El instalador NSIS de Windows solo se puede construir en Windows.');
  }
  if (!existeArchivo(PYTHON)) {
    throw new Error(`No se encontró el Python del backend en ${PYTHON}. Crea el venv del backend (ver README).`);
  }
  try {
    ejecutar(PYTHON, ['-c', 'import PyInstaller, PIL'], { capturar: true });
  } catch {
    throw new Error(
      'Faltan dependencias de empaquetado en el venv del backend. Ejecuta: ' +
        'backend/.venv/Scripts/python.exe -m pip install pyinstaller pillow',
    );
  }
}

function construirFrontend() {
  paso('1/5 Export estático de Next (TELAR_ESCRITORIO=1)');
  ejecutar('npm', ['run', 'build', '-w', '@telar/app'], {
    env: { ...process.env, TELAR_ESCRITORIO: '1' },
    shell: ES_WINDOWS,
  });
  const out = path.join(RAIZ, 'packages', 'app', 'out');
  if (!existeArchivo(path.join(out, 'index.html')) || !existeArchivo(path.join(out, 'expres.html'))) {
    throw new Error(`El export estático no generó lo esperado en ${out}.`);
  }
  console.log(`Export estático listo: ${out}`);
}

function construirBackend() {
  paso('2/5 Backend empaquetado con PyInstaller');
  const exe = path.join(BUILD, 'backend-dist', 'telar-backend', 'telar-backend.exe');
  if (process.env.TELAR_OMITIR_BACKEND === '1' && existeArchivo(exe)) {
    console.log('TELAR_OMITIR_BACKEND=1: se reutiliza el backend ya compilado.');
    return;
  }
  ejecutar(PYTHON, [
    '-m',
    'PyInstaller',
    '--noconfirm',
    '--clean',
    '--onedir',
    '--windowed',
    '--name',
    'telar-backend',
    '--distpath',
    path.join(BUILD, 'backend-dist'),
    '--workpath',
    path.join(BUILD, 'pyinstaller-trabajo'),
    '--specpath',
    BUILD,
    '--paths',
    path.join(RAIZ, 'backend'),
    '--collect-all',
    'faster_whisper',
    '--collect-all',
    'ctranslate2',
    '--collect-all',
    'av',
    '--collect-all',
    'onnxruntime',
    '--collect-all',
    'tokenizers',
    '--collect-submodules',
    'uvicorn',
    '--hidden-import',
    'app.main',
    path.join(RAIZ, 'backend', 'servidor_escritorio.py'),
  ]);
  if (!existeArchivo(exe)) {
    throw new Error(`PyInstaller no generó ${exe}.`);
  }
  console.log(`Backend empaquetado listo: ${exe}`);
}

function directorioFfmpeg() {
  if (process.env.TELAR_FFMPEG_DIR) return process.env.TELAR_FFMPEG_DIR;
  const resultado = spawnSync('where', ['ffmpeg'], { encoding: 'utf8', shell: ES_WINDOWS });
  if (resultado.status === 0) {
    const primera = (resultado.stdout ?? '')
      .split(/\r?\n/)
      .map((linea) => linea.trim())
      .find(Boolean);
    if (primera) return path.dirname(primera);
  }
  return null;
}

function prepararFfmpeg() {
  paso('3/5 FFmpeg nativo para el backend');
  const origen = directorioFfmpeg();
  if (!origen) {
    throw new Error(
      'No se encontró ffmpeg en el PATH. Instala FFmpeg o define TELAR_FFMPEG_DIR con la carpeta que contiene ffmpeg.exe y ffprobe.exe.',
    );
  }
  const destino = path.join(BUILD, 'ffmpeg');
  fs.mkdirSync(destino, { recursive: true });
  for (const nombre of ['ffmpeg.exe', 'ffprobe.exe']) {
    const desde = path.join(origen, nombre);
    if (!existeArchivo(desde)) {
      throw new Error(`Falta ${nombre} en ${origen}.`);
    }
    const hacia = path.join(destino, nombre);
    const tamanoOrigen = fs.statSync(desde).size;
    if (!existeArchivo(hacia) || fs.statSync(hacia).size !== tamanoOrigen) {
      fs.copyFileSync(desde, hacia);
    }
    console.log(`  ${nombre}: ${mb(tamanoOrigen)}`);
  }
}

function verificarModelos() {
  const dirModelos = path.join(RAIZ, 'backend', 'modelos');
  const disponibles = ['tiny', 'base', 'small'].filter((modelo) =>
    existeArchivo(path.join(dirModelos, `whisper-${modelo}`, 'model.bin')),
  );
  if (disponibles.length === 0) {
    throw new Error(
      'No hay modelos Whisper en backend/modelos (whisper-tiny / whisper-small). Descárgalos según el README antes de empaquetar.',
    );
  }
  console.log(`Modelos Whisper incluidos: ${disponibles.join(', ')}`);
}

function empaquetarInstalador() {
  paso('4/5 Instalador NSIS con electron-builder');
  const electronBuilder = path.join(BINARIOS, ES_WINDOWS ? 'electron-builder.cmd' : 'electron-builder');
  ejecutar(electronBuilder, ['--win', 'nsis', '--x64', '--config', 'electron-builder.yml'], {
    cwd: ESCRITORIO,
    shell: ES_WINDOWS,
  });
  const dirDist = path.join(ESCRITORIO, 'dist');
  const instalador = fs
    .readdirSync(dirDist)
    .find((nombre) => /^Telar-Audio-Setup-.*\.exe$/i.test(nombre));
  if (!instalador) {
    throw new Error(`No se encontró el instalador en ${dirDist}.`);
  }
  const ruta = path.join(dirDist, instalador);
  console.log(`Instalador: ${ruta} (${mb(fs.statSync(ruta).size)})`);
  return ruta;
}

function pruebaHumo() {
  paso('5/5 Prueba de humo del ejecutable empaquetado');
  if (process.env.TELAR_SIN_HUMO === '1') {
    console.log('TELAR_SIN_HUMO=1: se omite la prueba de humo.');
    return;
  }
  const exe = path.join(ESCRITORIO, 'dist', 'win-unpacked', 'Telar Audio.exe');
  if (!existeArchivo(exe)) {
    throw new Error(`No se encontró el ejecutable desempaquetado en ${exe}.`);
  }
  const entorno = { ...process.env, TELAR_PRUEBA_HUMO: '1' };
  // En terminales gestionadas (p. ej. agentes) pueden venir definidas: Electron
  // las usa para arrancar como Node y la app fallaría.
  delete entorno.ELECTRON_RUN_AS_NODE;
  delete entorno.NODE_OPTIONS;
  const resultado = ejecutar(exe, [], { capturar: true, env: entorno, timeout: 180000 });
  console.log((resultado.stdout ?? '').trim());
  if (!(resultado.stdout ?? '').includes('[humo] OK')) {
    console.error(resultado.stderr ?? '');
    throw new Error('La prueba de humo del ejecutable empaquetado no pasó.');
  }
}

function main() {
  console.log('Telar Audio — construcción del instalador de Windows');
  verificarEntorno();
  construirFrontend();
  construirBackend();
  prepararFfmpeg();
  verificarModelos();
  if (process.env.TELAR_SOLO_PREPARAR === '1') {
    console.log('\nTELAR_SOLO_PREPARAR=1: preparación terminada sin empaquetar.');
    return;
  }
  const instalador = empaquetarInstalador();
  pruebaHumo();
  console.log(`\nListo: ${instalador}`);
}

try {
  main();
} catch (error) {
  console.error(`\n[error] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
