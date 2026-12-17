# ADR-021 — App de escritorio para Windows (instalador .exe)

**Estado:** aceptado (2026-12-17)
**Contexto:** hasta ahora Telar Audio se usaba abriendo el navegador contra un
servidor Next (`npm run dev` / `npm start`) y un backend Python que había que
arrancar a mano con uvicorn, con FFmpeg del sistema y modelos Whisper
descargados aparte. Se quiere un **programa nativo de Windows**: un instalador
`.exe` que deje un acceso directo que abra una ventana propia, sin navegador y
sin que el usuario instale Python, Node ni FFmpeg.

## Decisión

Un paquete nuevo **`packages/escritorio`** con **Electron 45** (versión fijada
exacta, sin rango, porque electron-builder la exige así) que empaqueta todo en
un instalador **NSIS** para x64 generado con **electron-builder 26**. El
frontend no cambia de tecnología: se exporta estáticamente y el backend viaja
como binario.

### 1. Frontend: export estático de Next

`packages/app/next.config.ts` lee `TELAR_ESCRITORIO=1` y, solo en ese caso,
activa `output: 'export'` e `images.unoptimized: true`, y omite las `rewrites`
y el proxy de `/backend` (que en escritorio resuelve Electron, no Next). La
exportación produce `packages/app/out` (`index.html`, `expres.html`, `_next/`,
`ffmpeg/`, `sfx/`, `musica/`…). En desarrollo web nada cambia: sin la variable
la configuración es la de siempre.

### 2. Ventana y protocolo propio `app://`

`packages/escritorio/main.cjs`:

- Registra el esquema `app` como privilegiado (`standard`, `secure`,
  `supportFetchAPI`, `stream`, `corsEnabled`) **antes** de `app.whenReady()`;
  el origen seguro es lo que mantiene disponible `crypto.subtle` (lo usa el
  motor de audio) y los módulos modernos.
- `protocol.handle('app', manejarProtocolo)` sirve `app://telar/...` desde
  `resources/frontend`: estáticos con MIME correcto, `HEAD`, `Range`
  (206/416) y resolución segura de rutas (sin salir de la carpeta; rutas
  desconocidas sin extensión caen a `index.html`). Rechaza cualquier host que
  no sea `telar`.
- Las peticiones a `/backend/...` se **proxean** al backend local con
  `node:http` a `127.0.0.1:<puerto libre>`: cuerpo en streaming de ida y
  vuelta, cabeceras hop-by-hop eliminadas y respuestas 204/205/304 sin cuerpo
  (`new Response(null, …)`; el `Response` de Fetch rechaza un cuerpo en 204).
  Si el backend no responde devuelve 502/503 con `application/problem+json` y
  `BACKEND_NO_DISPONIBLE`, igual que la taxonomía del motor.
  Así `backend.url = '/backend'` de `config.default.json` funciona sin tocar
  la configuración: el cliente habla con su propio origen.
- Ventana `BrowserWindow` 1440×920 (mínimo 1024×680), fondo `#131014`, icono
  propio, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`,
  sin barra de menú. Los enlaces externos (`http`/`https`) se abren en el
  navegador del sistema (`setWindowOpenHandler`/`will-navigate`).
- Instancia única (`requestSingleInstanceLock`).
- Descargas: `will-download` pausa la descarga y pregunta con
  `dialog.showSaveDialog` dónde guardar (WAV/MP3 exportados, `.telar.json`).

### 3. Backend como proceso hijo (PyInstaller)

- `backend/servidor_escritorio.py` es el punto de entrada congelado: si
  `stdout`/`stderr` son `None` (ejecutable `--windowed`) redirige la salida a
  `TELAR_LOG_ARCHIVO` (o a `NUL`), y arranca `uvicorn.run` con los `Ajustes`
  de siempre (`TELAR_PUERTO`, `TELAR_HOST`, `TELAR_DIR_DATOS`,
  `TELAR_DIR_MODELOS_WHISPER`, `TELAR_FFMPEG_BINARIO`, `TELAR_FFPROBE_BINARIO`).
- Se congela con PyInstaller 6 (`--onedir --windowed --collect-all
  faster_whisper ctranslate2 av onnxruntime tokenizers --collect-submodules
  uvicorn`) a `packages/escritorio/build/backend-dist/telar-backend/` (~285 MB).
- `main.cjs` busca un puerto libre, crea `datos/` y `logs/` en
  `app.getPath('userData')` (`%APPDATA%\Telar Audio`), **borra
  `datos/trabajos`** antes de arrancar (restos de una sesión anterior), lanza
  el `.exe` con `windowsHide: true` y espera hasta 60 s a `GET /api/v1/salud`.
  Si no arranca, la ventana se abre igualmente y un diálogo honesto lo explica
  («El motor de audio no arrancó»), con la ruta del registro
  `logs/backend-proceso.log`.
- Al salir: `before-quit` marca cierre y `taskkill /pid <pid> /T /F` mata el
  árbol del backend (también sus hijos de FFmpeg); `will-quit` vuelve a borrar
  `datos/trabajos`. `window-all-closed` termina la app.
- La limpieza de temporales y memoria de ADR-020 sigue vigente dentro del
  escritorio: TTL, cupo, borrado por DELETE y barrido de huérfanos al arrancar.

### 4. Recursos incluidos

`extraResources` de electron-builder (fuera del `app.asar`, en
`resources/`):

| Recurso | Origen | Tamaño aprox. |
| --- | --- | --- |
| `frontend/` | `packages/app/out` (export estático) | 70 MB |
| `backend/` | `build/backend-dist/telar-backend` (PyInstaller) | 285 MB |
| `ffmpeg/` | `ffmpeg.exe` + `ffprobe.exe` copiados de `TELAR_FFMPEG_DIR` o del `PATH` | 424 MB |
| `modelos/` | `backend/modelos` (Whisper `tiny`, `small`; se incluye lo que haya) | 539 MB |

`app.asar` contiene solo `main.cjs`, `package.json` y `recursos/icono.ico`
(~50 KB). Los modelos `.rnnn` no se incluyen.

### 5. Icono

`scripts/generar-icono.py` (Pillow, se ejecuta con el Python del venv del
backend) dibuja el icono: cuadrado redondeado `#131014` con borde `#463b43` y
siete barras de onda en terracota/acento/crema; guarda un `.ico`
multirresolución (16…256) y un PNG de 256 en `packages/escritorio/recursos/`.

### 6. Construcción con un comando

`npm run construir:instalador` → `scripts/construir-instalador.mjs`:

1. `npm run build -w @telar/app` con `TELAR_ESCRITORIO=1` y comprueba
   `out/index.html` y `out/expres.html`.
2. PyInstaller con el Python del venv del backend (`TELAR_OMITIR_BACKEND=1`
   reutiliza el binario ya construido).
3. Localiza `ffmpeg.exe`/`ffprobe.exe` (`TELAR_FFMPEG_DIR` o `where ffmpeg`) y
   los copia a `build/ffmpeg`.
4. Comprueba que existan modelos Whisper en `backend/modelos`.
5. `electron-builder --win nsis --x64` y ejecuta la **prueba de humo** del
   paquete (`dist/win-unpacked/Telar Audio.exe` con `TELAR_PRUEBA_HUMO=1`;
   `TELAR_SIN_HUMO=1` la omite, `TELAR_SOLO_PREPARAR=1` se queda en el paso 4).

Resultado: `packages/escritorio/dist/Telar-Audio-Setup-0.1.0.exe` (~831 MB) y
`dist/win-unpacked/` (ejecutable portátil para pruebas). `build/` y `dist/`
están en `.gitignore`.

### 7. Prueba de humo (`TELAR_PRUEBA_HUMO=1`)

Con la app empaquetada, tras cargar la ventana (oculta en este modo) ejecuta
en la página: `GET /` y `GET /expres` (200), `GET /backend/api/v1/salud`
(con `ffmpeg_disponible` y modelos), `crypto.subtle`, título «Telar Audio» y
texto visible; sube un WAV sintético de 1 s a `/backend/api/v1/transcodificar/trabajos`,
espera a `completado`, pide `Range: bytes=0-43` (espera 206 con 44 bytes),
hace `DELETE` y recoge los errores de consola (deben ser 0). Imprime
`[humo] {json}` y `[humo] OK|FALLÓ` y sale con código 0 o 1. El script de
construcción falla si no ve `[humo] OK`.

### 8. Instalador NSIS

Asistente no silencioso (`oneClick: false`), instalación por usuario
(`perMachine: false`), carpeta elegible, accesos directos en escritorio y menú
Inicio («Telar Audio»), `runAfterFinish`, desinstalador en «Aplicaciones
instaladas». `deleteAppDataOnUninstall: false`: los datos de usuario
(`%APPDATA%\Telar Audio`, incluidos proyectos y registros) no se borran al
desinstalar. Sin firma de código: el `.exe` es **sin firmar** y Windows
SmartScreen puede avisar la primera vez («Más información → Ejecutar de todas
formas»).

## Consecuencias

- Un solo `.exe` instala todo: estudio, backend, FFmpeg y modelos Whisper. No
  hace falta Node, Python, ni navegador; el Modo Exprés, el tejido por trozos
  y la transcripción funcionan de fábrica.
- El instalador pesa ~831 MB (424 MB son FFmpeg y 539 MB los modelos). Se
  puede reducir quitando `small` de `backend/modelos` o comprimiendo los
  binarios de FFmpeg.
- `npm run escritorio` arranca Electron en desarrollo contra
  `packages/app/out` y `build/backend-dist` (requiere haber exportado el
  frontend y compilado el backend; usa `TELAR_FFMPEG_DIR` si FFmpeg no está en
  el `PATH`).
- En el shell del agente, `ELECTRON_RUN_AS_NODE=1` o un `NODE_OPTIONS` con
  `--require` hacen que `electron.exe` se comporte como Node; el script de
  construcción los elimina del entorno de sus hijos y, a mano, hay que lanzar
  Electron con esas variables fuera (`env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS`).
- No hay actualización automática ni firma de código; queda para cuando haya
  certificado y servidor de releases.
