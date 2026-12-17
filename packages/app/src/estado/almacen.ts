/**
 * Almacén de estado de la aplicación (zustand).
 *
 * Decisión (ADR-007): zustand frente a Redux (boilerplate desproporcionado
 * para una app de una sola página) y frente a Context (re-renders difíciles
 * de controlar con eventos del motor a alta frecuencia). El estado del motor
 * vive FUERA de React: el motor emite eventos y el almacén proyecta solo lo
 * que la UI necesita (estados por nodo, informe, ejecutando).
 *
 * El grafo es UNA instancia de GrafoDag que se muta in-place (su API lo
 * valida todo) y que el motor referencia siempre: así las ediciones no
 * invalidan la caché del motor, cuyas claves dependen del contenido, no de
 * la identidad del objeto grafo.
 */

'use client';

import { create } from 'zustand';
import { GrafoDag } from '@telar/motor';
import type {
  Arista,
  CategoriaError,
  EstadoNodo,
  EstadoNodoDetalle,
  InformeEjecucion,
  InstanciaNodo,
  MetadatosActivo,
  ValorParametro,
} from '@telar/motor';
import { ErrorCancelacion, ErrorConfiguracion, ErrorMotor, ErrorTemporal, ErrorValidacion } from '@telar/motor';
import type { AccionNodo } from '@telar/ui';
import { Historial } from '@telar/linea-tiempo';
import {
  crearPistaDesdeBuffer,
  eliminarPista,
  eliminarRangoDePista,
  planificarMezclaPistas,
  sustituirPista,
} from '@telar/linea-tiempo';
import type { PistaTelar } from '@telar/linea-tiempo';
import { codificarWav } from '@telar/nodos';
import { comoTranscripcion, TIPO_DATO_TRANSCRIPCION } from '@telar/nodos';
import { crearEstudio } from '../servicios/estudio';
import type { Estudio } from '../servicios/estudio';
import { descargarBlob } from '../servicios/exportacion';
import {
  aplicarAlternancia,
  cascadaAlDesactivar,
  ETIQUETAS_MODULO,
  MODULOS_QUE_REQUIEREN_BACKEND,
  MODULOS_QUE_REQUIEREN_TRANSCRIPCION,
  nombrePistaMusicalEjemplo,
  planificarGrafoExpres,
  presetExpres,
  resolverPistaMusical,
  transcripcionATexto,
} from '../servicios/expres';
import type { ClaveModuloExpres, ModulosExpres, PlanGrafoExpres } from '../servicios/expres';
import {
  comprobarTamañoProyecto,
  deserializarProyecto,
  nombreArchivoProyecto,
  serializarProyecto,
} from '../servicios/proyectos';
import { cargarConfig } from '../config/cargarConfig';
import type { ConfigApp } from '../config/esquema';
import { ErrorTroceo, tejerPorTrozos } from '../servicios/troceo';
import { parsearCabeceraWav } from '../servicios/trozos';

export interface Aviso {
  id: string;
  titulo: string;
  detalle?: string;
  categoria: CategoriaError | 'exito';
  acciones?: { etiqueta: string; alPulsar: () => void }[];
}

export interface EstadoBackend {
  verificadoEn: number;
  disponible: boolean;
  version?: string;
  capacidades: string[];
  detalle?: string;
}

/** Fases del Modo Exprés (ver servicios/expres.ts y ADR-017). */
export type FaseExpres = 'configuracion' | 'tejiendo' | 'terminado' | 'error';

/** Transcripción subida por el usuario para saltarse Whisper (JSON transcripcion/v1). */
export interface TranscripcionSubidaExpres {
  idDato: string;
  nombre: string;
  duracionMs: number;
  segmentos: number;
  palabras: number;
}

export interface EstadoExpres {
  fase: FaseExpres;
  presetId: string;
  modulos: ModulosExpres;
  /** Activo de la biblioteca con la narración elegida. */
  idActivoVoz: string | null;
  /** Transcripción cargada desde archivo (sustituye a Whisper cuando existe). */
  transcripcionSubida: TranscripcionSubidaExpres | null;
  /** Plan del último tejido (para mapear etapas a nodos en vivo). */
  plan: PlanGrafoExpres | null;
  /** Activo con el episodio terminado (resultado). */
  idActivoFinal: string | null;
  /** Dato transcripcion/v1 del último tejido (vista de guion). */
  idDatoTranscripcion: string | null;
  /** Mensaje de usuario del primer error del tejido. */
  error: string | null;
  /** Módulo cuya etapa falló (para ofrecer «continuar sin ella»). */
  moduloFallido: ClaveModuloExpres | null;
  /** El grafo actual lo montó el Modo Exprés: re-tejer no pide confirmación. */
  grafoDeExpres: boolean;
}

/** Confirmaciones explícitas que el usuario ya dio (avisos con acciones). */
export interface OpcionesTejido {
  confirmarBackend?: boolean;
  confirmarReemplazo?: boolean;
}

interface EstadoAlmacen {
  // arranque
  estudio: Estudio | null;
  config: ConfigApp | null;
  errorInicio: string | null;

  // grafo
  instancias: InstanciaNodo[];
  aristas: Arista[];
  estadosNodos: Record<string, EstadoNodoDetalle | undefined>;
  idSeleccionado: string | null;
  ejecutando: boolean;
  ultimoInforme: InformeEjecucion | null;

  // biblioteca
  activos: MetadatosActivo[];

  // línea de tiempo
  pistas: PistaTelar[];
  puedeDeshacer: boolean;
  puedeRehacer: boolean;
  ocupadoLineaTiempo: boolean;
  errorLineaTiempo: string | null;

  // backend
  estadoBackend: EstadoBackend | null;

  // UI
  pestañaIzquierda: 'paleta' | 'biblioteca' | 'datos';
  pestañaPrincipal: 'grafo' | 'linea-tiempo';
  avisos: Aviso[];

  // acciones
  inicializar: () => void;
  añadirNodo: (tipo: string, posicion?: { x: number; y: number }) => void;
  /** Monta un grafo de narración de ejemplo (Fuente → Ganancia → Fusión). */
  cargarEjemplo: () => void;
  conectar: (conexion: { origen: { nodo: string; puerto: string }; destino: { nodo: string; puerto: string } }) => void;
  moverNodo: (idNodo: string, posicion: { x: number; y: number }) => void;
  eliminarNodos: (ids: string[]) => void;
  eliminarAristas: (ids: string[]) => void;
  seleccionar: (idNodo: string | null) => void;
  cambiarParametro: (idNodo: string, clave: string, valor: ValorParametro) => void;
  reordenarEntrada: (aristaId: string, direccion: -1 | 1) => void;
  accionNodo: (idNodo: string, accion: AccionNodo) => void;
  ejecutarGrafo: () => Promise<void>;
  cancelarEjecucion: () => void;

  subirArchivo: (archivo: File) => Promise<void>;
  subirArchivos: (archivos: File[]) => Promise<void>;
  eliminarActivo: (idActivo: string) => void;
  descargarActivo: (idActivo: string) => void;
  exportarActivoMp3: (idActivo: string) => Promise<void>;
  ocupadoMp3: boolean;

  /** Guarda la sesión (línea de tiempo + datos) en un .telar.json descargable. */
  guardarProyecto: () => Promise<void>;
  /** Carga un .telar.json: restaura pistas (con su audio) y datos de sesión. */
  cargarProyecto: (archivo: File) => Promise<void>;
  ocupadoProyecto: boolean;

  /** Datos de la sesión: contador de revisiones (para re-render de visores). */
  versionDatos: number;
  /** Revisa un dato (misma ranura) e invalida solo sus consumidores. */
  revisarDato: (idDato: string, contenido: unknown) => void;
  /** Importa a la biblioteca las pistas musicales del catálogo de ejemplo. */
  importarMusicaEjemplo: () => Promise<void>;

  // ------------------------------------------------------------ modo exprés
  expres: EstadoExpres;
  /** Sube una narración desde el Modo Exprés y la elige como voz. */
  subirNarracionExpres: (archivo: File) => Promise<void>;
  /** Elige un activo ya presente en la biblioteca como narración. */
  elegirActivoVoz: (idActivo: string) => void;
  fijarPresetExpres: (idPreset: string) => void;
  alternarModuloExpres: (clave: ClaveModuloExpres) => void;
  /** Carga un JSON de transcripción (transcripcion/v1) para omitir Whisper. */
  cargarTranscripcionExpres: (archivo: File) => Promise<void>;
  /** Descarta la transcripción cargada (se volverá a usar Whisper). */
  quitarTranscripcionExpres: () => void;
  /** Monta el grafo exprés y lo ejecuta (el «par de clicks»). */
  tejerEpisodio: (opciones?: OpcionesTejido) => Promise<void>;
  /** Desactiva el módulo fallido (con su cascada) y vuelve a tejer. */
  continuarSinModulo: (clave: ClaveModuloExpres) => Promise<void>;
  /** Vuelve a lanzar el último tejido sin cambios. */
  reintentarTejido: () => Promise<void>;
  /** Descarga el guion de la transcripción como .txt. */
  descargarTranscripcionExpres: () => void;
  /** Descarga la transcripción completa como .json (reutilizable en otra prueba). */
  descargarTranscripcionJsonExpres: () => void;

  enviarALineaTiempo: (idNodo: string) => void;
  pistasEditadasDesdeMotor: (pistas: PistaTelar[]) => void;
  eliminarPistaDeTiempo: (pistaId: string) => void;
  deshacerLineaTiempo: () => void;
  rehacerLineaTiempo: () => void;
  eliminarRegion: (pistaId: string, desdeMuestra: number, hastaMuestra: number) => Promise<void>;
  mezclarYExportar: () => Promise<void>;

  verificarBackend: () => Promise<void>;
  fijarPestañaIzquierda: (pestaña: 'paleta' | 'biblioteca' | 'datos') => void;
  fijarPestañaPrincipal: (pestaña: 'grafo' | 'linea-tiempo') => void;
  cerrarAviso: (id: string) => void;

  // internas (usadas por otras acciones del propio almacén)
  avisar: (aviso: Omit<Aviso, 'id'>) => void;
}

/** Grafo vivo de la sesión: una sola instancia, mutada con validación. */
let grafoActual: GrafoDag | null = null;
/** Historial de la línea de tiempo (una instancia por sesión). */
let historial: Historial<PistaTelar[]> | null = null;
/** Estado previo pendiente de apilar (ráfagas de ediciones del motor). */
let pendienteApilar: PistaTelar[] | null = null;
let temporizadorConfirmacion: ReturnType<typeof setTimeout> | null = null;
/** Contador para colocar nodos nuevos en cascada (sin solapes). */
let contadorPosicionNodo = 0;
/** Cancelación del tejido por trozos en curso (el motor tiene la suya). */
let controlTroceo: AbortController | null = null;

/**
 * Cualquier edición del grafo desde el ESTUDIO invalida la bandera «el grafo
 * actual lo montó el Modo Exprés»: el próximo tejido volverá a pedir
 * confirmación de reemplazo (el grafo ya no es intactamente del exprés).
 * Los movimientos de posición no cuentan: no cambian la semántica.
 */
function marcarGrafoEditado(): void {
  if (useAlmacen.getState().expres.grafoDeExpres) {
    useAlmacen.setState((estado) => ({ expres: { ...estado.expres, grafoDeExpres: false } }));
  }
}

function posicionCascada(): { x: number; y: number } {
  const columna = contadorPosicionNodo % 3;
  const fila = Math.floor(contadorPosicionNodo / 3);
  contadorPosicionNodo += 1;
  return { x: 60 + columna * 300, y: 40 + fila * 260 };
}

function avisoErrorDesdeMotor(error: unknown, acciones?: Aviso['acciones']): Omit<Aviso, 'id'> {
  if (error instanceof ErrorMotor) {
    return {
      titulo: error.detalle.mensajeUsuario,
      detalle: `${error.codigo} · ${error.detalle.categoria}${error.detalle.reintentable ? ' · reintentable' : ''}`,
      categoria: error.detalle.categoria,
      acciones,
    };
  }
  return {
    titulo: error instanceof Error ? error.message : String(error),
    categoria: 'critico',
    acciones,
  };
}

/**
 * Rescate de archivos que el navegador no decodifica (AMR, 3gp, WMA, ALAC…).
 *
 * Orden de intentos, pensado para que el rescate casi nunca dependa de la
 * descarga grande (~32 MB) del transcodificador del navegador:
 * 1) Si el backend local ya está verificado y ofrece "transcodificar": backend
 *    primero (subida pequeña + FFmpeg real, todo local y rápido).
 * 2) En caso contrario, ffmpeg.wasm en el navegador (offline; la primera vez
 *    descarga ~32 MB, con límite de tiempo ffmpegMp3.timeoutCargaMs).
 * 3) El que no se haya probado, como respaldo.
 *
 * Si FFmpeg real (backend) tampoco puede leer el archivo, el error es
 * definitivo (corrupto o no-audio): se informa sin rodeos en lugar de
 * encadenar reintentos.
 */
async function rescatarAWav(
  get: () => EstadoAlmacen,
  bytes: Uint8Array,
  nombre: string,
): Promise<Uint8Array> {
  const { estudio, estadoBackend } = get();
  if (!estudio) {
    throw new ErrorCancelacion();
  }
  const fallos: string[] = [];

  const intentarBackend = async (): Promise<Uint8Array> =>
    estudio.clienteBackend.transcodificarAWav({ bytes });
  const intentarWasm = async (): Promise<Uint8Array> => estudio.transcodificador.transcodificarAWav(bytes);

  const errorDefinitivoWasm = (error: unknown): boolean =>
    error instanceof ErrorMotor &&
    (error.codigo === 'TRANSCODIFICACION_FALLIDA' || error.codigo === 'TRANSCODIFICADOR_DESHABILITADO');
  const errorDefinitivoBackend = (error: unknown): boolean =>
    error instanceof ErrorTemporal && error.codigo === 'FFMPEG_FALLO';

  const etiquetaFallo = (origen: string, error: unknown): string =>
    `${origen}: ${error instanceof Error ? error.message : String(error)}`;

  const backendYaVerificado =
    estadoBackend?.disponible === true && estadoBackend.capacidades.includes('transcodificar');

  if (backendYaVerificado) {
    get().avisar({
      titulo: `«${nombre}»: códec no soportado por el navegador.`,
      detalle: 'Transcodificando a WAV con el backend local (FFmpeg)…',
      categoria: 'exito',
    });
    try {
      return await intentarBackend();
    } catch (error) {
      if (errorDefinitivoBackend(error)) {
        // FFmpeg real tampoco pudo leerlo: no es cosa del navegador.
        throw new ErrorValidacion({
          codigo: 'AUDIO_NO_DECODIFICABLE',
          mensaje: `Ni el navegador ni FFmpeg pudieron leer "${nombre}".`,
          mensajeUsuario:
            'Ese archivo no es un formato de audio reconocido (ni el navegador ni FFmpeg pudieron leerlo). Comprueba que no esté corrupto o que sea realmente un audio.',
          reintentable: false,
        });
      }
      fallos.push(etiquetaFallo('backend local', error));
    }
    if (estudio.transcodificador.disponible()) {
      get().avisar({
        titulo: 'El backend no pudo transcodificar; probando en el navegador.',
        detalle: 'Preparando ffmpeg.wasm (descarga única de ~32 MB si es la primera vez)…',
        categoria: 'temporal',
      });
      try {
        return await intentarWasm();
      } catch (error) {
        if (errorDefinitivoWasm(error)) {
          throw error;
        }
        fallos.push(etiquetaFallo('ffmpeg.wasm', error));
      }
    } else {
      fallos.push('ffmpeg.wasm no preparado (falta "npm run preparar:ffmpeg")');
    }
  } else {
    // Sin backend verificado: ffmpeg.wasm primero (todo en el navegador).
    if (estudio.transcodificador.disponible()) {
      get().avisar({
        titulo: `«${nombre}»: códec no soportado por el navegador.`,
        detalle:
          'Transcodificando a WAV en el navegador con ffmpeg.wasm (descarga única de ~32 MB si es la primera vez)…',
        categoria: 'exito',
      });
      try {
        return await intentarWasm();
      } catch (error) {
        if (errorDefinitivoWasm(error)) {
          // FFmpeg tampoco pudo leerlo (o está deshabilitado a propósito):
          // el backend procesaría exactamente los mismos bytes.
          throw error;
        }
        fallos.push(etiquetaFallo('ffmpeg.wasm', error));
      }
    } else {
      fallos.push('ffmpeg.wasm no preparado (falta "npm run preparar:ffmpeg")');
    }

    get().avisar({
      titulo: 'Probando el backend local para transcodificar…',
      detalle: 'El transcodificador del navegador no estuvo disponible.',
      categoria: 'temporal',
    });
    try {
      return await intentarBackend();
    } catch (error) {
      if (errorDefinitivoBackend(error)) {
        // FFmpeg real tampoco pudo leerlo: no es cosa del navegador.
        throw new ErrorValidacion({
          codigo: 'AUDIO_NO_DECODIFICABLE',
          mensaje: `Ni el navegador ni FFmpeg pudieron leer "${nombre}".`,
          mensajeUsuario:
            'Ese archivo no es un formato de audio reconocido (ni el navegador ni FFmpeg pudieron leerlo). Comprueba que no esté corrupto o que sea realmente un audio.',
          reintentable: false,
        });
      }
      fallos.push(etiquetaFallo('backend local', error));
    }
  }

  throw new ErrorValidacion({
    codigo: 'AUDIO_NO_DECODIFICABLE',
    mensaje: `No se pudo decodificar ni rescatar "${nombre}".`,
    mensajeUsuario:
      `«${nombre}» usa un códec que el navegador no soporta y la transcodificación automática también falló ` +
      `(${fallos.join(' · ')}). Activa ffmpeg.wasm ejecutando "npm run preparar:ffmpeg" en la raíz del proyecto ` +
      '(una sola vez) o arranca el backend local (uvicorn, ver README) y vuelve a subirlo.',
    reintentable: false,
  });
}

/**
 * Subida de audios largos (más de `audio.trozos.umbralSubidaLargaMb`): no se
 * decodifica el archivo en el navegador. Se transcodifica a WAV en el backend
 * local (FFmpeg), se registra el activo original en la biblioteca y se guarda
 * una referencia remota al WAV (que se lee por rangos al tejer por trozos).
 */
async function subirArchivoLargo(get: () => EstadoAlmacen, estudio: Estudio, archivo: File): Promise<void> {
  const avisar = get().avisar;
  const salud = await estudio.clienteBackend.verificar();
  if (!salud.disponible || !(salud.capacidades ?? []).includes('transcodificar')) {
    throw new ErrorConfiguracion({
      codigo: 'BACKEND_NO_DISPONIBLE',
      mensaje: 'Los audios largos necesitan el backend local (capacidad transcodificar).',
      mensajeUsuario:
        `«${archivo.name}» supera ${estudio.config.audio.trozos.umbralSubidaLargaMb} MB: los audios largos se preparan ` +
        'por trozos con el backend local (FFmpeg). Arranca el backend con "uvicorn app.main:app --port 8000" desde ' +
        'la carpeta backend/ y vuelve a subirlo.',
      reintentable: false,
    });
  }
  avisar({
    titulo: `«${archivo.name}»: audio largo (${(archivo.size / (1024 * 1024)).toFixed(1)} MB).`,
    detalle: 'Preparando la versión WAV por trozos en el backend local (FFmpeg)…',
    categoria: 'exito',
  });
  const idTrabajo = await estudio.clienteBackend.crearTrabajoRemoto({
    capacidad: 'transcodificar',
    datos: archivo,
    parametrosNodo: {},
  });
  const { bytes, total } = await estudio.clienteBackend.leerResultadoRango('transcodificar', idTrabajo, 0, 65535);
  const cabecera = parsearCabeceraWav(bytes, total);
  const mime = archivo.type || 'audio/mp4';
  await estudio.activos.ponerRemoto(
    new Blob([archivo as unknown as BlobPart], { type: mime }),
    {
      nombre: archivo.name,
      mime,
      duracionMs: cabecera.duracionMs,
      tasaMuestreo: cabecera.tasaMuestreo,
      canales: cabecera.canales,
      bytes: archivo.size,
      origen: 'subida',
    },
    { base: estudio.config.backend.url, capacidad: 'transcodificar', idTrabajo },
  );
  useAlmacen.setState({ activos: estudio.activos.listar() });
  const minutos = Math.floor(cabecera.duracionMs / 60000);
  const segundos = Math.floor((cabecera.duracionMs % 60000) / 1000);
  avisar({
    titulo: `«${archivo.name}» añadido a la biblioteca (${minutos} min ${segundos} s) — audio largo.`,
    detalle: 'Se tejerá por trozos en el Modo Exprés, sin cargar el audio entero en el navegador.',
    categoria: 'exito',
  });
}

function confirmarPendiente(): void {
  if (temporizadorConfirmacion !== null) {
    clearTimeout(temporizadorConfirmacion);
    temporizadorConfirmacion = null;
  }
  if (pendienteApilar) {
    historial?.apilar(pendienteApilar);
    pendienteApilar = null;
    useAlmacen.setState({
      puedeDeshacer: historial?.puedeDeshacer() ?? false,
      puedeRehacer: historial?.puedeRehacer() ?? false,
    });
  }
}

export const useAlmacen = create<EstadoAlmacen>((set, get) => ({
  estudio: null,
  config: null,
  errorInicio: null,

  instancias: [],
  aristas: [],
  estadosNodos: {},
  idSeleccionado: null,
  ejecutando: false,
  ultimoInforme: null,

  activos: [],

  pistas: [],
  puedeDeshacer: false,
  puedeRehacer: false,
  ocupadoLineaTiempo: false,
  errorLineaTiempo: null,
  ocupadoMp3: false,
  ocupadoProyecto: false,

  estadoBackend: null,

  pestañaIzquierda: 'paleta',
  pestañaPrincipal: 'grafo',
  avisos: [],
  versionDatos: 0,

  expres: {
    fase: 'configuracion',
    presetId: '',
    modulos: { limpieza: false, transcripcion: false, muletillas: false, sfx: false, musica: false, masterizado: false },
    idActivoVoz: null,
    transcripcionSubida: null,
    plan: null,
    idActivoFinal: null,
    idDatoTranscripcion: null,
    error: null,
    moduloFallido: null,
    grafoDeExpres: false,
  },

  // ------------------------------------------------------------ arranque

  inicializar: () => {
    if (get().estudio || get().errorInicio) {
      return;
    }
    const resultadoConfig = cargarConfig();
    if (!resultadoConfig.ok) {
      set({ errorInicio: resultadoConfig.error });
      return;
    }
    const estudio = crearEstudio(resultadoConfig.config);
    grafoActual = new GrafoDag((tipo) => estudio.registro.obtener(tipo));
    estudio.motor.fijarGrafo(grafoActual);
    historial = new Historial<PistaTelar[]>(resultadoConfig.config.lineaTiempo.limiteHistorial);

    estudio.motor.suscribir((evento) => {
      if (evento.tipo === 'nodo:estado') {
        set((estado) => ({ estadosNodos: { ...estado.estadosNodos, [evento.nodoId]: evento.detalle } }));
        return;
      }
      if (evento.tipo === 'ejecucion:inicio') {
        set({ ejecutando: true });
        return;
      }
      if (evento.tipo === 'ejecucion:fin') {
        const { resumen } = evento.informe;
        const plural = (n: number, singular: string, pluralPalabra: string) =>
          `${n} ${n === 1 ? singular : pluralPalabra}`;
        const partes: string[] = [];
        if (resumen.ejecutados > 0) partes.push(plural(resumen.ejecutados, 'ejecutado', 'ejecutados'));
        if (resumen.cacheados > 0) partes.push(plural(resumen.cacheados, 'desde caché', 'desde caché'));
        if (resumen.omitidos > 0) partes.push(plural(resumen.omitidos, 'desactivado', 'desactivados'));
        if (resumen.bloqueados > 0) partes.push(plural(resumen.bloqueados, 'bloqueado', 'bloqueados'));
        if (resumen.cancelados > 0) partes.push(plural(resumen.cancelados, 'cancelado', 'cancelados'));
        set({
          ejecutando: false,
          ultimoInforme: evento.informe,
          // Los nodos registran sus salidas directamente en el registro de
          // activos: hay que proyectar la lista nueva a la UI.
          activos: estudio.activos.listar(),
        });
        if (resumen.errores > 0) {
          const primeroConError = evento.informe.nodos.find((n) => n.estado === 'error');
          get().avisar({
            titulo: `Ejecución terminada con ${resumen.errores} error(es).`,
            detalle: `${partes.join(', ')}. Primer fallo: ${primeroConError?.error?.mensajeUsuario ?? 'desconocido'}`,
            categoria: 'critico',
          });
        } else {
          get().avisar({ titulo: `Ejecución terminada: ${partes.join(', ')}.`, categoria: 'exito' });
        }
      }
    });

    set({
      estudio,
      config: resultadoConfig.config,
      // El Modo Exprés abre con TODO activo y el preset por defecto (config).
      expres: {
        ...get().expres,
        presetId: resultadoConfig.config.modoExpres.presetPorDefecto,
        modulos: { ...resultadoConfig.config.modoExpres.activosPorDefecto },
      },
    });
    void get().verificarBackend();
    void get().importarMusicaEjemplo();
  },

  // -------------------------------------------------------------- grafo

  añadirNodo: (tipo, posicion) => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    const definicion = estudio.registro.obtener(tipo);
    if (!definicion) {
      get().avisar({ titulo: `El tipo de nodo "${tipo}" no existe en el catálogo.`, categoria: 'validacion' });
      return;
    }
    const parametros: Record<string, ValorParametro> = {};
    for (const parametro of definicion.parametros) {
      parametros[parametro.clave] = parametro.defecto;
    }
    const instancia: InstanciaNodo = {
      id: crypto.randomUUID(),
      tipo,
      parametros,
      posicion: posicion ?? posicionCascada(),
      desactivado: false,
      creadoEn: Date.now(),
    };
    try {
      grafoActual.agregarNodo(instancia);
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
      return;
    }
    set({ instancias: grafoActual.listarNodos(), idSeleccionado: instancia.id });
    marcarGrafoEditado();
  },

  conectar: (conexion) => {
    if (!grafoActual) return;
    try {
      grafoActual.conectar(conexion);
      set({ aristas: grafoActual.obtenerAristas() });
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
      return;
    }
    marcarGrafoEditado();
  },

  cargarEjemplo: () => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    const definicionFuente = estudio.registro.obtener('fuente-audio');
    const definicionGanancia = estudio.registro.obtener('ganancia');
    const definicionFusion = estudio.registro.obtener('fusion-audios');
    if (!definicionFuente || !definicionGanancia || !definicionFusion) {
      get().avisar({ titulo: 'El catálogo no tiene los nodos del ejemplo.', categoria: 'validacion' });
      return;
    }
    const primerActivo = get().activos.at(0);
    const parametrosPorDefecto = (definicion: typeof definicionFuente) => {
      const parametros: Record<string, ValorParametro> = {};
      for (const parametro of definicion.parametros) {
        parametros[parametro.clave] = parametro.defecto;
      }
      return parametros;
    };
    const fuente: InstanciaNodo = {
      id: crypto.randomUUID(),
      tipo: 'fuente-audio',
      parametros: {
        ...parametrosPorDefecto(definicionFuente),
        ...(primerActivo ? { archivo: primerActivo.id } : {}),
      },
      posicion: { x: 0, y: 0 },
      desactivado: false,
      creadoEn: Date.now(),
    };
    const ganancia: InstanciaNodo = {
      id: crypto.randomUUID(),
      tipo: 'ganancia',
      /* valores no triviales: la demo debe mostrar una transformación real */
      parametros: { ...parametrosPorDefecto(definicionGanancia), gananciaDb: -3 },
      posicion: { x: 360, y: 40 },
      desactivado: false,
      creadoEn: Date.now(),
    };
    const fusion: InstanciaNodo = {
      id: crypto.randomUUID(),
      tipo: 'fusion-audios',
      parametros: { ...parametrosPorDefecto(definicionFusion), separacionMs: 250, fundidoMs: 150 },
      posicion: { x: 720, y: -10 },
      desactivado: false,
      creadoEn: Date.now(),
    };
    try {
      grafoActual.agregarNodo(fuente);
      grafoActual.agregarNodo(ganancia);
      grafoActual.agregarNodo(fusion);
      grafoActual.conectar({
        origen: { nodo: fuente.id, puerto: 'salida' },
        destino: { nodo: ganancia.id, puerto: 'entrada' },
      });
      grafoActual.conectar({
        origen: { nodo: ganancia.id, puerto: 'salida' },
        destino: { nodo: fusion.id, puerto: 'entradas' },
      });
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
      return;
    }
    set({
      instancias: grafoActual.listarNodos(),
      aristas: grafoActual.obtenerAristas(),
      idSeleccionado: null,
    });
    marcarGrafoEditado();
    get().avisar({
      titulo: 'Grafo de ejemplo cargado',
      detalle: 'Ejecuta el grafo y envía la Fusión a la línea de tiempo.',
      categoria: 'exito',
    });
  },

  moverNodo: (idNodo, posicion) => {
    if (!grafoActual) return;
    const instancia = grafoActual.obtenerNodo(idNodo);
    if (instancia) {
      grafoActual.actualizarNodo({ ...instancia, posicion });
      set({ instancias: grafoActual.listarNodos() });
    }
  },

  eliminarNodos: (ids) => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    // Antes de borrar: quiénes quedan aguas abajo de lo borrado (sus estados
    // previos dejarán de ser válidos al perder la entrada).
    const afectados = new Set<string>();
    for (const id of ids) {
      for (const dependiente of grafoActual.dependientesTransitivos(id)) {
        if (!ids.includes(dependiente)) {
          afectados.add(dependiente);
        }
      }
    }
    for (const id of ids) {
      if (grafoActual.obtenerNodo(id)) {
        grafoActual.eliminarNodo(id);
      }
    }
    for (const id of afectados) {
      estudio.motor.restablecerEstados(id);
    }
    const restantes = new Set(grafoActual.listarNodos().map((n) => n.id));
    set((estado) => ({
      instancias: grafoActual!.listarNodos(),
      aristas: grafoActual!.obtenerAristas(),
      idSeleccionado: estado.idSeleccionado && !restantes.has(estado.idSeleccionado) ? null : estado.idSeleccionado,
      estadosNodos: Object.fromEntries(Object.entries(estado.estadosNodos).filter(([id]) => restantes.has(id))),
    }));
    marcarGrafoEditado();
  },

  eliminarAristas: (ids) => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    const afectados = new Set<string>();
    for (const id of ids) {
      const arista = grafoActual.obtenerAristas().find((a) => a.id === id);
      if (arista) {
        afectados.add(arista.destino.nodo);
        try {
          grafoActual.desconectar(id);
        } catch {
          // La arista ya no existe: idempotente.
        }
      }
    }
    for (const id of afectados) {
      estudio.motor.restablecerEstados(id);
    }
    set({ aristas: grafoActual.obtenerAristas() });
    marcarGrafoEditado();
  },

  seleccionar: (idNodo) => set({ idSeleccionado: idNodo }),

  cambiarParametro: (idNodo, clave, valor) => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    const instancia = grafoActual.obtenerNodo(idNodo);
    if (!instancia) return;
    grafoActual.actualizarNodo({ ...instancia, parametros: { ...instancia.parametros, [clave]: valor } });
    set({ instancias: grafoActual.listarNodos() });
    // El cambio invalida la rama: los estados previos dejan de ser válidos.
    estudio.motor.restablecerEstados(idNodo);
    marcarGrafoEditado();
  },

  reordenarEntrada: (aristaId, direccion) => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    const arista = grafoActual.obtenerAristas().find((a) => a.id === aristaId);
    if (!arista) return;
    const lista = grafoActual.aristasHacia(arista.destino.nodo, arista.destino.puerto);
    const indice = lista.findIndex((a) => a.id === aristaId);
    const destino = indice + direccion;
    if (indice < 0 || destino < 0 || destino >= lista.length) return;
    // Normalizar órdenes a índices y luego intercambiar los dos implicados.
    lista.forEach((a, i) => {
      if ((a.orden ?? -1) !== i) {
        grafoActual!.actualizarOrdenArista(a.id, i);
      }
    });
    const ordenA = lista[indice]!.orden ?? indice;
    const ordenB = lista[destino]!.orden ?? destino;
    grafoActual.actualizarOrdenArista(lista[indice]!.id, ordenB);
    grafoActual.actualizarOrdenArista(lista[destino]!.id, ordenA);
    set({ aristas: grafoActual.obtenerAristas() });
    estudio.motor.restablecerEstados(arista.destino.nodo);
    marcarGrafoEditado();
  },

  accionNodo: (idNodo, accion) => {
    const { estudio } = get();
    if (!estudio) return;
    if (accion === 'ejecutar' || accion === 'reintentar') {
      if (get().ejecutando) {
        get().avisar({
          titulo: 'Ya hay una ejecución en curso.',
          detalle: 'Espera a que termine o cancélala.',
          categoria: 'validacion',
        });
        return;
      }
      void (async () => {
        try {
          const informe =
            accion === 'reintentar'
              ? await estudio.motor.reintentarNodo(idNodo)
              : await estudio.motor.ejecutar({ objetivos: [idNodo] });
          void informe;
        } catch (error) {
          if (!(error instanceof ErrorCancelacion)) {
            set({ ejecutando: false });
            get().avisar(avisoErrorDesdeMotor(error));
          }
        }
      })();
      return;
    }
    if (accion === 'invalidar') {
      estudio.motor.invalidar(idNodo);
      set({ estadosNodos: Object.fromEntries(estudio.motor.estados()) });
      get().avisar({ titulo: 'Caché de la rama invalidada.', categoria: 'exito' });
      return;
    }
    if (accion === 'alternar-desactivado') {
      if (!grafoActual) return;
      const instancia = grafoActual.obtenerNodo(idNodo);
      if (instancia) {
        grafoActual.actualizarNodo({ ...instancia, desactivado: !instancia.desactivado });
        // El estado proyectado debe reflejar el cambio: sin esto, la insignia
        // mostraría un "Listo" caduco (hallazgo del árbitro, ronda 1).
        estudio.motor.restablecerEstados(idNodo);
        set({ instancias: grafoActual.listarNodos(), estadosNodos: Object.fromEntries(estudio.motor.estados()) });
        marcarGrafoEditado();
      }
      return;
    }
    if (accion === 'enviar-linea-tiempo') {
      get().enviarALineaTiempo(idNodo);
      return;
    }
    if (accion === 'descargar') {
      const resultado = estudio.motor.salidaDe(idNodo);
      const salidaAudio = Object.values(resultado?.salidas ?? {}).find((valor) => valor.tipo === 'audio');
      if (salidaAudio && salidaAudio.tipo === 'audio') {
        get().descargarActivo(salidaAudio.idActivo);
      }
    }
  },

  ejecutarGrafo: async () => {
    const { estudio } = get();
    if (!estudio || get().ejecutando) {
      return;
    }
    try {
      const informe = await estudio.motor.ejecutar();
      void informe;
    } catch (error) {
      if (!(error instanceof ErrorCancelacion)) {
        set({ ejecutando: false });
        get().avisar(avisoErrorDesdeMotor(error));
      }
    }
  },

  cancelarEjecucion: () => {
    controlTroceo?.abort();
    get().estudio?.motor.cancelar();
  },

  // ---------------------------------------------------------- biblioteca

  subirArchivos: async (archivos) => {
    // Cola con límite de concurrencia configurable (ui.maximoSubidasSimultaneas):
    // Promise.all sin más saturaría decodificaciones simultáneas.
    const { estudio } = get();
    if (!estudio) return;
    const maximo = estudio.config.ui.maximoSubidasSimultaneas;
    const pendientes = [...archivos];
    const trabajadoras = Array.from({ length: Math.min(maximo, pendientes.length) }, async () => {
      while (pendientes.length > 0) {
        const archivo = pendientes.shift();
        if (archivo) {
          await get().subirArchivo(archivo);
        }
      }
    });
    await Promise.all(trabajadoras);
  },

  subirArchivo: async (archivo) => {
    const { estudio } = get();
    if (!estudio) return;
    const trozosConfig = estudio.config.audio.trozos;
    if (trozosConfig.habilitado && archivo.size > trozosConfig.umbralSubidaLargaMb * 1024 * 1024) {
      try {
        await subirArchivoLargo(get, estudio, archivo);
      } catch (error) {
        get().avisar(avisoErrorDesdeMotor(error));
      }
      return;
    }
    try {
      const bytes = await archivo.arrayBuffer();
      // decodeAudioData DESPRENDE el ArrayBuffer (queda a longitud 0):
      // guardamos una copia para el almacén (y para el rescate) antes de decodificar.
      const copia = bytes.slice(0);
      let buffer: AudioBuffer;
      let bytesDefinitivos: Uint8Array = new Uint8Array(copia);
      let nombre = archivo.name;
      let rescatado = false;
      try {
        buffer = await estudio.decodificador.decodificarBytes(bytes);
      } catch (error) {
        if (!(error instanceof ErrorValidacion) || error.codigo !== 'AUDIO_NO_DECODIFICABLE') {
          throw error;
        }
        // Rescate: el navegador no decodifica este códec (AMR, 3gp, WMA, ALAC…).
        // rescatarAWav elige el orden (backend local o ffmpeg.wasm) y avisa
        // de cada etapa al usuario.
        const rescatadoBytes = await rescatarAWav(get, new Uint8Array(copia), archivo.name);
        bytesDefinitivos = rescatadoBytes;
        rescatado = true;
        nombre = archivo.name.replace(/\.[a-z0-9]+$/i, '') + '.wav';
        buffer = await estudio.decodificador.decodificarBytes(
          bytesDefinitivos.slice(0).buffer.slice(0) as ArrayBuffer,
        );
      }
      const meta = await estudio.activos.poner(
        new Blob([bytesDefinitivos as unknown as BlobPart], { type: rescatado ? 'audio/wav' : archivo.type || 'audio/wav' }),
        {
          nombre,
          mime: rescatado ? 'audio/wav' : archivo.type || 'audio/wav',
          duracionMs: Math.round(buffer.duration * 1000),
          tasaMuestreo: buffer.sampleRate,
          canales: buffer.numberOfChannels,
          bytes: bytesDefinitivos.byteLength,
          origen: rescatado ? 'rescate' : 'subida',
        },
      );
      estudio.decodificador.registrarEnCache(meta.id, buffer);
      set({ activos: estudio.activos.listar() });
      get().avisar({
        titulo:
          `«${nombre}» añadido a la biblioteca (${buffer.duration.toFixed(1)} s)` +
          (rescatado ? ' — transcodificado a WAV automáticamente.' : '.'),
        detalle: 'Elíjelo en el parámetro "Archivo" de un nodo Fuente de audio.',
        categoria: 'exito',
      });
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
    }
  },

  eliminarActivo: (idActivo) => {
    const { estudio } = get();
    if (!estudio) return;
    const referenciado = get().instancias.find(
      (instancia) =>
        instancia.tipo === 'fuente-audio' &&
        (instancia.parametros as Record<string, unknown>).archivo === idActivo,
    );
    if (referenciado) {
      get().avisar({
        titulo: 'No se puede eliminar: el archivo está en uso.',
        detalle: 'Un nodo «Fuente de audio» lo referencia. Elimina o reconfigura ese nodo primero.',
        categoria: 'validacion',
      });
      return;
    }
    // Un activo remoto (audio largo) apunta a un trabajo del backend con su
    // WAV transcodificado: al borrarlo de la biblioteca se libera también ese
    // trabajo (hasta ~1,6 GB por narración de 2 h) y su buffer decodificado.
    const remoto = estudio.activos.obtenerRemoto(idActivo);
    estudio.activos.eliminar(idActivo);
    estudio.decodificador.olvidar(idActivo);
    if (remoto) {
      void estudio.clienteBackend.eliminarTrabajo(remoto.capacidad, remoto.idTrabajo);
    }
    set({ activos: estudio.activos.listar() });
  },

  descargarActivo: (idActivo) => {
    const { estudio } = get();
    if (!estudio) return;
    void (async () => {
      try {
        const blob = await estudio.activos.obtenerBytes(idActivo);
        const meta = estudio.activos.obtenerMeta(idActivo);
        descargarBlob(blob, meta?.nombre ?? `${idActivo}.wav`);
      } catch (error) {
        get().avisar(avisoErrorDesdeMotor(error));
      }
    })();
  },

  exportarActivoMp3: async (idActivo) => {
    const { estudio } = get();
    if (!estudio || get().ocupadoMp3) {
      if (get().ocupadoMp3) {
        get().avisar({
          titulo: 'Ya hay una conversión MP3 en curso.',
          detalle: 'Espera a que termine antes de lanzar otra.',
          categoria: 'validacion',
        });
      }
      return;
    }
    set({ ocupadoMp3: true });
    try {
      const blob = await estudio.activos.obtenerBytes(idActivo);
      const bytesWav = new Uint8Array(await blob.arrayBuffer());
      get().avisar({ titulo: 'Convirtiendo a MP3 con ffmpeg.wasm (primera carga tarda unos segundos)…', categoria: 'exito' });
      const mp3 = await estudio.exportadorMp3.convertirWavAMP3(bytesWav);
      const meta = estudio.activos.obtenerMeta(idActivo);
      descargarBlob(mp3, `${(meta?.nombre ?? 'audio').replace(/\.[a-z0-9]+$/i, '')}.mp3`);
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
    } finally {
      set({ ocupadoMp3: false });
    }
  },

  // ---------------------------------------------------------------- datos

  revisarDato: (idDato, contenido) => {
    const { estudio } = get();
    if (!estudio || !grafoActual) return;
    try {
      estudio.datos.revisar(idDato, contenido);
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
      return;
    }
    // Invalidar SOLO los consumidores del dato (quien tiene aristas desde el
    // nodo que lo emitió): el nodo origen sigue cacheado (no se re-transcribe).
    const nodoOrigen = grafoActual
      .listarNodos()
      .find((nodo) =>
        Object.values(estudio.motor.salidaDe(nodo.id)?.salidas ?? {}).some(
          (valor) => valor.tipo === 'dato' && valor.idDato === idDato,
        ),
      );
    let invalidados = 0;
    if (nodoOrigen) {
      for (const arista of get().aristas) {
        if (arista.origen.nodo === nodoOrigen.id) {
          estudio.motor.invalidar(arista.destino.nodo);
          invalidados += 1;
        }
      }
    }
    set((estado) => ({ versionDatos: estado.versionDatos + 1 }));
    get().avisar({
      titulo: 'Revisión aplicada al dato.',
      detalle: invalidados > 0
        ? `${invalidados} nodo(s) consumidor(es) invalidado(s): vuelve a ejecutar el grafo para ver el cambio.`
        : 'Ningún nodo consume este dato todavía.',
      categoria: 'exito',
    });
  },

  importarMusicaEjemplo: async () => {
    const { estudio } = get();
    if (!estudio) return;
    const catalogo = estudio.config.catalogos.musica;
    if (catalogo.length === 0) return;
    for (const pista of catalogo) {
      try {
        const nombre = nombrePistaMusicalEjemplo(pista.nombre, pista.ruta);
        // Ya está (direccionado por contenido) → no duplicar.
        const duplicado = estudio.activos.listar().find((meta) => meta.nombre === nombre);
        if (duplicado) continue;
        const respuesta = await fetch(pista.ruta);
        if (!respuesta.ok) continue;
        const bytes = new Uint8Array(await respuesta.arrayBuffer());
        // Sin decodificar al arrancar: las pistas reales duran minutos y
        // decodificarlas todas llenaría la RAM. Se decodifican al usarlas
        // (asignacion-musica) y aquí solo se registran los bytes.
        const extension = /\.[a-z0-9]+$/i.exec(pista.ruta)?.[0]?.toLowerCase() ?? '.mp3';
        const mime = extension === '.wav' ? 'audio/wav' : 'audio/mpeg';
        await estudio.activos.poner(new Blob([bytes as unknown as BlobPart], { type: mime }), {
          nombre,
          mime,
          duracionMs: null,
          tasaMuestreo: null,
          canales: null,
          bytes: bytes.byteLength,
          origen: 'subida',
        });
        set({ activos: estudio.activos.listar() });
      } catch {
        // Las pistas de ejemplo son opcionales: si falta el archivo, la
        // biblioteca sigue sin ellas (el usuario puede importar la suya).
      }
    }
  },

  // ------------------------------------------------------ línea de tiempo

  enviarALineaTiempo: (idNodo) => {
    const { estudio } = get();
    if (!estudio) return;
    const resultado = estudio.motor.salidaDe(idNodo);
    const salidaAudio = Object.values(resultado?.salidas ?? {}).find((valor) => valor.tipo === 'audio');
    if (!salidaAudio || salidaAudio.tipo !== 'audio') {
      get().avisar({
        titulo: 'Ese nodo todavía no tiene salida de audio.',
        detalle: 'Ejecútalo primero y vuelve a intentarlo.',
        categoria: 'validacion',
      });
      return;
    }
    void (async () => {
      try {
        const buffer = await estudio.decodificador.decodificar(salidaAudio.idActivo);
        const meta = estudio.activos.obtenerMeta(salidaAudio.idActivo);
        const pista = crearPistaDesdeBuffer(meta?.nombre ?? 'Audio', 'voz', buffer);
        confirmarPendiente();
        historial?.apilar(get().pistas);
        set((estado) => ({
          pistas: [...estado.pistas, pista],
          puedeDeshacer: true,
          puedeRehacer: false,
          pestañaPrincipal: 'linea-tiempo',
        }));
        get().avisar({ titulo: `«${pista.name}» añadida a la línea de tiempo.`, categoria: 'exito' });
      } catch (error) {
        get().avisar(avisoErrorDesdeMotor(error));
      }
    })();
  },

  pistasEditadasDesdeMotor: (pistas) => {
    // Durante un rebounce (corte destructivo/mezcla) las ediciones del motor
    // se descartan: el resultado del render es el estado coherente.
    if (get().ocupadoLineaTiempo) {
      get().avisar({
        titulo: 'Edición ignorada mientras se procesa la línea de tiempo.',
        detalle: 'Espera a que termine la operación en curso.',
        categoria: 'validacion',
      });
      return;
    }
    // El motor edita (drag/trim/split): el estado previo se apila cuando la
    // ráfaga de cambios termina (el trim avisa fotograma a fotograma).
    if (temporizadorConfirmacion === null) {
      pendienteApilar = get().pistas;
    } else {
      clearTimeout(temporizadorConfirmacion);
    }
    const espera = get().config?.lineaTiempo.confirmacionHistorialMs ?? 400;
    temporizadorConfirmacion = setTimeout(() => {
      confirmarPendiente();
    }, espera);
    set({ pistas });
  },

  eliminarPistaDeTiempo: (pistaId) => {
    confirmarPendiente();
    historial?.apilar(get().pistas);
    const pistas = eliminarPista(get().pistas, pistaId);
    set({
      pistas,
      puedeDeshacer: historial?.puedeDeshacer() ?? false,
      puedeRehacer: historial?.puedeRehacer() ?? false,
    });
  },

  deshacerLineaTiempo: () => {
    confirmarPendiente();
    const actual = get().pistas;
    const anterior = historial?.deshacer(actual);
    if (anterior) {
      set({
        pistas: anterior,
        puedeDeshacer: historial?.puedeDeshacer() ?? false,
        puedeRehacer: historial?.puedeRehacer() ?? false,
      });
    }
  },

  rehacerLineaTiempo: () => {
    confirmarPendiente();
    const actual = get().pistas;
    const siguiente = historial?.rehacer(actual);
    if (siguiente) {
      set({
        pistas: siguiente,
        puedeDeshacer: historial?.puedeDeshacer() ?? false,
        puedeRehacer: historial?.puedeRehacer() ?? false,
      });
    }
  },

  eliminarRegion: async (pistaId, desdeMuestra, hastaMuestra) => {
    const { estudio } = get();
    if (!estudio) return;
    set({ ocupadoLineaTiempo: true, errorLineaTiempo: null });
    try {
      confirmarPendiente();
      const previas = get().pistas;
      const recorte = eliminarRangoDePista(previas, pistaId, desdeMuestra, hastaMuestra);
      const plan = planificarMezclaPistas([recorte.pistaModificada], {
        tasaMuestreo: estudio.config.audio.tasaMuestreo,
      });
      const buffer = await estudio.render.mezclar(plan);
      const canales: Float32Array[] = [];
      for (let canal = 0; canal < buffer.numberOfChannels; canal += 1) {
        canales.push(buffer.getChannelData(canal));
      }
      const bytes = codificarWav(canales, buffer.sampleRate);
      const meta = await estudio.activos.poner(new Blob([bytes as unknown as BlobPart], { type: 'audio/wav' }), {
        nombre: `${recorte.pistaModificada.name.replace(/\.[a-z0-9]+$/i, '')} (corte aplicado).wav`,
        mime: 'audio/wav',
        duracionMs: Math.round(buffer.duration * 1000),
        tasaMuestreo: buffer.sampleRate,
        canales: buffer.numberOfChannels,
        bytes: bytes.byteLength,
        origen: 'linea-tiempo',
      });
      estudio.decodificador.registrarEnCache(meta.id, buffer);
      const pistaPersistida = crearPistaDesdeBuffer(
        recorte.pistaModificada.name,
        recorte.pistaModificada.tipoPista,
        buffer,
      );
      historial?.apilar(previas);
      set({
        pistas: sustituirPista(recorte.pistas, pistaPersistida),
        activos: estudio.activos.listar(),
        puedeDeshacer: true,
        puedeRehacer: false,
        ocupadoLineaTiempo: false,
      });
      get().avisar({
        titulo: 'Región eliminada y audio persistido.',
        detalle: `Se eliminaron ${(recorte.muestrasEliminadas / estudio.config.audio.tasaMuestreo).toFixed(2)} s; el audio resultante quedó guardado en la biblioteca.`,
        categoria: 'exito',
      });
    } catch (error) {
      set({ ocupadoLineaTiempo: false, errorLineaTiempo: error instanceof Error ? error.message : String(error) });
      get().avisar(avisoErrorDesdeMotor(error));
    }
  },

  mezclarYExportar: async () => {
    const { estudio } = get();
    if (!estudio) return;
    set({ ocupadoLineaTiempo: true, errorLineaTiempo: null });
    try {
      const plan = planificarMezclaPistas(get().pistas, {
        tasaMuestreo: estudio.config.audio.tasaMuestreo,
      });
      const buffer = await estudio.render.mezclar(plan);
      const canales: Float32Array[] = [];
      for (let canal = 0; canal < buffer.numberOfChannels; canal += 1) {
        canales.push(buffer.getChannelData(canal));
      }
      const bytes = codificarWav(canales, buffer.sampleRate);
      const meta = await estudio.activos.poner(new Blob([bytes as unknown as BlobPart], { type: 'audio/wav' }), {
        nombre: `Mezcla de línea de tiempo (${get().pistas.length} pistas).wav`,
        mime: 'audio/wav',
        duracionMs: Math.round(buffer.duration * 1000),
        tasaMuestreo: buffer.sampleRate,
        canales: buffer.numberOfChannels,
        bytes: bytes.byteLength,
        origen: 'linea-tiempo',
      });
      set({ activos: estudio.activos.listar(), ocupadoLineaTiempo: false });
      const blob = await estudio.activos.obtenerBytes(meta.id);
      descargarBlob(blob, meta.nombre);
      get().avisar({
        titulo: 'Mezcla exportada.',
        detalle: `«${meta.nombre}» guardada en la biblioteca y descargada.`,
        categoria: 'exito',
      });
    } catch (error) {
      set({ ocupadoLineaTiempo: false, errorLineaTiempo: error instanceof Error ? error.message : String(error) });
      get().avisar(avisoErrorDesdeMotor(error));
    }
  },

  // ------------------------------------------------------------ proyectos

  guardarProyecto: async () => {
    const { estudio, config } = get();
    if (!estudio || !config) return;
    if (get().ocupadoProyecto) {
      get().avisar({
        titulo: 'Ya hay una operación de proyecto en curso.',
        detalle: 'Espera a que termine antes de lanzar otra.',
        categoria: 'validacion',
      });
      return;
    }
    const pistasActuales = get().pistas;
    const datosActuales = estudio.datos.listar();
    if (pistasActuales.length === 0 && datosActuales.length === 0) {
      get().avisar({
        titulo: 'No hay nada que guardar todavía.',
        detalle: 'Envía audio a la línea de tiempo o ejecuta un nodo de análisis primero.',
        categoria: 'validacion',
      });
      return;
    }
    set({ ocupadoProyecto: true });
    try {
      const documento = serializarProyecto({ pistas: pistasActuales, datos: datosActuales });
      const texto = JSON.stringify(documento);
      comprobarTamañoProyecto(new Blob([texto]).size, config.proyectos.tamanoMaximoMb);
      const nombre = nombreArchivoProyecto(config.proyectos.prefijoNombre);
      descargarBlob(new Blob([texto], { type: 'application/json' }), nombre);
      const transcripciones = datosActuales.filter((dato) => dato.tipoDato === 'transcripcion/v1').length;
      get().avisar({
        titulo: `Proyecto guardado como «${nombre}».`,
        detalle:
          `${pistasActuales.length} pista(s), ${documento.audios.length} audio(s) y ${datosActuales.length} dato(s) ` +
          `(${transcripciones} transcripción(es)) · ${(new Blob([texto]).size / (1024 * 1024)).toFixed(1)} MB. ` +
          'Para recuperar esta sesión, usa «Abrir» y elige ese archivo.',
        categoria: 'exito',
      });
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
    } finally {
      set({ ocupadoProyecto: false });
    }
  },

  cargarProyecto: async (archivo) => {
    const { estudio, config } = get();
    if (!estudio || !config) return;
    if (get().ocupadoProyecto) {
      get().avisar({
        titulo: 'Ya hay una operación de proyecto en curso.',
        detalle: 'Espera a que termine antes de lanzar otra.',
        categoria: 'validacion',
      });
      return;
    }
    set({ ocupadoProyecto: true });
    try {
      comprobarTamañoProyecto(archivo.size, config.proyectos.tamanoMaximoMb);
      let bruto: unknown;
      try {
        bruto = JSON.parse(await archivo.text());
      } catch (causa) {
        throw new ErrorValidacion(
          {
            codigo: 'PROYECTO_INVALIDO',
            mensaje: `«${archivo.name}» no es JSON válido.`,
            mensajeUsuario:
              `«${archivo.name}» no es un archivo JSON legible. Comprueba que sea un proyecto .telar.json ` +
              'descargado desde la aplicación.',
            reintentable: false,
          },
          causa,
        );
      }
      const { documento, pistas, audios } = deserializarProyecto(bruto, {
        versionEsperada: config.proyectos.versionFormato,
        crearBuffer: (canales, tasaMuestreo) => estudio.decodificador.crearBuffer(canales, tasaMuestreo),
      });
      /* Los audios embebidos se registran en la biblioteca (direccionados por
       * contenido: cargar dos veces el mismo proyecto no duplica activos) y se
       * precargan en la caché del decodificador para evitar re-decodificar. */
      for (const audio of audios) {
        const bytesWav = codificarWav(audio.canales, audio.documento.tasaMuestreo);
        const meta = await estudio.activos.poner(
          new Blob([bytesWav as unknown as BlobPart], { type: 'audio/wav' }),
          {
            nombre: `${audio.documento.nombreOrigen.replace(/\.[a-z0-9]+$/i, '')} (proyecto).wav`,
            mime: 'audio/wav',
            duracionMs: Math.round((audio.documento.longitud / audio.documento.tasaMuestreo) * 1000),
            tasaMuestreo: audio.documento.tasaMuestreo,
            canales: audio.documento.canales.length,
            bytes: bytesWav.byteLength,
            origen: 'linea-tiempo',
          },
        );
        estudio.decodificador.registrarEnCache(meta.id, audio.buffer);
      }
      for (const dato of documento.datos) {
        estudio.datos.importar(dato);
      }
      /* La carga REEMPLAZA la línea de tiempo; el estado previo queda en el
       * historial (Deshacer lo recupera). */
      confirmarPendiente();
      historial?.apilar(get().pistas);
      set((estado) => ({
        pistas,
        puedeDeshacer: true,
        puedeRehacer: false,
        activos: estudio.activos.listar(),
        versionDatos: estado.versionDatos + 1,
        pestañaPrincipal: 'linea-tiempo',
      }));
      const transcripciones = documento.datos.filter((dato) => dato.tipoDato === 'transcripcion/v1').length;
      get().avisar({
        titulo: `Proyecto «${archivo.name}» cargado.`,
        detalle:
          `${pistas.length} pista(s) y ${documento.datos.length} dato(s) (${transcripciones} transcripción(es)) restaurados. ` +
          'Los audios quedaron también en la biblioteca. La pestaña «Datos» muestra las transcripciones.',
        categoria: 'exito',
      });
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
    } finally {
      set({ ocupadoProyecto: false });
    }
  },

  // ---------------------------------------------------------- modo exprés

  subirNarracionExpres: async (archivo) => {
    const { estudio, expres } = get();
    if (!estudio) return;
    if (expres.fase === 'tejiendo' || get().ejecutando) {
      get().avisar({
        titulo: 'No se puede cambiar la narración mientras se teje.',
        detalle: 'Espera a que termine o pulsa «Detener».',
        categoria: 'validacion',
      });
      return;
    }
    const idsAntes = new Set(get().activos.map((activo) => activo.id));
    await get().subirArchivo(archivo);
    /* La subida es direccionada por contenido: si el archivo ya estaba, no
     * aparece uno nuevo y lo localizamos por nombre (deduplicación honesta).
     * Si la subida falló, subirArchivo ya avisó del error real: no duplicamos. */
    const elegido =
      get().activos.filter((activo) => !idsAntes.has(activo.id)).sort((a, b) => b.creadoEn - a.creadoEn)[0] ??
      get().activos.find((activo) => activo.nombre === archivo.name);
    if (!elegido) {
      return;
    }
    set((estado) => ({
      expres: {
        ...estado.expres,
        idActivoVoz: elegido.id,
        transcripcionSubida: null,
        fase: 'configuracion',
        idActivoFinal: null,
        idDatoTranscripcion: null,
        error: null,
        moduloFallido: null,
      },
    }));
  },

  elegirActivoVoz: (idActivo) => {
    const { expres } = get();
    if (expres.fase === 'tejiendo' || get().ejecutando) {
      get().avisar({
        titulo: 'No se puede cambiar la narración mientras se teje.',
        detalle: 'Espera a que termine o pulsa «Detener».',
        categoria: 'validacion',
      });
      return;
    }
    set((estado) => ({
      expres: {
        ...estado.expres,
        idActivoVoz: idActivo,
        transcripcionSubida: null,
        fase: 'configuracion',
        idActivoFinal: null,
        idDatoTranscripcion: null,
        error: null,
        moduloFallido: null,
      },
    }));
  },

  fijarPresetExpres: (idPreset) => {
    set((estado) => ({
      expres: {
        ...estado.expres,
        presetId: idPreset,
        fase: estado.expres.fase === 'terminado' || estado.expres.fase === 'error' ? 'configuracion' : estado.expres.fase,
        error: null,
        moduloFallido: null,
      },
    }));
  },

  alternarModuloExpres: (clave) => {
    const { expres } = get();
    if (expres.fase === 'tejiendo' || get().ejecutando) {
      get().avisar({
        titulo: 'No se puede cambiar mientras se teje.',
        detalle: 'Espera a que termine el tejido en curso.',
        categoria: 'validacion',
      });
      return;
    }
    /* La lógica vive en aplicarAlternancia (pura, probada): el almacén solo
     * proyecta el resultado. */
    const { modulos, notas } = aplicarAlternancia(expres.modulos, clave);
    set((estado) => ({
      expres: {
        ...estado.expres,
        modulos,
        fase: estado.expres.fase === 'terminado' || estado.expres.fase === 'error' ? 'configuracion' : estado.expres.fase,
        error: null,
        moduloFallido: null,
      },
    }));
    if (notas.length > 0) {
      get().avisar({ titulo: `${notas.join('; ')}.`, categoria: 'exito' });
    }
  },

  tejerEpisodio: async (opciones) => {
    const { estudio, config } = get();
    if (!estudio || !config || !grafoActual) {
      return;
    }
    const { expres } = get();
    if (expres.fase === 'tejiendo' || get().ejecutando) {
      get().avisar({
        titulo: 'Ya hay un tejido en curso.',
        detalle: 'Espera a que termine o pulsando «Detener».',
        categoria: 'validacion',
      });
      return;
    }
    if (!expres.idActivoVoz) {
      get().avisar({
        titulo: 'Primero sube tu narración.',
        detalle: 'Arrastra o elige un archivo de audio en el paso 1.',
        categoria: 'validacion',
      });
      return;
    }

    /* Aviso honesto ANTES de tejer: etapas que necesitan el backend local y
     * este no responde. Se ofrece tejer sin ellas o intentarlo igual. La
     * transcripción subida por el usuario no necesita backend (no usa Whisper). */
    const usaTranscripcionSubida = expres.modulos.transcripcion && expres.transcripcionSubida !== null;
    const backendNecesario = MODULOS_QUE_REQUIEREN_BACKEND.filter(
      (clave) => expres.modulos[clave] && !(clave === 'transcripcion' && usaTranscripcionSubida),
    );
    if (backendNecesario.length > 0 && get().estadoBackend?.disponible === false && !opciones?.confirmarBackend) {
      get().avisar({
        titulo: 'El backend local no responde y hay etapas que lo necesitan.',
        detalle:
          `${backendNecesario.map((clave) => ETIQUETAS_MODULO[clave]).join(' y ')} usan el backend local ` +
          '(uvicorn con FFmpeg/Whisper). Puedes tejer sin esas etapas ahora o arrancarlo e intentarlo igual.',
        categoria: 'temporal',
        acciones: [
          {
            etiqueta: 'Tejer sin esas etapas',
            alPulsar: () => {
              const modulos: ModulosExpres = { ...get().expres.modulos };
              for (const clave of backendNecesario) {
                modulos[clave] = false;
              }
              for (const dependiente of cascadaAlDesactivar('transcripcion')) {
                modulos[dependiente] = false;
              }
              set((estado) => ({ expres: { ...estado.expres, modulos, fase: 'configuracion' } }));
              /* Sin confirmarReemplazo: si el grafo actual no es del Modo
               * Exprés, la confirmación de reemplazo se sigue pidiendo. */
              void get().tejerEpisodio({ confirmarBackend: true });
            },
          },
          {
            etiqueta: 'Intentarlo igualmente',
            alPulsar: () => {
              void get().tejerEpisodio({ confirmarBackend: true });
            },
          },
        ],
      });
      return;
    }

    /* Confirmación si el tejido va a reemplazar un grafo que no es del Modo
     * Exprés (la biblioteca y la línea de tiempo nunca se tocan). */
    if (grafoActual.listarNodos().length > 0 && !expres.grafoDeExpres && !opciones?.confirmarReemplazo) {
      get().avisar({
        titulo: 'Tejer reemplazará el grafo actual del estudio.',
        detalle:
          'El Modo Exprés monta su propia cadena de nodos: el grafo y sus conexiones se descartan. ' +
          'La biblioteca de archivos y la línea de tiempo se conservan.',
        categoria: 'validacion',
        acciones: [
          {
            etiqueta: 'Reemplazar y tejer',
            alPulsar: () => {
              void get().tejerEpisodio({ confirmarReemplazo: true, confirmarBackend: true });
            },
          },
        ],
      });
      return;
    }

    /* Planificar (errores tipados: preset inexistente, música sin resolver,
     * combinaciones imposibles…). */
    const preparado = (() => {
      try {
        const preset = presetExpres(config, expres.presetId);
        const idPistaMusical = expres.modulos.musica
          ? (resolverPistaMusical(estudio.activos.listar(), config, preset.musica.idCatalogo) ?? '')
          : '';
        const plan = planificarGrafoExpres(estudio.registro, {
          activoVoz: expres.idActivoVoz,
          idPistaMusical,
          idTranscripcionSubida: usaTranscripcionSubida ? expres.transcripcionSubida!.idDato : null,
          modulos: expres.modulos,
          preset,
        });
        return { preset, idPistaMusical, plan };
      } catch (error) {
        get().avisar(avisoErrorDesdeMotor(error));
        return null;
      }
    })();
    if (!preparado) {
      return;
    }
    const { preset, idPistaMusical, plan } = preparado;

    /* Montar el grafo: limpiar el anterior y añadir el plan completo. Los ids
     * nuevos no invalidan la caché (clave de contenido): re-tejer reutiliza
     * la transcripción y las etapas ya logradas. */
    for (const nodo of grafoActual.listarNodos()) {
      grafoActual.eliminarNodo(nodo.id);
    }
    try {
      for (const nodo of plan.nodos) {
        grafoActual.agregarNodo(nodo);
      }
      for (const conexion of plan.conexiones) {
        grafoActual.conectar(conexion);
      }
    } catch (error) {
      get().avisar(avisoErrorDesdeMotor(error));
      return;
    }
    set((estado) => ({
      instancias: grafoActual!.listarNodos(),
      aristas: grafoActual!.obtenerAristas(),
      estadosNodos: Object.fromEntries(estudio.motor.estados()),
      idSeleccionado: null,
      expres: {
        ...estado.expres,
        fase: 'tejiendo',
        plan,
        error: null,
        moduloFallido: null,
        idActivoFinal: null,
        idDatoTranscripcion: null,
        grafoDeExpres: true,
      },
    }));

    /* Audios largos (o activos remotos): tejido por trozos en vez de ejecutar
     * el grafo en el navegador (que decodificaría la voz entera en memoria). */
    const metaVoz = estudio.activos.obtenerMeta(expres.idActivoVoz);
    const esActivoRemoto =
      estudio.activos.obtenerRemoto(expres.idActivoVoz) !== undefined || expres.idActivoVoz.startsWith('remoto-');
    const duracionVozMs = metaVoz?.duracionMs ?? null;
    const porTrozos =
      config.audio.trozos.habilitado &&
      (esActivoRemoto || (duracionVozMs !== null && duracionVozMs > config.audio.trozos.umbralDuracionMs));

    if (porTrozos) {
      const salud = await estudio.clienteBackend.verificar();
      const capacidades = salud.capacidades ?? [];
      const faltan: string[] = [];
      if (!salud.disponible) {
        faltan.push('el backend local');
      } else {
        if (!capacidades.includes('transcodificar')) faltan.push('la capacidad transcodificar');
        if (expres.modulos.transcripcion && !usaTranscripcionSubida && !capacidades.includes('transcripcion')) {
          faltan.push('la capacidad transcripcion');
        }
        if (expres.modulos.limpieza && !capacidades.includes('limpieza-ruido')) faltan.push('la capacidad limpieza-ruido');
      }
      if (faltan.length > 0) {
        const mensaje =
          `Este audio es largo y se teje por trozos con el backend local, pero falta ${faltan.join(', ')}. ` +
          'Arranca el backend (cd backend && uvicorn app.main:app --port 8000) y vuelve a intentarlo.';
        set((estado) => ({
          ejecutando: false,
          expres: { ...estado.expres, fase: 'error', error: mensaje, moduloFallido: null },
        }));
        get().avisar({
          titulo: 'El backend local no está listo para tejer por trozos.',
          detalle: mensaje,
          categoria: 'configuracion',
        });
        return;
      }
      const control = new AbortController();
      controlTroceo = control;
      set({ ejecutando: true });
      try {
        const idPorTipo = new Map(plan.nodos.map((nodo) => [nodo.tipo, nodo.id]));
        /* El tejido por trozos reporta la etapa como «transcripcion-whisper»;
         * con transcripción subida el nodo del plan es «transcripcion-archivo»:
         * ambas claves apuntan al mismo nodo para que la UI muestre su estado. */
        const nodoTranscripcion = plan.nodos.find(
          (nodo) => nodo.tipo === 'transcripcion-whisper' || nodo.tipo === 'transcripcion-archivo',
        );
        if (nodoTranscripcion) {
          idPorTipo.set('transcripcion-whisper', nodoTranscripcion.id);
          idPorTipo.set('transcripcion-archivo', nodoTranscripcion.id);
        }
        const marcarEtapa = (tipo: string, estado: EstadoNodo, progreso?: number, mensaje?: string): void => {
          const idNodo = idPorTipo.get(tipo);
          if (!idNodo) return;
          set((actual) => {
            const previo = actual.estadosNodos[idNodo];
            return {
              estadosNodos: {
                ...actual.estadosNodos,
                [idNodo]: {
                  ...previo,
                  estado,
                  ...(progreso !== undefined ? { progreso } : {}),
                  ...(mensaje !== undefined ? { mensajeProgreso: mensaje } : {}),
                  ...(estado === 'ejecutando' ? { iniciadoEn: previo?.iniciadoEn ?? Date.now() } : {}),
                  ...(estado === 'listo' || estado === 'error' ? { finalizadoEn: Date.now() } : {}),
                },
              },
            };
          });
        };
        const trozosAprox =
          duracionVozMs !== null ? Math.ceil(duracionVozMs / config.audio.trozos.duracionTrozoMs) : null;
        get().avisar({
          titulo: 'Tejiendo por trozos el audio largo.',
          detalle:
            `Se procesa${trozosAprox ? ` en ${trozosAprox} trozo(s) de ${Math.round(config.audio.trozos.duracionTrozoMs / 60000)} min` : ' por trozos'} ` +
            'en el backend local, sin cargar el audio entero en el navegador.',
          categoria: 'exito',
        });
        const resultado = await tejerPorTrozos({
          estudio,
          config,
          preset,
          modulos: expres.modulos,
          plan,
          idActivoVoz: expres.idActivoVoz,
          idPistaMusical,
          idDatoTranscripcionSubida: usaTranscripcionSubida ? expres.transcripcionSubida!.idDato : null,
          marcarEtapa,
          senal: control.signal,
        });
        set((estado) => ({
          ejecutando: false,
          activos: estudio.activos.listar(),
          expres: {
            ...estado.expres,
            fase: 'terminado',
            idActivoFinal: resultado.idActivoFinal,
            idDatoTranscripcion: resultado.idDatoTranscripcion,
            error: null,
            moduloFallido: null,
          },
        }));
        get().avisar({
          titulo: 'Episodio tejido por trozos.',
          detalle: 'Puedes escucharlo y descargarlo en WAV; es demasiado largo para abrirlo entero en el editor del estudio.',
          categoria: 'exito',
        });
      } catch (error) {
        if (error instanceof ErrorCancelacion) {
          set((estado) => ({ ejecutando: false, expres: { ...estado.expres, fase: 'configuracion' } }));
          return;
        }
        if (error instanceof ErrorTroceo) {
          set((estado) => ({
            ejecutando: false,
            expres: { ...estado.expres, fase: 'error', error: error.mensajeUsuario, moduloFallido: error.modulo },
          }));
          return;
        }
        set((estado) => ({
          ejecutando: false,
          expres: {
            ...estado.expres,
            fase: 'error',
            error: error instanceof Error ? error.message : String(error),
            moduloFallido: null,
          },
        }));
        get().avisar(avisoErrorDesdeMotor(error));
      } finally {
        if (controlTroceo === control) controlTroceo = null;
      }
      return;
    }

    /* Ejecutar y resolver el resultado desde las salidas del propio grafo. */
    try {
      const informe = await estudio.motor.ejecutar();
      if (informe.resumen.errores > 0) {
        const fallido = informe.nodos.find((n) => n.estado === 'error');
        const etapa = plan.etapas.find((e) => e.idNodo === fallido?.nodoId);
        set((estado) => ({
          expres: {
            ...estado.expres,
            fase: 'error',
            error: fallido?.error?.mensajeUsuario ?? 'El tejido terminó con errores.',
            moduloFallido: etapa?.modulo ?? null,
          },
        }));
        return;
      }
      const salidaFinal = estudio.motor.salidaDe(plan.idNodoFinal);
      const audioFinal = Object.values(salidaFinal?.salidas ?? {}).find((valor) => valor.tipo === 'audio');
      if (!audioFinal || audioFinal.tipo !== 'audio') {
        set((estado) => ({
          expres: {
            ...estado.expres,
            fase: 'error',
            error: 'El tejido terminó pero el nodo final no produjo audio.',
            moduloFallido: null,
          },
        }));
        return;
      }
      let idDatoTranscripcion: string | null = null;
      if (plan.idNodoTranscripcion) {
        const salidaTranscripcion = estudio.motor.salidaDe(plan.idNodoTranscripcion);
        const datoTranscripcion = Object
          .values(salidaTranscripcion?.salidas ?? {})
          .find((valor) => valor.tipo === 'dato');
        if (datoTranscripcion && datoTranscripcion.tipo === 'dato') {
          idDatoTranscripcion = datoTranscripcion.idDato;
        }
      }
      set((estado) => ({
        expres: {
          ...estado.expres,
          fase: 'terminado',
          idActivoFinal: audioFinal.idActivo,
          idDatoTranscripcion,
        },
      }));
    } catch (error) {
      if (error instanceof ErrorCancelacion) {
        set((estado) => ({ expres: { ...estado.expres, fase: 'configuracion' } }));
        return;
      }
      set((estado) => ({
        expres: { ...estado.expres, fase: 'error', error: error instanceof Error ? error.message : String(error), moduloFallido: null },
      }));
      get().avisar(avisoErrorDesdeMotor(error));
    }
  },

  continuarSinModulo: async (clave) => {
    const { expres } = get();
    const modulos: ModulosExpres = { ...expres.modulos, [clave]: false };
    const enCascada = cascadaAlDesactivar(clave);
    for (const dependiente of enCascada) {
      modulos[dependiente] = false;
    }
    const apagados = [clave, ...enCascada].map((c) => `«${ETIQUETAS_MODULO[c]}»`).join(', ');
    set((estado) => ({
      expres: { ...estado.expres, modulos, fase: 'configuracion', error: null, moduloFallido: null },
    }));
    get().avisar({
      titulo: `Re-tejiendo sin ${apagados}.`,
      detalle: 'Lo ya tejido con éxito se reutiliza (caché por contenido).',
      categoria: 'exito',
    });
    /* El usuario acaba de ver el fallo de primera mano: no repreguntamos por
     * el backend (los módulos de backend restantes ya se intentaron). */
    await get().tejerEpisodio({ confirmarReemplazo: true, confirmarBackend: true });
  },

  reintentarTejido: async () => {
    await get().tejerEpisodio({ confirmarReemplazo: true, confirmarBackend: true });
  },

  descargarTranscripcionExpres: () => {
    const { estudio, expres } = get();
    if (!estudio || !expres.idDatoTranscripcion) {
      get().avisar({
        titulo: 'No hay transcripción que descargar.',
        detalle: 'Teje con el módulo de transcripción activo primero.',
        categoria: 'validacion',
      });
      return;
    }
    const dato = estudio.datos.obtener(expres.idDatoTranscripcion);
    const transcripcion = comoTranscripcion(dato?.contenido);
    if (!transcripcion) {
      get().avisar({
        titulo: 'La transcripción llegó mal formada.',
        detalle: 'Vuelve a tejer para regenerarla.',
        categoria: 'validacion',
      });
      return;
    }
    const nombreVoz = estudio.activos.obtenerMeta(expres.idActivoVoz ?? '')?.nombre ?? 'narración';
    const base = nombreVoz.replace(/\.[a-z0-9]+$/i, '');
    descargarBlob(
      new Blob([transcripcionATexto(transcripcion, base)], { type: 'text/plain;charset=utf-8' }),
      `${base} — transcripción.txt`,
    );
  },

  cargarTranscripcionExpres: async (archivo) => {
    const { estudio, config, expres } = get();
    if (!estudio || !config) return;
    if (expres.fase === 'tejiendo' || get().ejecutando) {
      get().avisar({
        titulo: 'No se puede cambiar la transcripción mientras se teje.',
        detalle: 'Espera a que termine o pulsa «Detener».',
        categoria: 'validacion',
      });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(await archivo.text()) as unknown;
    } catch (error) {
      get().avisar({
        titulo: 'El archivo no es un JSON válido.',
        detalle: `«${archivo.name}» no se pudo leer como JSON: ${error instanceof Error ? error.message : String(error)}`,
        categoria: 'validacion',
      });
      return;
    }
    const transcripcion = comoTranscripcion(json);
    if (!transcripcion) {
      get().avisar({
        titulo: 'El archivo no es una transcripción de Telar.',
        detalle:
          'Se esperaba un JSON transcripcion/v1. Descárgalo con «Transcripción .json» al terminar una prueba y vuelve a subirlo.',
        categoria: 'validacion',
      });
      return;
    }
    const metaVoz = expres.idActivoVoz ? estudio.activos.obtenerMeta(expres.idActivoVoz) : undefined;
    if (metaVoz?.duracionMs !== null && metaVoz?.duracionMs !== undefined) {
      const diferenciaMs = Math.abs(transcripcion.duracionMs - metaVoz.duracionMs);
      if (diferenciaMs > config.transcripcion.toleranciaDuracionMs) {
        get().avisar({
          titulo: 'La transcripción no coincide con la narración elegida.',
          detalle:
            `La transcripción dura ${Math.round(transcripcion.duracionMs / 1000)} s y «${metaVoz.nombre}» dura ` +
            `${Math.round(metaVoz.duracionMs / 1000)} s (tolerancia ${Math.round(config.transcripcion.toleranciaDuracionMs / 1000)} s). ` +
            'Sube la transcripción de este mismo audio.',
          categoria: 'validacion',
        });
        return;
      }
    }
    const dato = await estudio.datos.registrar(TIPO_DATO_TRANSCRIPCION, transcripcion);
    const palabras =
      transcripcion.estadisticas?.palabras ??
      transcripcion.segmentos.reduce((total, segmento) => total + segmento.palabras.length, 0);
    set((estado) => ({
      versionDatos: estado.versionDatos + 1,
      expres: {
        ...estado.expres,
        transcripcionSubida: {
          idDato: dato.idDato,
          nombre: archivo.name,
          duracionMs: transcripcion.duracionMs,
          segmentos: transcripcion.segmentos.length,
          palabras,
        },
        fase:
          estado.expres.fase === 'terminado' || estado.expres.fase === 'error'
            ? 'configuracion'
            : estado.expres.fase,
        idActivoFinal: null,
        idDatoTranscripcion: null,
        error: null,
        moduloFallido: null,
      },
    }));
    get().avisar({
      titulo: 'Transcripción cargada: se omite Whisper.',
      detalle: `«${archivo.name}» · ${transcripcion.segmentos.length} segmento(s) · ${palabras} palabra(s).`,
      categoria: 'exito',
    });
  },

  quitarTranscripcionExpres: () => {
    set((estado) => ({
      expres: {
        ...estado.expres,
        transcripcionSubida: null,
        fase:
          estado.expres.fase === 'terminado' || estado.expres.fase === 'error'
            ? 'configuracion'
            : estado.expres.fase,
        idActivoFinal: null,
        idDatoTranscripcion: null,
        error: null,
        moduloFallido: null,
      },
    }));
  },

  descargarTranscripcionJsonExpres: () => {
    const { estudio, expres } = get();
    const idDato = expres.idDatoTranscripcion ?? expres.transcripcionSubida?.idDato ?? null;
    if (!estudio || !idDato) {
      get().avisar({
        titulo: 'No hay transcripción que descargar.',
        detalle: 'Teje con el módulo de transcripción activo primero.',
        categoria: 'validacion',
      });
      return;
    }
    const transcripcion = comoTranscripcion(estudio.datos.obtener(idDato)?.contenido);
    if (!transcripcion) {
      get().avisar({
        titulo: 'La transcripción llegó mal formada.',
        detalle: 'Vuelve a tejer para regenerarla.',
        categoria: 'validacion',
      });
      return;
    }
    const nombreVoz = estudio.activos.obtenerMeta(expres.idActivoVoz ?? '')?.nombre ?? 'narración';
    const base = nombreVoz.replace(/\.[a-z0-9]+$/i, '');
    descargarBlob(
      new Blob([JSON.stringify(transcripcion)], { type: 'application/json;charset=utf-8' }),
      `${base} — transcripción.json`,
    );
  },

  // -------------------------------------------------------------- backend

  verificarBackend: async () => {
    const { estudio } = get();
    if (!estudio) return;
    estudio.clienteBackend.olvidarVerificacion();
    const respuesta = await estudio.clienteBackend.verificar();
    set({
      estadoBackend: {
        verificadoEn: Date.now(),
        disponible: respuesta.disponible,
        version: respuesta.version,
        capacidades: respuesta.capacidades ?? [],
        detalle: respuesta.detalle,
      },
    });
  },

  fijarPestañaIzquierda: (pestaña) => set({ pestañaIzquierda: pestaña }),
  fijarPestañaPrincipal: (pestaña) => set({ pestañaPrincipal: pestaña }),

  cerrarAviso: (id) => set((estado) => ({ avisos: estado.avisos.filter((a) => a.id !== id) })),

  // -------------------------------------------------------------- helper

  avisar: (aviso) => {
    const id = crypto.randomUUID();
    set((estado) => ({ avisos: [...estado.avisos.slice(-7), { ...aviso, id }] }));
    if (aviso.categoria === 'exito') {
      setTimeout(() => {
        set((estado) => ({ avisos: estado.avisos.filter((a) => a.id !== id) }));
      }, 6000);
    }
  },
}));

export type { EstadoAlmacen };
