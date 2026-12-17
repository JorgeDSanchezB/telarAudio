/**
 * Sonoridad y masterizado (lógica pura, sin Web Audio): mide el nivel RMS con
 * compuerta de silencio, calcula la ganancia necesaria para llevar la voz a
 * un objetivo de sonoridad y aplica un limitador de pico con anticipación
 * (lookahead) para no recortar.
 *
 * Nace de un fallo real: normalizar solo el PICO (-3 dBFS) deja la voz baja
 * cuando la grabación tiene un clic o un pico aislado cerca de 0 dBFS y el
 * resto del habla está a -28 dB de media. Normalizar la SONORIDAD (RMS) sube
 * el habla y el limitador contiene los picos.
 */

export interface OpcionesMasterizado {
  /** Sonoridad objetivo en dBFS (RMS con compuerta). */
  objetivoRmsDb: number;
  /** Techo de pico en dBFS tras el limitador. */
  picoMaximoDbfs: number;
  /** Límite de ganancia aplicable en una sola pasada (dB). */
  limiteGananciaDb?: number;
}

export interface ResultadoMasterizado {
  canales: Float32Array[];
  gananciaDb: number;
  rmsMedidoDb: number;
  picoFinalDbfs: number;
}

export const LIMITE_GANANCIA_SONORIDAD_DB = 48;

function dbALineal(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * RMS con compuerta: descarta tramas de 100 ms por debajo de -60 dBFS (silencio
 * de grabación) para que las pausas no hundan la medida del habla.
 * Devuelve -Infinity si no hay ninguna trama audible.
 */
export function medirRmsDb(canales: Float32Array[], tasaMuestreo: number): number {
  if (canales.length === 0 || tasaMuestreo <= 0) {
    return -Infinity;
  }
  const muestrasPorTrama = Math.max(1, Math.round(tasaMuestreo * 0.1));
  const longitud = canales[0]!.length;
  let sumaTotal = 0;
  let tramasValidas = 0;
  const umbralLineal = dbALineal(-60);
  for (let inicio = 0; inicio < longitud; inicio += muestrasPorTrama) {
    const fin = Math.min(inicio + muestrasPorTrama, longitud);
    let suma = 0;
    let cuentas = 0;
    for (const canal of canales) {
      for (let i = inicio; i < fin; i += 1) {
        const muestra = canal[i] ?? 0;
        suma += muestra * muestra;
        cuentas += 1;
      }
    }
    if (cuentas === 0) continue;
    const rmsTrama = Math.sqrt(suma / cuentas);
    if (rmsTrama >= umbralLineal) {
      sumaTotal += suma / cuentas;
      tramasValidas += 1;
    }
  }
  if (tramasValidas === 0) {
    return -Infinity;
  }
  return 20 * Math.log10(Math.sqrt(sumaTotal / tramasValidas));
}

/** Ganancia (dB) para llevar la sonoridad medida al objetivo. */
export function gananciaParaObjetivo(
  rmsMedidoDb: number,
  objetivoRmsDb: number,
  limiteGananciaDb: number = LIMITE_GANANCIA_SONORIDAD_DB,
): number {
  if (!Number.isFinite(rmsMedidoDb)) {
    return 0;
  }
  return Math.min(Math.max(objetivoRmsDb - rmsMedidoDb, -limiteGananciaDb), limiteGananciaDb);
}

export interface OpcionesLimitador {
  /** Tiempo de anticipación (ms) para bajar la ganancia antes del pico. */
  lookaheadMs?: number;
  /** Constante de liberación (ms) tras un pico. */
  liberacionMs?: number;
}

/**
 * Limitador de pico con lookahead para UNA señal (o varias enlazadas).
 * Diseñado para procesar por trozos: el estado (ventana de anticipación y
 * ganancia suavizada) persiste entre llamadas a `procesar`, de modo que un
 * pico en el borde del trozo se contiene sin costuras.
 */
export class LimitadorPico {
  private readonly techo: number;
  private readonly ventana: number;
  private readonly coeficienteLiberacion: number;
  private readonly canales: number;
  private readonly pendientes: Float32Array[];
  private readonly colaIndices: Int32Array;
  private readonly colaGanancias: Float32Array;
  private cabezaCola = 0;
  private colaLongitud = 0;
  private siguienteIndice = 0;
  private emitido = 0;
  private gananciaActual = 1;

  constructor(tasaMuestreo: number, picoMaximoDbfs: number, canales = 1, opciones: OpcionesLimitador = {}) {
    const lookaheadMs = opciones.lookaheadMs ?? 5;
    const liberacionMs = opciones.liberacionMs ?? 80;
    this.techo = dbALineal(picoMaximoDbfs);
    this.ventana = Math.max(1, Math.round((tasaMuestreo * lookaheadMs) / 1000));
    this.coeficienteLiberacion = 1 - Math.exp(-1 / Math.max(1, (tasaMuestreo * liberacionMs) / 1000));
    this.canales = Math.max(1, canales);
    this.pendientes = Array.from({ length: this.canales }, () => new Float32Array(this.ventana));
    this.colaIndices = new Int32Array(this.ventana + 4);
    this.colaGanancias = new Float32Array(this.ventana + 4);
  }

  /**
   * Procesa un bloque (misma longitud en todos los canales). Devuelve las
   * muestras ya limitadas que la ventana de anticipación permite emitir:
   * puede devolver menos muestras que las recibidas (las últimas quedan en
   * espera hasta conocer el siguiente bloque). La concatenación de todas las
   * salidas de `procesar` más `finalizar` tiene exactamente la longitud total.
   */
  procesar(bloques: Float32Array[]): Float32Array[] {
    const longitud = bloques[0]?.length ?? 0;
    if (longitud === 0) return bloques.map(() => new Float32Array(0));
    const W = this.ventana;
    const capacidadCola = this.colaGanancias.length;
    const inicioEmision = this.emitido;
    const salidaTemporal = bloques.map(() => new Float32Array(longitud));
    let emitidas = 0;
    for (let n = 0; n < longitud; n += 1) {
      const indice = this.siguienteIndice;
      let pico = 0;
      for (let c = 0; c < this.canales; c += 1) {
        const muestra = bloques[c]?.[n] ?? 0;
        this.pendientes[c]![indice % W] = muestra;
        const absoluto = Math.abs(muestra);
        if (absoluto > pico) pico = absoluto;
      }
      const requisito = pico > this.techo ? this.techo / pico : 1;
      // Cola monótona de mínimos de requisito (ventana deslizante [o, o+W-1]).
      while (this.colaLongitud > 0) {
        const ultimaPos = (this.cabezaCola + this.colaLongitud - 1) % capacidadCola;
        if (this.colaGanancias[ultimaPos]! <= requisito) break;
        this.colaLongitud -= 1;
      }
      const nuevaPos = (this.cabezaCola + this.colaLongitud) % capacidadCola;
      this.colaIndices[nuevaPos] = indice;
      this.colaGanancias[nuevaPos] = requisito;
      this.colaLongitud += 1;
      this.siguienteIndice += 1;

      // Emitir todas las muestras cuya ventana [o, o+W-1] ya está completa.
      while (this.siguienteIndice - W >= this.emitido) {
        const o = this.emitido;
        while (this.colaLongitud > 0 && this.colaIndices[this.cabezaCola]! < o) {
          this.cabezaCola = (this.cabezaCola + 1) % capacidadCola;
          this.colaLongitud -= 1;
        }
        const objetivo = this.colaLongitud > 0 ? this.colaGanancias[this.cabezaCola]! : 1;
        if (objetivo < this.gananciaActual) {
          this.gananciaActual = objetivo;
        } else {
          this.gananciaActual += (objetivo - this.gananciaActual) * this.coeficienteLiberacion;
        }
        const posicion = o % W;
        const local = o - inicioEmision;
        for (let c = 0; c < this.canales; c += 1) {
          salidaTemporal[c]![local] = this.pendientes[c]![posicion]! * this.gananciaActual;
        }
        this.emitido += 1;
        emitidas += 1;
      }
    }
    return salidaTemporal.map((canal) => canal.slice(0, emitidas));
  }

  /** Vacía la ventana de anticipación al terminar la señal. */
  finalizar(): Float32Array[] {
    const W = this.ventana;
    const restantes = Math.max(0, this.siguienteIndice - this.emitido);
    const salidas = Array.from({ length: this.canales }, () => new Float32Array(restantes));
    for (let k = 0; k < restantes; k += 1) {
      const o = this.emitido;
      this.gananciaActual += (1 - this.gananciaActual) * this.coeficienteLiberacion;
      const posicion = o % W;
      for (let c = 0; c < this.canales; c += 1) {
        salidas[c]![k] = this.pendientes[c]![posicion]! * this.gananciaActual;
      }
      this.emitido += 1;
    }
    return salidas;
  }
}

/** Aplica un limitador con lookahead a canales completos (enlazado entre canales). */
export function limitarCanales(
  canales: Float32Array[],
  tasaMuestreo: number,
  picoMaximoDbfs: number,
  opciones: OpcionesLimitador = {},
): Float32Array[] {
  if (canales.length === 0) return [];
  const limitador = new LimitadorPico(tasaMuestreo, picoMaximoDbfs, canales.length, opciones);
  const procesado = limitador.procesar(canales);
  const cola = limitador.finalizar();
  return canales.map((_, indiceCanal) => {
    const parte = procesado[indiceCanal] ?? new Float32Array(0);
    const resto = cola[indiceCanal] ?? new Float32Array(0);
    const union = new Float32Array(parte.length + resto.length);
    union.set(parte, 0);
    union.set(resto, parte.length);
    return union;
  });
}

/** Pico máximo absoluto en dBFS (o -Infinity si todo es silencio). */
export function medirPicoDb(canales: Float32Array[]): number {
  let pico = 0;
  for (const canal of canales) {
    for (let i = 0; i < canal.length; i += 1) {
      const absoluto = Math.abs(canal[i]!);
      if (absoluto > pico) pico = absoluto;
    }
  }
  return pico > 0 ? 20 * Math.log10(pico) : -Infinity;
}

/**
 * Masteriza canales completos: mide sonoridad, aplica ganancia y limita picos.
 * No muta la entrada: devuelve canales nuevos.
 */
export function masterizarCanales(
  canales: Float32Array[],
  tasaMuestreo: number,
  opciones: OpcionesMasterizado,
): ResultadoMasterizado {
  const rmsMedidoDb = medirRmsDb(canales, tasaMuestreo);
  if (!Number.isFinite(rmsMedidoDb)) {
    return {
      canales: canales.map((canal) => new Float32Array(canal)),
      gananciaDb: 0,
      rmsMedidoDb,
      picoFinalDbfs: medirPicoDb(canales),
    };
  }
  const gananciaDb = gananciaParaObjetivo(
    rmsMedidoDb,
    opciones.objetivoRmsDb,
    opciones.limiteGananciaDb ?? LIMITE_GANANCIA_SONORIDAD_DB,
  );
  const ganancia = dbALineal(gananciaDb);
  const amplificados = canales.map((canal) => {
    const salida = new Float32Array(canal.length);
    for (let i = 0; i < canal.length; i += 1) {
      salida[i] = canal[i]! * ganancia;
    }
    return salida;
  });
  const limitados = limitarCanales(amplificados, tasaMuestreo, opciones.picoMaximoDbfs);
  return {
    canales: limitados,
    gananciaDb,
    rmsMedidoDb,
    picoFinalDbfs: medirPicoDb(limitados),
  };
}
