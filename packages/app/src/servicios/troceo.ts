/**
 * Tejido por trozos del Modo Exprés para audios largos.
 *
 * El grafo del Modo Exprés decodifica la voz completa en memoria (Web Audio);
 * con grabaciones de 25 min o más eso agota el navegador. Esta ruta hace el
 * mismo trabajo (limpieza, transcripción, muletillas, SFX, música, ducking y
 * masterizado por sonoridad) pero:
 *
 *  1. La voz se queda en el backend local como WAV PCM y se lee por HTTP
 *     Range (nunca se descarga ni se decodifica entera).
 *  2. Los planes (muletillas, SFX, tensión, música) son los MISMOS núcleos
 *     puros que usan los nodos, así que el resultado coincide con el grafo.
 *  3. El resultado se renderiza en trozos de `audio.trozos.duracionTrozoMs`:
 *     pasada de análisis de voz (solo si hay música, para el ducking), pasada
 *     de medición de sonoridad (si hay masterizado) y pasada final con
 *     ganancia + limitador de pico con estado persistente entre trozos.
 *
 * Sin `try/catch` que traguen errores: cada etapa falla con ErrorTroceo que
 * conserva el módulo responsable para ofrecer «continuar sin esta etapa».
 */

import {
  ErrorCancelacion,
  ErrorConfiguracion,
  ErrorMotor,
  ErrorTemporal,
  ErrorValidacion,
} from '@telar/motor';
import type { EstadoNodo } from '@telar/motor';
import {
  TIPO_DATO_TRANSCRIPCION,
  LimitadorPico,
  calcularCurvaTension,
  comoTranscripcion,
  gananciaMusicaRelativaDb,
  gananciaParaObjetivo,
  medirRmsDb,
  planMusica,
  planSfx,
  planSinMuletillas,
  ventanasConVoz,
} from '@telar/nodos';
import type {
  EfectoCatalogo,
  ParametrosMusica,
  PistaMusicalCandidata,
  PlanSinMuletillas,
  TensionV1,
  TramoMusica,
  TranscripcionV1,
} from '@telar/nodos';
import type { ConfigApp } from '../config/esquema';
import type { Estudio } from './estudio';
import type { ClaveModuloExpres, ModulosExpres, PlanGrafoExpres, PresetExpres } from './expres';
import {
  MedidorRmsPcm16,
  ajustarPlanADuracion,
  cabeceraWavPcm16,
  float32MonoAPcm16,
  gananciaConFundidos,
  mapearBaseAResultado,
  parsearCabeceraWav,
  pcm16AFloat32Mono,
  planIdentidad,
  planificarTrozos,
  remuestrearLineal,
} from './trozos';
import type { CabeceraWav } from './trozos';

/** Error de una etapa del tejido por trozos: sabe qué módulo lo causó. */
export class ErrorTroceo extends Error {
  readonly modulo: ClaveModuloExpres | null;
  readonly mensajeUsuario: string;

  constructor(modulo: ClaveModuloExpres | null, causa: unknown) {
    const mensajeUsuario =
      causa instanceof ErrorMotor
        ? causa.detalle.mensajeUsuario
        : causa instanceof Error
          ? causa.message
          : String(causa);
    super(mensajeUsuario, { cause: causa });
    this.name = 'ErrorTroceo';
    this.modulo = modulo;
    this.mensajeUsuario = mensajeUsuario;
  }
}

export type MarcarEtapaTroceo = (
  tipo: string,
  estado: EstadoNodo,
  progreso?: number,
  mensaje?: string,
) => void;

export interface OpcionesTejidoPorTrozos {
  estudio: Estudio;
  config: ConfigApp;
  preset: PresetExpres;
  modulos: ModulosExpres;
  plan: PlanGrafoExpres;
  idActivoVoz: string;
  idPistaMusical: string;
  /**
   * Transcripción ya disponible en `estudio.datos` (archivo JSON subido por el
   * usuario): si se indica, se omite Whisper y se valida que coincida con la voz.
   */
  idDatoTranscripcionSubida?: string | null;
  marcarEtapa: MarcarEtapaTroceo;
  senal?: AbortSignal;
}

export interface ResultadoTejidoPorTrozos {
  idActivoFinal: string;
  idDatoTranscripcion: string | null;
}

/** Fuente de voz en el backend: trabajo cuyo resultado WAV se lee por rangos. */
export interface FuenteVozRemota {
  capacidad: string;
  idTrabajo: string;
  cabecera: CabeceraWav;
  /** `true` si el trabajo se creó en esta llamada (temporal del tejido). */
  creada?: boolean;
}

/** Trabajo del backend que solo vive lo que dura el tejido (se borra al final). */
interface TrabajoTemporal {
  capacidad: string;
  idTrabajo: string;
}

interface ColocacionResuelta {
  muestras: Float32Array;
  inicioMuestra: number;
  duracionMuestras: number;
  offsetMuestra: number;
  gananciaLineal: number;
  fundidoEntradaMuestras: number;
  fundidoSalidaMuestras: number;
}

interface TramoMusicaResuelto {
  /** Pista del plan (clave de `ContextoRender.musica.pistas`). */
  pistaId: string;
  inicioMuestra: number;
  duracionMuestras: number;
  offsetMuestra: number;
  gananciaLineal: number;
  fundidoEntradaMuestras: number;
  fundidoSalidaMuestras: number;
}

/** Contexto de render por trozos (exportado para las pruebas del mezclador). */
export interface ContextoRender {
  estudio: Estudio;
  fuente: FuenteVozRemota;
  plan: PlanSinMuletillas;
  tasa: number;
  maxBytesLectura: number;
  sfx: ColocacionResuelta[];
  /** Música: una o varias pistas (por id) y los tramos que las referencian. */
  musica: { pistas: Record<string, Float32Array>; tramos: TramoMusicaResuelto[] } | null;
  senal?: AbortSignal;
}

/** Crossfade de los tramos de música: mismo valor que el nodo asignacion-musica. */
const FUNDIDO_MUSICA_MS = 250;

function dbALineal(db: number): number {
  return Math.pow(10, db / 20);
}

function mensajeDeError(error: unknown): string {
  if (error instanceof ErrorMotor) return error.detalle.mensajeUsuario;
  return error instanceof Error ? error.message : String(error);
}

function moduloDeEtapa(tipo: string): ClaveModuloExpres | null {
  switch (tipo) {
    case 'limpieza-ruido':
      return 'limpieza';
    case 'transcripcion-whisper':
      return 'transcripcion';
    case 'colocacion-sfx':
      return 'sfx';
    case 'eliminacion-muletillas':
      return 'muletillas';
    case 'analisis-tension':
    case 'asignacion-musica':
      return 'musica';
    case 'ganancia':
      return 'masterizado';
    default:
      return null;
  }
}

function comprobarCancelacion(senal?: AbortSignal): void {
  if (senal?.aborted) {
    throw new ErrorCancelacion();
  }
}

/** Envuelve una etapa: estado en la UI, error tipado con su módulo. */
async function ejecutarEtapa<T>(
  tipo: string,
  modulo: ClaveModuloExpres | null,
  marcar: MarcarEtapaTroceo,
  senal: AbortSignal | undefined,
  tarea: (progreso: (fraccion: number, mensaje?: string) => void) => Promise<T>,
): Promise<T> {
  marcar(tipo, 'ejecutando', 0, 'Preparando…');
  try {
    const resultado = await tarea((fraccion, mensaje) =>
      marcar(tipo, 'ejecutando', Math.max(0, Math.min(1, fraccion)), mensaje),
    );
    marcar(tipo, 'listo', 1);
    return resultado;
  } catch (error) {
    if (
      senal?.aborted ||
      error instanceof ErrorCancelacion ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw new ErrorCancelacion();
    }
    if (error instanceof ErrorTroceo) throw error;
    marcar(tipo, 'error', undefined, mensajeDeError(error));
    throw new ErrorTroceo(modulo, error);
  }
}

// --------------------------------------------------------------- backend

async function leerCabecera(
  estudio: Estudio,
  capacidad: string,
  idTrabajo: string,
  senal?: AbortSignal,
): Promise<CabeceraWav> {
  // 64 KB bastan para cualquier cabecera RIFF con chunks fmt/data (y si el
  // archivo es más pequeño el backend recorta el rango).
  const { bytes, total } = await estudio.clienteBackend.leerResultadoRango(capacidad, idTrabajo, 0, 65535, senal);
  return parsearCabeceraWav(bytes, total);
}

/**
 * Abre la voz como WAV remoto. Si el activo ya es remoto (subida larga) se
 * reutiliza su trabajo de transcodificación; si el trabajo caducó (backend
 * reiniciado) o el activo es local, se crea uno nuevo desde los bytes
 * originales.
 */
async function abrirVozRemota(
  estudio: Estudio,
  idActivoVoz: string,
  onProgreso: (fraccion: number, mensaje?: string) => void,
  senal?: AbortSignal,
): Promise<FuenteVozRemota> {
  const remoto = estudio.activos.obtenerRemoto(idActivoVoz);
  if (remoto) {
    try {
      const cabecera = await leerCabecera(estudio, remoto.capacidad, remoto.idTrabajo, senal);
      return { capacidad: remoto.capacidad, idTrabajo: remoto.idTrabajo, cabecera };
    } catch (error) {
      if (senal?.aborted) throw new ErrorCancelacion();
      // Trabajo desaparecido: se recrea abajo desde los bytes originales.
      void error;
    }
  }
  const blob = await estudio.activos.obtenerBytes(idActivoVoz);
  const idTrabajo = await estudio.clienteBackend.crearTrabajoRemoto({
    capacidad: 'transcodificar',
    datos: blob,
    parametrosNodo: {},
    onProgreso: (fraccion, mensaje) => onProgreso(fraccion, mensaje),
    senal,
  });
  const cabecera = await leerCabecera(estudio, 'transcodificar', idTrabajo, senal);
  return { capacidad: 'transcodificar', idTrabajo, cabecera, creada: true };
}

/**
 * Lee un tramo de la voz base [desdeMs, hastaMs] como Float32 mono a la tasa
 * de la sesión, en peticiones HTTP Range acotadas. La tasa del WAV del
 * backend (48 kHz) puede diferir de la de sesión (44.1 kHz): en ese caso se
 * remuestrea linealmente.
 */
async function leerVozBaseMono(
  estudio: Estudio,
  fuente: FuenteVozRemota,
  desdeMs: number,
  hastaMs: number,
  tasaDestino: number,
  maxBytesLectura: number,
  senal?: AbortSignal,
): Promise<Float32Array> {
  const { cabecera } = fuente;
  const tasaOrigen = cabecera.tasaMuestreo;
  const bytesPorTrama = cabecera.canales * 2;
  const totalTramas = Math.floor(cabecera.bytesDatos / bytesPorTrama);
  const inicioTrama = Math.min(totalTramas, Math.max(0, Math.round((desdeMs * tasaOrigen) / 1000)));
  const finTrama = Math.min(totalTramas, Math.max(inicioTrama, Math.round((hastaMs * tasaOrigen) / 1000)));
  const numTramas = finTrama - inicioTrama;
  const esperado = Math.max(0, Math.round(((hastaMs - desdeMs) * tasaDestino) / 1000));
  if (numTramas <= 0 || esperado <= 0) {
    return new Float32Array(esperado);
  }

  const origen = new Float32Array(numTramas);
  const tramasPorLectura = Math.max(1, Math.floor(maxBytesLectura / bytesPorTrama));
  let tramaActual = inicioTrama;
  while (tramaActual < finTrama) {
    comprobarCancelacion(senal);
    const tramasEste = Math.min(finTrama - tramaActual, tramasPorLectura);
    const byteDesde = cabecera.desplazamientoDatos + tramaActual * bytesPorTrama;
    const byteHasta = byteDesde + tramasEste * bytesPorTrama - 1;
    const { bytes } = await estudio.clienteBackend.leerResultadoRango(
      fuente.capacidad,
      fuente.idTrabajo,
      byteDesde,
      byteHasta,
      senal,
    );
    const tramasRecibidas = Math.min(tramasEste, Math.floor(bytes.length / bytesPorTrama));
    if (tramasRecibidas > 0) {
      const convertido = pcm16AFloat32Mono(bytes, cabecera.canales, 0, tramasRecibidas);
      origen.set(convertido, tramaActual - inicioTrama);
    }
    tramaActual += tramasEste;
  }

  if (origen.length === esperado) return origen;
  return remuestrearLineal(origen, esperado);
}

// ------------------------------------------------------------ audio local

function bufferAMono(buffer: AudioBuffer): Float32Array {
  const canales = buffer.numberOfChannels;
  if (canales <= 1) {
    return buffer.getChannelData(0);
  }
  const salida = new Float32Array(buffer.length);
  for (let c = 0; c < canales; c += 1) {
    const datos = buffer.getChannelData(c);
    for (let i = 0; i < datos.length; i += 1) {
      salida[i] = salida[i]! + datos[i]! / canales;
    }
  }
  return salida;
}

async function cargarEfectoMono(
  estudio: Estudio,
  efecto: EfectoCatalogo,
  senal?: AbortSignal,
): Promise<{ muestras: Float32Array; duracionMs: number }> {
  try {
    const respuesta = await fetch(efecto.ruta, { signal: senal });
    if (!respuesta.ok) {
      throw new Error(`HTTP ${respuesta.status}`);
    }
    const bytes = await respuesta.arrayBuffer();
    const buffer = await estudio.decodificador.decodificarBytes(bytes);
    return { muestras: bufferAMono(buffer), duracionMs: Math.round(buffer.duration * 1000) };
  } catch (causa) {
    if (senal?.aborted) throw new ErrorCancelacion();
    if (causa instanceof ErrorCancelacion) throw causa;
    throw new ErrorConfiguracion(
      {
        codigo: 'SFX_ARCHIVO_INACCESIBLE',
        mensaje: `No se pudo cargar el efecto "${efecto.nombre}" desde ${efecto.ruta}.`,
        mensajeUsuario:
          `El archivo del efecto «${efecto.nombre}» no está accesible (${efecto.ruta}). ` +
          'Comprueba que exista en packages/app/public/sfx/ o ajusta la configuración.',
        reintentable: false,
      },
      causa instanceof Error ? causa : undefined,
    );
  }
}

// ---------------------------------------------------------------- planes

function planificarColocacionesSfx(
  colocaciones: ReturnType<typeof planSfx>['activas'],
  planCortes: PlanSinMuletillas,
  tasa: number,
  efectos: Map<string, { muestras: Float32Array; duracionMs: number }>,
  preset: PresetExpres,
): ColocacionResuelta[] {
  const salida: ColocacionResuelta[] = [];
  for (const colocacion of colocaciones) {
    const enResultadoMs = mapearBaseAResultado(colocacion.enMs, planCortes);
    if (enResultadoMs === null) continue;
    const efecto = colocacion.efecto;
    const cargado = efectos.get(efecto.id);
    if (!cargado) continue;
    const tramo = planCortes.tramos.find(
      (t) => enResultadoMs >= t.inicioResultadoMs && enResultadoMs < t.inicioResultadoMs + t.duracionMs,
    );
    const finTramoMs = tramo
      ? Math.min(tramo.inicioResultadoMs + tramo.duracionMs, planCortes.duracionResultadoMs)
      : planCortes.duracionResultadoMs;
    const disponibleMs = Math.max(0, finTramoMs - enResultadoMs);
    if (disponibleMs <= 0) continue;

    const duracionBufferMs = cargado.duracionMs;
    const conTopeMs =
      efecto.duracionMaximaMs !== undefined
        ? Math.min(duracionBufferMs, efecto.duracionMaximaMs)
        : duracionBufferMs;
    const recortadoPorTope = conTopeMs < duracionBufferMs;
    const duracionMs = Math.min(conTopeMs, disponibleMs);
    if (duracionMs <= 0) continue;
    const recortadoPorCorte = duracionMs < conTopeMs;
    const fundidoSalidaMs =
      recortadoPorTope || recortadoPorCorte
        ? Math.round(Math.min(1500, duracionMs * 0.2))
        : Math.round(Math.min(120, (duracionBufferMs / 1000) * 500));

    const inicioMuestra = Math.round((enResultadoMs * tasa) / 1000);
    const duracionMuestras = Math.min(
      cargado.muestras.length,
      Math.round((duracionMs * tasa) / 1000),
    );
    if (duracionMuestras <= 0) continue;
    salida.push({
      muestras: cargado.muestras,
      inicioMuestra,
      duracionMuestras,
      offsetMuestra: 0,
      gananciaLineal: dbALineal(preset.sfx.gananciaSfxDb + (efecto.gananciaDb ?? 0)),
      fundidoEntradaMuestras: Math.round((10 * tasa) / 1000),
      fundidoSalidaMuestras: Math.round((fundidoSalidaMs * tasa) / 1000),
    });
  }
  return salida;
}

function resolverTramosMusica(tramos: TramoMusica[], tasa: number): TramoMusicaResuelto[] {
  return tramos.map((tramo) => {
    const inicioMuestra = Math.round((tramo.inicioMs * tasa) / 1000);
    const finMuestra = Math.round(((tramo.inicioMs + tramo.duracionMs) * tasa) / 1000);
    return {
      pistaId: tramo.pistaId,
      inicioMuestra,
      duracionMuestras: Math.max(0, finMuestra - inicioMuestra),
      offsetMuestra: Math.round((tramo.offsetMs * tasa) / 1000),
      gananciaLineal: dbALineal(tramo.gananciaDb),
      fundidoEntradaMuestras: Math.round((tramo.fundidoEntradaMs * tasa) / 1000),
      fundidoSalidaMuestras: Math.round((tramo.fundidoSalidaMs * tasa) / 1000),
    };
  });
}

/** RMS (dB) a partir de la energía por ventana de la voz, con compuerta simple. */
function rmsDbDeVentanas(rmsPorVentana: Float32Array): number {
  let maximo = 0;
  for (const valor of rmsPorVentana) maximo = Math.max(maximo, valor);
  if (maximo <= 0) return Number.NEGATIVE_INFINITY;
  const umbral = maximo * 0.01;
  let suma = 0;
  let cuenta = 0;
  for (const valor of rmsPorVentana) {
    if (valor >= umbral) {
      suma += valor * valor;
      cuenta += 1;
    }
  }
  if (cuenta === 0) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(Math.sqrt(suma / cuenta));
}

interface PistaMusicaCargada {
  muestras: Float32Array;
  duracionMs: number;
}

async function cargarPistaMusicaCatalogo(
  estudio: Estudio,
  entrada: { id: string; nombre: string; ruta: string },
  senal?: AbortSignal,
): Promise<PistaMusicaCargada> {
  try {
    const respuesta = await fetch(entrada.ruta, { signal: senal });
    if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status}`);
    const bytes = await respuesta.arrayBuffer();
    const buffer = await estudio.decodificador.decodificarBytes(bytes);
    return {
      muestras: bufferAMono(buffer),
      duracionMs: Math.max(1, Math.round(buffer.duration * 1000)),
    };
  } catch (causa) {
    if (senal?.aborted) throw new ErrorCancelacion();
    if (causa instanceof ErrorCancelacion) throw causa;
    throw new ErrorConfiguracion(
      {
        codigo: 'MUSICA_ARCHIVO_INACCESIBLE',
        mensaje: `No se pudo cargar la música "${entrada.nombre}" desde ${entrada.ruta}.`,
        mensajeUsuario:
          `El archivo de la música «${entrada.nombre}» no está accesible (${entrada.ruta}). ` +
          'Comprueba que exista en packages/app/public/musica/ o ajusta la configuración.',
        reintentable: false,
      },
      causa instanceof Error ? causa : undefined,
    );
  }
}

// --------------------------------------------------------------- render

/**
 * Renderiza un trozo de la línea de tiempo RESULTADO (voz sin muletillas +
 * efectos + música, pre-masterizado) como Float32 mono a la tasa de sesión.
 * Todo se coloca por posiciones absolutas: un elemento que cruza el borde del
 * trozo suena igual que si se renderizara de una sola vez.
 */
export async function renderizarTrozo(
  ctx: ContextoRender,
  inicioMuestra: number,
  finMuestra: number,
): Promise<Float32Array> {
  const longitud = Math.max(0, finMuestra - inicioMuestra);
  const salida = new Float32Array(longitud);
  if (longitud === 0) return salida;
  const { tasa, plan } = ctx;

  // 1) Voz: tramos conservados (con sus fundidos) que caen en este trozo.
  const activos: Array<{ tramo: PlanSinMuletillas['tramos'][number]; inicio: number; fin: number }> = [];
  for (const tramo of plan.tramos) {
    const tramoInicio = Math.round((tramo.inicioResultadoMs * tasa) / 1000);
    const tramoFin = Math.round(((tramo.inicioResultadoMs + tramo.duracionMs) * tasa) / 1000);
    if (tramoFin <= inicioMuestra || tramoInicio >= finMuestra) continue;
    activos.push({ tramo, inicio: tramoInicio, fin: tramoFin });
  }
  if (activos.length > 0) {
    const primero = activos[0]!;
    const ultimo = activos[activos.length - 1]!;
    const s0Primero = Math.max(inicioMuestra, primero.inicio);
    const s1Ultimo = Math.min(finMuestra, ultimo.fin);
    const baseDesdeMs = primero.tramo.offsetMs + ((s0Primero - primero.inicio) * 1000) / tasa;
    const baseHastaMs = ultimo.tramo.offsetMs + ((s1Ultimo - ultimo.inicio) * 1000) / tasa;
    // Un solo rango contiguo de la voz base cubre todos los tramos del trozo
    // (incluye los huecos de muletillas, que son cortos): menos peticiones.
    const span = await leerVozBaseMono(
      ctx.estudio,
      ctx.fuente,
      baseDesdeMs,
      baseHastaMs,
      tasa,
      ctx.maxBytesLectura,
      ctx.senal,
    );
    for (const { tramo, inicio: tramoInicio, fin: tramoFin } of activos) {
      const s0 = Math.max(inicioMuestra, tramoInicio);
      const s1 = Math.min(finMuestra, tramoFin);
      if (s1 <= s0) continue;
      const duracionTramo = Math.max(1, tramoFin - tramoInicio);
      const p0 = s0 - tramoInicio;
      const p1 = s1 - tramoInicio;
      const indiceBase0 = Math.round(((tramo.offsetMs - baseDesdeMs) * tasa) / 1000) + p0;
      const fadeIn = Math.round((tramo.fundidoEntradaMs * tasa) / 1000);
      const fadeOut = Math.round((tramo.fundidoSalidaMs * tasa) / 1000);
      const destino0 = s0 - inicioMuestra;
      for (let p = p0; p < p1; p += 1) {
        const indice = indiceBase0 + (p - p0);
        if (indice < 0 || indice >= span.length) continue;
        const ganancia = gananciaConFundidos(p, duracionTramo, 1, fadeIn, fadeOut);
        const destino = destino0 + (p - p0);
        salida[destino] = salida[destino]! + span[indice]! * ganancia;
      }
    }
  }

  // 2) Efectos de sonido colocados en la línea de tiempo resultado.
  for (const elemento of ctx.sfx) {
    const elemInicio = elemento.inicioMuestra;
    const elemFin = elemInicio + elemento.duracionMuestras;
    if (elemFin <= inicioMuestra || elemInicio >= finMuestra) continue;
    const p0 = Math.max(0, inicioMuestra - elemInicio);
    const p1 = Math.min(elemento.duracionMuestras, finMuestra - elemInicio);
    const destino0 = elemInicio + p0 - inicioMuestra;
    for (let p = p0; p < p1; p += 1) {
      const origen = elemento.offsetMuestra + p;
      if (origen < 0 || origen >= elemento.muestras.length) continue;
      const ganancia = gananciaConFundidos(
        p,
        elemento.duracionMuestras,
        elemento.gananciaLineal,
        elemento.fundidoEntradaMuestras,
        elemento.fundidoSalidaMuestras,
      );
      const destino = destino0 + (p - p0);
      salida[destino] = salida[destino]! + elemento.muestras[origen]! * ganancia;
    }
  }

  // 3) Música de fondo (tramos del plan con loop, tensión y ducking).
  if (ctx.musica) {
    for (const tramo of ctx.musica.tramos) {
      const pista = ctx.musica.pistas[tramo.pistaId];
      if (!pista) continue;
      const elemInicio = tramo.inicioMuestra;
      const elemFin = elemInicio + tramo.duracionMuestras;
      if (elemFin <= inicioMuestra || elemInicio >= finMuestra) continue;
      const p0 = Math.max(0, inicioMuestra - elemInicio);
      const p1 = Math.min(tramo.duracionMuestras, finMuestra - elemInicio);
      const destino0 = elemInicio + p0 - inicioMuestra;
      for (let p = p0; p < p1; p += 1) {
        const origen = tramo.offsetMuestra + p;
        if (origen < 0 || origen >= pista.length) continue;
        const ganancia = gananciaConFundidos(
          p,
          tramo.duracionMuestras,
          tramo.gananciaLineal,
          tramo.fundidoEntradaMuestras,
          tramo.fundidoSalidaMuestras,
        );
        const destino = destino0 + (p - p0);
        salida[destino] = salida[destino]! + pista[origen]! * ganancia;
      }
    }
  }

  return salida;
}

// ------------------------------------------------------------- orquestación

/** Etapa visible donde se reporta el render final (la última del plan). */
function etapaDeRender(plan: PlanGrafoExpres): string | null {
  const orden = ['ganancia', 'asignacion-musica', 'colocacion-sfx', 'eliminacion-muletillas', 'fuente-audio'];
  for (const tipo of orden) {
    if (plan.nodos.some((nodo) => nodo.tipo === tipo)) return tipo;
  }
  return null;
}

/**
 * Teje el episodio completo por trozos y registra el WAV resultante en la
 * biblioteca (sin sha256, con id local `troceado-…`).
 */
export async function tejerPorTrozos(opciones: OpcionesTejidoPorTrozos): Promise<ResultadoTejidoPorTrozos> {
  // Trabajos temporales creados durante el tejido (transcodificar si hizo
  // falta, limpieza-ruido, transcripción): se borran en el backend al
  // terminar, falle o no, para no dejar gigabytes en disco.
  const temporales: TrabajoTemporal[] = [];
  try {
    return await ejecutarTejido(opciones, temporales);
  } finally {
    await Promise.all(
      temporales.map((trabajo) =>
        opciones.estudio.clienteBackend.eliminarTrabajo(trabajo.capacidad, trabajo.idTrabajo),
      ),
    );
  }
}

async function ejecutarTejido(
  opciones: OpcionesTejidoPorTrozos,
  temporales: TrabajoTemporal[],
): Promise<ResultadoTejidoPorTrozos> {
  const { estudio, config, preset, modulos, plan, idActivoVoz, idPistaMusical, marcarEtapa, senal } = opciones;
  const idDatoTranscripcionSubida = opciones.idDatoTranscripcionSubida ?? null;
  const tasa = config.audio.tasaMuestreo;
  const maxBytesLectura = config.audio.trozos.maxBytesLecturaMb * 1024 * 1024;
  const marcar = marcarEtapa;

  // 0) Voz base: WAV remoto (se reutiliza el de la subida larga si existe).
  const fuenteTranscodificada = await ejecutarEtapa('fuente-audio', null, marcar, senal, async (progreso) =>
    abrirVozRemota(estudio, idActivoVoz, (fraccion, mensaje) => progreso(fraccion, mensaje), senal),
  );
  if (fuenteTranscodificada.creada) {
    // Solo si el trabajo se acaba de crear para este tejido: si es la
    // referencia remota de un activo de la biblioteca, la conserva el activo.
    temporales.push({ capacidad: fuenteTranscodificada.capacidad, idTrabajo: fuenteTranscodificada.idTrabajo });
  }
  const blobOriginal = await estudio.activos.obtenerBytes(idActivoVoz);

  // 1) Limpieza de ruido (FFmpeg en backend sobre el archivo original).
  let fuenteVoz = fuenteTranscodificada;
  if (modulos.limpieza) {
    fuenteVoz = await ejecutarEtapa('limpieza-ruido', 'limpieza', marcar, senal, async (progreso) => {
      const idTrabajo = await estudio.clienteBackend.crearTrabajoRemoto({
        capacidad: 'limpieza-ruido',
        datos: blobOriginal,
        parametrosNodo: { intensidad: preset.limpieza.intensidad, filtro: preset.limpieza.filtro },
        onProgreso: (fraccion, mensaje) => progreso(fraccion, mensaje),
        senal,
      });
      temporales.push({ capacidad: 'limpieza-ruido', idTrabajo });
      const cabecera = await leerCabecera(estudio, 'limpieza-ruido', idTrabajo, senal);
      return { capacidad: 'limpieza-ruido', idTrabajo, cabecera };
    });
  }
  const duracionMs = fuenteVoz.cabecera.duracionMs;
  if (duracionMs <= 0) {
    throw new ErrorTroceo(
      'limpieza',
      new ErrorValidacion({
        codigo: 'AUDIO_VACIO',
        mensaje: 'La voz transcodificada dura 0 ms.',
        mensajeUsuario: 'El audio no contiene muestras de voz. Comprueba el archivo original.',
        reintentable: false,
      }),
    );
  }

  // 2) Transcripción: si el usuario subió un archivo válido se reutiliza
  //    (se omite Whisper); si no, Whisper en backend con bloques internos.
  let transcripcion: TranscripcionV1 | null = null;
  let idDatoTranscripcion: string | null = null;
  if (modulos.transcripcion && idDatoTranscripcionSubida) {
    const idSubida = idDatoTranscripcionSubida;
    const resultadoSubida = await ejecutarEtapa(
      'transcripcion-whisper',
      'transcripcion',
      marcar,
      senal,
      async (progreso) => {
        progreso(0.5, 'Validando la transcripción cargada (se omite Whisper)…');
        const dato = estudio.datos.obtener(idSubida);
        if (!dato) {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_ARCHIVO_NO_ENCONTRADA',
            mensaje: `No existe el dato de transcripción ${idSubida}.`,
            mensajeUsuario:
              'La transcripción cargada ya no está disponible. Vuelve a subir el archivo JSON o desactiva su uso.',
            reintentable: false,
          });
        }
        const valida = comoTranscripcion(dato.contenido);
        if (!valida) {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_ARCHIVO_INVALIDA',
            mensaje: 'El dato de transcripción cargado no tiene formato transcripcion/v1.',
            mensajeUsuario:
              'El archivo de transcripción no tiene el formato esperado. Descarga el JSON de una prueba anterior y vuelve a subirlo.',
            reintentable: false,
          });
        }
        const diferenciaMs = Math.abs(valida.duracionMs - duracionMs);
        if (diferenciaMs > config.transcripcion.toleranciaDuracionMs) {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_ARCHIVO_NO_COINCIDE',
            mensaje: `La transcripción dura ${valida.duracionMs} ms y la voz ${duracionMs} ms (tolerancia ${config.transcripcion.toleranciaDuracionMs} ms).`,
            mensajeUsuario:
              `La transcripción cargada no corresponde a esta narración (dura ${Math.round(valida.duracionMs / 1000)} s ` +
              `frente a ${Math.round(duracionMs / 1000)} s). Sube la transcripción de este mismo audio o quítala para usar Whisper.`,
            reintentable: false,
          });
        }
        return { transcripcion: valida, idDato: idSubida };
      },
    );
    transcripcion = resultadoSubida.transcripcion;
    idDatoTranscripcion = resultadoSubida.idDato;
  } else if (modulos.transcripcion) {
    const resultadoTranscripcion = await ejecutarEtapa(
      'transcripcion-whisper',
      'transcripcion',
      marcar,
      senal,
      async (progreso) => {
        const idTrabajo = await estudio.clienteBackend.crearTrabajoRemoto({
          capacidad: 'transcripcion',
          datos: blobOriginal,
          parametrosNodo: { modelo: preset.transcripcion.modelo, idioma: preset.transcripcion.idioma },
          onProgreso: (fraccion, mensaje) => progreso(fraccion, mensaje),
          senal,
        });
        temporales.push({ capacidad: 'transcripcion', idTrabajo });
        progreso(0.96, 'Descargando la transcripción…');
        const bytes = await estudio.clienteBackend.leerResultadoCompleto('transcripcion', idTrabajo, senal);
        void estudio.clienteBackend.eliminarTrabajo('transcripcion', idTrabajo);
        let json: unknown;
        try {
          json = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        } catch (causa) {
          throw new ErrorTemporal(
            {
              codigo: 'BACKEND_RESPUESTA_INVALIDA',
              mensaje: 'El resultado JSON del backend no se pudo parsear.',
              mensajeUsuario: 'El backend devolvió una transcripción ilegible. Reintenta el tejido.',
              reintentable: true,
            },
            causa,
          );
        }
        const valida = comoTranscripcion(json);
        if (!valida) {
          throw new ErrorValidacion({
            codigo: 'TRANSCRIPCION_INVALIDA',
            mensaje: 'El backend devolvió una transcripción con formato inesperado.',
            mensajeUsuario: 'La transcripción llegó mal formada. Reintenta el tejido y repórtalo si persiste.',
            reintentable: true,
          });
        }
        const dato = await estudio.datos.registrar(TIPO_DATO_TRANSCRIPCION, valida);
        return { transcripcion: valida, idDato: dato.idDato };
      },
    );
    transcripcion = resultadoTranscripcion.transcripcion;
    idDatoTranscripcion = resultadoTranscripcion.idDato;
  }

  // 3) Plan de muletillas (o identidad si el módulo está apagado).
  let planCortes: PlanSinMuletillas;
  if (modulos.muletillas && transcripcion) {
    const transcripcionParaPlan = transcripcion;
    planCortes = await ejecutarEtapa('eliminacion-muletillas', 'muletillas', marcar, senal, async () => {
      const planCrudo = planSinMuletillas(transcripcionParaPlan, config.catalogos.muletillas, {
        pausaMinimaMs: preset.muletillas.pausaMinimaMs,
        fundidoMs: preset.muletillas.fundidoMs,
        modo: preset.muletillas.modo,
      });
      return ajustarPlanADuracion(planCrudo, duracionMs);
    });
  } else {
    planCortes = planIdentidad(duracionMs);
  }
  const duracionResultadoMs = planCortes.duracionResultadoMs;
  const totalMuestras = Math.max(1, Math.round((duracionResultadoMs * tasa) / 1000));
  const rangos = planificarTrozos(duracionResultadoMs, config.audio.trozos.duracionTrozoMs)
    .map((trozo) => ({
      inicioMuestra: Math.round((trozo.inicioMs * tasa) / 1000),
      finMuestra: Math.min(totalMuestras, Math.round((trozo.finMs * tasa) / 1000)),
    }))
    .filter((rango) => rango.finMuestra > rango.inicioMuestra);

  // 4) Curva de tensión (solo si la música está activa; alimenta su plan).
  let curva: TensionV1 | null = null;
  if (modulos.musica && transcripcion) {
    const transcripcionParaTension = transcripcion;
    curva = await ejecutarEtapa('analisis-tension', 'musica', marcar, senal, async () => {
      const definicion = estudio.registro.obtener('analisis-tension');
      const defecto = definicion?.parametros.find((p) => p.clave === 'granularidadS')?.defecto;
      if (typeof defecto !== 'number') {
        throw new ErrorConfiguracion({
          codigo: 'EXPRES_NODO_FUERA_DE_CATALOGO',
          mensaje: 'El nodo analisis-tension no declara el parámetro granularidadS.',
          mensajeUsuario: 'El catálogo de nodos no tiene el análisis de tensión esperado. Reinstala los nodos incluidos.',
          reintentable: false,
        });
      }
      return calcularCurvaTension(transcripcionParaTension, { granularidadS: defecto });
    });
  }

  // 5) Efectos de sonido: plan + carga de cada efecto (una sola vez).
  let colocaciones: ColocacionResuelta[] = [];
  if (modulos.sfx && transcripcion) {
    const transcripcionParaSfx = transcripcion;
    colocaciones = await ejecutarEtapa('colocacion-sfx', 'sfx', marcar, senal, async (progreso) => {
      const planSfxResultado = planSfx(transcripcionParaSfx, config.catalogos.sfx as EfectoCatalogo[], {
        gananciaSfxDb: preset.sfx.gananciaSfxDb,
        desplazamientoMs: preset.sfx.desplazamientoMs,
        separacionMinimaMs: config.audio.sfx.separacionMinimaMs,
      });
      const efectos = new Map<string, { muestras: Float32Array; duracionMs: number }>();
      const idsUsados = [...new Set(planSfxResultado.activas.map((c) => c.efecto.id))];
      for (let i = 0; i < idsUsados.length; i += 1) {
        const idEfecto = idsUsados[i]!;
        const colocacion = planSfxResultado.activas.find((c) => c.efecto.id === idEfecto);
        if (!colocacion) continue;
        comprobarCancelacion(senal);
        progreso(
          0.1 + 0.8 * (i / Math.max(1, idsUsados.length)),
          `Cargando el efecto «${colocacion.efecto.nombre}»…`,
        );
        efectos.set(idEfecto, await cargarEfectoMono(estudio, colocacion.efecto, senal));
      }
      return planificarColocacionesSfx(planSfxResultado.activas, planCortes, tasa, efectos, preset);
    });
  }

  const ctxBase: ContextoRender = {
    estudio,
    fuente: fuenteVoz,
    plan: planCortes,
    tasa,
    maxBytesLectura,
    sfx: colocaciones,
    musica: null,
    senal,
  };

  // 6) Música: analizar la voz por trozos (ducking + sonoridad), cargar la
  //    pista fija o el catálogo por tensión, y planificar los tramos.
  let musicaCtx: { pistas: Record<string, Float32Array>; tramos: TramoMusicaResuelto[] } | null = null;
  if (modulos.musica && transcripcion && curva) {
    const variarPorTension = preset.musica.variarPorTension;
    if (!variarPorTension && !idPistaMusical) {
      marcar('asignacion-musica', 'error', undefined, 'No hay pista musical en la biblioteca.');
      throw new ErrorTroceo(
        'musica',
        new ErrorConfiguracion({
          codigo: 'EXPRES_SIN_MUSICA_EN_BIBLIOTECA',
          mensaje: 'Música activa sin pista musical en la biblioteca.',
          mensajeUsuario:
            'La pista musical de ejemplo no está en la biblioteca (se importa al arrancar). Recarga la página ' +
            'o desactiva el módulo de música.',
          reintentable: false,
        }),
      );
    }
    const curvaParaMusica = curva;
    musicaCtx = await ejecutarEtapa('asignacion-musica', 'musica', marcar, senal, async (progreso) => {
      // Pasada A: energía RMS de la VOZ por ventanas de 100 ms en la línea de
      // tiempo resultado (base del ducking y de la ganancia relativa).
      progreso(0.05, 'Analizando la voz por trozos para la música…');
      const ventanaMs = 100;
      const muestrasPorVentana = Math.max(1, Math.round((tasa * ventanaMs) / 1000));
      const totalVentanas = Math.max(1, Math.ceil(totalMuestras / muestrasPorVentana));
      const sumas = new Float64Array(totalVentanas);
      const cuentas = new Uint32Array(totalVentanas);
      const ctxSoloVoz: ContextoRender = { ...ctxBase, sfx: [] };
      for (let k = 0; k < rangos.length; k += 1) {
        comprobarCancelacion(senal);
        const rango = rangos[k]!;
        progreso(
          0.05 + 0.35 * (k / rangos.length),
          `Analizando la voz por trozos (${k + 1}/${rangos.length})…`,
        );
        const bloque = await renderizarTrozo(ctxSoloVoz, rango.inicioMuestra, rango.finMuestra);
        let pos = 0;
        while (pos < bloque.length) {
          const absoluto = rango.inicioMuestra + pos;
          const ventana = Math.min(totalVentanas - 1, Math.floor(absoluto / muestrasPorVentana));
          const finVentana = Math.min(bloque.length, (ventana + 1) * muestrasPorVentana - rango.inicioMuestra);
          let suma = 0;
          for (let i = pos; i < finVentana; i += 1) {
            suma += bloque[i]! * bloque[i]!;
          }
          sumas[ventana] = sumas[ventana]! + suma;
          cuentas[ventana] = cuentas[ventana]! + (finVentana - pos);
          pos = finVentana;
        }
      }
      const rmsPorVentana = new Float32Array(totalVentanas);
      for (let v = 0; v < totalVentanas; v += 1) {
        const cuenta = cuentas[v]!;
        rmsPorVentana[v] = cuenta > 0 ? Math.sqrt(sumas[v]! / cuenta) : 0;
      }
      const ventanas = ventanasConVoz(rmsPorVentana, ventanaMs);
      const rmsVozDb = rmsDbDeVentanas(rmsPorVentana);

      // Pistas: catálogo por tensión (variarPorTension) o una pista fija.
      const pistas: Record<string, Float32Array> = {};
      const candidatas: PistaMusicalCandidata[] = [];
      if (variarPorTension) {
        const catalogo = config.catalogos.musica;
        if (catalogo.length === 0) {
          throw new ErrorConfiguracion({
            codigo: 'EXPRES_MUSICA_FUERA_DE_CATALOGO',
            mensaje: 'Música con variación por tensión pero catalogos.musica está vacío.',
            mensajeUsuario:
              'No hay pistas musicales en el catálogo para variar según la tensión. Revisa catalogos.musica en la configuración.',
            reintentable: false,
          });
        }
        for (let i = 0; i < catalogo.length; i += 1) {
          comprobarCancelacion(senal);
          const entradaMusica = catalogo[i]!;
          progreso(
            0.45 + 0.35 * (i / catalogo.length),
            `Cargando la música «${entradaMusica.nombre}»…`,
          );
          const cargada = await cargarPistaMusicaCatalogo(estudio, entradaMusica, senal);
          pistas[entradaMusica.id] = cargada.muestras;
          const rmsPistaDb = medirRmsDb([cargada.muestras], tasa);
          candidatas.push({
            id: entradaMusica.id,
            duracionMs: cargada.duracionMs,
            bandaTension: entradaMusica.bandaTension,
            ajusteDb: gananciaMusicaRelativaDb(rmsVozDb, rmsPistaDb, 0),
          });
        }
      } else {
        progreso(0.45, 'Decodificando la pista musical…');
        const bufferPista = await estudio.decodificador.decodificar(idPistaMusical, senal);
        const muestrasPista = bufferAMono(bufferPista);
        const duracionPistaMs = Math.max(1, Math.round(bufferPista.duration * 1000));
        pistas[idPistaMusical] = muestrasPista;
        const rmsPistaDb = medirRmsDb([muestrasPista], tasa);
        candidatas.push({
          id: idPistaMusical,
          duracionMs: duracionPistaMs,
          bandaTension: [0, 100],
          ajusteDb: gananciaMusicaRelativaDb(rmsVozDb, rmsPistaDb, 0),
        });
      }

      progreso(0.85, 'Planificando la música según la tensión…');
      const parametrosMusica: ParametrosMusica = {
        gananciaMusicaDb: preset.musica.gananciaMusicaDb,
        ducking: preset.musica.ducking,
        gananciaDuckingDb: preset.musica.gananciaDuckingDb,
        fundidoMs: FUNDIDO_MUSICA_MS,
        crucePistasMs: config.audio.musica.crucePistasMs,
        duracionMinimaSeccionMs: config.audio.musica.duracionMinimaSeccionMs,
      };
      const planMusical = planMusica(
        curvaParaMusica,
        duracionResultadoMs,
        candidatas,
        parametrosMusica,
        ventanas,
      );
      // Solo se conservan en memoria las pistas que el plan usa de verdad: el
      // catálogo completo decodificado son cientos de MB durante el tejido.
      const pistasUsadas = new Set(planMusical.tramos.map((tramo) => tramo.pistaId));
      for (const clave of Object.keys(pistas)) {
        if (!pistasUsadas.has(clave)) {
          delete pistas[clave];
        }
      }
      return { pistas, tramos: resolverTramosMusica(planMusical.tramos, tasa) };
    });
  }

  const ctxFinal: ContextoRender = { ...ctxBase, musica: musicaCtx };

  // 7) Pasada B: medir la sonoridad del mix final (RMS con compuerta) para
  //    calcular la ganancia de masterizado.
  let gananciaDb = 0;
  if (modulos.masterizado) {
    try {
      const medidor = new MedidorRmsPcm16(tasa, 1);
      for (let k = 0; k < rangos.length; k += 1) {
        comprobarCancelacion(senal);
        const rango = rangos[k]!;
        marcar(
          'ganancia',
          'ejecutando',
          0.5 * (k / rangos.length),
          `Midiendo la sonoridad por trozos (${k + 1}/${rangos.length})…`,
        );
        const bloque = await renderizarTrozo(ctxFinal, rango.inicioMuestra, rango.finMuestra);
        medidor.añadirMuestras(bloque);
      }
      const rmsMedidoDb = medidor.resultadoDb();
      if (!Number.isFinite(rmsMedidoDb)) {
        marcar('ganancia', 'error', undefined, 'El episodio mezclado es silencio absoluto.');
        throw new ErrorTroceo(
          'masterizado',
          new ErrorValidacion({
            codigo: 'GANANCIA_AUDIO_SILENTE',
            mensaje: 'El audio mezclado es silencio absoluto; no hay sonoridad que normalizar.',
            mensajeUsuario: 'No se puede masterizar un episodio completamente silencioso.',
            reintentable: false,
          }),
        );
      }
      gananciaDb = gananciaParaObjetivo(rmsMedidoDb, preset.masterizado.objetivoRmsDb);
    } catch (error) {
      if (senal?.aborted || error instanceof ErrorCancelacion) throw new ErrorCancelacion();
      if (error instanceof ErrorTroceo) throw error;
      marcar('ganancia', 'error', undefined, mensajeDeError(error));
      throw new ErrorTroceo('masterizado', error);
    }
  }

  // 8) Pasada C: mezcla final por trozos + ganancia + limitador con estado
  //    persistente + codificación PCM 16 bits.
  const tipoRender = modulos.masterizado ? 'ganancia' : etapaDeRender(plan);
  const moduloRender = tipoRender ? moduloDeEtapa(tipoRender) : null;
  // Cada trozo se convierte a Blob en cuanto se codifica: el heap JS no
  // retiene cientos de MB de PCM a la vez (un episodio de 2 h son ~790 MB).
  const partes: Blob[] = [];
  let bytesPcm = 0;
  try {
    const gananciaLineal = dbALineal(gananciaDb);
    const limitador = modulos.masterizado
      ? new LimitadorPico(tasa, preset.masterizado.picoMaximoDbfs, 1)
      : null;
    for (let k = 0; k < rangos.length; k += 1) {
      comprobarCancelacion(senal);
      const rango = rangos[k]!;
      if (tipoRender) {
        marcar(
          tipoRender,
          'ejecutando',
          0.5 + 0.5 * (k / rangos.length),
          `Mezclando trozo ${k + 1} de ${rangos.length}…`,
        );
      }
      const bloque = await renderizarTrozo(ctxFinal, rango.inicioMuestra, rango.finMuestra);
      if (gananciaLineal !== 1) {
        for (let i = 0; i < bloque.length; i += 1) {
          bloque[i] = bloque[i]! * gananciaLineal;
        }
      }
      let procesado: Float32Array;
      if (limitador) {
        const emitidos = limitador.procesar([bloque]);
        procesado = emitidos[0] ?? new Float32Array(0);
      } else {
        procesado = bloque;
      }
      if (procesado.length > 0) {
        const pcm = float32MonoAPcm16(procesado);
        partes.push(new Blob([pcm as unknown as BlobPart]));
        bytesPcm += pcm.length;
      }
    }
    if (limitador) {
      const restantes = limitador.finalizar();
      const cola = restantes[0] ?? new Float32Array(0);
      if (cola.length > 0) {
        const pcm = float32MonoAPcm16(cola);
        partes.push(new Blob([pcm as unknown as BlobPart]));
        bytesPcm += pcm.length;
      }
    }
    if (tipoRender) marcar(tipoRender, 'listo', 1);
  } catch (error) {
    if (senal?.aborted || error instanceof ErrorCancelacion) throw new ErrorCancelacion();
    if (tipoRender) marcar(tipoRender, 'error', undefined, mensajeDeError(error));
    throw new ErrorTroceo(moduloRender, error);
  }

  // 9) Registrar el episodio en la biblioteca (id local, sin sha256 de GB).
  const cabecera = cabeceraWavPcm16(tasa, 1, bytesPcm);
  const blob = new Blob([cabecera as unknown as BlobPart, ...partes], { type: 'audio/wav' });
  const metaVoz = estudio.activos.obtenerMeta(idActivoVoz);
  const nombreBase = (metaVoz?.nombre ?? 'narración').replace(/\.[a-z0-9]+$/i, '');
  const metaFinal = estudio.activos.ponerSinHash(blob, {
    nombre: `Episodio — ${nombreBase}.wav`,
    mime: 'audio/wav',
    duracionMs: duracionResultadoMs,
    tasaMuestreo: tasa,
    canales: 1,
    bytes: 44 + bytesPcm,
    origen: 'nodo',
  });
  return { idActivoFinal: metaFinal.id, idDatoTranscripcion };
}
