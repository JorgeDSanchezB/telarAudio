/**
 * Utilidades puras del procesamiento por trozos (audios largos): cabeceras
 * WAV, lectura de PCM 16 bits, RMS por ventanas, mapeo de tiempos base →
 * resultado tras quitar muletillas y mezcla en buffers mono.
 *
 * Sin Web Audio ni red: todo se puede probar en Node con bytes sintéticos.
 */

import type { PlanSinMuletillas } from '@telar/nodos';

export interface CabeceraWav {
  tasaMuestreo: number;
  canales: number;
  bitsPorMuestra: number;
  /** Offset (bytes) del primer byte PCM dentro del archivo. */
  desplazamientoDatos: number;
  /** Bytes de PCM declarados en el chunk "data" (o el resto del archivo si es 0). */
  bytesDatos: number;
  duracionMs: number;
}

function leerAscii(bytes: Uint8Array, offset: number, longitud: number): string {
  let texto = '';
  for (let i = 0; i < longitud; i += 1) {
    texto += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return texto;
}

function leerU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function leerU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

/** Parsea la cabecera de un WAV PCM (RIFF). Lanza si no es PCM soportado. */
export function parsearCabeceraWav(bytes: Uint8Array, tamanoTotal?: number): CabeceraWav {
  if (bytes.length < 44 || leerAscii(bytes, 0, 4) !== 'RIFF' || leerAscii(bytes, 8, 4) !== 'WAVE') {
    throw new Error('El resultado del backend no es un WAV RIFF válido.');
  }
  let offset = 12;
  let tasaMuestreo = 0;
  let canales = 0;
  let bitsPorMuestra = 0;
  let formato = 0;
  let desplazamientoDatos = -1;
  let bytesDatos = 0;
  while (offset + 8 <= bytes.length) {
    const id = leerAscii(bytes, offset, 4);
    const tamano = leerU32(bytes, offset + 4);
    const cuerpo = offset + 8;
    if (id === 'fmt ') {
      formato = leerU16(bytes, cuerpo);
      canales = leerU16(bytes, cuerpo + 2);
      tasaMuestreo = leerU32(bytes, cuerpo + 4);
      bitsPorMuestra = leerU16(bytes, cuerpo + 14);
    } else if (id === 'data') {
      desplazamientoDatos = cuerpo;
      bytesDatos = tamano;
      break;
    }
    offset = cuerpo + tamano + (tamano % 2);
  }
  if (formato !== 1 || canales < 1 || tasaMuestreo <= 0 || bitsPorMuestra !== 16 || desplazamientoDatos < 0) {
    throw new Error(
      `WAV no soportado por el tejido por trozos (formato=${formato}, canales=${canales}, bits=${bitsPorMuestra}).`,
    );
  }
  const totalArchivo = tamanoTotal ?? bytes.length;
  const disponibles = Math.max(0, totalArchivo - desplazamientoDatos);
  const efectivos = bytesDatos > 0 ? Math.min(bytesDatos, disponibles) : disponibles;
  const bytesPorSegundo = tasaMuestreo * canales * 2;
  return {
    tasaMuestreo,
    canales,
    bitsPorMuestra,
    desplazamientoDatos,
    bytesDatos: efectivos,
    duracionMs: Math.round((efectivos / bytesPorSegundo) * 1000),
  };
}

/** Construye un WAV PCM 16 bits a partir de un trozo de PCM crudo. */
export function empaquetarWavPcm16(pcm: Uint8Array, tasaMuestreo: number, canales: number): Uint8Array {
  const salida = new Uint8Array(44 + pcm.length);
  const vista = new DataView(salida.buffer);
  const escribirAscii = (offset: number, texto: string): void => {
    for (let i = 0; i < texto.length; i += 1) {
      salida[offset + i] = texto.charCodeAt(i);
    }
  };
  escribirAscii(0, 'RIFF');
  vista.setUint32(4, 36 + pcm.length, true);
  escribirAscii(8, 'WAVE');
  escribirAscii(12, 'fmt ');
  vista.setUint32(16, 16, true);
  vista.setUint16(20, 1, true);
  vista.setUint16(22, canales, true);
  vista.setUint32(24, tasaMuestreo, true);
  vista.setUint32(28, tasaMuestreo * canales * 2, true);
  vista.setUint16(32, canales * 2, true);
  vista.setUint16(34, 16, true);
  escribirAscii(36, 'data');
  vista.setUint32(40, pcm.length, true);
  salida.set(pcm, 44);
  return salida;
}

/** Cabecera WAV de 44 bytes para un total de PCM conocido (para Blob final). */
export function cabeceraWavPcm16(tasaMuestreo: number, canales: number, bytesPcm: number): Uint8Array {
  const salida = new Uint8Array(44);
  const vista = new DataView(salida.buffer);
  const escribirAscii = (offset: number, texto: string): void => {
    for (let i = 0; i < texto.length; i += 1) {
      salida[offset + i] = texto.charCodeAt(i);
    }
  };
  escribirAscii(0, 'RIFF');
  vista.setUint32(4, 36 + bytesPcm, true);
  escribirAscii(8, 'WAVE');
  escribirAscii(12, 'fmt ');
  vista.setUint32(16, 16, true);
  vista.setUint16(20, 1, true);
  vista.setUint16(22, canales, true);
  vista.setUint32(24, tasaMuestreo, true);
  vista.setUint32(28, tasaMuestreo * canales * 2, true);
  vista.setUint16(32, canales * 2, true);
  vista.setUint16(34, 16, true);
  escribirAscii(36, 'data');
  vista.setUint32(40, bytesPcm, true);
  return salida;
}

/**
 * Convierte un tramo de PCM 16 bits a Float32 MONO (promedio de canales).
 * `inicioMuestra` y `numMuestras` se expresan en tramas (muestras por canal).
 */
export function pcm16AFloat32Mono(
  bytes: Uint8Array,
  canales: number,
  inicioMuestra: number,
  numMuestras: number,
): Float32Array {
  const salida = new Float32Array(numMuestras);
  const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bytesPorTrama = canales * 2;
  const escala = 1 / 32768 / canales;
  for (let i = 0; i < numMuestras; i += 1) {
    const base = (inicioMuestra + i) * bytesPorTrama;
    if (base + bytesPorTrama > bytes.length) break;
    let suma = 0;
    for (let c = 0; c < canales; c += 1) {
      suma += vista.getInt16(base + c * 2, true);
    }
    salida[i] = suma * escala;
  }
  return salida;
}

/** Convierte Float32 mono a PCM 16 bits con recorte duro a [-1, 1]. */
export function float32MonoAPcm16(muestras: Float32Array): Uint8Array {
  const salida = new Uint8Array(muestras.length * 2);
  const vista = new DataView(salida.buffer);
  for (let i = 0; i < muestras.length; i += 1) {
    const valor = Math.max(-1, Math.min(1, muestras[i]!));
    vista.setInt16(i * 2, Math.round(valor * 32767), true);
  }
  return salida;
}

/** Medidor incremental de RMS con compuerta sobre PCM 16 bits o Float32. */
export class MedidorRmsPcm16 {
  private readonly muestrasPorTrama: number;
  private sumaTramas = 0;
  private tramasValidas = 0;
  private sumaParcial = 0;
  private cuentasParcial = 0;
  private readonly umbral: number;

  constructor(
    private readonly tasaMuestreo: number,
    private readonly canales: number,
    umbralDb = -60,
  ) {
    this.muestrasPorTrama = Math.max(1, Math.round(tasaMuestreo * 0.1)) * canales;
    this.umbral = Math.pow(10, umbralDb / 20);
  }

  private acumular(valor: number): void {
    this.sumaParcial += valor * valor;
    this.cuentasParcial += 1;
    if (this.cuentasParcial >= this.muestrasPorTrama) {
      const rms = Math.sqrt(this.sumaParcial / this.cuentasParcial);
      if (rms >= this.umbral) {
        this.sumaTramas += this.sumaParcial / this.cuentasParcial;
        this.tramasValidas += 1;
      }
      this.sumaParcial = 0;
      this.cuentasParcial = 0;
    }
  }

  /** Alimenta bytes PCM 16 bits; mantiene la trama parcial entre llamadas. */
  añadir(bytes: Uint8Array): void {
    const vista = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const totalMuestras = Math.floor(bytes.length / 2);
    for (let i = 0; i < totalMuestras; i += 1) {
      this.acumular(vista.getInt16(i * 2, true) / 32768);
    }
  }

  /** Alimenta muestras Float32 (mono o multicanal entrelazado); sin pasar por PCM. */
  añadirMuestras(muestras: Float32Array): void {
    for (let i = 0; i < muestras.length; i += 1) {
      this.acumular(muestras[i]!);
    }
  }

  /** RMS final en dBFS (-Infinity si no hay tramas audibles). */
  resultadoDb(): number {
    if (this.cuentasParcial > 0) {
      const rms = Math.sqrt(this.sumaParcial / this.cuentasParcial);
      if (rms >= this.umbral) {
        this.sumaTramas += this.sumaParcial / this.cuentasParcial;
        this.tramasValidas += 1;
      }
      this.sumaParcial = 0;
      this.cuentasParcial = 0;
    }
    if (this.tramasValidas === 0) return -Infinity;
    return 20 * Math.log10(Math.sqrt(this.sumaTramas / this.tramasValidas));
  }
}

/** RMS por ventanas (Float32 mono) para el ducking de la música. */
export function rmsPorVentanas(muestras: Float32Array, tasaMuestreo: number, ventanaMs: number): Float32Array {
  const muestrasPorVentana = Math.max(1, Math.round((tasaMuestreo * ventanaMs) / 1000));
  const total = Math.ceil(muestras.length / muestrasPorVentana);
  const salida = new Float32Array(total);
  for (let v = 0; v < total; v += 1) {
    const desde = v * muestrasPorVentana;
    const hasta = Math.min(desde + muestrasPorVentana, muestras.length);
    let suma = 0;
    for (let i = desde; i < hasta; i += 1) {
      suma += muestras[i]! * muestras[i]!;
    }
    salida[v] = hasta > desde ? Math.sqrt(suma / (hasta - desde)) : 0;
  }
  return salida;
}

/** Traduce un instante base al resultado (sin cortes) o null si cayó en un corte. */
export function mapearBaseAResultado(msBase: number, plan: PlanSinMuletillas): number | null {
  for (const tramo of plan.tramos) {
    if (msBase >= tramo.offsetMs && msBase < tramo.offsetMs + tramo.duracionMs) {
      return tramo.inicioResultadoMs + (msBase - tramo.offsetMs);
    }
  }
  return null;
}

/** Traduce un instante base al resultado más cercano (clamp a bordes de tramo). */
export function traducirMsBaseAResultado(msBase: number, plan: PlanSinMuletillas): number {
  for (const tramo of plan.tramos) {
    if (msBase < tramo.offsetMs) {
      return tramo.inicioResultadoMs;
    }
    if (msBase < tramo.offsetMs + tramo.duracionMs) {
      return tramo.inicioResultadoMs + (msBase - tramo.offsetMs);
    }
  }
  return plan.duracionResultadoMs;
}

/** Trocea [0, duracionMs] en intervalos consecutivos de como mucho `trozoMs`. */
export function planificarTrozos(duracionMs: number, trozoMs: number): Array<{ inicioMs: number; finMs: number }> {
  const trozos: Array<{ inicioMs: number; finMs: number }> = [];
  const paso = Math.max(1, Math.round(trozoMs));
  for (let inicio = 0; inicio < duracionMs; inicio += paso) {
    trozos.push({ inicioMs: inicio, finMs: Math.min(inicio + paso, duracionMs) });
  }
  if (trozos.length === 0) trozos.push({ inicioMs: 0, finMs: Math.max(1, duracionMs) });
  return trozos;
}

export interface ElementoMezclaMono {
  muestras: Float32Array;
  /** Posición dentro del buffer de salida (muestras). */
  inicioMuestra: number;
  /** Cuántas muestras del elemento suenan (recorte). */
  duracionMuestras: number;
  /** Offset dentro de `muestras` (muestras). */
  offsetMuestra: number;
  gananciaLineal: number;
  fundidoEntradaMuestras: number;
  fundidoSalidaMuestras: number;
}

/** Mezcla elementos mono en un buffer destino (suma con ganancia y fundidos). */
export function mezclarMono(destino: Float32Array, elementos: ElementoMezclaMono[]): void {
  for (const elemento of elementos) {
    const inicio = Math.max(0, elemento.inicioMuestra);
    const fin = Math.min(destino.length, elemento.inicioMuestra + elemento.duracionMuestras);
    const longitud = fin - inicio;
    if (longitud <= 0) continue;
    const desfase = inicio - elemento.inicioMuestra;
    const fundidoEntrada = Math.max(0, elemento.fundidoEntradaMuestras);
    const fundidoSalida = Math.max(0, elemento.fundidoSalidaMuestras);
    const total = Math.max(1, elemento.duracionMuestras);
    for (let i = 0; i < longitud; i += 1) {
      const posicion = desfase + i;
      let ganancia = elemento.gananciaLineal;
      if (fundidoEntrada > 0 && posicion < fundidoEntrada) {
        ganancia *= Math.max(0.0001, posicion / fundidoEntrada);
      }
      const desdeFin = total - posicion;
      if (fundidoSalida > 0 && desdeFin < fundidoSalida) {
        ganancia *= Math.max(0.0001, desdeFin / fundidoSalida);
      }
      const origen = elemento.offsetMuestra + posicion;
      if (origen >= 0 && origen < elemento.muestras.length) {
        destino[inicio + i] = destino[inicio + i]! + elemento.muestras[origen]! * ganancia;
      }
    }
  }
}

/** Ganancia mínima de los fundidos (idéntica a la del renderizado Web Audio). */
export const GANANCIA_MINIMA_FUNDIDO = 0.0001;

/**
 * Ganancia lineal de un elemento en la posición `posicion` (muestras) dentro
 * de un elemento de `total` muestras. Reproduce las rampas lineales del
 * renderizado Web Audio (misma curva que `render.ts`): entrada de
 * GANANCIA_MINIMA a ganancia y salida de ganancia a GANANCIA_MINIMA.
 */
export function gananciaConFundidos(
  posicion: number,
  total: number,
  ganancia: number,
  fundidoEntrada: number,
  fundidoSalida: number,
): number {
  if (total <= 0) return 0;
  let g = ganancia;
  if (fundidoEntrada > 0 && posicion < fundidoEntrada) {
    g = GANANCIA_MINIMA_FUNDIDO + (ganancia - GANANCIA_MINIMA_FUNDIDO) * Math.max(0, posicion / fundidoEntrada);
  }
  if (fundidoSalida > 0) {
    const arranqueSalida = Math.max(fundidoEntrada, total - fundidoSalida);
    if (posicion >= arranqueSalida) {
      const recorrido = Math.max(1, total - arranqueSalida);
      g = ganancia + (GANANCIA_MINIMA_FUNDIDO - ganancia) * Math.min(1, (posicion - arranqueSalida) / recorrido);
    }
  }
  return g;
}

/** Plan de conservación identidad: todo el audio [0, duracionMs] sin cortes. */
export function planIdentidad(duracionMs: number): PlanSinMuletillas {
  const duracion = Math.max(1, duracionMs);
  return {
    tramos: [
      {
        offsetMs: 0,
        duracionMs: duracion,
        inicioResultadoMs: 0,
        fundidoEntradaMs: 0,
        fundidoSalidaMs: 0,
      },
    ],
    duracionResultadoMs: duracion,
    msEliminados: 0,
    detecciones: [],
  };
}

/**
 * Extiende un plan si la transcripción terminó antes que el audio real (el
 * último tramo se alarga hasta `duracionMs` en la línea de tiempo base). Sin
 * esto, los últimos segundos de voz quedarían fuera del episodio tejido.
 */
export function extenderPlanHasta(plan: PlanSinMuletillas, duracionMs: number): PlanSinMuletillas {
  const ultimo = plan.tramos[plan.tramos.length - 1];
  const finBase = ultimo ? ultimo.offsetMs + ultimo.duracionMs : 0;
  if (duracionMs <= finBase) {
    return plan;
  }
  const delta = duracionMs - finBase;
  return {
    ...plan,
    tramos: [
      ...plan.tramos,
      {
        offsetMs: finBase,
        duracionMs: delta,
        inicioResultadoMs: plan.duracionResultadoMs,
        fundidoEntradaMs: 0,
        fundidoSalidaMs: 0,
      },
    ],
    duracionResultadoMs: plan.duracionResultadoMs + delta,
  };
}

/**
 * Ajusta un plan de cortes a la duración REAL del audio: recorta los tramos
 * que sobran si la transcripción era más larga y alarga el último si era más
 * corta. Así el episodio tejido cubre exactamente la voz disponible.
 */
export function ajustarPlanADuracion(plan: PlanSinMuletillas, duracionMs: number): PlanSinMuletillas {
  if (duracionMs <= 0) return planIdentidad(1);
  const tramos: PlanSinMuletillas['tramos'] = [];
  let duracionResultadoMs = 0;
  for (const tramo of plan.tramos) {
    if (tramo.offsetMs >= duracionMs) break;
    const duracion = Math.min(tramo.duracionMs, duracionMs - tramo.offsetMs);
    if (duracion <= 0) break;
    tramos.push({
      ...tramo,
      duracionMs: duracion,
      inicioResultadoMs: duracionResultadoMs,
      fundidoSalidaMs: Math.min(tramo.fundidoSalidaMs, duracion / 2),
      fundidoEntradaMs: Math.min(tramo.fundidoEntradaMs, duracion / 2),
    });
    duracionResultadoMs += duracion;
  }
  const recortado: PlanSinMuletillas = {
    ...plan,
    tramos,
    duracionResultadoMs: Math.max(1, duracionResultadoMs),
  };
  return extenderPlanHasta(recortado, duracionMs);
}

/**
 * Remuestreo lineal aproximado entre tasas (p. ej. WAV del backend a 48 kHz
 * y sesión a 44.1 kHz). Solo se usa cuando las tasas difieren; en el caso
 * habitual (48 kHz == 48 kHz) no se llama.
 */
export function remuestrearLineal(origen: Float32Array, longitudDestino: number): Float32Array {
  const destino = new Float32Array(Math.max(0, longitudDestino));
  if (destino.length === 0 || origen.length === 0) return destino;
  if (origen.length === destino.length) return origen.slice();
  const relacion = origen.length / destino.length;
  for (let i = 0; i < destino.length; i += 1) {
    const posicion = i * relacion;
    const i0 = Math.min(origen.length - 1, Math.floor(posicion));
    const i1 = Math.min(origen.length - 1, i0 + 1);
    const fraccion = posicion - i0;
    destino[i] = origen[i0]! * (1 - fraccion) + origen[i1]! * fraccion;
  }
  return destino;
}
